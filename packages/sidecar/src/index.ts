// packages/sidecar/src/index.ts — @ovsr/sidecar 主入口（纯库重导，零自启）

export {
  runSidecarCli,
  startSidecar,
  type SidecarServerHandle,
  type StartSidecarOptions,
} from './entry.ts';

export {
  DEFAULT_SIDECAR_DIAGNOSTICS_CAPACITY,
  SidecarDiagnosticsRing,
  type SidecarDiagnosticEntry,
  type SidecarDiagnosticRecorder,
  type SidecarDiagnosticsRingOptions,
} from './diagnostics-ring.ts';

export {
  CaseEngine,
  type CaseEngineOptions,
  type EngineActivityCounts,
  type EngineRuntimeCounts,
  type LaunchRunRequest,
  type RunArtifactWriter,
  type StopOrchestrationInput,
} from './case-engine.ts';

export {
  DEFAULT_ACTIVITY_KEEPALIVE_MS,
  DEFAULT_ACTIVITY_THROTTLE_MS,
  MAX_ACTIVITY_TEXT_CHARS,
  RunActivityTracker,
  normalizeThrottleActivityText,
  type ActivitySnapshot,
  type RecordActivityEventInput,
  type RunActivityTrackerOptions,
} from './activity-throttle.ts';

export {
  DIAGNOSTIC_MESSAGE_MAX_CHARS,
  buildEarlyExitSettlementInput,
  composeDiagnosticMessage,
  isUnstartedBoundRun,
  mergeStopEvidence,
  resolveOutcomeSettlement,
  sanitizeDiagnosticMessage,
  type ResolveOutcomeSettlementInput,
  type ResolvedOutcomeSettlement,
} from './settlement-diagnostics.ts';

export {
  DEFAULT_SETTLEMENT_RETRY_BACKOFF_MS,
  DEFAULT_UNRESOLVED_SETTLEMENT_FAULTS_CAPACITY,
  UnresolvedSettlementFaultTracker,
  executeSettlementWithGuard,
  type ExecuteSettlementWithGuardParams,
  type SettlementGuardOutcome,
} from './settlement-guard.ts';

export {
  MAX_THREAD_TITLE_CHARS,
  deriveFallbackProjectName,
  resolveRunThreadTitle,
  type ResolveRunThreadTitleInput,
} from './dispatch-parse.ts';

export {
  cleanupClosedCaseAgySessionDirs,
  cleanupClosedEntityAgySessionDirs,
  cleanupRetiredWorkerAgySessionDir,
  sanitizeEngineLogText,
  type AgySessionCleanupResult,
} from './agy-session-cleanup.ts';

export {
  SidecarService,
  type SidecarCallRequest,
  type SidecarServiceOptions,
} from './service.ts';

export {
  buildDefaultOpenCommand,
  defaultOpenTarget,
  handleOpenScene,
  type OpenTargetExecutor,
  type OpenTargetRequest,
  type OpenTargetResult,
} from './scene.ts';

export {
  handleBoardDetail,
  handleBoardList,
  handleOpenBoard,
} from './board-service.ts';

export {
  WORKER_CHECKOUT_VERIFY_HINT,
  prepareSingleDispatchPromptContext,
  prepareV6WorkerPromptContext,
  resolvePendingV6WorkerImagePaths,
  type PreparedSinglePromptContext,
} from './worker-context.ts';

export {
  finalizeRunDeliveryArtifacts,
  resolveSourceRunFromStore,
  type FinalizeDeliveryArtifactsResult,
  type WorktreeManager,
} from './dispatch-context.ts';

export {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IPC_BODY_BYTES,
  SIDECAR_FEATURES,
  mapContractErrorToHttpStatus,
} from './http-server.ts';

export {
  PeerInlineHub,
  INLINE_PEER_DEFAULT_WAIT_MS,
  INLINE_PEER_MAX_REPLY_BYTES,
  type InlinePeerAskSuccessData,
  type PeerServerEndpoint,
} from './peer-inline.ts';

export { buildMultiMemberPromptBundle } from './case-prompt.ts';

export {
  MAX_WORKERS_CONFIG_BYTES,
  WorkersConfigLoader,
  assertDirectAdapterCapabilitiesAndThrow,
  computeAvailableWorkerAlternatives,
  isWorkerSlotSelector,
  resolveWorkerAndBuildSnapshot,
  type ComputeWorkerAlternativesOptions,
  type WorkerCatalogEntry,
  type WorkersCatalogProjection,
  type WorkersConfigSource,
  type WorkersConfigStatus,
  type WorkersHotLoadResult,
} from './workers.ts';

export {
  buildSessionFingerprint,
  collectResumeDeltaChain,
  fingerprintsEqual,
  planMemberSessionReuse,
  type PlanMemberSessionReuseInput,
  type ResumeDeltaChain,
  type SessionFingerprint,
  type SessionReuseMode,
  type SessionReusePlan,
} from './session-reuse.ts';

export {
  normalizeDeliveredImageDedupKey,
  resolveDeliveredImageIdentity,
  type NormalizeDeliveredImageDedupKeyOptions,
  type ResolvedImageIdentity,
} from './session-reuse-helpers.ts';
