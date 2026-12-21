// 常规可执行文件发现与 .cmd/.bat 启动参数适配模块（平台层，仅依赖 node:* 与 src/shared/）。
import { execFile as defaultExecFile, spawnSync as defaultSpawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isNetworkPath } from '../shared/paths.mjs';

const DEFAULT_WIN_PATHEXT = Object.freeze(['.exe', '.cmd', '.bat', '.com']);
const WHERE_FALLBACK_TIMEOUT_MS = 10_000;
const CMD_SHIM_RE = /\.(cmd|bat)$/i;
const WINDOWS_APPS_ALIAS_RE = /[\\/]Microsoft[\\/]WindowsApps[\\/][^\\/]+$/i;

export function readEnvValueCaseInsensitive(env, name) {
  if (!env || typeof env !== 'object') return '';
  if (typeof env[name] === 'string' && env[name].trim().length > 0) {
    return env[name].trim();
  }
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string' && v.trim().length > 0) {
      return v.trim();
    }
  }
  return '';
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

export function resolveWinSystemRoot(env) {
  const raw = readEnvValueCaseInsensitive(env, 'SYSTEMROOT') || readEnvValueCaseInsensitive(env, 'WINDIR');
  if (raw && /^[A-Za-z]:[\\/]/.test(raw) && !isNetworkPath(raw)) {
    return raw.replace(/[\\/]+$/, '');
  }
  return 'C:\\Windows';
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
    const comspec = readEnvValueCaseInsensitive(env, 'COMSPEC') || path.win32.join(resolveWinSystemRoot(env), 'System32', 'cmd.exe');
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
  const sep = platform === 'win32' ? ';' : path.delimiter;
  return raw
    .split(sep)
    .map(stripSurroundingQuotes)
    .filter((entry) => entry.length > 0 && !entry.includes('\0'));
}

function parsePathExts(env, platform) {
  if (platform !== 'win32') return [''];
  const raw = readEnvValueCaseInsensitive(env, 'PATHEXT');
  if (!raw) return [...DEFAULT_WIN_PATHEXT];
  const exts = [];
  for (const item of raw.split(';')) {
    const trimmed = item.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    if (!exts.includes(ext)) exts.push(ext);
  }
  return exts.length > 0 ? exts : [...DEFAULT_WIN_PATHEXT];
}

function hasExplicitPathSeparator(raw) {
  return /[\\/]/.test(raw);
}

function isCandidateStringValid(filePath, platform) {
  if (typeof filePath !== 'string' || filePath.includes('\0')) return null;
  const trimmed = filePath.trim();
  if (!trimmed || isNetworkPath(filePath) || isNetworkPath(trimmed)) return null;
  if (platform === 'win32') {
    if (!/^[A-Za-z]:[\\/]/.test(trimmed)) return null;
    if (trimmed.slice(2).includes(':')) return null;
    return trimmed;
  }
  return path.posix.isAbsolute(trimmed) ? trimmed : null;
}

/**
 * 判断候选路径是否可运行（兼容 symlink、Junction、8.3 短名、Scoop/Winget shim 与 WindowsApps Store Alias；不再比较 realpath === norm）。
 */
export function isRunnableCandidateSync(filePath, { fsImpl = fs, platform = process.platform } = {}) {
  const target = isCandidateStringValid(filePath, platform);
  if (!target) return false;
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
    return true;
  } catch (err) {
    // 部分 Node/Windows 版本下 Microsoft\WindowsApps App Execution Alias 对 stat 报 EACCES/EINVAL，仅在该目录且 lstat 存在时放行
    if (
      platform === 'win32' &&
      (err?.code === 'EACCES' || err?.code === 'EINVAL') &&
      WINDOWS_APPS_ALIAS_RE.test(target) &&
      typeof fsImpl.lstatSync === 'function'
    ) {
      try {
        const lst = fsImpl.lstatSync(target);
        return Boolean(lst && !lst.isDirectory?.());
      } catch {
        return false;
      }
    }
    return false;
  }
}

/**
 * 异步判断候选路径是否可运行（兼容 symlink、Junction、8.3 短名、Scoop/Winget shim 与 WindowsApps Store Alias）。
 */
