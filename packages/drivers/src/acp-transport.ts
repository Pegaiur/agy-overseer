// packages/drivers/src/acp-transport.ts — ACP 传输层薄兼容重导出（权威实现位于 json-rpc-transport.ts）

export {
  DEFAULT_JSON_RPC_TIMEOUT_MS as DEFAULT_ACP_RPC_TIMEOUT_MS,
  DEFAULT_MAX_PARSE_DIAGNOSTICS,
  JsonRpcError as AcpRpcError,
  JsonRpcTransport as AcpTransport,
  formatJsonRpcDiagnosticWarning,
  recordBoundedTransportWarning,
  type JsonRpcErrorObject,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
  type JsonRpcTransportDiagnostic,
  type JsonRpcTransportDiagnosticKind,
  type JsonRpcTransportOptions as AcpTransportOptions,
  type StartRpcOptions,
  type StartedRpcHandle,
} from './json-rpc-transport.ts';
