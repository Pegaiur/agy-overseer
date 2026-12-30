// packages/drivers/src/index.ts — @ovsr/drivers 主入口

export {
  DRIVER_IDS,
  DriverRegistry,
  HERMES_CATALOG_PROBE_BUDGET_MS,
  PROBE_CACHE_FAILURE_TTL_MS,
  PROBE_CACHE_SUCCESS_TTL_MS,
  STATIC_DRIVER_CAPABILITIES,
  createDefaultDriverRegistry,
  getDriverCapabilities,
  intersectCapabilities,
  type DefaultDriverRegistryOptions,
  type DriverDescriptor,
  type DriverId,
  type DriverRegistryOptions,
  type ProbeOptions,
  type ResolveEffectiveCapabilitiesOptions,
} from './registry.ts';

export {
  createDriverDoctorProbe,
  probeDriver,
  type DriverProbeResult,
  type ProbeDriverOptions,
} from './probe.ts';

export {
  FakeDriver,
  FakeRunController,
  createFakeDriver,
  type FakeDriverOptions,
  type FakeRunScript,
} from './fake-driver.ts';

export {
  DEFAULT_JSON_RPC_TIMEOUT_MS,
  DEFAULT_MAX_PARSE_DIAGNOSTICS,
  JsonRpcError,
  JsonRpcTransport,
  formatJsonRpcDiagnosticWarning,
  recordBoundedTransportWarning,
  type JsonRpcErrorObject,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
  type JsonRpcTransportDiagnostic,
  type JsonRpcTransportDiagnosticKind,
  type JsonRpcTransportOptions,
  type StartRpcOptions,
  type StartedRpcHandle,
} from './json-rpc-transport.ts';

export {
  AcpRpcError,
  AcpTransport,
  DEFAULT_ACP_RPC_TIMEOUT_MS,
  type AcpTransportOptions,
} from './acp-transport.ts';

export {
  AcpSessionError,
  applyAcpSessionConfig,
  applyObservedConfigUpdate,
  assertAcpModelReady,
  assertAcpWriteModeReady,
  createAcpSessionState,
  flattenConfigOptionValues,
  getAcpConfigSnapshot,
  initializeAcpSession,
  openAcpSession,
  type AcpConfigOption,
  type AcpConfigOptionValue,
  type AcpSessionState,
  type ApplyConfigOptionsInput,
  type InitializeAcpOptions,
  type OpenAcpSessionOptions,
} from './acp-session.ts';

export {
  DEFAULT_ACP_DEADLINE_MS,
  startAcpLifecycle,
  type AcpLifecycleOptions,
  type AcpPromptContentBlock,
} from './acp-lifecycle.ts';

export {
  DEFAULT_MAX_ACP_PERMISSION_DENIALS,
  DEFAULT_MAX_TOTAL_ACP_PERMISSION_DENIALS,
  MAX_PERMISSION_WARNING_LABEL_CHARS,
  evaluateAcpPermissionRequest,
  extractAcpAgentMessageText,
  extractOfferedOptionKinds,
  formatPermissionToolLabel,
  hasInjectedPeerMcpServer,
  isAcpWriteToolCall,
  matchNarrowPermissionApproval,
  recordAcpLatePermissionDiagnostic,
  upsertToolCallMeta,
  type AcpPermissionDecision,
  type AcpPermissionDenialTracker,
  type AcpToolCallMeta,
  type EvaluateAcpPermissionInput,
  type MatchNarrowPermissionOptions,
} from './acp-permission.ts';

export {
  createAcpActivityController,
  createAcpPermissionTracker,
  dispatchAcpSessionNotification,
  getAcpInteractionSummary,
  isAcpConfigOptionUpdate,
  resetAcpPermissionConsecutiveDenials,
  shouldResetAcpPermissionDenials,
  type AcpActivityController,
} from './acp-activity.ts';

export {
  DEFAULT_PERMISSION_CANCEL_REPLY_SLICE_MS,
  DEFAULT_PHASE1_EXIT_MARGIN_MS,
  DEFAULT_PHASE1_MS,
  DEFAULT_STDOUT_EOF_CONVERGE_MS,
  MAX_PHASE1_CLOSE_RESERVE_MS,
  computePhase1SliceBudgets,
  createStdoutEofConvergenceGuard,
  runPhase1GracefulStop,
  sendBoundedPermissionCancelReply,
  type Phase1SliceBudgets,
  type RunPhase1GracefulStopInput,
  type StdoutEofConvergenceGuard,
  type StdoutEofConvergenceGuardOptions,
} from './acp-stop-budget.ts';

export {
  buildAcpConfigDiagnosticsSnapshot,
  buildAcpSessionBinding,
  buildConfigDiagnosticEntry,
  extractFullAcpAllowedValues,
  type BuildAcpConfigDiagnosticsInput,
  type BuildConfigDiagnosticEntryInput,
} from './acp-policy.ts';

