// scripts/local-install-core.ts — 物理隔离双入口本机刷新共享内核（并发锁、窄化自动排空、只读双门禁、漂移复验与冲突观察）

import fs from 'node:fs';
import {
  IpcClient,
  inspectRuntimeState,
  tryAcquireKernelMutex,
  tryAcquireSidecarKernelMutex,
  type KernelMutexHandle,
  type RealpathResolver,
  type RuntimeStateInspection,
  type SidecarRuntimeInfo,
} from '@ovsr/platform';
import type { PluginProfile } from '@ovsr/protocol';
import type { ReleaseBundleFile } from './bundle-manifest.ts';
import {
  LocalInstallError,
  assertSafeStagingTempDir,
  inspectDbForActiveOrUnknownRuns,
  inspectLockFile,
  parseLocalInstallArgs,
  resolveAndValidateInstallPaths,
  resolveDefaultChannelPaths,
  type DbGateResult,
  type DefaultChannelPaths,
  type LockFileData,
  type LockFileInspection,
  type ParsedLocalInstallCli,
  type ResolvedInstallPaths,
} from './local-install-paths.ts';
import {
  buildActionHints,
  formatLocalInstallReport,
  type LocalInstallReportData,
} from './local-install-report.ts';
import {
  applyFilesInPlaceWithRollback,
  applyTwoPhaseSwap,
  diffBundleBuffers,
  scanTargetBundleStrict,
  verifyTargetNoDrift,
  type BundleDiffSummary,
  type SwapHooks,
} from './local-install-swap.ts';
import { isPidAlive, normalizeForComparison } from './takeover-helpers.ts';

export {
  LocalInstallError,
  assertSafeStagingTempDir,
  buildActionHints,
  formatLocalInstallReport,
  inspectDbForActiveOrUnknownRuns,
  inspectLockFile,
  parseLocalInstallArgs,
  resolveAndValidateInstallPaths,
  resolveDefaultChannelPaths,
  type DbGateResult,
  type DefaultChannelPaths,
  type LockFileData,
  type LockFileInspection,
  type ParsedLocalInstallCli,
  type ResolvedInstallPaths,
};

export type LocalInstallResult = LocalInstallReportData;

export const INSTALLER_MUTEX_PREFIX = 'ovsr-installer-lock' as const;
export const INSTALLER_MUTEX_UNIX_SOCKET = 'installer-mutex.sock' as const;

export interface LocalInstallHooks extends SwapHooks {
  readonly beforePreSwapDriftCheckHook?: () => void;
  readonly beforeGate2Hook?: () => void;
  readonly beforePostReleaseCheckHook?: () => void | Promise<void>;
  readonly resolveReal?: RealpathResolver;
  readonly isPidAliveFn?: (pid: number) => boolean;
}

export interface RunLocalInstallOptions {
  readonly profile: PluginProfile;
  readonly apply: boolean;
  readonly sourceBuffers: ReadonlyMap<ReleaseBundleFile, Buffer>;
  readonly sourceLabel: string;
  readonly sourceNote?: string;
  readonly sourceVersion?: string;
  readonly archivePath?: string;
  readonly targetPluginDir?: string;
  readonly pluginDataDir?: string;
  readonly homeDir?: string;
  readonly tempDir?: string;
  readonly repoRoot?: string;
  readonly drainRequestTimeoutMs?: number;
  readonly drainWaitTimeoutMs?: number;
  readonly postReleaseSettleMs?: number;
  /** 由外层入口（refresh-next / install-release）在源包准备前已持锁的目标真实路径，写前必须与再次解析结果一致。 */
  readonly lockedTargetPluginDir?: string;
  readonly hooks?: LocalInstallHooks;
}

