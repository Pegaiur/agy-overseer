// packages/sidecar/src/index.ts — @ovsr/sidecar 主入口（纯库重导，零自启）

export {
  runSidecarCli,
  startSidecar,
  type SidecarServerHandle,
  type StartSidecarOptions,
} from './entry.ts';

export {
  CaseEngine,
  type CaseEngineOptions,
  type EngineActivityCounts,
  type LaunchRunRequest,
  type RunArtifactWriter,
  type StopOrchestrationInput,
} from './case-engine.ts';

export {
  SidecarService,
  type SidecarCallRequest,
  type SidecarServiceOptions,
} from './service.ts';

export {
  finalizeRunDeliveryArtifacts,
  prepareSingleDispatchPromptContext,
  resolveSourceRunFromStore,
  type FinalizeDeliveryArtifactsResult,
  type PreparedSinglePromptContext,
  type WorktreeManager,
} from './dispatch-context.ts';

export {
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_IPC_BODY_BYTES,
  SIDECAR_FEATURES,
} from './http-server.ts';

export {
  PeerInlineHub,
  INLINE_PEER_DEFAULT_WAIT_MS,
  INLINE_PEER_MAX_REPLY_BYTES,
  type InlinePeerAskSuccessData,
  type PeerServerEndpoint,
} from './peer-inline.ts';

export { buildMultiMemberPromptBundle } from './case-prompt.ts';
