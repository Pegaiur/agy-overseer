// scripts/takeover-rehearsal.ts — 离线副本接管与可回退演练控制器（严格 Fail-Closed：全分步路径隔离、内核锁归属核验、未终态/未释放门禁与异常自动回退）

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  type PluginProfile,
} from '@ovsr/protocol';
import {
  IpcClient,
  assertIsolatedNextDataDir,
  readRuntimeState,
  realpathSafe,
  type SidecarRuntimeInfo,
} from '@ovsr/platform';
import { REPO_ROOT } from './build.ts';
import { verifyReleaseArchive, type VerifyReleaseArchiveResult } from './release.ts';
import {
  computeDirectoryDigestManifest,
  copyDirectoryTreeStrict,
  forceKillProcessTree,
  isPathStrictlyInside,
  isPidAlive,
  isSidecarKernelMutexHeld,
  manifestsEqual,
  pathsOverlap,
  prepareIsolatedChildEnv,
  queryRunIdsReadOnly,
  readSidecarLockFile,
  replaceDirectoryAtomically,
  replaceDirectoryPairAtomically,
  resolveValidatedExplicitChildTemp,
  verifyNewBundleViaMcp,
  waitForKernelMutexReleased,
  waitForProcessStopped,
  type FileDigestEntry,
  type NewBundleVerificationResult,
} from './takeover-helpers.ts';
import { extractZipToDirectory } from './zip.ts';

export type { FileDigestEntry };
export { computeDirectoryDigestManifest, isPidAlive, waitForProcessStopped };

export interface RehearsalIsolationContext {
  readonly homeDir?: string;
  readonly tempDir?: string;
  readonly repoRoot?: string;
}

export interface RehearsalBackupManifest {
  readonly createdAt: string;
  readonly backupDir: string;
  readonly pluginFiles: readonly FileDigestEntry[];
  readonly dataFiles: readonly FileDigestEntry[];
}

export interface DrainCheckResult {
  readonly hadRunningSidecar: boolean;
  readonly drained: boolean;
  readonly pid?: number;
  readonly instanceId?: string;
}

export interface UnknownGateResult {
  readonly ok: boolean;
  readonly unreleasedRunIds: readonly string[];
}

export interface IncompleteRunsGateResult {
  readonly ok: boolean;
  readonly incompleteRunIds: readonly string[];
}

