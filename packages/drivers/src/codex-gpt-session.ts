// packages/drivers/src/codex-gpt-session.ts — Codex App-Server 会话执行引擎（6 步投递、连续性核查、活跃度、断线单次只读补读与 8s 退出核实）

import type {
  DeliveredContextMetadata,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartContextPort,
  StopEvidence,
} from '@ovsr/protocol';
import { isStopEvidenceSettled } from '@ovsr/platform';
import {
  AcpRpcError,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
} from './acp-transport.ts';
import { createUnstartedStopEvidence } from './acp-lifecycle-helpers.ts';
import { STATIC_DRIVER_CAPABILITIES } from './capabilities.ts';
import {
  CODEX_APP_SERVER_ARGS,
  buildCodexCompletedOutcome,
  initializeCodexTransport,
  listAllDesktopProjects,
  parseCodexTurnCompletedNotification,
  performCodexReadOnlyThreadRead,
  raceCodexProbeWithWake,
  spawnCodexConnection,
  validateCodexThreadReadState,
  waitForCodexWakeOrTimeout,
  type CodexBuildSpawnSpecFn,
  type CodexConnectionHandle,
  type CodexSpawnFn,
  type CodexSpawnSpec,
} from './codex-gpt-connection.ts';
import {
  CODEX_DEFAULT_HARD_TIMEOUT_MS,
  CODEX_DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS,
  CODEX_DEFAULT_MAX_SILENCE_EXTENSIONS,
  CODEX_DEFAULT_RPC_TIMEOUT_MS,
  CODEX_DEFAULT_SILENCE_WINDOW_MS,
  asRecord,
  buildCodexCurrentBinding,
  buildCodexInteractionLimitOutcome,
  classifyCodexNotificationActivity,
  collectCodexFinalReport,
  extractCodexRequestScopeIds,
  extractExplicitEphemeralFlag,
  extractThreadIdFromPayload,
  extractTurnIdFromStartResponse,
  extractTurnOutcomeFromThread,
  isCodexActiveWriterError,
  isCodexInteractiveMethod,
  matchDesktopProject,
  mergeCodexObservedFromPayload,
  nonEmptyString,
  parseAgentItemRecord,
  type CodexAgentItemRecord,
  type CodexObservedState,
} from './codex-gpt-protocol.ts';

export { CODEX_APP_SERVER_ARGS, initializeCodexTransport, spawnCodexConnection, type CodexSpawnSpec };

export interface CodexSessionTimings {
  readonly rpcTimeoutMs?: number;
  readonly silenceWindowMs?: number;
  readonly maxSilenceExtensions?: number;
  readonly hardTimeoutMs?: number;
  readonly stopBudgetMs?: number;
  /** 单 Run 当前轮次连续交互拒收熔断上限（默认 8 次，支持测试注入覆盖）。 */
  readonly maxConsecutiveInteractionDenials?: number;
  readonly now?: () => number;
}

export interface CodexSessionOptions extends CodexSessionTimings {
  readonly context: DriverStartContextPort;
  readonly cwd: string;
  readonly promptText: string;
  readonly ephemeral: boolean;
  readonly pendingDeliveryMeta: DeliveredContextMetadata;
  readonly executable: string;
  readonly baseEnv: Readonly<Record<string, unknown>>;
  readonly platform: NodeJS.Platform;
  readonly buildSpawnSpec?: CodexBuildSpawnSpecFn;
  readonly spawnFn?: CodexSpawnFn;
}

