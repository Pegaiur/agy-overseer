// 统一内存 MCP 测试底座：封装 initialize、工具调用、资源读取、内存 stdio 帧收发与 t.after() 自动清理。
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { createMcpServer } from '../../../src/mcp/server.mjs';

export const DEFAULT_TEST_HOST = {
  pluginRoot: 'C:\\plugin',
  pluginData: 'C:\\data',
  hasPluginData: true,
  isWorkerEnv: false,
};

export function makeTestHost(overrides = {}) {
  return { ...DEFAULT_TEST_HOST, ...overrides };
}

export function makeInitReq(
  id = 1,
  { withAgyUi = true, withMcpUi = true, roots = undefined, clientInfo = undefined } = {},
) {
  const extensions = {
    ...(withAgyUi ? { 'com.google.antigravity/ui': { supported: true } } : {}),
    ...(withMcpUi ? { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } : {}),
  };
  const capabilities = {
    ...(roots !== undefined ? { roots } : {}),
    ...(Object.keys(extensions).length > 0 ? { extensions } : {}),
  };
  return {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: '2025-11-25',
      capabilities,
      ...(clientInfo ? { clientInfo } : {}),
    },
  };
}

/**
 * 将 MCP Server 挂载至内存 PassThrough stdio 流，提供 send / waitFrame / allFrames 与幂等 close。
 * 若传入 t，则自动在 t.after() 中关闭传输与 readline 并拒绝挂起等待器。
 */
export function attachMcpStdio(t, server, { onFrame = null } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = readline.createInterface({ input: output, crlfDelay: Infinity });
  const inboundFrames = [];
  const allFrames = [];
  const waiters = [];
  let closed = false;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    allFrames.push(msg);
    if (typeof onFrame === 'function') {
      onFrame(msg);
    }
    const idx = waiters.findIndex((w) => w.match(msg));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      w.resolve(msg);
    } else {
      inboundFrames.push(msg);
    }
  });

  const transport = server.attachStdio({ input, output });

  const send = (msg) => input.write(`${JSON.stringify(msg)}\n`);

  const waitFrame = (match, timeoutMs = 2000) => {
    const hitIdx = inboundFrames.findIndex(match);
    if (hitIdx >= 0) {
      return Promise.resolve(inboundFrames.splice(hitIdx, 1)[0]);
    }
    if (closed) {
      return Promise.reject(new Error('MCP stdio harness 已关闭'));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        match,
        resolve: (frame) => {
          clearTimeout(timer);
          resolve(frame);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        const i = waiters.indexOf(entry);
        if (i >= 0) waiters.splice(i, 1);
        reject(new Error('等待 MCP stdio 帧超时'));
      }, timeoutMs);
      waiters.push(entry);
    });
  };

  const close = () => {
    if (closed) return;
    closed = true;
    const pending = waiters.splice(0, waiters.length);
    for (const w of pending) {
      w.reject(new Error('MCP stdio harness 已关闭'));
    }
    try { rl.close(); } catch {}
    try { transport.close(); } catch {}
  };

  if (t && typeof t.after === 'function') {
    t.after(close);
  }

  return { input, output, transport, allFrames, send, waitFrame, close };
}

/**
 * 创建统一内存 MCP Server 测试夹具，自动完成可选 initialize 并在 t.after() 内幂等关闭。
 */
export async function createMcpHarness(
  t,
  {
    host = DEFAULT_TEST_HOST,
    principal = { subject: 'desktop:conv-1', conversationId: 'conv-1' },
    resolvePrincipal = async () => principal,
    ipc,
    readBoard = async () => '<html></html>',
    waitHub = undefined,
    init = true,
    initOpts = undefined,
    ...rest
  } = {},
) {
  const server = createMcpServer({
    host,
    resolvePrincipal,
    ipc,
    readBoard,
    ...(waitHub !== undefined ? { waitHub } : {}),
    ...rest,
  });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try { server.close(); } catch {}
  };
  if (t && typeof t.after === 'function') {
    t.after(close);
  }

  let nextId = init ? 2 : 1;
  const takeId = (id) => (id !== undefined ? id : nextId++);

  const initResponse = init ? await server.handleMessage(makeInitReq(1, initOpts)) : null;

  return {
    server,
    initResponse,
    handleMessage: (msg, opts) => server.handleMessage(msg, opts),
    listTools: (id) => server.handleMessage({ jsonrpc: '2.0', id: takeId(id), method: 'tools/list', params: {} }),
    listResources: (id) => server.handleMessage({ jsonrpc: '2.0', id: takeId(id), method: 'resources/list', params: {} }),
    readResource: (uri, id) => server.handleMessage({ jsonrpc: '2.0', id: takeId(id), method: 'resources/read', params: { uri } }),
    callTool: (name, args = {}, { id, meta, signal } = {}) => server.handleMessage(
      {
        jsonrpc: '2.0',
        id: takeId(id),
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          ...(meta !== undefined ? { _meta: meta } : {}),
        },
      },
      signal ? { signal } : undefined,
    ),
    attachStdio: (opts) => attachMcpStdio(t, server, opts),
    close,
  };
}