export interface TakeoverDispatchProbe {
  readonly projectPath: string;
  readonly adapter?: 'agy-acp' | 'codex-gpt' | 'hermes-acp';
  readonly brief?: string;
  readonly waitTimeoutSec?: number;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface TakeoverRehearsalOptions extends RehearsalIsolationContext {
  readonly profile?: PluginProfile;
  readonly archivePath: string;
  readonly checksumPath?: string;
  readonly expectedVersion?: string;
  readonly targetPluginDir: string;
  readonly targetDataDir: string;
  readonly backupRootDir: string;
  readonly expectedHistoricalCaseIds?: readonly string[];
  readonly expectedHistoricalRunIds?: readonly string[];
  readonly dispatchProbe?: TakeoverDispatchProbe;
  readonly childEnv?: Readonly<Record<string, string | undefined>>;
  readonly stopTimeoutMs?: number;
}

export interface TakeoverRehearsalReport {
  readonly profile: PluginProfile;
  readonly verifiedArchive: VerifyReleaseArchiveResult;
  readonly drainResult: DrainCheckResult;
  readonly unknownGate: UnknownGateResult;
  readonly incompleteGate: IncompleteRunsGateResult;
  readonly backup: RehearsalBackupManifest;
  readonly newBundleVerification: NewBundleVerificationResult;
  readonly rollbackVerification: {
    readonly restoredPluginDigestMatch: boolean;
    readonly restoredDataDigestMatch: boolean;
    readonly restartedOldSidecarPid: number;
    readonly restartedOldInstanceId: string;
  };
}

/**
 * 单路径 Fail-Closed 演练隔离守卫（供全部可编程分步导出 API 与总控入口复用）：
 * 1. 严禁触碰或包含现役插件/数据/配置目录、正式通道默认临时数据目录与仓内源码目录；
 * 2. 必须严格位于隔离临时目录（os.tmpdir()）子目录内（禁止直接传 tempDir 根或仓内 plugin/）。
 */
export function assertRehearsalPathIsolated(
  label: string,
  rawPath: string,
  context: RehearsalIsolationContext = {},
): string {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `演练路径 ${label} 不能为空。`);
  }

  const homeDir = context.homeDir ?? os.homedir();
  const tempDir = context.tempDir ?? os.tmpdir();
  const repoRoot = context.repoRoot ?? REPO_ROOT;

  const real = realpathSafe(rawPath);
  const resolvedHome = realpathSafe(homeDir);
  const resolvedTemp = realpathSafe(tempDir);
  const resolvedRepo = realpathSafe(repoRoot);

  assertIsolatedNextDataDir(real, homeDir, fs.realpathSync.native, tempDir);

  const sensitiveTargets = [
    path.join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-overseer'),
    path.join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-overseer-data'),
    path.join(resolvedHome, '.gemini', 'antigravity', 'plugins', 'agy-overseer'),
    path.join(resolvedHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer'),
    path.join(resolvedHome, '.gemini', 'config', 'config.json'),
    path.join(resolvedHome, '.codex'),
    path.join(resolvedHome, '.hermes'),
    path.join(resolvedTemp, 'agy-overseer-data'),
    path.join(resolvedTemp, 'agy-overseer-worktrees'),
    path.join(resolvedTemp, 'agy-overseer-signals'),
    resolvedRepo,
  ].map((p) => realpathSafe(p));

  for (const sensitive of sensitiveTargets) {
    if (pathsOverlap(real, sensitive)) {
      throw new ContractError(
        ERROR_CODES.INVALID_ARGUMENT,
        `离线接管演练禁止触碰或包含现役/正式/仓内路径（${label}=${real}）。`,
        { details: { label, path: real, sensitive } },
      );
    }
  }

  if (!isPathStrictlyInside(real, resolvedTemp)) {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      `离线接管演练路径 ${label} 必须严格位于隔离临时目录（${resolvedTemp}）子目录内，实际：${real}`,
      { details: { label, path: real, tempDir: resolvedTemp } },
    );
  }

  return real;
}

/** 校验演练三目录均通过单路径隔离守卫且彼此不嵌套或重叠。 */
export function assertRehearsalPathsIsolated(
  paths: {
    readonly targetPluginDir: string;
    readonly targetDataDir: string;
    readonly backupRootDir: string;
  },
  homeDir: string = os.homedir(),
  context: Omit<RehearsalIsolationContext, 'homeDir'> = {},
): {
  readonly targetPluginDir: string;
  readonly targetDataDir: string;
  readonly backupRootDir: string;
} {
  const ctx: RehearsalIsolationContext = { homeDir, ...context };
  const targetPluginDir = assertRehearsalPathIsolated('targetPluginDir', paths.targetPluginDir, ctx);
  const targetDataDir = assertRehearsalPathIsolated('targetDataDir', paths.targetDataDir, ctx);
  const backupRootDir = assertRehearsalPathIsolated('backupRootDir', paths.backupRootDir, ctx);

  if (
    pathsOverlap(targetPluginDir, targetDataDir) ||
    pathsOverlap(targetPluginDir, backupRootDir) ||
    pathsOverlap(targetDataDir, backupRootDir)
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      '演练目标插件目录、数据目录与备份目录彼此不得嵌套或重叠。',
    );
  }

  return { targetPluginDir, targetDataDir, backupRootDir };
}

