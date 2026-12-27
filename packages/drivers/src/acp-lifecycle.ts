// packages/drivers/src/acp-lifecycle.ts — 公共 ACP 生命周期控制器（单入口停止、共享单调 8s 预算与零孤儿启动门控）

import type { ChildProcess } from 'node:child_process';
import type {
  ConfigDiagnosticsSnapshot,
  DeliveredContextMetadata,
  DriverCapabilitiesPort,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartHooksPort,
  PeerToolApprovalRule,
  ProcessTreePort,
  StopEvidence,
} from '@ovsr/protocol';
import { createProcessTreeController, type ProcessLike } from '@ovsr/platform';
import {
  DEFAULT_JSON_RPC_TIMEOUT_MS,
  JsonRpcTransport,
  recordBoundedTransportWarning,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
} from './json-rpc-transport.ts';
import {
  AcpSessionError,
  applyAcpSessionConfig,
  applyObservedConfigUpdate,
  createAcpSessionState,
  getAcpConfigSnapshot,
  initializeAcpSession,
  openAcpSession,
  type AcpSessionState,
} from './acp-session.ts';
import {
  MAX_TOOL_EVENTS,
  PRE_START_BLOCKED_REASONS,
  arbitrateAcpOutcome,
  buildAcpSessionBinding,
  createUnstartedStopEvidence,
  dispatchAcpServerRequest,
  mergeAcpResultWarnings,
  upsertToolEvent,
  type AcpToolEvent,
  type PromptWriteState,
} from './acp-lifecycle-helpers.ts';
import {
  extractAcpAgentMessageText,
  shouldResetAcpPermissionDenials,
  upsertToolCallMeta,
  type AcpPermissionDenialTracker,
  type AcpToolCallMeta,
} from './acp-permission.ts';
import {
  closeAcpSessionAfterEndTurn,
  createStdoutEofConvergenceGuard,
  raceWithBoundedTimeout,
  runPhase1GracefulStop,
  type StdoutEofConvergenceGuard,
} from './acp-stop-budget.ts';

export const DEFAULT_ACP_DEADLINE_MS = 1_800_000;
const DEFAULT_STOP_BUDGET_MS = 8_000;
const PENDING_WRITE_CONFIRM_MS = 500;
const STDOUT_DRAIN_MS = 100;

