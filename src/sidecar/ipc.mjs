// Sidecar 本机 HTTP IPC 服务（v4.0 ipcMajor: 4）：去 Bearer、响应头携带版本/实例、统一 activeHttpRequests 原子排空与 5 分钟空闲自动退出。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  ContractError,
  ERROR_CODES,
  IPC_FEATURES,
  IPC_MAJOR,
  OPS,
  OVERSEER_VERSION,
  extractContractErrorDetails,
  sanitizeEchoRequestId,
  sanitizePublicErrorCode,
  sanitizePublicErrorType,
} from '../shared/contract.mjs';
import { isPlainObject } from '../shared/primitives.mjs';
import { safeEqualUtf8, writeJsonAtomic } from '../platform/fs-security.mjs';

const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const ALLOWED_REMOTES = new Set(['127.0.0.1', '::ffff:127.0.0.1']);
const KNOWN_IPC_OPS = new Set([...OPS, 'health', 'call', 'admin_reload', 'peer_ask']);

function removeDescriptorIfOwned(descriptorPath, instanceId) {
  try {
    if (!fs.existsSync(descriptorPath)) {
      return;
    }
    const raw = fs.readFileSync(descriptorPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.instanceId === instanceId) {
      fs.unlinkSync(descriptorPath);
    }
  } catch {
    // 忽略清理竞争异常，绝不误删未知或新代实例的描述文件
  }
}

function readJsonBody(req) {
  const contentLen = Number(req.headers['content-length']);
  if (Number.isFinite(contentLen) && contentLen > MAX_BODY_BYTES) {
    return Promise.reject(new ContractError(ERROR_CODES.TOO_LARGE, '请求体超过 256 KiB 上限。'));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) {
        return;
      }
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        aborted = true;
        req.pause();
        reject(new ContractError(ERROR_CODES.TOO_LARGE, '请求体超过 256 KiB 上限。'));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) {
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new ContractError(ERROR_CODES.INVALID_INPUT, '请求体不是合法 JSON。'));
      }
    });

    req.on('error', (err) => {
      if (!aborted) {
        aborted = true;
        reject(err);
      }
    });
  });
}

function readOptionalInstanceHeader(headers) {
  for (const key of ['x-overseer-instance-id', 'x-overseer-instance']) {
    if (headers[key] !== undefined) {
      return { present: true, value: typeof headers[key] === 'string' ? headers[key] : '' };
    }
  }
  return { present: false, value: '' };
}

/**
 * 启动本机 Sidecar HTTP IPC 服务（ipcMajor: 4），并在监听就绪后原子写入 sidecar-ipc.json（无 Bearer / 无 ACL）。
 */
