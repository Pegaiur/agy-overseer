// packages/platform/src/legacy-sidecar.ts — 现役 v4.3.0 旧版 Sidecar（sidecar-ipc.json）活跃探测、Fail-Closed 阻断与显式排空辅助

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';

const LEGACY_DESCRIPTOR_FILE = 'sidecar-ipc.json';
const MAX_LEGACY_DESCRIPTOR_BYTES = 64 * 1024;
const MAX_LEGACY_HTTP_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_LEGACY_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_LEGACY_DRAIN_TIMEOUT_MS = 8_000;

export interface LegacySidecarDescriptor {
  readonly port: number;
  readonly instanceId: string;
  readonly ipcMajor?: number;
  readonly version?: string;
}

export type LegacySidecarProbeResult =
  | {
      readonly active: true;
      readonly descriptorPath: string;
      readonly port: number;
      readonly instanceId: string;
      readonly version: string | null;
      readonly activeRuns: number | null;
      readonly activeCases: number | null;
      readonly draining: boolean | null;
    }
  | {
      readonly active: false;
    };

export interface DrainLegacySidecarResult {
  readonly hadLegacy: boolean;
  readonly drained: boolean;
  readonly instanceId?: string;
  readonly version?: string | null;
}

type LegacyDescriptorReadResult =
  | { readonly state: 'missing' }
  | {
      readonly state: 'ok';
      readonly descriptorPath: string;
      readonly descriptor: LegacySidecarDescriptor;
    }
  | { readonly state: 'corrupt'; readonly reason: string };

function readLegacyDescriptorSafe(pluginDataDir: string): LegacyDescriptorReadResult {
  const descriptorPath = path.join(pluginDataDir, LEGACY_DESCRIPTOR_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(descriptorPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
      return { state: 'missing' };
    }
    return { state: 'corrupt', reason: 'descriptor_stat_failed' };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { state: 'corrupt', reason: 'descriptor_not_regular_file' };
  }
  if (stat.size <= 0 || stat.size > MAX_LEGACY_DESCRIPTOR_BYTES) {
    return { state: 'corrupt', reason: 'descriptor_invalid_size' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
  } catch {
    return { state: 'corrupt', reason: 'descriptor_invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { state: 'corrupt', reason: 'descriptor_invalid_shape' };
  }
  const obj = parsed as Record<string, unknown>;
  const port = obj['port'];
  const instanceId = obj['instanceId'];
  if (
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    typeof instanceId !== 'string' ||
    instanceId.trim().length === 0
  ) {
    return { state: 'corrupt', reason: 'descriptor_missing_fields' };
  }
  return {
    state: 'ok',
    descriptorPath,
    descriptor: {
      port,
      instanceId: instanceId.trim(),
      ipcMajor: typeof obj['ipcMajor'] === 'number' ? obj['ipcMajor'] : undefined,
      version: typeof obj['version'] === 'string' ? obj['version'] : undefined,
    },
  };
}

type LegacyHttpResult =
  | {
      readonly ok: true;
      readonly statusCode: number;
      readonly body: Record<string, unknown> | null;
      readonly rawBody: string;
    }
  | {
      readonly ok: false;
      readonly reason: 'conn_refused' | 'timeout' | 'network_error' | 'too_large';
    };

function requestLegacyJson(options: {
  readonly port: number;
  readonly method: 'GET' | 'POST';
  readonly urlPath: string;
  readonly body?: Record<string, unknown>;
  readonly timeoutMs: number;
}): Promise<LegacyHttpResult> {
  const serialized = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const headers: Record<string, string> = {
    accept: 'application/json',
    host: `127.0.0.1:${options.port}`,
  };
  if (serialized !== undefined) {
    headers['content-type'] = 'application/json';
    headers['content-length'] = String(Buffer.byteLength(serialized, 'utf8'));
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: LegacyHttpResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.urlPath,
        method: options.method,
        headers,
        timeout: options.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_LEGACY_HTTP_RESPONSE_BYTES) {
            req.destroy();
            finish({ ok: false, reason: 'too_large' });
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const rawBody = Buffer.concat(chunks).toString('utf8');
          let parsedBody: Record<string, unknown> | null = null;
          if (rawBody.trim().length > 0) {
            try {
              const parsed = JSON.parse(rawBody);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                parsedBody = parsed as Record<string, unknown>;
              }
            } catch {
              // 保留 HTTP 状态码供调用方 Fail-Closed 判定，不吞掉 409/5xx 等错误响应
            }
          }
          finish({
            ok: true,
            statusCode: res.statusCode ?? 0,
            body: parsedBody,
            rawBody,
          });
        });
        res.on('error', () => finish({ ok: false, reason: 'network_error' }));
      },
    );

    req.on('timeout', () => {
      req.destroy();
      finish({ ok: false, reason: 'timeout' });
    });
    req.on('error', (err: NodeJS.ErrnoException) => {
      finish({ ok: false, reason: err?.code === 'ECONNREFUSED' ? 'conn_refused' : 'network_error' });
    });
    if (serialized !== undefined) {
      req.write(serialized);
    }
    req.end();
  });
}

