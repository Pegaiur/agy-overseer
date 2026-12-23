// packages/mcp/src/index.ts — @ovsr/mcp 主入口（纯库重导，零自启）

export {
  attachStdioTransport,
  createMcpServer,
  runMcpCli,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpServerInstance,
  type McpServerOptions,
  type StdioTransportHandle,
} from './entry.ts';

export { SidecarLauncher, type SidecarLauncherOptions } from './sidecar-launcher.ts';
