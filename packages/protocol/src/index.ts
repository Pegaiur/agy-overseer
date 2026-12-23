// packages/protocol/src/index.ts — @ovsr/protocol 主入口（零 node:*、零 DOM）

export {
  PLUGIN_IDENTITY,
  isPluginProfile,
  resolvePluginIdentity,
  type PluginIdentity,
  type PluginProfile,
} from './identity.ts';

export { IPC_MAJOR, OVERSEER_VERSION } from './version.ts';

export {
  ContractError,
  ERROR_CODES,
  PUBLIC_ERROR_CODES,
  SUGGESTED_ACTIONS,
  buildMcpErrorResultBranch,
  isContractError,
  mapToPublicErrorCode,
  normalizeSuggestedActions,
  type BuildMcpErrorBranchInput,
  type ContractErrorOptions,
  type ErrorCode,
  type McpErrorResultBranch,
  type PublicErrorCode,
  type SuggestedAction,
} from './errors.ts';

export {
  isEphemeralRun,
  type BoardExitClass,
  type BoardRunStatus,
  type BoardRunSummary,
  type BoardSnapshot,
  type EphemeralRunLike,
  type EphemeralTriState,
} from './ui.ts';

export {
  ACTIVE_RUN_STATUSES,
  CASE_STATES,
  CASE_TEMPLATES,
  EXIT_CLASSES,
  EXIT_FACT_ACTIONS,
  EXIT_FACT_ALLOWED_KEYS,
  EXIT_FACT_OUTCOMES,
  POST_KINDS,
  RUN_STATUSES,
  SEND_STATES,
  TERMINAL_RUN_STATUSES,
  buildExitEnvelope,
  buildExitFact,
  defaultSuggestedActionsForExit,
  isActiveRunStatus,
  isExitClass,
  isExitFactAction,
  isExitFactOutcome,
  isTerminalRunStatus,
  parseExitFact,
  type ActiveRunStatus,
  type CaseMemberSpec,
  type CaseState,
  type CaseTemplate,
  type DoneSignalPayload,
  type ExitClass,
  type ExitEnvelope,
  type ExitFact,
  type ExitFactAction,
  type ExitFactOutcome,
  type PendingWake,
  type PostKind,
  type RunAccess,
  type RunStatus,
  type SendState,
  type StopEvidence,
  type StopResidualRisk,
  type TerminalRunStatus,
  type TurnContext,
  type WorkspaceGitState,
  type WorkspaceKind,
  type WorkspaceProbeResult,
} from './domain.ts';

export {
  canonicalIntent,
  normalizeSingleDispatch,
  resolveEphemeralTriState,
  type NormalizedSingleDispatch,
  type SingleDispatchRawInput,
} from './intent.ts';

export {
  decideSingleSettlement,
  type ParsedOvsrAction,
  type SingleSettlementDecision,
  type SingleSettlementDecisionInput,
} from './settlement.ts';

export {
  isLegacyCompatibleCanonicalIntent,
  normalizeLegacyWaitingExit,
} from './legacy-compat.ts';

export type {
  DriverPort,
  DriverRunHandlePort,
  ProcessTreePort,
  ProcessTreeStopResult,
  RunStatusSnapshotPort,
  SignalsPort,
  StorePort,
  StoreRecoverPortResult,
  StoreSettlementPortInput,
  StoreSettlementPortResult,
  StoreStartCasePortInput,
  StoreStartCasePortResult,
} from './ports.ts';