export async function isRunnableCandidateAsync(filePath, { fsImpl = fs, platform = process.platform } = {}) {
  const target = isCandidateStringValid(filePath, platform);
  if (!target) return false;
  const fsPromises = fsImpl?.promises ?? null;
  if (!fsPromises) {
    return isRunnableCandidateSync(target, { fsImpl, platform });
  }
  try {
    if (typeof fsPromises.stat === 'function') {
      const st = await fsPromises.stat(target);
      if (!st || !st.isFile()) return false;
    } else if (typeof fsPromises.lstat === 'function') {
      const lst = await fsPromises.lstat(target);
      if (!lst || !lst.isFile()) return false;
    } else {
      return false;
    }
    if (platform !== 'win32' && typeof fsPromises.access === 'function') {
      await fsPromises.access(target, fs.constants.X_OK);
    }
    return true;
  } catch (err) {
    if (
      platform === 'win32' &&
      (err?.code === 'EACCES' || err?.code === 'EINVAL') &&
      WINDOWS_APPS_ALIAS_RE.test(target) &&
      typeof fsPromises.lstat === 'function'
    ) {
      try {
        const lst = await fsPromises.lstat(target);
        return Boolean(lst && !lst.isDirectory?.());
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function buildPathCandidates(names, { env = process.env, platform = process.platform } = {}) {
  const pathJoin = platform === 'win32' ? path.win32.join : path.join;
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

function runWhereFallbackSync(name, { env, fsImpl, spawnSyncFn, platform }) {
  if (platform !== 'win32') return [];
  const sysRoot = resolveWinSystemRoot(env);
  const whereExe = path.win32.join(sysRoot, 'System32', 'where.exe');
  if (!isRunnableCandidateSync(whereExe, { fsImpl, platform })) return [];
  try {
    const res = spawnSyncFn(whereExe, [name], {
      cwd: sysRoot,
      env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: WHERE_FALLBACK_TIMEOUT_MS,
    });
    if (!res || res.error || res.status !== 0 || !res.stdout) return [];
    return String(res.stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

async function runWhereFallbackAsync(name, { env, fsImpl, spawnSyncFn, execFileFn, platform }) {
  if (platform !== 'win32') return [];
  const sysRoot = resolveWinSystemRoot(env);
  const whereExe = path.win32.join(sysRoot, 'System32', 'where.exe');
  if (!(await isRunnableCandidateAsync(whereExe, { fsImpl, platform }))) return [];
  const opts = {
    cwd: sysRoot,
    env: { ...env, NoDefaultCurrentDirectoryInExePath: '1' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: WHERE_FALLBACK_TIMEOUT_MS,
  };
  if (spawnSyncFn && spawnSyncFn !== defaultSpawnSync) {
    try {
      const res = spawnSyncFn(whereExe, [name], opts);
      if (!res || res.error || res.status !== 0 || !res.stdout) return [];
      return String(res.stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }
  return new Promise((resolve) => {
    try {
      execFileFn(whereExe, [name], opts, (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        resolve(String(stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
      });
    } catch {
      resolve([]);
    }
  });
}

/**
 * 同步统一探测可执行文件：显式环境变量 -> 常见安装位（含 Scoop/Winget/WindowsApps） -> PATH/PATHEXT -> where.exe 兜底。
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
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const nameList = Array.isArray(names) ? names : [names];

  const explicit =
    (typeof explicitPath === 'string' && explicitPath.trim()) ||
    (envVar ? readEnvValueCaseInsensitive(safeEnv, envVar) : '');
  if (explicit) {
    if (hasExplicitPathSeparator(explicit)) {
      if (isRunnableCandidateSync(explicit, { fsImpl, platform })) return explicit;
    } else {
      for (const hit of buildPathCandidates([explicit], { env: safeEnv, platform })) {
        if (isRunnableCandidateSync(hit, { fsImpl, platform })) return hit;
      }
    }
  }

  const ordered = dedupeCandidates([
    ...extraCandidates,
    ...buildPackageManagerCandidates(nameList, { env: safeEnv, platform }),
    ...buildPathCandidates(nameList, { env: safeEnv, platform }),
  ], platform);
  for (const cand of ordered) {
    if (isRunnableCandidateSync(cand, { fsImpl, platform })) return cand;
  }

  for (const name of nameList) {
    if (!name) continue;
    const hits = runWhereFallbackSync(name, { env: safeEnv, fsImpl, spawnSyncFn, platform });
    for (const hit of hits) {
      if (isRunnableCandidateSync(hit, { fsImpl, platform })) return hit;
    }
  }
  return null;
}

/**
 * 异步统一探测可执行文件：显式环境变量 -> 常见安装位（含 Scoop/Winget/WindowsApps） -> PATH/PATHEXT -> where.exe 兜底。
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
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const nameList = Array.isArray(names) ? names : [names];

  const explicit =
    (typeof explicitPath === 'string' && explicitPath.trim()) ||
    (envVar ? readEnvValueCaseInsensitive(safeEnv, envVar) : '');
  if (explicit) {
    if (hasExplicitPathSeparator(explicit)) {
      if (await isRunnableCandidateAsync(explicit, { fsImpl, platform })) return explicit;
    } else {
      for (const hit of buildPathCandidates([explicit], { env: safeEnv, platform })) {
        if (await isRunnableCandidateAsync(hit, { fsImpl, platform })) return hit;
      }
    }
  }

  const ordered = dedupeCandidates([
    ...extraCandidates,
    ...buildPackageManagerCandidates(nameList, { env: safeEnv, platform }),
    ...buildPathCandidates(nameList, { env: safeEnv, platform }),
  ], platform);
  for (const cand of ordered) {
    if (await isRunnableCandidateAsync(cand, { fsImpl, platform })) return cand;
  }

  for (const name of nameList) {
    if (!name) continue;
    const hits = await runWhereFallbackAsync(name, {
      env: safeEnv,
      fsImpl,
      spawnSyncFn,
      execFileFn,
      platform,
    });
    for (const hit of hits) {
      if (await isRunnableCandidateAsync(hit, { fsImpl, platform })) return hit;
    }
  }
  return null;
}