export interface AcpPromptContentBlock {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface AcpLifecycleOptions {
  readonly runId: string;
  readonly cwd: string;
  /** 仅隔离工作树写轮延后空回判定至 Sidecar 权威冻结依据，防止绕过 missing_baseline_commit 或截断无文本代码改动。 */
  readonly deferEmptyOutputCheck?: boolean;
  readonly capabilities: DriverCapabilitiesPort;
  readonly spawnProcess: () => ChildProcess;
  readonly buildPromptBlocks: (
    state: AcpSessionState,
  ) => Promise<readonly AcpPromptContentBlock[]> | readonly AcpPromptContentBlock[];
  readonly hooks?: DriverStartHooksPort;
  readonly clientName?: string;
  readonly rpcTimeoutMs?: number;
  readonly stopBudgetMs?: number;
  readonly deadlineAt?: number;
  /** 单 Run 允许在途工具级 reject_once 连续局部拒绝的最大次数（默认 5，可测试注入）。 */
  readonly maxPermissionDenials?: number;
  /** 单 Run 允许在途工具级 reject_once 累计局部拒绝的最大次数（默认 15，永不清零，可测试注入）。 */
  readonly maxTotalPermissionDenials?: number;
  /** stdout EOF 排空收敛检查窗口（默认 500ms，可测试注入）。 */
  readonly stdoutEofConvergeMs?: number;
  /** Wall-clock 时钟（用于 deadlineAt 任务截止）。 */
  readonly now?: () => number;
  /** 单调时钟（用于 8s 停稳预算，免疫 wall-clock 回拨）。 */
  readonly monotonicNow?: () => number;
  readonly resumeSessionId?: string;
  readonly sessionId?: string;
  readonly sessionKey?: string;
  readonly model?: string;
  readonly thoughtLevel?: string;
  readonly mode?: string;
  readonly mcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly acpMcpServers?: readonly Readonly<Record<string, unknown>>[];
  readonly peerToolApproval?: PeerToolApprovalRule;
  readonly pendingDeliveryMeta?: DeliveredContextMetadata;
  readonly baseBinding?: Readonly<Record<string, unknown>>;
  readonly onInitialized?: (state: AcpSessionState) => Promise<void> | void;
  readonly onSessionOpened?: (raw: Readonly<Record<string, unknown>>, state: AcpSessionState) => void;
  readonly applyCustomConfig?: (transport: JsonRpcTransport, state: AcpSessionState) => Promise<void>;
  readonly buildConfigDiagnostics?: (state: AcpSessionState) => ConfigDiagnosticsSnapshot | undefined;
  readonly beforePromptWrite?: (state: AcpSessionState) => void;
  readonly hasGatewayEvidence?: () => boolean;
  readonly onSessionUpdate?: (update: Readonly<Record<string, unknown>>, accepting: boolean) => void;
  readonly onPromptResult?: (result: Readonly<Record<string, unknown>>) => void;
  readonly collectResultExtras?: () => Readonly<Record<string, unknown>> | undefined;
  readonly onFinalCleanup?: (evidence: StopEvidence, settled: boolean) => Promise<void> | void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function startAcpLifecycle(options: AcpLifecycleOptions): DriverRunHandlePort {
  const now = options.now ?? (() => Date.now());
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const stopBudgetMs = options.stopBudgetMs ?? DEFAULT_STOP_BUDGET_MS;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_JSON_RPC_TIMEOUT_MS;
  const deadlineAt = options.deadlineAt ?? now() + DEFAULT_ACP_DEADLINE_MS;
  const effectiveMcpServers = options.mcpServers ?? options.acpMcpServers ?? [];
  const targetResumeSessionId =
    (typeof options.resumeSessionId === 'string' && options.resumeSessionId.trim().length > 0
      ? options.resumeSessionId.trim()
      : undefined) ??
    (typeof options.sessionId === 'string' && options.sessionId.trim().length > 0
      ? options.sessionId.trim()
      : undefined);
  const sessionState = createAcpSessionState();
  const getExpectedSessionId = (): string | null =>
    sessionState.sessionId ?? targetResumeSessionId ?? null;

  let child: ChildProcess | null = null;
  let transport: JsonRpcTransport | null = null;
  let processTree: ProcessTreePort | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;
  let eofGuard: StdoutEofConvergenceGuard | null = null;

  // 启动阶段状态机，彻底消除 onBound/start 窗口并发 stop 导致的孤儿进程与假停稳缓存
  let spawnPhase: 'before_spawn' | 'spawned' | 'aborted_before_spawn' = 'before_spawn';
  let resolveSpawnPhase!: () => void;
  const spawnPhaseReady = new Promise<void>((resolve) => {
    resolveSpawnPhase = resolve;
  });
  const markSpawnPhase = (phase: 'spawned' | 'aborted_before_spawn'): void => {
    if (spawnPhase !== 'before_spawn') return;
    spawnPhase = phase;
    resolveSpawnPhase();
  };

  let firstStopCause: string | null = null;
  let stopStarted = false;
  let blockedReason: string | null = null;
  let blockedMessage: string | undefined;
  let promptWriteState: PromptWriteState = 'not_called';
  let promptWriteSettledPromise: Promise<void> | null = null;
  let promptResponsePromise: Promise<unknown> | null = null;
  let promptRpcResponded = false;
  let promptTerminalReceived = false;
  let promptAcceptingUpdates = false;
  let promptStopReason: string | null = null;
  let promptError: Error | null = null;
  let onStartedFailed = false;
  let deliveryUnconfirmed = false;
  let endTurnLatched = false;
  let stopPromise: Promise<StopEvidence | null> | null = null;
  let stopDeadlineAt: number | null = null;
  let activePhase1Deadline: number | null = null;
  let activePhase1GracefulMs = 0;
  let childExitPromise: Promise<void> | null = null;
  let lastStopEvidence: StopEvidence = createUnstartedStopEvidence();

  let resolveWriteAbort!: () => void;
  const writeAbortPromise = new Promise<void>((resolve) => {
    resolveWriteAbort = resolve;
  });
  let textChunks: string[] = [];
  let finalSegmentStart = 0;
  let toolEvents: AcpToolEvent[] = [];
  /** 私域有界工具调用元数据缓存（与 toolEvents 同步淘汰，仅用于权限补全绝不落库）。 */
  const toolCallMetaById = new Map<string, AcpToolCallMeta>();
  const permissionTracker: AcpPermissionDenialTracker = {
    consecutiveDenials: 0,
    totalDenials: 0,
    warnings: [],
  };
  const transportWarnings: string[] = [];

  const latchStopCause = (cause: string): void => {
    if (firstStopCause === null) firstStopCause = cause;
  };

  const ensureStopDeadline = (): number => {
    if (stopDeadlineAt === null) {
      stopDeadlineAt = monotonicNow() + stopBudgetMs;
    }
    return stopDeadlineAt;
  };

  const remainingStopBudget = (): number => {
    if (stopDeadlineAt === null) return stopBudgetMs;
    return Math.max(0, stopDeadlineAt - monotonicNow());
  };

  const buildBaseSessionBinding = (includeDeliveredMeta: boolean): Record<string, unknown> =>
    buildAcpSessionBinding({
      baseBinding: options.baseBinding,
      sessionState,
      sessionKey: options.sessionKey,
      pendingDeliveryMeta: options.pendingDeliveryMeta,
      includeDeliveredMeta,
      configDiagnosticsOverride: options.buildConfigDiagnostics?.(sessionState),
    });

  const handleNotification = (msg: JsonRpcNotificationMessage): void => {
    if (msg.method !== 'session/update') return;
    const params = asRecord(msg.params);
    if (!params) return;

    const notifSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : null;
    const expectedSid = getExpectedSessionId();
    if (notifSessionId && expectedSid && notifSessionId !== expectedSid) return;

    const update = asRecord(params['update']) ?? params;
    const updateType =
      typeof update['sessionUpdate'] === 'string'
        ? update['sessionUpdate']
        : typeof update['type'] === 'string'
          ? update['type']
          : '';

    const isToolEventUpdate =
      updateType === 'tool_call' ||
      updateType === 'tool_call_update' ||
      typeof update['toolCallId'] === 'string';
    const isFlatConfigUpdate =
      !isToolEventUpdate &&
      (typeof update['configId'] === 'string' || typeof update['id'] === 'string') &&
      (update['value'] !== undefined ||
        update['currentValue'] !== undefined ||
        Array.isArray(update['options']));
    if (
      updateType === 'config_option_update' ||
      Array.isArray(update['configOptions']) ||
      isFlatConfigUpdate
    ) {
      applyObservedConfigUpdate(sessionState, update);
      options.onSessionUpdate?.(update, false);
      return;
    }

    if (!promptAcceptingUpdates) {
      options.onSessionUpdate?.(update, false);
      return;
    }

    if (
      expectedSid !== null &&
      notifSessionId === expectedSid &&
      shouldResetAcpPermissionDenials(updateType, update)
    ) {
      permissionTracker.consecutiveDenials = 0;
    }

    if (updateType === 'agent_message_chunk') {
      const text = extractAcpAgentMessageText(update);
      if (text !== null) textChunks.push(text);
    } else if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      finalSegmentStart = textChunks.length;
      upsertToolEvent(toolEvents, {
        id: update['toolCallId'] ?? update['id'],
        title: update['title'] ?? update['name'],
        status: update['status'],
      });
      upsertToolCallMeta(toolCallMetaById, update, MAX_TOOL_EVENTS, params['_meta']);
      const actLabel =
        typeof update['title'] === 'string' && update['title'].trim().length > 0
          ? update['title']
          : typeof update['name'] === 'string' && update['name'].trim().length > 0
            ? update['name']
            : 'tool_call';
      options.hooks?.onActivity?.(actLabel, undefined, updateType, {
        toolEvents: toolEvents.map((ev) => ({ ...ev })),
      });
    }

    options.onSessionUpdate?.(update, true);
  };