/**
 * 核验 targetDataDir 内 sidecar-runtime.json 确属当前演练副本目录的运行中 Sidecar：
 * - 若 OS 内核单飞锁未被持有且 PID 存活，说明该运行态文件复制自外部在线实例（如现役 Sidecar），立即 Fail-Closed 拒操作；
 * - 若内核锁已被持有，再交叉核对 sidecar.lock 的 pid 与 instanceId 严格一致。
 */
async function resolveOwnedReplicaRuntime(
  safeDataDir: string,
): Promise<{ readonly runtime: SidecarRuntimeInfo | null; readonly mutexHeld: boolean }> {
  const statePath = path.join(safeDataDir, 'sidecar-runtime.json');
  const state = readRuntimeState(statePath);
  const mutexHeld = await isSidecarKernelMutexHeld(safeDataDir);
  if (!state) return { runtime: null, mutexHeld };

  if (!mutexHeld) {
    if (isPidAlive(state.pid)) {
      throw new ContractError(
        ERROR_CODES.INSTANCE_MISMATCH,
        `副本 sidecar-runtime.json 指向的进程（pid=${state.pid}, instanceId=${state.instanceId}）未持有当前副本目录单飞锁，疑似复制自外部在线实例，拒绝交互。`,
        { reason: 'foreign_sidecar_runtime', details: { pid: state.pid, instanceId: state.instanceId } },
      );
    }
    return { runtime: null, mutexHeld: false };
  }

  const lock = readSidecarLockFile(safeDataDir);
  if (!lock || lock.pid !== state.pid || lock.instanceId !== state.instanceId) {
    throw new ContractError(
      ERROR_CODES.INSTANCE_MISMATCH,
      '副本 sidecar.lock 与 sidecar-runtime.json 归属不一致，拒绝向未证实归属的 Sidecar 发信号。',
      { reason: 'foreign_sidecar_runtime', details: { runtimePid: state.pid, lockPid: lock?.pid ?? null } },
    );
  }
  return { runtime: state, mutexHeld: true };
}

/** 步骤 1：探测旧 Sidecar 健康与在途运行（先检隔离与内核锁归属，发现活跃运行或内核锁未释放立即 Fail-Closed）。 */
export async function probeOldSidecarIdle(
  targetDataDir: string,
  timeoutMs: number = 3_000,
  isolation: RehearsalIsolationContext = {},
): Promise<{ readonly runtime: SidecarRuntimeInfo | null }> {
  const safeDataDir = assertRehearsalPathIsolated('targetDataDir', targetDataDir, isolation);
  const { runtime: state, mutexHeld } = await resolveOwnedReplicaRuntime(safeDataDir);
  if (!state) {
    if (mutexHeld) {
      throw new ContractError(
        ERROR_CODES.BUSY,
        '副本运行态文件缺失但 OS 内核单飞锁仍被持有（旧 Sidecar 正在关停落盘或启动），拒绝放行。',
        { reason: 'sidecar_mutex_held' },
      );
    }
    return { runtime: null };
  }

  const client = new IpcClient({
    host: state.host,
    port: state.port,
    expectedInstanceId: state.instanceId,
    expectedProfile: state.profile,
    timeoutMs,
  });

  try {
    const health = await client.health(state.instanceId);
    if (health.pid !== state.pid) {
      throw new ContractError(
        ERROR_CODES.INSTANCE_MISMATCH,
        `Sidecar /v1/health 返回 PID（${health.pid}）与副本记录（${state.pid}）不一致，拒绝接管。`,
        { reason: 'foreign_sidecar_runtime', details: { expectedPid: state.pid, actualPid: health.pid } },
      );
    }
    if ((health.activeRuns ?? 0) > 0) {
      throw new ContractError(
        ERROR_CODES.BUSY,
        `旧 Sidecar 仍有 ${health.activeRuns} 个活跃运行未排空，拒绝接管。`,
        { reason: 'active_runs_in_flight', details: { activeRuns: health.activeRuns } },
      );
    }
    return { runtime: state };
  } catch (err) {
    if (
      err instanceof ContractError &&
      err.code === ERROR_CODES.SIDECAR_UNAVAILABLE &&
      !isPidAlive(state.pid)
    ) {
      return { runtime: null };
    }
    throw err;
  }
}

