// scripts/lib/common.mjs — Layer 0：共享常量、错误码、安全脱敏、路径校验与 CLI 守卫（零顶层副作用）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isWithinRootWin, normalizeWinPath } from '../../src/shared/paths.mjs';
import { realpathSafe } from '../../src/platform/fs-security.mjs';
import { resolveConfiguredAgyExe } from '../../src/ctl/workers.mjs';
import {
  ALLOWED_REMOTE_CODES,
  CTL_EXIT_CODES,
  CtlError,
  MAX_HTTP_RESPONSE_BYTES,
  PLUGIN_NAME,
  SAFE_ERRNO_RE,
  WIN_ABS_DRIVE_RE,
  fetchBoundedText,
  hasWorkerRoleMarker,
  isPlainObject,
  isReadableNonEmptyRegularFile,
  sanitizeErrno,
  sanitizeVersion,
} from '../../src/ctl/errors.mjs';

export {
  ALLOWED_REMOTE_CODES,
  MAX_HTTP_RESPONSE_BYTES,
  PLUGIN_NAME,
  SAFE_ERRNO_RE,
  WIN_ABS_DRIVE_RE,
  fetchBoundedText,
  hasWorkerRoleMarker,
  isPlainObject,
  isReadableNonEmptyRegularFile,
  sanitizeErrno,
  sanitizeVersion,
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..', '..');
export const LIVE_ENTRY_URL = new URL('../live.mjs', import.meta.url).href;

export const DEFAULT_MCP_SERVER = `${PLUGIN_NAME}_overseer`;

// v4.2.0 统一 11 文件单层静态包清单（开发安装 dist/agy-overseer/ 与发行 ZIP agy-overseer/ 完全同构）
export const STATIC_BUNDLE_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'skills/overseer/SKILL.md',
  'skills/overseer/workers-config.md',
  'dist/board.html',
  'runtime/run-mcp.mjs',
  'runtime/run-sidecar.mjs',
  'README.md',
  'LICENSE',
  'NOTICE',
]);

// 运行期必需静态文件子集（用于安装核验与 doctor 诊断，避免强依赖说明文档文件）
export const STATIC_RUNTIME_REQUIRED_FILES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'rules/AGENTS.md',
  'skills/overseer/SKILL.md',
  'skills/overseer/workers-config.md',
  'dist/board.html',
  'runtime/run-mcp.mjs',
  'runtime/run-sidecar.mjs',
]);

export const FORBIDDEN_BUNDLE_PATHS = Object.freeze([
  'sidecars',
  'src',
  'node_modules',
  'runtime/repo-root.json',
  'runtime/setup.mjs',
  'runtime/wait-run.mjs',
  'runtime/release-manifest.json',
]);

