// packages/platform/src/executable.ts — 跨平台可执行文件解析（支持 Windows PATHEXT、App Execution Alias 重解析点与绝对路径验证）

import fs from 'node:fs';
import path from 'node:path';
import { readEnvCaseInsensitive } from './env.ts';
import { classifyUnsafeLocalPath, isWithinRootWin, normalizeWinPath } from './path-lexical.ts';

export interface ExecutableFsStatsLike {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface ExecutableFsLike {
  statSync(filePath: string): ExecutableFsStatsLike;
  lstatSync(filePath: string): ExecutableFsStatsLike;
  accessSync(filePath: string, mode: number): void;
  readlinkSync?(filePath: string): string;
}

export interface ProbeStopInfo {
  readonly timedOut: boolean;
  readonly aborted: boolean;
}

export interface IsExecutableFileOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly fsOps?: ExecutableFsLike;
  readonly onTimeout?: (info: ProbeStopInfo) => void;
}

export interface ResolveExecutableOptions extends IsExecutableFileOptions {
  readonly cwd?: string;
}

/** 识别底层 FS / 子进程探活中的超时或中止异常，用于严禁超时后静默降级旧副本。 */
export function classifyProbeStopError(err: unknown): ProbeStopInfo | null {
  if (!err || typeof err !== 'object') return null;
  const rec = err as {
    readonly code?: unknown;
    readonly name?: unknown;
    readonly killed?: unknown;
    readonly signal?: unknown;
  };
  if (rec.code === 'ABORT_ERR' || rec.code === 'ABORTED' || rec.name === 'AbortError') {
    return { timedOut: false, aborted: true };
  }
  if (
    rec.code === 'ETIMEDOUT' ||
    rec.killed === true ||
    rec.signal === 'SIGTERM' ||
    rec.signal === 'SIGKILL'
  ) {
    return { timedOut: true, aborted: false };
  }
  return null;
}

/** 判断候选路径在目标平台上是否具备启动层支持的可执行扩展名（Windows 仅支持 .exe/.cmd/.bat/.com；非 Windows 放行）。 */
export function isSupportedWindowsExecutableExt(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof filePath !== 'string') return false;
  const trimmed = filePath.trim();
  if (trimmed.length === 0) return false;
  if (platform !== 'win32') return true;
  const ext = path.win32.extname(trimmed).toLowerCase();
  return ext.length > 0 && SUPPORTED_WIN_EXECUTABLE_EXT_SET.has(ext);
}

/** Windows 自动发现允许的直接可执行扩展名白名单（绝不命中 .js/.vbs 等脚本扩展名）。 */
export const SUPPORTED_WIN_EXECUTABLE_EXTS = Object.freeze([
  '.exe',
  '.cmd',
  '.bat',
  '.com',
] as const);

const SUPPORTED_WIN_EXECUTABLE_EXT_SET: ReadonlySet<string> = new Set(
  SUPPORTED_WIN_EXECUTABLE_EXTS,
);

function getWinExtensions(env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const raw = readEnvCaseInsensitive(env, 'PATHEXT');
  if (!raw) return SUPPORTED_WIN_EXECUTABLE_EXTS;
  const out: string[] = [];
  for (const item of raw.split(';')) {
    const trimmed = item.trim().toLowerCase();
    if (trimmed.length === 0) continue;
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
    if (!SUPPORTED_WIN_EXECUTABLE_EXT_SET.has(ext)) continue;
    if (!out.includes(ext)) out.push(ext);
  }
  return out.length > 0 ? out : SUPPORTED_WIN_EXECUTABLE_EXTS;
}

function hasValidWinExecutableExt(
  filePath: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const ext = path.win32.extname(filePath).toLowerCase();
  return ext.length > 0 && SUPPORTED_WIN_EXECUTABLE_EXT_SET.has(ext) && getWinExtensions(env).includes(ext);
}

function isWindowsAppsAliasPath(
  filePath: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const norm = normalizeWinPath(path.win32.resolve(filePath));
  const localAppData = readEnvCaseInsensitive(env, 'LOCALAPPDATA')?.trim();
  if (localAppData && classifyUnsafeLocalPath(localAppData, 'win32') === null) {
    const aliasRoot = normalizeWinPath(path.win32.join(localAppData, 'Microsoft', 'WindowsApps'));
    return norm.toLowerCase() !== aliasRoot.toLowerCase() && isWithinRootWin(norm, aliasRoot);
  }
  const parts = norm.toLowerCase().split('/');
  return (
    (parts.length === 8 || parts.length === 9) &&
    /^[a-z]:$/.test(parts[0] ?? '') &&
    parts[1] === 'users' &&
    (parts[2]?.length ?? 0) > 0 &&
    parts[3] === 'appdata' &&
    parts[4] === 'local' &&
    parts[5] === 'microsoft' &&
    parts[6] === 'windowsapps' &&
    (parts[parts.length - 1]?.length ?? 0) > 0
  );
}

