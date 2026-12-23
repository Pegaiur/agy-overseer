// packages/drivers/src/index.ts — @ovsr/drivers 主入口

export {
  DRIVER_IDS,
  DriverRegistry,
  STATIC_DRIVER_CAPABILITIES,
  createDefaultDriverRegistry,
  getDriverCapabilities,
  intersectCapabilities,
  type DriverDescriptor,
  type DriverId,
  type ResolveEffectiveCapabilitiesOptions,
} from './registry.ts';

export {
  createDriverDoctorProbe,
  probeDriver,
  type DriverProbeResult,
} from './probe.ts';

export {
  FakeDriver,
  FakeRunController,
  createFakeDriver,
  type FakeDriverOptions,
  type FakeRunScript,
} from './fake-driver.ts';

export {
  AcpRpcError,
  AcpTransport,
  DEFAULT_ACP_RPC_TIMEOUT_MS,
  type AcpTransportOptions,
  type JsonRpcErrorObject,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
  type StartRpcOptions,
  type StartedRpcHandle,
} from './acp-transport.ts';

export {
  AcpSessionError,
  applyAcpSessionConfig,
  applyObservedConfigUpdate,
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
  MAX_TOOL_EVENTS,
  PRE_START_BLOCKED_REASONS,
  arbitrateAcpOutcome,
  buildDeliveredMetaBindingPatch,
  createUnstartedStopEvidence,
  hasInjectedPeerMcpServer,
  matchNarrowPermissionApproval,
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
  createAgyAcpDriver,
  spawnAgyProcess,
  type AgyAcpDriverOptions,
  type AgySpawnSpec,
} from './agy-acp.ts';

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
  assembleAgyPromptText,
  normalizeEntryPaths,
  prepareCaseContext,
  resolveSourceRunContext,
  resolveUnifiedContext,
  wrapSourceContextSections,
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
} from './source-context.ts';

export type {
  DriverAdapter,
  DriverCapabilities,
  DriverRunHandle,
  DriverRunOutcome,
  DriverStartContext,
  DriverStartHooks,
  DriverStaticCapabilities,
  DriverStopCapability,
  PartialDriverCapabilities,
} from './types.ts';
