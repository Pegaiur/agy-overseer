// packages/drivers/src/codex-gpt-liveness.ts — Codex 在线活性状态机、单一在途只读探活（早探活/按需核实/最终必读）与临时轮选项 A

import {
  mergeRunLiveness,
  type DriverRunOutcomePort,
  type DriverStartHooksPort,
  type RunLiveness,
  type StopEvidence,
} from '@ovsr/protocol';
import type {
  JsonRpcNotificationMessage,
  JsonRpcTransportDiagnostic,
} from './json-rpc-transport.ts';
import {
  parseCodexTurnCompletedNotification,
  performCodexReadOnlyThreadRead,
  raceCodexProbeWithWake,
  waitForCodexWakeOrTimeout,
  type CodexBuildSpawnSpecFn,
  type CodexConnectionHandle,
  type CodexSpawnFn,
} from './codex-gpt-connection.ts';
import {
  extractMatchedCodexTurnReadback,
  normalizeCodexTerminalStatus,
} from './codex-gpt-outcome.ts';
import {
  asRecord,
  classifyCodexNotificationActivity,
  extractCodexThreadStatusType,
  extractThreadIdFromPayload,
  extractTurnOutcomeFromThread,
  nonEmptyString,
  parseAgentItemRecord,
  remainingCodexRpcTimeoutMs,
  type CodexAgentItemRecord,
  type CodexObservedState,
} from './codex-gpt-protocol.ts';

export type CodexProbeTrigger =
  | 'early'
  | 'readback'
  | 'silence_window'
  | 'final_before_timeout'
  | 'fallback_empty_output';

export type CodexSingleFlightProbeOutcome =
  | { readonly kind: 'terminal' }
  | { readonly kind: 'active' }
  | { readonly kind: 'inactive'; readonly remoteState: string | null }
  | { readonly kind: 'ephemeral_status'; readonly remoteState: string | null }
  | { readonly kind: 'budget_exhausted' }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'error' };

export interface CodexLivenessCoordinatorOptions {
  readonly now: () => number;
  readonly rpcTimeoutMs: number;
  readonly hooks?: DriverStartHooksPort;
  readonly getMainConn: () => CodexConnectionHandle | null;
  readonly getThreadId: () => string | null;
  readonly getTurnId: () => string | null;
  readonly isEffectiveEphemeral: () => boolean;
  readonly isSentTurnStart: () => boolean;
  readonly isDisconnected: () => boolean;
  readonly isTerminalOrBroken: () => boolean;
  readonly isInteractionLoopBroken: () => boolean;
  readonly getHardDeadlineAt: () => number | null;
  readonly adoptReadbackFinal: (
    rawRead: unknown,
    targetTurnId: string,
    preExtracted?: ReturnType<typeof extractMatchedCodexTurnReadback>,
  ) => boolean;
  readonly wakeLoop: () => void;
}

export interface CodexLivenessCoordinator {
  recordNotificationActivity(input: {
    readonly activityLabel: string | null;
    readonly method: string;
    readonly livenessPhase?: string;
    readonly livenessKind?: string;
  }): void;
  recordInteractionDenied(safeTool: string): void;
  recordSilenceExtensionsUsed(count: number): void;
  getLiveness(): RunLiveness | undefined;
  probeSingleFlight(trigger: CodexProbeTrigger): Promise<CodexSingleFlightProbeOutcome>;
  requestReadback(): Promise<void>;
  flushPendingReadback(): void;
  clearPendingReadback(): void;
  readFallbackFinalText(): Promise<string | null>;
}

/**
 * 共享 Codex 在线活性快照与单一在途只读探活协调器：
 * - 持久轮（!effectiveEphemeral）：早探活、外部 requestReadback()、静默窗延长探活、延长耗尽前最终必读与空终稿兜底补读共享同一个在途 thread/read(includeTurns: true) Promise；
 * - 观察到 active 仅更新 liveness.remoteState='active' 与 lastProbeAt 并轻推 onActivity，绝不刷新 activityVersion / lastActivityAt / silenceExtensionsUsed；
 * - 响应到达后回写终态前必须二次复核绝对硬截止，绝不在超过 hardDeadlineAt 后采纳在线回读终态；
 * - 临时轮（选项 A：effectiveEphemeral）：严禁发 includeTurns: true，仅允许主连接存活时同连接 thread/read(includeTurns: false) 观测 thread.status.type，idle + turns:[] 绝不伪造完成。
 */