/** 步骤 1b/3a：校验归属后向副本 Sidecar 发送 /v1/admin/reload 排空门禁并等待其完全停稳退出。 */
export async function drainAndStopSidecar(
  targetDataDir: string,
  stopTimeoutMs: number = 8_000,
  isolation: RehearsalIsolationContext = {},
  options: { readonly forceOnBusy?: boolean } = {},
): Promise<DrainCheckResult> {
  const safeDataDir = assertRehearsalPathIsolated('targetDataDir', targetDataDir, isolation);
  const { runtime: state, mutexHeld } = await resolveOwnedReplicaRuntime(safeDataDir);
  if (!state) {
    if (!mutexHeld) return { hadRunningSidecar: false, drained: true };
    const released = await waitForKernelMutexReleased(safeDataDir, stopTimeoutMs);
    if (!released) {
      throw new ContractError(
        ERROR_CODES.BUSY,
        '副本运行态文件已移除但 OS 内核单飞锁在停稳窗口内仍未释放，拒绝备份/切换正在关停的数据库。',
        { reason: 'sidecar_mutex_held' },
      );
    }
    return { hadRunningSidecar: true, drained: true };
  }

  const client = new IpcClient({
    host: state.host,
    port: state.port,
    expectedInstanceId: state.instanceId,
    expectedProfile: state.profile,
    timeoutMs: 3_000,
  });

  // 发送 reload 前再经 /v1/health 复核 PID 与实例归属
  try {
    const health = await client.health(state.instanceId);
    if (health.pid !== state.pid) {
      throw new ContractError(
        ERROR_CODES.INSTANCE_MISMATCH,
        `排空前复核 PID 失配（期望 ${state.pid}，实际 ${health.pid}），拒绝发送 reload。`,
        { reason: 'foreign_sidecar_runtime' },
      );
    }
  } catch (err) {
    if (
      err instanceof ContractError &&
      err.code === ERROR_CODES.SIDECAR_UNAVAILABLE &&
      !isPidAlive(state.pid)
    ) {
      return { hadRunningSidecar: false, drained: true };
    }
    throw err;
  }

  let reloadAccepted = false;
  try {
    const res = await client.request<{
      readonly ok?: boolean;
      readonly accepted?: boolean;
      readonly error?: { readonly code?: string; readonly message?: string };
    }>({
      method: 'POST',
      path: '/v1/admin/reload',
      body: { ifInstanceId: state.instanceId },
      isWrite: true,
    });
    if (res.statusCode === 202 && res.body.ok === true && res.body.accepted === true) {
      reloadAccepted = true;
    } else if (options.forceOnBusy === true) {
      forceKillProcessTree(state.pid);
      const killed = await waitForProcessStopped(state.pid, stopTimeoutMs);
      if (!killed) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `强制停止演练 Sidecar（pid=${state.pid}）超时。`,
          { reason: 'sidecar_stop_timeout', details: { pid: state.pid } },
        );
      }
    } else {
      throw new ContractError(
        ERROR_CODES.BUSY,
        res.body.error?.message ?? `Sidecar 拒绝排空（HTTP ${res.statusCode}），拒绝接管。`,
        { reason: 'drain_rejected', details: { statusCode: res.statusCode } },
      );
    }
  } catch (err) {
    if (
      err instanceof ContractError &&
      err.code === ERROR_CODES.SIDECAR_UNAVAILABLE &&
      !isPidAlive(state.pid)
    ) {
      return { hadRunningSidecar: false, drained: true };
    }
    throw err;
  }

  if (reloadAccepted) {
    const stopped = await waitForProcessStopped(state.pid, stopTimeoutMs);
    if (!stopped) {
      forceKillProcessTree(state.pid);
      const killed = await waitForProcessStopped(state.pid, 3_000);
      if (!killed) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `旧 Sidecar 进程（pid=${state.pid}）在停稳窗口内未能退出，拒绝继续切换。`,
          { reason: 'sidecar_stop_timeout', details: { pid: state.pid } },
        );
      }
    }
  }

  const mutexReleased = await waitForKernelMutexReleased(safeDataDir, Math.min(3_000, stopTimeoutMs));
  if (!mutexReleased) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `旧 Sidecar 退出后 OS 内核单飞锁仍未释放，拒绝继续备份/切换。`,
      { reason: 'sidecar_mutex_held', details: { pid: state.pid } },
    );
  }
  return {
    hadRunningSidecar: true,
    drained: true,
    pid: state.pid,
    instanceId: state.instanceId,
  };
}