type LegacyHealthCheckState =
  | { readonly state: 'active'; readonly probe: Extract<LegacySidecarProbeResult, { active: true }> }
  | { readonly state: 'offline' }
  | { readonly state: 'unhealthy'; readonly reason: string };

async function probeLegacyHealthState(
  pluginDataDir: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<LegacyHealthCheckState> {
  const loaded = readLegacyDescriptorSafe(pluginDataDir);
  if (loaded.state === 'missing') return { state: 'offline' };
  if (loaded.state === 'corrupt') return { state: 'unhealthy', reason: loaded.reason };

  const timeoutMs = options.timeoutMs ?? DEFAULT_LEGACY_PROBE_TIMEOUT_MS;
  const resp = await requestLegacyJson({
    port: loaded.descriptor.port,
    method: 'GET',
    urlPath: '/v1/health',
    timeoutMs,
  });
  if (!resp.ok) {
    if (resp.reason === 'conn_refused') return { state: 'offline' };
    return { state: 'unhealthy', reason: resp.reason };
  }
  if (resp.statusCode !== 200) {
    return { state: 'unhealthy', reason: `http_${resp.statusCode}` };
  }
  if (!resp.body) {
    return { state: 'unhealthy', reason: 'malformed_json' };
  }
  if (resp.body['ok'] !== true) {
    return { state: 'unhealthy', reason: 'health_not_ok' };
  }
  const reportedInstanceId = resp.body['instanceId'];
  if (typeof reportedInstanceId !== 'string' || reportedInstanceId.trim().length === 0) {
    return { state: 'unhealthy', reason: 'missing_instance_id' };
  }
  if (reportedInstanceId !== loaded.descriptor.instanceId) {
    // 同端口已被另一可核验实例占用，原旧版实例已退出
    return { state: 'offline' };
  }

  return {
    state: 'active',
    probe: {
      active: true,
      descriptorPath: loaded.descriptorPath,
      port: loaded.descriptor.port,
      instanceId: loaded.descriptor.instanceId,
      version:
        typeof resp.body['version'] === 'string'
          ? resp.body['version']
          : (loaded.descriptor.version ?? null),
      activeRuns: typeof resp.body['activeRuns'] === 'number' ? resp.body['activeRuns'] : null,
      activeCases: typeof resp.body['activeCases'] === 'number' ? resp.body['activeCases'] : null,
      draining: typeof resp.body['draining'] === 'boolean' ? resp.body['draining'] : null,
    },
  };
}

/**
 * 探测 pluginDataDir 是否存在活跃运行的旧版（v4.3.0）Sidecar（sidecar-ipc.json + /v1/health 实例核验）。
 * 仅当 HTTP 200 且 ok===true 且 instanceId 与描述文件严格一致时判为活跃，彻底避免陈旧文件或端口复用误判。
 */
export async function probeActiveLegacySidecar(
  pluginDataDir: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<LegacySidecarProbeResult> {
  const checked = await probeLegacyHealthState(pluginDataDir, options);
  return checked.state === 'active' ? checked.probe : { active: false };
}

/** 启动前 Fail-Closed 阻断：检测到活跃或健康状态不确定的旧版 Sidecar 时立即抛 BUSY，防止新旧双 Sidecar 并发写库。 */
export async function assertNoActiveLegacySidecar(
  pluginDataDir: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<void> {
  const checked = await probeLegacyHealthState(pluginDataDir, options);
  if (checked.state === 'offline') return;
  if (checked.state === 'unhealthy') {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `检测到旧版 Sidecar 健康检查异常（${checked.reason}），无法确认旧实例已停稳，拒绝并发启动。`,
      {
        reason: 'legacy_sidecar_uncertain',
        details: { healthState: checked.reason, next: 'check_sidecar' },
      },
    );
  }
  const probe = checked.probe;

  const verText = probe.version ? `v${probe.version}` : 'legacy';
  throw new ContractError(
    ERROR_CODES.BUSY,
    `检测到旧版 Sidecar（${verText}, port=${probe.port}, instanceId=${probe.instanceId}）仍在运行，禁止双 Sidecar 并发访问账本；请先排空并停稳旧版 Sidecar 后再启动。`,
    {
      reason: 'legacy_sidecar_active',
      details: {
        legacyInstanceId: probe.instanceId,
        legacyPort: probe.port,
        legacyVersion: probe.version,
        activeRuns: probe.activeRuns,
        activeCases: probe.activeCases,
        draining: probe.draining,
        next: 'check_sidecar',
      },
    },
  );
}

/** 显式排空旧版 Sidecar（仅用于切换前准备/演练工具，绝不由运行时静默调用）。 */
export async function drainLegacySidecar(
  pluginDataDir: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<DrainLegacySidecarResult> {
  const checked = await probeLegacyHealthState(pluginDataDir, {
    timeoutMs: Math.min(options.timeoutMs ?? DEFAULT_LEGACY_PROBE_TIMEOUT_MS, 2_000),
  });
  if (checked.state === 'offline') {
    return { hadLegacy: false, drained: false };
  }
  if (checked.state === 'unhealthy') {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `旧版 Sidecar 健康状态不确定（${checked.reason}），无法判定是否已停稳。`,
      {
        reason: 'legacy_sidecar_uncertain',
        details: { healthState: checked.reason },
      },
    );
  }
  const probe = checked.probe;

  const totalTimeoutMs = options.timeoutMs ?? DEFAULT_LEGACY_DRAIN_TIMEOUT_MS;
  if ((probe.activeRuns ?? 0) > 0) {
    throw new ContractError(
      ERROR_CODES.BUSY,
      `旧版 Sidecar 仍有 ${probe.activeRuns} 个活跃运行未结束，拒绝排空停旧。`,
      {
        reason: 'legacy_sidecar_busy',
        details: {
          legacyInstanceId: probe.instanceId,
          legacyPort: probe.port,
          activeRuns: probe.activeRuns,
        },
      },
    );
  }

  const resp = await requestLegacyJson({
    port: probe.port,
    method: 'POST',
    urlPath: '/v1/admin/reload',
    body: { ifInstanceId: probe.instanceId },
    timeoutMs: Math.min(totalTimeoutMs, 3_000),
  });
  if (!resp.ok) {
    if (resp.reason !== 'conn_refused') {
      throw new ContractError(
        ERROR_CODES.SIDECAR_PROTOCOL,
        `请求旧版 Sidecar 排空失败（${resp.reason}）。`,
        {
          reason: 'legacy_sidecar_reload_failed',
          details: { legacyInstanceId: probe.instanceId, legacyPort: probe.port, error: resp.reason },
        },
      );
    }
  } else if (resp.statusCode === 409) {
    const errMsg =
      (resp.body?.['error'] as Record<string, unknown> | undefined)?.['message'] ??
      (resp.rawBody.trim() || 'busy');
    throw new ContractError(
      ERROR_CODES.BUSY,
      `旧版 Sidecar 拒绝排空（HTTP 409）：${String(errMsg)}`,
      {
        reason: 'legacy_sidecar_busy',
        details: { legacyInstanceId: probe.instanceId, legacyPort: probe.port },
      },
    );
  } else if (resp.statusCode !== 200 && resp.statusCode !== 202) {
    throw new ContractError(
      ERROR_CODES.SIDECAR_PROTOCOL,
      `旧版 Sidecar 排空响应异常（HTTP ${resp.statusCode}）。`,
      {
        reason: 'legacy_sidecar_reload_unexpected',
        details: { legacyInstanceId: probe.instanceId, legacyPort: probe.port, statusCode: resp.statusCode },
      },
    );
  }

  const deadline = Date.now() + totalTimeoutMs;
  while (Date.now() < deadline) {
    const check = await probeLegacyHealthState(pluginDataDir, { timeoutMs: 500 });
    if (check.state === 'offline') {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const recheck = await probeLegacyHealthState(pluginDataDir, { timeoutMs: 500 });
      if (recheck.state === 'offline') {
        return {
          hadLegacy: true,
          drained: true,
          instanceId: probe.instanceId,
          version: probe.version,
        };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  throw new ContractError(
    ERROR_CODES.BUSY,
    `等待旧版 Sidecar（instanceId=${probe.instanceId}）排空退出超时（${totalTimeoutMs}ms）。`,
    {
      reason: 'legacy_sidecar_drain_timeout',
      details: { legacyInstanceId: probe.instanceId, legacyPort: probe.port },
    },
  );
}