export function createCodexLivenessCoordinator(
  options: CodexLivenessCoordinatorOptions,
): CodexLivenessCoordinator {
  let liveness: RunLiveness | undefined;
  let inFlightProbe: Promise<CodexSingleFlightProbeOutcome> | null = null;
  let cachedCompletedFinalText: string | null = null;
  let pendingReadbackAfterTurnConfirm = false;

  const isoNow = (): string => new Date(options.now()).toISOString();

  const patchLiveness = (patch: RunLiveness): RunLiveness | undefined => {
    liveness = mergeRunLiveness(liveness, patch);
    return liveness;
  };

  const probeSingleFlight = (
    trigger: CodexProbeTrigger,
  ): Promise<CodexSingleFlightProbeOutcome> => {
    if (inFlightProbe) return inFlightProbe;

    const conn = options.getMainConn();
    const threadId = options.getThreadId();
    const turnId = options.getTurnId();
    const isFallbackEmpty = trigger === 'fallback_empty_output';
    if (
      !conn ||
      !threadId ||
      !turnId ||
      !options.isSentTurnStart() ||
      options.isDisconnected() ||
      options.isInteractionLoopBroken() ||
      (!isFallbackEmpty && options.isTerminalOrBroken())
    ) {
      return Promise.resolve({ kind: 'skipped' });
    }

    const ephemeral = options.isEffectiveEphemeral();
    if (isFallbackEmpty && ephemeral) {
      return Promise.resolve({ kind: 'skipped' });
    }

    const hardDeadlineAt = options.getHardDeadlineAt();
    const timeoutMs =
      hardDeadlineAt !== null
        ? remainingCodexRpcTimeoutMs(hardDeadlineAt, options.now(), options.rpcTimeoutMs)
        : options.rpcTimeoutMs;
    if (timeoutMs <= 0) {
      return Promise.resolve({ kind: 'budget_exhausted' });
    }

    const includeTurns = !ephemeral;

    let task!: Promise<CodexSingleFlightProbeOutcome>;
    task = (async (): Promise<CodexSingleFlightProbeOutcome> => {
      try {
        const rawRead = await conn.transport.request(
          'thread/read',
          { threadId, includeTurns },
          { timeoutMs },
        );
        // 响应到达后再次核验绝对硬截止（B3）：若事件循环或大包解析跨越截止时刻，严禁采纳在线回读终态
        const postDeadlineAt = options.getHardDeadlineAt();
        if (postDeadlineAt !== null && options.now() >= postDeadlineAt) {
          return { kind: 'budget_exhausted' };
        }
        const probeAt = isoNow();
        const readTid = extractThreadIdFromPayload(rawRead);
        if (readTid && readTid !== threadId) {
          return { kind: 'error' };
        }

        if (ephemeral) {
          // 临时轮选项 A：仅观测 thread.status.type，绝不把 idle + turns:[] 伪造为 completed
          const remoteState = extractCodexThreadStatusType(rawRead) ?? 'unknown';
          const next = patchLiveness({
            remoteState,
            lastProbeAt: probeAt,
          });
          options.hooks?.onActivity?.(
            remoteState === 'active' ? 'remote_active' : `remote_${remoteState}`,
            undefined,
            `probe:${trigger}`,
            { ...(next ? { liveness: next } : {}) },
          );
          return { kind: 'ephemeral_status', remoteState };
        }

        // 单次提取匹配轮次，再于缓存与采纳前二次复核绝对硬截止（B3），杜绝大包提取期间跨截止后采纳 completed
        const matched = extractMatchedCodexTurnReadback({
          rawRead,
          expectedThreadId: threadId,
          targetTurnId: turnId,
        });
        const beforeAdoptDeadlineAt = options.getHardDeadlineAt();
        if (beforeAdoptDeadlineAt !== null && options.now() >= beforeAdoptDeadlineAt) {
          return { kind: 'budget_exhausted' };
        }
        if (
          matched &&
          normalizeCodexTerminalStatus(matched.status) === 'completed' &&
          matched.finalText.length > 0
        ) {
          cachedCompletedFinalText = matched.finalText;
        }

        if (options.adoptReadbackFinal(rawRead, turnId, matched)) {
          patchLiveness({
            remoteState: 'terminal',
            lastProbeAt: probeAt,
          });
          options.wakeLoop();
          return { kind: 'terminal' };
        }

        const extracted = extractTurnOutcomeFromThread(rawRead, turnId);
        if (extracted.isActive) {
          const next = patchLiveness({
            remoteState: 'active',
            lastProbeAt: probeAt,
          });
          options.hooks?.onActivity?.('remote_active', undefined, `probe:${trigger}`, {
            ...(next ? { liveness: next } : {}),
          });
          return { kind: 'active' };
        }

        const fallbackState = extractCodexThreadStatusType(rawRead);
        const next = patchLiveness({
          ...(fallbackState ? { remoteState: fallbackState } : {}),
          lastProbeAt: probeAt,
        });
        if (fallbackState) {
          options.hooks?.onActivity?.(`remote_${fallbackState}`, undefined, `probe:${trigger}`, {
            ...(next ? { liveness: next } : {}),
          });
        }
        return { kind: 'inactive', remoteState: fallbackState };
      } catch {
        return { kind: 'error' };
      } finally {
        if (inFlightProbe === task) {
          inFlightProbe = null;
        }
      }
    })();

    inFlightProbe = task;
    return task;
  };

  return {
    recordNotificationActivity(input): void {
      const ts = isoNow();
      const next = patchLiveness({
        ...(input.livenessPhase ? { phase: input.livenessPhase } : {}),
        lastFrameAt: ts,
        lastProgressAt: ts,
        lastKind: input.livenessKind ?? input.method,
      });
      if (input.activityLabel) {
        options.hooks?.onActivity?.(input.activityLabel, undefined, input.method, {
          ...(next ? { liveness: next } : {}),
        });
      }
    },

    recordInteractionDenied(safeTool: string): void {
      const ts = isoNow();
      const next = patchLiveness({
        phase: 'interaction_denied',
        lastFrameAt: ts,
        lastKind: 'interaction_denied',
      });
      options.hooks?.onActivity?.(`interaction_unavailable:${safeTool}`, undefined, 'interaction_denied', {
        ...(next ? { liveness: next } : {}),
      });
    },

    recordSilenceExtensionsUsed(count: number): void {
      patchLiveness({ silenceExtensionsUsed: count });
    },

    getLiveness(): RunLiveness | undefined {
      return liveness ? { ...liveness } : undefined;
    },

    probeSingleFlight,

    async requestReadback(): Promise<void> {
      // B5：turn/start 已发出但尚未拿到 turnId 期间锁存一次待核实请求，待确权并建立硬截止后立即单飞补发
      if (
        options.isSentTurnStart() &&
        !options.getTurnId() &&
        !options.isDisconnected() &&
        !options.isTerminalOrBroken()
      ) {
        pendingReadbackAfterTurnConfirm = true;
        return;
      }
      await probeSingleFlight('readback');
    },

    flushPendingReadback(): void {
      if (!pendingReadbackAfterTurnConfirm) return;
      pendingReadbackAfterTurnConfirm = false;
      if (
        options.isSentTurnStart() &&
        options.getTurnId() &&
        !options.isDisconnected() &&
        !options.isTerminalOrBroken()
      ) {
        void probeSingleFlight('readback');
      }
    },

    clearPendingReadback(): void {
      pendingReadbackAfterTurnConfirm = false;
    },

    async readFallbackFinalText(): Promise<string | null> {
      if (options.isEffectiveEphemeral()) return null;
      if (cachedCompletedFinalText !== null) return cachedCompletedFinalText;
      if (inFlightProbe) {
        await inFlightProbe;
        if (cachedCompletedFinalText !== null) return cachedCompletedFinalText;
      }
      if (options.isDisconnected() || options.isInteractionLoopBroken()) {
        return null;
      }
      await probeSingleFlight('fallback_empty_output');
      return cachedCompletedFinalText;
    },
  };
}

