// packages/drivers/src/acp-lifecycle.ts — 公共 ACP 生命周期控制器（单入口停止、共享单调 8s 预算与零孤儿启动门控）

import type { ChildProcess } from 'node:child_process';
import type {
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
  AcpTransport,
  DEFAULT_ACP_RPC_TIMEOUT_MS,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
} from './acp-transport.ts';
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
  PRE_START_BLOCKED_REASONS,
  arbitrateAcpOutcome,
  buildDeliveredMetaBindingPatch,
  createUnstartedStopEvidence,
  matchNarrowPermissionApproval,
  mergeAcpResultWarnings,
  upsertToolEvent,
  type AcpToolEvent,
  type PromptWriteState,
} from './acp-lifecycle-helpers.ts';

export const DEFAULT_ACP_DEADLINE_MS = 1_800_000;
const DEFAULT_STOP_BUDGET_MS = 8_000;
const MAX_SESSION_CLOSE_MS = 1_000;
const PENDING_WRITE_CONFIRM_MS = 500;
const STDOUT_DRAIN_MS = 100;

export interface AcpPromptContentBlock {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface AcpLifecycleOptions {
  readonly runId: string;
  readonly cwd: string;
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
  readonly applyCustomConfig?: (transport: AcpTransport, state: AcpSessionState) => Promise<void>;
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

function raceWithBoundedTimeout(
  racers: readonly Promise<unknown>[],
  ms: number,
): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(done, Math.max(1, Math.floor(ms)));
    for (const p of racers) {
      void p.then(done, done);
    }
  });
}

