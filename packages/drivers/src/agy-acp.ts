// packages/drivers/src/agy-acp.ts — 首个真实驱动 agy-acp（ACP 握手、Windows .cmd 启动、归属校验、图片与原生 Wire 用量）

import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BeforeImageEvidence,
  DriverProbeResult,
  DriverRunOutcomePort,
  DriverStartContextPort,
  StopEvidence,
} from '@ovsr/protocol';
import {
  buildWorkerEnv,
  classifyProbeStopError,
  foldPathKey,
  isStopEvidenceSettled,
  realpathSafe,
  resolveExecutable,
  spawnManagedProcess,
  type ProbeStopInfo,
} from '@ovsr/platform';
import { STATIC_DRIVER_CAPABILITIES } from './capabilities.ts';
import type { DriverAdapter, DriverRunHandle } from './types.ts';
import {
  startAcpLifecycle,
  type AcpPromptContentBlock,
} from './acp-lifecycle.ts';
import {
  applyAcpSessionConfig,
  assertAcpModelReady,
  assertAcpWriteModeReady,
  type AcpSessionState,
} from './acp-session.ts';
import {
  applyMissingIsolatedBaselineOutcome,
  createUnstartedStopEvidence,
} from './acp-lifecycle-helpers.ts';
import {
  extractImageSpecs,
  validateAndLoadAgyImages,
} from './agy-acp-images.ts';
import { AgyWireUsageTracker } from './agy-acp-usage.ts';
import {
  assembleDriverPromptAndDeliveryMeta,
  createImmediateBlockedHandle,
  resolveDriverSourceContext,
  resolveDriverTargetCheckout,
} from './driver-source-context.ts';
import type { SourceRunRecordLike } from './source-context.ts';

export interface AgySpawnSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
}

export interface AgyAcpDriverOptions {
  readonly baseTempDir?: string;
  readonly executable?: string;
  readonly resolveExe?: (
    cmd: string,
    opts?: { readonly onTimeout?: (info: ProbeStopInfo) => void },
  ) => string | null;
  readonly buildSpawnSpec?: (params: {
    readonly defaultCommand: string;
    readonly defaultArgs: readonly string[];
    readonly geminiDir: string;
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly context: DriverStartContextPort;
  }) => AgySpawnSpec;
  readonly spawnFn?: (
    command: string,
    args: readonly string[],
    options: { readonly cwd: string; readonly env: Record<string, string>; readonly windowsHide: boolean },
  ) => ChildProcess;
  readonly resolveSourceRun?: (sourceRunId: string) => SourceRunRecordLike | null;
  readonly rpcTimeoutMs?: number;
  readonly stopBudgetMs?: number;
  readonly now?: () => number;
  readonly baseEnv?: Readonly<Record<string, unknown>>;
  readonly platform?: NodeJS.Platform;
}

/** 计算持久 AGY 会话目录：`<realpath(baseTempDir)>/gemini-case-<caseId>-m<slot>`（展开 Windows 8.3 短路径；解除 1..8 硬截断，支持任意正整数槽位）。 */
export function computePersistentGeminiDir(
  baseTempDir: string,
  caseId: string,
  memberSlot: number,
): string {
  const safeCase = caseId.replace(/[^A-Za-z0-9._-]/g, '_');
  const slot = Math.max(1, Math.floor(memberSlot));
  return path.join(realpathSafe(baseTempDir), `gemini-case-${safeCase}-m${slot}`);
}

/** 计算持久 AGY 会话锁键：`agy-dir:<caseId>:m<slot>`（支持任意正整数槽位）。 */
export function computePersistentSessionKey(caseId: string, memberSlot: number): string {
  const slot = Math.max(1, Math.floor(memberSlot));
  return `agy-dir:${caseId}:m${slot}`;
}

/** 计算 V6 持久 Worker 锚定 AGY 会话目录：`<realpath(baseTempDir)>/gemini-worker-<safeWorkerId>`。 */
export function computeWorkerGeminiDir(
  baseTempDir: string,
  workerId: string,
): string {
  const safeWorker = workerId.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(realpathSafe(baseTempDir), `gemini-worker-${safeWorker}`);
}

/** 计算 V6 持久 Worker 锚定 AGY 会话锁键：`agy-dir:worker:<workerId>`。 */
export function computeWorkerSessionKey(workerId: string): string {
  return `agy-dir:worker:${workerId}`;
}