export interface RunCodexTurnWaitLoopParams {
  readonly threadId: string;
  readonly turnId: string;
  readonly effectiveEphemeral: boolean;
  readonly hardDeadlineAt: number;
  readonly silenceWindowMs: number;
  readonly earlyProbeIntervalMs: number;
  readonly maxSilenceExtensions: number;
  readonly rpcTimeoutMs: number;
  readonly stopBudgetMs: number;
  readonly executable: string;
  readonly cwd: string;
  readonly baseEnv: Readonly<Record<string, unknown>>;
  readonly platform: NodeJS.Platform;
  readonly buildSpawnSpec?: CodexBuildSpawnSpecFn;
  readonly spawnFn?: CodexSpawnFn;
  readonly now: () => number;
  readonly wakeWaiters: Set<() => void>;
  readonly coordinator: CodexLivenessCoordinator;
  readonly getActivityVersion: () => number;
  readonly isDisconnected: () => boolean;
  readonly isLocallyDisposed: () => boolean;
  readonly isTerminalReceived: () => boolean;
  readonly isInteractionLoopBroken: () => boolean;
  readonly adoptReadbackFinal: (
    rawRead: unknown,
    targetTurnId: string,
    preExtracted?: ReturnType<typeof extractMatchedCodexTurnReadback>,
  ) => boolean;
  readonly onDiagnostic: (diag: JsonRpcTransportDiagnostic) => void;
  readonly registerReadbackConn: (conn: CodexConnectionHandle) => () => void;
  readonly onReadbackStopEvidence: (evidence: StopEvidence) => void;
  readonly currentBinding: () => Record<string, unknown>;
}

