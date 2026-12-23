// packages/mcp/src/entry.ts — MCP Server 纯库入口（导入零自启、stdio JSON-RPC、单飞懒启 Sidecar）

import type { Readable, Writable } from 'node:stream';
import {
  ContractError,
  ERROR_CODES,
  OVERSEER_VERSION,
  type PluginProfile,
} from '@ovsr/protocol';
import { CANONICAL_TOOL_DEFINITIONS, isCanonicalToolName } from '@ovsr/protocol/tools';
import {
  IpcClient,
  createRuntimeLayout,
  parseProfileFlag,
  type RuntimeLayout,
  type RuntimeMode,
  type SidecarRuntimeInfo,
} from '@ovsr/platform';
import { SidecarLauncher } from './sidecar-launcher.ts';

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface McpServerOptions {
  readonly layout?: RuntimeLayout;
  readonly profile?: PluginProfile;
  readonly mode?: RuntimeMode;
  readonly rootDir?: string;
  readonly pluginDataDir?: string;
  readonly sidecarEntryPath?: string;
  readonly launcher?: SidecarLauncher;
}

export interface McpServerInstance {
  readonly layout: RuntimeLayout;
  readonly launcher: SidecarLauncher;
  handleMessage(message: unknown): Promise<JsonRpcResponse | null>;
  ensureSidecar(): Promise<SidecarRuntimeInfo>;
}

const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

function makeErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data !== undefined ? { code, message, data } : { code, message },
  };
}

export function createMcpServer(options: McpServerOptions = {}): McpServerInstance {
  const layout =
    options.layout ??
    createRuntimeLayout({
      profile: options.profile,
      mode: options.mode,
      rootDir: options.rootDir,
      pluginDataDir: options.pluginDataDir,
    });
  const launcher =
    options.launcher ??
    new SidecarLauncher({
      layout,
      sidecarEntryPath: options.sidecarEntryPath,
    });

  async function handleToolCall(params: Record<string, unknown>): Promise<unknown> {
    const toolName = params['name'];
    if (!isCanonicalToolName(toolName)) {
      throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `未知 MCP 工具：${String(toolName)}`);
    }

    if (toolName === 'overseer_query' || toolName === 'overseer_workers') {
      const runtime = await launcher.ensureSidecar();
      const client = new IpcClient({
        host: runtime.host,
        port: runtime.port,
        expectedInstanceId: runtime.instanceId,
        expectedProfile: layout.profile,
      });
      const health = await client.health();
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: true,
              tool: toolName,
              sidecar: health,
            }),
          },
        ],
      };
    }

    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            ok: false,
            code: ERROR_CODES.INTERNAL_ERROR,
            message: `工具 ${toolName} 将在后续波次接入完整 Sidecar 业务链路（Wave 0 骨架阶段）。`,
          }),
        },
      ],
    };
  }

  async function handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!message || typeof message !== 'object') {
      return makeErrorResponse(null, -32600, 'Invalid JSON-RPC request');
    }

    const req = message as Partial<JsonRpcRequest>;
    const hasId = Object.prototype.hasOwnProperty.call(req, 'id');
    const id = req.id ?? null;

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return hasId ? makeErrorResponse(id, -32600, 'Invalid JSON-RPC 2.0 envelope') : null;
    }

    // 通知消息（无 id）不回写响应
    if (!hasId) {
      return null;
    }

    try {
      if (req.method === 'initialize') {
        const clientVersion =
          req.params && typeof req.params['protocolVersion'] === 'string'
            ? req.params['protocolVersion']
            : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: layout.identity.mcpServerName,
              version: OVERSEER_VERSION,
            },
          },
        };
      }

      if (req.method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
      }

      if (req.method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: CANONICAL_TOOL_DEFINITIONS,
          },
        };
      }

      if (req.method === 'tools/call') {
        const result = await handleToolCall(req.params ?? {});
        return { jsonrpc: '2.0', id, result };
      }

      return makeErrorResponse(id, -32601, `Method not found: ${req.method}`);
    } catch (err) {
      if (err instanceof ContractError) {
        return makeErrorResponse(id, -32000, err.message, {
          code: err.code,
          retryable: err.retryable,
          details: err.details,
        });
      }
      return makeErrorResponse(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }

  return {
    layout,
    launcher,
    handleMessage,
    ensureSidecar: () => launcher.ensureSidecar(),
  };
}

