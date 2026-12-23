// packages/platform/src/executable.ts — 跨平台可执行文件解析（支持 Windows PATHEXT 与绝对路径验证）

import fs from 'node:fs';
import path from 'node:path';

export interface ResolveExecutableOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
}

function isRegularFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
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

  if (hasSep) {
    const absBase = path.isAbsolute(trimmed)
      ? trimmed
      : path.resolve(options.cwd ?? process.cwd(), trimmed);
    for (const name of candidateNames(absBase, platform, env)) {
      if (isRegularFile(name, platform)) {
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
      if (isRegularFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}