export function startCodexGptSession(options: CodexSessionOptions): DriverRunHandlePort {
  const { context } = options;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? CODEX_DEFAULT_RPC_TIMEOUT_MS;
  const silenceWindowMs = options.silenceWindowMs ?? CODEX_DEFAULT_SILENCE_WINDOW_MS;
  const maxSilenceExtensions = options.maxSilenceExtensions ?? CODEX_DEFAULT_MAX_SILENCE_EXTENSIONS;
  const hardTimeoutMs = options.hardTimeoutMs ?? CODEX_DEFAULT_HARD_TIMEOUT_MS;
  const stopBudgetMs = options.stopBudgetMs ?? 8_000;
  const maxInteractionDenials = Math.max(
    1,
    Math.floor(options.maxConsecutiveInteractionDenials ?? CODEX_DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS),
  );
  const now = options.now ?? (() => Date.now());

  const requestedModel = nonEmptyString(context.model);
  const requestedEffort = nonEmptyString(context.thoughtLevel);
  const resumeThreadId = nonEmptyString(context.threadId);
  const expectedLastTurnId = nonEmptyString(context.expectedLastTurnId);
  const expectEmptyThreadHistory = context.expectEmptyThreadHistory === true;
  const continuityRequired = expectedLastTurnId !== null || expectEmptyThreadHistory;

  let threadId: string | null = resumeThreadId;
  let turnId: string | null = null;
  let effectiveEphemeral = options.ephemeral;
  let desktopProjectId: string | null = null;
  const observed: CodexObservedState = {};
  const warnings: string[] = [];

  let sentTurnStart = false;
  let externalActivityBeforeSend = false;
  let turnTerminalStatus: string | null = null;
  let turnTerminalError: string | null = null;
  let turnFallbackOutputText: string | null = null;
  const agentItems: CodexAgentItemRecord[] = [];
  const bufferedPreTurnEvents: Array<
    | { readonly kind: 'notification'; readonly msg: JsonRpcNotificationMessage }
    | { readonly kind: 'interaction_denial'; readonly scope: { readonly threadId: string | null; readonly turnId: string | null } }
  > = [];
  let bufferingBeforeTurnId = false;

  let activityVersion = 0;
  let disconnected = false;
  let consecutiveInteractionDenials = 0;
  let interactionLoopBroken = false;
  const wakeWaiters = new Set<() => void>();
  const bumpActivity = (isRealActivity: boolean): void => {
    if (isRealActivity) activityVersion += 1;
    for (const fn of [...wakeWaiters]) fn();
    wakeWaiters.clear();
  };

  let mainConn: CodexConnectionHandle | null = null;
  let readbackStopEvidence: StopEvidence | null = null;

  const currentBinding = (includeTurn: boolean): Record<string, unknown> =>
    buildCodexCurrentBinding(
      {
        sessionMeta: context.sessionMeta,
        sessionKey: context.sessionKey,
        threadId,
        turnId,
        ephemeral: effectiveEphemeral,
        requestedModel,
        requestedEffort,
        observed,
        desktopProjectId,
        pendingDeliveryMeta: options.pendingDeliveryMeta,
        deliveredSourceRunId: options.pendingDeliveryMeta.deliveredSourceRunId,
        deliveredSourceMode: options.pendingDeliveryMeta.deliveredSourceMode,
      },
      includeTurn,
    );

  const finish = async (
    baseOutcome: DriverRunOutcomePort,
    stopCause: string,
  ): Promise<DriverRunOutcomePort> => {
    const mainEvidence = mainConn
      ? await mainConn.closeAndVerify(stopCause)
      : createUnstartedStopEvidence();
    const mainSettled = isStopEvidenceSettled(mainEvidence);
    const readbackSettled = readbackStopEvidence ? isStopEvidenceSettled(readbackStopEvidence) : true;
    const mergedResult: Record<string, unknown> = {
      ...(baseOutcome.result ?? {}),
      ...(warnings.length > 0 ? { warnings: [...new Set(warnings)] } : {}),
    };

    if (!mainSettled || !readbackSettled) {
      return {
        ...baseOutcome,
        status: 'unknown',
        reason: 'process_exit_unverified',
        preStartBlocked: undefined,
        stopEvidence: !mainSettled ? mainEvidence : readbackStopEvidence!,
        result: {
          ...mergedResult,
          originalStatus: mergedResult['originalStatus'] ?? baseOutcome.status,
          originalReason: mergedResult['originalReason'] ?? baseOutcome.reason,
        },
      };
    }
    return { ...baseOutcome, stopEvidence: mainEvidence, result: mergedResult };
  };

  const processNotification = (msg: JsonRpcNotificationMessage): void => {
    // 新建线程在获得真实 threadId 前，忽略共享 App-Server 上其他线程的无关通知，避免误锁存 externalActivityBeforeSend
    if (!threadId) return;
    const params = asRecord(msg.params) ?? {};
    const msgThreadId = nonEmptyString(params['threadId']) ?? nonEmptyString(asRecord(params['thread'])?.['id']);
    const msgTurnId = nonEmptyString(params['turnId']) ?? nonEmptyString(asRecord(params['turn'])?.['id']);
    if (msgThreadId && msgThreadId !== threadId) return;

    if (!sentTurnStart) {
      if (msg.method === 'turn/started' || msg.method === 'turn/steered') externalActivityBeforeSend = true;
      return;
    }
    if (bufferingBeforeTurnId) {
      bufferedPreTurnEvents.push({ kind: 'notification', msg });
      return;
    }

    if (msg.method === 'model/rerouted') {
      if (sentTurnStart && threadId && turnId && msgThreadId === threadId && msgTurnId === turnId) {
        const toModel = nonEmptyString(params['toModel']) ?? nonEmptyString(params['model']);
        warnings.push('model_rerouted');
        if (toModel) {
          observed.model = toModel;
          observed.effort = null;
        }
        bumpActivity(true);
      }
      return;
    }
    if (msg.method === 'turn/steered' || msg.method === 'human/steered') {
      if (!msgTurnId || !turnId || msgTurnId === turnId) {
        warnings.push('human_steered');
        bumpActivity(true);
      }
      return;
    }
    if (msgTurnId && turnId && msgTurnId !== turnId) return;

    if (msg.method === 'turn/completed') {
      const done = parseCodexTurnCompletedNotification(params);
      agentItems.push(...done.items);
      if (done.outputText) turnFallbackOutputText = done.outputText;
      turnTerminalStatus = done.status;
      if (done.errorMessage !== null) turnTerminalError = done.errorMessage;
      bumpActivity(true);
      return;
    }

    const parsedAgentItem =
      msg.method === 'item/completed' || msg.method === 'item/updated' || msg.method === 'agent/message'
        ? parseAgentItemRecord(params['item'] ?? params, `item-${agentItems.length}`)
        : null;
    if (parsedAgentItem) agentItems.push(parsedAgentItem);
    const classified = classifyCodexNotificationActivity(msg.method, params, parsedAgentItem);
    if (classified.resetsInteractionDenials) consecutiveInteractionDenials = 0;
    if (classified.countsAsActivity) {
      bumpActivity(true);
      if (classified.activityLabel) context.hooks?.onActivity?.(classified.activityLabel, undefined, msg.method);
    }
  };

  const recordInteractionDenial = (scope: { readonly threadId: string | null; readonly turnId: string | null }): void => {
    if (sentTurnStart && threadId !== null && turnId !== null && scope.threadId === threadId && scope.turnId === turnId) {
      consecutiveInteractionDenials += 1;
      if (consecutiveInteractionDenials >= maxInteractionDenials && !interactionLoopBroken) {
        interactionLoopBroken = true;
        warnings.push('interaction_denial_limit_exceeded');
        bumpActivity(false);
      }
    }
  };

  const handleServerRequest = async (req: JsonRpcRequestMessage): Promise<void> => {
    if (!mainConn) return;
    const scope = extractCodexRequestScopeIds(req.params);
    if (scope.threadId !== null && threadId !== null && scope.threadId !== threadId) {
      await mainConn.transport.sendError(req.id, -32602, 'Invalid params: threadId mismatch').catch(() => {});
      return;
    }
    if (isCodexInteractiveMethod(req.method)) {
      warnings.push(`interaction_unavailable:${req.method}`);
      if (sentTurnStart && threadId !== null) {
        if (bufferingBeforeTurnId) {
          if (scope.threadId === threadId) bufferedPreTurnEvents.push({ kind: 'interaction_denial', scope });
        } else {
          recordInteractionDenial(scope);
        }
      }
      await mainConn.transport
        .sendError(req.id, -32000, 'interaction_unavailable', { reason: 'interaction_unavailable' })
        .catch(() => {});
      return;
    }
    await mainConn.transport.sendError(req.id, -32601, `Method not found: ${req.method}`).catch(() => {});
  };

  const waitUntilWakeOrTimeout = (ms: number): Promise<void> =>
    waitForCodexWakeOrTimeout(ms, wakeWaiters, () => turnTerminalStatus !== null || disconnected || interactionLoopBroken);

  const performReadOnlyThreadRead = async (
    targetThreadId: string,
    hardDeadlineAt: number,
  ): Promise<unknown> => {
    try {
      const res = await performCodexReadOnlyThreadRead({
        targetThreadId,
        hardDeadlineAt,
        now,
        executable: options.executable,
        cwd: options.cwd,
        baseEnv: options.baseEnv,
        platform: options.platform,
        rpcTimeoutMs,
        stopBudgetMs,
        buildSpawnSpec: options.buildSpawnSpec,
        spawnFn: options.spawnFn,
      });
      readbackStopEvidence = res.stopEvidence;
      return res.rawRead;
    } catch (err) {
      const ev = (err as { readbackStopEvidence?: StopEvidence } | null)?.readbackStopEvidence;
      if (ev) readbackStopEvidence = ev;
      throw err;
    }
  };

  const adoptReadbackFinal = (rawRead: unknown, targetTurnId: string): boolean => {
    const readTid = extractThreadIdFromPayload(rawRead);
    if (readTid && threadId && readTid !== threadId) return false;
    const extracted = extractTurnOutcomeFromThread(rawRead, targetTurnId);
    if (extracted.found && !extracted.isActive) {
      turnTerminalStatus = extracted.status;
      if (extracted.finalText.length > 0) {
        agentItems.length = 0;
        agentItems.push({ id: '__readback_final__', phase: 'final_answer', text: extracted.finalText });
        turnFallbackOutputText = extracted.finalText;
      }
      return true;
    }
    return false;
  };

  const run = async (): Promise<DriverRunOutcomePort> => {
    try {
      await context.hooks?.assertCurrent?.();

      mainConn = spawnCodexConnection({
        executable: options.executable,
        cwd: options.cwd,
        baseEnv: options.baseEnv,
        platform: options.platform,
        rpcTimeoutMs,
        stopBudgetMs,
        mode: 'main',
        buildSpawnSpec: options.buildSpawnSpec,
        spawnFn: options.spawnFn,
        onNotification: processNotification,
        onRequest: handleServerRequest,
        onDisconnect: () => {
          disconnected = true;
          bumpActivity(false);
        },
      });

      await initializeCodexTransport(mainConn.transport, rpcTimeoutMs);

      if (resumeThreadId) {
        if (continuityRequired) {
          let preRead: unknown;
          try {
            preRead = await mainConn.transport.request(
              'thread/read',
              { threadId: resumeThreadId, includeTurns: true },
              { timeoutMs: rpcTimeoutMs },
            );
          } catch (err) {
            return await finish(
              {
                status: 'blocked',
                reason: 'external_thread_activity',
                message: `续聊前 thread/read 失败：${err instanceof Error ? err.message : String(err)}`,
                preStartBlocked: true,
                bindingPatch: currentBinding(false),
              },
              'pre_resume_read_failed',
            );
          }
          const preCheck = validateCodexThreadReadState({
            rawRead: preRead,
            expectedThreadId: resumeThreadId,
            externalActivityBeforeSend,
            expectedLastTurnId,
            expectEmptyThreadHistory,
            bindingPatch: currentBinding(false),
            stageLabel: '续聊前首次',
          });
          if (!preCheck.ok) return await finish(preCheck.outcome, preCheck.stopCause);
        }

        let resumeRes: unknown;
        try {
          resumeRes = await mainConn.transport.request('thread/resume', { threadId: resumeThreadId }, { timeoutMs: rpcTimeoutMs });
        } catch (err) {
          if (isCodexActiveWriterError(err)) {
            return await finish(
              { status: 'blocked', reason: 'busy', message: `thread/resume 遇活跃写者冲突：${err instanceof Error ? err.message : String(err)}`, preStartBlocked: true, bindingPatch: currentBinding(false) },
              'busy',
            );
          }
          return await finish(
            { status: 'failed', reason: 'resume_failed', message: `thread/resume 失败：${err instanceof Error ? err.message : String(err)}`, preStartBlocked: true, bindingPatch: currentBinding(false) },
            'resume_failed',
          );
        }
        const returnedId = extractThreadIdFromPayload(resumeRes);
        if (returnedId && returnedId !== resumeThreadId) {
          return await finish(
            {
              status: 'unknown',
              reason: 'thread_mismatch',
              message: `thread/resume 返回了不匹配的 threadId（expected=${resumeThreadId}, actual=${returnedId}）。`,
              bindingPatch: currentBinding(false),
            },
            'thread_mismatch',
          );
        }
        threadId = returnedId ?? resumeThreadId;
        mergeCodexObservedFromPayload(observed, resumeRes);
      } else {
        if (!effectiveEphemeral) {
          try {
            const projects = await listAllDesktopProjects(mainConn.transport, rpcTimeoutMs);
            const projectMatchCwd =
              nonEmptyString(context.worktree?.sourceCheckoutRoot) ?? options.cwd;
            const matched = matchDesktopProject(projects, {
              cwd: projectMatchCwd,
              explicitProject: context.projectName,
              fallbackProjectName: context.fallbackProjectName,
              platform: options.platform,
            });
            if (matched) desktopProjectId = matched.id;
            else warnings.push('desktop_project_unmatched');
          } catch {
            warnings.push('desktop_project_list_failed');
          }
        }

        const startParams: Record<string, unknown> = {
          cwd: options.cwd,
          ephemeral: effectiveEphemeral,
          threadSource: 'user',
          ...(desktopProjectId ? { projectId: desktopProjectId } : {}),
          ...(requestedModel ? { model: requestedModel, allowProviderModelFallback: false } : {}),
          ...(requestedEffort ? { config: { model_reasoning_effort: requestedEffort } } : {}),
        };
        const startRes = await mainConn.transport.request<unknown>('thread/start', startParams, { timeoutMs: rpcTimeoutMs });
        const newThreadId = extractThreadIdFromPayload(startRes);
        if (!newThreadId) {
          return await finish(
            { status: 'failed', reason: 'thread_start_missing_id', message: 'thread/start 未返回有效 threadId。', preStartBlocked: true },
            'thread_start_failed',
          );
        }
        threadId = newThreadId;
        mergeCodexObservedFromPayload(observed, startRes);

        if (options.ephemeral && extractExplicitEphemeralFlag(startRes) === false) {
          effectiveEphemeral = false;
          return await finish(
            {
              status: 'failed',
              reason: 'ephemeral_unsupported',
              message: '请求临时线程但服务端显式返回 ephemeral=false，已中止投递。',
              preStartBlocked: true,
              bindingPatch: currentBinding(false),
            },
            'ephemeral_unsupported',
          );
        }
      }

      // ① onBound（无 turnId，无 deliveredSource*）
      await context.hooks?.onBound?.(currentBinding(false));

      if (!resumeThreadId && !effectiveEphemeral) {
        const title = nonEmptyString(context.threadTitle);
        if (!title) {
          warnings.push('thread_title_missing');
        } else {
          await mainConn.transport
            .request('thread/name/set', { threadId, name: title }, { timeoutMs: rpcTimeoutMs })
            .catch(() => { warnings.push('thread_name_set_failed'); });
        }
      } else if (resumeThreadId) {
        if ((requestedModel !== null && observed.model !== requestedModel) || (requestedEffort !== null && observed.effort !== requestedEffort)) {
          await context.hooks?.assertCurrent?.();
          await mainConn.transport
            .request(
              'thread/settings/update',
              { threadId, ...(requestedModel ? { model: requestedModel } : {}), ...(requestedEffort ? { effort: requestedEffort } : {}) },
              { timeoutMs: rpcTimeoutMs },
            )
            .catch(() => { warnings.push('thread_settings_update_failed'); });
        }
      }

      // ② onBeforeSend(currentBinding(false))（仍无 turnId）
      await context.hooks?.onBeforeSend?.({ binding: currentBinding(false), sessionKey: context.sessionKey });

      // ③ 最终 thread/read：仅需要连续性校验时传 includeTurns:true，新建线程/临时线程传 false 避免尚未物化 rollout 报错
      let finalRead: unknown = null;
      let readUnsupported = false;
      try {
        finalRead = await mainConn.transport.request(
          'thread/read',
          { threadId, includeTurns: continuityRequired },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        if (continuityRequired) {
          return await finish(
            { status: 'blocked', reason: 'external_thread_activity', message: `投递前 thread/read 失败：${err instanceof Error ? err.message : String(err)}`, preStartBlocked: true, bindingPatch: currentBinding(false) },
            'external_thread_activity',
          );
        }
        if (err instanceof AcpRpcError && err.code === -32601) readUnsupported = true;
        else {
          return await finish(
            { status: 'unknown', reason: 'pre_send_check_failed', message: `投递前 thread/read 异常：${err instanceof Error ? err.message : String(err)}`, bindingPatch: currentBinding(false) },
            'pre_send_check_failed',
          );
        }
      }

      if (!readUnsupported) {
        const finalCheck = validateCodexThreadReadState({
          rawRead: finalRead,
          expectedThreadId: threadId,
          externalActivityBeforeSend,
          expectedLastTurnId,
          expectEmptyThreadHistory,
          bindingPatch: currentBinding(false),
          stageLabel: '最终',
        });
        if (!finalCheck.ok) return await finish(finalCheck.outcome, finalCheck.stopCause);
        mergeCodexObservedFromPayload(observed, finalRead);
      } else if (externalActivityBeforeSend) {
        return await finish(
          { status: 'blocked', reason: 'busy', message: '发送前检测到外部 turn 活动。', preStartBlocked: true, bindingPatch: currentBinding(false) },
          'busy',
        );
      }

      await context.hooks?.assertCurrent?.();

      // 最终异步等待后、发送 turn/start 前再次复核已锁存的外部活动，封堵抢占竞态窗口
      if (externalActivityBeforeSend) {
        return await finish(
          { status: 'blocked', reason: 'busy', message: '发送前最终核查检测到外部 turn 活动，拒绝投递。', preStartBlocked: true, bindingPatch: currentBinding(false) },
          'busy',
        );
      }

      // ④ turn/start（仅凭 RPC 响应确认 turnId）
      sentTurnStart = true;
      bufferingBeforeTurnId = true;
      let turnStartRes: unknown;
      try {
        turnStartRes = await mainConn.transport.request(
          'turn/start',
          {
            threadId,
            input: [{ type: 'text', text: options.promptText }],
            ...(requestedModel ? { model: requestedModel } : {}),
            ...(requestedEffort ? { effort: requestedEffort } : {}),
          },
          { timeoutMs: rpcTimeoutMs },
        );
      } catch (err) {
        const sawTurnStarted = bufferedPreTurnEvents.some(
          (ev) => ev.kind === 'notification' && ev.msg.method === 'turn/started',
        );
        if (isCodexActiveWriterError(err) && !sawTurnStarted) {
          return await finish(
            { status: 'blocked', reason: 'busy', message: `turn/start 遇活跃写者拒绝：${err instanceof Error ? err.message : String(err)}`, preStartBlocked: true, bindingPatch: currentBinding(false) },
            'busy',
          );
        }
        return await finish(
          { status: 'unknown', reason: 'turn_start_failed', message: `turn/start 失败：${err instanceof Error ? err.message : String(err)}`, bindingPatch: currentBinding(false) },
          'turn_start_failed',
        );
      }

      const confirmedTurnId = extractTurnIdFromStartResponse(turnStartRes);
      if (!confirmedTurnId) {
        return await finish(
          { status: 'unknown', reason: 'missing_turn_id', message: 'turn/start RPC 响应缺少 turnId，禁止凭通知冒认。', bindingPatch: currentBinding(false) },
          'missing_turn_id',
        );
      }

      turnId = confirmedTurnId;
      bufferingBeforeTurnId = false;
      for (const buffered of bufferedPreTurnEvents.splice(0, bufferedPreTurnEvents.length)) {
        if (buffered.kind === 'notification') processNotification(buffered.msg);
        else recordInteractionDenial(buffered.scope);
      }

      // ⑤ onStarted(currentBinding(true))
      // 此时 turn/start 已获服务端确权且 stop==='external' 无法中止远端轮次，记账失败必须落 unknown 保留锁与绑定待核实
      try {
        await context.hooks?.onStarted?.({ activityText: 'turn_started', binding: currentBinding(true) });
      } catch (err) {
        return await finish(
          {
            status: 'unknown',
            reason: 'start_record_failed',
            message: `Codex 投递后 onStarted 记账失败（远端轮次可能仍在执行，保留占位待核实）：${err instanceof Error ? err.message : String(err)}`,
            bindingPatch: currentBinding(true),
          },
          'start_record_failed',
        );
      }

      const hardDeadlineAt = now() + hardTimeoutMs;
      let silenceExtensionsUsed = 0;
      let lastActivityAt = now();
      let seenVersion = activityVersion;

      while (turnTerminalStatus === null && !interactionLoopBroken) {
        const currentNow = now();
        if (currentNow >= hardDeadlineAt) break;

        if (disconnected) {
          if (!effectiveEphemeral) {
            try {
              const readRes = await performReadOnlyThreadRead(threadId, hardDeadlineAt);
              if (now() <= hardDeadlineAt && adoptReadbackFinal(readRes, turnId)) break;
            } catch {
              // 补读失败或超硬截止后统一按硬截止/断线收口
            }
            if (now() >= hardDeadlineAt) break;
          }
          return await finish(
            { status: 'unknown', reason: 'connection_lost', message: '连接中断且未观测到目标轮终态。', bindingPatch: currentBinding(true) },
            'connection_lost',
          );
        }

        if (activityVersion !== seenVersion) {
          seenVersion = activityVersion;
          lastActivityAt = currentNow;
          silenceExtensionsUsed = 0;
        }

        const silenceElapsed = currentNow - lastActivityAt;
        if (silenceElapsed >= silenceWindowMs) {
          if (effectiveEphemeral || silenceExtensionsUsed >= maxSilenceExtensions) {
            return await finish(
              { status: 'unknown', reason: 'turn_timeout', message: '超过静默窗口上限未完成。', bindingPatch: currentBinding(true) },
              'turn_timeout',
            );
          }
          const probeTimeoutMs = Math.min(rpcTimeoutMs, Math.max(1, hardDeadlineAt - now()));
          let stillActive = false;
          const raceResult = await raceCodexProbeWithWake(
            mainConn.transport.request('thread/read', { threadId, includeTurns: true }, { timeoutMs: probeTimeoutMs }),
            wakeWaiters,
            () => turnTerminalStatus !== null || disconnected || interactionLoopBroken || activityVersion !== seenVersion,
          );
          if (raceResult.kind === 'probe' && raceResult.ok) {
            if (adoptReadbackFinal(raceResult.res, turnId)) break;
            const probeTid = extractThreadIdFromPayload(raceResult.res);
            stillActive =
              (!probeTid || probeTid === threadId) &&
              extractTurnOutcomeFromThread(raceResult.res, turnId).isActive;
          }
          // 探活期间若已收到真实终帧、触发交互拒收熔断、发生断线或收到同轮新活动，优先按真实状态推进，绝不误报 turn_timeout
          if (turnTerminalStatus !== null || interactionLoopBroken) break;
          if (disconnected) continue;
          if (activityVersion !== seenVersion) {
            seenVersion = activityVersion;
            lastActivityAt = now();
            silenceExtensionsUsed = 0;
            continue;
          }
          if (now() >= hardDeadlineAt) break;
          if (!stillActive) {
            return await finish(
              { status: 'unknown', reason: 'turn_timeout', message: '静默探活未能确认目标轮次活跃。', bindingPatch: currentBinding(true) },
              'turn_timeout',
            );
          }
          silenceExtensionsUsed += 1;
          lastActivityAt = now();
          continue;
        }

        await waitUntilWakeOrTimeout(Math.min(hardDeadlineAt - currentNow, silenceWindowMs - silenceElapsed));
      }

      if (turnTerminalStatus === null) {
        if (interactionLoopBroken) {
          return await finish(
            buildCodexInteractionLimitOutcome({
              consecutiveDenials: consecutiveInteractionDenials,
              maxDenials: maxInteractionDenials,
              bindingPatch: currentBinding(true),
            }),
            'interaction_unavailable',
          );
        }
        return await finish(
          { status: 'unknown', reason: 'turn_timeout', message: '达到 Codex 硬时间上限且未观测到终态。', bindingPatch: currentBinding(true) },
          'turn_timeout',
        );
      }
      if (turnTerminalStatus === 'interrupted' || turnTerminalStatus === 'cancelled') {
        return await finish(
          { status: 'cancelled', reason: 'interrupted_in_desktop', message: 'Codex 轮次在外部桌面端被中断。', bindingPatch: currentBinding(true) },
          'interrupted',
        );
      }
      if (turnTerminalStatus === 'failed' || turnTerminalStatus === 'error') {
        return await finish(
          { status: 'failed', reason: 'turn_failed', message: turnTerminalError ?? 'Codex 轮次执行失败。', bindingPatch: currentBinding(true) },
          'turn_failed',
        );
      }

      let finalReport = collectCodexFinalReport(agentItems, turnFallbackOutputText);
      if (finalReport.length === 0 && !effectiveEphemeral && mainConn && !disconnected) {
        try {
          const readRes = await mainConn.transport.request('thread/read', { threadId, includeTurns: true }, { timeoutMs: rpcTimeoutMs });
          const readTid = extractThreadIdFromPayload(readRes);
          if (!readTid || readTid === threadId) {
            const extracted = extractTurnOutcomeFromThread(readRes, turnId);
            if (extracted.finalText.length > 0) finalReport = extracted.finalText;
          }
        } catch {
          // 交由 empty_output 兜底
        }
      }
      if (finalReport.length === 0) {
        return await finish(
          { status: 'unknown', reason: 'empty_output', message: 'Codex 轮次完成但未产出有效终稿。', bindingPatch: currentBinding(true) },
          'empty_output',
        );
      }

      return await finish(
        buildCodexCompletedOutcome({
          runId: context.runId,
          runsDir: context.runsDir,
          reportText: finalReport,
          effectiveEphemeral,
          threadId,
          bindingPatch: currentBinding(true),
        }),
        'completed',
      );
    } catch (err) {
      if (!sentTurnStart && err instanceof Error && err.name === 'CancelledBeforeSendAbort') {
        return await finish(
          {
            status: 'cancelled',
            reason: 'cancelled_before_send',
            message: err.message,
            bindingPatch: currentBinding(false),
          },
          'cancelled',
        );
      }
      return await finish(
        {
          status: sentTurnStart ? 'unknown' : 'failed',
          reason: sentTurnStart ? 'connection_lost' : 'codex_session_error',
          message: err instanceof Error ? err.message : String(err),
          preStartBlocked: !sentTurnStart ? true : undefined,
          bindingPatch: currentBinding(sentTurnStart),
        },
        'error',
      );
    }
  };

  const waitPromise = run();
  return {
    runId: context.runId,
    capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
    get endTurnReceived(): boolean {
      return turnTerminalStatus === 'completed';
    },
    async stop(): Promise<StopEvidence | null> {
      return null;
    },
    wait(): Promise<DriverRunOutcomePort> {
      return waitPromise;
    },
  };
}