export {
  MAX_TOOL_EVENTS,
  MAX_TOOL_EVENT_ID_CHARS,
  MAX_TOOL_EVENT_STATUS_CHARS,
  MAX_TOOL_EVENT_TITLE_CHARS,
  PRE_START_BLOCKED_REASONS,
  arbitrateAcpOutcome,
  buildDeliveredMetaBindingPatch,
  createUnstartedStopEvidence,
  selectAcpSummarySource,
  upsertToolEvent,
  type AcpToolEvent,
  type ArbitrateAcpOutcomeInput,
  type PromptWriteState,
} from './acp-lifecycle-helpers.ts';

export {
  MAX_IMAGE_ATTACHMENTS,
  MAX_SINGLE_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  detectImageMimeFromMagic,
  extractImageSpecs,
  validateAndLoadAgyImages,
  type LoadedImagesResult,
  type SupportedImageMime,
} from './agy-acp-images.ts';

export { AgyWireUsageTracker } from './agy-acp-usage.ts';

export {
  buildAgyAcpArgs,
  computePersistentGeminiDir,
  computePersistentSessionKey,
  computeTempGeminiDir,
  computeWorkerGeminiDir,
  computeWorkerSessionKey,
  createAgyAcpDriver,
  spawnAgyProcess,
  verifyPersistentDirOwnership,
  type AgyAcpDriverOptions,
  type AgySpawnSpec,
} from './agy-acp.ts';

export {
  CODEX_DEFAULT_ARCHIVE_BUDGET_MS,
  CODEX_DEFAULT_EARLY_PROBE_INTERVAL_MS,
  CODEX_DEFAULT_HARD_TIMEOUT_MS,
  CODEX_DEFAULT_MAX_CONSECUTIVE_INTERACTION_DENIALS,
  CODEX_DEFAULT_MAX_SILENCE_EXTENSIONS,
  CODEX_DEFAULT_MAX_TOTAL_INTERACTION_DENIALS,
  CODEX_DEFAULT_RECONCILE_BUDGET_MS,
  CODEX_DEFAULT_RPC_TIMEOUT_MS,
  CODEX_DEFAULT_SILENCE_WINDOW_MS,
  CODEX_RECONCILE_EXCERPT_MAX_BYTES,
  CODEX_RESERVED_BINDING_KEYS,
  buildCodexCurrentBinding,
  buildCodexInteractionLimitOutcome,
  checkThreadContinuity,
  classifyCodexInteractionRequest,
  classifyCodexNotificationActivity,
  classifyCodexRequestScope,
  clipReconcileExcerptUtf8,
  collectCodexFinalReport,
  decodeCodexSandboxValue,
  extractCodexRequestScopeIds,
  extractCodexThreadStatusType,
  extractTurnOutcomeFromThread,
  filterCodexSessionMeta,
  isCodexInteractiveMethod,
  isCodexThreadBusy,
  matchDesktopProject,
  mergeCodexObservedFromPayload,
  normalizeCodexSandboxMode,
  type CodexAgentItemRecord,
  type CodexBindingState,
  type CodexContinuityCheckResult,
  type CodexExtractedTurnOutcome,
  type CodexInteractionClassification,
  type CodexNotificationActivityClassification,
  type CodexObservedState,
  type CodexRequestScopeMatch,
  type DecodedCodexSandbox,
  type DesktopProjectCandidate,
} from './codex-gpt-protocol.ts';

export {
  buildCodexConfigDiagnostics,
  evaluateCodexPreSendPolicyGate,
  isCodexModelRejectedError,
  isCodexObservedSandboxReadOnly,
  isCodexParamUnsupportedError,
} from './codex-gpt-policy.ts';

export {
  CODEX_APP_SERVER_ARGS,
  startCodexGptSession,
  type CodexSessionOptions,
  type CodexSessionTimings,
  type CodexSpawnSpec,
} from './codex-gpt-session.ts';

export {
  listAllDesktopProjects,
  performCodexReadOnlyThreadRead,
  type CodexReadOnlyThreadReadResult,
} from './codex-gpt-connection.ts';

export {
  DEFAULT_CODEX_PROBE_TIMEOUT_MS,
  archiveCodexThread,
  createCodexGptDriver,
  reconcileCodexRun,
  type ArchiveCodexThreadOptions,
  type ArchiveCodexThreadResult,
  type CodexGptDriverOptions,
  type CodexProbeExecResult,
  type CodexProbeExecutor,
  type ReconcileCodexOptions,
  type ReconcileCodexRunInput,
  type ReconcileCodexRunResult,
} from './codex-gpt.ts';