  const handleServerRequest = async (req: JsonRpcRequestMessage): Promise<void> => {
    if (!transport) return;
    await dispatchAcpServerRequest({
      transport,
      req,
      expectedSessionId: getExpectedSessionId(),
      sessionId: sessionState.sessionId,
      endTurnLatched,
      promptWriteState,
      firstStopCause,
      peerToolApproval: options.peerToolApproval,
      injectedMcpServers: effectiveMcpServers,
      toolCallMetaById,
      tracker: permissionTracker,
      maxDenials: options.maxPermissionDenials,
      maxTotalDenials: options.maxTotalPermissionDenials,
      remainingStopBudget,
      onRejectOnceActivity: (activityLabel) => {
        options.hooks?.onActivity?.(activityLabel, undefined, 'permission_denied', {
          toolEvents: toolEvents.map((ev) => ({ ...ev })),
        });
      },
      onBlockedCancel: (message) => {
        if (!blockedReason) {
          blockedReason = 'interaction_unavailable';
          blockedMessage = message;
        }
        latchStopCause('interaction_unavailable');
        ensureStopDeadline();
      },
      onRequestStop: (cause) => {
        void requestStop(cause);
      },
    });
  };

  const requestStop = (cause: string): Promise<StopEvidence | null> => {
    latchStopCause(cause);
    stopStarted = true;
    eofGuard?.cancel();
    if (stopPromise) return stopPromise;

    stopPromise = (async (): Promise<StopEvidence | null> => {
      // 共享唯一单调 8s 总截止：若已由权限强停提前建立则沿用，绝不重新起算完整 8s
      ensureStopDeadline();

      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }

      if (spawnPhase === 'before_spawn') {
        const waitSpawnMs = remainingStopBudget();
        if (waitSpawnMs > 0) {
          await raceWithBoundedTimeout([spawnPhaseReady], waitSpawnMs);
        }
      }

      if (spawnPhase !== 'spawned' || !child || !processTree) {
        lastStopEvidence = createUnstartedStopEvidence();
        resolveWriteAbort();
        return lastStopEvidence;
      }

      if (promptWriteState === 'pending' && promptWriteSettledPromise && !promptTerminalReceived) {
        const waitMs = Math.min(PENDING_WRITE_CONFIRM_MS, remainingStopBudget());
        if (waitMs > 0) {
          const racers: Array<Promise<unknown>> = [promptWriteSettledPromise];
          if (promptResponsePromise) racers.push(promptResponsePromise);
          await raceWithBoundedTimeout(racers, waitMs);
        }
        if (promptWriteState === 'pending' && !promptTerminalReceived) {
          deliveryUnconfirmed = true;
          resolveWriteAbort();
        }
      }

      if (
        (endTurnLatched || processTree.endTurnReceived) &&
        transport &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        await closeAcpSessionAfterEndTurn({
          transport,
          sessionId: sessionState.sessionId,
          remainingBudgetMs: remainingStopBudget(),
        });
      }

      // 修复 deliveryUnconfirmed 路径死分支：skipGracefulWait=true 时 processTree 跳过阶段 1，进入前显式闭合 stdin
      if (deliveryUnconfirmed && transport) {
        transport.endStdin();
      }

      const ptBudgetMs = remainingStopBudget();
      activePhase1GracefulMs = deliveryUnconfirmed ? 0 : Math.floor((ptBudgetMs * 4_000) / 8_000);
      activePhase1Deadline = monotonicNow() + activePhase1GracefulMs;
      const result = await processTree.stop(firstStopCause ?? cause, {
        budgetMs: ptBudgetMs,
        skipGracefulWait: deliveryUnconfirmed,
      });
      lastStopEvidence = result.evidence;

      const drainMs = Math.min(STDOUT_DRAIN_MS, remainingStopBudget());
      if (transport && !transport.stdoutEnded && drainMs > 0) {
        await transport.waitStdoutDrained(drainMs);
      }
      transport?.rejectPendingPrompts(new Error(`ACP stop: ${firstStopCause ?? cause}`));
      transport?.close();
      resolveWriteAbort();
      return lastStopEvidence;
    })();

