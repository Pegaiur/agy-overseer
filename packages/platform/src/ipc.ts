// packages/platform/src/ipc.ts — 统一有界 HTTP IPC 客户端（严格校验 ipcMajor === 4、instanceId 与 profile，Fail-Closed）

import fs from 'node:fs';
import http from 'node:http';
import type { Socket } from 'node:net';
import {
  ContractError,
  ERROR_CODES,
  IPC_MAJOR,
  isPluginProfile,
  type PluginProfile,
} from '@ovsr/protocol';

export const INSTANCE_ID_HEADER = 'x-ovsr-instance-id' as const;
export const PROFILE_HEADER = 'x-ovsr-profile' as const;
const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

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

export interface SidecarHealthPayload {
  readonly ok: boolean;
  readonly instanceId: string;
  readonly ipcMajor: number;
  readonly profile: PluginProfile;
  readonly version: string;
  readonly pid: number;
  readonly startedAt: string;
}

export interface IpcClientOptions {
  readonly host?: string;
  readonly port: number;
  readonly expectedInstanceId?: string;
  readonly expectedProfile?: PluginProfile;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface IpcRequestOptions {
  readonly method?: 'GET' | 'POST';
  readonly path: string;
  readonly body?: unknown;
  readonly expectedInstanceId?: string;
  readonly expectedProfile?: PluginProfile;
  readonly isWrite?: boolean;
  readonly timeoutMs?: number;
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
  if (!parsed || typeof parsed !== 'object') {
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

function assertProtocolAndIdentity(
  payload: unknown,
  expectedInstanceId: string | undefined,
  expectedProfile: PluginProfile | undefined,
): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') {
    throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 响应体必须为 JSON 对象。');
  }
  const obj = payload as Record<string, unknown>;
  if (obj['ipcMajor'] !== IPC_MAJOR) {
    throw new ContractError(
      ERROR_CODES.SIDECAR_PROTOCOL,
      `Sidecar 响应协议不兼容：期望 ipcMajor=${IPC_MAJOR}，实际 ${String(obj['ipcMajor'])}。`,
      { details: { expected: IPC_MAJOR, actual: obj['ipcMajor'] } },
    );
  }
  if (typeof obj['instanceId'] !== 'string' || obj['instanceId'].length === 0) {
    throw new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 响应缺少 instanceId。');
  }
  if (expectedInstanceId !== undefined && obj['instanceId'] !== expectedInstanceId) {
    throw new ContractError(
      ERROR_CODES.INSTANCE_MISMATCH,
      `Sidecar 实例不匹配：期望 ${expectedInstanceId}，实际 ${obj['instanceId']}。`,
      { details: { expectedInstanceId, actualInstanceId: obj['instanceId'] } },
    );
  }
  if (expectedProfile !== undefined && obj['profile'] !== expectedProfile) {
    throw new ContractError(
      ERROR_CODES.INSTANCE_MISMATCH,
      `Sidecar profile 通道不匹配：期望 ${expectedProfile}，实际 ${String(obj['profile'])}。`,
      { details: { expectedProfile, actualProfile: obj['profile'] } },
    );
  }
  return obj;
}

export class IpcClient {
  readonly host: string;
  readonly port: number;
  readonly expectedInstanceId?: string;
  readonly expectedProfile?: PluginProfile;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;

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
  }

  async request<T = unknown>(options: IpcRequestOptions): Promise<IpcResponse<T>> {
    const method = options.method ?? 'GET';
    const expectedInstanceId = options.expectedInstanceId ?? this.expectedInstanceId;
    const expectedProfile = options.expectedProfile ?? this.expectedProfile;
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

    return await new Promise<IpcResponse<T>>((resolve, reject) => {
      let settled = false;
      let requestDispatched = false;
      let boundSocket: Socket | null = null;
      const onConnect = () => {
        requestDispatched = true;
      };

      const cleanupSocketListener = () => {
        if (boundSocket) {
          boundSocket.off('connect', onConnect);
          boundSocket = null;
        }
      };

      const succeed = (response: IpcResponse<T>) => {
        if (settled) return;
        settled = true;
        cleanupSocketListener();
        resolve(response);
      };

      const fail = (err: ContractError) => {
        if (settled) return;
        settled = true;
        cleanupSocketListener();
        reject(err);
      };

      const req = http.request(
        {
          host: this.host,
          port: this.port,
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
                  ERROR_CODES.SIDECAR_PROTOCOL,
                  `Sidecar 响应超过最大字节限制（${this.maxResponseBytes}）。`,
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
                }),
              );
              return;
            }

            const statusCode = res.statusCode ?? 0;
            if (statusCode === 409) {
              const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
              const errObj =
                obj['error'] && typeof obj['error'] === 'object'
                  ? (obj['error'] as Record<string, unknown>)
                  : {};
              if (errObj['code'] === ERROR_CODES.INSTANCE_MISMATCH) {
                fail(
                  new ContractError(
                    ERROR_CODES.INSTANCE_MISMATCH,
                    String(errObj['message'] ?? 'Sidecar 拒绝了不匹配的实例或 profile。'),
                    {
                      details: {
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
              assertProtocolAndIdentity(parsed, expectedInstanceId, expectedProfile);
            } catch (err) {
              fail(
                err instanceof ContractError
                  ? err
                  : new ContractError(ERROR_CODES.SIDECAR_PROTOCOL, 'Sidecar 响应协议校验失败。', {
                      cause: err,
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
                  { cause, retryable: false },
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
              { retryable: false },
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
        if (options.isWrite && requestDispatched && !undeliveredCodes.has(cause.code ?? '')) {
          fail(
            new ContractError(
              ERROR_CODES.WRITE_UNCERTAIN,
              '写请求发出后连接中断，状态待核实，严禁自动重投；请改用只读查询确认。',
              { cause, retryable: false },
            ),
          );
          return;
        }
        fail(
          new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, `无法连接 Sidecar：${cause.message}`, {
            cause,
            retryable: true,
            details: { undelivered: !requestDispatched || undeliveredCodes.has(cause.code ?? '') },
          }),
        );
      });

      if (serializedBody !== undefined) {
        req.write(serializedBody);
      }
      req.end();
    });
  }

  async health(expectedInstanceId?: string): Promise<SidecarHealthPayload> {
    const res = await this.request<SidecarHealthPayload>({
      method: 'GET',
      path: '/health',
      expectedInstanceId,
    });
    if (res.statusCode !== 200 || res.body.ok !== true) {
      throw new ContractError(
        ERROR_CODES.SIDECAR_UNAVAILABLE,
        `Sidecar /health 返回异常状态：HTTP ${res.statusCode}`,
      );
    }
    return res.body;
  }
}
