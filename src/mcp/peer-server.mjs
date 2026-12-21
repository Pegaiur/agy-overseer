// 极简单工具 stdio JSON-RPC MCP 服务（仅依赖 node:* 与 src/shared/*）：
// 仅暴露 ask_peer({ to, question, refs? })，直接 POST http://127.0.0.1:<port>/v1/peer-ask；
// 绝不自启 Sidecar、绝不暴露任何主持工具、绝不读取外部环境中的主持凭证。
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import {
  OVERSEER_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  isPlainObject,
} from '../shared/primitives.mjs';

const DEFAULT_REQUEST_TIMEOUT_MS = 95_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export const PEER_ASK_TOOL_DEF = Object.freeze({
  name: 'ask_peer',
  description: '向本委托名册内预授权的同伴成员发起深度为 1 的轮内只读求助问答，返回对方原始答复。',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['to', 'question'],
    properties: {
      to: { type: 'string', minLength: 1, maxLength: 64, description: '目标同伴成员 ID（须在 canAsk 授权范围内）。' },
      question: { type: 'string', minLength: 1, maxLength: 4000, description: '需要向对方求助的具体问题。' },
      refs: {
        type: 'array',
        maxItems: 16,
        items: { type: 'string', minLength: 1, maxLength: 512 },
        description: '可选允许引用的帖 ID 或上下文标识列表。',
      },
    },
  },
});

function readFlagValue(argv, index, flagName) {
  const arg = argv[index];
  if (arg === flagName) {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      return { matched: true, value: '', consumed: 1 };
    }
    return { matched: true, value: next, consumed: 2 };
  }
  const prefix = `${flagName}=`;
  if (arg.startsWith(prefix)) {
    return { matched: true, value: arg.slice(prefix.length), consumed: 1 };
  }
  return { matched: false, value: null, consumed: 0 };
}

const STRICT_PORT_RE = /^[1-9][0-9]*$/;

const STRICT_TIMEOUT_RE = /^[1-9][0-9]*$/;

