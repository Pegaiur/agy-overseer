// packages/drivers/src/codex-gpt-session.ts — Codex App-Server 会话执行引擎（6 步投递、连续性核查、活跃度、断线单次只读补读与 8s 退出核实）

import type {
  DriverRunHandlePort,
  DriverRunOutcomePort,
  StopEvidence,
} from '@ovsr/protocol';
import {
  JsonRpcError,
  recordBoundedTransportWarning,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
  type JsonRpcTransportDiagnostic,
} from './json-rpc-transport.ts';
import { createUnstartedStopEvidence } from './acp-lifecycle-helpers.ts';
import { STATIC_DRIVER_CAPABILITIES } from './capabilities.ts';
import {
  CODEX_APP_SERVER_ARGS,
  applyCodexPreSendThreadMetadata,
  buildCodexThreadStartParams,
  dispatchCodexServerRequest,
  initializeCodexTransport,
  parseCodexTurnCompletedNotification,
  performCodexReadOnlyThreadRead,
  raceCodexProbeWithWake,
  resolveCodexDesktopProjectId,
  spawnCodexConnection,
  validateCodexThreadReadState,
  waitForCodexWakeOrTimeout,
  type CodexConnectionHandle,
  type CodexSessionOptions,
  type CodexSessionTimings,
  type CodexSpawnSpec,
} from './codex-gpt-connection.ts';
import {
  buildCodexDisposedOutcome,
  buildCodexPreStartDeadlineOutcome,
  extractMatchedCodexTurnReadback,
  finalizeCodexSessionOutcome,
  normalizeCodexTerminalStatus,
  resolveCodexCaughtSessionOutcome,
  settleCodexTurnAfterLoop,
} from './codex-gpt-outcome.ts';
import {
  CODEX_DEFAULT_HARD_TIMEOUT_MS,
  CODEX_DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS,
  CODEX_DEFAULT_MAX_SILENCE_EXTENSIONS,
  CODEX_DEFAULT_RPC_TIMEOUT_MS,
  CODEX_DEFAULT_SILENCE_WINDOW_MS,
  asRecord,
  buildCodexCurrentBinding,
  classifyCodexNotificationActivity,
  classifyCodexRequestScope,
  computeCodexHardDeadlineAt,
  extractCodexRequestScopeIds,
  extractExplicitEphemeralFlag,
  extractThreadIdFromPayload,
  extractTurnIdFromStartResponse,
  extractTurnOutcomeFromThread,
  isCodexActiveWriterError,
  isCodexInteractiveMethod,
  isCodexThreadBusy,
  mergeCodexObservedFromPayload,
  nonEmptyString,
  parseAgentItemRecord,
  remainingCodexRpcTimeoutMs,
  remainingOptionalCodexRpcTimeoutMs,
  resolveCodexResumeTitleRefresh,
  type CodexAgentItemRecord,
  type CodexObservedState,
} from './codex-gpt-protocol.ts';

