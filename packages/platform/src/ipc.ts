// packages/platform/src/ipc.ts — 统一有界 HTTP IPC 客户端（严格校验 ipcMajor === 4、instanceId 与 profile，明确未投递单次重连、写后绝不重投）

import fs from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  isPluginProfile,
  tryParseSidecarError,
  type PluginProfile,
} from '@ovsr/protocol';

export const INSTANCE_ID_HEADER = 'x-ovsr-instance-id' as const;
export const PROFILE_HEADER = 'x-ovsr-profile' as const;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export type IpcDeliveryDisposition =
  | 'delivered'
  | 'not_delivered_offline'
  | 'not_delivered_stale'
  | 'uncertain';

export type IpcReconnectReason = 'not_delivered_offline' | 'not_delivered_stale';

export interface IpcReconnectTarget {
  readonly host?: string;
  readonly port: number;
  readonly expectedInstanceId?: string;
  readonly expectedProfile?: PluginProfile;
}

export type IpcReconnectHandler = (
  reason: IpcReconnectReason,
) => Promise<IpcReconnectTarget | null>;

export interface SidecarRuntimeInfo {
  readonly host: string;
  readonly port: number;
  readonly pid: number;
  readonly instanceId: string;
  readonly ipcMajor: number;
  readonly profile: PluginProfile;
  readonly version: string;
  readonly startedAt: string;
}

export interface SidecarDiagnosticEntry {
  readonly source: string;
  readonly reason: string;
  readonly count: number;
  readonly lastAt: string;
}

export interface SidecarHealthPayload {
  readonly ok: boolean;
  readonly ready?: boolean;
  readonly draining?: boolean;
  readonly activeRuns?: number;
  readonly activeCases?: number;
  readonly waitingCases?: number;
  readonly features?: readonly string[];
  readonly diagnostics?: readonly SidecarDiagnosticEntry[];
  readonly instanceId: string;
  readonly ipcMajor: number;
  readonly profile: PluginProfile;
  readonly version: string;
  readonly pid: number;
  readonly port?: number;
  readonly startedAt: string;
}

export interface IpcClientOptions {
  readonly host?: string;
  readonly port: number;
  readonly expectedInstanceId?: string;
  readonly expectedProfile?: PluginProfile;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly reconnect?: IpcReconnectHandler;
}

export interface IpcRequestOptions {
  readonly method?: 'GET' | 'POST';
  readonly path: string;
  readonly body?: unknown;
  readonly expectedInstanceId?: string;
  readonly expectedProfile?: PluginProfile;
  readonly isWrite?: boolean;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly reconnect?: IpcReconnectHandler;
}

export interface IpcReloadOptions {
  readonly ifInstanceId?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface IpcReloadResult {
  readonly ok: boolean;
  readonly attempted: boolean;
  readonly aborted?: boolean;
  readonly reloadState: 'accepted' | 'not_attempted' | 'rejected' | 'unknown';
  readonly statusCode?: number;
  readonly body?: unknown;
  readonly message: string;
}

export interface IpcResponse<T = unknown> {
  readonly statusCode: number;
  readonly body: T;
}

/** 读取并结构校验磁盘上的 Sidecar 运行态文件；不存在返回 null，损坏或越代直接 Fail-Closed。 */
export function readRuntimeState(runtimeStatePath: string): SidecarRuntimeInfo | null {
  if (!fs.existsSync(runtimeStatePath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(runtimeStatePath, 'utf8'));
  } catch (cause) {
    throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 运行态文件 JSON 解析失败。', {
      cause,
    });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 运行态文件格式非法。');
  }
  const raw = parsed as Record<string, unknown>;
  if (raw['ipcMajor'] !== IPC_MAJOR) {
    throw new ContractError(
      ERROR_CODES.SIDECAR_PROTOCOL,
      `不兼容的 Sidecar ipcMajor：期望 ${IPC_MAJOR}，实际 ${String(raw['ipcMajor'])}。`,
      { details: { expected: IPC_MAJOR, actual: raw['ipcMajor'] } },
    );
  }
  if (
    typeof raw['host'] !== 'string' ||
    typeof raw['port'] !== 'number' ||
    !Number.isInteger(raw['port']) ||
    raw['port'] <= 0 ||
    typeof raw['pid'] !== 'number' ||
    typeof raw['instanceId'] !== 'string' ||
    raw['instanceId'].length === 0 ||
    !isPluginProfile(raw['profile']) ||
    typeof raw['version'] !== 'string' ||
    typeof raw['startedAt'] !== 'string'
  ) {
    throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 运行态文件缺少必需字段。');
  }

  return {
    host: raw['host'],
    port: raw['port'],
    pid: raw['pid'],
    instanceId: raw['instanceId'],
    ipcMajor: raw['ipcMajor'],
    profile: raw['profile'],
    version: raw['version'],
    startedAt: raw['startedAt'],
  };
}