function isWindowsAppsStoreTarget(
  targetPath: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const norm = normalizeWinPath(targetPath);
  const roots: string[] = [];
  const programFiles = readEnvCaseInsensitive(env, 'ProgramFiles')?.trim();
  if (programFiles && classifyUnsafeLocalPath(programFiles, 'win32') === null) {
    roots.push(normalizeWinPath(path.win32.join(programFiles, 'WindowsApps')));
  }
  const systemRoot = readEnvCaseInsensitive(env, 'SystemRoot')?.trim();
  if (systemRoot && classifyUnsafeLocalPath(systemRoot, 'win32') === null) {
    roots.push(normalizeWinPath(path.win32.join(systemRoot, 'SystemApps')));
  }
  if (roots.length > 0) {
    return roots.some((root) => norm.toLowerCase() !== root.toLowerCase() && isWithinRootWin(norm, root));
  }
  return /^[A-Z]:\/(?:program files\/windowsapps|windows\/systemapps)\/.+/i.test(norm);
}

/**
 * 核验 win32 EACCES/EPERM 非目录重解析点是否为真实可执行别名（严防受限目录 Junction 假阳性）：
 * Node 22 / libuv 对 Windows 目录 Junction 与 App Execution Alias 的 lstatSync 均返回
 * isSymbolicLink() === true && isDirectory() === false，必须经 readlinkSync 核验目标路径：
 * - 缺失 readlinkSync、读取失败、目标带尾斜杠（libuv 目录 Junction / Mount Point 典型返回）或含 UNC/设备/ADS/非合法可执行扩展名一律 Fail-Closed 返回 false；
 * - 目标可 stat 时仅当 isFile() === true 放行（目录与悬空链接 ENOENT 均拒收）；
 * - 目标同遭 EACCES/EPERM 时仅当源严格位于 AppData\Local\Microsoft\WindowsApps 且目标严格位于 Program Files\WindowsApps 或 Windows\SystemApps（系统 TrustedInstaller 根）下放行。
 */
function verifyWinAppExecutionAlias(
  filePath: string,
  env: Readonly<Record<string, string | undefined>>,
  fsOps: ExecutableFsLike,
  onTimeout: ((info: ProbeStopInfo) => void) | undefined,
): boolean {
  if (typeof fsOps.readlinkSync !== 'function') {
    return false;
  }
  let rawTarget: string;
  try {
    rawTarget = fsOps.readlinkSync(filePath);
  } catch (err) {
    const stop = classifyProbeStopError(err);
    if (stop) {
      onTimeout?.(stop);
    }
    return false;
  }
  const trimmedTarget = typeof rawTarget === 'string' ? rawTarget.trim() : '';
  if (
    trimmedTarget.length === 0 ||
    /[\\/]$/.test(trimmedTarget) ||
    classifyUnsafeLocalPath(trimmedTarget, 'win32') !== null
  ) {
    return false;
  }
  const resolvedTarget = path.win32.resolve(path.win32.dirname(filePath), trimmedTarget);
  if (
    classifyUnsafeLocalPath(resolvedTarget, 'win32') !== null ||
    !hasValidWinExecutableExt(resolvedTarget, env)
  ) {
    return false;
  }
  try {
    const targetStat = fsOps.statSync(resolvedTarget);
    return targetStat.isFile();
  } catch (err) {
    const stop = classifyProbeStopError(err);
    if (stop) {
      onTimeout?.(stop);
      return false;
    }
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'EACCES' || code === 'EPERM') {
      return isWindowsAppsAliasPath(filePath, env) && isWindowsAppsStoreTarget(resolvedTarget, env);
    }
    return false;
  }
}