export {
  CODEX_APP_SERVER_ARGS,
  initializeCodexTransport,
  spawnCodexConnection,
  type CodexSessionOptions,
  type CodexSessionTimings,
  type CodexSpawnSpec,
};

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
  let bindingAccepted = false;
  let turnId: string | null = null;
  let effectiveEphemeral = options.ephemeral;
  let desktopProjectId: string | null = null;
  let threadTitleKind: 'blind_placeholder' | 'topic' | null | undefined = undefined;
  let shouldRefreshTitle = false;
  let externalTitleChangedBeforeSend = false;
  let selfRenamingThread = false;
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
  let readbackConn: CodexConnectionHandle | null = null;
  let readbackStopEvidence: StopEvidence | null = null;
  let locallyDisposed = false;
  const registerReadbackConn = (c: CodexConnectionHandle): (() => void) => {
    readbackConn = c;
    if (locallyDisposed) void c.closeAndVerify('driver_dispose');
    return () => { if (readbackConn === c) readbackConn = null; };
  };
  const unregisterDisposer = options.registerLocalDisposer?.(async () => {
    locallyDisposed = true; disconnected = true; bumpActivity(false);
    await Promise.allSettled([
      ...(mainConn ? [mainConn.closeAndVerify('driver_dispose')] : []),
      ...(readbackConn ? [readbackConn.closeAndVerify('driver_dispose')] : []),
    ]);
  });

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
        threadTitleKind,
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
    unregisterDisposer?.();
    const mainEvidence = mainConn
      ? await mainConn.closeAndVerify(stopCause)
      : createUnstartedStopEvidence();
    return finalizeCodexSessionOutcome({
      baseOutcome,
      mainEvidence,
      readbackStopEvidence,
      warnings,
    });
  };

  const processNotification = (msg: JsonRpcNotificationMessage): void => {
    // 新建线程在获得真实 threadId 前，忽略共享 App-Server 上其他线程的无关通知，避免误锁存 externalActivityBeforeSend
    if (!threadId) return;
    const params = asRecord(msg.params) ?? {};
    const msgThreadId = nonEmptyString(params['threadId']) ?? nonEmptyString(asRecord(params['thread'])?.['id']);
    const msgTurnId = nonEmptyString(params['turnId']) ?? nonEmptyString(asRecord(params['turn'])?.['id']);
    if (msgThreadId && msgThreadId !== threadId) return;

    if (!sentTurnStart) {
      if (msg.method === 'turn/started' || msg.method === 'turn/steered') {
        externalActivityBeforeSend = true;
      } else if (msg.method === 'thread/name/updated' && !selfRenamingThread) {
        externalTitleChangedBeforeSend = true;
      }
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
    if (classified.resetsInteractionDenials && !interactionLoopBroken) consecutiveInteractionDenials = 0;
    if (classified.countsAsActivity) {
      bumpActivity(true);
      if (classified.activityLabel) context.hooks?.onActivity?.(classified.activityLabel, undefined, msg.method);
    }
  };

  const recordInteractionDenial = (scope: { readonly threadId: string | null; readonly turnId: string | null }): void => {
    if (sentTurnStart && threadId !== null && turnId !== null && classifyCodexRequestScope(scope, { threadId, turnId }) === 'match') {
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
    await dispatchCodexServerRequest({
      transport: mainConn.transport,
      req,
      threadId,
      turnId,
      sentTurnStart,
      bufferingBeforeTurnId,
      extractScope: extractCodexRequestScopeIds,
      isInteractive: isCodexInteractiveMethod,
      onWarning: (w) => warnings.push(w),
      onBufferInteractionDenial: (scope) => bufferedPreTurnEvents.push({ kind: 'interaction_denial', scope }),
      onRecordInteractionDenial: recordInteractionDenial,
    });
  };

  const recordTransportDiagnostic = (diag: JsonRpcTransportDiagnostic): void => {
    recordBoundedTransportWarning(warnings, diag);
  };

  const waitUntilWakeOrTimeout = (ms: number): Promise<void> =>
    waitForCodexWakeOrTimeout(ms, wakeWaiters, () => turnTerminalStatus !== null || disconnected || interactionLoopBroken);

  const adoptReadbackFinal = (rawRead: unknown, targetTurnId: string): boolean => {
    const matched = extractMatchedCodexTurnReadback({ rawRead, expectedThreadId: threadId, targetTurnId });
    if (!matched || !matched.isTerminal) return false;
    turnTerminalStatus = matched.status;
    if (normalizeCodexTerminalStatus(matched.status) === 'completed' && matched.finalText.length > 0) {
      agentItems.length = 0;
      agentItems.push({ id: '__readback_final__', phase: 'final_answer', text: matched.finalText });
      turnFallbackOutputText = matched.finalText;
    }
    return true;
  };

  const run = async (): Promise<DriverRunOutcomePort> => {
    // 发送前阶段仅受外部绝对 context.deadlineAt 约束（不把运行期 hardTimeoutMs 提前扣在进程握手阶段）；
    // 发送后运行期与回读阶段受 hardDeadlineAt = min(now + hardTimeoutMs, context.deadlineAt) 双重封顶
    const externalDeadlineAt =
      typeof context.deadlineAt === 'number' && Number.isFinite(context.deadlineAt)
        ? context.deadlineAt
        : undefined;
    let lastPreSendCappedByDeadline = false;
    const preSendRpcTimeoutMs = (): number => {
      const currentNow = now();
      const t = remainingOptionalCodexRpcTimeoutMs(externalDeadlineAt, currentNow, rpcTimeoutMs);
      lastPreSendCappedByDeadline =
        externalDeadlineAt !== undefined && externalDeadlineAt - currentNow <= rpcTimeoutMs;
      return t;
    };
    const isPreSendExternalTimeout = (err: unknown): boolean =>
      !sentTurnStart &&
      externalDeadlineAt !== undefined &&
      err instanceof JsonRpcError &&
      err.code === 'ETIMEDOUT' &&
      (lastPreSendCappedByDeadline || now() >= externalDeadlineAt);
    const finishPreStartDeadline = (): Promise<DriverRunOutcomePort> =>
      finish(buildCodexPreStartDeadlineOutcome(currentBinding(false)), 'deadline_exceeded');
    const finishPreStartBusy = (message: string): Promise<DriverRunOutcomePort> =>
      finish(
        { status: 'blocked', reason: 'busy', message, preStartBlocked: true, bindingPatch: currentBinding(false) },
        'busy',
      );

    try {
      await context.hooks?.assertCurrent?.();
      if (preSendRpcTimeoutMs() <= 0) return await finishPreStartDeadline();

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
        onDiagnostic: recordTransportDiagnostic,
        onDisconnect: () => {
          disconnected = true;
          bumpActivity(false);
        },
      });

      if (locallyDisposed) return await finish(buildCodexDisposedOutcome(currentBinding(false)), 'driver_dispose');
      // 进程启动完成后重算握手剩余时间，避免启动耗时叠加突破外部期限
      const initTimeoutMs = preSendRpcTimeoutMs();
      if (initTimeoutMs <= 0) return await finishPreStartDeadline();
      await initializeCodexTransport(mainConn.transport, initTimeoutMs);

      if (resumeThreadId) {
        let preRead: unknown = undefined;
        if (continuityRequired) {
          const preReadTimeoutMs = preSendRpcTimeoutMs();
          if (preReadTimeoutMs <= 0) return await finishPreStartDeadline();
          try {
            preRead = await mainConn.transport.request(
              'thread/read',
              { threadId: resumeThreadId, includeTurns: true },
              { timeoutMs: preReadTimeoutMs },
            );
          } catch (err) {
            if (isPreSendExternalTimeout(err)) return await finishPreStartDeadline();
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

        const resumeTimeoutMs = preSendRpcTimeoutMs();
        if (resumeTimeoutMs <= 0) return await finishPreStartDeadline();
        let resumeRes: unknown;
        try {
          resumeRes = await mainConn.transport.request('thread/resume', { threadId: resumeThreadId }, { timeoutMs: resumeTimeoutMs });
        } catch (err) {
          if (isPreSendExternalTimeout(err)) return await finishPreStartDeadline();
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
        if (externalActivityBeforeSend || isCodexThreadBusy(resumeRes)) {
          return await finishPreStartBusy('thread/resume 返回目标 Codex 线程繁忙或检测到外部活动，拒绝干扰外部写者。');
        }
        const expectedBlind = !effectiveEphemeral ? nonEmptyString(context.expectedBlindTitle) : null;
        if (expectedBlind) {
          ({ shouldRefreshTitle, threadTitleKind } = resolveCodexResumeTitleRefresh({
            expectedBlind,
            resumeRes,
            preRead,
            externalTitleChangedBeforeSend,
          }));
        }
      } else {
        if (!effectiveEphemeral) {
          const projRes = await resolveCodexDesktopProjectId({
            transport: mainConn.transport,
            cwd: nonEmptyString(context.worktree?.sourceCheckoutRoot) ?? options.cwd,
            explicitProject: context.projectName,
            fallbackProjectName: context.fallbackProjectName,
            platform: options.platform,
            preSendRpcTimeoutMs,
            isPreSendExternalTimeout,
            onWarning: (w) => warnings.push(w),
          });
          if (projRes.kind === 'deadline') return await finishPreStartDeadline();
          desktopProjectId = projRes.desktopProjectId;
        }

        const startTimeoutMs = preSendRpcTimeoutMs();
        if (startTimeoutMs <= 0) return await finishPreStartDeadline();
        const startParams = buildCodexThreadStartParams({
          cwd: options.cwd,
          ephemeral: effectiveEphemeral,
          desktopProjectId,
          requestedModel,
          requestedEffort,
        });
        const startRes = await mainConn.transport.request<unknown>('thread/start', startParams, { timeoutMs: startTimeoutMs });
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
        if (!effectiveEphemeral && context.threadTitleKind === 'blind_placeholder') {
          threadTitleKind = 'blind_placeholder';
        }
      }

      // ① onBound（无 turnId，无 deliveredSource*）；若 Store 拒绝新绑定则严禁在失败结算中回写被拒 threadId
      if (context.hooks?.onBound) {
        try {
          await context.hooks.onBound(currentBinding(false));
          bindingAccepted = true;
        } catch (err) {
          if (!bindingAccepted) threadId = null;
          throw err;
        }
      }

      const metaRes = await applyCodexPreSendThreadMetadata({
        transport: mainConn.transport, threadId, resumeThreadId, effectiveEphemeral,
        threadTitle: nonEmptyString(context.threadTitle), requestedModel, requestedEffort,
        observedModel: observed.model, observedEffort: observed.effort,
        initialShouldRefreshTitle: shouldRefreshTitle, initialThreadTitleKind: threadTitleKind,
        assertCurrent: context.hooks?.assertCurrent,
        isExternalActivityBeforeSend: () => externalActivityBeforeSend,
        isExternalTitleChangedBeforeSend: () => externalTitleChangedBeforeSend,
        preSendRpcTimeoutMs, isPreSendExternalTimeout,
        setSelfRenaming: (active) => { selfRenamingThread = active; },
        onWarning: (w) => { warnings.push(w); },
      });
      threadTitleKind = metaRes.threadTitleKind;
      if (metaRes.kind === 'deadline') return await finishPreStartDeadline();
      if (metaRes.kind === 'busy') return await finishPreStartBusy(metaRes.message);

      // ② onBeforeSend(currentBinding(false))（仍无 turnId）；若未经过 onBound 且本步拒绝绑定，同样禁止回写被拒 threadId
      if (context.hooks?.onBeforeSend) {
        try {
          await context.hooks.onBeforeSend({ binding: currentBinding(false), sessionKey: context.sessionKey });
          bindingAccepted = true;
        } catch (err) {
          if (!bindingAccepted) threadId = null;
          throw err;
        }
      }

      // ③ 最终 thread/read：仅需要连续性校验时传 includeTurns:true，新建线程/临时线程传 false 避免尚未物化 rollout 报错
      const finalPreReadTimeoutMs = preSendRpcTimeoutMs();
      if (finalPreReadTimeoutMs <= 0) return await finishPreStartDeadline();
      let finalRead: unknown = null;
      let readUnsupported = false;
      try {
        finalRead = await mainConn.transport.request(
          'thread/read',
          { threadId, includeTurns: continuityRequired },
          { timeoutMs: finalPreReadTimeoutMs },
        );
      } catch (err) {
        if (isPreSendExternalTimeout(err)) return await finishPreStartDeadline();
        if (continuityRequired) {
          return await finish(
            { status: 'blocked', reason: 'external_thread_activity', message: `投递前 thread/read 失败：${err instanceof Error ? err.message : String(err)}`, preStartBlocked: true, bindingPatch: currentBinding(false) },
            'external_thread_activity',
          );
        }
        if (err instanceof JsonRpcError && err.code === -32601) readUnsupported = true;
        else {
          return await finish(
            { status: 'unknown', reason: 'pre_send_check_failed', message: `投递前 thread/read 异常：${err instanceof Error ? err.message : String(err)}`, bindingPatch: currentBinding(false) },
            'pre_send_check_failed',
          );
        }
      }

      if (!readUnsupported) {
        const finalCheck = validateCodexThreadReadState({
          rawRead: finalRead, expectedThreadId: threadId, externalActivityBeforeSend,
          expectedLastTurnId, expectEmptyThreadHistory, bindingPatch: currentBinding(false), stageLabel: '最终',
        });
        if (!finalCheck.ok) return await finish(finalCheck.outcome, finalCheck.stopCause);
        mergeCodexObservedFromPayload(observed, finalRead);
      } else if (externalActivityBeforeSend) {
        return await finishPreStartBusy('发送前检测到外部 turn 活动。');
      }

      await context.hooks?.assertCurrent?.();

      // 最终异步等待后、发送 turn/start 前再次复核外部活动与绝对执行截止，封堵抢占与超期发单窗口
      if (externalActivityBeforeSend) {
        return await finishPreStartBusy('发送前最终核查检测到外部 turn 活动，拒绝投递。');
      }
      const turnStartTimeoutMs = preSendRpcTimeoutMs();
      if (turnStartTimeoutMs <= 0) return await finishPreStartDeadline();

      // ④ turn/start（同步 onResponse 锁存 turnId 拦截同 chunk 错轮请求，同时保持缓冲直到按序排空）
      sentTurnStart = true;
      bufferingBeforeTurnId = true;
      let confirmedTurnIdFromHook: string | null = null;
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
          {
            timeoutMs: turnStartTimeoutMs,
            onResponse: (rawRes) => {
              const cid = extractTurnIdFromStartResponse(rawRes);
              if (cid && turnId === null) {
                confirmedTurnIdFromHook = cid;
                turnId = cid;
              }
            },
          },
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

      const confirmedTurnId = confirmedTurnIdFromHook ?? extractTurnIdFromStartResponse(turnStartRes);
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

      const hardDeadlineAt = computeCodexHardDeadlineAt(now(), hardTimeoutMs, externalDeadlineAt);
      let silenceExtensionsUsed = 0;
      let lastActivityAt = now();
      let seenVersion = activityVersion;

      while (turnTerminalStatus === null && !interactionLoopBroken) {
        const currentNow = now();
        if (currentNow >= hardDeadlineAt) break;

        if (disconnected) {
          if (!effectiveEphemeral && !locallyDisposed) {
            const readRes = await performCodexReadOnlyThreadRead({
              targetThreadId: threadId, hardDeadlineAt, now, executable: options.executable,
              cwd: options.cwd, baseEnv: options.baseEnv, platform: options.platform,
              rpcTimeoutMs, stopBudgetMs, buildSpawnSpec: options.buildSpawnSpec,
              spawnFn: options.spawnFn, onDiagnostic: recordTransportDiagnostic, registerActiveConn: registerReadbackConn,
            });
            // 先保存停稳证据再判断成功与否，确保失败路径绝不丢失回读停稳证据
            readbackStopEvidence = readRes.stopEvidence;
            if (readRes.ok && now() <= hardDeadlineAt && adoptReadbackFinal(readRes.rawRead, turnId)) break;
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

      const confirmedTurnIdForFallback = turnId;
      const settledTurn = await settleCodexTurnAfterLoop({
        runId: context.runId,
        runsDir: context.runsDir,
        effectiveEphemeral,
        threadId,
        turnTerminalStatus,
        turnTerminalError,
        interactionLoopBroken,
        consecutiveInteractionDenials,
        maxInteractionDenials,
        agentItems,
        turnFallbackOutputText,
        bindingPatch: currentBinding(true),
        readFallbackFinalText: async () => {
          if (effectiveEphemeral || !mainConn || disconnected || !confirmedTurnIdForFallback) return null;
          const finalReadTimeoutMs = remainingCodexRpcTimeoutMs(hardDeadlineAt, now(), rpcTimeoutMs);
          if (finalReadTimeoutMs <= 0) return null;
          try {
            const readRes = await mainConn.transport.request(
              'thread/read',
              { threadId, includeTurns: true },
              { timeoutMs: finalReadTimeoutMs },
            );
            const matched = extractMatchedCodexTurnReadback({
              rawRead: readRes,
              expectedThreadId: threadId,
              targetTurnId: confirmedTurnIdForFallback,
            });
            if (matched && normalizeCodexTerminalStatus(matched.status) === 'completed' && matched.finalText.length > 0) {
              return matched.finalText;
            }
          } catch {
            // 交由 empty_output 兜底
          }
          return null;
        },
      });
      return await finish(settledTurn.outcome, settledTurn.stopCause);
    } catch (err) {
      if (isPreSendExternalTimeout(err)) return await finishPreStartDeadline();
      const caught = resolveCodexCaughtSessionOutcome({
        err,
        sentTurnStart,
        bindingPatch: currentBinding(sentTurnStart),
      });
      return await finish(caught.outcome, caught.stopCause);
    }
  };

  const waitPromise = run();
  return {
    runId: context.runId,
    capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
    get endTurnReceived(): boolean {
      return normalizeCodexTerminalStatus(turnTerminalStatus) === 'completed';
    },
    async stop(): Promise<StopEvidence | null> {
      return null;
    },
    wait(): Promise<DriverRunOutcomePort> {
      return waitPromise;
    },
  };
}