/** 计算临时 AGY 会话目录：`<baseTempDir>/gemini-<runId>`。 */
export function computeTempGeminiDir(baseTempDir: string, runId: string): string {
  const safeRun = runId.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(baseTempDir, `gemini-${safeRun}`);
}

/** 构造生产态 agy acp CLI 启动参数（严禁附加 --sandbox）。 */
export function buildAgyAcpArgs(geminiDir: string): readonly string[] {
  return [
    'acp',
    '--process-per-session',
    '--include-default-customizations=false',
    '--disable-telemetry',
    '--gemini-dir',
    geminiDir,
  ];
}

/** 兼容别名：指向 @ovsr/platform#spawnManagedProcess（保持 Windows .cmd/.bat 与 POSIX 独立进程组语义完全一致）。 */
export const spawnAgyProcess = spawnManagedProcess;

type ParsedPersistentSessionKey =
  | { readonly kind: 'worker'; readonly workerId: string }
  | { readonly kind: 'case'; readonly caseId: string; readonly slot: number };

function parsePersistentSessionKey(
  sessionKey: string | undefined,
): ParsedPersistentSessionKey | null {
  if (!sessionKey) return null;
  const trimmed = sessionKey.trim();
  const workerMatch = /^agy-dir:worker:([^\s:]+)$/.exec(trimmed);
  if (workerMatch) {
    return { kind: 'worker', workerId: workerMatch[1]! };
  }
  const caseMatch = /^agy-dir:(.+):m([1-9]\d*)$/.exec(trimmed);
  if (caseMatch) {
    return { kind: 'case', caseId: caseMatch[1]!, slot: Number(caseMatch[2]!) };
  }
  return null;
}