function assertBaseProtocolEnvelope(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 响应体必须为 JSON 对象。', {
      retryable: false,
      details: { deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition },
    });
  }
  const obj = payload as Record<string, unknown>;
  if (obj['ipcMajor'] !== IPC_MAJOR) {
    throw new ContractError(
      ERROR_CODES.SIDECAR_PROTOCOL,
      `Sidecar 响应协议不兼容：期望 ipcMajor=${IPC_MAJOR}，实际 ${String(obj['ipcMajor'])}。`,
      {
        retryable: false,
        details: {
          expected: IPC_MAJOR,
          actual: obj['ipcMajor'],
          deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition,
        },
      },
    );
  }
  if (typeof obj['instanceId'] !== 'string' || obj['instanceId'].trim().length === 0) {
    throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 响应缺少合法 instanceId。', {
      retryable: false,
      details: { deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition },
    });
  }
  if (obj['profile'] !== undefined && !isPluginProfile(obj['profile'])) {
    throw new ContractError(
      ERROR_CODES.SIDECAR_PROTOCOL,
      `Sidecar 响应包含非法 profile：${String(obj['profile'])}。`,
      {
        retryable: false,
        details: { deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition },
      },
    );
  }
  return obj;
}

function assertProtocolAndIdentity(
  payload: unknown,
  expectedInstanceId: string | undefined,
  expectedProfile: PluginProfile | undefined,
): Record<string, unknown> {
  const obj = assertBaseProtocolEnvelope(payload);
  if (expectedInstanceId !== undefined && obj['instanceId'] !== expectedInstanceId) {
    throw new ContractError(
      ERROR_CODES.INSTANCE_MISMATCH,
      `Sidecar 实例不匹配：期望 ${expectedInstanceId}，实际 ${String(obj['instanceId'])}。`,
      {
        retryable: false,
        details: { expectedInstanceId, actualInstanceId: obj['instanceId'] },
      },
    );
  }
  if (expectedProfile !== undefined && obj['profile'] !== expectedProfile) {
    throw new ContractError(
      ERROR_CODES.INSTANCE_MISMATCH,
      `Sidecar profile 通道不匹配：期望 ${expectedProfile}，实际 ${String(obj['profile'])}。`,
      {
        retryable: false,
        details: { expectedProfile, actualProfile: obj['profile'] },
      },
    );
  }
  return obj;
}

function extractReconnectReason(err: unknown): IpcReconnectReason | null {
  if (!(err instanceof ContractError)) return null;
  const disposition = err.details?.['deliveryDisposition'];
  if (disposition === 'not_delivered_offline' || disposition === 'not_delivered_stale') {
    return disposition;
  }
  return null;
}

export class IpcClient {
  host: string;
  port: number;
  expectedInstanceId?: string;
  expectedProfile?: PluginProfile;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly #reconnect?: IpcReconnectHandler;

  constructor(options: IpcClientOptions) {
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port;
    if (options.expectedInstanceId !== undefined) {
      this.expectedInstanceId = options.expectedInstanceId;
    }
    if (options.expectedProfile !== undefined) {
      this.expectedProfile = options.expectedProfile;
    }
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    if (options.reconnect !== undefined) {
      this.#reconnect = options.reconnect;
    }
  }

