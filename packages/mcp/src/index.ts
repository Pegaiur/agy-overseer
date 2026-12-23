// packages/mcp/src/index.ts — @ovsr/mcp 主入口（纯库重导，零自启）

export {
  DEFAULT_IPC_READ_TIMEOUT_MS,
  DEFAULT_IPC_STOP_TIMEOUT_MS,
  DEFAULT_IPC_WRITE_TIMEOUT_MS,
  attachStdioTransport,
  createMcpServer,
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
  validateCaseInput,
  validateDispatchInput,
  validateQueryInput,
  validateStopInput,
  wrapBusinessError,
  type McpToolCallResult,
  type McpToolErrorEnvelope,
  type McpToolSuccessEnvelope,
} from './validation.ts';

export {
  MAX_WAIT_RPC_BYTES,
  fitWaitOutputToBudget,
  type WaitBudgetOptions,
} from './wait-budget.ts';

export {
  runWaitOrchestrator,
  validateWaitInput,
  type ValidatedWaitInput,
  type WaitOrchestratorOptions,
  type WaitQueryBackend,
} from './wait-orchestrator.ts';

export {
  PEER_MCP_HTTP_TIMEOUT_MS,
  createPeerMcpServer,
  type PeerMcpServerInstance,
  type PeerMcpServerOptions,
} from './peer-server.ts';