export function verifyPersistentDirOwnership(input: {
  readonly baseTempDir: string;
  readonly caseId: string;
  readonly workerInstanceId?: string;
  readonly memberSlot?: number;
  readonly keepSessionDir?: boolean;
  readonly sessionKey?: string;
  readonly explicitSessionDir?: string;
  readonly platform: NodeJS.Platform;
}): { readonly ok: true; readonly geminiDir: string; readonly sessionKey?: string } | { readonly ok: false; readonly message: string } {
  const parsedKey = parsePersistentSessionKey(input.sessionKey);
  const trimmedWorkerId =
    typeof input.workerInstanceId === 'string' && input.workerInstanceId.trim().length > 0
      ? input.workerInstanceId.trim()
      : undefined;
  const realBaseTemp = realpathSafe(input.baseTempDir);

  const checkNotSymlinkAndMatches = (
    candidatePath: string,
    expectedPhysical: string,
    label: string,
  ): { readonly ok: true } | { readonly ok: false; readonly message: string } => {
    if (fs.existsSync(candidatePath)) {
      try {
        if (fs.lstatSync(candidatePath).isSymbolicLink()) {
          return {
            ok: false,
            message: `${label}不得为符号链接或目录联接点（Junction）：${candidatePath}`,
          };
        }
      } catch {
        // 交由下方 realpathSafe 继续核验
      }
    }
    const realCandidate = realpathSafe(candidatePath);
    if (foldPathKey(realCandidate, input.platform) !== foldPathKey(expectedPhysical, input.platform)) {
      return {
        ok: false,
        message: `${label}真实路径（${realCandidate}）与预期物理目录（${expectedPhysical}）归属不符。`,
      };
    }
    return { ok: true };
  };

  // 分支 1：V6 持久 Worker 锚定目录（agy-dir:worker:<workerId> 或 keepSessionDir + workerInstanceId）
  if (parsedKey?.kind === 'worker') {
    const expectedWorkerId =
      trimmedWorkerId ?? (input.caseId === parsedKey.workerId ? input.caseId : undefined);
    if (!expectedWorkerId || parsedKey.workerId !== expectedWorkerId) {
      return {
        ok: false,
        message: `Worker 持久锁键 ${input.sessionKey} 归属 ${parsedKey.workerId}，与当前实例 ${expectedWorkerId ?? input.caseId} 不一致。`,
      };
    }
    const safeWorker = expectedWorkerId.replace(/[^A-Za-z0-9._-]/g, '_');
    const expectedPhysical = path.join(realBaseTemp, `gemini-worker-${safeWorker}`);
    const candidatePath =
      typeof input.explicitSessionDir === 'string' && input.explicitSessionDir.trim().length > 0
        ? path.resolve(input.explicitSessionDir)
        : expectedPhysical;
    const checked = checkNotSymlinkAndMatches(candidatePath, expectedPhysical, 'Worker 持久目录');
    if (!checked.ok) return checked;
    return {
      ok: true,
      geminiDir: expectedPhysical,
      sessionKey: computeWorkerSessionKey(expectedWorkerId),
    };
  }

  if (parsedKey?.kind === 'case') {
    if (parsedKey.caseId !== input.caseId) {
      return {
        ok: false,
        message: `持久锁键 ${input.sessionKey} 归属 Case ${parsedKey.caseId}，与当前 ${input.caseId} 不一致。`,
      };
    }
    if (input.memberSlot !== undefined && parsedKey.slot !== input.memberSlot) {
      return {
        ok: false,
        message: `持久锁键 ${input.sessionKey} 槽位 m${parsedKey.slot} 与 memberSlot=${input.memberSlot} 冲突。`,
      };
    }
  }

  const expectedSlot = input.memberSlot ?? (parsedKey?.kind === 'case' ? parsedKey.slot : undefined);
  const effectiveSessionKey =
    typeof input.sessionKey === 'string' && input.sessionKey.trim().length > 0
      ? input.sessionKey.trim()
      : expectedSlot !== undefined
        ? computePersistentSessionKey(input.caseId, expectedSlot)
        : undefined;

  const safeCase = input.caseId.replace(/[^A-Za-z0-9._-]/g, '_');

  if (expectedSlot !== undefined) {
    // 基于可信基目录构造预期物理路径（绝不对预期叶目录做 realpathSafe，防止 Junction/Symlink 绕过归属校验）
    const expectedPhysical = path.join(realBaseTemp, `gemini-case-${safeCase}-m${expectedSlot}`);
    const candidatePath =
      typeof input.explicitSessionDir === 'string' && input.explicitSessionDir.trim().length > 0
        ? path.resolve(input.explicitSessionDir)
        : expectedPhysical;
    const checked = checkNotSymlinkAndMatches(candidatePath, expectedPhysical, '持久目录');
    if (!checked.ok) return checked;
    return { ok: true, geminiDir: expectedPhysical, sessionKey: effectiveSessionKey };
  }

  // 分支 2：无槽位且携带 workerInstanceId 的显式持久运行（自动锚定 gemini-worker-<workerId>）
  if (trimmedWorkerId && input.keepSessionDir === true && !input.explicitSessionDir) {
    const safeWorker = trimmedWorkerId.replace(/[^A-Za-z0-9._-]/g, '_');
    const expectedPhysical = path.join(realBaseTemp, `gemini-worker-${safeWorker}`);
    const checked = checkNotSymlinkAndMatches(expectedPhysical, expectedPhysical, 'Worker 持久目录');
    if (!checked.ok) return checked;
    return {
      ok: true,
      geminiDir: expectedPhysical,
      sessionKey: effectiveSessionKey ?? computeWorkerSessionKey(trimmedWorkerId),
    };
  }

  if (typeof input.explicitSessionDir === 'string' && input.explicitSessionDir.trim().length > 0) {
    const absExplicit = path.resolve(input.explicitSessionDir);
    if (fs.existsSync(absExplicit)) {
      try {
        if (fs.lstatSync(absExplicit).isSymbolicLink()) {
          return {
            ok: false,
            message: `显式 sessionDir 不得为符号链接或 Junction：${absExplicit}`,
          };
        }
      } catch {
        // 忽略 lstat 异常
      }
    }
    const resolvedExplicit = realpathSafe(absExplicit);
    const base = path.basename(resolvedExplicit);
    const caseMatch = /^gemini-case-(.+)-m([1-9]\d*)$/.exec(base);
    if (caseMatch && caseMatch[1] !== safeCase) {
      return {
        ok: false,
        message: `sessionDir（${base}）归属其他 Case，拒绝跨 Case 复用。`,
      };
    }
    const workerDirMatch = /^gemini-worker-(.+)$/.exec(base);
    if (workerDirMatch) {
      const ownerId = trimmedWorkerId ?? input.caseId;
      const safeOwner = ownerId.replace(/[^A-Za-z0-9._-]/g, '_');
      if (workerDirMatch[1] !== safeOwner) {
        return {
          ok: false,
          message: `sessionDir（${base}）归属其他 Worker，拒绝跨 Worker 复用。`,
        };
      }
    }
    return { ok: true, geminiDir: resolvedExplicit, sessionKey: effectiveSessionKey };
  }

  return { ok: true, geminiDir: '', sessionKey: effectiveSessionKey };
}

