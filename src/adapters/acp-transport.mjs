// 公共 ACP JSON-RPC 传输层：背压安全帧收发、请求 ID 关联、超时、乱序回包与断连清理、文本/工具流归并及无头权限控制。
import readline from 'node:readline';
import { isPlainObject } from '../shared/primitives.mjs';

export const MAX_TOOL_EVENTS = 64;

/**
 * 截取最近 MAX_TOOL_EVENTS 条工具事件快照。
 */
export function snapshotToolEvents(records) {
  return (records || []).slice(-MAX_TOOL_EVENTS).map(({ id, title, status }) => ({ id, title, status }));
}

/**
 * 创建 ACP stdio JSON-RPC 传输通道：
 * - 区分背压（write 返回 false）与写入失败（抛出或回调错误）；
 * - 按请求 ID 精确匹配乱序回包，超时后迟到回包安全丢弃；
 * - 断连/关闭时统一清理计时器并拒绝全部在途请求。
 */
export function createAcpTransport({ getStdin, rpcTimeoutMs = 15_000, label = 'acp' } = {}) {
  let nextRpcId = 1;
  let lastBackpressured = false;
  let backpressureCount = 0;
  const pendingRpc = new Map();

  function sendJsonLine(payload, onWriteDone = null) {
    const stdin = typeof getStdin === 'function' ? getStdin() : null;
    if (!stdin || stdin.destroyed || !stdin.writable || stdin.writableEnded) return false;
    try {
      const line = `${JSON.stringify(payload)}\n`;
      const accepted = typeof onWriteDone === 'function'
        ? stdin.write(line, (err) => {
            onWriteDone(err || null);
          })
        : stdin.write(line);
      if (accepted === false) {
        lastBackpressured = true;
        backpressureCount += 1;
      } else {
        lastBackpressured = false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function startRpc(method, params = {}, timeoutMs = rpcTimeoutMs, { onBeforeSend = null } = {}) {
    const id = nextRpcId++;
    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    let resolveWrite;
    let rejectWrite;
    const writePromise = new Promise((resolve, reject) => {
      resolveWrite = resolve;
      rejectWrite = reject;
    });
    writePromise.catch(() => {});

    const timer = timeoutMs != null
      ? setTimeout(() => {
          pendingRpc.delete(id);
          const err = new Error(`[${label}] RPC 超时 (${timeoutMs}ms): ${method}`);
          err.code = 'ETIMEDOUT';
          rejectPromise(err);
        }, timeoutMs)
      : null;

    pendingRpc.set(id, { resolve: resolvePromise, reject: rejectPromise, timer, method });
    if (typeof onBeforeSend === 'function') {
      onBeforeSend(id);
    }
    const sent = sendJsonLine({ jsonrpc: '2.0', id, method, params }, (err) => {
      if (!err) {
        resolveWrite();
        return;
      }
      const writeErr = err instanceof Error ? err : new Error(String(err || 'stdin write error'));
      rejectWrite(writeErr);
      const entry = pendingRpc.get(id);
      if (entry) {
        if (entry.timer) clearTimeout(entry.timer);
        pendingRpc.delete(id);
        entry.reject(writeErr);
      }
    });
    const backpressured = sent && lastBackpressured;

    if (!sent) {
      if (timer) clearTimeout(timer);
      pendingRpc.delete(id);
      const err = new Error(`[${label}] stdin 不可写，无法调用 ${method}`);
      err.code = 'stdin_error';
      rejectPromise(err);
      promise.catch(() => {});
      rejectWrite(err);
      return { id, sent: false, backpressured: false, error: err, writePromise, promise };
    }
    return { id, sent: true, backpressured, error: null, writePromise, promise };
  }

  function rpc(method, params = {}, timeoutMs = rpcTimeoutMs) {
    return startRpc(method, params, timeoutMs).promise;
  }

  function notify(method, params = {}) {
    return sendJsonLine({ jsonrpc: '2.0', method, params });
  }

  function handleResponse(msg) {
    if (!msg || msg.id === undefined || !pendingRpc.has(msg.id)) return false;
    const entry = pendingRpc.get(msg.id);
    if (entry.timer) clearTimeout(entry.timer);
    pendingRpc.delete(msg.id);
    if (msg.error) {
      const err = new Error(msg.error.message || `ACP RPC error (${msg.error.code})`);
      err.rpcError = msg.error;
      entry.reject(err);
    } else {
      entry.resolve(msg.result);
    }
    return true;
  }

  function rejectAllPending(reason, { filter = null } = {}) {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    for (const [id, entry] of pendingRpc) {
      if (filter && !filter(entry)) continue;
      if (entry.timer) clearTimeout(entry.timer);
      pendingRpc.delete(id);
      entry.reject(err);
    }
  }

  return {
    sendJsonLine,
    startRpc,
    rpc,
    notify,
    handleResponse,
    rejectAllPending,
    getPendingCount: () => pendingRpc.size,
    getBackpressureCount: () => backpressureCount,
  };
}

/**
 * 绑定 stdout 按行解析器，返回 readline 实例与闭合 Promise。
 * 可选传入 rpcChannel，在 stdout 提前 EOF 关闭时立即拒绝挂起 RPC 避免永久挂死。
 */
export function attachAcpLineReader({ stdout, onLine, rpcChannel = null, rejectOnCloseFilter = null }) {
  const rl = readline.createInterface({ input: stdout, crlfDelay: Infinity });
  rl.on('line', onLine);
  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  rl.once('close', () => {
    if (rpcChannel && typeof rpcChannel.rejectAllPending === 'function') {
      rpcChannel.rejectAllPending(new Error('ACP stdout 已提前关闭 (EOF)'), {
        filter: rejectOnCloseFilter,
      });
    }
    resolveClosed();
  });
  return {
    rl,
    closedPromise,
    close() {
      try { rl.close(); } catch {}
    },
  };
}

/**
 * 创建通用 ACP stdout 行处理器：
 * - 无头 session/request_permission 默认按协议回复 cancelled 并暴露 interaction_unavailable；
 *   仅当调用方显式传入 approvePermission 回调且在活跃态通过校验并存在 allow_once 选项时才放行；
 * - RPC 响应路由（支持乱序）；
 * - session/update 文本 chunk 与工具事件流式归并（上限 MAX_TOOL_EVENTS），私域维护同步淘汰的 toolCallMetaById 供权限校验补全；
 * - 厂商专有配置更新通过可选 onConfigUpdate / onSessionUpdate 钩子外置处理。
 */
export function createAcpLineHandler({
  state,
  rpcChannel,
  agentTextChunks,
  toolEvents,
  toolById,
  reportProgress,
  addWarning,
  markPromptFinished,
  triggerFinalize,
  onConfigUpdate = null,
  onServerRequest = null,
  onSessionUpdate = null,
  approvePermission = null,
}) {
  let nextToolSeq = 1;
  // 私域有界元数据缓存（与 toolById 同步淘汰），绝不暴露进 snapshotToolEvents 或落库
  const toolCallMetaById = new Map();

  function mergeToolCallWithCache(rawToolCall) {
    const tc = isPlainObject(rawToolCall) ? rawToolCall : null;
    const reqCallId = typeof tc?.toolCallId === 'string' ? tc.toolCallId.trim() : '';
    const cached = reqCallId ? toolCallMetaById.get(reqCallId) ?? null : null;
    if (!cached) return tc;
    return {
      ...(tc || {}),
      ...(tc?.name === undefined && cached.name !== undefined ? { name: cached.name } : {}),
      ...(tc?.args === undefined && cached.args !== undefined ? { args: cached.args } : {}),
      ...(tc?.rawInput === undefined && cached.rawInput !== undefined ? { rawInput: cached.rawInput } : {}),
      ...(tc?.title === undefined && cached.title !== undefined ? { title: cached.title } : {}),
      ...(tc?.kind === undefined && cached.kind !== undefined ? { kind: cached.kind } : {}),
    };
  }

  return function handleIncomingLine(line) {
    const t = String(line ?? '').trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.id !== undefined && msg.method) {
      if (typeof onServerRequest === 'function' && onServerRequest(msg) === true) {
        return;
      }
      if (msg.method === 'session/request_permission') {
        const requestSessionId = msg.params?.sessionId;
        if (typeof requestSessionId !== 'string' || requestSessionId !== state.sessionId) {
          rpcChannel.sendJsonLine({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'Invalid or unknown sessionId' },
          });
          return;
        }
        const isEndingOrEnded = Boolean(
          state.settled ||
          state.stopRequested ||
          state.finalizePromise ||
          state.endTurnReceived ||
          state.promptResponseSeen,
        );
        if (!isEndingOrEnded && typeof approvePermission === 'function') {
          const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
          const mergedToolCall = mergeToolCallWithCache(msg.params?.toolCall);
          let approved = false;
          try {
            approved = approvePermission({
              params: msg.params,
              toolCall: mergedToolCall,
              options,
            }) === true;
          } catch {
            approved = false;
          }
          const allowOnceOption = approved
            ? options.find(
                (o) =>
                  isPlainObject(o) &&
                  o.kind === 'allow_once' &&
                  typeof o.optionId === 'string' &&
                  o.optionId.trim().length > 0,
              ) ?? null
            : null;
          if (allowOnceOption) {
            const sentApprove = rpcChannel.sendJsonLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { outcome: { outcome: 'selected', optionId: allowOnceOption.optionId } },
            });
            if (!sentApprove) {
              if (state.promptInFlight && !state.promptSettled) {
                markPromptFinished?.(null, new Error('stdin 不可写，无法回复权限放行响应'));
              }
              triggerFinalize?.({
                cause: state.firstCause || 'stdin_error',
                sendCancel: false,
                errorCode: 'stdin_error',
              });
              return;
            }
            reportProgress?.(
              '已放行轮内求助：ovsr-peer/ask_peer',
              '已按最小权限放行注入的 ovsr-peer/ask_peer 调用',
              'tool',
            );
            return;
          }
        }
        const sentCancel = rpcChannel.sendJsonLine({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: { outcome: 'cancelled' } },
        });
        if (!sentCancel) {
          if (state.promptInFlight && !state.promptSettled) {
            markPromptFinished?.(null, new Error('stdin 不可写，无法回复权限取消响应'));
          }
          triggerFinalize?.({
            cause: state.firstCause || 'stdin_error',
            sendCancel: false,
            errorCode: 'stdin_error',
          });
          return;
        }
        if (isEndingOrEnded) {
          return;
        }
        addWarning?.('interaction_unavailable');
        reportProgress?.(
          '无头模式无交互通道，已按协议取消权限请求',
          '收到 session/request_permission，无交互通道，已返回 cancelled 并记录 interaction_unavailable',
          'notice',
          { force: true },
        );
        triggerFinalize?.({ cause: 'interaction_unavailable', sendCancel: true });
        return;
      }
      rpcChannel.sendJsonLine({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unsupported server request: ${msg.method}` },
      });
      return;
    }

    if (rpcChannel.handleResponse(msg)) {
      // 同步锁存当前 session/prompt 响应状态，避免同批 stdout 紧随其后的权限请求在微任务前误放行
      if (state.promptRpcId !== null && state.promptRpcId !== undefined && msg.id === state.promptRpcId) {
        state.promptResponseSeen = true;
        if (!msg.error && msg.result?.stopReason === 'end_turn') {
          state.endTurnReceived = true;
        }
      }
      return;
    }

    if (msg.method === 'session/update') {
      const expectedSessionId = state.sessionId || state.pendingResumeSessionId || null;
      if (msg.params?.sessionId !== undefined && msg.params.sessionId !== expectedSessionId) {
        return;
      }
      const update = msg.params?.update || {};
      if (typeof onConfigUpdate === 'function') {
        onConfigUpdate(update, state);
      }
      // 严格 === false 门控：仅在明确未进入 session/prompt 时屏蔽 session/resume 历史回放（兼容直接单测 undefined）
      if (state.promptAcceptingUpdates === false) {
        return;
      }
      if (
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content?.type === 'text' &&
        typeof update.content?.text === 'string'
      ) {
        agentTextChunks.push(update.content.text);
        if (typeof onSessionUpdate === 'function') onSessionUpdate(update, state);
        return;
      }
      if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const callId = typeof update.toolCallId === 'string' ? update.toolCallId.trim() : '';
        const title = typeof update.title === 'string' ? update.title.trim().slice(0, 240) : '';
        const status = typeof update.status === 'string' ? update.status.trim().slice(0, 48) : '';

        if (callId) {
          const prevMeta = toolCallMetaById.get(callId) || {};
          toolCallMetaById.set(callId, {
            ...(update.name !== undefined ? { name: update.name } : (prevMeta.name !== undefined ? { name: prevMeta.name } : {})),
            ...(update.args !== undefined ? { args: update.args } : (prevMeta.args !== undefined ? { args: prevMeta.args } : {})),
            ...(update.rawInput !== undefined ? { rawInput: update.rawInput } : (prevMeta.rawInput !== undefined ? { rawInput: prevMeta.rawInput } : {})),
            ...(update.title !== undefined ? { title: update.title } : (prevMeta.title !== undefined ? { title: prevMeta.title } : {})),
            ...(update.kind !== undefined ? { kind: update.kind } : (prevMeta.kind !== undefined ? { kind: prevMeta.kind } : {})),
          });
        }

        let rec;
        let isNew = false;
        if (callId && toolById.has(callId)) {
          rec = toolById.get(callId);
          if (title) rec.title = title;
          if (status) rec.status = status;
        } else if (callId || title || status) {
          isNew = true;
          rec = { id: callId || `tool-${nextToolSeq++}`, title: title || callId || '工具调用', status: status || 'running' };
          toolEvents.push(rec);
          if (callId) toolById.set(callId, rec);
          while (toolEvents.length > MAX_TOOL_EVENTS) {
            const evicted = toolEvents.shift();
            if (evicted?.id && toolById.get(evicted.id) === evicted) {
              toolById.delete(evicted.id);
              toolCallMetaById.delete(evicted.id);
            }
          }
        }

        if (rec) {
          state.afterToolIndex = agentTextChunks.length;
          const label = rec.title || rec.id;
          const statusLower = String(rec.status || '').toLowerCase();
          if (statusLower === 'failed' || statusLower === 'error') {
            reportProgress?.(`工具执行失败：${label}`, `工具失败：${label}`, 'error', { force: true });
          } else if (isNew) {
            reportProgress?.(`正在执行：${label}`, `开始工具：${label}`, 'tool');
          } else if (statusLower === 'completed') {
            reportProgress?.(`已完成：${label}`);
          }
        }
      }
      if (typeof onSessionUpdate === 'function') {
        onSessionUpdate(update, state);
      }
    }
  };
}
