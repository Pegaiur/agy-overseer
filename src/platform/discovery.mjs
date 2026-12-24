// 常规可执行文件发现与 .cmd/.bat 启动参数适配模块（平台层，仅依赖 node:* 与 src/shared/）。
import { execFile as defaultExecFile, spawnSync as defaultSpawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isStrictCandidatePath,
  readEnvValueCaseInsensitive,
  realpathSafe,
  resolveWindowsSystemRoot,
} from './fs-security.mjs';
import {
  callBoundedFsOp,
  callWithBudgetAndSignal,
  classifyBudgetAbort,
  classifyFsOpStop,
  isTimeoutError,
  runBoundedExecFileAsync,
  sanitizeProbeErrorCode,
} from './probe-budget.mjs';

export const SUPPORTED_WIN_PATHEXT = Object.freeze(['.exe', '.cmd', '.bat', '.com']);
const SUPPORTED_WIN_PATHEXT_SET = new Set(SUPPORTED_WIN_PATHEXT);
const WHERE_FALLBACK_TIMEOUT_MS = 10_000;
const DEFAULT_REALPATH_TIMEOUT_MS = 2_000;
const CMD_SHIM_RE = /\.(cmd|bat)$/i;
const WINDOWS_APPS_ALIAS_RE = /[\\/]Microsoft[\\/]WindowsApps[\\/][^\\/]+$/i;
const EXTENDED_WIN_DRIVE_PREFIX_RE = /^[/\\]{2}\?[/\\]([A-Za-z]:[\\/])/;
const PROTECTED_MSIX_WINDOWS_APPS_RE = /[\\/]Program Files(?: \(x86\))?[\\/]WindowsApps[\\/]/i;
const MSIX_VOLUME_PACKAGE_RE = /^[A-Za-z]:[\\/]WindowsApps[\\/][^\\/]+[\\/]/i;

function isRealpathFallbackErrno(err) {
  return err?.code === 'EPERM' || err?.code === 'EACCES';
}

/**
 * 纯词法判断 Windows 路径是否落入受 MSIX ACL 保护的 WindowsApps 包目录（保留用户级 Microsoft\WindowsApps App Execution Alias）。
 */