function parseSafePort(raw) {
  if (typeof raw !== 'string' || !STRICT_PORT_RE.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : null;
}

function parseSafeTimeoutMs(raw) {
  if (typeof raw !== 'string' || !STRICT_TIMEOUT_RE.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 600_000 ? parsed : null;
}

function parseSafePeerTokenOrId(raw, maxLen) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || /\s/.test(trimmed) || CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function parsePeerArgs(argv = process.argv.slice(2), { allowShortFlags = false } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  let requested = false;
  let port = null;
  let instanceId = null;
  let runId = null;
  let peerToken = null;
  let timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;

  const portFlags = allowShortFlags ? ['--port', '--peer-port'] : ['--peer-port'];
  const instFlags = allowShortFlags ? ['--instance-id', '--peer-instance-id'] : ['--peer-instance-id'];
  const runFlags = allowShortFlags ? ['--run-id', '--peer-run-id'] : ['--peer-run-id'];

  const matchAnyFlag = (index, flagNames) => {
    for (const flagName of flagNames) {
      const hit = readFlagValue(args, index, flagName);
      if (hit.matched) return hit;
    }
    return null;
  };

  for (let i = 0; i < args.length;) {
    const arg = args[i];
    if (typeof arg !== 'string') {
      i += 1;
      continue;
    }
    if (arg === '--mode=peer') {
      requested = true;
      i += 1;
      continue;
    }
    if (arg === '--mode') {
      if (args[i + 1] === 'peer') {
        requested = true;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    const portHit = matchAnyFlag(i, portFlags);
    if (portHit) {
      port = parseSafePort(portHit.value);
      i += portHit.consumed;
      continue;
    }
    const instHit = matchAnyFlag(i, instFlags);
    if (instHit) {
      instanceId = parseSafePeerTokenOrId(instHit.value, 256);
      i += instHit.consumed;
      continue;
    }
    const runHit = matchAnyFlag(i, runFlags);
    if (runHit) {
      runId = parseSafePeerTokenOrId(runHit.value, 256);
      i += runHit.consumed;
      continue;
    }
    const tokFlag = readFlagValue(args, i, '--peer-token');
    if (tokFlag.matched) {
      peerToken = parseSafePeerTokenOrId(tokFlag.value, 512);
      i += tokFlag.consumed;
      continue;
    }
    const timeoutFlag = readFlagValue(args, i, '--timeout-ms');
    if (timeoutFlag.matched) {
      timeoutMs = parseSafeTimeoutMs(timeoutFlag.value);
      i += timeoutFlag.consumed;
      continue;
    }
    i += 1;
  }

  return { requested, port, instanceId, runId, peerToken, timeoutMs };
}

/**
 * 严格解析 run-mcp.mjs --mode=peer 入口分流参数：
 * 仅当显式传入 --mode=peer（或 --mode peer）且完整提供
 * --peer-run-id / --peer-token / --peer-port / --peer-instance-id 时 valid 为 true；
 * 绝不回退至 --run-id / --port / --instance-id 或环境变量。
 */
export function parseStrictPeerModeArgs(argv = process.argv.slice(2)) {
  const { requested, port, instanceId, runId, peerToken, timeoutMs } = parsePeerArgs(argv, {
    allowShortFlags: false,
  });
  const missing = [];
  if (!runId) missing.push('--peer-run-id');
  if (!peerToken) missing.push('--peer-token');
  if (!port) missing.push('--peer-port');
  if (!instanceId) missing.push('--peer-instance-id');
  if (timeoutMs === null) missing.push('--timeout-ms');

  return {
    requested,
    valid: requested && missing.length === 0,
    port,
    instanceId,
    runId,
    peerToken,
    timeoutMs,
    missing,
  };
}

/**
 * 解析 peer-server 启动参数（仅读取显式注入的命令行参数，不扫描宿主环境变量凭证）。
 * 兼容直启脚本使用的 --port/--instance-id/--run-id 与 run-mcp.mjs 使用的 --peer-* 参数。
 */
export function parsePeerServerArgs(argv = process.argv.slice(2)) {
  const { port, instanceId, runId, peerToken, timeoutMs } = parsePeerArgs(argv, {
    allowShortFlags: true,
  });

  if (timeoutMs === null) {
    const err = new Error('peer-mcp 参数 --timeout-ms 非法或越界（须为 100..600000 之间的正整数）。');
    err.code = 'PEER_CONFIG_INVALID';
    throw err;
  }

  return { port, instanceId, runId, peerToken, timeoutMs };
}

function validateAskPeerArgs(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return { ok: false, message: 'ask_peer 参数必须是 JSON 对象。' };
  }
  const allowed = new Set(['to', 'question', 'refs']);
  for (const key of Object.keys(rawArgs)) {
    if (!allowed.has(key)) {
      return { ok: false, message: `ask_peer 包含未授权字段：${key}` };
    }
  }
  if (typeof rawArgs.to !== 'string') {
    return { ok: false, message: 'ask_peer.to 必须为非空字符串。' };
  }
  const to = rawArgs.to.trim();
  if (!to || to.length > 64 || to !== rawArgs.to || /\s/.test(rawArgs.to) || CONTROL_CHAR_RE.test(rawArgs.to)) {
    return { ok: false, message: 'ask_peer.to 格式非法。' };
  }
  if (typeof rawArgs.question !== 'string' || rawArgs.question.includes('\0')) {
    return { ok: false, message: 'ask_peer.question 必须为字符串。' };
  }
  const question = rawArgs.question.trim();
  if (!question || question.length > 4000) {
    return { ok: false, message: 'ask_peer.question 长度必须在 1..4000 字符之间。' };
  }
  let refs = [];
  if (rawArgs.refs !== undefined) {
    if (!Array.isArray(rawArgs.refs) || rawArgs.refs.length > 16) {
      return { ok: false, message: 'ask_peer.refs 必须为至多 16 项字符串数组。' };
    }
    refs = [];
    for (let i = 0; i < rawArgs.refs.length; i += 1) {
      const item = rawArgs.refs[i];
      if (typeof item !== 'string' || item.includes('\0') || CONTROL_CHAR_RE.test(item)) {
        return { ok: false, message: `ask_peer.refs[${i}] 格式非法。` };
      }
      const trimmed = item.trim();
      if (!trimmed || trimmed.length > 512) {
        return { ok: false, message: `ask_peer.refs[${i}] 长度必须在 1..512 字符之间。` };
      }
      refs.push(trimmed);
    }
  }
  return { ok: true, value: { to, question, refs } };
}

function postPeerAskLoopback({ port, body, timeoutMs, signal = null, onRequest = null }) {
  return new Promise((resolve) => {
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
      resolve({
        ok: false,
        error: { code: 'PEER_CONFIG_INVALID', message: '缺少有效的 Sidecar loopback 端口配置。' },
      });
      return;
    }
    if (signal?.aborted) {
      resolve({
        ok: false,
        error: { code: 'PEER_CANCELLED', message: '轮内 ask_peer 请求已取消。' },
      });
      return;
    }

    const encoded = Buffer.from(JSON.stringify(body), 'utf8');
    let settled = false;
    let onAbort = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
      resolve(payload);
    };

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/v1/peer-ask',
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'content-length': encoded.byteLength,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (chunk) => {
          bytes += chunk.length;
          if (bytes > MAX_RESPONSE_BYTES) {
            req.destroy();
            finish({
              ok: false,
              error: { code: 'TOO_LARGE', message: 'Sidecar /v1/peer-ask 响应超出上限。' },
            });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const parsed = JSON.parse(text);
            if (isPlainObject(parsed)) {
              finish(parsed);
              return;
            }
          } catch {}
          finish({
            ok: false,
            error: {
              code: 'INVALID_RESPONSE',
              message: `Sidecar /v1/peer-ask 返回非 JSON 响应（HTTP ${res.statusCode ?? 0}）。`,
            },
          });
        });
        res.on('error', (err) => {
          finish({
            ok: false,
            error: {
              code: 'SIDECAR_OFFLINE',
              message: `读取 Sidecar /v1/peer-ask 响应失败：${err?.message || 'unknown'}`,
            },
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish({
        ok: false,
        error: { code: 'PEER_TIMEOUT', message: `轮内 ask_peer HTTP 请求超时（${timeoutMs}ms）。` },
      });
    });

    req.on('error', (err) => {
      finish({
        ok: false,
        error: {
          code: 'SIDECAR_OFFLINE',
          message: `连接 Sidecar /v1/peer-ask 失败（不自启 Sidecar）：${err?.code || err?.message || 'unknown'}`,
        },
      });
    });

    onAbort = () => {
      try { req.destroy(); } catch {}
      finish({
        ok: false,
        error: { code: 'PEER_CANCELLED', message: '轮内 ask_peer 请求已取消。' },
      });
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    try { onRequest?.(req); } catch {}
    if (signal?.aborted) {
      onAbort();
      return;
    }

    req.write(encoded);
    req.end();
  });
}

function makeToolResult(payload) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: payload?.ok !== true,
  };
}

/**
 * 创建单工具 stdio JSON-RPC peer-mcp 服务（供 CLI 入口与单元测试直接复用）。
 */
export function createPeerMcpServer({
  port,
  instanceId,
  runId,
  peerToken,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  input = process.stdin,
  output = process.stdout,
  httpPost = postPeerAskLoopback,
} = {}) {
  let rl = null;
  let closed = false;
  // 按 JSON-RPC id 跟踪在途 /v1/peer-ask HTTP 请求，支持单条取消与关停即刻中止
  const inFlightById = new Map();

  function abortInFlightById(reqId) {
    if (reqId === undefined || reqId === null || !inFlightById.has(reqId)) return;
    const entry = inFlightById.get(reqId);
    inFlightById.delete(reqId);
    entry.cancelled = true;
    try { entry.abort(); } catch {}
  }

  function abortAllInFlight() {
    const entries = Array.from(inFlightById.values());
    inFlightById.clear();
    for (const entry of entries) {
      entry.cancelled = true;
      try { entry.abort(); } catch {}
    }
  }

  function send(msg) {
    if (closed || !output || output.destroyed || output.writableEnded) return;
    output.write(`${JSON.stringify(msg)}\n`);
  }

  function sendResult(id, result) {
    send({ jsonrpc: '2.0', id, result });
  }

  function sendError(id, code, message) {
    send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  async function handleRequest(msg) {
    if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && msg.id !== undefined) {
        sendError(msg.id, -32600, 'Invalid Request');
      }
      return;
    }

    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    if (method === 'notifications/initialized') {
      return;
    }
    if (method === 'notifications/cancelled') {
      abortInFlightById(params?.requestId);
      return;
    }

    if (!isNotification && inFlightById.has(id)) {
      sendError(id, -32600, '重复的在途 JSON-RPC 请求 ID，已拒绝以防脱离取消管理。');
      return;
    }

    if (method === 'initialize') {
      if (isNotification) return;
      const clientVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)
        ? clientVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: {
          name: 'ovsr-peer',
          version: OVERSEER_VERSION,
        },
      });
      return;
    }

    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }

    if (method === 'tools/list') {
      if (!isNotification) {
        sendResult(id, { tools: [PEER_ASK_TOOL_DEF] });
      }
      return;
    }

    if (method === 'tools/call') {
      if (isNotification) return;
      const toolName = params?.name;
      if (toolName !== 'ask_peer') {
        sendResult(
          id,
          makeToolResult({
            ok: false,
            error: {
              code: 'UNSUPPORTED_TOOL',
              message: `peer-mcp 仅暴露 ask_peer 工具，已拒绝：${String(toolName)}`,
            },
          }),
        );
        return;
      }

      const checked = validateAskPeerArgs(params?.arguments);
      if (!checked.ok) {
        sendResult(
          id,
          makeToolResult({
            ok: false,
            error: { code: 'INVALID_INPUT', message: checked.message },
          }),
        );
        return;
      }

      if (!instanceId || !runId || !peerToken || !Number.isSafeInteger(port) || port < 1) {
        sendResult(
          id,
          makeToolResult({
            ok: false,
            error: {
              code: 'PEER_CONFIG_INVALID',
              message: 'peer-mcp 缺少必需的 port / instanceId / runId / peerToken 配置。',
            },
          }),
        );
        return;
      }

      if (closed) return;
      const controller = new AbortController();
      let activeReq = null;
      const inFlightEntry = {
        cancelled: false,
        abort() {
          try { controller.abort(); } catch {}
          try { activeReq?.destroy(); } catch {}
        },
      };
      inFlightById.set(id, inFlightEntry);
      let payload;
      try {
        payload = await httpPost({
          port,
          timeoutMs,
          signal: controller.signal,
          onRequest: (req) => {
            activeReq = req;
            if (inFlightEntry.cancelled || closed) {
              try { req.destroy(); } catch {}
            }
          },
          body: {
            instanceId,
            runId,
            peerToken,
            to: checked.value.to,
            question: checked.value.question,
            refs: checked.value.refs,
          },
        });
      } finally {
        if (inFlightById.get(id) === inFlightEntry) {
          inFlightById.delete(id);
        }
      }
      if (inFlightEntry.cancelled || closed) return;
      sendResult(id, makeToolResult(payload));
      return;
    }

    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  }

  function start() {
    rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        sendError(null, -32700, 'Parse error');
        return;
      }
      void handleRequest(parsed).catch((err) => {
        if (parsed?.id !== undefined && parsed?.id !== null) {
          sendError(parsed.id, -32603, err?.message || 'Internal error');
        }
      });
    });
    rl.on('close', () => {
      closed = true;
      abortAllInFlight();
    });
  }

  function close() {
    closed = true;
    abortAllInFlight();
    try { rl?.close(); } catch {}
    rl = null;
  }

  return { start, close, handleRequest };
}

function isMainModule() {
  try {
    if (!process.argv[1]) return false;
    // 仅允许直启 peer-server.mjs 时自启，防止被 esbuild 打包进 run-mcp.mjs 后误触发双服务
    return (
      path.basename(process.argv[1]).toLowerCase() === 'peer-server.mjs' &&
      import.meta.url === pathToFileURL(process.argv[1]).href
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const cfg = parsePeerServerArgs(process.argv.slice(2));
  const server = createPeerMcpServer(cfg);
  server.start();
}
