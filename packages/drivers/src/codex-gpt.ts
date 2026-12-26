// packages/drivers/src/codex-gpt.ts — codex-gpt 真实驱动、离线只读 reconcileCodexRun（按 runId 单飞）与 archiveCodexThread

import type { ChildProcess } from 'node:child_process';
import {
  isEphemeralRun,
  type DriverProbeResult,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type EphemeralRunLike,
  type StopEvidence,
} from '@ovsr/protocol';
import {
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  classifyProbeStopError,
  foldPathKey,
  probeWorkspace,
  realpathSafe,
  resolveCodexExecutable,
  resolveDriverProbeTimeoutMs,
  type ProbeStopInfo,
} from '@ovsr/platform';
import { AcpRpcError } from './acp-transport.ts';
import { createUnstartedStopEvidence } from './acp-lifecycle-helpers.ts';
import { STATIC_DRIVER_CAPABILITIES } from './capabilities.ts';
import {
  assembleAgyPromptText,
  normalizeEntryPaths,
  resolveUnifiedContext,
  wrapSourceContextSections,
  type SourceRunRecordLike,
} from './source-context.ts';
import type { DriverAdapter, DriverRunHandle } from './types.ts';
import {
  CODEX_DEFAULT_ARCHIVE_BUDGET_MS,
  CODEX_DEFAULT_RECONCILE_BUDGET_MS,
  CODEX_RECONCILE_EXCERPT_MAX_BYTES,
  clipReconcileExcerptUtf8,
  extractThreadIdFromPayload,
  extractTurnOutcomeFromThread,
  nonEmptyString,
} from './codex-gpt-protocol.ts';
import {
  initializeCodexTransport,
  spawnCodexConnection,
  startCodexGptSession,
  type CodexSessionOptions,
  type CodexSessionTimings,
} from './codex-gpt-session.ts';
import type { CodexConnectionHandle } from './codex-gpt-connection.ts';

export const DEFAULT_CODEX_PROBE_TIMEOUT_MS = DEFAULT_DRIVER_PROBE_TIMEOUT_MS;

export interface CodexProbeExecResult {
  readonly ok: boolean;
  readonly timedOut?: boolean;
  readonly reason?: string;
  readonly message?: string;
}

export type CodexProbeExecutor = (
  exe: string,
  options: {
    readonly timeoutMs: number;
    readonly baseEnv: Readonly<Record<string, unknown>>;
    readonly platform: NodeJS.Platform;
  },
) => Promise<CodexProbeExecResult>;

export interface CodexGptDriverOptions extends CodexSessionTimings {
  readonly executable?: string;
  readonly resolveExe?: (
    cmd: string,
    opts?: { readonly onTimeout?: (info: ProbeStopInfo) => void },
  ) => string | null;
  readonly commonPaths?: readonly string[];
  readonly homeDir?: string;
  readonly execProbe?: CodexProbeExecutor;
  readonly probeTimeoutMs?: number;
  readonly buildSpawnSpec?: CodexSessionOptions['buildSpawnSpec'];
  readonly spawnFn?: (
    command: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly env: Record<string, string>; readonly windowsHide: boolean },
  ) => ChildProcess;
  readonly resolveSourceRun?: (sourceRunId: string) => SourceRunRecordLike | null;
  readonly baseEnv?: Readonly<Record<string, unknown>>;
  readonly platform?: NodeJS.Platform;
}

export interface ReconcileCodexRunInput {
  readonly runId: string;
  readonly cwd?: string;
  readonly turnId?: string | null;
  readonly binding?: Readonly<Record<string, unknown>> | null;
  readonly input?: Readonly<Record<string, unknown>> | null;
  readonly ephemeral?: boolean | null;
}

export interface ReconcileCodexRunResult {
  readonly runId: string;
  readonly threadId: string | null;
  readonly turnId: string | null;
  readonly observedStatus: string;
  readonly hasFinalReply: boolean;
  readonly preview: string;
  readonly replyExcerpt: string;
  readonly replyTruncated: boolean;
  readonly message: string;
}

export interface ReconcileCodexOptions {
  readonly executable?: string;
  readonly resolveExe?: (cmd: string) => string | null;
  readonly buildSpawnSpec?: CodexSessionOptions['buildSpawnSpec'];
  readonly spawnFn?: CodexGptDriverOptions['spawnFn'];
  readonly baseEnv?: Readonly<Record<string, unknown>>;
  readonly platform?: NodeJS.Platform;
  readonly budgetMs?: number;
  readonly stopBudgetMs?: number;
  readonly singleFlightMap?: Map<string, Promise<ReconcileCodexRunResult>>;
}