  async request<T = unknown>(options: IpcRequestOptions): Promise<IpcResponse<T>> {
    if (options.signal?.aborted) {
      throw new ContractError(ERROR_CODES.CANCELLED, 'Sidecar IPC 请求在发送前已取消。', {
        reason: 'aborted',
        retryable: false,
        details: { aborted: true, attempted: false },
      });
    }

    const reconnect = options.reconnect ?? this.#reconnect;
    const initialExpectedInstanceId = options.expectedInstanceId ?? this.expectedInstanceId;
    const initialExpectedProfile = options.expectedProfile ?? this.expectedProfile;

    try {
      return await this.#requestOnce<T>(options, {
        host: this.host,
        port: this.port,
        expectedInstanceId: initialExpectedInstanceId,
        expectedProfile: initialExpectedProfile,
      });
    } catch (err) {
      if (options.signal?.aborted) {
        throw err;
      }
      const reconnectReason = extractReconnectReason(err);
      if (!reconnect || !reconnectReason) {
        throw err;
      }

      const refreshed = await reconnect(reconnectReason);
      if (!refreshed) {
        throw err;
      }
      if (options.signal?.aborted) {
        throw new ContractError(ERROR_CODES.CANCELLED, 'Sidecar IPC 重连前请求已取消。', {
          reason: 'aborted',
          retryable: false,
          details: { aborted: true, attempted: false },
        });
      }

      // 严禁重连回调跨 profile 切换通道；始终保持首次请求的 expectedProfile 隔离
      if (
        initialExpectedProfile !== undefined &&
        refreshed.expectedProfile !== undefined &&
        refreshed.expectedProfile !== initialExpectedProfile
      ) {
        throw new ContractError(
          ERROR_CODES.INSTANCE_MISMATCH,
          `重连目标 profile 通道不匹配：期望 ${initialExpectedProfile}，重连返回 ${refreshed.expectedProfile}。`,
          {
            retryable: false,
            details: {
              expectedProfile: initialExpectedProfile,
              actualProfile: refreshed.expectedProfile,
            },
          },
        );
      }

      const nextHost = refreshed.host ?? this.host;
      const nextPort = refreshed.port;
      const nextExpectedInstanceId = refreshed.expectedInstanceId ?? initialExpectedInstanceId;
      const nextExpectedProfile = initialExpectedProfile ?? refreshed.expectedProfile;

      this.host = nextHost;
      this.port = nextPort;
      if (refreshed.expectedInstanceId !== undefined) {
        this.expectedInstanceId = refreshed.expectedInstanceId;
      }
      if (
        this.expectedProfile === undefined &&
        initialExpectedProfile === undefined &&
        refreshed.expectedProfile !== undefined
      ) {
        this.expectedProfile = refreshed.expectedProfile;
      }

      return await this.#requestOnce<T>(options, {
        host: nextHost,
        port: nextPort,
        expectedInstanceId: nextExpectedInstanceId,
        expectedProfile: nextExpectedProfile,
      });
    }
  }

  #requestOnce<T>(
    options: IpcRequestOptions,
    target: {
      readonly host: string;
      readonly port: number;
      readonly expectedInstanceId?: string;
      readonly expectedProfile?: PluginProfile;
    },
  ): Promise<IpcResponse<T>> {
    const method = options.method ?? 'GET';
    const { expectedInstanceId, expectedProfile } = target;
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const serializedBody = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const headers: Record<string, string> = {
      accept: 'application/json',
    };
    if (expectedInstanceId !== undefined) {
      headers[INSTANCE_ID_HEADER] = expectedInstanceId;
    }
    if (expectedProfile !== undefined) {
      headers[PROFILE_HEADER] = expectedProfile;
    }
    if (serializedBody !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(serializedBody, 'utf8'));
    }

    return new Promise<IpcResponse<T>>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(
          new ContractError(ERROR_CODES.CANCELLED, 'Sidecar IPC 请求在发送前已取消。', {
            reason: 'aborted',
            retryable: false,
            details: { aborted: true, attempted: false },
          }),
        );
        return;
      }

      let settled = false;
      let requestDispatched = false;
      let boundSocket: Socket | null = null;
      let activeReq: http.ClientRequest | null = null;
      const onConnect = () => {
        requestDispatched = true;
      };

      const onAbort = () => {
        try {
          activeReq?.destroy();
        } catch {
          // 忽略销毁异常
        }
        if (options.isWrite && requestDispatched) {
          fail(
            new ContractError(
              ERROR_CODES.WRITE_UNCERTAIN,
              '写请求发出后被取消，状态待核实，严禁自动重投；请改用只读查询确认。',
              {
                reason: 'aborted',
                retryable: false,
                details: {
                  aborted: true,
                  attempted: true,
                  deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition,
                },
              },
            ),
          );
          return;
        }
        fail(
          new ContractError(ERROR_CODES.CANCELLED, 'Sidecar IPC 请求已取消。', {
            reason: 'aborted',
            retryable: false,
            details: { aborted: true, attempted: requestDispatched },
          }),
        );
      };

      const cleanupListeners = () => {
        if (boundSocket) {
          boundSocket.off('connect', onConnect);
          boundSocket = null;
        }
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      const succeed = (response: IpcResponse<T>) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        resolve(response);
      };

      const fail = (err: ContractError) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        reject(err);
      };

      const req = http.request(
        {
          host: target.host,
          port: target.port,
          path: options.path,
          method,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          res.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > this.maxResponseBytes) {
              req.destroy();
              fail(
                new ContractError(
                  ERROR_CODES.TOO_LARGE,
                  `Sidecar 响应超过最大字节限制（${this.maxResponseBytes}），请缩小查询范围或刷新。`,
                  {
                    reason: 'response_too_large',
                    details: {
                      deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition,
                      next: 'refresh',
                    },
                  },
                ),
              );
              return;
            }
            chunks.push(chunk);
          });

          res.on('end', () => {
            if (settled) return;
            const rawText = Buffer.concat(chunks).toString('utf8');
            let parsed: unknown;
            try {
              parsed = JSON.parse(rawText);
            } catch (cause) {
              fail(
                new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 响应非合法 JSON。', {
                  cause,
                  retryable: false,
                  details: { deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition },
                }),
              );
              return;
            }

            let obj: Record<string, unknown>;
            try {
              // 任何响应（含 503/409）先核验非数组对象、ipcMajor === 4 与合法非空 instanceId
              obj = assertBaseProtocolEnvelope(parsed);
            } catch (err) {
              fail(
                err instanceof ContractError
                  ? err
                  : new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 响应协议校验失败。', {
                      cause: err,
                      retryable: false,
                      details: { deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition },
                    }),
              );
              return;
            }

            const statusCode = res.statusCode ?? 0;
            const parsedErr = tryParseSidecarError(obj);

            // 503 + 合法 body SIDECAR_OFFLINE：仅同 profile 通道（或未限定 profile）允许归类 not_delivered_offline
            if (statusCode === 503 && parsedErr?.code === ERROR_CODES.SIDECAR_OFFLINE) {
              if (expectedProfile === undefined || obj['profile'] === expectedProfile) {
                fail(
                  new ContractError(
                    ERROR_CODES.SIDECAR_OFFLINE,
                    parsedErr.message || 'Sidecar 正在排空或已离线，请求未被受理。',
                    {
                      reason: parsedErr.reason,
                      retryable: true,
                      details: {
                        ...parsedErr.details,
                        deliveryDisposition: 'not_delivered_offline' satisfies IpcDeliveryDisposition,
                        statusCode,
                      },
                    },
                  ),
                );
                return;
              }
            }

            // 409 + 明确实例/profile 失配证据：明确未投递（not_delivered_stale），允许至多重连一次；
            // 若调用方限定 expectedProfile 而响应缺失合法 profile，不得视作有效 stale 重连；
            // 业务 409（无失配证据）严禁自动重投，正常校验协议后返回给调用方。
            if (statusCode === 409 && (expectedProfile === undefined || isPluginProfile(obj['profile']))) {
              const hasExplicitMismatchCode = parsedErr?.code === ERROR_CODES.INSTANCE_MISMATCH;
              const hasInstanceMismatchEvidence =
                expectedInstanceId !== undefined && obj['instanceId'] !== expectedInstanceId;
              const hasProfileMismatchEvidence =
                expectedProfile !== undefined &&
                typeof obj['profile'] === 'string' &&
                obj['profile'] !== expectedProfile;

              if (
                hasExplicitMismatchCode ||
                hasInstanceMismatchEvidence ||
                hasProfileMismatchEvidence
              ) {
                fail(
                  new ContractError(
                    ERROR_CODES.INSTANCE_MISMATCH,
                    parsedErr?.message ?? 'Sidecar 拒绝了不匹配的实例或 profile。',
                    {
                      reason: parsedErr?.reason,
                      retryable: true,
                      details: {
                        deliveryDisposition: 'not_delivered_stale' satisfies IpcDeliveryDisposition,
                        statusCode,
                        expectedInstanceId,
                        actualInstanceId: obj['instanceId'],
                        expectedProfile,
                        actualProfile: obj['profile'],
                      },
                    },
                  ),
                );
                return;
              }
            }

            try {
              assertProtocolAndIdentity(obj, expectedInstanceId, expectedProfile);
            } catch (err) {
              fail(
                err instanceof ContractError
                  ? err
                  : new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 响应协议校验失败。', {
                      cause: err,
                      retryable: false,
                    }),
              );
              return;
            }

            succeed({ statusCode, body: parsed as T });
          });

          res.on('error', (cause) => {
            if (options.isWrite) {
              fail(
                new ContractError(
                  ERROR_CODES.WRITE_UNCERTAIN,
                  '写请求发出后响应流中断，状态待核实，严禁自动重投；请改用只读查询确认。',
                  {
                    cause,
                    retryable: false,
                    details: { deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition },
                  },
                ),
              );
              return;
            }
            fail(
              new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, '读取 Sidecar 响应失败。', {
                cause,
                retryable: true,
              }),
            );
          });
        },
      );

      activeReq = req;
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      req.on('socket', (socket) => {
        if (req.reusedSocket || (!socket.connecting && Boolean(socket.remoteAddress))) {
          requestDispatched = true;
          return;
        }
        boundSocket = socket;
        socket.once('connect', onConnect);
      });

      req.once('finish', () => {
        if (req.socket && !req.socket.connecting && Boolean(req.socket.remoteAddress)) {
          requestDispatched = true;
        }
      });

      req.on('timeout', () => {
        req.destroy();
        if (options.isWrite && requestDispatched) {
          fail(
            new ContractError(
              ERROR_CODES.WRITE_UNCERTAIN,
              '写请求发出后超时，状态待核实，严禁自动重投；请改用只读查询确认。',
              {
                retryable: false,
                details: { deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition },
              },
            ),
          );
          return;
        }
        fail(
          new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, `Sidecar IPC 请求超时（${timeoutMs}ms）。`, {
            retryable: !options.isWrite,
          }),
        );
      });

      req.on('error', (cause: NodeJS.ErrnoException) => {
        const undeliveredCodes = new Set(['ECONNREFUSED', 'ENOENT', 'EHOSTUNREACH']);
        const clearlyUndelivered = !requestDispatched || undeliveredCodes.has(cause.code ?? '');
        if (options.isWrite && !clearlyUndelivered) {
          fail(
            new ContractError(
              ERROR_CODES.WRITE_UNCERTAIN,
              '写请求发出后连接中断，状态待核实，严禁自动重投；请改用只读查询确认。',
              {
                cause,
                retryable: false,
                details: { deliveryDisposition: 'uncertain' satisfies IpcDeliveryDisposition },
              },
            ),
          );
          return;
        }
        fail(
          new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, `无法连接 Sidecar：${cause.message}`, {
            cause,
            retryable: true,
            details: {
              undelivered: clearlyUndelivered,
              ...(clearlyUndelivered
                ? { deliveryDisposition: 'not_delivered_offline' satisfies IpcDeliveryDisposition }
                : {}),
            },
          }),
        );
      });

      if (serializedBody !== undefined) {
        req.write(serializedBody);
      }
      req.end();
    });
  }

  async health(expectedInstanceId?: string, signal?: AbortSignal): Promise<SidecarHealthPayload> {
    const res = await this.request<SidecarHealthPayload>({
      method: 'GET',
      path: '/v1/health',
      expectedInstanceId,
      signal,
    });
    if (res.statusCode !== 200 || res.body.ok !== true) {
      throw new ContractError(
        ERROR_CODES.SIDECAR_UNAVAILABLE,
        `Sidecar /v1/health 返回异常状态：HTTP ${res.statusCode}`,
      );
    }
    return res.body;
  }

  /** 请求 Sidecar 有界重载：预取消时诚实返回 attempted=false / not_attempted，绝不发起网络请求。 */
  async requestReload(options: IpcReloadOptions = {}): Promise<IpcReloadResult> {
    if (options.signal?.aborted) {
      return {
        ok: false,
        attempted: false,
        aborted: true,
        reloadState: 'not_attempted',
        message: 'Sidecar 重载请求在发送前已取消。',
      };
    }
    const ifInstanceId = options.ifInstanceId ?? this.expectedInstanceId;
    try {
      const res = await this.request({
        method: 'POST',
        path: '/v1/admin/reload',
        body: ifInstanceId ? { ifInstanceId } : {},
        expectedInstanceId: ifInstanceId,
        isWrite: true,
        timeoutMs: options.timeoutMs,
        signal: options.signal,
      });
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return {
          ok: true,
          attempted: true,
          reloadState: 'accepted',
          statusCode: res.statusCode,
          body: res.body,
          message: 'Sidecar 已受理重载请求。',
        };
      }
      return {
        ok: false,
        attempted: true,
        reloadState: 'rejected',
        statusCode: res.statusCode,
        body: res.body,
        message: `Sidecar 拒绝了重载请求（HTTP ${res.statusCode}）。`,
      };
    } catch (err) {
      if (err instanceof ContractError) {
        const aborted = err.reason === 'aborted' || err.details?.['aborted'] === true;
        const attempted = err.details?.['attempted'] !== false;
        return {
          ok: false,
          attempted,
          ...(aborted ? { aborted: true } : {}),
          reloadState: !attempted ? 'not_attempted' : 'unknown',
          message: err.message,
        };
      }
      return {
        ok: false,
        attempted: true,
        reloadState: 'unknown',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }
}