export interface StdioTransportHandle {
  close(): void;
}

/** 启动基于 stdio 的 MCP JSON-RPC 服务（同时兼容 NDJSON 行协议与 Content-Length 帧头）。 */
export function attachStdioTransport(
  server: McpServerInstance,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): StdioTransportHandle {
  let buffer = Buffer.alloc(0);
  let closed = false;

  const writeResponse = (response: JsonRpcResponse, framed: boolean): void => {
    if (closed) return;
    const payload = JSON.stringify(response);
    if (framed) {
      const byteLength = Buffer.byteLength(payload, 'utf8');
      output.write(`Content-Length: ${byteLength}\r\n\r\n${payload}`);
    } else {
      output.write(`${payload}\n`);
    }
  };

  const dispatchPayload = (rawJson: string, framed: boolean): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      writeResponse(makeErrorResponse(null, -32700, 'Parse error'), framed);
      return;
    }

    void server.handleMessage(parsed).then((response) => {
      if (response) {
        writeResponse(response, framed);
      }
    });
  };

  const drainBuffer = (): void => {
    while (buffer.length > 0) {
      // 跳过前导空白行
      let start = 0;
      while (start < buffer.length && (buffer[start] === 0x0d || buffer[start] === 0x0a)) {
        start += 1;
      }
      if (start > 0) {
        buffer = buffer.subarray(start);
      }
      if (buffer.length === 0) return;

      const preview = buffer.subarray(0, Math.min(buffer.length, 32)).toString('ascii');
      if (/^content-length:/i.test(preview)) {
        const sepIdx = buffer.indexOf('\r\n\r\n');
        if (sepIdx === -1) return;
        const headerText = buffer.subarray(0, sepIdx).toString('ascii');
        const match = /content-length:\s*(\d+)/i.exec(headerText);
        if (!match) {
          buffer = buffer.subarray(sepIdx + 4);
          continue;
        }
        const contentLength = Number(match[1]);
        const bodyStart = sepIdx + 4;
        if (buffer.length < bodyStart + contentLength) return;
        const body = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buffer = buffer.subarray(bodyStart + contentLength);
        dispatchPayload(body, true);
        continue;
      }

      const newlineIdx = buffer.indexOf(0x0a);
      if (newlineIdx === -1) return;
      const line = buffer.subarray(0, newlineIdx).toString('utf8').trim();
      buffer = buffer.subarray(newlineIdx + 1);
      if (line.length > 0) {
        dispatchPayload(line, false);
      }
    }
  };

  const onData = (chunk: Buffer | string) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    buffer = Buffer.concat([buffer, buf]);
    drainBuffer();
  };

  input.on('data', onData);
  input.resume();

  return {
    close() {
      if (closed) return;
      closed = true;
      input.off('data', onData);
    },
  };
}

function readFlagValue(argv: readonly string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === name && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

export function runMcpCli(
  argv: readonly string[],
  defaults: {
    readonly profile?: PluginProfile;
    readonly mode?: RuntimeMode;
    readonly rootDir?: string;
  } = {},
): StdioTransportHandle {
  const profile = parseProfileFlag(argv, defaults.profile ?? 'next');
  const pluginDataDir = readFlagValue(argv, '--plugin-data');
  const sidecarEntryPath = readFlagValue(argv, '--sidecar-entry');
  const server = createMcpServer({
    profile,
    mode: defaults.mode,
    rootDir: defaults.rootDir,
    pluginDataDir,
    sidecarEntryPath,
  });
  return attachStdioTransport(server);
}