export interface ArchiveCodexThreadOptions {
  readonly cwd?: string;
  readonly executable?: string;
  readonly resolveExe?: (cmd: string) => string | null;
  readonly buildSpawnSpec?: CodexSessionOptions['buildSpawnSpec'];
  readonly spawnFn?: CodexGptDriverOptions['spawnFn'];
  readonly baseEnv?: Readonly<Record<string, unknown>>;
  readonly platform?: NodeJS.Platform;
  readonly budgetMs?: number;
  readonly stopBudgetMs?: number;
}

export interface ArchiveCodexThreadResult {
  readonly ok: boolean;
  readonly threadId: string;
  readonly reason: string | null;
  readonly message?: string;
}

const defaultReconcileInFlight = new Map<string, Promise<ReconcileCodexRunResult>>();

function createImmediateBlockedHandle(
  runId: string,
  outcome: DriverRunOutcomePort,
): DriverRunHandlePort {
  const settled = Promise.resolve(outcome);
  const evidence = outcome.stopEvidence ?? createUnstartedStopEvidence();
  return {
    runId,
    capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
    endTurnReceived: false,
    async stop(): Promise<StopEvidence | null> {
      return evidence;
    },
    wait(): Promise<DriverRunOutcomePort> {
      return settled;
    },
  };
}

