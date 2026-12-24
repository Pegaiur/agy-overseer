// packages/platform/src/executable.ts — 跨平台可执行文件解析（支持 Windows PATHEXT、App Execution Alias 重解析点与绝对路径验证）

import fs from 'node:fs';
import path from 'node:path';

export interface ExecutableFsStatsLike {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface ExecutableFsLike {
  statSync(filePath: string): ExecutableFsStatsLike;
  lstatSync(filePath: string): ExecutableFsStatsLike;
  accessSync(filePath: string, mode: number): void;
}

export interface IsExecutableFileOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly fsOps?: ExecutableFsLike;
}

export interface ResolveExecutableOptions extends IsExecutableFileOptions {
  readonly cwd?: string;
}

function getWinExtensions(env: Readonly<Record<string, string | undefined>>): readonly string[] {
  const raw = env['PATHEXT'] ?? env['pathext'] ?? '.COM;.EXE;.BAT;.CMD';
  const list = raw
    .split(';')
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .map((item) => (item.startsWith('.') ? item.toLowerCase() : `.${item.toLowerCase()}`));
  return list.length > 0 ? list : ['.exe', '.cmd', '.bat', '.com'];
}

function hasValidWinExecutableExt(
  filePath: string,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext.length > 0 && getWinExtensions(env).includes(ext);
}

/**
 * 统一跨平台可执行文件校验：
 * - 常规路径以 statSync().isFile()（POSIX 额外校验 X_OK）判定；
 * - Windows App Execution Alias（如 Microsoft\WindowsApps\hermes.exe）为 NTFS 重解析点，
 *   statSync 会抛 EACCES 而 lstatSync 报告非目录符号链接/重解析点；仅对 win32 合法可执行扩展名予以放行，
 *   仍严格拒绝目录、普通悬空链接（ENOENT）、非重解析点受限文件与 POSIX 无执行权限文件。
 */
export function isExecutableFile(
  filePath: string,
  options: IsExecutableFileOptions = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const fsOps = options.fsOps ?? fs;
  try {
    const st = fsOps.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      fsOps.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch (err) {
    if (
      platform === 'win32' &&
      (err as NodeJS.ErrnoException | null)?.code === 'EACCES' &&
      hasValidWinExecutableExt(filePath, env)
    ) {
      try {
        const lst = fsOps.lstatSync(filePath);
        return lst.isSymbolicLink() && !lst.isDirectory();
      } catch {
        return false;
      }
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
  const ext = path.extname(baseName).toLowerCase();
  const winExts = getWinExtensions(env);
  if (ext.length > 0 && winExts.includes(ext)) {
    return [baseName];
  }
  // Windows 下对未带 PATHEXT 扩展名的命令，严禁优先命中无扩展名 POSIX shell shim
  return winExts.map((suffix) => `${baseName}${suffix}`);
}

/**
 * 解析可执行文件真实路径（不依赖外部 where/which 子进程）：
 * - 含路径分隔符时按相对/绝对路径直接探测；
 * - 裸命令名按 PATH（Windows 额外按 PATHEXT）顺序扫描。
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
  const checkOpts: IsExecutableFileOptions = {
    env,
    platform,
    ...(options.fsOps ? { fsOps: options.fsOps } : {}),
  };

  if (hasSep) {
    const absBase = path.isAbsolute(trimmed)
      ? trimmed
      : path.resolve(options.cwd ?? process.cwd(), trimmed);
    for (const name of candidateNames(absBase, platform, env)) {
      if (isExecutableFile(name, checkOpts)) {
        return name;
      }
    }
    return null;
  }

  const pathVar = env['PATH'] ?? env['Path'] ?? env['path'] ?? '';
  const dirs = pathVar
    .split(platform === 'win32' ? ';' : ':')
    .map((d) => d.trim().replace(/^"(.*)"$/, '$1'))
    .filter((d) => d.length > 0);
  const names = candidateNames(trimmed, platform, env);

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate, checkOpts)) {
        return candidate;
      }
    }
  }
  return null;
}
