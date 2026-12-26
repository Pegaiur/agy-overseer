// packages/drivers/src/agy-acp.ts — 首个真实驱动 agy-acp（ACP 握手、Windows .cmd 启动、归属校验、图片与原生 Wire 用量）

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BeforeImageEvidence,
  DeliveredContextMetadata,
  DriverProbeResult,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartContextPort,
  StopEvidence,
} from '@ovsr/protocol';
import {
  buildWorkerEnv,
  classifyProbeStopError,
  foldPathKey,
  isStopEvidenceSettled,
  probeWorkspace,
  realpathSafe,
  resolveExecutable,
  type ProbeStopInfo,
} from '@ovsr/platform';
import { STATIC_DRIVER_CAPABILITIES } from './capabilities.ts';
import type { DriverAdapter, DriverRunHandle } from './types.ts';
import {
  startAcpLifecycle,
  type AcpPromptContentBlock,
} from './acp-lifecycle.ts';
import { applyAcpSessionConfig } from './acp-session.ts';
import { createUnstartedStopEvidence } from './acp-lifecycle-helpers.ts';
import {
  extractImageSpecs,
  validateAndLoadAgyImages,
} from './agy-acp-images.ts';
import { AgyWireUsageTracker } from './agy-acp-usage.ts';
import {
  assembleAgyPromptText,
  normalizeEntryPaths,
  resolveUnifiedContext,
  wrapSourceContextSections,
  type SourceRunRecordLike,
} from './source-context.ts';
import { normalizeCwdRel } from './worktree-diff-parse.ts';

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

/** 计算持久 AGY 会话目录：`<realpath(baseTempDir)>/gemini-case-<caseId>-m<slot>`（展开 Windows 8.3 短路径）。 */
export function computePersistentGeminiDir(
  baseTempDir: string,
  caseId: string,
  memberSlot: number,
): string {
  const safeCase = caseId.replace(/[^A-Za-z0-9._-]/g, '_');
  const slot = Math.max(1, Math.min(8, Math.floor(memberSlot)));
  return path.join(realpathSafe(baseTempDir), `gemini-case-${safeCase}-m${slot}`);
}

/** 计算持久 AGY 会话锁键：`agy-dir:<caseId>:m<slot>`。 */
export function computePersistentSessionKey(caseId: string, memberSlot: number): string {
  const slot = Math.max(1, Math.min(8, Math.floor(memberSlot)));
  return `agy-dir:${caseId}:m${slot}`;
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

function quoteWinCmdArg(arg: string): string {
  if (/[\x00\r\n]/.test(arg)) {
    throw new Error('Windows 批处理启动参数禁止包含 NUL/CR/LF 控制字符。');
  }
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/** Windows Node 22+ 安全拉起 .cmd/.bat 目标：经 cmd.exe /d /s /c 与 windowsVerbatimArguments，兼容 taskkill /T /F。 */
export function spawnAgyProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly windowsHide: boolean;
    readonly platform?: NodeJS.Platform;
  },
): ChildProcess {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    const comspec = options.env['ComSpec'] ?? options.env['COMSPEC'] ?? 'cmd.exe';
    const cmdLine = `"${quoteWinCmdArg(command)}${args.length > 0 ? ` ${args.map(quoteWinCmdArg).join(' ')}` : ''}"`;
    return spawn(comspec, ['/d', '/s', '/c', cmdLine], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: options.windowsHide,
      windowsVerbatimArguments: true,
    });
  }

  return spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: options.windowsHide,
    // POSIX 建立独立进程组，确保 process-tree.ts 的 kill(-pid, ...) 可精准强杀整个进程树
    detached: platform !== 'win32',
  });
}

function parsePersistentSessionKey(
  sessionKey: string | undefined,
): { readonly caseId: string; readonly slot: number } | null {
  if (!sessionKey) return null;
  const match = /^agy-dir:(.+):m([1-8])$/.exec(sessionKey.trim());
  if (!match) return null;
  return { caseId: match[1]!, slot: Number(match[2]!) };
}

