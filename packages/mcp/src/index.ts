// packages/mcp/src/index.ts — @ovsr/mcp 主入口（纯库重导，零自启）

export {
  DEFAULT_IPC_PROBE_HEADROOM_MS,
  DEFAULT_IPC_READ_TIMEOUT_MS,
  DEFAULT_IPC_RECONCILE_TIMEOUT_MS,
  DEFAULT_IPC_STOP_TIMEOUT_MS,
  DEFAULT_IPC_WRITE_TIMEOUT_MS,
  attachStdioTransport,
  createMcpServer,
  resolveIpcTimeoutMs,
  runMcpCli,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpIpcTimeouts,
  type McpServerInstance,
  type McpServerOptions,
  type StdioTransportHandle,
} from './entry.ts';

export { SidecarLauncher, type SidecarLauncherOptions } from './sidecar-launcher.ts';

export {
  RootsManager,
  type ClientRootsCapabilities,
  type RootEntry,
  type RootsManagerOptions,
  type RootsRequestSender,
} from './roots.ts';

export {
  InvalidParamsError,
  buildMcpErrorResult,
  buildMcpSuccessResult,
  defaultNextActionForError,
  projectErrorToMcpBranch,
  validateCaseInput,
  validateDispatchInput,
  validateQueryInput,
  validateStopInput,
  wrapBusinessError,
  type McpToolCallResult,
  type McpToolErrorEnvelope,
  type McpToolSuccessEnvelope,
  type WrapBusinessErrorOptions,
} from './validation.ts';

export {
  MAX_NORMAL_RPC_BYTES,
  MAX_WAIT_RPC_BYTES,
  enforceNormalRpcBudget,
  fitWaitOutputToBudget,
  measureRpcBytes,
  type WaitBudgetOptions,
} from './wait-budget.ts';

export {
  MAX_STDIO_FRAME_BYTES,
  MAX_STDIO_HEADER_BYTES,
  type StdioTransportOptions,
} from './stdio-transport.ts';

export {
  DeadlineExceededError,
  TRANSIENT_READ_RETRY_BACKOFF_MS,
  isTransientWaitReadError,
  toPublicWaitErrorCode,
} from './wait-validate.ts';

export {
  formatUnresolvedUnknownSummary,
  projectCaseWaitItem,
  projectRunWaitItem,
  type WaitStatusQueryOutcome,
} from './wait-projection.ts';

export {
  runWaitOrchestrator,
  validateWaitInput,
  type ValidatedWaitInput,
  type WaitOrchestratorOptions,
  type WaitQueryBackend,
} from './wait-orchestrator.ts';

export {
  SubmitWaitCancelledError,
  hasExplicitWorkspaceInPayload,
  runSubmitWaitOrchestrator,
  validateSubmitWaitInput,
  type SubmitWaitBackend,
  type SubmitWaitOrchestratorOptions,
  type ValidatedSubmitWaitInput,
} from './submit-wait.ts';

export {
  BOARD_RESOURCE_MIME_TYPE,
  BOARD_RESOURCE_NAME,
  MAX_BOARD_HTML_BYTES,
  ResourceReadInternalError,
  buildBoardResourcesList,
  formatOpenBoardSummaryText,
  readBoardHtmlResource,
  validateBoardDetailInput,
  validateBoardListInput,
  validateOpenBoardInput,
  validateOpenSceneInput,
} from './board-mcp.ts';

export {
  PEER_MCP_HTTP_TIMEOUT_MS,
  createPeerMcpServer,
  type PeerMcpServerInstance,
  type PeerMcpServerOptions,
} from './peer-server.ts';
