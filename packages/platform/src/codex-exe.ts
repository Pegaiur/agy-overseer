// packages/platform/src/codex-exe.ts — Codex CLI/Desktop 跨平台可执行文件解析（含 Windows MSIX AppModel 与本地 bin 发现）

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isExecutableFile,
  resolveExecutable,
  type ExecutableFsLike,
} from './executable.ts';

export const CODEX_CLI_PATH_ENV_KEY = 'CODEX_CLI_PATH';

const CODEX_MSIX_PACKAGES_REG_KEY =
  'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
const DEFAULT_REG_TIMEOUT_MS = 1_500;

export interface ResolveCodexExecutableOptions {
  readonly cmd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
  readonly homeDir?: string;
  /** 显式提供候选路径列表；传入空数组 [] 时跳过本地 Desktop/VS Code 扩展与 Windows 注册表回退。 */
  readonly commonPaths?: readonly string[];
  readonly fsOps?: ExecutableFsLike;
  /** 可选注入 Windows MSIX Codex PackageRootFolder 查询器（供离线单测验证）。 */
  readonly queryMsixPackageRoots?: () => readonly string[];
}

function getEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string') {
      return v;
    }
  }
  return undefined;
}

/** 从 `reg.exe query ... /f OpenAI.Codex_ /k` 输出解析子键路径（按版本号降序，优先最新版）。 */
export function parseCodexRegPackageKeys(stdout: string): readonly string[] {
  const keys = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^HKEY_/i.test(line) && /\\OpenAI\.Codex_/i.test(line));
  return keys.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
}

