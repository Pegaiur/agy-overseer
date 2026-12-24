// packages/platform/src/startup-guard.ts — 运行时入口 CLI 参数解析与规范启动诊断守卫

import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { hasWorkerRoleEnv } from './env.ts';

export const STARTUP_GUARD_CODES = Object.freeze({
  PLATFORM_UNSUPPORTED: 'PLATFORM_UNSUPPORTED',
  WORKER_CONTEXT: 'WORKER_CONTEXT',
  NODE_UNSUPPORTED: 'NODE_UNSUPPORTED',
  SQLITE_UNAVAILABLE: 'SQLITE_UNAVAILABLE',
} as const);

export type StartupGuardCode = (typeof STARTUP_GUARD_CODES)[keyof typeof STARTUP_GUARD_CODES];

export const PLUGIN_ROOT_FLAG_PREFIX = '--plugin-root=' as const;
export const PLUGIN_DATA_FLAG_PREFIX = '--plugin-data=' as const;

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 13;
const SUPPORTED_PLATFORMS: ReadonlySet<string> = new Set(['win32', 'darwin', 'linux']);

export interface ParsedPluginCliPaths {
  readonly pluginRoot?: string;
  readonly pluginData?: string;
}

/** 通用 CLI 标志解析（同时支持 --flag=value 与 --flag value）。 */
export function readCliFlag(argv: readonly string[], flagName: string): string | undefined {
  const prefix = `${flagName}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === flagName && i + 1 < argv.length) {
      return argv[i + 1];
    }
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
  }
  return undefined;
}

/** 规范解析插件运行入口的 --plugin-root= 与 --plugin-data= 参数。 */
export function parsePluginCliPaths(argv: readonly string[]): ParsedPluginCliPaths {
  let pluginRoot: string | undefined;
  let pluginData: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg.startsWith(PLUGIN_ROOT_FLAG_PREFIX)) {
      pluginRoot = arg.slice(PLUGIN_ROOT_FLAG_PREFIX.length);
    } else if (arg === '--plugin-root' && i + 1 < argv.length) {
      pluginRoot = argv[i + 1];
      i += 1;
    } else if (arg.startsWith(PLUGIN_DATA_FLAG_PREFIX)) {
      pluginData = arg.slice(PLUGIN_DATA_FLAG_PREFIX.length);
    } else if (arg === '--plugin-data' && i + 1 < argv.length) {
      pluginData = argv[i + 1];
      i += 1;
    }
  }

  return {
    ...(pluginRoot && pluginRoot.trim().length > 0 ? { pluginRoot: pluginRoot.trim() } : {}),
    ...(pluginData && pluginData.trim().length > 0 ? { pluginData: pluginData.trim() } : {}),
  };
}

export function isSupportedNodeVersion(versionText: string): boolean {
  const clean = versionText.trim().replace(/^v/, '');
  const parts = clean.split('.');
  const major = Number(parts[0] ?? '0');
  const minor = Number(parts[1] ?? '0');
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return false;
  if (major > MIN_NODE_MAJOR) return true;
  return major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR;
}

export function formatStartupGuardMessage(code: StartupGuardCode, detail?: string): string {
  const suffix = detail ? `：${detail}` : '';
  switch (code) {
    case STARTUP_GUARD_CODES.PLATFORM_UNSUPPORTED:
      return `[${STARTUP_GUARD_CODES.PLATFORM_UNSUPPORTED}] 当前操作系统不受支持${suffix}`;
    case STARTUP_GUARD_CODES.NODE_UNSUPPORTED:
      return `[${STARTUP_GUARD_CODES.NODE_UNSUPPORTED}] 需要 Node.js >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0${suffix}`;
    case STARTUP_GUARD_CODES.WORKER_CONTEXT:
      return `[${STARTUP_GUARD_CODES.WORKER_CONTEXT}] 检测到 Worker 子进程上下文，禁止递归启动${suffix}`;
    case STARTUP_GUARD_CODES.SQLITE_UNAVAILABLE:
      return `[${STARTUP_GUARD_CODES.SQLITE_UNAVAILABLE}] 当前 Node.js 运行时缺少内置 SQLite 支持${suffix}`;
  }
}

export interface StartupGuardOptions {
  readonly platform?: string;
  readonly nodeVersion?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly allowWorkerContext?: boolean;
}

/** 在静态运行包 CLI 入口执行规范启动前置检查（平台、Node 版本与防递归上下文）。 */
export function assertRuntimeStartupGuards(options: StartupGuardOptions = {}): void {
  const platform = options.platform ?? process.platform;
  if (!SUPPORTED_PLATFORMS.has(platform)) {
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      formatStartupGuardMessage(STARTUP_GUARD_CODES.PLATFORM_UNSUPPORTED, platform),
      { reason: STARTUP_GUARD_CODES.PLATFORM_UNSUPPORTED },
    );
  }

  const nodeVersion = options.nodeVersion ?? process.versions.node;
  if (!isSupportedNodeVersion(nodeVersion)) {
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      formatStartupGuardMessage(STARTUP_GUARD_CODES.NODE_UNSUPPORTED, `当前 v${nodeVersion}`),
      { reason: STARTUP_GUARD_CODES.NODE_UNSUPPORTED },
    );
  }

  if (options.allowWorkerContext !== true && hasWorkerRoleEnv(options.env ?? process.env)) {
    throw new ContractError(
      ERROR_CODES.RECURSION_BLOCKED,
      formatStartupGuardMessage(STARTUP_GUARD_CODES.WORKER_CONTEXT),
      { reason: STARTUP_GUARD_CODES.WORKER_CONTEXT },
    );
  }
}
