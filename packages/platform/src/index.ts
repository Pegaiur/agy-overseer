// packages/platform/src/index.ts — @ovsr/platform 主入口（仅依赖 @ovsr/protocol + node:*）

export {
  assertAbsoluteLocalPathOrFileUri,
  assertIsolatedNextDataDir,
  createRuntimeLayout,
  decodeLocalPathOrFileUri,
  parseProfileFlag,
  realpathSafe,
  type RealpathResolver,
  type RuntimeLayout,
  type RuntimeLayoutOptions,
  type RuntimeMode,
} from './layout.ts';

export {
  assertNoActiveLegacySidecar,
  drainLegacySidecar,
  probeActiveLegacySidecar,
  type DrainLegacySidecarResult,
  type LegacySidecarDescriptor,
  type LegacySidecarProbeResult,
} from './legacy-sidecar.ts';

export {
  INSTANCE_ID_HEADER,
  IpcClient,
  PROFILE_HEADER,
  inspectRuntimeState,
  readRuntimeState,
  type IpcClientOptions,
  type IpcDeliveryDisposition,
  type IpcReconnectHandler,
  type IpcReconnectReason,
  type IpcReconnectTarget,
  type IpcReloadOptions,
  type IpcReloadResult,
  type IpcRequestOptions,
  type IpcResponse,
  type RuntimeStateFsLike,
  type RuntimeStateInspection,
  type SidecarDiagnosticEntry,
  type SidecarHealthPayload,
  type SidecarRuntimeInfo,
} from './ipc.ts';
export {
  resolveKernelMutexPath,
  resolveSidecarKernelMutexPath,
  tryAcquireKernelMutex,
  tryAcquireSidecarKernelMutex,
  type KernelMutexAcquireResult,
  type KernelMutexHandle,
} from './kernel-mutex.ts';
export type { SidecarUnresolvedSettlementFault } from '@ovsr/protocol';

export {
  buildWinCmdSpawnSpec,
  spawnManagedProcess,
  type ManagedSpawnOptions,
  type WinCmdSpawnSpec,
} from './spawn-process.ts';

export {
  runDoctor,
  type DoctorCheckItem,
  type DoctorCheckStatus,
  type DoctorOptions,
  type DoctorProbe,
  type DoctorReport,
} from './doctor.ts';

export {
  assertSafeLocalPath,
  classifyUnsafeLocalPath,
  foldPathKey,
  hasNtfsAdsSyntax,
  isDevicePath,
  isExtendedLocalDrivePath,
  isNativeAbsoluteLocalPath,
  isUncOrNetworkPath,
  isWithinRootWin,
  normalizeWinPath,
  type UnsafeLocalPathReason,
} from './path-lexical.ts';

export {
  foldFrozenCwdKey,
  foldPhysicalCheckoutKey,
  isSamePhysicalCheckout,
  probeWorkspace,
  resolveGitExecutable,
  type GitExecResult,
  type GitProbeExecutor,
  type PhysicalCheckoutComparisonInput,
  type ProbeWorkspaceOptions,
  type ResolveGitExecutableOptions,
} from './workspace.ts';

export {
  inspectLinkedWorktreePointersSync,
  type InspectLinkedWorktreeOptions,
  type LinkedWorktreePointerFailureCode,
  type LinkedWorktreePointerInspection,
} from './linked-worktree.ts';

export {
  WORKER_ROLE_ENV_KEY,
  buildSidecarEnv,
  buildWorkerEnv,
  deleteEnvCaseInsensitive,
  hasWorkerRoleEnv,
  readEnvCaseInsensitive,
  setEnvCaseInsensitive,
} from './env.ts';

export {
  computeProcessTreeBudget,
  computeStopResidualRisk,
  createProcessTreeController,
  isStopEvidenceSettled,
  type DestroyableStreamLike,
  type PosixGroupKiller,
  type ProcessLike,
  type ProcessTreeBudget,
  type ProcessTreeControllerOptions,
  type TaskkillExecutor,
  type TaskkillResult,
} from './process-tree.ts';

export {
  CODEX_CLI_PATH_ENV_KEY,
  parseCodexPackageRootFolder,
  parseCodexRegPackageKeys,
  resolveCodexExecutable,
  type CodexExecutableFsLike,
  type ResolveCodexExecutableOptions,
} from './codex-exe.ts';

export {
  SUPPORTED_WIN_EXECUTABLE_EXTS,
  classifyProbeStopError,
  isExecutableFile,
  isSupportedWindowsExecutableExt,
  resolveExecutable,
  type ExecutableFsLike,
  type ExecutableFsStatsLike,
  type IsExecutableFileOptions,
  type ProbeStopInfo,
  type ResolveExecutableOptions,
} from './executable.ts';

export {
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  DRIVER_PROBE_TIMEOUT_ENV_KEY,
  MAX_DRIVER_PROBE_TIMEOUT_MS,
  MIN_DRIVER_PROBE_TIMEOUT_MS,
  parseConfiguredProbeTimeoutMs,
  parseEnvDriverProbeTimeoutMs,
  readWorkersProbeTimeoutMsSync,
  resolveDriverProbeTimeoutMs,
  type ResolveDriverProbeTimeoutOptions,
} from './probe-config.ts';

export {
  DEFAULT_HERMES_PROBE_TIMEOUT_MS,
  buildHermesWorkerEnv,
  makeSafeMemorySegment,
  normalizeExplicitHermesHome,
  probeHermesCli,
  resolveHermesExecutable,
  resolveHermesMemoryKey,
  type HermesCliProbeResult,
  type HermesMemoryScope,
  type HermesProbeExecResult,
  type HermesProbeExecutor,
  type ProbeHermesCliOptions,
  type ResolveHermesExecutableOptions,
  type ResolveHermesMemoryKeyInput,
  type ResolvedHermesMemoryKey,
} from './hermes-exe.ts';

export {
  PLUGIN_DATA_FLAG_PREFIX,
  PLUGIN_ROOT_FLAG_PREFIX,
  STARTUP_GUARD_CODES,
  assertRuntimeStartupGuards,
  formatStartupGuardMessage,
  isSupportedNodeVersion,
  parsePluginCliPaths,
  readCliFlag,
  type ParsedPluginCliPaths,
  type StartupGuardCode,
  type StartupGuardOptions,
} from './startup-guard.ts';

export {
  DEFAULT_SIGNAL_MAX_AGE_MS,
  DEFAULT_SIGNAL_MAX_FILES,
  MAX_DONE_SIGNAL_BYTES,
  assertValidSignalId,
  createSignalsStore,
  pruneDoneSignals,
  readDoneSignal,
  writeDoneSignal,
  type PruneDoneSignalsOptions,
  type WriteDoneSignalOptions,
} from './signals.ts';

export {
  renameSyncWithWinRetry,
  renameWithWinRetry,
  writeFileAtomicAsync,
  writeFileAtomicSync,
  type RenameAsyncFn,
  type RenameAsyncRetryOptions,
  type RenameRetryOptions,
  type RenameSyncFn,
  type WriteFileAtomicOptions,
} from './fs-atomic.ts';

export {
  REQUIRED_CHANGES_MAX_SINGLE_BYTES,
  loadRequiredFrozenChangesArchive,
  type RequiredChangesArchiveFailureCode,
  type RequiredFrozenChangesResult,
} from './frozen-changes-required.ts';