export async function startIpc({
  dataDir,
  instanceId,
  service,
  onDrainComplete,
  workersState = null,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
}) {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'dataDir 不能为空。');
  }
  if (typeof instanceId !== 'string' || instanceId.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'instanceId 不能为空。');
  }

  const descriptorPath = path.join(dataDir, 'sidecar-ipc.json');
  const normalizedIdleTimeoutMs = Number.isFinite(idleTimeoutMs) ? idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
  const baseResponseHeaders = Object.freeze({
    'X-Overseer-Version': OVERSEER_VERSION,
    'X-Overseer-Instance-Id': instanceId,
  });

  let boundPort = 0;
  let activeHttpRequests = 0;
  let draining = false;
  let drainInFlight = false;
  let drainShutdownTriggered = false;
  let closed = false;
  let idleTimer = null;

  function sendJson(res, statusCode, payload, onFlushed, extraHeaders = {}) {
    if (res.destroyed || res.writableEnded) {
      if (typeof onFlushed === 'function') {
        queueMicrotask(onFlushed);
      }
      return;
    }
    const body = JSON.stringify(payload);
    if (!res.headersSent) {
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body, 'utf8'),
        'Cache-Control': 'no-store',
        ...baseResponseHeaders,
        ...extraHeaders,
      });
    }
    res.end(body, onFlushed);
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function triggerDrainShutdownOnce() {
    if (drainShutdownTriggered) return;
    drainShutdownTriggered = true;
    clearIdleTimer();
    void closeServerAndDescriptor()
      .then(() => onDrainComplete?.())
      .catch(() => {});
  }

  function resetIdleTimer() {
    clearIdleTimer();
    if (closed || draining || normalizedIdleTimeoutMs <= 0) {
      return;
    }
    idleTimer = setTimeout(() => {
      idleTimer = null;
      void handleIdleTimeout();
    }, normalizedIdleTimeoutMs);
    idleTimer.unref?.();
  }

  /**
   * 统一原子排空门禁（供空闲自动退出与 POST /v1/admin/reload 共用）。
   * - 若传了 ifInstanceId 且与本实例 instanceId 不匹配，立即拒绝（409 STALE_CONTROL + instanceMismatch）。
   * - 先同步置 draining = true，再校验 activeHttpRequests 与 service.drain()；任一不满足立即回滚 draining = false。
   * - 确认排空成功后仅在磁盘描述文件仍归属本实例时撤除 sidecar-ipc.json。
   */
  async function tryBeginDrain({ excludeCurrentRequest = false, ifInstanceId = undefined } = {}) {
    if (ifInstanceId !== undefined && ifInstanceId !== instanceId) {
      return {
        ok: false,
        status: 409,
        code: ERROR_CODES.STALE_CONTROL,
        reason: 'instance_mismatch',
        instanceMismatch: true,
        message: 'ifInstanceId 不匹配当前实例。',
      };
    }
    if (closed || draining || drainInFlight) {
      return {
        ok: false,
        status: 409,
        code: ERROR_CODES.BUSY,
        message: 'Sidecar 已进入排空重载流程，请勿重复请求。',
      };
    }

    const maxAllowedRequests = excludeCurrentRequest ? 1 : 0;
    draining = true;
    drainInFlight = true;
    clearIdleTimer();

    if (activeHttpRequests > maxAllowedRequests) {
      draining = false;
      drainInFlight = false;
      resetIdleTimer();
      return {
        ok: false,
        status: 409,
        code: ERROR_CODES.BUSY,
        message: '存在在途或正在接收的 HTTP 请求，暂不可排空退出。',
      };
    }

    const effectiveIfInstanceId = ifInstanceId === undefined ? instanceId : ifInstanceId;
    let drainRes;
    try {
      if (typeof service?.drain === 'function') {
        drainRes = await service.drain({ ifInstanceId: effectiveIfInstanceId });
      } else {
        drainRes = { draining: true, instanceId };
      }
    } catch (err) {
      draining = false;
      drainInFlight = false;
      resetIdleTimer();
      if (err instanceof ContractError) {
        const isStale = err.code === ERROR_CODES.STALE_CONTROL;
        return {
          ok: false,
          status: isStale || err.code === ERROR_CODES.BUSY ? 409 : 400,
          code: err.code,
          ...(isStale ? { reason: 'instance_mismatch', instanceMismatch: true } : {}),
          message: err.message,
        };
      }
      return {
        ok: false,
        status: 500,
        code: 'INTERNAL_ERROR',
        message: '排空校验失败，已保持 Sidecar 继续服务。',
      };
    }

    if (closed) {
      drainInFlight = false;
      return {
        ok: false,
        status: 409,
        code: ERROR_CODES.BUSY,
        message: 'Sidecar 正在关闭。',
      };
    }

    drainInFlight = false;
    removeDescriptorIfOwned(descriptorPath, instanceId);
    return {
      ok: true,
      drainRes: isPlainObject(drainRes) ? drainRes : { draining: true, instanceId },
    };
  }

  async function handleIdleTimeout() {
    if (closed || draining || drainInFlight || normalizedIdleTimeoutMs <= 0) {
      return;
    }
    const res = await tryBeginDrain({ excludeCurrentRequest: false });
    if (res.ok) {
      triggerDrainShutdownOnce();
    }
  }

  const server = http.createServer(async (req, res) => {
    // 必须在任何 await（含 readJsonBody）之前同步递增，消除排空竞态
    activeHttpRequests += 1;
    let requestFinished = false;
    let isValidRequest = false;

    const markRequestDone = () => {
      if (requestFinished) return;
      requestFinished = true;
      activeHttpRequests = Math.max(0, activeHttpRequests - 1);
      if (isValidRequest && !closed && !draining && activeHttpRequests === 0) {
        resetIdleTimer();
      }
    };

    res.once('finish', markRequestDone);
    res.once('close', markRequestDone);

    let logOp = 'unknown';
    try {
      const remoteAddr = req.socket?.remoteAddress || '';
      if (!ALLOWED_REMOTES.has(remoteAddr)) {
        sendJson(res, 403, {
          ok: false,
          error: { code: ERROR_CODES.UNSUPPORTED, message: '仅允许本机回环连接。', next: 'none' },
        });
        return;
      }

      if (req.headers.origin !== undefined) {
        sendJson(res, 403, {
          ok: false,
          error: { code: ERROR_CODES.UNSUPPORTED, message: '拒绝携带 Origin 头的浏览器跨域请求。', next: 'none' },
        });
        return;
      }

      if (req.headers.host !== `127.0.0.1:${boundPort}`) {
        sendJson(res, 403, {
          ok: false,
          error: { code: ERROR_CODES.UNSUPPORTED, message: 'Host 请求头不匹配本机监听端口。', next: 'none' },
        });
        return;
      }

      // 若调用方显式携带实例头，则校验防串台；缺省时允许探测（如 /v1/health 与无 Bearer 调用）
      const instHeader = readOptionalInstanceHeader(req.headers);
      if (instHeader.present && !safeEqualUtf8(instHeader.value, instanceId)) {
        sendJson(res, 409, {
          ok: false,
          error: {
            code: ERROR_CODES.STALE_CONTROL,
            reason: 'instance_mismatch',
            instanceMismatch: true,
            message: 'Sidecar 实例标识不匹配，请重读描述文件。',
            next: 'refresh',
          },
        });
        return;
      }

      // 合法 IPC 请求（含 /v1/health、看板轮询、/v1/call）一律重置 5 分钟空闲计时器
      isValidRequest = true;
      resetIdleTimer();

      const pathname = (req.url || '').split('?')[0];

      if (pathname === '/v1/health') {
        logOp = 'health';
        if (req.method !== 'GET') {
          sendJson(res, 405, {
            ok: false,
            error: { code: ERROR_CODES.UNSUPPORTED, message: '方法不支持。', next: 'none' },
          });
          return;
        }
        // 优先读取 service 实时快照，确保 workers.json 热读更新即刻反映在健康检查中（绝不重写 sidecar-ipc.json）
        const effectiveWorkers =
          (typeof service?.getWorkersState === 'function' ? service.getWorkersState() : null) ?? workersState;
        const workersStatus = effectiveWorkers?.status === 'error' ? 'error' : 'ok';
        const workersRevision =
          Number.isSafeInteger(effectiveWorkers?.revision) ? effectiveWorkers.revision : (workersStatus === 'ok' ? 0 : null);
        const workerWarnings =
          Array.isArray(effectiveWorkers?.warnings) && effectiveWorkers.warnings.length > 0
            ? effectiveWorkers.warnings
            : [];
        const rawWorktreeRetention =
          typeof service?.getWorktreeRetentionHealth === 'function'
            ? service.getWorktreeRetentionHealth()
            : null;
        const worktreeRetention =
          rawWorktreeRetention && isPlainObject(rawWorktreeRetention) ? rawWorktreeRetention : null;

        let healthReady = !closed;
        let activeRuns = 0;
        let activeCases = 0;
        let waitingCases = 0;
        if (typeof service?.getHealthCounts === 'function') {
          try {
            const counts = service.getHealthCounts();
            activeRuns = Number.isSafeInteger(counts?.activeRuns) ? counts.activeRuns : 0;
            activeCases = Number.isSafeInteger(counts?.activeCases) ? counts.activeCases : 0;
            waitingCases = Number.isSafeInteger(counts?.waitingCases) ? counts.waitingCases : 0;
          } catch {
            healthReady = false;
            activeRuns = null;
            activeCases = null;
            waitingCases = null;
          }
        } else if (typeof service?.getActiveHandleCount === 'function') {
          activeRuns = service.getActiveHandleCount();
        }

        sendJson(res, 200, {
          ok: true,
          ipcMajor: IPC_MAJOR,
          features: [...IPC_FEATURES],
          version: OVERSEER_VERSION,
          instanceId,
          port: boundPort,
          ready: healthReady,
          draining,
          activeRuns,
          activeCases,
          waitingCases,
          workersRevision,
          workersStatus,
          workerWarnings,
          worktreeRetention,
        });
        return;
      }

      if (pathname !== '/v1/call' && pathname !== '/v1/admin/reload' && pathname !== '/v1/peer-ask') {
        sendJson(res, 404, {
          ok: false,
          error: { code: ERROR_CODES.NOT_FOUND, message: '未知 IPC 路由。', next: 'none' },
        });
        return;
      }

      if (req.method !== 'POST') {
        sendJson(res, 405, {
          ok: false,
          error: { code: ERROR_CODES.UNSUPPORTED, message: '仅支持 POST 方法。', next: 'none' },
        });
        return;
      }

      const ct = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') {
        sendJson(res, 415, {
          ok: false,
          error: { code: ERROR_CODES.INVALID_INPUT, message: 'Content-Type 必须为 application/json。', next: 'none' },
        });
        return;
      }

      if ((pathname === '/v1/call' || pathname === '/v1/peer-ask') && draining) {
        sendJson(
          res,
          503,
          {
            ok: false,
            error: { code: ERROR_CODES.SIDECAR_OFFLINE, message: 'Sidecar 正在排空重载，请稍后重试。', next: 'refresh' },
          },
          undefined,
          { Connection: 'close' },
        );
        return;
      }

      const body = await readJsonBody(req);
      if (!isPlainObject(body)) {
        sendJson(res, 400, {
          ok: false,
          error: { code: ERROR_CODES.INVALID_INPUT, message: '请求载荷必须是 JSON 对象。', next: 'none' },
        });
        return;
      }

      if (pathname === '/v1/peer-ask') {
        logOp = 'peer_ask';
        if (typeof body.instanceId !== 'string' || !safeEqualUtf8(body.instanceId, instanceId)) {
          sendJson(res, 409, {
            ok: false,
            error: {
              code: ERROR_CODES.STALE_CONTROL,
              reason: 'instance_mismatch',
              instanceMismatch: true,
              message: 'peer-ask instanceId 缺失或不匹配当前 Sidecar 实例。',
              next: 'refresh',
            },
          });
          return;
        }
        if (typeof service?.handlePeerAsk !== 'function') {
          sendJson(res, 400, {
            ok: false,
            error: { code: ERROR_CODES.UNSUPPORTED, message: '当前 Sidecar 未启用轮内 peer-ask 通道。', next: 'none' },
          });
          return;
        }
        const peerRes = await service.handlePeerAsk(body);
        if (peerRes?.ok === true) {
          sendJson(res, 200, peerRes);
          return;
        }
        const errCode = peerRes?.error?.code;
        const status =
          errCode === 'UNAUTHORIZED_PEER_TOKEN'
            ? 401
            : errCode === 'INLINE_PEER_UNSUPPORTED' || errCode === 'peer_not_authorized' || errCode === 'blind_review_blocked'
              ? 403
              : errCode === ERROR_CODES.NOT_FOUND
                ? 404
                : errCode === ERROR_CODES.STALE_CONTROL || errCode === ERROR_CODES.BUSY
                  ? 409
                  : 400;
        sendJson(res, status, isPlainObject(peerRes) ? peerRes : {
          ok: false,
          error: { code: 'INVALID_INPUT', message: 'peer-ask 处理失败。', next: 'none' },
        });
        return;
      }

      if (pathname === '/v1/call') {
        logOp = 'call';
        if (
          (body.actor !== undefined && !isPlainObject(body.actor)) ||
          typeof body.op !== 'string' ||
          body.input === undefined
        ) {
          sendJson(res, 400, {
            ok: false,
            error: { code: ERROR_CODES.INVALID_INPUT, message: '调用格式必须包含 op 与 input（actor 若传须为对象）。', next: 'none' },
          });
          return;
        }
        if (KNOWN_IPC_OPS.has(body.op)) {
          logOp = body.op;
        }
        const sessionRoot =
          typeof body.sessionRoot === 'string' && body.sessionRoot.trim().length > 0
            ? body.sessionRoot.trim()
            : null;
        const result = await service.call({
          actor: body.actor,
          op: body.op,
          input: body.input,
          ...(sessionRoot !== null ? { sessionRoot } : {}),
        });
        sendJson(res, 200, result);
        return;
      }

      // POST /v1/admin/reload（HTTP 强制要求匹配 ifInstanceId；仅内部空闲退出允许省略）
      logOp = 'admin_reload';
      if (typeof body.ifInstanceId !== 'string' || body.ifInstanceId !== instanceId) {
        sendJson(res, 409, {
          ok: false,
          error: {
            code: ERROR_CODES.STALE_CONTROL,
            reason: 'instance_mismatch',
            instanceMismatch: true,
            message: 'ifInstanceId 缺失或不匹配当前实例。',
            next: 'refresh',
          },
        });
        return;
      }
      const attempt = await tryBeginDrain({
        excludeCurrentRequest: true,
        ifInstanceId: body.ifInstanceId,
      });
      if (!attempt.ok) {
        sendJson(res, attempt.status, {
          ok: false,
          error: {
            code: attempt.code,
            ...(attempt.reason ? { reason: attempt.reason } : {}),
            ...(attempt.instanceMismatch ? { instanceMismatch: true } : {}),
            message: attempt.message,
            next: attempt.status === 409 ? 'refresh' : 'lookup',
          },
        });
        return;
      }

      res.once('close', triggerDrainShutdownOnce);
      if (res.destroyed || res.closed || req.socket?.destroyed) {
        triggerDrainShutdownOnce();
        return;
      }
      try {
        sendJson(res, 202, { ok: true, ...attempt.drainRes }, triggerDrainShutdownOnce);
      } catch {
        triggerDrainShutdownOnce();
      }
    } catch (err) {
      if (err instanceof ContractError) {
        const status =
          err.code === ERROR_CODES.TOO_LARGE
            ? 413
            : err.code === ERROR_CODES.BUSY || err.code === ERROR_CODES.STALE_CONTROL
              ? 409
              : 400;
        const reqId = sanitizeEchoRequestId(err.details?.requestId, logOp);
        sendJson(
          res,
          status,
          {
            ok: false,
            error: {
              code: err.code,
              message: err.message,
              ...(reqId ? { requestId: reqId } : {}),
              ...extractContractErrorDetails(err.details),
              next: err.code === ERROR_CODES.BUSY || err.code === ERROR_CODES.STALE_CONTROL ? 'refresh' : 'none',
            },
          },
          status === 413 ? () => req.destroy() : undefined,
          status === 413 ? { Connection: 'close' } : {},
        );
        return;
      }
      const safeOp = KNOWN_IPC_OPS.has(logOp) ? logOp : 'unknown';
      const errType = sanitizePublicErrorType(err?.name);
      const errCode = sanitizePublicErrorCode(err?.code);
      process.stderr.write(
        `[overseer-ipc] error stage=ipc_request op=${safeOp} errType=${errType} code=${errCode}\n`,
      );
      sendJson(res, 500, {
        ok: false,
        error: { code: 'INTERNAL_ERROR', message: 'Sidecar IPC 处理请求失败。', next: 'lookup' },
      });
    } finally {
      if (res.writableFinished || res.destroyed || res.closed) {
        markRequestDone();
      }
    }
  });

  async function closeServerAndDescriptor() {
    if (closed) {
      return;
    }
    closed = true;
    clearIdleTimer();
    removeDescriptorIfOwned(descriptorPath, instanceId);
    await new Promise((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
    });
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const addr = server.address();
      boundPort = addr.port;
      resolve();
    });
  });

  const descriptor = {
    ipcMajor: IPC_MAJOR,
    features: [...IPC_FEATURES],
    version: OVERSEER_VERSION,
    instanceId,
    port: boundPort,
  };

  try {
    writeJsonAtomic(descriptorPath, descriptor);
  } catch (err) {
    await closeServerAndDescriptor();
    throw new Error(`发布 sidecar-ipc.json 失败：${err.message}`);
  }

  resetIdleTimer();

  return {
    port: boundPort,
    instanceId,
    descriptorPath,
    close: closeServerAndDescriptor,
    tryBeginDrain,
    getActiveHttpRequests: () => activeHttpRequests,
    isDraining: () => draining,
    resetIdleTimer,
  };
}
