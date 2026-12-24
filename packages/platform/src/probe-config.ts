// packages/platform/src/probe-config.ts — 驱动探活超时统一解析（显式入参 > workers.json > 环境变量 > 默认值）

import fs from 'node:fs';
import {
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  MAX_DRIVER_PROBE_TIMEOUT_MS,
  MIN_DRIVER_PROBE_TIMEOUT_MS,
  parseConfiguredProbeTimeoutMs,
} from '@ovsr/protocol';

export {
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  MAX_DRIVER_PROBE_TIMEOUT_MS,
  MIN_DRIVER_PROBE_TIMEOUT_MS,
  parseConfiguredProbeTimeoutMs,
};

export const DRIVER_PROBE_TIMEOUT_ENV_KEY = 'OVSR_DRIVER_PROBE_TIMEOUT_MS' as const;
const MAX_WORKERS_CONFIG_SYNC_READ_BYTES = 1024 * 1024;
const STRICT_DIGITS_RE = /^\d+$/;

function readEnvCaseInsensitive(
  env: Readonly<Record<string, unknown>>,
  keyName: string,
): string | undefined {
  if (typeof env[keyName] === 'string') return env[keyName];
  const upper = keyName.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

/** 从环境变量解析合法驱动探活超时（毫秒，严格校验 [1000, 60000] 安全整数，非法值忽略返回 null）。 */
export function parseEnvDriverProbeTimeoutMs(
  env: Readonly<Record<string, unknown>> = process.env,
): number | null {
  const raw = readEnvCaseInsensitive(env, DRIVER_PROBE_TIMEOUT_ENV_KEY)?.trim();
  if (!raw || !STRICT_DIGITS_RE.test(raw)) return null;
  const num = Number(raw);
  return parseConfiguredProbeTimeoutMs(num);
}

export interface ResolveDriverProbeTimeoutOptions {
  /** 调用方或 workers.json 显式指定的超时（ms）；程序化正数原样采用以兼容短超时测试。 */
  readonly explicitMs?: number | null;
  /** 显式传入 env 时仅查该 env（不泄漏宿主 process.env）；省略时查 process.env。 */
  readonly env?: Readonly<Record<string, unknown>>;
  /** 未配置时的保底默认值（默认 DEFAULT_DRIVER_PROBE_TIMEOUT_MS = 15000ms）。 */
  readonly fallbackMs?: number;
}

/**
 * 解析生效的驱动探活超时（毫秒）：
 * 1. 显式正数 explicitMs（优先支持 workers.json 热配置与程序化注入）；
 * 2. 环境变量 OVSR_DRIVER_PROBE_TIMEOUT_MS（1000–60000ms）；
 * 3. fallbackMs ?? DEFAULT_DRIVER_PROBE_TIMEOUT_MS（15000ms）。
 */
export function resolveDriverProbeTimeoutMs(
  options: ResolveDriverProbeTimeoutOptions = {},
): number {
  if (
    typeof options.explicitMs === 'number' &&
    Number.isFinite(options.explicitMs) &&
    options.explicitMs > 0
  ) {
    return Math.max(1, Math.floor(options.explicitMs));
  }
  const envSource = options.env !== undefined ? options.env : process.env;
  const fromEnv = parseEnvDriverProbeTimeoutMs(envSource);
  if (fromEnv !== null) return fromEnv;
  const fb = options.fallbackMs;
  if (typeof fb === 'number' && Number.isFinite(fb) && fb > 0) {
    return Math.max(1, Math.floor(fb));
  }
  return DEFAULT_DRIVER_PROBE_TIMEOUT_MS;
}

/** 轻量同步读取 workers.json v2 顶层 probeTimeoutMs（供 MCP 对齐 IPC 预算，缺文件或损坏静默返回 null）。 */
export function readWorkersProbeTimeoutMsSync(workersConfigPath: string | undefined): number | null {
  if (!workersConfigPath) return null;
  try {
    const st = fs.statSync(workersConfigPath);
    if (!st.isFile() || st.size > MAX_WORKERS_CONFIG_SYNC_READ_BYTES) return null;
    const parsed = JSON.parse(fs.readFileSync(workersConfigPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec['schemaVersion'] !== 2) return null;
    return parseConfiguredProbeTimeoutMs(rec['probeTimeoutMs']);
  } catch {
    return null;
  }
}
