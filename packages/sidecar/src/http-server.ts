// packages/sidecar/src/http-server.ts — Sidecar HTTP IPC 服务端（安全校验、256 KiB 限流、原子排空与空闲退出）

import http from 'node:http';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  OVERSEER_VERSION,
  type ErrorCode,
  type PluginProfile,
} from '@ovsr/protocol';
import { INSTANCE_ID_HEADER, PROFILE_HEADER } from '@ovsr/platform';
import { STORE_SCHEMA_VERSION } from '@ovsr/store';
import type { EngineActivityCounts } from './case-engine.ts';
import type { SidecarCallRequest, SidecarService } from './service.ts';

export const MAX_IPC_BODY_BYTES = 256 * 1024;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

export const SIDECAR_FEATURES = Object.freeze([
  'workspace_v4',
  'cases_v1',
  'case_expected_revision',
  'workers_hot_reload',
  'atomic_drain',
] as const);

export interface SidecarHttpServerOptions {
  readonly host: string;
  readonly port: number;
  readonly instanceId: string;
  readonly profile: PluginProfile;
  readonly startedAt: string;
  readonly driverIds: readonly string[];
  readonly service: SidecarService;
  readonly getActivityCounts: () => EngineActivityCounts;
  readonly onPeerAsk?: (
    body: Record<string, unknown>,
    ctx: { readonly signal: AbortSignal },
  ) => Promise<unknown>;
  readonly idleTimeoutMs?: number;
  readonly onDrainShutdown: () => Promise<void>;
}

export interface SidecarHttpServerHandle {
  readonly port: number;
  readonly isDraining: () => boolean;
  readonly getActiveHttpRequests: () => number;
  close(): Promise<void>;
}

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return remoteAddress === '127.0.0.1' || remoteAddress === '::ffff:127.0.0.1';
}

export function mapContractErrorToHttpStatus(code: ErrorCode): number {
  switch (code) {
    case ERROR_CODES.INVALID_INPUT:
    case ERROR_CODES.INVALID_ARGUMENT:
    case ERROR_CODES.WORKSPACE_REQUIRED:
    case ERROR_CODES.WORKSPACE_AMBIGUOUS:
      return 400;
    case ERROR_CODES.NOT_FOUND:
      return 404;
    case ERROR_CODES.REQUEST_CONFLICT:
    case ERROR_CODES.STALE_CONTROL:
    case ERROR_CODES.BUSY:
    case ERROR_CODES.INSTANCE_MISMATCH:
    case ERROR_CODES.CANCELLED:
      return 409;
    case ERROR_CODES.TOO_LARGE:
      return 413;
    case ERROR_CODES.SIDECAR_OFFLINE:
    case ERROR_CODES.SIDECAR_UNAVAILABLE:
      return 503;
    case ERROR_CODES.DEADLINE_EXCEEDED:
      return 504;
    case ERROR_CODES.UNSUPPORTED:
    case ERROR_CODES.DRIVER_UNAVAILABLE:
    case ERROR_CODES.RECURSION_BLOCKED:
      return 501;
    default:
      return 500;
  }
}

function readJsonBodyLimited(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: ContractError) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        req.resume();
        fail(
          new ContractError(
            ERROR_CODES.TOO_LARGE,
            `JSON 请求体超过上限（${maxBytes} 字节）。`,
            { reason: 'body_too_large' },
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    req.on('error', (cause) => {
      fail(new ContractError(ERROR_CODES.INVALID_INPUT, '读取 HTTP 请求体失败。', { cause }));
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw.length === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(
            new ContractError(ERROR_CODES.INVALID_INPUT, 'HTTP 请求体必须为 JSON 对象。', {
              reason: 'invalid_json_object',
            }),
          );
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (cause) {
        reject(
          new ContractError(ERROR_CODES.INVALID_INPUT, 'HTTP 请求体非合法 JSON。', {
            cause,
            reason: 'invalid_json',
          }),
        );
      }
    });
  });
}