export type CodexTurnWaitLoopResult =
  | { readonly kind: 'continue_settle' }
  | { readonly kind: 'early_exit'; readonly outcome: DriverRunOutcomePort; readonly stopCause: string };

/**
 * Codex 主运行等待循环：
 * 1. 断线时仅持久轮执行受硬截止约束的独立只读补读，临时轮严禁开新连接；
 * 2. 静默窗内按 earlyProbeIntervalMs（默认 4m）发起观察性早探活（不刷新 activityVersion、不重置 lastActivityAt、不清空/消耗 silenceExtensionsUsed）；
 * 3. 静默窗到期后持久轮按 maxSilenceExtensions 延长探活；延长耗尽前若尚有正硬截止预算，执行一次受 remainingCodexRpcTimeoutMs 严格封顶的最终必读；
 * 4. 临时轮到期仅可同连接观测 includeTurns: false（严禁伪造完成），仍诚实落 unknown/turn_timeout。
 */
export async function runCodexTurnWaitLoop(
  params: RunCodexTurnWaitLoopParams,
): Promise<CodexTurnWaitLoopResult> {
  const {
    threadId,
    turnId,
    effectiveEphemeral,
    hardDeadlineAt,
    silenceWindowMs,
    earlyProbeIntervalMs,
    maxSilenceExtensions,
    rpcTimeoutMs,
    now,
    wakeWaiters,
    coordinator,
  } = params;

  let silenceExtensionsUsed = 0;
  let lastActivityAt = now();
  let lastEarlyProbeAt = lastActivityAt;
  let seenVersion = params.getActivityVersion();

  const isAwakeBase = (): boolean =>
    params.isTerminalReceived() || params.isDisconnected() || params.isInteractionLoopBroken();

  const isAwakeWithActivity = (): boolean =>
    isAwakeBase() || params.getActivityVersion() !== seenVersion;

  while (!params.isTerminalReceived() && !params.isInteractionLoopBroken()) {
    const currentNow = now();
    if (currentNow >= hardDeadlineAt) break;

    if (params.isDisconnected()) {
      if (!effectiveEphemeral && !params.isLocallyDisposed()) {
        const readRes = await performCodexReadOnlyThreadRead({
          targetThreadId: threadId,
          hardDeadlineAt,
          now,
          executable: params.executable,
          cwd: params.cwd,
          baseEnv: params.baseEnv,
          platform: params.platform,
          rpcTimeoutMs,
          stopBudgetMs: params.stopBudgetMs,
          buildSpawnSpec: params.buildSpawnSpec,
          spawnFn: params.spawnFn,
          onDiagnostic: params.onDiagnostic,
          registerActiveConn: params.registerReadbackConn,
        });
        params.onReadbackStopEvidence(readRes.stopEvidence);
        if (readRes.ok && now() <= hardDeadlineAt && params.adoptReadbackFinal(readRes.rawRead, turnId)) {
          break;
        }
        if (now() >= hardDeadlineAt) break;
      }
      return {
        kind: 'early_exit',
        stopCause: 'connection_lost',
        outcome: {
          status: 'unknown',
          reason: 'connection_lost',
          message: '连接中断且未观测到目标轮终态。',
          bindingPatch: params.currentBinding(),
        },
      };
    }

    if (params.getActivityVersion() !== seenVersion) {
      seenVersion = params.getActivityVersion();
      lastActivityAt = currentNow;
      lastEarlyProbeAt = currentNow;
      if (silenceExtensionsUsed !== 0) {
        silenceExtensionsUsed = 0;
        coordinator.recordSilenceExtensionsUsed(0);
      }
    }

    const silenceElapsed = currentNow - lastActivityAt;
    if (silenceElapsed >= silenceWindowMs) {
      if (effectiveEphemeral) {
        // 临时轮选项 A：若仍有硬截止预算，允许同连接 includeTurns: false 观测状态留证，但绝不伪造完成
        if (remainingCodexRpcTimeoutMs(hardDeadlineAt, now(), rpcTimeoutMs) > 0) {
          await raceCodexProbeWithWake(
            coordinator.probeSingleFlight('final_before_timeout'),
            wakeWaiters,
            isAwakeWithActivity,
          );
          if (params.isTerminalReceived() || params.isInteractionLoopBroken()) break;
          if (params.isDisconnected()) continue;
          if (params.getActivityVersion() !== seenVersion) {
            seenVersion = params.getActivityVersion();
            lastActivityAt = now();
            lastEarlyProbeAt = lastActivityAt;
            continue;
          }
          if (now() >= hardDeadlineAt) break;
        }
        return {
          kind: 'early_exit',
          stopCause: 'turn_timeout',
          outcome: {
            status: 'unknown',
            reason: 'turn_timeout',
            message: '临时轮超过静默窗口上限未收到真实终帧。',
            bindingPatch: params.currentBinding(),
          },
        };
      }

      if (silenceExtensionsUsed >= maxSilenceExtensions) {
        // 延长耗尽前受硬截止约束的最终必读：绝不突破 hardDeadlineAt
        if (remainingCodexRpcTimeoutMs(hardDeadlineAt, now(), rpcTimeoutMs) > 0) {
          await raceCodexProbeWithWake(
            coordinator.probeSingleFlight('final_before_timeout'),
            wakeWaiters,
            isAwakeWithActivity,
          );
          if (params.isTerminalReceived() || params.isInteractionLoopBroken()) break;
          if (params.isDisconnected()) continue;
          if (params.getActivityVersion() !== seenVersion) {
            seenVersion = params.getActivityVersion();
            lastActivityAt = now();
            lastEarlyProbeAt = lastActivityAt;
            silenceExtensionsUsed = 0;
            coordinator.recordSilenceExtensionsUsed(0);
            continue;
          }
          if (now() >= hardDeadlineAt) break;
        }
        return {
          kind: 'early_exit',
          stopCause: 'turn_timeout',
          outcome: {
            status: 'unknown',
            reason: 'turn_timeout',
            message: '超过静默窗口上限且最终只读核实未观测到终态。',
            bindingPatch: params.currentBinding(),
          },
        };
      }

      const raceResult = await raceCodexProbeWithWake(
        coordinator.probeSingleFlight('silence_window'),
        wakeWaiters,
        isAwakeWithActivity,
      );
      if (params.isTerminalReceived() || params.isInteractionLoopBroken()) break;
      if (params.isDisconnected()) continue;
      if (params.getActivityVersion() !== seenVersion) {
        seenVersion = params.getActivityVersion();
        lastActivityAt = now();
        lastEarlyProbeAt = lastActivityAt;
        silenceExtensionsUsed = 0;
        coordinator.recordSilenceExtensionsUsed(0);
        continue;
      }
      if (now() >= hardDeadlineAt) break;

      const stillActive =
        raceResult.kind === 'probe' && raceResult.ok && raceResult.res.kind === 'active';
      if (!stillActive) {
        return {
          kind: 'early_exit',
          stopCause: 'turn_timeout',
          outcome: {
            status: 'unknown',
            reason: 'turn_timeout',
            message: '静默探活未能确认目标轮次活跃。',
            bindingPatch: params.currentBinding(),
          },
        };
      }
      silenceExtensionsUsed += 1;
      coordinator.recordSilenceExtensionsUsed(silenceExtensionsUsed);
      lastActivityAt = now();
      lastEarlyProbeAt = lastActivityAt;
      continue;
    }

    // 观察性早探活（3-5m 间隔，不刷新 activityVersion、不重置 lastActivityAt、不清空或消耗 silenceExtensionsUsed）
    const earlyProbeEnabled = earlyProbeIntervalMs > 0 && earlyProbeIntervalMs < silenceWindowMs;
    if (earlyProbeEnabled && currentNow - lastEarlyProbeAt >= earlyProbeIntervalMs) {
      await raceCodexProbeWithWake(
        coordinator.probeSingleFlight('early'),
        wakeWaiters,
        isAwakeWithActivity,
      );
      lastEarlyProbeAt = now();
      if (params.isTerminalReceived() || params.isInteractionLoopBroken()) break;
      if (params.isDisconnected()) continue;
      if (now() >= hardDeadlineAt) break;
      continue;
    }

    let sleepMs = Math.min(hardDeadlineAt - currentNow, silenceWindowMs - silenceElapsed);
    if (earlyProbeEnabled) {
      const nextEarlyAt = lastEarlyProbeAt + earlyProbeIntervalMs;
      if (nextEarlyAt < lastActivityAt + silenceWindowMs) {
        sleepMs = Math.min(sleepMs, Math.max(1, nextEarlyAt - currentNow));
      }
    }
    await waitForCodexWakeOrTimeout(sleepMs, wakeWaiters, isAwakeWithActivity);
  }

  return { kind: 'continue_settle' };
}