/** 步骤 2a：只读检查副本 overseer-v4.sqlite 是否存在未释放 unknown Run。 */
export async function checkUnreleasedUnknownRuns(
  targetDataDir: string,
  isolation: RehearsalIsolationContext = {},
): Promise<UnknownGateResult> {
  const safeDataDir = assertRehearsalPathIsolated('targetDataDir', targetDataDir, isolation);
  const unreleasedRunIds = await queryRunIdsReadOnly(
    safeDataDir,
    `SELECT id FROM runs WHERE status = 'unknown' AND released_at IS NULL ORDER BY id ASC`,
  );
  return { ok: unreleasedRunIds.length === 0, unreleasedRunIds };
}

/** 步骤 2b：只读检查副本 overseer-v4.sqlite 是否存在崩溃遗留的未终态 Run（starting/running/stopping）。 */
export async function checkIncompleteActiveRuns(
  targetDataDir: string,
  isolation: RehearsalIsolationContext = {},
): Promise<IncompleteRunsGateResult> {
  const safeDataDir = assertRehearsalPathIsolated('targetDataDir', targetDataDir, isolation);
  const incompleteRunIds = await queryRunIdsReadOnly(
    safeDataDir,
    `SELECT id FROM runs WHERE status IN ('starting', 'running', 'stopping') ORDER BY id ASC`,
  );
  return { ok: incompleteRunIds.length === 0, incompleteRunIds };
}

