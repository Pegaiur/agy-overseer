// 统一假 Codex app-server RPC 模拟器：收拢请求记录、事件/serverRequest 注入、乱序、断线与单飞清理副作用计数。
export const DEFAULT_CODEX_POLICY = Object.freeze({
  sandbox: { type: 'workspaceWrite' },
  approvalPolicy: 'on-request',
  approvalsReviewer: 'auto_review',
});

/**
 * 创建基础假 Codex app-server RPC 连接。
 * 默认 close() 镜像 src/platform/codex-stdio.mjs 的单飞 closing 语义：
 * closeCalls 记录每次调用，teardownCount 与 closeListeners 仅在首次真实收尾时执行 1 次。
 */
export function createFakeCodexConn(onRequest) {
  const eventListeners = new Set();
  const requestListeners = new Set();
  const closeListeners = new Set();
  const sentRequests = [];
  let connected = true;
  let closeCalls = 0;
  let teardownCount = 0;
  let closingPromise = null;

  const io = {
    emit(evMethod, evParams) {
      for (const fn of eventListeners) fn({ method: evMethod, params: evParams });
    },
    async serverRequest(reqMethod, reqParams = {}, id = 9001) {
      for (const fn of requestListeners) {
        const reply = fn({ id, method: reqMethod, params: reqParams });
        if (reply !== undefined) return await Promise.resolve(reply);
      }
      return { error: { code: -32601, message: 'Unsupported server request: ' + reqMethod } };
    },
    disconnect(reason = 'eof') {
      if (!connected) return;
      connected = false;
      for (const fn of closeListeners) fn(reason);
    },
  };

  const conn = {
    sentRequests,
    get closeCalls() {
      return closeCalls;
    },
    get teardownCount() {
      return teardownCount;
    },
    async request(method, params = {}, timeoutMs) {
      sentRequests.push({ method, params, timeoutMs });
      return onRequest(method, params, io);
    },
    notify() {},
    onEvent(fn) {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onRequest(fn) {
      requestListeners.add(fn);
      return () => requestListeners.delete(fn);
    },
    onClose(fn) {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
    isConnected() {
      return connected;
    },
    async close() {
      closeCalls += 1;
      if (closingPromise) return closingPromise;
      closingPromise = (async () => {
        teardownCount += 1;
        if (connected) {
          connected = false;
          for (const fn of closeListeners) fn('closed');
        }
        return { ok: true, exited: true, stopEvidence: null };
      })();
      return closingPromise;
    },
  };

  conn.attachCustomClose = (customClose) => {
    conn.close = () => {
      closeCalls += 1;
      return customClose();
    };
  };

  return conn;
}

/**
 * 构造可覆写 RPC 行为的 Codex 假连接（支持默认握手、乱序事件、延迟、错误注入与自定义 close）。
 */
export function createCodexRpcMock(
  overrides = {},
  {
    threadId = 'thread-test-001',
    turnId = 'turn-test-001',
    cwd = undefined,
    model = undefined,
    reasoningEffort = undefined,
    finalText = 'ok',
    completeTurn = false,
    useDefaults = true,
    delays = {},
    errors = {},
    onUnexpected = null,
    close = null,
    decorate = null,
    policy = DEFAULT_CODEX_POLICY,
  } = {},
) {
  const calls = [];
  // 续聊测试覆写 thread/resume 时禁用新建/列举/改名默认应答，避免意外 RPC 被静默放行。
  const isResumeMock = Object.hasOwn(overrides, 'thread/resume');
  const defaults = {
    initialize: () => ({}),
    ...(isResumeMock
      ? {}
      : {
          'project/list': () => ({ data: [] }),
          'thread/name/set': () => ({}),
          'thread/start': () => ({
            ...policy,
            ...(model !== undefined ? { model } : {}),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            thread: {
              id: threadId,
              ...(cwd !== undefined ? { cwd } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            },
          }),
        }),
    'mcpServerStatus/list': () => ({ data: [] }),
    'thread/read': () => ({
      thread: {
        id: threadId,
        status: 'idle',
        ...(cwd !== undefined ? { cwd } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
      },
    }),
    'turn/start': (_params, io) => {
      if (completeTurn) {
        queueMicrotask(() => {
          io.emit('turn/completed', {
            turnId,
            turn: {
              id: turnId,
              status: 'completed',
              items: finalText ? [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: finalText }] : [],
            },
          });
        });
      }
      return { turn: { id: turnId } };
    },
  };

  let connRef = null;
  const conn = createFakeCodexConn(async (method, params, io) => {
    const timeoutMs = connRef?.sentRequests.at(-1)?.timeoutMs;
    calls.push({ method, params, timeoutMs });
    if (Object.hasOwn(delays, method) && delays[method] > 0) {
      await new Promise((resolve) => setTimeout(resolve, delays[method]));
    }
    if (Object.hasOwn(errors, method)) {
      throw errors[method];
    }
    const hasOverride = Object.hasOwn(overrides, method);
    if (!hasOverride && (!useDefaults || !Object.hasOwn(defaults, method))) {
      if (typeof onUnexpected === 'function') return onUnexpected(method, params, io, calls);
      throw new Error(`unexpected rpc ${method}`);
    }
    const spec = hasOverride ? overrides[method] : defaults[method];
    if (spec instanceof Error) throw spec;
    if (typeof spec === 'function') return spec(params, io, { calls, conn: connRef });
    return spec === undefined ? {} : spec;
  });
  connRef = conn;
  conn.calls = calls;
  if (typeof close === 'function') conn.attachCustomClose(close);
  if (typeof decorate === 'function') decorate(conn);
  return conn;
}