export function startAcpLifecycle(options: AcpLifecycleOptions): DriverRunHandlePort {
  const now = options.now ?? (() => Date.now());
  const monotonicNow = options.monotonicNow ?? (() => performance.now());
  const stopBudgetMs = options.stopBudgetMs ?? DEFAULT_STOP_BUDGET_MS;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_ACP_RPC_TIMEOUT_MS;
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
  let transport: AcpTransport | null = null;
  let processTree: ProcessTreePort | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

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
  let promptTerminalReceived = false;
  let promptAcceptingUpdates = false;
  let promptStopReason: string | null = null;
  let promptError: Error | null = null;
  let deliveryUnconfirmed = false;
  let endTurnLatched = false;
  let stopPromise: Promise<StopEvidence | null> | null = null;
  let stopDeadlineAt: number | null = null;
  let activePhase1Deadline: number | null = null;
  let activePhase1GracefulMs = 0;
  let childExitPromise: Promise<void> | null = null;
  let lastStopEvidence: StopEvidence = createUnstartedStopEvidence();

  let resolveWriteAbort!: () => void;
  const writeAbortPromise = new Promise<void>((resolve) => { resolveWriteAbort = resolve; });
  let textChunks: string[] = [];
  let finalSegmentStart = 0;
  let toolEvents: AcpToolEvent[] = [];

  const latchStopCause = (cause: string): void => {
    if (firstStopCause === null) firstStopCause = cause;
  };

  const remainingStopBudget = (): number => {
    if (stopDeadlineAt === null) return stopBudgetMs;
    return Math.max(0, stopDeadlineAt - monotonicNow());
  };

  const buildBaseSessionBinding = (includeDeliveredMeta: boolean): Record<string, unknown> => {
    const binding: Record<string, unknown> = {
      ...(options.baseBinding ?? {}),
    };
    if (sessionState.sessionId) {
      binding['sessionId'] = sessionState.sessionId;
      binding['acpSessionId'] = sessionState.sessionId;
      binding['sessionResumed'] = sessionState.sessionResumed;
      if (typeof options.sessionKey === 'string' && options.sessionKey.length > 0) {
        binding['sessionKey'] = options.sessionKey;
      }
    }
    const cfg = getAcpConfigSnapshot(sessionState);
    if (Object.keys(cfg.requested).length > 0 || Object.keys(cfg.observed).length > 0) {
      binding['config'] = cfg;
    }
    if (includeDeliveredMeta) {
      const metaPatch = buildDeliveredMetaBindingPatch(options.pendingDeliveryMeta);
      if (metaPatch) {
        Object.assign(binding, metaPatch);
      }
    }
    return binding;
  };

  const handleNotification = (msg: JsonRpcNotificationMessage): void => {
    if (msg.method !== 'session/update') return;
    const params = asRecord(msg.params);
    if (!params) return;

    const notifSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : null;
    const expectedSid = getExpectedSessionId();
    if (notifSessionId && expectedSid && notifSessionId !== expectedSid) {
      return;
    }

    const update = asRecord(params['update']) ?? params;
    const updateType =
      typeof update['sessionUpdate'] === 'string'
        ? update['sessionUpdate']
        : typeof update['type'] === 'string'
          ? update['type']
          : '';

    if (updateType === 'config_option_update' || Array.isArray(update['configOptions'])) {
      applyObservedConfigUpdate(sessionState, update);
      options.onSessionUpdate?.(update, false);
      return;
    }

    if (!promptAcceptingUpdates) {
      options.onSessionUpdate?.(update, false);
      return;
    }

    if (updateType === 'agent_message_chunk') {
      const content = asRecord(update['content']);
      const text =
        content && content['type'] === 'text' && typeof content['text'] === 'string'
          ? content['text']
          : typeof update['text'] === 'string'
            ? update['text']
            : null;
      if (text !== null) {
        textChunks.push(text);
      }
    } else if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      finalSegmentStart = textChunks.length;
      upsertToolEvent(toolEvents, {
        id: update['toolCallId'] ?? update['id'],
        title: update['title'] ?? update['name'],
        status: update['status'],
      });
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
    const params = asRecord(req.params) ?? {};
    const reqSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : null;
    const expectedSid = getExpectedSessionId();

    if (reqSessionId && expectedSid && reqSessionId !== expectedSid) {
      await transport.sendError(req.id, -32602, 'Invalid params: sessionId mismatch').catch(() => {});
      return;
    }

    if (req.method === 'session/request_permission') {
      // 仅会话正式打开后且满足窄放行规则才允许批准，恢复在途阶段严禁误放行
      const allowedOptionId = sessionState.sessionId
        ? matchNarrowPermissionApproval(params, options.peerToolApproval, effectiveMcpServers)
        : null;
      if (allowedOptionId) {
        await transport
          .sendResponse(req.id, {
            outcome: { outcome: 'selected', optionId: allowedOptionId },
          })
          .catch(() => {});
        return;
      }
      const wasStoppedBefore = firstStopCause !== null;
      if (!wasStoppedBefore && !blockedReason) {
        blockedReason = 'interaction_unavailable';
        blockedMessage = 'ACP 请求未授权的交互权限，已拒绝并终止。';
      }
      if (!wasStoppedBefore) {
        // 同步锁存首因以立即阻断后续 onBeforeSend/session/prompt 投递竞态，且绝不覆盖已有停止首因
        latchStopCause('interaction_unavailable');
      }
      await transport
        .sendResponse(req.id, { outcome: { outcome: 'cancelled' } })
        .catch(() => {});
      if (!wasStoppedBefore) {
        void requestStop('interaction_unavailable');
      }
      return;
    }

    await transport.sendError(req.id, -32601, `Method not found: ${req.method}`).catch(() => {});
  };

  const requestStop = (cause: string): Promise<StopEvidence | null> => {
    latchStopCause(cause);
    stopStarted = true;
    if (stopPromise) return stopPromise;

    stopPromise = (async (): Promise<StopEvidence | null> => {
      // 共享单调 8s 总预算自进入 requestStop 起用单调时钟计时，免疫 wall-clock 回拨
      stopDeadlineAt = monotonicNow() + stopBudgetMs;

      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }

      // 在总预算内等待启动前门控收敛；即使 onBound 挂起超预算，firstStopCause 已锁存可阻止后续 spawn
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

      // 写入 pending 时在预算内等待单层写状态迁移 Promise 或真实终帧，消除微任务竞态
      if (promptWriteState === 'pending' && promptWriteSettledPromise && !promptTerminalReceived) {
        const waitMs = Math.min(PENDING_WRITE_CONFIRM_MS, remainingStopBudget());
        if (waitMs > 0) {
          const racers: Array<Promise<unknown>> = [promptWriteSettledPromise];
          if (promptResponsePromise) {
            racers.push(promptResponsePromise);
          }
          await raceWithBoundedTimeout(racers, waitMs);
        }
        if (promptWriteState === 'pending' && !promptTerminalReceived) {
          deliveryUnconfirmed = true;
          resolveWriteAbort();
        }
      }

      // 若 processTree 已锁存 endTurnReceived（无论后续是否发生 start_record_failed），
      // processTree.stop() 会跳过 sendProtocolCancel；此处必须于剩余优雅预算内发 session/close + stdin.end() 促使其优雅退出
      if (
        (endTurnLatched || processTree.endTurnReceived) &&
        transport &&
        child.exitCode === null &&
        child.signalCode === null
      ) {
        if (sessionState.sessionId) {
          const closeBudget = Math.min(
            MAX_SESSION_CLOSE_MS,
            Math.floor((remainingStopBudget() * 4_000) / 8_000),
          );
          if (closeBudget > 0) {
            await transport
              .request(
                'session/close',
                { sessionId: sessionState.sessionId },
                { timeoutMs: closeBudget },
              )
              .catch(() => {});
          }
        }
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

      // 关键竞态防线：assertCurrent/onBound 期间若收到 stop()，绝不拉起子进程
      if (firstStopCause) {
        markSpawnPhase('aborted_before_spawn');
      } else {
        const spawned = options.spawnProcess();
        child = spawned;
        if (!spawned.stdin || !spawned.stdout) {
          markSpawnPhase('aborted_before_spawn');
          throw new Error('ACP 子进程缺少 stdin/stdout 管道。');
        }
        // 挂载持久兜底 stdin error 吸收器，确保任何滞后 EPIPE 均不会触发未捕获异常击穿 Sidecar
        spawned.stdin.on('error', () => {});
        // 持续排空 stderr 管道，防止真实驱动连续输出诊断日志撑满缓冲区导致子进程背压停滞
        spawned.stderr?.resume();

        // 拉起子进程后立即监听 exit（绝不拖至 startRpc 之后），消除提前退出丢事件导致的 30 分钟长挂
        let childExited = spawned.exitCode !== null || spawned.signalCode !== null;
        let resolveChildExit!: () => void;
        childExitPromise = new Promise<void>((resolve) => {
          resolveChildExit = resolve;
        });
        if (childExited) {
          resolveChildExit();
        }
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
        spawned.once('exit', () => {
          childExited = true;
          resolveChildExit();
          if (
            (promptWriteState === 'pending' || promptWriteState === 'confirmed') &&
            !promptTerminalReceived
          ) {
            rejectPromptIfExited();
          }
        });
        const isChildDeadOrEof = (): boolean =>
          childExited ||
          spawned.exitCode !== null ||
          spawned.signalCode !== null ||
          Boolean(transport?.stdoutEnded);

        transport = new AcpTransport({
          stdin: spawned.stdin,
          stdout: spawned.stdout,
          defaultTimeoutMs: rpcTimeoutMs,
          onNotification: handleNotification,
          onRequest: handleServerRequest,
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
          const isAlive = child.exitCode === null && child.signalCode === null;
          let sent = false;

          if (deliveryUnconfirmed) {
            transport.endStdin();
            return false;
          }

          const phase1Ms =
            activePhase1GracefulMs > 0
              ? activePhase1GracefulMs
              : Math.floor((remainingStopBudget() * 4_000) / 8_000);
          const phase1Deadline = activePhase1Deadline ?? monotonicNow() + phase1Ms;
          // 明确预留 endStdin() 后进程自然退出观察窗口，确保 sendProtocolCancel 在 processTree 阶段 1 截止前收敛
          const exitMarginMs = Math.min(800, Math.floor(phase1Ms * 0.25));
          const sendDeadline = phase1Deadline - exitMarginMs;
          const closeReserve = Math.min(MAX_SESSION_CLOSE_MS, Math.floor(phase1Ms * 0.3));

          if (
            sessionState.sessionId &&
            (promptWriteState === 'confirmed' || promptWriteState === 'pending') &&
            !promptTerminalReceived &&
            isAlive
          ) {
            try {
              await transport.sendNotification('session/cancel', {
                sessionId: sessionState.sessionId,
              });
              sent = true;
            } catch {
              sent = false;
            }

            // 发完 session/cancel 后在预留 closeReserve 与 exitMarginMs 之前有界等待取消终帧或退出
            if (sent && promptResponsePromise && !promptTerminalReceived) {
              const waitCancelMs = Math.max(0, sendDeadline - closeReserve - monotonicNow());
              if (waitCancelMs > 0) {
                const racers: Array<Promise<unknown>> = [promptResponsePromise];
                if (childExitPromise) racers.push(childExitPromise);
                await raceWithBoundedTimeout(racers, waitCancelMs);
              }
            }
          }

          if (sessionState.sessionId && child.exitCode === null && child.signalCode === null) {
            const closeBudget = Math.min(
              MAX_SESSION_CLOSE_MS,
              Math.max(0, sendDeadline - monotonicNow()),
            );
            if (closeBudget > 0) {
              await transport
                .request(
                  'session/close',
                  { sessionId: sessionState.sessionId },
                  { timeoutMs: closeBudget },
                )
                .catch(() => {});
            }
          }
          transport.endStdin();
          return sent;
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

        // 1. initialize + onInitialized（每步之间均核查 firstStopCause，避免取消后误推进至 onBeforeSend）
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

        // 2. session/resume 或 session/new（严禁降级）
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

        // 3. session/set_config_option（支持自定义驱动配置协商）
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

        // 4. beforeSend（发送前校验子进程存活与未 EOF，防止已退出时误调 onStarted/假记账）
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
          promptAcceptingUpdates = true;
          promptWriteState = 'pending';

          const promptHandle = transport.startRpc<unknown>(
            'session/prompt',
            {
              sessionId: sessionState.sessionId,
              prompt: [...promptBlocks],
            },
            { timeoutMs: null, isPrompt: true },
          );

          // 同步挂载单层写状态迁移与终帧观察，杜绝微任务竞态与终帧早于写回调时的悬挂/误覆写
          promptWriteSettledPromise = promptHandle.writePromise.then(
            () => {
              if (promptWriteState === 'pending') {
                promptWriteState = 'confirmed';
              }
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
              promptTerminalReceived = true;
              const rec = asRecord(promptRes) ?? {};
              const rawStopReason =
                typeof rec['stopReason'] === 'string' && rec['stopReason'].trim().length > 0
                  ? rec['stopReason'].trim()
                  : null;
              promptStopReason = rawStopReason;
              options.onPromptResult?.(rec);
              // 如实锁存真实 end_turn 事实（即使已有 blockedReason 亦独立记录，仲裁层仍优先 blockedReason）
              if (rawStopReason === 'end_turn' && !promptError) {
                endTurnLatched = true;
                processTree?.markEndTurnReceived();
              }
            },
            (err: unknown) => {
              if (!promptTerminalReceived) {
                promptError = promptError ?? (err instanceof Error ? err : new Error(String(err)));
              }
            },
          );
          promptResponsePromise = promptObserved;

          // 发出瞬间若子进程已退出/EOF，立即排空并拒收 pending prompt，杜绝挂死至 deadlineAt
          if (isChildDeadOrEof()) {
            rejectPromptIfExited();
          }

          // 写确认、真实终帧与 stop 中止三方竞速：终帧早于写回调到达时立即推进收敛
          await Promise.race([promptWriteSettledPromise, promptObserved, writeAbortPromise]);

          const writeStateAfterRace = (): PromptWriteState => promptWriteState;
          if ((writeStateAfterRace() === 'confirmed' && !isChildDeadOrEof()) || promptTerminalReceived) {
            try {
              await options.hooks?.onStarted?.({
                activityText: 'prompt_sent',
                binding: buildBaseSessionBinding(true),
              });
            } catch (err) {
              // start_record_failed 通过 blockedReason 优先仲裁，不回退已观察到的 endTurnLatched 事实
              blockedReason = 'start_record_failed';
              blockedMessage = err instanceof Error ? err.message : String(err);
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
        // 发送前收到停止/取消中止：若尚未锁存停止首因则按取消收口，交由 finally 完整执行 8s 进程停稳与证据仲裁
        latchStopCause('cancelled');
      } else if (err instanceof AcpSessionError && PRE_START_BLOCKED_REASONS.has(err.reason)) {
        // 若停止首因已锁存（如并发 stop 导致 transport 关闭），严禁覆盖首因误报 resume_failed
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
    const finalBinding = buildBaseSessionBinding(deliveryConfirmed);
    const extras = options.collectResultExtras?.();
    const mergedWarnings = mergeAcpResultWarnings(extras?.['warnings'], sessionState.configWarnings);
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
    get endTurnReceived(): boolean { return endTurnLatched; },
    stop: (cause: string): Promise<StopEvidence | null> => requestStop(cause),
    wait: (): Promise<DriverRunOutcomePort> => waitPromise,
  };
}