function buildResultBase(params: {
  readonly paths: ResolvedInstallPaths;
  readonly options: RunLocalInstallOptions;
  readonly diff: BundleDiffSummary;
  readonly runtimeState: RuntimeStateInspection;
  readonly lockInspection: LockFileInspection;
  readonly sidecarMutexHeldAtProbe: boolean | null;
  readonly dbExistsAtProbe: boolean;
  readonly blockingRunIds: readonly string[];
}): Omit<
  LocalInstallResult,
  'ok' | 'status' | 'filesApplied' | 'rollbackStatus' | 'drainedRunningSidecar' | 'postReleaseConflictDetected' | 'actionHints' | 'message'
> {
  return {
    profile: params.paths.profile,
    pluginName: params.paths.pluginName,
    apply: params.options.apply,
    isCustomTarget: params.paths.isCustomTarget,
    targetPluginDir: params.paths.targetPluginDir,
    pluginDataDir: params.paths.pluginDataDir,
    sourceLabel: params.options.sourceLabel,
    ...(params.options.sourceVersion ? { sourceVersion: params.options.sourceVersion } : {}),
    changeClass: params.diff.changeClass,
    changedFiles: params.diff.changedFiles,
    runtimeStateStatus: params.runtimeState.status,
    lockFileStatus: params.lockInspection.status,
    sidecarMutexHeldAtProbe: params.sidecarMutexHeldAtProbe,
    dbExistsAtProbe: params.dbExistsAtProbe,
    blockingRunIds: params.blockingRunIds,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExitAndAcquireSidecarMutex(params: {
  readonly pluginDataDir: string;
  readonly pid: number;
  readonly timeoutMs: number;
  readonly isPidAliveFn: (pid: number) => boolean;
}): Promise<KernelMutexHandle> {
  const deadline = Date.now() + Math.max(100, params.timeoutMs);
  while (Date.now() < deadline) {
    if (!params.isPidAliveFn(params.pid)) {
      const acquire = await tryAcquireSidecarKernelMutex(params.pluginDataDir);
      if (acquire.acquired) {
        return acquire.handle;
      }
    }
    await sleepMs(25);
  }
  throw new LocalInstallError(
    'DRAIN_TIMEOUT',
    `等待 Sidecar（pid=${params.pid}）退出并释放内核锁超时（${params.timeoutMs}ms）；已中止安装（严禁强杀）。`,
  );
}

function serializeRuntimeSnapshot(runtime: SidecarRuntimeInfo): string {
  return JSON.stringify({
    host: runtime.host,
    port: runtime.port,
    pid: runtime.pid,
    instanceId: runtime.instanceId,
    ipcMajor: runtime.ipcMajor,
    profile: runtime.profile,
    version: runtime.version,
    startedAt: runtime.startedAt,
  });
}

async function observePostReleaseConflict(params: {
  readonly pluginDataDir: string;
  readonly runtimeStatePath: string;
  readonly settleMs: number;
  readonly staleRuntimeSnapshot?: string;
  readonly isPidAliveFn: (pid: number) => boolean;
  readonly beforeCheckHook?: () => void | Promise<void>;
}): Promise<boolean> {
  await params.beforeCheckHook?.();
  const settleMs = Math.max(0, params.settleMs);
  const deadline = Date.now() + settleMs;
  while (true) {
    const mutexCheck = await tryAcquireSidecarKernelMutex(params.pluginDataDir);
    if (!mutexCheck.acquired) {
      return true;
    }
    await mutexCheck.handle.release();
    const rtCheck = inspectRuntimeState(params.runtimeStatePath);
    if (rtCheck.status === 'present') {
      const sameStaleDead =
        params.staleRuntimeSnapshot !== undefined &&
        serializeRuntimeSnapshot(rtCheck.runtime) === params.staleRuntimeSnapshot &&
        !params.isPidAliveFn(rtCheck.runtime.pid);
      if (!sameStaleDead) {
        return true;
      }
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleepMs(Math.min(25, Math.max(1, deadline - Date.now())));
  }
}

/** 在 apply 模式下覆盖整个源包准备与写入阶段持有目标目录安装器互斥锁。 */
export async function withInstallerMutex<T>(
  targetPluginDir: string,
  apply: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  if (!apply) return await fn();
  const acquireInstaller = await tryAcquireKernelMutex(
    targetPluginDir,
    INSTALLER_MUTEX_PREFIX,
    INSTALLER_MUTEX_UNIX_SOCKET,
  );
  if (!acquireInstaller.acquired) {
    throw new LocalInstallError(
      'installer_lock_held',
      `已有另一刷新进程正在操作目标目录 ${targetPluginDir}（${acquireInstaller.errorCode}）。`,
    );
  }
  try {
    return await fn();
  } finally {
    await acquireInstaller.handle.release();
  }
}

/** 执行本机刷新主流程（干跑预览或加锁应用）。 */
export async function runLocalInstall(
  options: RunLocalInstallOptions,
): Promise<LocalInstallResult> {
  const hooks = options.hooks;
  const pidAlive = hooks?.isPidAliveFn ?? isPidAlive;
  const paths = resolveAndValidateInstallPaths({
    profile: options.profile,
    targetPluginDir: options.targetPluginDir,
    pluginDataDir: options.pluginDataDir,
    archivePath: options.archivePath,
    homeDir: options.homeDir,
    tempDir: options.tempDir,
    repoRoot: options.repoRoot,
    resolveReal: hooks?.resolveReal,
  });

  if (options.lockedTargetPluginDir !== undefined) {
    if (
      normalizeForComparison(paths.targetPluginDir) !==
      normalizeForComparison(options.lockedTargetPluginDir)
    ) {
      throw new LocalInstallError(
        'target_dir_drifted',
        `安装器已持锁的目标真实路径（${options.lockedTargetPluginDir}）与实际解析路径（${paths.targetPluginDir}）不一致，拒绝脱离原锁写入。`,
      );
    }
  }

  const needAcquireInstaller = options.apply && options.lockedTargetPluginDir === undefined;
  return await withInstallerMutex(paths.targetPluginDir, needAcquireInstaller, async () => {
  let sidecarMutex: KernelMutexHandle | null = null;
  try {
    const targetScan = scanTargetBundleStrict(paths.targetPluginDir);
    if (!targetScan.ok) {
      throw new LocalInstallError(targetScan.reason, targetScan.message, {
        anomalies: targetScan.anomalies,
      });
    }

    const diff = diffBundleBuffers(targetScan, options.sourceBuffers);

    // 干跑路径：绝不发 GET /v1/health，仅做运行态/锁/互斥/只读 SQLite 检查与诚实提示
    if (!options.apply) {
      const runtimeState = inspectRuntimeState(paths.runtimeStatePath);
      const lockInspection = inspectLockFile(paths.lockPath);
      const probeMutex = await tryAcquireSidecarKernelMutex(paths.pluginDataDir);
      const sidecarMutexHeldAtProbe = !probeMutex.acquired;
      if (probeMutex.acquired) {
        await probeMutex.handle.release();
      }
      const allowMissing =
        runtimeState.status === 'absent' &&
        lockInspection.status === 'absent' &&
        !sidecarMutexHeldAtProbe;
      let dbExistsAtProbe = false;
      let blockingRunIds: string[] = [];
      if (runtimeState.status !== 'unreadable' && runtimeState.status !== 'io_error') {
        const dbRes = await inspectDbForActiveOrUnknownRuns(paths.dbPath, { allowMissing });
        dbExistsAtProbe = dbRes.exists;
        blockingRunIds = dbRes.blockingRuns.map((r) => r.id);
      }
      return {
        ...buildResultBase({
          paths,
          options,
          diff,
          runtimeState,
          lockInspection,
          sidecarMutexHeldAtProbe,
          dbExistsAtProbe,
          blockingRunIds,
        }),
        ok: true,
        status: diff.changeClass === 'no_change' ? 'up_to_date' : 'dry_run',
        filesApplied: false,
        rollbackStatus: 'none',
        drainedRunningSidecar: false,
        postReleaseConflictDetected: false,
        actionHints: buildActionHints({
          changeClass: diff.changeClass,
          changedFiles: diff.changedFiles,
          postReleaseConflictDetected: false,
          filesApplied: false,
          apply: false,
        }),
        message:
          diff.changeClass === 'no_change'
            ? '干跑完成：目标磁盘 11 文件与源包字节完全一致（不证明内存运行进程已更新）。'
            : `干跑完成：检测到变更类别 ${diff.changeClass}（${diff.changedFiles.length} 个文件）。`,
      };
    }

    // 11 文件字节完全一致 -> up_to_date（不排空、不写盘）
    if (diff.changeClass === 'no_change') {
      const runtimeState = inspectRuntimeState(paths.runtimeStatePath);
      const lockInspection = inspectLockFile(paths.lockPath);
      return {
        ...buildResultBase({
          paths,
          options,
          diff,
          runtimeState,
          lockInspection,
          sidecarMutexHeldAtProbe: null,
          dbExistsAtProbe: fs.existsSync(paths.dbPath),
          blockingRunIds: [],
        }),
        ok: true,
        status: 'up_to_date',
        filesApplied: false,
        rollbackStatus: 'none',
        drainedRunningSidecar: false,
        postReleaseConflictDetected: false,
        actionHints: buildActionHints({
          changeClass: 'no_change',
          changedFiles: [],
          postReleaseConflictDetected: false,
          filesApplied: false,
          apply: true,
        }),
        message: '目标磁盘 11 文件与源包完全一致（仅代表磁盘一致，不证明内存运行中进程已更新）。',
      };
    }

    // 纯非运行文件变更：默认通道保留免排空原位更新；自定义隔离目录一律要求停稳且零 HTTP
    if (diff.changeClass === 'non_runtime_change') {
      const runtimeState = inspectRuntimeState(paths.runtimeStatePath);
      const lockInspection = inspectLockFile(paths.lockPath);
      if (paths.isCustomTarget) {
        if (
          runtimeState.status === 'unreadable' ||
          runtimeState.status === 'io_error' ||
          runtimeState.status === 'corrupt' ||
          runtimeState.status === 'incompatible'
        ) {
          throw new LocalInstallError(
            'RUNTIME_STATE_INVALID',
            `运行态文件异常（${runtimeState.status}）：${runtimeState.message}`,
          );
        }
        const acquireSidecar = await tryAcquireSidecarKernelMutex(paths.pluginDataDir);
        if (!acquireSidecar.acquired) {
          throw new LocalInstallError(
            'sidecar_mutex_held',
            '自定义隔离目录只允许停稳后安装；当前 Sidecar 内核互斥锁被占用，拒绝发起任何 HTTP 请求。',
          );
        }
        sidecarMutex = acquireSidecar.handle;
        if (runtimeState.status === 'present' && pidAlive(runtimeState.runtime.pid)) {
          throw new LocalInstallError(
            'foreign_sidecar_runtime',
            `自定义隔离目录内核互斥锁空闲但运行态进程（pid=${runtimeState.runtime.pid}）仍存活；拒绝写入且零 HTTP 请求。`,
          );
        }
      }
      hooks?.beforePreSwapDriftCheckHook?.();
      const drift = verifyTargetNoDrift(paths.targetPluginDir, targetScan.exists, targetScan.files);
      if (!drift.ok) {
        throw new LocalInstallError('target_dir_drifted', drift.message, {
          anomalies: drift.anomalies,
        });
      }
      const swap = applyFilesInPlaceWithRollback(
        paths.targetPluginDir,
        diff.changedFiles,
        options.sourceBuffers,
        targetScan.files,
        'non_runtime_inplace',
        hooks,
      );
      return {
        ...buildResultBase({
          paths,
          options,
          diff,
          runtimeState,
          lockInspection,
          sidecarMutexHeldAtProbe: paths.isCustomTarget ? false : null,
          dbExistsAtProbe: fs.existsSync(paths.dbPath),
          blockingRunIds: [],
        }),
        ok: swap.ok,
        status: swap.ok ? 'applied' : 'failed',
        filesApplied: swap.filesApplied,
        swapMode: swap.mode,
        rollbackStatus: swap.rollbackStatus,
        drainedRunningSidecar: false,
        postReleaseConflictDetected: false,
        ...(swap.errorCode ? { diagnosticCode: swap.errorCode } : {}),
        actionHints: buildActionHints({
          changeClass: diff.changeClass,
          changedFiles: diff.changedFiles,
          postReleaseConflictDetected: false,
          filesApplied: swap.filesApplied,
          apply: true,
        }),
        message: swap.ok
          ? `已原位替换 ${diff.changedFiles.length} 个非运行文件（未排空运行中 Sidecar）。`
          : `非运行文件原位更新失败（rollbackStatus=${swap.rollbackStatus}）：${swap.errorMessage ?? ''}`,
      };
    }

    // 运行入口变更或首次安装：在线归属校验、窄化自动排空、只读 SQLite 双门禁、提交前漂移复验与两阶段换名
    const runtimeState = inspectRuntimeState(paths.runtimeStatePath);
    const lockInspection = inspectLockFile(paths.lockPath);
    if (
      runtimeState.status === 'unreadable' ||
      runtimeState.status === 'io_error' ||
      runtimeState.status === 'corrupt' ||
      runtimeState.status === 'incompatible'
    ) {
      throw new LocalInstallError(
        'RUNTIME_STATE_INVALID',
        `运行态文件异常（${runtimeState.status}）：${runtimeState.message}`,
      );
    }

    let drainedRunningSidecar = false;
    let dbExistsAtProbe = false;
    let staleRuntimeSnapshot: string | undefined;
    const firstMutexAttempt = await tryAcquireSidecarKernelMutex(paths.pluginDataDir);

    if (firstMutexAttempt.acquired) {
      sidecarMutex = firstMutexAttempt.handle;
      if (runtimeState.status === 'present') {
        if (pidAlive(runtimeState.runtime.pid)) {
          throw new LocalInstallError(
            'foreign_sidecar_runtime',
            `内核互斥锁空闲但运行态记录的进程（pid=${runtimeState.runtime.pid}）仍存活；严禁向未持锁的外部实例发送 HTTP 请求。`,
          );
        }
        staleRuntimeSnapshot = serializeRuntimeSnapshot(runtimeState.runtime);
      }
      const allowMissing = runtimeState.status === 'absent' && lockInspection.status === 'absent';
      const gate1 = await inspectDbForActiveOrUnknownRuns(paths.dbPath, { allowMissing });
      dbExistsAtProbe = gate1.exists;
      if (gate1.blockingRuns.length > 0) {
        throw new LocalInstallError(
          'ACTIVE_OR_UNKNOWN_RUNS_BLOCKING',
          `账本存在活跃或未释放 unknown 运行，拒绝替换运行入口：${gate1.blockingRuns.map((r) => `${r.id}(${r.status})`).join(', ')}`,
          { blockingRunIds: gate1.blockingRuns.map((r) => r.id) },
        );
      }
      hooks?.beforeGate2Hook?.();
      const rt2 = inspectRuntimeState(paths.runtimeStatePath);
      const lock2 = inspectLockFile(paths.lockPath);
      if (
        rt2.status === 'unreadable' ||
        rt2.status === 'io_error' ||
        rt2.status === 'corrupt' ||
        rt2.status === 'incompatible'
      ) {
        throw new LocalInstallError('RUNTIME_STATE_INVALID', `二次门禁运行态文件异常（${rt2.status}）：${rt2.message}`);
      }
      if (rt2.status === 'present' && pidAlive(rt2.runtime.pid)) {
        throw new LocalInstallError(
          'foreign_sidecar_runtime',
          `二次门禁检测到运行态进程（pid=${rt2.runtime.pid}）仍存活；拒绝替换运行入口且零 HTTP 请求。`,
        );
      }
      const allowMissing2 = gate1.exists
        ? false
        : rt2.status === 'absent' && lock2.status === 'absent';
      const gate2 = await inspectDbForActiveOrUnknownRuns(paths.dbPath, {
        allowMissing: allowMissing2,
        previousDbExisted: gate1.exists,
      });
      if (gate2.blockingRuns.length > 0) {
        throw new LocalInstallError(
          'ACTIVE_OR_UNKNOWN_RUNS_BLOCKING',
          `二次门禁检出活跃或未释放 unknown 运行：${gate2.blockingRuns.map((r) => `${r.id}(${r.status})`).join(', ')}`,
          { blockingRunIds: gate2.blockingRuns.map((r) => r.id) },
        );
      }
    } else {
      if (paths.isCustomTarget) {
        throw new LocalInstallError(
          'sidecar_mutex_held',
          '自定义隔离目录只允许停稳后安装；当前 Sidecar 内核互斥锁被占用，拒绝发起任何 HTTP 请求。',
        );
      }
      if (runtimeState.status === 'absent') {
        throw new LocalInstallError(
          'sidecar_mutex_held',
          '运行态文件缺失但 Sidecar 内核互斥锁仍被占用，拒绝替换运行入口。',
        );
      }
      const state = runtimeState.runtime;
      const lockOk =
        lockInspection.status === 'present' &&
        lockInspection.lock.pid === state.pid &&
        lockInspection.lock.instanceId === state.instanceId &&
        (lockInspection.lock.profile === undefined || lockInspection.lock.profile === paths.profile);
      if (state.host !== '127.0.0.1' || state.profile !== paths.profile || !lockOk || !pidAlive(state.pid)) {
        throw new LocalInstallError(
          'foreign_sidecar_runtime',
          `在线 Sidecar 归属校验未通过（host=${state.host}, profile=${state.profile}, lockStatus=${lockInspection.status}），拒绝发起自动排空。`,
        );
      }

      const gate1 = await inspectDbForActiveOrUnknownRuns(paths.dbPath, { allowMissing: false });
      dbExistsAtProbe = gate1.exists;
      if (gate1.blockingRuns.length > 0) {
        throw new LocalInstallError(
          'ACTIVE_OR_UNKNOWN_RUNS_BLOCKING',
          `排空前检出活跃或未释放 unknown 运行，拒绝排空与替换：${gate1.blockingRuns.map((r) => `${r.id}(${r.status})`).join(', ')}`,
          { blockingRunIds: gate1.blockingRuns.map((r) => r.id) },
        );
      }

      const ipcClient = new IpcClient({
        host: '127.0.0.1',
        port: state.port,
        expectedInstanceId: state.instanceId,
        expectedProfile: paths.profile,
        timeoutMs: options.drainRequestTimeoutMs ?? 5_000,
      });
      const reloadRes = await ipcClient.requestReload({
        ifInstanceId: state.instanceId,
        timeoutMs: options.drainRequestTimeoutMs ?? 5_000,
      });
      if (!reloadRes.ok || reloadRes.reloadState !== 'accepted') {
        throw new LocalInstallError(
          reloadRes.statusCode === 409 ? 'SIDECAR_BUSY' : 'DRAIN_FAILED',
          `自动排空未获受理（status=${String(reloadRes.statusCode ?? 'UNKNOWN')}, state=${reloadRes.reloadState}）：${reloadRes.message}`,
        );
      }

      sidecarMutex = await waitForExitAndAcquireSidecarMutex({
        pluginDataDir: paths.pluginDataDir,
        pid: state.pid,
        timeoutMs: options.drainWaitTimeoutMs ?? 8_000,
        isPidAliveFn: pidAlive,
      });
      drainedRunningSidecar = true;

      hooks?.beforeGate2Hook?.();
      const gate2 = await inspectDbForActiveOrUnknownRuns(paths.dbPath, {
        allowMissing: false,
        previousDbExisted: gate1.exists,
      });
      if (gate2.blockingRuns.length > 0) {
        throw new LocalInstallError(
          'ACTIVE_OR_UNKNOWN_RUNS_BLOCKING',
          `排空后二次门禁检出活跃或未释放 unknown 运行：${gate2.blockingRuns.map((r) => `${r.id}(${r.status})`).join(', ')}`,
          { blockingRunIds: gate2.blockingRuns.map((r) => r.id) },
        );
      }
    }

    hooks?.beforePreSwapDriftCheckHook?.();
    const drift = verifyTargetNoDrift(paths.targetPluginDir, targetScan.exists, targetScan.files);
    if (!drift.ok) {
      throw new LocalInstallError('target_dir_drifted', drift.message, {
        anomalies: drift.anomalies,
      });
    }

    const swap = applyTwoPhaseSwap(paths.targetPluginDir, options.sourceBuffers, targetScan, hooks);
    if (!swap.ok && swap.errorCode === 'target_dir_drifted') {
      throw new LocalInstallError('target_dir_drifted', swap.errorMessage ?? '目标目录在降级写盘前发生漂移。');
    }

    if (sidecarMutex) {
      const toRelease = sidecarMutex;
      sidecarMutex = null;
      await toRelease.release();
    }

    let postReleaseConflictDetected = false;
    if (swap.ok && swap.filesApplied) {
      postReleaseConflictDetected = await observePostReleaseConflict({
        pluginDataDir: paths.pluginDataDir,
        runtimeStatePath: paths.runtimeStatePath,
        settleMs: options.postReleaseSettleMs ?? 250,
        staleRuntimeSnapshot,
        isPidAliveFn: pidAlive,
        beforeCheckHook: hooks?.beforePostReleaseCheckHook,
      });
    }

    const ok = swap.ok && !postReleaseConflictDetected;
    const diagnosticCode = postReleaseConflictDetected ? 'POST_RELEASE_CONFLICT' : swap.errorCode;

    return {
      ...buildResultBase({
        paths,
        options,
        diff,
        runtimeState,
        lockInspection,
        sidecarMutexHeldAtProbe: !firstMutexAttempt.acquired,
        dbExistsAtProbe,
        blockingRunIds: [],
      }),
      ok,
      status: ok ? 'applied' : 'failed',
      filesApplied: swap.filesApplied,
      swapMode: swap.mode,
      rollbackStatus: swap.rollbackStatus,
      drainedRunningSidecar,
      postReleaseConflictDetected,
      ...(diagnosticCode ? { diagnosticCode } : {}),
      ...(swap.backupCleanupWarning ? { backupCleanupWarning: swap.backupCleanupWarning } : {}),
      ...(swap.retainedBackupDir ? { retainedBackupDir: swap.retainedBackupDir } : {}),
      actionHints: buildActionHints({
        changeClass: diff.changeClass,
        changedFiles: diff.changedFiles,
        postReleaseConflictDetected,
        filesApplied: swap.filesApplied,
        apply: true,
      }),
      message: postReleaseConflictDetected
        ? '磁盘 11 文件已替换，但在释放 Sidecar 内核锁后观察到并发占锁或运行态重现；当前运行进程身份未核实，请关闭看板并停用/重新启用插件。'
        : swap.ok
          ? `已完成 ${diff.changeClass} 切换（mode=${swap.mode}，drained=${drainedRunningSidecar}）。`
          : `切换失败（rollbackStatus=${swap.rollbackStatus}）：${swap.errorMessage ?? ''}`,
    };
  } finally {
    if (sidecarMutex) {
      await sidecarMutex.release();
    }
  }
  });
}