export async function createSidecarHttpServer(
  options: SidecarHttpServerOptions,
): Promise<SidecarHttpServerHandle> {
  const { instanceId, profile, startedAt, driverIds, service, getActivityCounts } = options;
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  let boundPort = 0;
  let draining = false;
  let activeHttpRequests = 0;
  let activeHandlers = 0;
  let shutdownTriggered = false;
  let idleTimer: NodeJS.Timeout | null = null;
  let serverClosed = false;

  const baseHeaders = (): Record<string, string> => ({
    'content-type': 'application/json; charset=utf-8',
    'X-Overseer-Version': OVERSEER_VERSION,
    'X-Overseer-Instance-Id': instanceId,
    [PROFILE_HEADER]: profile,
  });

  const sendJson = (res: http.ServerResponse, statusCode: number, payload: unknown): void => {
    if (res.writableEnded) return;
    res.writeHead(statusCode, baseHeaders());
    res.end(JSON.stringify(payload));
  };

  const triggerShutdownOnce = (): void => {
    if (shutdownTriggered) return;
    shutdownTriggered = true;
    clearIdleTimer();
    void options.onDrainShutdown();
  };

  const clearIdleTimer = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  /**
   * 原子排空门禁：
   * 同步置 draining = true 后校验活跃 HTTP 请求数与在途 Run/引擎任务（单独 waiting Case 不阻塞排空）；
   * 若忙则同步回滚 draining = false 并返回 false。
   */
  const tryEnterAtomicDrain = (allowedHttpRequests: number): boolean => {
    if (draining) return false;
    draining = true;
    const counts = getActivityCounts();
    const busy =
      activeHttpRequests > allowedHttpRequests ||
      activeHandlers > allowedHttpRequests ||
      counts.activeRuns > 0 ||
      counts.inFlightTasks > 0;
    if (busy) {
      draining = false;
      return false;
    }
    return true;
  };

  const armIdleTimer = (): void => {
    clearIdleTimer();
    if (idleTimeoutMs <= 0 || serverClosed || draining) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (serverClosed || draining) return;
      if (tryEnterAtomicDrain(0)) {
        triggerShutdownOnce();
      } else {
        armIdleTimer();
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const server = http.createServer((req, res) => {
    // 在任何 await / 读 body 前同步递增：activeHttpRequests 跟踪 HTTP 响应，activeHandlers 跟踪异步业务执行直到结束（防止客户端提前断连绕过排空）
    activeHttpRequests += 1;
    activeHandlers += 1;
    let decremented = false;
    const decrementOnce = () => {
      if (decremented) return;
      decremented = true;
      activeHttpRequests = Math.max(0, activeHttpRequests - 1);
    };
    res.once('finish', decrementOnce);
    res.once('close', decrementOnce);

    void handleRequest(req, res).finally(() => {
      activeHandlers = Math.max(0, activeHandlers - 1);
    });
  });

  async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // 1. 强校验本地回环地址、拒绝 Origin、强校验 Host: 127.0.0.1:<port>
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      sendJson(res, 403, {
        ok: false,
        instanceId,
        profile,
        ipcMajor: IPC_MAJOR,
        error: { code: ERROR_CODES.INVALID_INPUT, message: '仅允许 127.0.0.1 回环地址访问。' },
      });
      return;
    }

    if (req.headers['origin'] !== undefined) {
      sendJson(res, 403, {
        ok: false,
        instanceId,
        profile,
        ipcMajor: IPC_MAJOR,
        error: { code: ERROR_CODES.INVALID_INPUT, message: '拒绝携带 Origin 头的请求。' },
      });
      return;
    }

    const expectedHost = `127.0.0.1:${boundPort}`;
    if (req.headers['host'] !== expectedHost) {
      sendJson(res, 403, {
        ok: false,
        instanceId,
        profile,
        ipcMajor: IPC_MAJOR,
        error: {
          code: ERROR_CODES.INVALID_INPUT,
          message: `非法 Host 头：期望 ${expectedHost}，收到 ${String(req.headers['host'])}。`,
        },
      });
      return;
    }

    // 2. 双向实例与 profile 隔离校验
    const headerInstance = req.headers[INSTANCE_ID_HEADER];
    const requestedInstanceId = Array.isArray(headerInstance) ? headerInstance[0] : headerInstance;
    const headerProfile = req.headers[PROFILE_HEADER];
    const requestedProfile = Array.isArray(headerProfile) ? headerProfile[0] : headerProfile;

    if (requestedInstanceId !== undefined && requestedInstanceId !== instanceId) {
      sendJson(res, 409, {
        ok: false,
        instanceId,
        profile,
        ipcMajor: IPC_MAJOR,
        error: {
          code: ERROR_CODES.INSTANCE_MISMATCH,
          message: `instanceId 不匹配：期望 ${instanceId}，收到 ${requestedInstanceId}。`,
        },
      });
      return;
    }

    if (requestedProfile !== undefined && requestedProfile !== profile) {
      sendJson(res, 409, {
        ok: false,
        instanceId,
        profile,
        ipcMajor: IPC_MAJOR,
        error: {
          code: ERROR_CODES.INSTANCE_MISMATCH,
          message: `profile 通道不匹配：当前为 ${profile}，收到 ${requestedProfile}。`,
        },
      });
      return;
    }

    const urlPath = (req.url ?? '/').split('?')[0];

    // 3. GET /v1/health（同时兼容 GET /health）
    if (req.method === 'GET' && (urlPath === '/v1/health' || urlPath === '/health')) {
      if (!draining) armIdleTimer();
      const counts = getActivityCounts();
      sendJson(res, 200, {
        ok: true,
        ready: !draining,
        draining,
        activeRuns: counts.activeRuns,
        activeCases: counts.activeCases,
        waitingCases: counts.waitingCases,
        ipcMajor: IPC_MAJOR,
        features: SIDECAR_FEATURES,
        version: OVERSEER_VERSION,
        instanceId,
        profile,
        port: boundPort,
        host: options.host,
        pid: process.pid,
        startedAt,
        schemaVersion: STORE_SCHEMA_VERSION,
        drivers: driverIds,
      });
      return;
    }

    // 4. POST /v1/admin/reload（校验 ifInstanceId + 原子排空门禁 + 202 后仅触发一次退出）
    if (req.method === 'POST' && urlPath === '/v1/admin/reload') {
      let body: Record<string, unknown>;
      try {
        body = await readJsonBodyLimited(req, MAX_IPC_BODY_BYTES);
      } catch (err) {
        const ce =
          err instanceof ContractError
            ? err
            : new ContractError(ERROR_CODES.INVALID_INPUT, String(err));
        sendJson(res, mapContractErrorToHttpStatus(ce.code), {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: { code: ce.code, message: ce.message, ...(ce.reason ? { reason: ce.reason } : {}) },
        });
        return;
      }

      if (typeof body['ifInstanceId'] !== 'string' || body['ifInstanceId'] !== instanceId) {
        sendJson(res, 409, {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: {
            code: ERROR_CODES.INSTANCE_MISMATCH,
            message: `reload ifInstanceId 缺失或不匹配：期望 ${instanceId}，收到 ${String(body['ifInstanceId'])}。`,
          },
        });
        return;
      }

      if (!tryEnterAtomicDrain(1)) {
        const counts = getActivityCounts();
        sendJson(res, 409, {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: {
            code: ERROR_CODES.BUSY,
            message: draining
              ? 'Sidecar 正在排空中，拒绝重复 reload。'
              : `Sidecar 仍有活跃请求或任务（http=${activeHttpRequests}, runs=${counts.activeRuns}），暂无法排空。`,
            reason: draining ? 'already_draining' : 'sidecar_busy',
          },
        });
        return;
      }

      let exitScheduled = false;
      const scheduleExitAfterFlush = () => {
        if (exitScheduled) return;
        exitScheduled = true;
        setImmediate(() => triggerShutdownOnce());
      };
      res.once('finish', scheduleExitAfterFlush);
      res.once('close', scheduleExitAfterFlush);

      sendJson(res, 202, {
        ok: true,
        accepted: true,
        draining: true,
        instanceId,
        profile,
        ipcMajor: IPC_MAJOR,
      });
      if (res.closed || res.destroyed) {
        scheduleExitAfterFlush();
      }
      return;
    }

    // 5. POST /v1/peer-ask（轮内 peer-mcp 专用通道，完全脱离父 Run #runQueues）
    if (req.method === 'POST' && urlPath === '/v1/peer-ask') {
      if (draining) {
        sendJson(res, 503, {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: {
            code: ERROR_CODES.SIDECAR_OFFLINE,
            message: 'Sidecar 正在排空关闭，未受理轮内问询。',
            reason: 'draining',
          },
        });
        return;
      }
      if (!options.onPeerAsk) {
        sendJson(res, 501, {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: {
            code: ERROR_CODES.UNSUPPORTED,
            message: '当前 Sidecar 未启用轮内 peer-ask 通道。',
            reason: 'peer_ask_unsupported',
          },
        });
        return;
      }

      armIdleTimer();
      let body: Record<string, unknown>;
      try {
        body = await readJsonBodyLimited(req, MAX_IPC_BODY_BYTES);
      } catch (err) {
        const ce =
          err instanceof ContractError
            ? err
            : new ContractError(ERROR_CODES.INVALID_INPUT, String(err));
        sendJson(res, mapContractErrorToHttpStatus(ce.code), {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: { code: ce.code, message: ce.message, ...(ce.reason ? { reason: ce.reason } : {}) },
        });
        return;
      }

      const abortController = new AbortController();
      const onResClose = () => {
        if (!res.writableEnded) abortController.abort();
      };
      res.once('close', onResClose);
      try {
        const data = await options.onPeerAsk(body, { signal: abortController.signal });
        if (!draining) armIdleTimer();
        if (!res.writableEnded && !res.destroyed) {
          sendJson(res, 200, {
            ok: true,
            instanceId,
            profile,
            ipcMajor: IPC_MAJOR,
            data,
          });
        }
      } catch (err) {
        if (!res.writableEnded && !res.destroyed) {
          if (err instanceof ContractError) {
            sendJson(res, mapContractErrorToHttpStatus(err.code), {
              ok: false,
              instanceId,
              profile,
              ipcMajor: IPC_MAJOR,
              error: {
                code: err.code,
                message: err.message,
                ...(err.reason ? { reason: err.reason } : {}),
                ...(err.details ? { details: err.details } : {}),
              },
            });
          } else {
            sendJson(res, 500, {
              ok: false,
              instanceId,
              profile,
              ipcMajor: IPC_MAJOR,
              error: {
                code: ERROR_CODES.INTERNAL_ERROR,
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
        }
      } finally {
        res.off('close', onResClose);
      }
      return;
    }

    // 6. POST /v1/call
    if (req.method === 'POST' && urlPath === '/v1/call') {
      if (draining) {
        sendJson(res, 503, {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: {
            code: ERROR_CODES.SIDECAR_OFFLINE,
            message: 'Sidecar 正在排空关闭，未受理该请求。',
            reason: 'draining',
          },
        });
        return;
      }

      armIdleTimer();
      let body: Record<string, unknown>;
      try {
        body = await readJsonBodyLimited(req, MAX_IPC_BODY_BYTES);
      } catch (err) {
        const ce =
          err instanceof ContractError
            ? err
            : new ContractError(ERROR_CODES.INVALID_INPUT, String(err));
        sendJson(res, mapContractErrorToHttpStatus(ce.code), {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: { code: ce.code, message: ce.message, ...(ce.reason ? { reason: ce.reason } : {}) },
        });
        return;
      }

      if (typeof body['op'] !== 'string' || body['op'].trim().length === 0) {
        sendJson(res, 400, {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: {
            code: ERROR_CODES.INVALID_INPUT,
            message: 'POST /v1/call 必须提供非空字符串 op。',
            reason: 'missing_op',
          },
        });
        return;
      }

      const callReq: SidecarCallRequest = {
        op: body['op'].trim(),
        actor:
          body['actor'] && typeof body['actor'] === 'object' && !Array.isArray(body['actor'])
            ? (body['actor'] as Record<string, unknown>)
            : undefined,
        input:
          body['input'] && typeof body['input'] === 'object' && !Array.isArray(body['input'])
            ? (body['input'] as Record<string, unknown>)
            : undefined,
        sessionRoot: typeof body['sessionRoot'] === 'string' ? body['sessionRoot'] : undefined,
      };

      try {
        const data = await service.handleCall(callReq);
        if (!draining) armIdleTimer();
        sendJson(res, 200, {
          ok: true,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          data,
        });
      } catch (err) {
        if (err instanceof ContractError) {
          sendJson(res, mapContractErrorToHttpStatus(err.code), {
            ok: false,
            instanceId,
            profile,
            ipcMajor: IPC_MAJOR,
            error: {
              code: err.code,
              message: err.message,
              ...(err.reason ? { reason: err.reason } : {}),
              ...(err.details ? { details: err.details } : {}),
            },
          });
          return;
        }
        sendJson(res, 500, {
          ok: false,
          instanceId,
          profile,
          ipcMajor: IPC_MAJOR,
          error: {
            code: ERROR_CODES.INTERNAL_ERROR,
            message: err instanceof Error ? err.message : String(err),
          },
        });
      }
      return;
    }

    sendJson(res, 404, {
      ok: false,
      instanceId,
      profile,
      ipcMajor: IPC_MAJOR,
      error: {
        code: ERROR_CODES.NOT_FOUND,
        message: `未知路由：${req.method ?? 'UNKNOWN'} ${urlPath}`,
      },
    });
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new ContractError(ERROR_CODES.INTERNAL_ERROR, '无法获取 Sidecar HTTP 监听端口。');
  }
  boundPort = address.port;
  armIdleTimer();

  return {
    port: boundPort,
    isDraining: () => draining,
    getActiveHttpRequests: () => activeHttpRequests,
    async close(): Promise<void> {
      if (serverClosed) return;
      serverClosed = true;
      draining = true;
      clearIdleTimer();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
    },
  };
}
