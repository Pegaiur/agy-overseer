// 固定 Codex app-server stdio 连接器（平台层）：仅限固定 `app-server --listen stdio://`，关停复用 process-tree，无头交互按协议有界结束并暴露告警。
import { execFile as defaultExecFile, spawn as defaultSpawn } from 'node:child_process';
import readline from 'node:readline';
import { redactSensitiveText } from '../shared/primitives.mjs';
import { resolveSpawnSpec } from './discovery.mjs';
import { STRIP_CODEX_ENV_RE, buildWorkerEnv, shouldStripWorkerEnvKey } from './fs-security.mjs';
import { spawnManagedProcess } from './process-tree.mjs';

export { STRIP_CODEX_ENV_RE, shouldStripWorkerEnvKey };
export { redactSensitiveText as sanitizeStderrText };

const STDERR_TAIL_MAX_BYTES = 4_096;
const DEFAULT_RPC_TIMEOUT_MS = 20_000;
const INTERACTIVE_SERVER_REQUEST_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  'item/tool/call',
]);

function sliceTailUtf8Bytes(text, maxBytes) {
  const str = String(text || '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const buf = Buffer.from(str, 'utf8');
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8');
}

/** 构造清洗后的 Codex 子进程环境：复用平台层黑名单清洗并标记 Worker 角色为 gpt。 */
export function buildCodexEnv(baseEnv = process.env) {
  return buildWorkerEnv(baseEnv, 'gpt');
}

export function isInteractiveServerRequest(method) {
  return INTERACTIVE_SERVER_REQUEST_METHODS.has(String(method || ''));
}

/**
 * 无头模式处理 Codex serverRequest：不再静默替用户批准或伪造 decline 决定，
 * 而是按 JSON-RPC 协议有界结束交互请求并标记 interaction_unavailable。
 */
export function rejectHeadlessServerRequest(req) {
  const method = String(req?.method || '');
  if (isInteractiveServerRequest(method)) {
    return {
      error: {
        code: -32000,
        message: 'interaction_unavailable: headless host has no interactive channel for ' + method,
      },
    };
  }
  return { error: { code: -32601, message: 'Unsupported server request: ' + method } };
}

/** 启动本地 Codex app-server stdio 连接（固定无 -c 覆盖、黑名单清洗环境、复用 process-tree 收尾）。 */
export function connectCodexStdio({
  exe,
  cwd,
  env = process.env,
  rpcTimeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  closeGraceMs = 1500,
  killWaitMs = 1500,
  spawnFn = defaultSpawn,
  execFileFn = defaultExecFile,
  killFn = null,
  platform = process.platform,
  onWarning = null,
}) {
  const fixedArgs = ['app-server', '--listen', 'stdio://'];
  const spawnSpec = resolveSpawnSpec(exe, fixedArgs, { platform, env });
  const managed = spawnManagedProcess({
    exe: spawnSpec.exe,
    args: spawnSpec.args,
    cwd,
    env: buildCodexEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
    platform,
    spawnFn,
    execFileFn,
    killFn,
  });
  const child = managed.child;
  if (!child) {
    throw managed.getSpawnError() || new Error('[codex-gpt] 启动 Codex app-server 进程失败');
  }

  let nextId = 1;
  let closed = false;
  let closing = null;
  let stderrTail = '';
  let lastCloseErrorCode = null;
  let lastStopEvidence = null;
  const warnings = new Set();
  const pending = new Map();
  const eventListeners = new Set();
  const requestListeners = new Set();
  const closeListeners = new Set();
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });

  function emitWarning(code, meta = null) {
    if (!code) return;
    warnings.add(code);
    try { onWarning?.(code, meta); } catch {}
  }

  function notifyClose(reason, errCode = null) {
    if (closed) return;
    closed = true;
    if (errCode && !lastCloseErrorCode) lastCloseErrorCode = errCode;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      const err = new Error('[codex-gpt] 连接已断开（' + reason + '），未收到请求 #' + id + ' 响应');
      if (lastCloseErrorCode) err.code = lastCloseErrorCode;
      entry.reject(err);
    }
    pending.clear();
    for (const fn of closeListeners) { try { fn(reason); } catch {} }
  }

  function safeWriteJson(payload) {
    if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable || child.stdin.writableEnded) {
      return false;
    }
    try {
      child.stdin.write(JSON.stringify(payload) + '\n');
      return true;
    } catch (writeErr) {
      notifyClose('stdin_write=' + String(writeErr?.message || writeErr));
      return false;
    }
  }

  // 持续排空子进程 stderr，防止管道缓冲区写满阻塞，并仅保留脱敏后的 4 KB 尾部。
  child.stderr?.on('data', (chunk) => {
    const raw = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
    if (!raw) return;
    const boundedRaw = sliceTailUtf8Bytes(raw, STDERR_TAIL_MAX_BYTES * 2);
    const sanitized = redactSensitiveText(stderrTail + boundedRaw);
    stderrTail = sliceTailUtf8Bytes(sanitized, STDERR_TAIL_MAX_BYTES);
  });
  child.stderr?.on('error', () => {});

  rl.on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch { return; }

    if (msg.id !== undefined && msg.method) {
      const interactive = isInteractiveServerRequest(msg.method);
      let handled = false;
      for (const fn of requestListeners) {
        let reply;
        try {
          reply = fn(msg);
        } catch (err) {
          handled = true;
          safeWriteJson({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32603,
              message: 'Internal server request handler error: ' + String(err?.message || err).slice(0, 200),
            },
          });
          break;
        }
        if (reply !== undefined) {
          handled = true;
          Promise.resolve(reply).then(
            (res) => {
              if (closed) return;
              if (res && typeof res === 'object' && ('result' in res || 'error' in res)) {
                safeWriteJson({ jsonrpc: '2.0', id: msg.id, ...res });
              } else {
                safeWriteJson({
                  jsonrpc: '2.0',
                  id: msg.id,
                  error: { code: -32603, message: 'Invalid server request handler response' },
                });
              }
            },
            (err) => {
              if (closed) return;
              safeWriteJson({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32603,
                  message: 'Internal server request handler error: ' + String(err?.message || err).slice(0, 200),
                },
              });
            },
          );
          break;
        }
      }
      if (!handled && !closed) {
        if (interactive) {
          emitWarning('interaction_unavailable', { method: msg.method, params: msg.params });
          safeWriteJson({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32000,
              message: 'interaction_unavailable: headless host has no interactive channel for ' + msg.method,
            },
          });
        } else {
          safeWriteJson({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Unsupported server request: ' + msg.method },
          });
        }
      }
      return;
    }

    if (msg.id !== undefined && pending.has(msg.id)) {
      const entry = pending.get(msg.id);
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || 'Codex RPC error (' + msg.error.code + ')');
        err.rpcError = msg.error;
        entry.reject(err);
      } else entry.resolve(msg.result);
      return;
    }

    if (msg.method) {
      for (const fn of eventListeners) { try { fn({ method: msg.method, params: msg.params || {} }); } catch {} }
    }
  });

  child.stdin.on('error', (err) => notifyClose('stdin=' + err.message, err?.code || null));
  child.once('exit', (code, signal) => notifyClose('exit=' + code + ',signal=' + signal));
  child.once('error', (err) => notifyClose(err.message, err?.code || null));

  return {
    request(method, params = {}, timeoutMs = rpcTimeoutMs) {
      if (closed) {
        const err = new Error('[codex-gpt] 连接已关闭，无法调用 ' + method);
        if (lastCloseErrorCode) err.code = lastCloseErrorCode;
        return Promise.reject(err);
      }
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          const err = new Error('[codex-gpt] RPC 超时 (' + timeoutMs + 'ms): ' + method);
          err.code = 'ETIMEDOUT';
          reject(err);
        }, Math.max(1, timeoutMs));
        pending.set(id, { resolve, reject, timer });
        if (!safeWriteJson({ jsonrpc: '2.0', id, method, params })) {
          clearTimeout(timer);
          if (pending.delete(id)) {
            const err = new Error('[codex-gpt] stdin 不可写或写入失败，无法调用 ' + method);
            if (lastCloseErrorCode) err.code = lastCloseErrorCode;
            reject(err);
          }
        }
      });
    },
    notify(method, params = undefined) {
      if (closed) return;
      const payload = params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params };
      safeWriteJson(payload);
    },
    onEvent(fn) { eventListeners.add(fn); return () => eventListeners.delete(fn); },
    onRequest(fn) { requestListeners.add(fn); return () => requestListeners.delete(fn); },
    onClose(fn) { closeListeners.add(fn); return () => closeListeners.delete(fn); },
    isConnected() { return !closed; },
    getStderrTail() { return stderrTail; },
    getWarnings() { return [...warnings]; },
    getStopEvidence() { return lastStopEvidence ?? managed.getStopEvidence(); },
    async close() {
      if (closing) return closing;
      closing = (async () => {
        if (!closed) notifyClose('closed');
        const safeGrace = Number.isFinite(closeGraceMs) && closeGraceMs > 0 ? Math.floor(closeGraceMs) : 1500;
        const safeKill = Number.isFinite(killWaitMs) && killWaitMs > 0 ? Math.floor(killWaitMs) : 1500;
        const cleanupMs = Math.min(250, Math.max(50, Math.floor((safeGrace + safeKill) * 0.1)));
        const stopEvidence = await managed.stop({
          cause: 'close',
          totalBudgetMs: safeGrace + safeKill + cleanupMs,
          gracefulBudgetMs: safeGrace,
          forceKillBudgetMs: safeKill,
          cleanupBudgetMs: cleanupMs,
          closeGraceful: () => {
            try { child.stdin.end(); } catch {}
          },
        });
        lastStopEvidence = stopEvidence;
        rl.close();
        const exited = stopEvidence.exitSeen === true || !managed.hasSpawned() || child.exitCode !== null || child.signalCode !== null;
        if (!exited) {
          return {
            ok: false,
            exited: false,
            stopEvidence,
            reason: 'process_exit_unverified',
            message: stopEvidence.killExit === 'ETIMEDOUT'
              ? '终止 Codex app-server 进程超时，未获得真实 exit 证据。'
              : '终止 Codex app-server 进程后超时未获得真实 exit 证据。',
          };
        }
        return { ok: true, exited: true, stopEvidence };
      })();
      return closing;
    },
  };
}
