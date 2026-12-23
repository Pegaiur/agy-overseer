// packages/mcp/src/peer-server.ts — 轮内 peer-mcp 单工具服务端（--mode=peer，仅暴露 ask_peer，直连 /v1/peer-ask 绝不自启 Sidecar）

import {
  ContractError,
  ERROR_CODES,
  OVERSEER_VERSION,
  buildMcpErrorResultBranch,
  type PluginProfile,
} from '@ovsr/protocol';
import { IpcClient } from '@ovsr/platform';
import type { JsonRpcRequest, JsonRpcResponse } from './entry.ts';
import type { RootsRequestSender } from './roots.ts';
import {
  InvalidParamsError,
  assertClosedKeys,
  assertPlainObject,
  buildMcpErrorResult,
  buildMcpSuccessResult,
  wrapBusinessError,
  type McpToolCallResult,
} from './validation.ts';

export const PEER_MCP_HTTP_TIMEOUT_MS = 95_000;
const PEER_ASK_KEYS = new Set(['to', 'question', 'refs']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';

export interface PeerMcpServerOptions {
  readonly parentRunId: string;
  readonly token: string;
  readonly host?: string;
  readonly port: number;
  readonly instanceId: string;
  readonly profile: PluginProfile;
  readonly httpTimeoutMs?: number;
}

export interface PeerMcpServerInstance {
  setClientRequestSender(sender: RootsRequestSender | undefined): void;
  handleMessage(message: unknown): Promise<JsonRpcResponse | null>;
}

const ASK_PEER_TOOL_DEFINITION = Object.freeze({
  name: 'ask_peer',
  description: '在当前回合内向白名单同伴成员发起只读问询并等待答复。',
  inputSchema: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      to: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 64,
        description: '目标同伴成员 ID（须在 canAsk 白名单内）。',
      }),
      question: Object.freeze({
        type: 'string',
        minLength: 1,
        maxLength: 4000,
        description: '向同伴提出的具体只读问询内容（1–4000 字符）。',
      }),
      refs: Object.freeze({
        type: 'array',
        maxItems: 16,
        items: Object.freeze({ type: 'string', minLength: 1, maxLength: 512 }),
        description: '可选的相关文件路径或符号引用列表（最多 16 项，每项最多 512 字符）。',
      }),
    }),
    required: Object.freeze(['to', 'question']),
    additionalProperties: false,
  }),
});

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

function validateAskPeerArgs(raw: unknown): {
  readonly to: string;
  readonly question: string;
  readonly refs?: readonly string[];
} {
  const obj = assertPlainObject(raw, 'ask_peer');
  assertClosedKeys(obj, PEER_ASK_KEYS, 'ask_peer');

  const rawTo = obj['to'];
  if (typeof rawTo !== 'string' || rawTo.trim().length === 0 || rawTo.trim().length > 64) {
    throw new InvalidParamsError('ask_peer.to 必须为 1–64 字符的非空字符串。');
  }
  const to = rawTo.trim();

  const rawQuestion = obj['question'];
  if (
    typeof rawQuestion !== 'string' ||
    rawQuestion.trim().length < 1 ||
    rawQuestion.length > 4000
  ) {
    throw new InvalidParamsError('ask_peer.question 必须为 1–4000 字符的非空字符串。');
  }

  let refs: string[] | undefined;
  if (obj['refs'] !== undefined) {
    if (!Array.isArray(obj['refs']) || obj['refs'].length > 16) {
      throw new InvalidParamsError('ask_peer.refs 必须为最多 16 项的字符串数组。');
    }
    refs = [];
    for (const item of obj['refs']) {
      if (typeof item !== 'string' || item.length === 0 || item.length > 512) {
        throw new InvalidParamsError('ask_peer.refs 每项必须为 1–512 字符的非空字符串。');
      }
      refs.push(item);
    }
  }

  return {
    to,
    question: rawQuestion,
    ...(refs && refs.length > 0 ? { refs } : {}),
  };
}

function parsePeerAskError(body: unknown): ContractError {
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
      : '轮内同伴问询失败。';
  const reason = typeof errObj['reason'] === 'string' ? errObj['reason'] : undefined;
  const details =
    errObj['details'] && typeof errObj['details'] === 'object' && !Array.isArray(errObj['details'])
      ? (errObj['details'] as Record<string, unknown>)
      : undefined;
  return new ContractError(code, message, { reason, details });
}

/**
 * 创建轮内 peer-mcp 单工具服务端：
 * - 仅暴露 ask_peer 单工具；
 * - 直连既有 Sidecar 的 POST /v1/peer-ask，绝不自行拉起 Sidecar、绝不重连重试。
 */
export function createPeerMcpServer(options: PeerMcpServerOptions): PeerMcpServerInstance {
  const host = options.host ?? '127.0.0.1';
  const httpTimeoutMs = options.httpTimeoutMs ?? PEER_MCP_HTTP_TIMEOUT_MS;

  const client = new IpcClient({
    host,
    port: options.port,
    expectedInstanceId: options.instanceId,
    expectedProfile: options.profile,
    timeoutMs: httpTimeoutMs,
    // 严格不传 reconnect：绝不自行拉起或重连 Sidecar
  });

  async function callAskPeer(rawArgs: unknown): Promise<McpToolCallResult> {
    const validated = validateAskPeerArgs(rawArgs);
    try {
      const res = await client.request<{
        readonly ok: boolean;
        readonly data?: unknown;
        readonly error?: unknown;
      }>({
        method: 'POST',
        path: '/v1/peer-ask',
        isWrite: true,
        timeoutMs: httpTimeoutMs,
        body: {
          parentRunId: options.parentRunId,
          token: options.token,
          to: validated.to,
          question: validated.question,
          ...(validated.refs ? { refs: validated.refs } : {}),
        },
      });
      if (res.statusCode >= 200 && res.statusCode < 300 && res.body.ok === true) {
        return buildMcpSuccessResult(res.body.data);
      }
      throw parsePeerAskError(res.body);
    } catch (err) {
      if (err instanceof ContractError && err.code === ERROR_CODES.WRITE_UNCERTAIN) {
        return buildMcpErrorResult(
          buildMcpErrorResultBranch({
            code: ERROR_CODES.INTERNAL_ERROR,
            message: err.message,
            next: 'retry',
            reason: 'PEER_TIMEOUT',
          }),
        );
      }
      return wrapBusinessError(err);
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
    if (!hasId) return null;

    try {
      if (req.method === 'initialize') {
        const params = req.params ?? {};
        const clientVersion =
          typeof params['protocolVersion'] === 'string'
            ? params['protocolVersion']
            : DEFAULT_PROTOCOL_VERSION;
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: {
              name: 'ovsr-peer',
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
            tools: [ASK_PEER_TOOL_DEFINITION],
          },
        };
      }

      if (req.method === 'tools/call') {
        const params = req.params ?? {};
        if (params['name'] !== 'ask_peer') {
          throw new InvalidParamsError(`ovsr-peer 仅暴露单工具 ask_peer，拒绝调用：${String(params['name'])}`);
        }
        const result = await callAskPeer(params['arguments']);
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
          reason: err.reason,
          details: err.details,
        });
      }
      return makeErrorResponse(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }

  return {
    setClientRequestSender(): void {
      // peer-mcp 无需反向 roots/list
    },
    handleMessage,
  };
}
