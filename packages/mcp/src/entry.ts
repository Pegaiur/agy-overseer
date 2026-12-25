// packages/mcp/src/entry.ts — MCP Server 纯库入口（导入零自启、10 规范工具、resources、防递归、双向 roots/list 与 5 态 wait/submit_wait）

import crypto from 'node:crypto';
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
import {
  buildCanonicalToolDefinitions,
  isCanonicalToolName,
} from '@ovsr/protocol/tools';
import {
  IpcClient,
  createRuntimeLayout,
  hasWorkerRoleEnv,
  parsePluginCliPaths,
  parseProfileFlag,
  readCliFlag,
  readWorkersProbeTimeoutMsSync,
  resolveDriverProbeTimeoutMs,
  type RuntimeLayout,
  type RuntimeMode,
  type SidecarRuntimeInfo,
} from '@ovsr/platform';
import {
  ResourceReadInternalError,
  buildBoardResourcesList,
  formatOpenBoardSummaryText,
  readBoardHtmlResource,
  validateBoardDetailInput,
  validateBoardListInput,
  validateOpenBoardInput,
  validateOpenSceneInput,
} from './board-mcp.ts';
import { RootsManager, type RootsRequestSender } from './roots.ts';
import { createPeerMcpServer } from './peer-server.ts';
import { SidecarLauncher } from './sidecar-launcher.ts';
import {
  attachStdioTransport,
  type StdioTransportHandle,
} from './stdio-transport.ts';
import {
  SubmitWaitCancelledError,
  hasExplicitWorkspaceInPayload,
  runSubmitWaitOrchestrator,
  type SubmitWaitBackend,
} from './submit-wait.ts';
import {
  InvalidParamsError,
  buildMcpSuccessResult,
  validateCaseInput,
  validateDispatchInput,
  validateQueryInput,
  validateStopInput,
  wrapBusinessError,
  type McpToolCallResult,
} from './validation.ts';
import { enforceNormalRpcBudget, fitWaitOutputToBudget } from './wait-budget.ts';
import { WaitCancelledError, runWaitOrchestrator, type WaitQueryBackend } from './wait-orchestrator.ts';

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
export const DEFAULT_IPC_PROBE_HEADROOM_MS = 5_000;
export const DEFAULT_IPC_RECONCILE_TIMEOUT_MS = 20_000;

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
  readonly maxNormalRpcBytes?: number;
  readonly actor?: Readonly<Record<string, unknown>>;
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
const META_CONVERSATION_ID_KEYS = [
  'antigravity.google/root_conversation_id',
  'antigravity.google/conversation_id',
  'antigravity.google/parent_conversation_id',
  'conversationId',
] as const;
const META_CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;

function sanitizeMetaConversationId(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || META_CONTROL_CHAR_RE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256 || /\s/.test(trimmed)) return undefined;
  return trimmed;
}

/** 按 Antigravity 实机 _meta 优先级安全提取会话标识，静默忽略未知键并拒绝控制字符与内部空白。 */
export function resolveActorFromParams(
  params: Record<string, unknown>,
  baseActor?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  const meta =
    params['_meta'] && typeof params['_meta'] === 'object' && !Array.isArray(params['_meta'])
      ? (params['_meta'] as Record<string, unknown>)
      : undefined;
  let metaConv: string | undefined;
  if (meta) {
    for (const key of META_CONVERSATION_ID_KEYS) {
      const candidate = sanitizeMetaConversationId(meta[key]);
      if (candidate !== undefined) {
        metaConv = candidate;
        break;
      }
    }
  }
  if (baseActor && metaConv) return { ...baseActor, conversationId: metaConv };
  if (metaConv) return { conversationId: metaConv };
  return baseActor;
}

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