export function isProtectedWindowsAppsPath(filePath, platform = process.platform) {
  if (platform !== 'win32' || typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  const cleaned = trimmed.replace(EXTENDED_WIN_DRIVE_PREFIX_RE, '$1');
  const normalized = path.win32.normalize(cleaned);
  return PROTECTED_MSIX_WINDOWS_APPS_RE.test(normalized) || MSIX_VOLUME_PACKAGE_RE.test(normalized);
}

function resolveRealPathSync(filePath, fsImpl, onTimeout = null) {
  if (typeof fsImpl?.realpathSync?.native !== 'function' && typeof fsImpl?.realpathSync !== 'function') {
    return { realPath: null, timedOut: false, aborted: false };
  }
  try {
    const resolved = realpathSafe(filePath, { fsImpl });
    return {
      realPath: typeof resolved === 'string' && resolved.trim() ? resolved.trim() : null,
      timedOut: false,
      aborted: false,
    };
  } catch (err) {
    const stop = classifyFsOpStop({ timedOut: false, aborted: false, error: err });
    if (stop) {
      onTimeout?.(stop);
      return { realPath: null, timedOut: stop.timedOut, aborted: stop.aborted };
    }
    return { realPath: null, timedOut: false, aborted: false };
  }
}

function callCallbackRealpath(fn, filePath) {
  return new Promise((resolve, reject) => {
    fn(filePath, (err, resolved) => {
      if (err) reject(err);
      else resolve(resolved);
    });
  });
}

/**
 * 在有界时间预算与可选 AbortSignal 下解析候选实际路径（优先 native realpath，EPERM/EACCES 回落普通 realpath，不误杀受限别名）。
 */
export async function resolveRealPathBoundedAsync(
  filePath,
  {
    fsImpl = fs,
    deadline = null,
    clock = () => Date.now(),
    timeoutMs = null,
    signal = null,
  } = {},
) {
  const fsPromises = fsImpl?.promises ?? null;
  const hasNativeCallback = typeof fsImpl?.realpath?.native === 'function';
  const hasPromiseRealpath = typeof fsPromises?.realpath === 'function';
  const hasCallbackRealpath = typeof fsImpl?.realpath === 'function' && fsImpl.realpath !== fsImpl?.realpath?.native;
  const hasNativeSync = typeof fsImpl?.realpathSync?.native === 'function';
  const hasSyncRealpath = typeof fsImpl?.realpathSync === 'function' && fsImpl.realpathSync !== fsImpl?.realpathSync?.native;

  // Node 22 下 realpath.native、promises.realpath、realpathSync.native 均调用 binding.realpath；
  // 原生阶段仅取其一，EPERM/EACCES 时回落纯 JS 非原生 realpath（优先异步 fs.realpath）。
  const attempts = [];
  if (hasNativeCallback) {
    attempts.push(() => callCallbackRealpath(fsImpl.realpath.native, filePath));
  } else if (hasPromiseRealpath) {
    attempts.push(() => fsPromises.realpath(filePath));
  } else if (hasNativeSync) {
    attempts.push(() => fsImpl.realpathSync.native(filePath));
  }
  if (hasCallbackRealpath) {
    attempts.push(() => callCallbackRealpath(fsImpl.realpath, filePath));
  } else if (hasSyncRealpath) {
    attempts.push(() => fsImpl.realpathSync(filePath));
  }
  if (attempts.length === 0) {
    return { realPath: null, timedOut: false, aborted: false, errorCode: null };
  }

  const effectiveDeadline = Number.isFinite(deadline)
    ? deadline
    : clock() + (Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_REALPATH_TIMEOUT_MS);

  let lastErrorCode = null;
  for (let i = 0; i < attempts.length; i += 1) {
    const remainingMs = Math.floor(effectiveDeadline - clock());
    const stop = classifyBudgetAbort(effectiveDeadline, clock, signal);
    if (stop) {
      return {
        realPath: null,
        timedOut: stop.timedOut,
        aborted: stop.aborted,
        errorCode: stop.timedOut ? 'ETIMEDOUT' : 'ABORTED',
      };
    }
    const res = await callWithBudgetAndSignal(attempts[i], { remainingMs, signal });
    const opStop = classifyFsOpStop(res, { deadline: effectiveDeadline, clock, signal });
    if (opStop) {
      return {
        realPath: null,
        timedOut: opStop.timedOut,
        aborted: opStop.aborted,
        errorCode: opStop.timedOut ? 'ETIMEDOUT' : 'ABORTED',
      };
    }
    if (!res.error) {
      return {
        realPath: typeof res.value === 'string' && res.value.trim() ? res.value.trim() : null,
        timedOut: false,
        aborted: false,
        errorCode: null,
      };
    }
    lastErrorCode = sanitizeProbeErrorCode(res.error);
    if (!isRealpathFallbackErrno(res.error)) {
      return { realPath: null, timedOut: false, aborted: false, errorCode: lastErrorCode };
    }
  }
  return { realPath: null, timedOut: false, aborted: false, errorCode: lastErrorCode };
}

function hasEnvKeyCaseInsensitive(env, name) {
  if (!env || typeof env !== 'object') return false;
  if (Object.hasOwn(env, name)) return true;
  const upper = name.toUpperCase();
  return Object.keys(env).some((k) => k.toUpperCase() === upper);
}

export function resolveUserProfileDir(env, { fallbackToHomedir = false } = {}) {
  if (hasEnvKeyCaseInsensitive(env, 'USERPROFILE')) {
    return readEnvValueCaseInsensitive(env, 'USERPROFILE');
  }
  if (fallbackToHomedir || env === process.env) {
    return os.homedir();
  }
  return '';
}

export function resolveLocalAppDataDir(env, { platform = process.platform, fallbackToHomedir = false } = {}) {
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  if (hasEnvKeyCaseInsensitive(env, 'LOCALAPPDATA')) {
    return readEnvValueCaseInsensitive(env, 'LOCALAPPDATA');
  }
  const userProfile = resolveUserProfileDir(env, { fallbackToHomedir });
  if (userProfile) {
    return pathJoin(userProfile, 'AppData', 'Local');
  }
  return '';
}

export function resolveScoopRootDir(env, { platform = process.platform } = {}) {
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
  const explicit = readEnvValueCaseInsensitive(env, 'SCOOP');
  if (explicit) return explicit;
  const userProfile = resolveUserProfileDir(env);
  return userProfile ? pathJoin(userProfile, 'scoop') : '';
}

export function isCmdShim(filePath) {
  return typeof filePath === 'string' && CMD_SHIM_RE.test(filePath.trim());
}

/**
 * 为 .cmd/.bat shim 生成固定安全启动参数（经 cmd.exe /d /s /c 执行，正文仍走 stdin）。
 */
export function resolveSpawnSpec(exePath, args = [], { platform = process.platform, env = process.env } = {}) {
  const cleanExe = typeof exePath === 'string' ? exePath.trim() : '';
  const safeArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
  if (/[\r\n\0]/.test(cleanExe) || safeArgs.some((a) => /[\r\n\0]/.test(a))) {
    throw new Error('[discovery] 可执行路径或启动参数包含非法换行或空字节');
  }
  if (platform === 'win32' && isCmdShim(cleanExe)) {
    if (cleanExe.includes('"') || safeArgs.some((a) => a.includes('"'))) {
      throw new Error('[discovery] Windows 批处理路径及启动参数不允许包含双引号');
    }
    const comspec = readEnvValueCaseInsensitive(env, 'COMSPEC') || path.win32.join(resolveWindowsSystemRoot(env), 'System32', 'cmd.exe');
    const quoteCmdToken = (part) => {
      const escaped = part
        .replace(/(\\+)(?=%)/g, '$1$1')
        .replace(/(\\+)$/, '$1$1');
      // 拆断 cmd.exe 双引号内仍会展开的 %VAR% 环境变量引用，并倍增紧邻边界的反斜杠避免 CRT 误作转义引号
      return `"${escaped.replace(/%/g, '"^%"')}"`;
    };
    const quoteCmdArg = (part) => {
      if (part === '') return '""';
      if (!/[\s&()<>^|=,;%]/.test(part)) return part;
      return quoteCmdToken(part);
    };
    const safeExeToken = quoteCmdToken(cleanExe);
    const inner = [safeExeToken, ...safeArgs.map(quoteCmdArg)].join(' ');
    return {
      exe: comspec,
      args: ['/d', '/s', '/c', `"${inner}"`],
      windowsVerbatimArguments: true,
      isCmdShim: true,
    };
  }
  return {
    exe: cleanExe,
    args: safeArgs,
    windowsVerbatimArguments: false,
    isCmdShim: false,
  };
}

function stripSurroundingQuotes(entry) {
  const trimmed = entry.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parsePathDirs(env, platform) {
  const raw = readEnvValueCaseInsensitive(env, 'PATH');
  if (!raw) return [];
  const sep = platform === 'win32' ? ';' : ':';
  return raw
    .split(sep)
    .map(stripSurroundingQuotes)
    .filter((entry) => entry.length > 0 && !entry.includes('\0'));
}

/**
 * 判断候选路径在当前平台上是否具备启动层支持的可执行扩展名（Windows 仅支持 .exe/.cmd/.bat/.com；非 Windows 放行）。
 */
export function isSupportedWindowsExecutableExt(filePath, platform = process.platform) {
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (!trimmed) return false;
  if (platform !== 'win32') return true;
  return SUPPORTED_WIN_PATHEXT_SET.has(path.win32.extname(trimmed).toLowerCase());
}

function parsePathExts(env, platform) {
  if (platform !== 'win32') return [''];
  const raw = readEnvValueCaseInsensitive(env, 'PATHEXT');
  if (!raw) return [...SUPPORTED_WIN_PATHEXT];
  const exts = [];
  for (const item of raw.split(';')) {
    const trimmed = item.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    if (!SUPPORTED_WIN_PATHEXT_SET.has(ext)) continue;
    if (!exts.includes(ext)) exts.push(ext);
  }
  return exts.length > 0 ? exts : [...SUPPORTED_WIN_PATHEXT];
}

function hasExplicitPathSeparator(raw) {
  return /[\\/]/.test(raw);
}

function isCandidateStringValid(filePath, platform) {
  return isStrictCandidatePath(filePath, platform) ? filePath.trim() : null;
}

/**
 * 判断候选路径是否可运行（兼容 symlink、Junction、8.3 短名、Scoop/Winget shim 与 WindowsApps Store Alias；拦截受保护 MSIX 包路径）。
 */
export function isRunnableCandidateSync(filePath, { fsImpl = fs, platform = process.platform, onTimeout = null } = {}) {
  const target = isCandidateStringValid(filePath, platform);
  if (!target || isProtectedWindowsAppsPath(target, platform)) return false;
  let runnable = false;
  try {
    if (typeof fsImpl.statSync === 'function') {
      const st = fsImpl.statSync(target);
      if (!st || !st.isFile()) return false;
    } else if (typeof fsImpl.lstatSync === 'function') {
      const lst = fsImpl.lstatSync(target);
      if (!lst || !lst.isFile()) return false;
    } else {
      return false;
    }
    if (platform !== 'win32' && typeof fsImpl.accessSync === 'function') {
      fsImpl.accessSync(target, fs.constants.X_OK);
    }
    runnable = true;
  } catch (err) {
    const stop = classifyFsOpStop({ timedOut: false, aborted: false, error: err });
    if (stop) {
      onTimeout?.(stop);
      return false;
    }
    // 部分 Node/Windows 版本下 Microsoft\WindowsApps App Execution Alias 对 stat 报 EACCES/EINVAL，仅在该目录且 lstat 存在时放行
    if (
      platform === 'win32' &&
      (err?.code === 'EACCES' || err?.code === 'EINVAL') &&
      WINDOWS_APPS_ALIAS_RE.test(target) &&
      typeof fsImpl.lstatSync === 'function'
    ) {
      try {
        const lst = fsImpl.lstatSync(target);
        runnable = Boolean(lst && !lst.isDirectory?.());
      } catch (lstErr) {
        const lstStop = classifyFsOpStop({ timedOut: false, aborted: false, error: lstErr });
        if (lstStop) onTimeout?.(lstStop);
        return false;
      }
    } else {
      return false;
    }
  }
  if (!runnable) return false;
  if (platform === 'win32') {
    const realRes = resolveRealPathSync(target, fsImpl, onTimeout);
    if (realRes.timedOut || realRes.aborted) {
      return false;
    }
    if (realRes.realPath && isProtectedWindowsAppsPath(realRes.realPath, platform)) {
      return false;
    }
  }
  return true;
}

/**
 * 异步判断候选路径是否可运行（兼容 symlink、Junction、8.3 短名、Scoop/Winget shim 与 WindowsApps Store Alias；拦截受保护 MSIX 包路径）。
 */
export async function isRunnableCandidateAsync(
  filePath,
  {
    fsImpl = fs,
    platform = process.platform,
    deadline = null,
    clock = () => Date.now(),
    timeoutMs = null,
    signal = null,
    onTimeout = null,
  } = {},
) {
  const target = isCandidateStringValid(filePath, platform);
  if (!target || isProtectedWindowsAppsPath(target, platform)) return false;
  const effectiveDeadline = Number.isFinite(deadline)
    ? deadline
    : (Number.isFinite(timeoutMs) && timeoutMs > 0 ? clock() + Math.floor(timeoutMs) : null);
  const stopNow = classifyBudgetAbort(effectiveDeadline, clock, signal);
  if (stopNow) {
    onTimeout?.(stopNow);
    return false;
  }
  const fsPromises = fsImpl?.promises ?? null;
  if (!fsPromises) {
    return isRunnableCandidateSync(target, { fsImpl, platform, onTimeout });
  }
  const fsOpts = { deadline: effectiveDeadline, clock, signal };
  const handleStop = (res) => {
    const stop = classifyFsOpStop(res, fsOpts);
    if (!stop) return false;
    onTimeout?.(stop);
    return true;
  };
  let runnable = false;
  let statErr = null;
  if (typeof fsPromises.stat === 'function') {
    const stRes = await callBoundedFsOp(() => fsPromises.stat(target), fsOpts);
    if (handleStop(stRes)) return false;
    if (stRes.error) {
      statErr = stRes.error;
    } else {
      if (!stRes.value || !stRes.value.isFile()) return false;
      runnable = true;
    }
  } else if (typeof fsPromises.lstat === 'function') {
    const lstRes = await callBoundedFsOp(() => fsPromises.lstat(target), fsOpts);
    if (handleStop(lstRes)) return false;
    if (lstRes.error || !lstRes.value || !lstRes.value.isFile()) return false;
    runnable = true;
  } else {
    return false;
  }
  if (runnable && platform !== 'win32' && typeof fsPromises.access === 'function') {
    const accRes = await callBoundedFsOp(() => fsPromises.access(target, fs.constants.X_OK), fsOpts);
    if (handleStop(accRes)) return false;
    if (accRes.error) {
      runnable = false;
      statErr = accRes.error;
    }
  }
  if (!runnable) {
    if (
      platform === 'win32' &&
      (statErr?.code === 'EACCES' || statErr?.code === 'EINVAL') &&
      WINDOWS_APPS_ALIAS_RE.test(target) &&
      typeof fsPromises.lstat === 'function'
    ) {
      const lstRes = await callBoundedFsOp(() => fsPromises.lstat(target), fsOpts);
      if (handleStop(lstRes)) return false;
      if (lstRes.error) return false;
      runnable = Boolean(lstRes.value && !lstRes.value.isDirectory?.());
    } else {
      return false;
    }
  }
  if (!runnable) return false;
  if (platform === 'win32') {
    const realRes = await resolveRealPathBoundedAsync(target, {
      fsImpl,
      deadline: effectiveDeadline,
      clock,
      timeoutMs,
      signal,
    });
    if (realRes.timedOut || realRes.aborted) {
      onTimeout?.({ timedOut: Boolean(realRes.timedOut), aborted: Boolean(realRes.aborted) });
      return false;
    }
    if (realRes.realPath && isProtectedWindowsAppsPath(realRes.realPath, platform)) {
      return false;
    }
  }
  return true;
}

export function buildPathCandidates(names, { env = process.env, platform = process.platform } = {}) {
  const pathJoin = platform === 'win32' ? path.win32.join : path.posix.join;
  const dirs = parsePathDirs(env, platform);
  const exts = parsePathExts(env, platform);
  const nameList = Array.isArray(names) ? names : [names];
  const out = [];
  for (const dir of dirs) {
    for (const rawName of nameList) {
      if (typeof rawName !== 'string' || !rawName.trim()) continue;
      const name = rawName.trim();
      const hasExt = platform === 'win32' && /\.[A-Za-z0-9]+$/.test(name);
      if (hasExt) {
        if (!isSupportedWindowsExecutableExt(name, platform)) continue;
        out.push(pathJoin(dir, name));
      } else {
        for (const ext of exts) {
          out.push(pathJoin(dir, `${name}${ext}`));
        }
      }
    }
  }
  return out;
}

export function buildPackageManagerCandidates(names, { env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return [];
  const nameList = Array.isArray(names) ? names : [names];
  const out = [];
  const scoopRoot = resolveScoopRootDir(env, { platform });
  const localAppData = resolveLocalAppDataDir(env, { platform });
  const exts = ['.exe', '.cmd', '.bat'];
  for (const rawName of nameList) {
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    if (!name) continue;
    if (scoopRoot) {
      for (const ext of exts) {
        out.push(path.win32.join(scoopRoot, 'shims', `${name}${ext}`));
      }
    }
    if (localAppData) {
      for (const ext of exts) {
        out.push(path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Links', `${name}${ext}`));
      }
      out.push(path.win32.join(localAppData, 'Microsoft', 'WindowsApps', `${name}.exe`));
    }
  }
  return out;
}

function dedupeCandidates(list, platform) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const trimmed = item.trim();
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function runWhereFallbackSync(name, { env, fsImpl, spawnSyncFn, platform, onTimeout = null }) {
  if (platform !== 'win32') return { hits: [], timedOut: false, aborted: false };
  const sysRoot = resolveWindowsSystemRoot(env);
  const whereExe = path.win32.join(sysRoot, 'System32', 'where.exe');
  let whereStop = null;
  const whereRunnable = isRunnableCandidateSync(whereExe, {
    fsImpl,
    platform,
    onTimeout: (info) => { whereStop = info; },
  });
  if (whereStop) {
    onTimeout?.(whereStop);
    return { hits: [], timedOut: Boolean(whereStop.timedOut), aborted: Boolean(whereStop.aborted) };
  }
  if (!whereRunnable) return { hits: [], timedOut: false, aborted: false };
  try {
    const res = spawnSyncFn(whereExe, [name], {
      cwd: sysRoot,
      env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: WHERE_FALLBACK_TIMEOUT_MS,
    });
    if (!res) return { hits: [], timedOut: false, aborted: false };
    if (res.error || res.signal === 'SIGTERM') {
      const stop = classifyFsOpStop({ timedOut: false, aborted: false, error: res.error || { signal: res.signal } });
      if (stop) {
        onTimeout?.(stop);
        return { hits: [], timedOut: stop.timedOut, aborted: stop.aborted };
      }
      return { hits: [], timedOut: false, aborted: false };
    }
    if (res.status !== 0 || !res.stdout) return { hits: [], timedOut: false, aborted: false };
    return {
      hits: String(res.stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
      timedOut: false,
      aborted: false,
    };
  } catch (err) {
    const stop = classifyFsOpStop({ timedOut: false, aborted: false, error: err });
    if (stop) {
      onTimeout?.(stop);
      return { hits: [], timedOut: stop.timedOut, aborted: stop.aborted };
    }
    return { hits: [], timedOut: false, aborted: false };
  }
}

function classifyWhereFailure(err, { deadline, clock, signal }) {
  if (isTimeoutError(err)) {
    return { hits: [], timedOut: true, aborted: false };
  }
  const stop = classifyBudgetAbort(deadline, clock, signal);
  if (stop) {
    return { hits: [], timedOut: stop.timedOut, aborted: stop.aborted };
  }
  if (err?.code === 'ABORT_ERR') {
    return { hits: [], timedOut: false, aborted: true };
  }
  return { hits: [], timedOut: false, aborted: false };
}

async function runWhereFallbackAsync(
  name,
  { env, fsImpl, spawnSyncFn, execFileFn, platform, deadline = null, clock = () => Date.now(), signal = null },
) {
  if (platform !== 'win32') return { hits: [], timedOut: false, aborted: false };
  const initialStop = classifyBudgetAbort(deadline, clock, signal);
  if (initialStop) return { hits: [], timedOut: initialStop.timedOut, aborted: initialStop.aborted };
  const sysRoot = resolveWindowsSystemRoot(env);
  const whereExe = path.win32.join(sysRoot, 'System32', 'where.exe');
  let whereStop = null;
  const whereRunnable = await isRunnableCandidateAsync(whereExe, {
    fsImpl,
    platform,
    deadline,
    clock,
    signal,
    onTimeout: (info) => { whereStop = info; },
  });
  if (whereStop) {
    return { hits: [], timedOut: Boolean(whereStop.timedOut), aborted: Boolean(whereStop.aborted) };
  }
  const stopAfterCheck = classifyBudgetAbort(deadline, clock, signal);
  if (stopAfterCheck) {
    return { hits: [], timedOut: stopAfterCheck.timedOut, aborted: stopAfterCheck.aborted };
  }
  if (!whereRunnable) return { hits: [], timedOut: false, aborted: false };
  const remainingMs = Number.isFinite(deadline) ? Math.floor(deadline - clock()) : WHERE_FALLBACK_TIMEOUT_MS;
  const effectiveTimeoutMs = Math.min(WHERE_FALLBACK_TIMEOUT_MS, Math.max(1, remainingMs));
  const opts = {
    cwd: sysRoot,
    env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: effectiveTimeoutMs,
  };
  if (spawnSyncFn && spawnSyncFn !== defaultSpawnSync) {
    try {
      const res = spawnSyncFn(whereExe, [name], opts);
      if (!res) return classifyWhereFailure(null, { deadline, clock, signal });
      if (res.error || res.signal === 'SIGTERM') {
        return classifyWhereFailure(res.error || { signal: res.signal }, { deadline, clock, signal });
      }
      if (res.status !== 0 || !res.stdout) {
        return classifyWhereFailure(null, { deadline, clock, signal });
      }
      return {
        hits: String(res.stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
        timedOut: false,
        aborted: false,
      };
    } catch (err) {
      return classifyWhereFailure(err, { deadline, clock, signal });
    }
  }
  const res = await runBoundedExecFileAsync(whereExe, [name], {
    cwd: sysRoot,
    env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' },
    execFileFn,
    deadline,
    maxTimeoutMs: WHERE_FALLBACK_TIMEOUT_MS,
    clock,
    signal,
  });
  if (res.timedOut || res.aborted) {
    return { hits: [], timedOut: Boolean(res.timedOut), aborted: Boolean(res.aborted) };
  }
  if (res.status !== 0 || !res.stdout) {
    return { hits: [], timedOut: false, aborted: false };
  }
  return {
    hits: res.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean),
    timedOut: false,
    aborted: false,
  };
}

/**
 * 同步统一探测可执行文件：显式路径/环境变量 -> PATH/PATHEXT -> 常见安装位 -> 包管理器兜底（Scoop/Winget/WindowsApps） -> where.exe 兜底。
 */
export function discoverExecutableSync({
  names,
  envVar = null,
  explicitPath = null,
  extraCandidates = [],
  env = process.env,
  fsImpl = fs,
  spawnSyncFn = defaultSpawnSync,
  platform = process.platform,
  onTimeout = null,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const nameList = Array.isArray(names) ? names : [names];
  let stopInfo = null;
  const markStop = (info) => {
    if (!stopInfo) {
      stopInfo = info?.aborted ? { timedOut: false, aborted: true } : { timedOut: true, aborted: false };
      onTimeout?.(stopInfo);
    }
  };
  const checkOpts = { fsImpl, platform, onTimeout: markStop };

  const explicit =
    (typeof explicitPath === 'string' && explicitPath.trim()) ||
    (envVar ? readEnvValueCaseInsensitive(safeEnv, envVar) : '');
  if (explicit) {
    if (hasExplicitPathSeparator(explicit)) {
      if (isRunnableCandidateSync(explicit, checkOpts)) return explicit;
      if (stopInfo) return null;
    } else {
      for (const hit of buildPathCandidates([explicit], { env: safeEnv, platform })) {
        if (isRunnableCandidateSync(hit, checkOpts)) return hit;
        if (stopInfo) return null;
      }
    }
  }

  const ordered = dedupeCandidates([
    ...buildPathCandidates(nameList, { env: safeEnv, platform }),
    ...extraCandidates,
    ...buildPackageManagerCandidates(nameList, { env: safeEnv, platform }),
  ], platform);
  for (const cand of ordered) {
    if (isRunnableCandidateSync(cand, checkOpts)) return cand;
    if (stopInfo) return null;
  }

  for (const name of nameList) {
    if (!name) continue;
    const whereRes = runWhereFallbackSync(name, { env: safeEnv, fsImpl, spawnSyncFn, platform, onTimeout: markStop });
    if (stopInfo || whereRes.timedOut || whereRes.aborted) return null;
    for (const hit of whereRes.hits) {
      if (!isSupportedWindowsExecutableExt(hit, platform)) continue;
      if (isRunnableCandidateSync(hit, checkOpts)) return hit;
      if (stopInfo) return null;
    }
  }
  return null;
}

/**
 * 异步统一探测可执行文件：显式路径/环境变量 -> PATH/PATHEXT -> 常见安装位 -> 包管理器兜底（Scoop/Winget/WindowsApps） -> where.exe 兜底。
 */
export async function discoverExecutableAsync({
  names,
  envVar = null,
  explicitPath = null,
  extraCandidates = [],
  env = process.env,
  fsImpl = fs,
  spawnSyncFn = defaultSpawnSync,
  execFileFn = defaultExecFile,
  platform = process.platform,
  totalTimeoutMs = null,
  signal = null,
  clock = () => Date.now(),
  onTimeout = null,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const nameList = Array.isArray(names) ? names : [names];
  const deadline = Number.isFinite(totalTimeoutMs) && totalTimeoutMs > 0
    ? clock() + Math.floor(totalTimeoutMs)
    : null;
  let stopInfo = null;
  const markStop = (info) => {
    if (!stopInfo) {
      stopInfo = info?.aborted ? { timedOut: false, aborted: true } : { timedOut: true, aborted: false };
      onTimeout?.(stopInfo);
    }
  };
  const checkAborted = () => {
    if (stopInfo) return true;
    const stop = classifyBudgetAbort(deadline, clock, signal);
    if (stop) {
      markStop(stop);
      return true;
    }
    return false;
  };
  if (checkAborted()) return null;

  const checkOpts = { fsImpl, platform, deadline, clock, signal, onTimeout: markStop };

  const explicit =
    (typeof explicitPath === 'string' && explicitPath.trim()) ||
    (envVar ? readEnvValueCaseInsensitive(safeEnv, envVar) : '');
  if (explicit) {
    if (hasExplicitPathSeparator(explicit)) {
      if (await isRunnableCandidateAsync(explicit, checkOpts)) return explicit;
      if (checkAborted()) return null;
    } else {
      for (const hit of buildPathCandidates([explicit], { env: safeEnv, platform })) {
        if (checkAborted()) return null;
        if (await isRunnableCandidateAsync(hit, checkOpts)) return hit;
        if (checkAborted()) return null;
      }
    }
  }

  const ordered = dedupeCandidates([
    ...buildPathCandidates(nameList, { env: safeEnv, platform }),
    ...extraCandidates,
    ...buildPackageManagerCandidates(nameList, { env: safeEnv, platform }),
  ], platform);
  for (const cand of ordered) {
    if (checkAborted()) return null;
    if (await isRunnableCandidateAsync(cand, checkOpts)) return cand;
    if (checkAborted()) return null;
  }

  for (const name of nameList) {
    if (checkAborted()) return null;
    if (!name) continue;
    const whereRes = await runWhereFallbackAsync(name, {
      env: safeEnv,
      fsImpl,
      spawnSyncFn,
      execFileFn,
      platform,
      deadline,
      clock,
      signal,
    });
    if (whereRes.timedOut || whereRes.aborted) {
      markStop(whereRes);
      return null;
    }
    for (const hit of whereRes.hits) {
      if (checkAborted()) return null;
      if (!isSupportedWindowsExecutableExt(hit, platform)) continue;
      if (await isRunnableCandidateAsync(hit, checkOpts)) return hit;
      if (checkAborted()) return null;
    }
  }
  return null;
}