function verifyPersistentDirOwnership(input: {
  readonly baseTempDir: string;
  readonly caseId: string;
  readonly memberSlot?: number;
  readonly sessionKey?: string;
  readonly explicitSessionDir?: string;
  readonly platform: NodeJS.Platform;
}): { readonly ok: true; readonly geminiDir: string; readonly sessionKey?: string } | { readonly ok: false; readonly message: string } {
  const parsedKey = parsePersistentSessionKey(input.sessionKey);
  if (parsedKey) {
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

  const expectedSlot = input.memberSlot ?? parsedKey?.slot;
  const effectiveSessionKey =
    typeof input.sessionKey === 'string' && input.sessionKey.trim().length > 0
      ? input.sessionKey.trim()
      : expectedSlot !== undefined
        ? computePersistentSessionKey(input.caseId, expectedSlot)
        : undefined;

  const realBaseTemp = realpathSafe(input.baseTempDir);
  const safeCase = input.caseId.replace(/[^A-Za-z0-9._-]/g, '_');

  if (expectedSlot !== undefined) {
    // 基于可信基目录构造预期物理路径（绝不对预期叶目录做 realpathSafe，防止 Junction/Symlink 绕过归属校验）
    const expectedPhysical = path.join(realBaseTemp, `gemini-case-${safeCase}-m${expectedSlot}`);
    const candidatePath =
      typeof input.explicitSessionDir === 'string' && input.explicitSessionDir.trim().length > 0
        ? path.resolve(input.explicitSessionDir)
        : expectedPhysical;

    if (fs.existsSync(candidatePath)) {
      try {
        if (fs.lstatSync(candidatePath).isSymbolicLink()) {
          return {
            ok: false,
            message: `持久目录不得为符号链接或目录联接点（Junction）：${candidatePath}`,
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
        message: `持久目录真实路径（${realCandidate}）与成员槽位预期物理目录（${expectedPhysical}）归属不符。`,
      };
    }
    return { ok: true, geminiDir: expectedPhysical, sessionKey: effectiveSessionKey };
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
    const caseMatch = /^gemini-case-(.+)-m([1-8])$/.exec(base);
    if (caseMatch && caseMatch[1] !== safeCase) {
      return {
        ok: false,
        message: `sessionDir（${base}）归属其他 Case，拒绝跨 Case 复用。`,
      };
    }
    return { ok: true, geminiDir: resolvedExplicit, sessionKey: effectiveSessionKey };
  }

  return { ok: true, geminiDir: '', sessionKey: effectiveSessionKey };
}

function createImmediateBlockedHandle(
  runId: string,
  outcome: DriverRunOutcomePort,
): DriverRunHandlePort {
  const settled = Promise.resolve(outcome);
  const evidence = outcome.stopEvidence ?? createUnstartedStopEvidence();
  return {
    runId,
    capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
    endTurnReceived: false,
    async stop(): Promise<StopEvidence | null> {
      return evidence;
    },
    wait(): Promise<DriverRunOutcomePort> {
      return settled;
    },
  };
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

      // 1. 存在显式 sourceRunId 时必须解析（未注入解析器或找不到/ID 不符一律 Fail-Closed）
      const requestedSourceRunId =
        typeof context.sourceRunId === 'string' && context.sourceRunId.trim().length > 0
          ? context.sourceRunId.trim()
          : undefined;
      let sourceRun: SourceRunRecordLike | null = null;
      if (requestedSourceRunId) {
        if (!options.resolveSourceRun) {
          return createImmediateBlockedHandle(context.runId, {
            status: 'blocked',
            reason: 'source_resolver_unavailable',
            message: `已指定上游来源 ${requestedSourceRunId}，但驱动未注入来源解析器，拒绝静默跳过。`,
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

      // 存在 worktree 且携带宿主 sourceCheckoutRoot 时，按宿主物理检出身份做同检出校验（贯通 worktree <-> direct 与 worktree <-> worktree）
      let targetCheckoutRoot: string;
      let targetCheckoutKey: string | undefined;
      if (context.worktree) {
        const rawOrigin =
          typeof context.worktree.sourceCheckoutRoot === 'string' &&
          context.worktree.sourceCheckoutRoot.trim().length > 0
            ? realpathSafe(context.worktree.sourceCheckoutRoot)
            : undefined;
        if (rawOrigin) {
          targetCheckoutRoot = rawOrigin;
          targetCheckoutKey = context.worktree.checkoutKey.startsWith('git:')
            ? `git:${foldPathKey(rawOrigin, platform)}`
            : context.worktree.checkoutKey;
        } else {
          targetCheckoutRoot = context.worktree.checkoutRoot;
          targetCheckoutKey = context.worktree.checkoutKey;
        }
      } else {
        targetCheckoutRoot = realpathSafe(workspaceDir);
        targetCheckoutKey = undefined;
      }
      if (!context.worktree && requestedSourceRunId) {
        let probed: Awaited<ReturnType<typeof probeWorkspace>> | null = null;
        try {
          probed = await probeWorkspace(workspaceDir, { platform });
        } catch {
          probed = null;
        }
        if (probed && probed.gitState === 'git') {
          targetCheckoutRoot = probed.checkoutRoot;
          targetCheckoutKey = probed.checkoutKey;
        } else {
          const realWs = realpathSafe(workspaceDir);
          if (typeof context.cwdRel === 'string' && context.cwdRel.trim().length > 0 && context.cwdRel.trim() !== '.') {
            const normRel = normalizeCwdRel(context.cwdRel);
            if (normRel !== '.') {
              const depth = normRel.split('/').length;
              targetCheckoutRoot = realpathSafe(
                path.resolve(realWs, ...Array.from({ length: depth }, () => '..')),
              );
            } else {
              targetCheckoutRoot = realWs;
            }
          } else {
            targetCheckoutRoot = probed?.checkoutRoot ?? realWs;
            targetCheckoutKey = probed?.checkoutKey;
          }
        }
      }

      const unified = resolveUnifiedContext({
        caseContextEmbeddedInRawPrompt: context.caseContextEmbeddedInRawPrompt,
        sourceRun,
        requestedSourceRunId,
        sourceMode: context.sourceMode,
        driverProfile: 'acp',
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

      // 2. 统一持久性判定与目录归属核验（涵盖 memberSlot / agy-dir: sessionKey / 非空 sessionDir）
      const explicitSessionDir =
        typeof context.sessionDir === 'string' && context.sessionDir.trim().length > 0
          ? context.sessionDir.trim()
          : undefined;

      const ownership = verifyPersistentDirOwnership({
        baseTempDir,
        caseId: context.caseId,
        memberSlot: context.memberSlot,
        sessionKey: context.sessionKey,
        explicitSessionDir,
        platform,
      });

      if (!ownership.ok) {
        return createImmediateBlockedHandle(context.runId, {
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
      const hasRawPrompt =
        typeof context.rawPrompt === 'string' && context.rawPrompt.trim().length > 0;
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
            return createImmediateBlockedHandle(context.runId, {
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
          return createImmediateBlockedHandle(context.runId, {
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
        preResolvedCmd = resolved ?? executable;
      }

      if (isResuming && isPersistent) {
        let dirExists = false;
        try {
          dirExists = fs.existsSync(geminiDir) && fs.statSync(geminiDir).isDirectory();
        } catch {
          dirExists = false;
        }
        if (!dirExists) {
          return createImmediateBlockedHandle(context.runId, {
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
          return createImmediateBlockedHandle(context.runId, {
            status: 'blocked',
            reason: isResuming ? 'resume_failed' : 'session_dir_prepare_failed',
            message: `AGY 会话目录准备失败（${geminiDir}）：${err instanceof Error ? err.message : String(err)}`,
            preStartBlocked: true,
            stopEvidence: createUnstartedStopEvidence(),
          });
        }
      }

      // 3. 准备待投递元数据候选与图片/用量状态
      const pendingDeliveryMeta: DeliveredContextMetadata =
        directEntryPaths && !unified.pendingDeliveryMeta.deliveredEntryPaths
          ? { ...unified.pendingDeliveryMeta, deliveredEntryPaths: directEntryPaths }
          : unified.pendingDeliveryMeta;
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

      const baseBinding: Record<string, unknown> = {
        geminiDir,
        keepSessionDir: isPersistent,
        ...(effectiveSessionKey ? { sessionKey: effectiveSessionKey } : {}),
      };

      const isMissingIsolatedBaseline =
        context.worktree?.attached === true &&
        context.worktree.kind === 'worktree' &&
        (!context.worktree.baseline?.commitRef ||
          context.worktree.baseline.commitRef.trim().length === 0);

      const handle = startAcpLifecycle({
        runId: context.runId,
        cwd: workspaceDir,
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
          const loaded = validateAndLoadAgyImages(
            imageSpecs,
            workspaceDir,
            state.promptCapabilities,
          );
          loadedImageBlocks = loaded.blocks;
          beforeImages = loaded.beforeImages;
        },

        applyCustomConfig: async (transport, state) => {
          await applyAcpSessionConfig(transport, state, {
            model: context.model,
            thoughtLevel: context.thoughtLevel,
            mode: context.mode,
            timeoutMs: options.rpcTimeoutMs,
            requireModelReady: true,
          });
        },

        buildPromptBlocks: () => {
          return [{ type: 'text', text: promptText }, ...loadedImageBlocks];
        },

        onSessionUpdate: (update, accepting) => {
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
          const usageSummary = usageTracker.finalize(finalUsageRaw);
          return {
            ...(usageSummary ? { usageSummary } : {}),
            ...(tempDirPreserved ? { tempSessionDirPreserved: true } : {}),
            ...(tempDirCleanupError ? { tempSessionDirCleanupError: tempDirCleanupError } : {}),
          };
        },

        onFinalCleanup: (evidence) => {
          // 物理防护：仅清理明确创建的 gemini-<runId> 临时目录，严禁触碰任何持久或显式目录
          if (isPersistent || tempDirPath === null) return;
          if (!isStopEvidenceSettled(evidence)) {
            tempDirPreserved = true;
            return;
          }
          try {
            fs.rmSync(tempDirPath, { recursive: true, force: true });
          } catch (err) {
            tempDirPreserved = true;
            tempDirCleanupError = err instanceof Error ? err.message : String(err);
          }
        },
      });

      const originalWait = handle.wait.bind(handle);
      return {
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

          // 契约 §2.1：隔离 attached worktree 缺基线时，ACP 完成仲裁为 unknown/missing_baseline_commit（补录原始完成诊断）
          const finalOutcome: DriverRunOutcomePort =
            isMissingIsolatedBaseline && outcome.status === 'completed'
              ? {
                  ...outcome,
                  status: 'unknown',
                  reason: 'missing_baseline_commit',
                  message: '隔离 worktree 缺少基线提交（baseline.commitRef），无法建立可信变更依据。',
                  ...(usageSummary ? { usageSummary } : {}),
                  ...(beforeImages.length > 0 ? { beforeImages } : {}),
                  result: {
                    ...patchedResult,
                    originalStatus:
                      typeof patchedResult['originalStatus'] === 'string' &&
                      patchedResult['originalStatus'].length > 0
                        ? patchedResult['originalStatus']
                        : 'completed',
                    originalReason:
                      typeof patchedResult['originalReason'] === 'string' &&
                      patchedResult['originalReason'].length > 0
                        ? patchedResult['originalReason']
                        : (outcome.reason ?? 'end_turn'),
                  },
                }
              : {
                  ...outcome,
                  ...(usageSummary ? { usageSummary } : {}),
                  ...(beforeImages.length > 0 ? { beforeImages } : {}),
                  result: patchedResult,
                };

          return finalOutcome;
        },
      };
    },
  };
}