export function createAgyAcpDriver(options: AgyAcpDriverOptions = {}): DriverAdapter {
  // 启动时展开 Windows 8.3 短路径（如 RUNNER~1），防止与 verifyPersistentDirOwnership 真实路径失配
  const baseTempDir = realpathSafe(
    options.baseTempDir ?? path.join(os.tmpdir(), 'agy-overseer-next-worktrees'),
  );
  const executable = options.executable ?? 'agy';
  const platform = options.platform ?? process.platform;
  const resolveEnv: Record<string, string | undefined> | undefined = options.baseEnv
    ? Object.fromEntries(
        Object.entries(options.baseEnv).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : undefined;
  const resolveExe =
    options.resolveExe ??
    ((cmd: string, opts?: { readonly onTimeout?: (info: ProbeStopInfo) => void }) =>
      resolveExecutable(cmd, {
        platform,
        ...(resolveEnv ? { env: resolveEnv } : {}),
        ...(opts?.onTimeout ? { onTimeout: opts.onTimeout } : {}),
      }));
  const spawnFn =
    options.spawnFn ??
    ((cmd, args, opts) =>
      spawnAgyProcess(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        windowsHide: opts.windowsHide,
        platform,
      }));
  const activeHandles = new Set<DriverRunHandle>();
  let disposed = false;

  return {
    id: 'agy-acp',
    label: 'Antigravity ACP',
    transport: 'acp',
    implemented: true,
    capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],

    async probe(): Promise<DriverProbeResult> {
      let stopInfo: ProbeStopInfo | null = null;
      let resolved: string | null = null;
      try {
        resolved = resolveExe(executable, {
          onTimeout: (info) => {
            if (!stopInfo) stopInfo = info;
          },
        });
      } catch (err) {
        const stop = classifyProbeStopError(err);
        if (stop) {
          stopInfo = stop;
        } else {
          return {
            id: 'agy-acp',
            available: false,
            reason: 'agy_probe_failed',
            warnings: ['agy_probe_failed'],
            capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
          };
        }
      }
      if (!resolved) {
        const stop = stopInfo as ProbeStopInfo | null;
        if (stop !== null) {
          return {
            id: 'agy-acp',
            available: false,
            reason: stop.aborted ? 'ABORTED' : 'ETIMEDOUT',
            warnings: ['agy_probe_failed'],
            capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
          };
        }
        return {
          id: 'agy-acp',
          available: false,
          reason: 'executable_not_found',
          warnings: ['agy_not_installed'],
          capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
        };
      }
      return {
        id: 'agy-acp',
        available: true,
        reason: null,
        warnings: [],
        capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
        exe: resolved,
      };
    },

    async start(context: DriverStartContextPort): Promise<DriverRunHandle> {
      const workspaceDir = context.worktree?.worktreeCwd ?? context.cwd ?? process.cwd();
      const isResuming =
        (typeof context.resumeSessionId === 'string' && context.resumeSessionId.trim().length > 0) ||
        (typeof context.sessionId === 'string' && context.sessionId.trim().length > 0);
      // 1. 三驱动共享目标检出坐标推导并解析统一来源上下文
      const { targetCheckoutRoot, targetCheckoutKey } = await resolveDriverTargetCheckout({
        context,
        workspaceDir,
        platform,
      });

      const sourceCtx = resolveDriverSourceContext({
        driverId: 'agy-acp',
        driverProfile: 'acp',
        context,
        resolveSourceRun: options.resolveSourceRun,
        targetCheckoutRoot,
        targetCheckoutKey,
        platform,
      });
      if (!sourceCtx.ok) return sourceCtx.blocked;
      const { unified } = sourceCtx;

      // 2. 统一持久性判定与目录归属核验（涵盖 memberSlot / agy-dir: sessionKey / 非空 sessionDir）
      const explicitSessionDir =
        typeof context.sessionDir === 'string' && context.sessionDir.trim().length > 0
          ? context.sessionDir.trim()
          : undefined;

      const ownership = verifyPersistentDirOwnership({
        baseTempDir,
        caseId: context.caseId,
        workerInstanceId: context.workerInstanceId,
        memberSlot: context.memberSlot,
        keepSessionDir: context.keepSessionDir,
        sessionKey: context.sessionKey,
        explicitSessionDir,
        platform,
      });

      if (!ownership.ok) {
        return createImmediateBlockedHandle('agy-acp', context.runId, {
          status: 'blocked',
          reason: isResuming ? 'resume_failed' : 'session_dir_mismatch',
          message: ownership.message,
          preStartBlocked: true,
          stopEvidence: createUnstartedStopEvidence(),
        });
      }

      const isPersistent = context.keepSessionDir === true || ownership.geminiDir.length > 0;
      const tempDirPath = isPersistent ? null : computeTempGeminiDir(baseTempDir, context.runId);
      const geminiDir = ownership.geminiDir.length > 0 ? ownership.geminiDir : (tempDirPath ?? computeTempGeminiDir(baseTempDir, context.runId));
      const effectiveSessionKey = ownership.sessionKey;

      // 在创建目录前完成 prompt / entryPaths 预校验，防止非法入参抛错遗留空临时目录
      const { promptText, pendingDeliveryMeta } = assembleDriverPromptAndDeliveryMeta(
        context,
        unified,
      );

      // 在创建目录与拉起子进程前预解析可执行文件：探测超时/中止立即 preStartBlocked，绝不回落裸命令强行 spawn
      let preResolvedCmd = executable;
      if (!options.buildSpawnSpec) {
        let resolveStop: ProbeStopInfo | null = null;
        let resolved: string | null = null;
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
            return createImmediateBlockedHandle('agy-acp', context.runId, {
              status: 'blocked',
              reason: 'agy_probe_failed',
              message: `解析 AGY 可执行文件失败：${err instanceof Error ? err.message : String(err)}`,
              preStartBlocked: true,
              stopEvidence: createUnstartedStopEvidence(),
              result: { warnings: ['agy_probe_failed'] },
            });
          }
        }
        const stop = resolveStop as ProbeStopInfo | null;
        if (!resolved && stop !== null) {
          return createImmediateBlockedHandle('agy-acp', context.runId, {
            status: 'blocked',
            reason: stop.aborted ? 'ABORTED' : 'ETIMEDOUT',
            message: stop.aborted
              ? '解析 AGY 可执行文件已取消，已阻断启动。'
              : '解析 AGY 可执行文件超时，已阻断启动，禁止回落裸命令拉起。',
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
            result: { warnings: ['agy_probe_failed'] },
          });
        }
        if (!resolved) {
          return createImmediateBlockedHandle('agy-acp', context.runId, {
            status: 'blocked',
            reason: 'executable_not_found',
            message: `未找到 AGY 可执行文件（${executable}），已阻断启动。`,
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
            result: { warnings: ['agy_not_installed'] },
          });
        }
        preResolvedCmd = resolved;
      }

      if (isResuming && isPersistent) {
        let dirExists = false;
        try {
          dirExists = fs.existsSync(geminiDir) && fs.statSync(geminiDir).isDirectory();
        } catch {
          dirExists = false;
        }
        if (!dirExists) {
          return createImmediateBlockedHandle('agy-acp', context.runId, {
            status: 'blocked',
            reason: 'resume_failed',
            message: `续聊持久目录不存在或不可访问：${geminiDir}`,
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
          });
        }
      } else {
        try {
          fs.mkdirSync(geminiDir, { recursive: true });
          if (!fs.statSync(geminiDir).isDirectory()) {
            throw new Error(`目标路径不是目录：${geminiDir}`);
          }
        } catch (err) {
          return createImmediateBlockedHandle('agy-acp', context.runId, {
            status: 'blocked',
            reason: isResuming ? 'resume_failed' : 'session_dir_prepare_failed',
            message: `AGY 会话目录准备失败（${geminiDir}）：${err instanceof Error ? err.message : String(err)}`,
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
          });
        }
      }

      // 3. 准备图片与用量状态
      const imageSpecs = extractImageSpecs({
        images: context.images,
        imagePaths: context.imagePaths,
      });
      let loadedImageBlocks: readonly AcpPromptContentBlock[] = [];
      let beforeImages: readonly BeforeImageEvidence[] = [];
      const usageTracker = new AgyWireUsageTracker();
      let finalUsageRaw: unknown;
      let tempDirPreserved = false;
      let tempDirCleanupError: string | undefined;
      let latestSessionState: AcpSessionState | null = null;
      const recordWriteHostModePlanWarning = (
        state: AcpSessionState,
        observedMode?: string | null,
      ): void => {
        const candidate = observedMode !== undefined ? observedMode : state.configObserved['mode'];
        if (
          context.access === 'write' &&
          context.mode === null &&
          typeof candidate === 'string' &&
          candidate.trim().toLowerCase() === 'plan' &&
          !state.configWarnings.includes('write_host_mode_plan')
        ) {
          state.configWarnings.push('write_host_mode_plan');
        }
      };

      const baseBinding: Record<string, unknown> = {
        geminiDir,
        keepSessionDir: isPersistent,
      };

      const isIsolatedWorktree =
        context.worktree?.attached === true && context.worktree.kind === 'worktree';
      const isMissingIsolatedBaseline =
        isIsolatedWorktree &&
        (!context.worktree!.baseline?.commitRef ||
          context.worktree!.baseline.commitRef.trim().length === 0);
      const isIsolatedWorktreeWrite = isIsolatedWorktree && context.access === 'write';

      const handle = startAcpLifecycle({
        runId: context.runId,
        cwd: workspaceDir,
        deferEmptyOutputCheck: isIsolatedWorktreeWrite,
        capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
        hooks: context.hooks,
        rpcTimeoutMs: options.rpcTimeoutMs,
        stopBudgetMs: options.stopBudgetMs,
        deadlineAt: context.deadlineAt,
        now: options.now,
        resumeSessionId: context.resumeSessionId,
        sessionId: context.sessionId,
        sessionKey: effectiveSessionKey,
        model: context.model,
        thoughtLevel: context.thoughtLevel,
        mode: context.mode,
        mcpServers: context.mcpServers,
        acpMcpServers: context.acp?.mcpServers,
        peerToolApproval: context.peerToolApproval,
        pendingDeliveryMeta,
        baseBinding,

        spawnProcess: () => {
          const cleanEnv = buildWorkerEnv(options.baseEnv ?? process.env, 'acp');
          const defaultArgs = buildAgyAcpArgs(geminiDir);
          const resolvedCmd = options.buildSpawnSpec ? executable : preResolvedCmd;
          const spec: AgySpawnSpec = options.buildSpawnSpec
            ? options.buildSpawnSpec({
                defaultCommand: resolvedCmd,
                defaultArgs,
                geminiDir,
                cwd: workspaceDir,
                env: cleanEnv,
                context,
              })
            : { command: resolvedCmd, args: defaultArgs, env: cleanEnv };

          return spawnFn(spec.command, spec.args, {
            cwd: workspaceDir,
            env: spec.env,
            windowsHide: true,
          });
        },

        onInitialized: (state) => {
          latestSessionState = state;
          const loaded = validateAndLoadAgyImages(
            imageSpecs,
            workspaceDir,
            state.promptCapabilities,
          );
          loadedImageBlocks = loaded.blocks;
          beforeImages = loaded.beforeImages;
        },

        applyCustomConfig: async (transport, state) => {
          latestSessionState = state;
          const isWriteTask = context.access === 'write';
          const normalizedReqMode =
            typeof context.mode === 'string' ? context.mode.trim().toLowerCase() : '';
          const skipReadonlyForbiddenMode =
            !isWriteTask &&
            (normalizedReqMode === 'plan' ||
              normalizedReqMode === 'default' ||
              normalizedReqMode === 'accept-edits');
          if (!isWriteTask && !state.configWarnings.includes('readonly_policy_unverified')) {
            // 只读任务保持只读提示边界，绝不主动切为 plan/default/accept-edits，诚实标注 readonly_policy_unverified
            state.configWarnings.push('readonly_policy_unverified');
          }
          if (skipReadonlyForbiddenMode) {
            const warn = `readonly_mode_override_skipped:${normalizedReqMode}`;
            if (!state.configWarnings.includes(warn)) {
              state.configWarnings.push(warn);
            }
          }
          await applyAcpSessionConfig(transport, state, {
            model: context.model,
            thoughtLevel: context.thoughtLevel,
            mode: context.mode,
            timeoutMs: options.rpcTimeoutMs,
            requireModelReady: true,
            requireWriteModeReady: isWriteTask,
            skipModeConfig: skipReadonlyForbiddenMode,
            readonlyModePolicy: !isWriteTask,
          });
          recordWriteHostModePlanWarning(state);
        },

        beforePromptWrite: (state) => {
          latestSessionState = state;
          recordWriteHostModePlanWarning(state);
          assertAcpModelReady(state, undefined, context.model);
          if (context.access === 'write') {
            assertAcpWriteModeReady(state, undefined, context.mode);
          }
        },

        buildPromptBlocks: () => {
          return [{ type: 'text', text: promptText }, ...loadedImageBlocks];
        },

        onModeObserved: (mode, state) => {
          latestSessionState = state;
          recordWriteHostModePlanWarning(state, mode);
        },

        onSessionUpdate: (update, accepting) => {
          if (latestSessionState) {
            recordWriteHostModePlanWarning(latestSessionState);
          }
          if (accepting) {
            usageTracker.observeUpdate(update);
          }
        },

        onPromptResult: (res) => {
          if (res['usage'] !== undefined) {
            finalUsageRaw = res['usage'];
          }
        },

        collectResultExtras: () => {
          if (latestSessionState) {
            recordWriteHostModePlanWarning(latestSessionState);
          }
          const usageSummary = usageTracker.finalize(finalUsageRaw);
          return {
            ...(usageSummary ? { usageSummary } : {}),
            ...(tempDirPreserved ? { tempSessionDirPreserved: true } : {}),
            ...(tempDirCleanupError ? { tempSessionDirCleanupError: tempDirCleanupError } : {}),
          };
        },

        onFinalCleanup: async (evidence) => {
          // 物理防护：仅清理明确创建的 gemini-<runId> 临时目录，严禁触碰任何持久或显式目录
          if (isPersistent || tempDirPath === null) return;
          if (!isStopEvidenceSettled(evidence)) {
            tempDirPreserved = true;
            return;
          }
          try {
            await fs.promises.rm(tempDirPath, {
              recursive: true,
              force: true,
              maxRetries: 5,
              retryDelay: 50,
            });
          } catch (err) {
            tempDirPreserved = true;
            tempDirCleanupError = err instanceof Error ? err.message : String(err);
          }
        },
      });

      const originalWait = handle.wait.bind(handle);
      const trackedHandle: DriverRunHandle = {
        runId: handle.runId,
        capabilities: handle.capabilities,
        get endTurnReceived(): boolean {
          return handle.endTurnReceived;
        },
        stop(cause: string): Promise<StopEvidence | null> {
          return handle.stop(cause);
        },
        async wait(): Promise<DriverRunOutcomePort> {
          const outcome = await originalWait();
          const usageSummary = usageTracker.finalize(finalUsageRaw);
          const patchedResult: Record<string, unknown> = {
            ...(outcome.result ?? {}),
            ...(usageSummary ? { usageSummary } : {}),
            ...(tempDirPreserved ? { tempSessionDirPreserved: true } : {}),
            ...(tempDirCleanupError ? { tempSessionDirCleanupError: tempDirCleanupError } : {}),
          };

          // 契约 §2.1：隔离 attached worktree 缺基线时，ACP 完成优先仲裁为 unknown/missing_baseline_commit（补录原始完成诊断）
          if (isMissingIsolatedBaseline && outcome.status === 'completed') {
            return applyMissingIsolatedBaselineOutcome(outcome, patchedResult, {
              ...(usageSummary ? { usageSummary } : {}),
              ...(beforeImages.length > 0 ? { beforeImages } : {}),
            });
          }

          return {
            ...outcome,
            ...(usageSummary ? { usageSummary } : {}),
            ...(beforeImages.length > 0 ? { beforeImages } : {}),
            result: patchedResult,
          };
        },
      };

      activeHandles.add(trackedHandle);
      void originalWait().finally(() => {
        activeHandles.delete(trackedHandle);
      });
      if (disposed) {
        void trackedHandle.stop('driver_dispose');
      }
      return trackedHandle;
    },

    async dispose(): Promise<void> {
      disposed = true;
      const handles = [...activeHandles];
      activeHandles.clear();
      await Promise.allSettled(handles.map((h) => h.stop('driver_dispose')));
    },
  };
}