export const MAX_LS_PLUGINS_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_BOARD_HTML_BYTES = 10 * 1024 * 1024;
export const MAX_MCP_STDOUT_BYTES = 1024 * 1024;
export const MCP_PROBE_PROTOCOL_VERSION = '2025-11-25';
export const EXPECTED_MCP_TOOLS = Object.freeze([
  'overseer_open_board',
  'overseer_dispatch',
  'overseer_case',
  'overseer_query',
  'overseer_stop',
  'overseer_board_list',
  'overseer_board_detail',
  'overseer_open_scene',
  'overseer_wait',
  'overseer_submit_wait',
]);
export const LOOPBACK_ADDR_RE = /^(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i;

export const EXIT_CODES = Object.freeze({
  ...CTL_EXIT_CODES,
  LS_UNREACHABLE: 30,
  LS_TIMEOUT: 31,
  MCP_REFRESH_FAILED: 32,
  MCP_PROBE_FAILED: 40,
  MCP_VERSION: 41,
  MCP_CONTRACT: 42,
});

export class LiveStageError extends Error {
  constructor(code, message, meta = {}) {
    super(message);
    this.name = 'LiveStageError';
    this.code = code;
    this.exitCode = EXIT_CODES[code] ?? EXIT_CODES.INTERNAL;
    if (meta.step !== undefined) this.step = meta.step;
    if (meta.httpStatus !== undefined) this.httpStatus = meta.httpStatus;
    if (meta.remoteCode !== undefined) this.remoteCode = meta.remoteCode;
    if (meta.errno !== undefined) this.errno = meta.errno;
    if (meta.version !== undefined) this.version = meta.version;
    if (meta.artifact !== undefined) this.artifact = meta.artifact;
    if (meta.reloadState !== undefined) this.reloadState = meta.reloadState;
    if (meta.refreshState !== undefined) this.refreshState = meta.refreshState;
    if (meta.observedRotation !== undefined) this.observedRotation = Boolean(meta.observedRotation);
    if (meta.detailCode !== undefined) this.detailCode = meta.detailCode;
    if (meta.corruptContent !== undefined) this.corruptContent = Boolean(meta.corruptContent);
  }
}

export function wrapCtlError(err) {
  if (err instanceof LiveStageError) {
    return err;
  }
  if (err instanceof CtlError) {
    return new LiveStageError(err.code, err.message, {
      step: err.step,
      httpStatus: err.httpStatus,
      remoteCode: err.remoteCode,
      errno: err.errno,
      version: err.version,
      artifact: err.artifact,
      reloadState: err.reloadState,
      observedRotation: err.observedRotation,
      detailCode: err.detailCode,
      corruptContent: err.corruptContent,
    });
  }
  return err;
}

export function elapsedMs(nowMs, startMs) {
  const diff = nowMs() - startMs;
  if (!Number.isFinite(diff) || diff <= 0) return 0;
  return Math.round(diff);
}

export function getUserHome(env = process.env) {
  return env?.USERPROFILE || os.homedir();
}

export function getPluginsDir(userHome = getUserHome()) {
  return path.join(userHome, '.gemini', 'config', 'plugins');
}

export function getInstalledPluginDir(userHome = getUserHome()) {
  return path.join(getPluginsDir(userHome), PLUGIN_NAME);
}

export function getAgyExePath(env = process.env) {
  return resolveConfiguredAgyExe(env);
}

export function assertInside(targetPath, allowedRoot, label, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path;
  const resolved = pathMod.resolve(targetPath);
  const root = pathMod.resolve(allowedRoot);
  if (platform === 'win32') {
    if (!isWithinRootWin(resolved, root)) {
      throw new LiveStageError('INSTALL_FAILED', `路径越界：${label} 超出允许根目录。`);
    }
    return resolved;
  }
  const prefix = root.endsWith(path.posix.sep) ? root : `${root}${path.posix.sep}`;
  if (resolved !== root && !resolved.startsWith(prefix)) {
    throw new LiveStageError('INSTALL_FAILED', `路径越界：${label} 超出允许根目录。`);
  }
  return resolved;
}

export function normalizeForPlatformCompare(p, platform = process.platform) {
  if (platform === 'win32') {
    return normalizeWinPath(p).toLowerCase();
  }
  return path.resolve(p);
}

/**
 * 判断当前模块是否作为 CLI 入口直接执行（Windows 大小写不敏感，导入时零文件系统 I/O）。
 * 默认 moduleUrl 显式锚定 scripts/live.mjs。
 */
export function isDirectCliExecution(
  argv1,
  moduleUrl = LIVE_ENTRY_URL,
  { platform = process.platform, realpathSync = realpathSafe } = {},
) {
  if (typeof argv1 !== 'string' || argv1.trim().length === 0 || typeof moduleUrl !== 'string' || moduleUrl.length === 0) {
    return false;
  }
  let selfPath;
  try {
    selfPath = fileURLToPath(moduleUrl);
  } catch {
    return false;
  }
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const entryPath = pathMod.resolve(argv1);
  const resolvedSelf = pathMod.resolve(selfPath);

  if (platform === 'win32') {
    if (entryPath.toLowerCase() === resolvedSelf.toLowerCase()) {
      return true;
    }
    const entryBase = path.win32.basename(entryPath).toLowerCase();
    const selfBase = path.win32.basename(resolvedSelf).toLowerCase();
    if (entryBase !== 'live.mjs' || selfBase !== 'live.mjs') {
      return false;
    }
    try {
      return realpathSync(entryPath).toLowerCase() === realpathSync(resolvedSelf).toLowerCase();
    } catch {
      return false;
    }
  }

  if (entryPath === resolvedSelf) {
    return true;
  }
  if (path.posix.basename(entryPath) !== 'live.mjs' || path.posix.basename(resolvedSelf) !== 'live.mjs') {
    return false;
  }
  try {
    return realpathSync(entryPath) === realpathSync(resolvedSelf);
  } catch {
    return false;
  }
}

/**
 * 纯校验零参数重载命令与 Worker 上下文隔离标记。
 */
export function parseReloadArgs(argv, { env = process.env } = {}) {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new LiveStageError('USAGE', '缺少命令名，仅支持 reload-sidecar 或 reload-dev。');
  }
  const [command, ...rest] = argv;
  if (command !== 'reload-sidecar' && command !== 'reload-dev') {
    throw new LiveStageError('USAGE', '不支持的重载命令，仅支持 reload-sidecar 或 reload-dev。');
  }
  if (rest.length > 0) {
    throw new LiveStageError('USAGE', `${command} 为零参数命令，不接受任何额外参数或选项。`);
  }
  if (hasWorkerRoleMarker(env)) {
    throw new LiveStageError('WORKER_CONTEXT', '检测到 Worker 隔离标记，拒绝执行维护重载命令。');
  }
  return { command };
}

export function removeTreeSafe(targetPath, allowedRoot, { platform = process.platform, fsImpl = fs } = {}) {
  assertInside(targetPath, allowedRoot, '清理目标', platform);
  const lst = fsImpl.lstatSync(targetPath);
  if (lst.isSymbolicLink()) {
    throw new LiveStageError('INSTALL_FAILED', '检测到符号链接或目录联接，已拒绝递归删除。');
  }
  if (lst.isDirectory()) {
    for (const entry of fsImpl.readdirSync(targetPath, { withFileTypes: true })) {
      removeTreeSafe(path.join(targetPath, entry.name), allowedRoot, { platform, fsImpl });
    }
    fsImpl.rmSync(targetPath, { recursive: true, force: true });
  } else {
    fsImpl.unlinkSync(targetPath);
  }
}

export function buildWorkspaceUri(repoRoot = REPO_ROOT) {
  return pathToFileURL(path.resolve(repoRoot)).href;
}