/** 步骤 3b：将旧插件目录与旧数据目录完整复制至带时间戳与 SHA-256 摘要清单的备份目录。 */
export function createRehearsalBackup(
  targetPluginDir: string,
  targetDataDir: string,
  backupRootDir: string,
  isolation: RehearsalIsolationContext = {},
): RehearsalBackupManifest {
  const safe = assertRehearsalPathsIsolated(
    { targetPluginDir, targetDataDir, backupRootDir },
    isolation.homeDir,
    { tempDir: isolation.tempDir, repoRoot: isolation.repoRoot },
  );

  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, '-');
  const backupDir = path.join(safe.backupRootDir, `backup-${stamp}-${crypto.randomBytes(3).toString('hex')}`);
  const pluginBackupDir = path.join(backupDir, 'plugin');
  const dataBackupDir = path.join(backupDir, 'data');
  fs.mkdirSync(backupDir, { recursive: true });
  copyDirectoryTreeStrict(safe.targetPluginDir, pluginBackupDir);
  copyDirectoryTreeStrict(safe.targetDataDir, dataBackupDir);
  const manifest: RehearsalBackupManifest = {
    createdAt,
    backupDir,
    pluginFiles: computeDirectoryDigestManifest(pluginBackupDir),
    dataFiles: computeDirectoryDigestManifest(dataBackupDir),
  };
  fs.writeFileSync(path.join(backupDir, 'backup-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/** 步骤 4a：先校验隔离边界与 verifyReleaseArchive 验包，再解压 11 文件静态包并原子替换目标插件目录。 */
export function switchPluginFromArchive(options: {
  readonly profile: PluginProfile;
  readonly archivePath: string;
  readonly checksumPath?: string;
  readonly expectedVersion?: string;
  readonly targetPluginDir: string;
} & RehearsalIsolationContext): VerifyReleaseArchiveResult {
  const safePluginDir = assertRehearsalPathIsolated('targetPluginDir', options.targetPluginDir, options);

  const verified = verifyReleaseArchive({
    profile: options.profile,
    archivePath: options.archivePath,
    checksumPath: options.checksumPath,
    expectedVersion: options.expectedVersion,
  });

  const parentDir = path.dirname(safePluginDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const stagingDir = path.join(
    parentDir,
    `.rehearsal-stage-${verified.pluginName}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
  );
  try {
    const zipBytes = fs.readFileSync(options.archivePath);
    extractZipToDirectory(zipBytes, stagingDir, { stripTopLevelDir: verified.pluginName });
    replaceDirectoryAtomically(safePluginDir, stagingDir);
    return verified;
  } finally {
    if (fs.existsSync(stagingDir)) fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/** 步骤 5：停稳新 Sidecar -> 从备份原子恢复旧插件与旧数据 -> 逐字节校验摘要一致 -> 复启旧 Sidecar 核验健康并停稳。 */
export async function rollbackFromBackup(options: {
  readonly targetPluginDir: string;
  readonly targetDataDir: string;
  readonly backup: RehearsalBackupManifest;
  readonly profile: PluginProfile;
  readonly childEnv?: Readonly<Record<string, string | undefined>>;
  readonly stopTimeoutMs?: number;
  readonly forceStopNewSidecarOnBusy?: boolean;
  readonly renameFn?: (oldPath: string, newPath: string) => void;
} & RehearsalIsolationContext): Promise<TakeoverRehearsalReport['rollbackVerification']> {
  const safePluginDir = assertRehearsalPathIsolated('targetPluginDir', options.targetPluginDir, options);
  const safeDataDir = assertRehearsalPathIsolated('targetDataDir', options.targetDataDir, options);
  const hostTempDir = options.tempDir ?? os.tmpdir();
  const validateChildTemp = (label: string, candidate: string): string =>
    assertRehearsalPathIsolated(label, candidate, options);
  resolveValidatedExplicitChildTemp(options.childEnv, hostTempDir, validateChildTemp);
  const stopTimeoutMs = options.stopTimeoutMs ?? 8_000;

  await drainAndStopSidecar(safeDataDir, stopTimeoutMs, options, {
    forceOnBusy: options.forceStopNewSidecarOnBusy,
  });

  const pluginParent = path.dirname(safePluginDir);
  const dataParent = path.dirname(safeDataDir);
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const stagedPlugin = path.join(pluginParent, `.rehearsal-restore-plugin-${suffix}`);
  const stagedData = path.join(dataParent, `.rehearsal-restore-data-${suffix}`);

  try {
    copyDirectoryTreeStrict(path.join(options.backup.backupDir, 'plugin'), stagedPlugin);
    copyDirectoryTreeStrict(path.join(options.backup.backupDir, 'data'), stagedData);
    replaceDirectoryPairAtomically(
      { targetDir: safePluginDir, stagedNewDir: stagedPlugin },
      { targetDir: safeDataDir, stagedNewDir: stagedData },
      options.renameFn,
    );
  } finally {
    if (fs.existsSync(stagedPlugin)) fs.rmSync(stagedPlugin, { recursive: true, force: true });
    if (fs.existsSync(stagedData)) fs.rmSync(stagedData, { recursive: true, force: true });
  }

  const restoredPluginDigestMatch = manifestsEqual(
    computeDirectoryDigestManifest(safePluginDir),
    options.backup.pluginFiles,
  );
  const restoredDataDigestMatch = manifestsEqual(
    computeDirectoryDigestManifest(safeDataDir),
    options.backup.dataFiles,
  );
  if (!restoredPluginDigestMatch || !restoredDataDigestMatch) {
    throw new Error(
      `[rehearsal:rollback] 回退恢复校验摘要不一致：pluginMatch=${restoredPluginDigestMatch}, dataMatch=${restoredDataDigestMatch}`,
    );
  }

  const isolatedEnv = prepareIsolatedChildEnv(dataParent, options.childEnv, validateChildTemp, hostTempDir);
  const oldSidecarEntry = path.join(safePluginDir, 'runtime', 'run-sidecar.mjs');
  const child = spawn(
    process.execPath,
    [
      oldSidecarEntry,
      `--profile=${options.profile}`,
      `--plugin-root=${safePluginDir}`,
      `--plugin-data=${safeDataDir}`,
    ],
    {
      cwd: safePluginDir,
      stdio: 'ignore',
      env: isolatedEnv.env,
    },
  );

  const statePath = path.join(safeDataDir, 'sidecar-runtime.json');
  let restartedState: SidecarRuntimeInfo | null = null;
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (fs.existsSync(statePath)) {
        try {
          const parsed = readRuntimeState(statePath);
          if (parsed && parsed.pid === child.pid) {
            const client = new IpcClient({
              host: parsed.host,
              port: parsed.port,
              expectedInstanceId: parsed.instanceId,
              expectedProfile: options.profile,
              timeoutMs: 2_000,
            });
            const health = await client.health(parsed.instanceId);
            if (health.ok && health.ipcMajor === IPC_MAJOR && health.pid === child.pid) {
              restartedState = parsed;
              break;
            }
          }
        } catch {
          // 启动中尚未就绪
        }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!restartedState) throw new Error('[rehearsal:rollback] 恢复后的旧版 Sidecar 未能在超时内就绪。');
    return {
      restoredPluginDigestMatch,
      restoredDataDigestMatch,
      restartedOldSidecarPid: restartedState.pid,
      restartedOldInstanceId: restartedState.instanceId,
    };
  } finally {
    try {
      await drainAndStopSidecar(safeDataDir, stopTimeoutMs, options);
    } catch {
      if (child.pid) forceKillProcessTree(child.pid);
    }
    if (child.pid && isPidAlive(child.pid)) {
      forceKillProcessTree(child.pid);
      await waitForProcessStopped(child.pid, 2_000);
    }
    isolatedEnv.cleanup();
  }
}

async function assertLedgerGatesClean(
  safeDataDir: string,
  phaseLabel: string,
  isolation: RehearsalIsolationContext,
): Promise<{ readonly unknownGate: UnknownGateResult; readonly incompleteGate: IncompleteRunsGateResult }> {
  const unknownGate = await checkUnreleasedUnknownRuns(safeDataDir, isolation);
  if (!unknownGate.ok) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `${phaseLabel}副本账本存在未释放的 unknown Run（${unknownGate.unreleasedRunIds.join(', ')}），拒绝静默接管。`,
      { reason: 'unreleased_unknown_runs', details: { unreleasedRunIds: unknownGate.unreleasedRunIds } },
    );
  }
  const incompleteGate = await checkIncompleteActiveRuns(safeDataDir, isolation);
  if (!incompleteGate.ok) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `${phaseLabel}副本账本存在未终态在途 Run（${incompleteGate.incompleteRunIds.join(', ')}），拒绝静默接管。`,
      { reason: 'incomplete_active_runs', details: { incompleteRunIds: incompleteGate.incompleteRunIds } },
    );
  }
  return { unknownGate, incompleteGate };
}

/** 完整执行离线副本接管与可回退端到端演练（切换后任意校验失败自动停新并回退恢复副本）。 */
export async function runTakeoverRehearsal(
  options: TakeoverRehearsalOptions,
): Promise<TakeoverRehearsalReport> {
  const profile: PluginProfile = options.profile ?? 'release';
  const stopTimeoutMs = options.stopTimeoutMs ?? 8_000;
  const isolation: RehearsalIsolationContext = {
    homeDir: options.homeDir,
    tempDir: options.tempDir,
    repoRoot: options.repoRoot,
  };

  const safePaths = assertRehearsalPathsIsolated(
    {
      targetPluginDir: options.targetPluginDir,
      targetDataDir: options.targetDataDir,
      backupRootDir: options.backupRootDir,
    },
    isolation.homeDir,
    { tempDir: isolation.tempDir, repoRoot: isolation.repoRoot },
  );
  if (options.dispatchProbe) {
    assertRehearsalPathIsolated('dispatchProbe.projectPath', options.dispatchProbe.projectPath, isolation);
  }
  const hostTempDir = isolation.tempDir ?? os.tmpdir();
  const validateChildTemp = (label: string, candidate: string): string =>
    assertRehearsalPathIsolated(label, candidate, isolation);
  const mergedChildEnv = { ...options.childEnv, ...options.dispatchProbe?.env };
  resolveValidatedExplicitChildTemp(mergedChildEnv, hostTempDir, validateChildTemp);

  await probeOldSidecarIdle(safePaths.targetDataDir, 3_000, isolation);
  await assertLedgerGatesClean(safePaths.targetDataDir, '停旧前', isolation);

  const drainResult = await drainAndStopSidecar(safePaths.targetDataDir, stopTimeoutMs, isolation);
  const { unknownGate, incompleteGate } = await assertLedgerGatesClean(
    safePaths.targetDataDir,
    '停旧后',
    isolation,
  );

  const backup = createRehearsalBackup(
    safePaths.targetPluginDir,
    safePaths.targetDataDir,
    safePaths.backupRootDir,
    isolation,
  );

  const verifiedArchive = switchPluginFromArchive({
    profile,
    archivePath: options.archivePath,
    checksumPath: options.checksumPath,
    expectedVersion: options.expectedVersion,
    targetPluginDir: safePaths.targetPluginDir,
    ...isolation,
  });

  const isolatedEnv = prepareIsolatedChildEnv(
    path.dirname(safePaths.targetDataDir),
    mergedChildEnv,
    validateChildTemp,
    hostTempDir,
  );

  let newBundleVerification: NewBundleVerificationResult;
  try {
    newBundleVerification = await verifyNewBundleViaMcp({
      profile,
      targetPluginDir: safePaths.targetPluginDir,
      targetDataDir: safePaths.targetDataDir,
      expectedHistoricalCaseIds: options.expectedHistoricalCaseIds,
      expectedHistoricalRunIds: options.expectedHistoricalRunIds,
      dispatchProbe: options.dispatchProbe,
      env: isolatedEnv.env,
    });
  } catch (verifyErr) {
    try {
      await rollbackFromBackup({
        targetPluginDir: safePaths.targetPluginDir,
        targetDataDir: safePaths.targetDataDir,
        backup,
        profile,
        childEnv: options.childEnv,
        stopTimeoutMs,
        forceStopNewSidecarOnBusy: true,
        ...isolation,
      });
    } catch (rollbackErr) {
      throw new Error(
        `[rehearsal:new] 新包验证失败且自动回退异常：verify=${verifyErr instanceof Error ? verifyErr.message : String(verifyErr)} | rollback=${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
      );
    } finally {
      isolatedEnv.cleanup();
    }
    throw verifyErr;
  } finally {
    isolatedEnv.cleanup();
  }

  const rollbackVerification = await rollbackFromBackup({
    targetPluginDir: safePaths.targetPluginDir,
    targetDataDir: safePaths.targetDataDir,
    backup,
    profile,
    childEnv: options.childEnv,
    stopTimeoutMs,
    ...isolation,
  });

  return {
    profile,
    verifiedArchive,
    drainResult,
    unknownGate,
    incompleteGate,
    backup,
    newBundleVerification,
    rollbackVerification,
  };
}