/** 从 `reg.exe query <key> /v PackageRootFolder` 输出提取安装根目录。 */
export function parseCodexPackageRootFolder(stdout: string): string | null {
  const match = stdout.match(/PackageRootFolder\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
  const raw = match?.[1]?.trim();
  return raw && raw.length > 0 ? raw : null;
}

function defaultQueryCodexMsixPackageRoots(
  env: Readonly<Record<string, string | undefined>>,
  explicitEnvProvided: boolean,
): readonly string[] {
  const rawSysRoot = getEnvCaseInsensitive(env, 'SystemRoot');
  if (explicitEnvProvided && !rawSysRoot) return [];
  const sysRoot = rawSysRoot ?? 'C:\\Windows';
  const regExe = path.win32.join(sysRoot, 'System32', 'reg.exe');
  if (!fs.existsSync(regExe)) return [];

  let listOut = '';
  try {
    listOut = execFileSync(
      regExe,
      ['query', CODEX_MSIX_PACKAGES_REG_KEY, '/f', 'OpenAI.Codex_', '/k'],
      {
        encoding: 'utf8',
        timeout: DEFAULT_REG_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
  } catch {
    return [];
  }

  const roots: string[] = [];
  for (const keyPath of parseCodexRegPackageKeys(listOut)) {
    try {
      const valOut = execFileSync(regExe, ['query', keyPath, '/v', 'PackageRootFolder'], {
        encoding: 'utf8',
        timeout: DEFAULT_REG_TIMEOUT_MS,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const root = parseCodexPackageRootFolder(valOut);
      if (root) roots.push(root);
    } catch {
      // 忽略单个损坏/无权访问的注册表子键
    }
  }
  return roots;
}

function collectWindowsLocalCodexCandidates(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
): readonly string[] {
  const candidates: string[] = [];
  const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA');
  if (localAppData && localAppData.trim().length > 0) {
    const binRoot = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin');
    try {
      if (fs.existsSync(binRoot)) {
        const entries = fs.readdirSync(binRoot);
        const withMtime: Array<{ readonly file: string; readonly mtimeMs: number }> = [];
        for (const entry of entries) {
          if (!entry || entry === '.' || entry === '..' || /[\\/\0]/.test(entry)) continue;
          const cand =
            entry.toLowerCase() === 'codex.exe'
              ? path.win32.join(binRoot, entry)
              : path.win32.join(binRoot, entry, 'codex.exe');
          try {
            const st = fs.statSync(cand);
            if (st.isFile()) withMtime.push({ file: cand, mtimeMs: st.mtimeMs });
          } catch {
            // 忽略缺失项
          }
        }
        withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const item of withMtime) candidates.push(item.file);
      }
    } catch {
      // 忽略不可读目录
    }
  }

  const effectiveHome =
    homeDir ?? getEnvCaseInsensitive(env, 'USERPROFILE') ?? getEnvCaseInsensitive(env, 'HOME');
  if (effectiveHome && effectiveHome.trim().length > 0) {
    const extRoot = path.win32.join(effectiveHome, '.vscode', 'extensions');
    try {
      if (fs.existsSync(extRoot)) {
        const dirs = fs
          .readdirSync(extRoot)
          .filter((name) => name.toLowerCase().startsWith('openai.chatgpt-'))
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
        const archOrder =
          process.arch === 'arm64'
            ? (['windows-arm64', 'windows-x86_64'] as const)
            : (['windows-x86_64', 'windows-arm64'] as const);
        for (const dir of dirs) {
          for (const archDir of archOrder) {
            candidates.push(path.win32.join(extRoot, dir, 'bin', archDir, 'codex.exe'));
          }
        }
      }
    } catch {
      // 忽略不可读扩展目录
    }
  }

  return candidates;
}

/**
 * 跨平台解析 Codex 可执行文件：
 * 1. 优先显式 CODEX_CLI_PATH（若已设置且无效直接返回 null，绝不回退宿主目录或注册表）；
 * 2. PATH 扫描（支持用户自装 CLI 与测试假 bin）；
 * 3. 若 cmd 为裸 'codex' 且未通过 commonPaths=[] 禁用，按需查 Windows Codex Desktop 本地 bin、VS Code 扩展与 MSIX AppModel 注册表。
 */
export function resolveCodexExecutable(options: ResolveCodexExecutableOptions = {}): string | null {
  const cmd = options.cmd?.trim() || 'codex';
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exeCheckOpts = {
    env,
    platform,
    ...(options.fsOps ? { fsOps: options.fsOps } : {}),
  };

  const explicit = getEnvCaseInsensitive(env, CODEX_CLI_PATH_ENV_KEY)?.trim();
  if (explicit && explicit.length > 0) {
    const resolvedExplicit = resolveExecutable(explicit, {
      ...exeCheckOpts,
      cwd: options.cwd,
    });
    if (resolvedExplicit) return resolvedExplicit;
    if (isExecutableFile(explicit, exeCheckOpts)) return explicit;
    return null;
  }

  const fromPath = resolveExecutable(cmd, {
    ...exeCheckOpts,
    cwd: options.cwd,
  });
  if (fromPath) return fromPath;

  // 仅对裸 'codex' 名称执行桌面安装与 MSIX 注册表回退
  const isBareCodex = cmd.toLowerCase() === 'codex' && !cmd.includes('/') && !cmd.includes('\\');
  if (!isBareCodex) return null;

  if (options.commonPaths !== undefined) {
    for (const candidate of options.commonPaths) {
      const trimmed = candidate.trim();
      if (trimmed.length === 0) continue;
      if (isExecutableFile(trimmed, exeCheckOpts)) return trimmed;
    }
    return null;
  }

  if (platform === 'win32') {
    const fallbackHome = options.env ? undefined : os.homedir();
    for (const candidate of collectWindowsLocalCodexCandidates(
      env,
      options.homeDir ?? fallbackHome,
    )) {
      if (isExecutableFile(candidate, exeCheckOpts)) return candidate;
    }

    const queryRoots =
      options.queryMsixPackageRoots ??
      (() => defaultQueryCodexMsixPackageRoots(env, options.env !== undefined));
    for (const pkgRoot of queryRoots()) {
      const candidate = path.win32.join(pkgRoot, 'app', 'resources', 'codex.exe');
      if (isExecutableFile(candidate, exeCheckOpts)) return candidate;
    }
  }

  return null;
}