export function resolveIpcTimeoutMs(
  op: string,
  isWrite: boolean,
  timeouts?: McpIpcTimeouts,
  context?: {
    readonly input?: Readonly<Record<string, unknown>>;
    readonly workersConfigPath?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
): number {
  if (op === 'stop') {
    return timeouts?.stopMs ?? DEFAULT_IPC_STOP_TIMEOUT_MS;
  }
  const computeProbeBackedTimeoutMs = (baseMs: number): number => {
    const workersTimeoutMs = readWorkersProbeTimeoutMsSync(context?.workersConfigPath);
    const probeMs = resolveDriverProbeTimeoutMs({
      explicitMs: workersTimeoutMs,
      env: context?.env,
    });
    return Math.max(baseMs, probeMs + DEFAULT_IPC_PROBE_HEADROOM_MS);
  };
  if (isWrite) {
    if (timeouts?.writeMs !== undefined) return timeouts.writeMs;
    return computeProbeBackedTimeoutMs(DEFAULT_IPC_WRITE_TIMEOUT_MS);
  }
  if (timeouts?.defaultMs !== undefined) return timeouts.defaultMs;
  if (op === 'query') {
    const view = context?.input?.['view'];
    if (view === 'projects' && context?.input?.['includeWorkers'] === true) {
      return computeProbeBackedTimeoutMs(DEFAULT_IPC_READ_TIMEOUT_MS);
    }
    if (view === 'reconcile') {
      return Math.max(DEFAULT_IPC_READ_TIMEOUT_MS, DEFAULT_IPC_RECONCILE_TIMEOUT_MS);
    }
  }
  return DEFAULT_IPC_READ_TIMEOUT_MS;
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

  const inFlightAbortControllers = new Map<string | number, AbortController>();

  async function callSidecar(
    op: string,
    input: Record<string, unknown>,
    opts: {
      readonly isWrite: boolean;
      readonly sessionRoot?: string;
      readonly actor?: Readonly<Record<string, unknown>>;
      readonly allowReconnect?: boolean;
      readonly signal?: AbortSignal;
      readonly beforeSendCheck?: () => void;
    },
  ): Promise<unknown> {
    const effectiveRequestId =
      opts.isWrite && (op === 'dispatch' || op === 'case' || op === 'stop')
        ? typeof input['requestId'] === 'string' && input['requestId'].trim().length > 0
          ? input['requestId'].trim()
          : `req-${crypto.randomUUID()}`
        : undefined;
    const effectiveInput =
      effectiveRequestId !== undefined ? { ...input, requestId: effectiveRequestId } : input;
    const timeoutMs = resolveIpcTimeoutMs(op, opts.isWrite, options.ipcTimeouts, {
      input: effectiveInput,
      workersConfigPath: layout.workersConfigPath,
      env,
    });
    const readSignal = !opts.isWrite ? opts.signal : undefined;

    opts.beforeSendCheck?.();

    const runtime = await launcher.ensureSidecar(readSignal);

    // 在真正发出写请求前再次复核外部取消与等待截止线：启动 Sidecar 期间取消或超时均绝不发出派发！
    opts.beforeSendCheck?.();

    const client = new IpcClient({
      host: runtime.host,
      port: runtime.port,
      expectedInstanceId: runtime.instanceId,
      expectedProfile: layout.profile,
      timeoutMs,
      ...(opts.allowReconnect !== false
        ? {
            reconnect: async () => {
              const refreshed = await launcher.ensureSidecar(readSignal);
              return {
                host: refreshed.host,
                port: refreshed.port,
                expectedInstanceId: refreshed.instanceId,
                expectedProfile: layout.profile,
              };
            },
          }
        : {}),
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
        ...(readSignal ? { signal: readSignal } : {}),
        body: {
          op,
          input: effectiveInput,
          ...(opts.sessionRoot ? { sessionRoot: opts.sessionRoot } : {}),
          ...(opts.actor ? { actor: opts.actor } : {}),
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

  function makeWaitBackend(signal?: AbortSignal): WaitQueryBackend {
    return {
      async queryRequest(requestId: string): Promise<RequestSnapshotPort | null> {
        try {
          return (await callSidecar(
            'query',
            { view: 'request', requestId },
            { isWrite: false, signal },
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
            { isWrite: false, signal },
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
            { isWrite: false, signal },
          )) as CaseStatusSnapshotPort;
        } catch (err) {
          if (err instanceof ContractError && err.code === ERROR_CODES.NOT_FOUND) {
            return null;
          }
          throw err;
        }
      },
    };
  }

  async function handleToolCall(
    params: Record<string, unknown>,
    rpcId: string | number | null,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult | null> {
    const toolName = params['name'];
    if (!isCanonicalToolName(toolName)) {
      throw new InvalidParamsError(`未知 MCP 工具：${String(toolName)}`);
    }

    const rawArgs = params['arguments'];
    const normalBudgetOpts = { maxBytes: options.maxNormalRpcBytes, rpcId };
    const actor = resolveActorFromParams(params, options.actor);

    switch (toolName) {
      case 'overseer_dispatch': {
        const input = validateDispatchInput(rawArgs);
        try {
          const sessionRoot = hasExplicitWorkspaceInPayload(input)
            ? undefined
            : await roots.resolveUniqueRoot();
          const data = await callSidecar('dispatch', input, { isWrite: true, sessionRoot, actor });
          return enforceNormalRpcBudget(buildMcpSuccessResult(data), normalBudgetOpts);
        } catch (err) {
          return enforceNormalRpcBudget(wrapBusinessError(err), normalBudgetOpts);
        }
      }

      case 'overseer_case': {
        const input = validateCaseInput(rawArgs);
        try {
          const isStart = input['action'] === 'start';
          const sessionRoot =
            isStart && !hasExplicitWorkspaceInPayload(input)
              ? await roots.resolveUniqueRoot()
              : undefined;
          const data = await callSidecar('case', input, { isWrite: true, sessionRoot, actor });
          return enforceNormalRpcBudget(buildMcpSuccessResult(data), normalBudgetOpts);
        } catch (err) {
          return enforceNormalRpcBudget(wrapBusinessError(err), normalBudgetOpts);
        }
      }

      case 'overseer_query': {
        const input = validateQueryInput(rawArgs);
        try {
          const data = await callSidecar('query', input, { isWrite: false, signal });
          return enforceNormalRpcBudget(buildMcpSuccessResult(data), normalBudgetOpts);
        } catch (err) {
          if (signal?.aborted && err instanceof ContractError && err.reason === 'aborted') {
            return null;
          }
          return enforceNormalRpcBudget(wrapBusinessError(err), normalBudgetOpts);
        }
      }

      case 'overseer_stop': {
        const input = validateStopInput(rawArgs);
        try {
          const data = await callSidecar('stop', input, { isWrite: true });
          return enforceNormalRpcBudget(buildMcpSuccessResult(data), normalBudgetOpts);
        } catch (err) {
          return enforceNormalRpcBudget(wrapBusinessError(err), normalBudgetOpts);
        }
      }

      case 'overseer_wait': {
        try {
          const output = await runWaitOrchestrator(rawArgs, {
            backend: makeWaitBackend(signal),
            signalsDir: layout.signalsDir,
            pollFallbackMs: options.waitPollFallbackMs,
            signal,
          });
          return fitWaitOutputToBudget(output, {
            maxBytes: options.maxWaitRpcBytes,
            rpcId,
          });
        } catch (err) {
          if (err instanceof WaitCancelledError) return null;
          if (err instanceof InvalidParamsError) throw err;
          return wrapBusinessError(err);
        }
      }

      case 'overseer_submit_wait': {
        const submitWaitBackend: SubmitWaitBackend = {
          ...makeWaitBackend(signal),
          async submitWrite(op, payload, sessionRoot, beforeSendCheck) {
            // submit_wait 严格单次提交：透传本轮 actor、禁用自动重连重投、写前复检取消与等待截止线
            const data = await callSidecar(op, payload, {
              isWrite: true,
              sessionRoot,
              actor,
              allowReconnect: false,
              beforeSendCheck,
            });
            return (data && typeof data === 'object' ? data : {}) as Readonly<Record<string, unknown>>;
          },
          resolveUniqueRoot: () => roots.resolveUniqueRoot(),
        };
        try {
          const { output, submittedRequestId } = await runSubmitWaitOrchestrator(rawArgs, {
            backend: submitWaitBackend,
            signalsDir: layout.signalsDir,
            pollFallbackMs: options.waitPollFallbackMs,
            signal,
          });
          // 严禁被外层普通 512 KiB 门禁覆盖 Step 4 保底回执！
          return fitWaitOutputToBudget(output, {
            maxBytes: options.maxWaitRpcBytes,
            rpcId,
            submittedRequestId,
          });
        } catch (err) {
          if (err instanceof SubmitWaitCancelledError) {
            return null;
          }
          if (err instanceof InvalidParamsError) throw err;
          return wrapBusinessError(err);
        }
      }

      case 'overseer_open_board': {
        const input = validateOpenBoardInput(rawArgs);
        try {
          const sessionRoot = await roots.resolveUniqueRoot().catch(() => undefined);
          const data = await callSidecar('open_board', input, { isWrite: false, sessionRoot, actor, signal });
          const structuredContent = { ok: true as const, data };
          const result: McpToolCallResult = {
            structuredContent,
            content: [{ type: 'text', text: formatOpenBoardSummaryText(data) }],
          };
          return enforceNormalRpcBudget(result, normalBudgetOpts);
        } catch (err) {
          return enforceNormalRpcBudget(wrapBusinessError(err), normalBudgetOpts);
        }
      }

      case 'overseer_board_list': {
        const input = validateBoardListInput(rawArgs);
        try {
          const data = await callSidecar('board_list', input, { isWrite: false, actor, signal });
          return enforceNormalRpcBudget(buildMcpSuccessResult(data), normalBudgetOpts);
        } catch (err) {
          return enforceNormalRpcBudget(wrapBusinessError(err), normalBudgetOpts);
        }
      }

      case 'overseer_board_detail': {
        const input = validateBoardDetailInput(rawArgs);
        try {
          const data = await callSidecar('board_detail', input, { isWrite: false, signal });
          return enforceNormalRpcBudget(buildMcpSuccessResult(data), normalBudgetOpts);
        } catch (err) {
          return enforceNormalRpcBudget(wrapBusinessError(err), normalBudgetOpts);
        }
      }

      case 'overseer_open_scene': {
        const input = validateOpenSceneInput(rawArgs);
        try {
          const data = await callSidecar('open_scene', input, { isWrite: true });
          return enforceNormalRpcBudget(buildMcpSuccessResult(data), normalBudgetOpts);
        } catch (err) {
          return enforceNormalRpcBudget(wrapBusinessError(err), normalBudgetOpts);
        }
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
      } else if (req.method === 'notifications/cancelled') {
        const cancelId = req.params?.['requestId'];
        if (typeof cancelId === 'string' || typeof cancelId === 'number') {
          inFlightAbortControllers.get(cancelId)?.abort();
        }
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
              resources: {},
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
            tools: buildCanonicalToolDefinitions(layout.profile),
          },
        };
      }

      if (req.method === 'resources/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: buildBoardResourcesList(layout),
        };
      }

      if (req.method === 'resources/read') {
        const uri = req.params?.['uri'];
        return {
          jsonrpc: '2.0',
          id,
          result: readBoardHtmlResource(layout, uri),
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

        const abortKey = typeof id === 'string' || typeof id === 'number' ? id : null;
        const controller = abortKey !== null ? new AbortController() : undefined;
        if (abortKey !== null && controller) {
          inFlightAbortControllers.set(abortKey, controller);
        }
        try {
          const result = await handleToolCall(req.params ?? {}, id, controller?.signal);
          if (result === null) {
            return null;
          }
          return { jsonrpc: '2.0', id, result };
        } finally {
          if (abortKey !== null) {
            inFlightAbortControllers.delete(abortKey);
          }
        }
      }

      return makeErrorResponse(id, -32601, `Method not found: ${req.method}`);
    } catch (err) {
      if (err instanceof InvalidParamsError) {
        return makeErrorResponse(id, -32602, err.message, err.details);
      }
      if (err instanceof ResourceReadInternalError) {
        return makeErrorResponse(id, -32603, err.message);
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

export { attachStdioTransport, type StdioTransportHandle } from './stdio-transport.ts';

export function runMcpCli(
  argv: readonly string[],
  defaults: {
    readonly profile?: PluginProfile;
    readonly mode?: RuntimeMode;
    readonly rootDir?: string;
  } = {},
): StdioTransportHandle {
  const profile = parseProfileFlag(argv, defaults.profile ?? 'next');
  const cliMode = readCliFlag(argv, '--mode');
  if (cliMode === 'peer') {
    const parentRunId = readCliFlag(argv, '--parent-run-id');
    const token = readCliFlag(argv, '--token');
    const portRaw = readCliFlag(argv, '--port');
    const instanceId = readCliFlag(argv, '--instance-id');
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
  const { pluginRoot, pluginData } = parsePluginCliPaths(argv);
  const sidecarEntryPath = readCliFlag(argv, '--sidecar-entry');
  const server = createMcpServer({
    profile,
    mode: defaults.mode,
    rootDir: pluginRoot ?? defaults.rootDir,
    pluginDataDir: pluginData,
    sidecarEntryPath,
  });
  return attachStdioTransport(server);
}