    return stopPromise;
  };

  const runLifecycle = async (): Promise<DriverRunOutcomePort> => {
    try {
      await options.hooks?.assertCurrent?.();
      if (!firstStopCause) {
        await options.hooks?.onBound?.(buildBaseSessionBinding(false));
      }

      if (firstStopCause) {
        markSpawnPhase('aborted_before_spawn');
      } else {
        const spawned = options.spawnProcess();
        child = spawned;
        if (!spawned.stdin || !spawned.stdout) {
          markSpawnPhase('aborted_before_spawn');
          throw new Error('ACP 子进程缺少 stdin/stdout 管道。');
        }
        spawned.stdin.on('error', () => {});
        spawned.stderr?.resume();

        let childExited = spawned.exitCode !== null || spawned.signalCode !== null;
        let resolveChildExit!: () => void;
        childExitPromise = new Promise<void>((resolve) => {
          resolveChildExit = resolve;
        });
        if (childExited) resolveChildExit();

        const isChildExited = (): boolean =>
          childExited || spawned.exitCode !== null || spawned.signalCode !== null;
        const isChildDeadOrEof = (): boolean => isChildExited() || Boolean(transport?.stdoutEnded);

        const rejectPromptIfExited = (): void => {
          void (async () => {
            if (transport) {
              await transport.waitStdoutDrained(STDOUT_DRAIN_MS);
              if (!promptTerminalReceived) {
                transport.rejectPendingPrompts(new Error('ACP 进程在返回 prompt 终帧前已退出。'));
              }
            }
          })();
        };

        eofGuard = createStdoutEofConvergenceGuard({
          convergeMs: options.stdoutEofConvergeMs,
          isPromptInFlight: () => promptWriteState === 'pending' || promptWriteState === 'confirmed',
          isTerminalReceived: () => promptTerminalReceived,
          isChildAlive: () => !isChildExited(),
          isStopStarted: () => stopStarted,
          onConvergeTimeout: () => {
            void requestStop('stdout_eof');
          },
        });

        spawned.once('exit', () => {
          childExited = true;
          eofGuard?.cancel();
          resolveChildExit();
          if (
            (promptWriteState === 'pending' || promptWriteState === 'confirmed') &&
            !promptTerminalReceived
          ) {
            rejectPromptIfExited();
          }
        });

        transport = new JsonRpcTransport({
          stdin: spawned.stdin,
          stdout: spawned.stdout,
          defaultTimeoutMs: rpcTimeoutMs,
          onNotification: handleNotification,
          onRequest: handleServerRequest,
          onDiagnostic: (diag) => recordBoundedTransportWarning(transportWarnings, diag),
          onStdoutEnd: () => {
            eofGuard?.markEofSeen();
          },
          onStdinError: (err) => {
            if (!promptTerminalReceived && !stopStarted) {
              promptError = promptError ?? err;
              latchStopCause('stdin_error');
              void requestStop('stdin_error');
            }
          },
        });

        const sendProtocolCancel = async (): Promise<boolean> => {
          if (!transport || !child) return false;
          const phase1Ms =
            activePhase1GracefulMs > 0
              ? activePhase1GracefulMs
              : Math.floor((remainingStopBudget() * 4_000) / 8_000);
          return runPhase1GracefulStop({
            transport,
            sessionId: sessionState.sessionId,
            promptWriteState,
            isPromptTerminalReceived: () => promptTerminalReceived,
            isChildAlive: () => !isChildExited(),
            deliveryUnconfirmed,
            phase1Ms,
            phase1Deadline: activePhase1Deadline ?? monotonicNow() + phase1Ms,
            monotonicNow,
            promptResponsePromise,
            childExitPromise,
          });
        };

        processTree = createProcessTreeController({
          child: spawned as unknown as ProcessLike,
          budgetMs: stopBudgetMs,
          now: monotonicNow,
          sendProtocolCancel,
        });
        markSpawnPhase('spawned');

        const spawnExitErrorPromise = new Promise<Error>((resolve) => {
          spawned.once('error', (err) => resolve(err));
        });

        const remainingDeadline = Math.max(1, deadlineAt - now());
        deadlineTimer = setTimeout(() => {
          if (!promptTerminalReceived) {
            void requestStop('deadline_exceeded');
          }
        }, remainingDeadline);
        deadlineTimer.unref?.();

        await Promise.race([
          initializeAcpSession(transport, sessionState, {
            clientName: options.clientName,
            timeoutMs: rpcTimeoutMs,
            onInitialized: options.onInitialized,
          }),
          spawnExitErrorPromise.then((e) => {
            throw e;
          }),
        ]);

        if (!firstStopCause) {
          await openAcpSession(transport, sessionState, {
            cwd: options.cwd,
            resumeSessionId: options.resumeSessionId,
            sessionId: options.sessionId,
            mcpServers: effectiveMcpServers,
            timeoutMs: rpcTimeoutMs,
            onRawOpenResult: (raw) => options.onSessionOpened?.(raw, sessionState),
          });
        }

        if (!firstStopCause) {
          if (options.applyCustomConfig) {
            await options.applyCustomConfig(transport, sessionState);
          } else {
            await applyAcpSessionConfig(transport, sessionState, {
              model: options.model,
              thoughtLevel: options.thoughtLevel,
              mode: options.mode,
              timeoutMs: rpcTimeoutMs,
            });
          }
        }

        if (!firstStopCause && !isChildDeadOrEof()) {
          await options.hooks?.onBeforeSend?.({
            binding: buildBaseSessionBinding(false),
            sessionKey: options.sessionKey,
          });
        }

        const promptBlocks =
          !firstStopCause && !isChildDeadOrEof() ? await options.buildPromptBlocks(sessionState) : [];
        if (!firstStopCause && !isChildDeadOrEof()) {
          await options.hooks?.assertCurrent?.();
        }
        if (!firstStopCause && !isChildDeadOrEof()) {
          options.beforePromptWrite?.(sessionState);
        }

        if (firstStopCause) {
          await requestStop(firstStopCause);
        } else if (isChildDeadOrEof()) {
          promptError = promptError ?? new Error('ACP 子进程在发送 prompt 前已退出或 stdout 已结束。');
          latchStopCause('child_exited_before_send');
          await requestStop('child_exited_before_send');
        } else {
          textChunks = [];
          finalSegmentStart = 0;
          toolEvents = [];
          toolCallMetaById.clear();
          promptAcceptingUpdates = true;
          promptWriteState = 'pending';

          const latchPromptSuccessSync = (promptRes: unknown): void => {
            if (promptRpcResponded) return;
            promptRpcResponded = true;
            promptTerminalReceived = true;
            promptAcceptingUpdates = false;
            eofGuard?.cancel();
            const rec = asRecord(promptRes) ?? {};
            const rawStopReason =
              typeof rec['stopReason'] === 'string' && rec['stopReason'].trim().length > 0
                ? rec['stopReason'].trim()
                : null;
            promptStopReason = rawStopReason;
            if (rawStopReason === 'end_turn' && !promptError) {
              endTurnLatched = true;
              processTree?.markEndTurnReceived();
            }
          };

          const promptHandle = transport.startRpc<unknown>(
            'session/prompt',
            {
              sessionId: sessionState.sessionId,
              prompt: [...promptBlocks],
            },
            {
              timeoutMs: null,
              isPrompt: true,
              onResponse: latchPromptSuccessSync,
            },
          );
          eofGuard.onPromptInFlight();

          promptWriteSettledPromise = promptHandle.writePromise.then(
            () => {
              if (promptWriteState === 'pending') {
                promptWriteState = 'confirmed';
              }
              eofGuard?.onPromptInFlight();
            },
            (err: unknown) => {
              if (promptWriteState === 'pending') {
                promptWriteState = 'failed';
              }
              if (!promptTerminalReceived && !stopStarted) {
                promptError = promptError ?? (err instanceof Error ? err : new Error(String(err)));
                latchStopCause('stdin_error');
                void requestStop('stdin_error');
              }
            },
          );

          const promptObserved = promptHandle.promise.then(
            (promptRes) => {
              latchPromptSuccessSync(promptRes);
              options.onPromptResult?.(asRecord(promptRes) ?? {});
            },
            (err: unknown) => {
              if (!promptTerminalReceived) {
                promptError = promptError ?? (err instanceof Error ? err : new Error(String(err)));
              }
            },
          );
          promptResponsePromise = promptObserved;

          if (isChildExited()) {
            rejectPromptIfExited();
          } else if (transport.stdoutEnded) {
            eofGuard.markEofSeen();
          }

          await Promise.race([promptWriteSettledPromise, promptObserved, writeAbortPromise]);

          const writeStateAfterRace = (): PromptWriteState => promptWriteState;
          if ((writeStateAfterRace() === 'confirmed' && !isChildDeadOrEof()) || promptTerminalReceived) {
            try {
              await options.hooks?.onStarted?.({
                activityText: 'prompt_sent',
                binding: buildBaseSessionBinding(true),
              });
            } catch (err) {
              onStartedFailed = true;
              // 保护已锁存的 blockedReason 不被异步 onStarted 异常覆写
              if (!blockedReason) {
                blockedReason = 'start_record_failed';
                blockedMessage = err instanceof Error ? err.message : String(err);
              }
              void requestStop('start_record_failed');
            }
          }

          await promptObserved;
          promptAcceptingUpdates = false;
        }
      }
    } catch (err) {
      markSpawnPhase('aborted_before_spawn');
      if (err instanceof Error && err.name === 'CancelledBeforeSendAbort') {
        latchStopCause('cancelled');
      } else if (err instanceof AcpSessionError && PRE_START_BLOCKED_REASONS.has(err.reason)) {
        if (!firstStopCause) {
          blockedReason = err.reason;
          blockedMessage = err.message;
        }
      } else if (err instanceof AcpSessionError) {
        latchStopCause(err.reason);
        promptError = promptError ?? err;
      } else {
        promptError = promptError ?? (err instanceof Error ? err : new Error(String(err)));
      }
    } finally {
      markSpawnPhase('aborted_before_spawn');
      eofGuard?.cancel();
      toolCallMetaById.clear();
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (spawnPhase === 'spawned' && child && processTree) {
        await requestStop(firstStopCause ?? (endTurnLatched ? 'completed' : 'cleanup'));
      }
      transport?.close();
      resolveWriteAbort();
    }

    const deliveryConfirmed = promptWriteState === 'confirmed' || promptTerminalReceived;
    const finalBinding = buildBaseSessionBinding(deliveryConfirmed && !onStartedFailed);
    const extras = options.collectResultExtras?.();
    const mergedWarnings = mergeAcpResultWarnings(extras?.['warnings'], [
      ...sessionState.configWarnings,
      ...permissionTracker.warnings,
      ...transportWarnings,
    ]);
    const mergedResult: Record<string, unknown> = {
      ...(extras ?? {}),
      ...(mergedWarnings ? { warnings: mergedWarnings } : {}),
      ...(toolEvents.length > 0 ? { toolEvents: [...toolEvents] } : {}),
      config: getAcpConfigSnapshot(sessionState),
    };
    const outcome = arbitrateAcpOutcome({
      promptWriteState,
      firstStopCause,
      endTurnReceived: endTurnLatched,
      promptStopReason,
      promptRpcResponded,
      promptError,
      deliveryUnconfirmed,
      blockedReason,
      stopEvidence: lastStopEvidence,
      reportText: textChunks.join(''),
      finalSegmentText: finalSegmentStart > 0 ? textChunks.slice(finalSegmentStart).join('') : undefined,
      bindingPatch: finalBinding,
      resultExtras: mergedResult,
      message: blockedMessage,
      gatewayEvidence: options.hasGatewayEvidence?.(),
      deferEmptyOutputCheck: options.deferEmptyOutputCheck,
    });

    if (options.onFinalCleanup) {
      const settled = outcome.status !== 'unknown';
      try {
        await options.onFinalCleanup(lastStopEvidence, settled);
      } catch {
        // 清理异常由回调自行披露
      }
    }

    return outcome;
  };

  const waitPromise = runLifecycle();

  return {
    runId: options.runId,
    capabilities: options.capabilities,
    get endTurnReceived(): boolean {
      return endTurnLatched;
    },
    stop: (cause: string): Promise<StopEvidence | null> => requestStop(cause),
    wait: (): Promise<DriverRunOutcomePort> => waitPromise,
  };
}