function buildDefaultResolveExe(
  platform: NodeJS.Platform,
  baseEnv?: Readonly<Record<string, unknown>>,
  commonPaths?: readonly string[],
  homeDir?: string,
): (cmd: string, opts?: { readonly onTimeout?: (info: ProbeStopInfo) => void }) => string | null {
  const resolveEnv: Record<string, string | undefined> | undefined = baseEnv
    ? Object.fromEntries(
        Object.entries(baseEnv).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : undefined;
  return (cmd: string, opts?: { readonly onTimeout?: (info: ProbeStopInfo) => void }) =>
    resolveCodexExecutable({
      cmd,
      platform,
      ...(resolveEnv ? { env: resolveEnv } : {}),
      ...(commonPaths !== undefined ? { commonPaths } : {}),
      ...(homeDir !== undefined ? { homeDir } : {}),
      ...(opts?.onTimeout ? { onTimeout: opts.onTimeout } : {}),
    });
}

/**
 * 离线只读对账 Codex 运行（按 runId 单飞、默认 15s 预算）：
 * - 仅允许已绑定真实持久 Codex 线程；
 * - 仅执行 thread/read，绝不 thread/resume、绝不写运行状态、绝不自动 release；
 * - 缺 turnId 返回 turn_unbound，最新轮仅作提示，严禁冒认其回复；
 * - 摘录按 UTF-8 安全截至 4096 B。
 */
export function reconcileCodexRun(
  run: ReconcileCodexRunInput,
  options: ReconcileCodexOptions = {},
): Promise<ReconcileCodexRunResult> {
  const inFlight = options.singleFlightMap ?? defaultReconcileInFlight;
  const existing = inFlight.get(run.runId);
  if (existing) return existing;

  const task = (async (): Promise<ReconcileCodexRunResult> => {
    const binding = run.binding ?? {};
    const ephemeralCheck: EphemeralRunLike = {
      ephemeral: run.ephemeral,
      binding: {
        ephemeral: typeof binding['ephemeral'] === 'boolean' ? binding['ephemeral'] : undefined,
        sessionMode: typeof binding['sessionMode'] === 'string' ? binding['sessionMode'] : undefined,
      },
      input:
        run.input && typeof run.input['ephemeral'] === 'boolean'
          ? { ephemeral: run.input['ephemeral'] }
          : undefined,
    };

    const threadId = nonEmptyString(binding['threadId']);
    const turnId = nonEmptyString(binding['turnId']) ?? nonEmptyString(run.turnId);

    if (isEphemeralRun(ephemeralCheck) || !threadId) {
      return {
        runId: run.runId,
        threadId: null,
        turnId,
        observedStatus: 'thread_unbound',
        hasFinalReply: false,
        preview: '',
        replyExcerpt: '',
        replyTruncated: false,
        message: isEphemeralRun(ephemeralCheck)
          ? '临时线程不支持离线 reconcile 对账。'
          : '该运行尚未绑定有效的持久 Codex threadId。',
      };
    }

    const platform = options.platform ?? process.platform;
    const baseEnv = options.baseEnv ?? process.env;
    const executable = options.executable ?? 'codex';
    const resolveExe = options.resolveExe ?? buildDefaultResolveExe(platform, baseEnv);
    const resolvedCmd = options.buildSpawnSpec ? executable : resolveExe(executable);
    if (!resolvedCmd) {
      return {
        runId: run.runId,
        threadId,
        turnId,
        observedStatus: 'unreachable',
        hasFinalReply: false,
        preview: '',
        replyExcerpt: '',
        replyTruncated: false,
        message: '未找到 codex 可执行文件，无法执行只读对账。',
      };
    }

    const budgetMs = options.budgetMs ?? CODEX_DEFAULT_RECONCILE_BUDGET_MS;
    const deadlineAt = Date.now() + budgetMs;
    const remainingMs = (): number => deadlineAt - Date.now();
    const stopBudgetMs = options.stopBudgetMs ?? 4_000;
    let conn: CodexConnectionHandle | null = null;

    try {
      conn = spawnCodexConnection({
        executable: resolvedCmd,
        cwd: run.cwd ?? process.cwd(),
        baseEnv,
        platform,
        rpcTimeoutMs: budgetMs,
        stopBudgetMs,
        mode: 'readback',
        buildSpawnSpec: options.buildSpawnSpec,
        spawnFn: options.spawnFn,
      });

      const initRem = remainingMs();
      if (initRem <= 0) throw new AcpRpcError('ETIMEDOUT', 'reconcile 总预算耗尽。');
      await initializeCodexTransport(conn.transport, initRem);
      const readRem = remainingMs();
      if (readRem <= 0) throw new AcpRpcError('ETIMEDOUT', 'reconcile 总预算耗尽。');
      const rawRead = await conn.transport.request(
        'thread/read',
        { threadId, includeTurns: true },
        { timeoutMs: readRem },
      );

      const readThreadId = extractThreadIdFromPayload(rawRead);
      if (!readThreadId || readThreadId !== threadId) {
        return {
          runId: run.runId,
          threadId,
          turnId,
          observedStatus: 'thread_mismatch',
          hasFinalReply: false,
          preview: '',
          replyExcerpt: '',
          replyTruncated: false,
          message: `thread/read 返回线程 ID（${readThreadId ?? 'none'}）与预期（${threadId}）不符。`,
        };
      }

      if (!turnId) {
        const probeLatest = extractTurnOutcomeFromThread(rawRead, '__missing__').latestTurnId;
        return {
          runId: run.runId,
          threadId,
          turnId: null,
          observedStatus: 'turn_unbound',
          hasFinalReply: false,
          preview: '',
          replyExcerpt: '',
          replyTruncated: false,
          message: probeLatest
            ? `运行尚未绑定 turnId，禁止冒认线程最新轮次（latestTurnId=${probeLatest}）。`
            : '运行尚未绑定 turnId，无法匹配对应轮次。',
        };
      }

      const extracted = extractTurnOutcomeFromThread(rawRead, turnId);
      if (!extracted.found) {
        return {
          runId: run.runId,
          threadId,
          turnId,
          observedStatus: 'turn_not_found',
          hasFinalReply: false,
          preview: '',
          replyExcerpt: '',
          replyTruncated: false,
          message: `在线程 ${threadId} 中未找到目标轮次 ${turnId}。`,
        };
      }

      const clipped = clipReconcileExcerptUtf8(
        extracted.finalText,
        CODEX_RECONCILE_EXCERPT_MAX_BYTES,
      );

      return {
        runId: run.runId,
        threadId,
        turnId,
        observedStatus: extracted.isActive ? 'inProgress' : (extracted.status ?? 'unknown'),
        hasFinalReply: extracted.hasFinalReply,
        preview: clipped.preview,
        replyExcerpt: clipped.excerpt,
        replyTruncated: clipped.truncated,
        message: extracted.isActive
          ? `目标轮次 ${turnId} 仍在进行中（inProgress）。`
          : `观测到目标轮次 ${turnId} 状态为 ${extracted.status ?? 'unknown'}。`,
      };
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      const isTimeout = code === 'ETIMEDOUT';
      return {
        runId: run.runId,
        threadId,
        turnId,
        observedStatus: isTimeout ? 'timeout' : 'unreachable',
        hasFinalReply: false,
        preview: '',
        replyExcerpt: '',
        replyTruncated: false,
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (conn) {
        await conn.closeAndVerify('reconcile_done');
      }
    }
  })();

  inFlight.set(run.runId, task);
  const cleanup = () => {
    if (inFlight.get(run.runId) === task) {
      inFlight.delete(run.runId);
    }
  };
  task.then(cleanup, cleanup);
  return task;
}

/** 独立 8s 预算归档指定 Codex 线程（持久跨轮线程绝不在常规完成时自动归档）。 */
export async function archiveCodexThread(
  threadId: string,
  options: ArchiveCodexThreadOptions = {},
): Promise<ArchiveCodexThreadResult> {
  const cleanId = nonEmptyString(threadId);
  if (!cleanId) {
    return { ok: false, threadId: '', reason: 'invalid_thread_id', message: '缺少有效 threadId。' };
  }
  const platform = options.platform ?? process.platform;
  const baseEnv = options.baseEnv ?? process.env;
  const executable = options.executable ?? 'codex';
  const resolveExe = options.resolveExe ?? buildDefaultResolveExe(platform, baseEnv);
  const resolvedCmd = options.buildSpawnSpec ? executable : resolveExe(executable);
  if (!resolvedCmd) {
    return {
      ok: false,
      threadId: cleanId,
      reason: 'executable_not_found',
      message: '未找到 codex 可执行文件。',
    };
  }

  const budgetMs = options.budgetMs ?? CODEX_DEFAULT_ARCHIVE_BUDGET_MS;
  const deadlineAt = Date.now() + budgetMs;
  const remainingMs = (): number => deadlineAt - Date.now();
  let conn: CodexConnectionHandle | null = null;

  try {
    conn = spawnCodexConnection({
      executable: resolvedCmd,
      cwd: options.cwd ?? process.cwd(),
      baseEnv,
      platform,
      rpcTimeoutMs: budgetMs,
      stopBudgetMs: options.stopBudgetMs ?? 3_000,
      mode: 'readback',
      buildSpawnSpec: options.buildSpawnSpec,
      spawnFn: options.spawnFn,
    });

    const initRem = remainingMs();
    if (initRem <= 0) throw new AcpRpcError('ETIMEDOUT', 'archiveThread 总预算耗尽。');
    await initializeCodexTransport(conn.transport, initRem);
    const archRem = remainingMs();
    if (archRem <= 0) throw new AcpRpcError('ETIMEDOUT', 'archiveThread 总预算耗尽。');
    await conn.transport.request('thread/archive', { threadId: cleanId }, { timeoutMs: archRem });
    return { ok: true, threadId: cleanId, reason: null };
  } catch (err) {
    return {
      ok: false,
      threadId: cleanId,
      reason: 'archive_failed',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (conn) {
      await conn.closeAndVerify('archive_done');
    }
  }
}

export function createCodexGptDriver(options: CodexGptDriverOptions = {}): DriverAdapter {
  const executable = options.executable ?? 'codex';
  const platform = options.platform ?? process.platform;
  const baseEnv = options.baseEnv ?? process.env;
  const resolveExe =
    options.resolveExe ??
    buildDefaultResolveExe(platform, baseEnv, options.commonPaths, options.homeDir);

  return {
    id: 'codex-gpt',
    label: 'Codex Stdio',
    transport: 'stdio',
    implemented: true,
    capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],

    async probe(probeOptions): Promise<DriverProbeResult> {
      let resolveStop: ProbeStopInfo | null = null;
      let resolved: string | null = null;
      if (options.buildSpawnSpec) {
        resolved = executable;
      } else {
        try {
          resolved = resolveExe(executable, {
            onTimeout: (info) => {
              if (!resolveStop) resolveStop = info;
            },
          });
        } catch (err) {
          const stop = classifyProbeStopError(err);
          if (stop) {
            resolveStop = stop;
          } else {
            return {
              id: 'codex-gpt',
              available: false,
              reason: 'codex_probe_failed',
              warnings: ['codex_probe_failed'],
              capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
            };
          }
        }
      }
      if (!resolved) {
        const stop = resolveStop as ProbeStopInfo | null;
        if (stop !== null) {
          return {
            id: 'codex-gpt',
            available: false,
            reason: stop.aborted ? 'ABORTED' : 'ETIMEDOUT',
            warnings: ['codex_probe_failed'],
            capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
          };
        }
        return {
          id: 'codex-gpt',
          available: false,
          reason: 'executable_not_found',
          warnings: [],
          capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
        };
      }
      const timeoutMs = resolveDriverProbeTimeoutMs({
        explicitMs: probeOptions?.timeoutMs ?? options.probeTimeoutMs,
        env: baseEnv,
        fallbackMs: DEFAULT_CODEX_PROBE_TIMEOUT_MS,
      });
      const runHandshake: CodexProbeExecutor =
        options.execProbe ??
        (async (exe, probeOpts) => {
          let conn: CodexConnectionHandle | null = null;
          try {
            conn = spawnCodexConnection({
              executable: exe,
              cwd: process.cwd(),
              baseEnv: probeOpts.baseEnv,
              platform: probeOpts.platform,
              rpcTimeoutMs: probeOpts.timeoutMs,
              stopBudgetMs: Math.min(2_000, probeOpts.timeoutMs),
              mode: 'readback',
              buildSpawnSpec: options.buildSpawnSpec,
              spawnFn: options.spawnFn,
            });
            await initializeCodexTransport(conn.transport, probeOpts.timeoutMs);
            return { ok: true };
          } catch (err) {
            const code = (err as { code?: unknown } | null)?.code;
            return {
              ok: false,
              timedOut: code === 'ETIMEDOUT',
              reason: code === 'ETIMEDOUT' ? 'ETIMEDOUT' : 'codex_probe_failed',
              message: err instanceof Error ? err.message : String(err),
            };
          } finally {
            if (conn) {
              await conn.closeAndVerify('probe_done');
            }
          }
        });

      const res = await runHandshake(resolved, { timeoutMs, baseEnv, platform });
      if (!res.ok) {
        return {
          id: 'codex-gpt',
          available: false,
          reason: res.timedOut ? 'ETIMEDOUT' : (res.reason ?? 'codex_probe_failed'),
          warnings: ['codex_probe_failed'],
          capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
          exe: resolved,
        };
      }
      return {
        id: 'codex-gpt',
        available: true,
        reason: null,
        warnings: [],
        capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
        exe: resolved,
      };
    },

    async start(context: DriverStartContextPort): Promise<DriverRunHandle> {
      const workspaceDir = context.worktree?.worktreeCwd ?? context.cwd ?? process.cwd();

      // 1. 先解析统一来源上下文：来源阻断直接返回 blocked + preStartBlocked: true，零连接启动
      const requestedSourceRunId = nonEmptyString(context.sourceRunId) ?? undefined;
      let sourceRun: SourceRunRecordLike | null = null;
      if (requestedSourceRunId) {
        if (!options.resolveSourceRun) {
          return createImmediateBlockedHandle(context.runId, {
            status: 'blocked',
            reason: 'source_resolver_unavailable',
            message: `已指定上游来源 ${requestedSourceRunId}，但驱动未注入来源解析器。`,
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
          });
        }
        sourceRun = options.resolveSourceRun(requestedSourceRunId);
        if (!sourceRun) {
          return createImmediateBlockedHandle(context.runId, {
            status: 'blocked',
            reason: 'source_run_not_found',
            message: `找不到上游来源运行：${requestedSourceRunId}`,
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
          });
        }
      }

      let targetCheckoutRoot = realpathSafe(workspaceDir);
      let targetCheckoutKey: string | undefined;
      if (context.worktree) {
        const rawOrigin = nonEmptyString(context.worktree.sourceCheckoutRoot);
        if (rawOrigin) {
          targetCheckoutRoot = realpathSafe(rawOrigin);
          targetCheckoutKey = context.worktree.checkoutKey.startsWith('git:')
            ? `git:${foldPathKey(targetCheckoutRoot, platform)}`
            : context.worktree.checkoutKey;
        } else {
          targetCheckoutRoot = context.worktree.checkoutRoot;
          targetCheckoutKey = context.worktree.checkoutKey;
        }
      } else if (requestedSourceRunId) {
        try {
          const probed = await probeWorkspace(workspaceDir, { platform });
          targetCheckoutRoot = probed.checkoutRoot;
          targetCheckoutKey = probed.checkoutKey;
        } catch {
          // 忽略探测异常，沿用 realpathSafe
        }
      }

      const unified = resolveUnifiedContext({
        caseContextEmbeddedInRawPrompt: context.caseContextEmbeddedInRawPrompt,
        sourceRun,
        requestedSourceRunId,
        sourceMode: context.sourceMode,
        driverProfile: 'gpt',
        runsDir: context.runsDir,
        targetCheckoutRoot,
        targetCheckoutKey,
        platform,
        existingPendingMeta: context.pendingDeliveryMeta,
      });

      if (!unified.ok) {
        return createImmediateBlockedHandle(context.runId, {
          status: 'blocked',
          reason: unified.reason,
          message: unified.message,
          preStartBlocked: true,
          stopEvidence: createUnstartedStopEvidence(),
        });
      }

      // 2. 校验可执行文件存在性（超时/中止严禁降级为 executable_not_found）
      let resolveStop: ProbeStopInfo | null = null;
      let resolvedCmd: string | null = null;
      if (options.buildSpawnSpec) {
        resolvedCmd = executable;
      } else {
        try {
          resolvedCmd = resolveExe(executable, {
            onTimeout: (info) => {
              if (!resolveStop) resolveStop = info;
            },
          });
        } catch (err) {
          const stop = classifyProbeStopError(err);
          if (stop) {
            resolveStop = stop;
          } else {
            return createImmediateBlockedHandle(context.runId, {
              status: 'blocked',
              reason: 'codex_probe_failed',
              message: `解析 codex 可执行文件失败：${err instanceof Error ? err.message : String(err)}`,
              preStartBlocked: true,
              stopEvidence: createUnstartedStopEvidence(),
              result: { warnings: ['codex_probe_failed'] },
            });
          }
        }
      }
      if (!resolvedCmd) {
        const stop = resolveStop as ProbeStopInfo | null;
        if (stop !== null) {
          return createImmediateBlockedHandle(context.runId, {
            status: 'blocked',
            reason: stop.aborted ? 'ABORTED' : 'ETIMEDOUT',
            message: stop.aborted
              ? '解析 codex 可执行文件已取消，已阻断启动。'
              : '解析 codex 可执行文件超时，已阻断启动，禁止降级为未安装。',
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
            result: { warnings: ['codex_probe_failed'] },
          });
        }
        return createImmediateBlockedHandle(context.runId, {
          status: 'blocked',
          reason: 'executable_not_found',
          message: '未找到 codex 可执行文件，无法启动 Codex 会话。',
          preStartBlocked: true,
          stopEvidence: createUnstartedStopEvidence(),
        });
      }

      // 3. 装配提示词与待投递元数据候选
      const hasRawPrompt = nonEmptyString(context.rawPrompt) !== null;
      const directEntryPaths =
        !hasRawPrompt && context.entryPaths && context.entryPaths.length > 0
          ? normalizeEntryPaths(context.entryPaths)
          : undefined;
      const wrappedExtra = wrapSourceContextSections(unified.sections, unified.mode);
      const promptText = assembleAgyPromptText({
        rawPrompt: hasRawPrompt ? context.rawPrompt : undefined,
        prompt: context.prompt,
        brief: context.brief,
        scope: hasRawPrompt ? undefined : context.scope,
        entryPaths: directEntryPaths,
        wrappedContext: wrappedExtra,
        access: context.access,
      });

      const pendingDeliveryMeta =
        directEntryPaths && !unified.pendingDeliveryMeta.deliveredEntryPaths
          ? { ...unified.pendingDeliveryMeta, deliveredEntryPaths: directEntryPaths }
          : unified.pendingDeliveryMeta;

      const ephemeral =
        typeof context.ephemeral === 'boolean'
          ? context.ephemeral
          : context.ephemeralTriState === 'ephemeral';

      return startCodexGptSession({
        context,
        cwd: workspaceDir,
        promptText,
        ephemeral,
        pendingDeliveryMeta,
        executable: resolvedCmd,
        baseEnv,
        platform,
        buildSpawnSpec: options.buildSpawnSpec,
        spawnFn: options.spawnFn,
        rpcTimeoutMs: options.rpcTimeoutMs,
        silenceWindowMs: options.silenceWindowMs,
        maxSilenceExtensions: options.maxSilenceExtensions,
        hardTimeoutMs: options.hardTimeoutMs,
        stopBudgetMs: options.stopBudgetMs,
        maxConsecutiveInteractionDenials: options.maxConsecutiveInteractionDenials,
        now: options.now,
      });
    },
  };
}