/**
 * 统一跨平台可执行文件校验：
 * - 先拦截 UNC / 设备路径 / NTFS ADS（Fail-Closed 返回 false）；
 * - Windows 下无论普通文件还是重解析点均强制校验可执行扩展名白名单（.exe/.cmd/.bat/.com）；
 * - 常规路径以 statSync().isFile()（POSIX 额外校验 X_OK）判定；
 * - Windows App Execution Alias（如 Microsoft\WindowsApps\hermes.exe）为 NTFS 重解析点，
 *   statSync 会抛 EACCES 或 EPERM，必须经 lstatSync 与 readlinkSync 目标核验双确认，
 *   严防将受限目录 Junction 误判为可执行别名；悬空链接（ENOENT）、非重解析点受限文件与 POSIX 无执行权限文件均严格拒收。
 */
export function isExecutableFile(
  filePath: string,
  options: IsExecutableFileOptions = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  if (classifyUnsafeLocalPath(filePath, platform) !== null) {
    return false;
  }
  if (platform === 'win32' && !isSupportedWindowsExecutableExt(filePath, platform)) {
    return false;
  }
  const fsOps = options.fsOps ?? fs;
  try {
    const st = fsOps.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      fsOps.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch (err) {
    const stop = classifyProbeStopError(err);
    if (stop) {
      options.onTimeout?.(stop);
      return false;
    }
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (
      platform === 'win32' &&
      (code === 'EACCES' || code === 'EPERM') &&
      hasValidWinExecutableExt(filePath, env)
    ) {
      try {
        const lst = fsOps.lstatSync(filePath);
        if (!lst.isSymbolicLink() || lst.isDirectory()) {
          return false;
        }
      } catch (lstErr) {
        const lstStop = classifyProbeStopError(lstErr);
        if (lstStop) {
          options.onTimeout?.(lstStop);
        }
        return false;
      }
      return verifyWinAppExecutionAlias(filePath, env, fsOps, options.onTimeout);
    }
    return false;
  }
}

function candidateNames(
  baseName: string,
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  if (platform !== 'win32') return [baseName];
  const ext = path.win32.extname(baseName).toLowerCase();
  const winExts = getWinExtensions(env);
  if (ext.length > 0) {
    if (SUPPORTED_WIN_EXECUTABLE_EXT_SET.has(ext)) {
      return [baseName];
    }
    // Windows 下显式指定非可执行脚本扩展名（如 .js/.vbs/.ps1）时直接拒绝，严禁拼接为 .js.exe 或误放行
    if (/^\.[a-z0-9]+$/i.test(ext)) {
      return [];
    }
  }
  // Windows 下对未带 PATHEXT 扩展名的命令，严禁优先命中无扩展名 POSIX shell shim
  return winExts.map((suffix) => `${baseName}${suffix}`);
}

/**
 * 解析可执行文件真实路径（不依赖外部 where/which 子进程）：
 * - 含路径分隔符时按相对/绝对路径直接探测；
 * - 裸命令名按 PATH（Windows 额外按 PATHEXT）顺序扫描；
 * - 任意候选遇底层超时/中止（ETIMEDOUT/ABORTED）立即终止并返回 null，绝不静默降级后续候选。
 */
export function resolveExecutable(
  command: string,
  options: ResolveExecutableOptions = {},
): string | null {
  const trimmed = command.trim();
  if (trimmed.length === 0) return null;

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const hasSep = trimmed.includes('/') || trimmed.includes('\\');
  let stopInfo: ProbeStopInfo | null = null;
  const markStop = (info: ProbeStopInfo) => {
    if (!stopInfo) {
      stopInfo = info;
      options.onTimeout?.(info);
    }
  };
  const checkOpts: IsExecutableFileOptions = {
    env,
    platform,
    onTimeout: markStop,
    ...(options.fsOps ? { fsOps: options.fsOps } : {}),
  };

  if (hasSep) {
    const pathMod = platform === 'win32' ? path.win32 : path.posix;
    const absBase = pathMod.isAbsolute(trimmed)
      ? trimmed
      : pathMod.resolve(options.cwd ?? process.cwd(), trimmed);
    for (const name of candidateNames(absBase, platform, env)) {
      if (isExecutableFile(name, checkOpts)) {
        return name;
      }
      if (stopInfo) return null;
    }
    return null;
  }

  const pathVar = readEnvCaseInsensitive(env, 'PATH') ?? '';
  const dirs = pathVar
    .split(platform === 'win32' ? ';' : ':')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d.length > 0);
  const names = candidateNames(trimmed, platform, env);
  const pathJoin = platform === 'win32' ? path.win32.join : path.posix.join;

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathJoin(dir, name);
      if (isExecutableFile(candidate, checkOpts)) {
        return candidate;
      }
      if (stopInfo) return null;
    }
  }
  return null;
}