/** 统一分派 Codex 轮内通知（发送前外部活动监测、缓冲、model/rerouted、turn/completed、活性记录与工具成功复位）。 */
export function dispatchCodexTurnNotification(params: {
  readonly msg: JsonRpcNotificationMessage;
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly sentTurnStart: boolean;
  readonly bufferingBeforeTurnId: boolean;
  readonly selfRenamingThread: boolean;
  readonly observed: CodexObservedState;
  readonly warnings: string[];
  readonly agentItems: CodexAgentItemRecord[];
  readonly coordinator: CodexLivenessCoordinator;
  readonly onExternalActivityBeforeSend: () => void;
  readonly onExternalTitleChangedBeforeSend: () => void;
  readonly onBufferNotification: (msg: JsonRpcNotificationMessage) => void;
  readonly onTurnCompleted: (done: {
    readonly items: readonly CodexAgentItemRecord[];
    readonly outputText: string | null;
    readonly status: string;
    readonly errorMessage: string | null;
  }) => void;
  readonly onResetInteractionDenialsOnToolSuccess: () => void;
  readonly onBumpActivity: (isRealActivity: boolean) => void;
}): void {
  const { msg, threadId, turnId } = params;
  if (!threadId) return;
  const payload = asRecord(msg.params) ?? {};
  const msgThreadId =
    nonEmptyString(payload['threadId']) ?? nonEmptyString(asRecord(payload['thread'])?.['id']);
  const msgTurnId =
    nonEmptyString(payload['turnId']) ?? nonEmptyString(asRecord(payload['turn'])?.['id']);
  if (msgThreadId && msgThreadId !== threadId) return;

  if (!params.sentTurnStart) {
    if (msg.method === 'turn/started' || msg.method === 'turn/steered') {
      params.onExternalActivityBeforeSend();
    } else if (msg.method === 'thread/name/updated' && !params.selfRenamingThread) {
      params.onExternalTitleChangedBeforeSend();
    }
    return;
  }
  if (params.bufferingBeforeTurnId) {
    params.onBufferNotification(msg);
    return;
  }

  if (msg.method === 'model/rerouted') {
    if (threadId && turnId && msgThreadId === threadId && msgTurnId === turnId) {
      const toModel = nonEmptyString(payload['toModel']) ?? nonEmptyString(payload['model']);
      params.warnings.push('model_rerouted');
      if (toModel) {
        params.observed.model = toModel;
        params.observed.effort = null;
      }
      params.onBumpActivity(true);
    }
    return;
  }
  if (msg.method === 'turn/steered' || msg.method === 'human/steered') {
    if (!msgTurnId || !turnId || msgTurnId === turnId) {
      params.warnings.push('human_steered');
      params.onBumpActivity(true);
    }
    return;
  }
  if (msgTurnId && turnId && msgTurnId !== turnId) return;

  if (msg.method === 'turn/completed') {
    params.onTurnCompleted(parseCodexTurnCompletedNotification(payload));
    params.onBumpActivity(true);
    return;
  }

  const parsedAgentItem =
    msg.method === 'item/completed' ||
    msg.method === 'item/updated' ||
    msg.method === 'agent/message'
      ? parseAgentItemRecord(payload['item'] ?? payload, `item-${params.agentItems.length}`)
      : null;
  if (parsedAgentItem) params.agentItems.push(parsedAgentItem);
  const classified = classifyCodexNotificationActivity(msg.method, payload, parsedAgentItem);
  if (classified.resetsInteractionDenials) {
    params.onResetInteractionDenialsOnToolSuccess();
  }
  if (classified.countsAsActivity) {
    params.onBumpActivity(true);
    params.coordinator.recordNotificationActivity({
      activityLabel: classified.activityLabel,
      method: msg.method,
      livenessPhase: classified.livenessPhase,
      livenessKind: classified.livenessKind,
    });
  }
}
