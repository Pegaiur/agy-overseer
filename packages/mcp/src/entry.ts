// packages/mcp/src/entry.ts — MCP Server 纯库入口（导入零自启、5 无头核心工具、防递归、双向 roots/list 与 5 态 wait）

import crypto from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import {
  ContractError,
  ERROR_CODES,
  OVERSEER_VERSION,
  buildMcpErrorResultBranch,
  type CaseStatusSnapshotPort,
  type PluginProfile,
  type RequestSnapshotPort,
  type RunStatusSnapshotPort,
} from '@ovsr/protocol';
import { CANONICAL_TOOL_DEFINITIONS, isCanonicalToolName } from '@ovsr/protocol/tools';
import {
  IpcClient,
  createRuntimeLayout,
  hasWorkerRoleEnv,
  parseProfileFlag,
  type RuntimeLayout,
  type RuntimeMode,
  type SidecarRuntimeInfo,
} from '@ovsr/platform';
import { RootsManager, type RootsRequestSender } from './roots.ts';
import { createPeerMcpServer, type PeerMcpServerInstance } from './peer-server.ts';
import { SidecarLauncher } from './sidecar-launcher.ts';
import {
  InvalidParamsError,
  buildMcpErrorResult,
  buildMcpSuccessResult,
  validateCaseInput,
  validateDispatchInput,
  validateQueryInput,
  validateStopInput,
  wrapBusinessError,
  type McpToolCallResult,
} from './validation.ts';
import { fitWaitOutputToBudget } from './wait-budget.ts';
import { runWaitOrchestrator, type WaitQueryBackend } from './wait-orchestrator.ts';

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

export const DEFAULT_IPC_READ_TIMEOUT_MS = 5_000;
export const DEFAULT_IPC_WRITE_TIMEOUT_MS = 10_000;
export const DEFAULT_IPC_STOP_TIMEOUT_MS = 20_000;

export interface McpIpcTimeouts {
  readonly defaultMs?: number;
  readonly writeMs?: number;
  readonly stopMs?: number;
}

export interface McpServerOptions {
  readonly layout?: RuntimeLayout;
  readonly profile?: PluginProfile;
  readonly mode?: RuntimeMode;
  readonly rootDir?: string;
  readonly pluginDataDir?: string;
  readonly sidecarEntryPath?: string;
  readonly launcher?: SidecarLauncher;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly rootsRequestSender?: RootsRequestSender;
  readonly rootsTimeoutMs?: number;
  readonly waitPollFallbackMs?: number;
  readonly maxWaitRpcBytes?: number;
  readonly ipcTimeouts?: McpIpcTimeouts;
}