export {
  DEFAULT_HERMES_RPC_TIMEOUT_MS,
  HERMES_ACP_ARGS,
  assertHermesPolicyBeforePrompt,
  assertHermesReadonlyPolicyBeforePrompt,
  classifyHermesGatewayEvidence,
  detectHermesGatewayEvidence,
  isHermesReadonlyTask,
  matchHermesModelOption,
  mergeHermesGatewayState,
  negotiateHermesSessionConfig,
  type HermesConfigNegotiationInput,
  type HermesConfigNegotiationResult,
  type HermesGatewayEvidenceSource,
  type HermesModelMatchResult,
} from './hermes-acp-helpers.ts';

export {
  createHermesAcpDriver,
  type HermesAcpDriverOptions,
  type HermesSpawnSpec,
} from './hermes-acp.ts';

export {
  DEFAULT_MAX_DIFF_BYTES,
  assertSafeGitRelPath,
  classifyWorktreeChanges,
  extractDiffSectionPaths,
  filterUnifiedDiffByScope,
  isPathInScope,
  normalizeCwdRel,
  parseGitLsFilesZ,
  parseGitNameStatusZ,
  translateScopeToCheckout,
  truncateUtf8Safe,
  type ClassifiedChanges,
  type DiffSectionPathPair,
  type FilteredDiffResult,
  type GitNameStatusEntry,
  type TruncatedTextResult,
} from './worktree-diff-parse.ts';

export {
  buildFrozenReviewBasis,
  buildLiveReviewBasis,
  buildUnavailableReviewBasis,
  compareFrozenDeliveries,
  type CompareFrozenResult,
  type FrozenDeliveryRef,
} from './worktree-review-basis.ts';

export {
  DEFAULT_GIT_MAX_STDERR_BYTES,
  DEFAULT_GIT_MAX_STDOUT_BYTES,
  DEFAULT_GIT_STOP_BUDGET_MS,
  execGitManaged,
  type ManagedGitExecOptions,
} from './worktree-git-exec.ts';

export {
  MAX_FROZEN_ADDED_FILE_BYTES,
  createWorktreeManager,
  type AttachExistingWorktreeInput,
  type CreateWorktreeInput,
  type FreezeDeliveryInput,
  type InspectChangesInput,
  type InspectChangesResult,
  type WorktreeGitExecutor,
  type WorktreeManagerOptions,
} from './worktrees.ts';

export {
  NATIVE_DELEGATION_POLICY_BLIND_SECTION,
  NATIVE_DELEGATION_POLICY_HEADER,
  NATIVE_DELEGATION_POLICY_SECTION,
  OMITTED_IMAGES_SECTION_HEADER,
  READONLY_TASK_BOUNDARY_HEADER,
  READONLY_TASK_BOUNDARY_SECTION,
  assembleAgyPromptText,
  assembleStructuredPrompt,
  buildOmittedImagesNoteSection,
  buildSystemDisciplineSections,
  buildWorkspaceCoordAnchorLine,
  injectReadonlyTaskBoundary,
  normalizeEntryPaths,
  normalizeOmittedImagePaths,
  prepareCaseContext,
  resolveSourceRunContext,
  resolveUnifiedContext,
  sanitizeInlinePathForPrompt,
  wrapSourceContextSections,
  type AssembleStructuredPromptInput,
  type BuildSystemDisciplineSectionsInput,
  type CaseContextRecordLike,
  type DeliveryContextLike,
  type PrepareCaseContextInput,
  type PreparedCaseContextResult,
  type ReplyPostLike,
  type ResolveContextResult,
  type ResolveSourceRunInput,
  type ResolveUnifiedContextInput,
  type SourceRunRecordLike,
  type StaticGuideInput,
  type WorkspaceCoordAnchor,
} from './source-context.ts';

export {
  MAX_REQUIRED_ARTIFACTS_TOTAL_BYTES,
  MAX_REQUIRED_ARTIFACT_BYTES,
  REQUIRED_ARTIFACT_TOO_LARGE_REASON,
  assertRequiredArtifactsPrepared,
  prepareRequiredArtifacts,
  readRequiredUtf8FileExact,
  type PrepareRequiredArtifactsOptions,
  type PrepareRequiredArtifactsResult,
  type PreparedRequiredArtifactSummary,
  type RequiredArtifactCategory,
  type RequiredArtifactInput,
} from './source-context-required.ts';

export { resolveDriverTargetCheckout } from './driver-source-context.ts';

export type {
  DriverAdapter,
  DriverAdapterProbeOptions,
  DriverCapabilities,
  DriverRunHandle,
  DriverRunOutcome,
  DriverStartContext,
  DriverStartHooks,
  DriverStaticCapabilities,
  DriverStopCapability,
  PartialDriverCapabilities,
} from './types.ts';