export interface McpServerInstance {
  readonly layout: RuntimeLayout;
  readonly launcher: SidecarLauncher;
  readonly roots: RootsManager;
  setClientRequestSender(sender: RootsRequestSender | undefined): void;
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

function parseSidecarErrorFromBody(body: unknown): ContractError {
  const obj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const errObj =
    obj['error'] && typeof obj['error'] === 'object'
      ? (obj['error'] as Record<string, unknown>)
      : {};
  const rawCode = typeof errObj['code'] === 'string' ? errObj['code'] : ERROR_CODES.INTERNAL_ERROR;
  const code = (Object.values(ERROR_CODES) as readonly string[]).includes(rawCode)
    ? (rawCode as (typeof ERROR_CODES)[keyof typeof ERROR_CODES])
    : ERROR_CODES.INTERNAL_ERROR;
  const message =
    typeof errObj['message'] === 'string' && errObj['message'].length > 0
      ? errObj['message']
      : 'Sidecar 调用返回错误。';
  const reason = typeof errObj['reason'] === 'string' ? errObj['reason'] : undefined;
  const details =
    errObj['details'] && typeof errObj['details'] === 'object' && !Array.isArray(errObj['details'])
      ? (errObj['details'] as Record<string, unknown>)
      : undefined;
  return new ContractError(code, message, { reason, details });
}

function resolveIpcTimeoutMs(
  op: string,
  isWrite: boolean,
  timeouts?: McpIpcTimeouts,
): number {
  if (op === 'stop') {
    return timeouts?.stopMs ?? DEFAULT_IPC_STOP_TIMEOUT_MS;
  }
  if (isWrite) {
    return timeouts?.writeMs ?? DEFAULT_IPC_WRITE_TIMEOUT_MS;
  }
  return timeouts?.defaultMs ?? DEFAULT_IPC_READ_TIMEOUT_MS;
}

export function createMcpServer(options: McpServerOptions = {}): McpServerInstance {
  const env = options.env ?? process.env;
  const layout =
    options.layout ??
    createRuntimeLayout({
      profile: options.profile,
      mode: options.mode,
      rootDir: options.rootDir,
      pluginDataDir: options.pluginDataDir,
      env,
    });
  const launcher =
    options.launcher ??
    new SidecarLauncher({
      layout,
      sidecarEntryPath: options.sidecarEntryPath,
      env,
    });
  const roots = new RootsManager({
    timeoutMs: options.rootsTimeoutMs,
    sendRequest: options.rootsRequestSender,
  });

  async function callSidecar(
    op: string,
    input: Record<string, unknown>,
    opts: { readonly isWrite: boolean; readonly sessionRoot?: string },
  ): Promise<unknown> {
    const effectiveRequestId = opts.isWrite
      ? typeof input['requestId'] === 'string' && input['requestId'].trim().length > 0
        ? input['requestId'].trim()
        : `req-${crypto.randomUUID()}`
      : undefined;
    const effectiveInput =
      effectiveRequestId !== undefined ? { ...input, requestId: effectiveRequestId } : input;
    const timeoutMs = resolveIpcTimeoutMs(op, opts.isWrite, options.ipcTimeouts);

    const runtime = await launcher.ensureSidecar();
    const client = new IpcClient({
      host: runtime.host,
      port: runtime.port,
      expectedInstanceId: runtime.instanceId,
      expectedProfile: layout.profile,
      timeoutMs,
      reconnect: async () => {
        const refreshed = await launcher.ensureSidecar();
        return {
          host: refreshed.host,
          port: refreshed.port,
          expectedInstanceId: refreshed.instanceId,
          expectedProfile: layout.profile,
        };
      },
    });

    try {
      const res = await client.request<{
        readonly ok: boolean;
        readonly data?: unknown;
        readonly error?: unknown;
      }>({
        method: 'POST',
        path: '/v1/call',
        isWrite: opts.isWrite,
        timeoutMs,
        body: {
          op,
          input: effectiveInput,
          ...(opts.sessionRoot ? { sessionRoot: opts.sessionRoot } : {}),
        },
      });

      if (res.statusCode >= 200 && res.statusCode < 300 && res.body.ok === true) {
        return res.body.data;
      }
      throw parseSidecarErrorFromBody(res.body);
    } catch (err) {
      if (
        opts.isWrite &&
        effectiveRequestId !== undefined &&
        err instanceof ContractError &&
        (err.code === ERROR_CODES.WRITE_UNCERTAIN ||
          err.details?.['deliveryDisposition'] === 'uncertain') &&
        typeof err.details?.['requestId'] !== 'string'
      ) {
        throw new ContractError(err.code, err.message, {
          cause: err.cause,
          retryable: err.retryable,
          reason: err.reason ?? 'write_uncertain',
          details: {
            ...err.details,
            requestId: effectiveRequestId,
          },
        });
      }
      throw err;
    }
  }

  function hasExplicitWorkspace(input: Record<string, unknown>): boolean {
    const ws = input['workspace'];
    const hasReuseWorkspaceId =
      ws !== null &&
      typeof ws === 'object' &&
      !Array.isArray(ws) &&
      (ws as Record<string, unknown>)['mode'] === 'reuse' &&
      typeof (ws as Record<string, unknown>)['workspaceId'] === 'string' &&
      String((ws as Record<string, unknown>)['workspaceId']).trim().length > 0;
    return Boolean(
      hasReuseWorkspaceId ||
        (typeof input['projectPath'] === 'string' && input['projectPath'].trim().length > 0) ||
        (typeof input['cwd'] === 'string' && input['cwd'].trim().length > 0) ||
        (typeof input['workspacePath'] === 'string' && input['workspacePath'].trim().length > 0) ||
        (typeof input['targetPath'] === 'string' && input['targetPath'].trim().length > 0) ||
        (typeof input['projectId'] === 'string' && input['projectId'].trim().length > 0),
    );
  }

  const waitBackend: WaitQueryBackend = {
    async queryRequest(requestId: string): Promise<RequestSnapshotPort | null> {
      try {
        return (await callSidecar(
          'query',
          { view: 'request', requestId },
          { isWrite: false },
        )) as RequestSnapshotPort;
      } catch (err) {
        if (err instanceof ContractError && err.code === ERROR_CODES.NOT_FOUND) {
          return null;
        }
        throw err;
      }
    },
    async queryRunStatus(runId: string): Promise<RunStatusSnapshotPort | null> {
      try {
        return (await callSidecar(
          'query',
          { view: 'status', runId },
          { isWrite: false },
        )) as RunStatusSnapshotPort;
      } catch (err) {
        if (err instanceof ContractError && err.code === ERROR_CODES.NOT_FOUND) {
          return null;
        }
        throw err;
      }
    },
    async queryCaseStatus(caseId: string): Promise<CaseStatusSnapshotPort | null> {
      try {
        return (await callSidecar(
          'query',
          { view: 'case_status', caseId },
          { isWrite: false },
        )) as CaseStatusSnapshotPort;
      } catch (err) {
        if (err instanceof ContractError && err.code === ERROR_CODES.NOT_FOUND) {
          return null;
        }
        throw err;
      }
    },
  };

  async function handleToolCall(
    params: Record<string, unknown>,
    rpcId: string | number | null,
  ): Promise<McpToolCallResult> {
    const toolName = params['name'];
    if (!isCanonicalToolName(toolName)) {
      throw new InvalidParamsError(`未知 MCP 工具：${String(toolName)}`);
    }

    const rawArgs = params['arguments'];

    switch (toolName) {
      case 'overseer_dispatch': {
        const input = validateDispatchInput(rawArgs);
        try {
          const sessionRoot = hasExplicitWorkspace(input)
            ? undefined
            : await roots.resolveUniqueRoot();
          const data = await callSidecar('dispatch', input, { isWrite: true, sessionRoot });
          return buildMcpSuccessResult(data);
        } catch (err) {
          return wrapBusinessError(err);
        }
      }

      case 'overseer_case': {
        const input = validateCaseInput(rawArgs);
        try {
          const isStart = input['action'] === 'start';
          const sessionRoot =
            isStart && !hasExplicitWorkspace(input)
              ? await roots.resolveUniqueRoot()
              : undefined;
          const data = await callSidecar('case', input, { isWrite: true, sessionRoot });
          return buildMcpSuccessResult(data);
        } catch (err) {
          return wrapBusinessError(err);
        }
      }

      case 'overseer_query': {
        const input = validateQueryInput(rawArgs);
        try {
          const data = await callSidecar('query', input, { isWrite: false });
          return buildMcpSuccessResult(data);
        } catch (err) {
          return wrapBusinessError(err);
        }
      }

      case 'overseer_stop': {
        const input = validateStopInput(rawArgs);
        try {
          const data = await callSidecar('stop', input, { isWrite: true });
          return buildMcpSuccessResult(data);
        } catch (err) {
          return wrapBusinessError(err);
        }
      }

      case 'overseer_wait': {
        try {
          const output = await runWaitOrchestrator(rawArgs, {
            backend: waitBackend,
            signalsDir: layout.signalsDir,
            pollFallbackMs: options.waitPollFallbackMs,
          });
          return fitWaitOutputToBudget(output, {
            maxBytes: options.maxWaitRpcBytes,
            rpcId,
          });
        } catch (err) {
          if (err instanceof InvalidParamsError) throw err;
          return wrapBusinessError(err);
        }
      }

      default: {
        // 其余非 W1 工具在 tools/list 规范列出，调用时诚实返回 UNSUPPORTED（13 字段）
        return buildMcpErrorResult(
          buildMcpErrorResultBranch({
            code: ERROR_CODES.UNSUPPORTED,
            message: `工具 ${toolName} 尚未在 Wave 1 开放，将在后续波次接入。`,
            next: 'retry',
            reason: 'tool_not_enabled_in_wave1',
          }),
        );
      }
    }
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

    // 客户端通知消息处理
    if (!hasId) {
      if (req.method === 'notifications/roots/list_changed') {
        roots.invalidate();
      }
      return null;
    }

    try {
      if (req.method === 'initialize') {
        const params = req.params ?? {};
        const clientVersion =
          typeof params['protocolVersion'] === 'string'
            ? params['protocolVersion']
            : DEFAULT_PROTOCOL_VERSION;
        const caps =
          params['capabilities'] && typeof params['capabilities'] === 'object'
            ? (params['capabilities'] as Record<string, unknown>)
            : {};
        const rootsCap = caps['roots'];
        if (rootsCap && typeof rootsCap === 'object' && !Array.isArray(rootsCap)) {
          roots.setCapabilities({
            supported: true,
            listChanged: (rootsCap as Record<string, unknown>)['listChanged'] === true,
          });
        } else {
          roots.setCapabilities({ supported: false, listChanged: false });
        }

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
        // Worker 防递归：命中非空非空白 AGY_OVERSEER_WORKER_ROLE 拦截返回 -32001 / UNSUPPORTED
        if (hasWorkerRoleEnv(env)) {
          const branch = buildMcpErrorResultBranch({
            code: ERROR_CODES.UNSUPPORTED,
            message: 'Worker 子进程禁止递归调用 Overseer MCP 工具。',
            next: 'stop',
            reason: 'worker_recursion_blocked',
          });
          return makeErrorResponse(id, -32001, branch.message, branch);
        }

        const result = await handleToolCall(req.params ?? {}, id);
        return { jsonrpc: '2.0', id, result };
      }

      return makeErrorResponse(id, -32601, `Method not found: ${req.method}`);
    } catch (err) {
      if (err instanceof InvalidParamsError) {
        return makeErrorResponse(id, -32602, err.message, err.details);
      }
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
    roots,
    setClientRequestSender(sender: RootsRequestSender | undefined): void {
      roots.setRequestSender(sender);
    },
    handleMessage,
    ensureSidecar: () => launcher.ensureSidecar(),
  };
}

export interface StdioTransportHandle {
  close(): void;
}

/** 启动基于 stdio 的双向 MCP JSON-RPC 服务（同时兼容 NDJSON 行协议与 Content-Length 帧头，支持服务端发起 roots/list 请求）。 */
export function attachStdioTransport(
  server: Pick<McpServerInstance, 'handleMessage' | 'setClientRequestSender'> | PeerMcpServerInstance,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): StdioTransportHandle {
  let buffer = Buffer.alloc(0);
  let closed = false;
  let lastFramedMode = false;
  let outboundSeq = 0;
  const pendingOutbound = new Map<
    string,
    {
      readonly resolve: (result: unknown) => void;
      readonly reject: (err: Error) => void;
      readonly timer: NodeJS.Timeout;
    }
  >();

  const writeMessage = (payloadObj: unknown, framed: boolean): void => {
    if (closed) return;
    const payload = JSON.stringify(payloadObj);
    if (framed) {
      const byteLength = Buffer.byteLength(payload, 'utf8');
      output.write(`Content-Length: ${byteLength}\r\n\r\n${payload}`);
    } else {
      output.write(`${payload}\n`);
    }
  };

  server.setClientRequestSender((method, params, timeoutMs) => {
    if (closed) {
      return Promise.reject(new Error('stdio transport already closed'));
    }
    outboundSeq += 1;
    const reqId = `ovsr-srv-${outboundSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingOutbound.delete(reqId);
        reject(new Error(`客户端响应 ${method} 超时（${timeoutMs}ms）。`));
      }, timeoutMs);
      timer.unref?.();

      pendingOutbound.set(reqId, { resolve, reject, timer });
      writeMessage(
        {
          jsonrpc: '2.0',
          id: reqId,
          method,
          params,
        },
        lastFramedMode,
      );
    });
  });

  const dispatchPayload = (rawJson: string, framed: boolean): void => {
    lastFramedMode = framed;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      writeMessage(makeErrorResponse(null, -32700, 'Parse error'), framed);
      return;
    }

    // 处理客户端对服务端请求（如 roots/list）的响应
    if (parsed && typeof parsed === 'object' && !('method' in parsed) && 'id' in parsed) {
      const respObj = parsed as { id?: unknown; result?: unknown; error?: { message?: string } };
      const key = String(respObj.id);
      const waiter = pendingOutbound.get(key);
      if (waiter) {
        pendingOutbound.delete(key);
        clearTimeout(waiter.timer);
        if (respObj.error) {
          waiter.reject(new Error(respObj.error.message ?? 'client request failed'));
        } else {
          waiter.resolve(respObj.result);
        }
      }
      return;
    }

    void server.handleMessage(parsed).then((response) => {
      if (response) {
        writeMessage(response, framed);
      }
    });
  };

  const drainBuffer = (): void => {
    while (buffer.length > 0) {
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
      server.setClientRequestSender(undefined);
      for (const [, waiter] of pendingOutbound) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('stdio transport closed'));
      }
      pendingOutbound.clear();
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
  const cliMode = readFlagValue(argv, '--mode');
  if (cliMode === 'peer') {
    const parentRunId = readFlagValue(argv, '--parent-run-id');
    const token = readFlagValue(argv, '--token');
    const portRaw = readFlagValue(argv, '--port');
    const instanceId = readFlagValue(argv, '--instance-id');
    const port = portRaw !== undefined ? Number(portRaw) : NaN;
    if (!parentRunId || !token || !instanceId || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ContractError(
        ERROR_CODES.INVALID_ARGUMENT,
        '--mode=peer 必须提供合法的 --parent-run-id、--token、--port 与 --instance-id 参数。',
      );
    }
    const peerServer = createPeerMcpServer({
      parentRunId,
      token,
      port,
      instanceId,
      profile,
    });
    return attachStdioTransport(peerServer);
  }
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
