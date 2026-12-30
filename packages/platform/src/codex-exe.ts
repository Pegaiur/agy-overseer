// packages/platform/src/codex-exe.ts — Codex CLI/Desktop 跨平台可执行文件解析（含 Windows MSIX AppModel 与本地 bin 发现）

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEnvCaseInsensitive } from './env.ts';
import {
  classifyProbeStopError,
  isExecutableFile,
  isSupportedWindowsExecutableExt,
  resolveExecutable,
  type ExecutableFsLike,
  type ProbeStopInfo,
} from './executable.ts';
import { classifyUnsafeLocalPath } from './path-lexical.ts';

export const CODEX_CLI_PATH_ENV_KEY = 'CODEX_CLI_PATH';

const CODEX_MSIX_PACKAGES_REG_KEY =
  'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';
const DEFAULT_REG_TIMEOUT_MS = 1_500;

export interface CodexExecutableFsLike extends ExecutableFsLike {
  existsSync?(filePath: string): boolean;
  readdirSync?(dirPath: string): string[];
}

export interface ResolveCodexExecutableOptions {
  readonly cmd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
  readonly homeDir?: string;
  /** 显式提供候选路径列表；传入空数组 [] 时跳过本地 Desktop/VS Code 扩展与 Windows 注册表回退。 */
  readonly commonPaths?: readonly string[];
  readonly fsOps?: CodexExecutableFsLike;
  /** 可选注入 Windows MSIX Codex PackageRootFolder 查询器（供离线单测验证）。 */
  readonly queryMsixPackageRoots?: () => readonly string[];
  /** 可选注入 reg.exe 同步执行器（供离线单测验证超时传播）。 */
  readonly execReg?: (
    regExe: string,
    args: readonly string[],
    options: { readonly timeout: number },
  ) => string;
  /** 底层 FS 或注册表探测遇到 ETIMEDOUT / ABORTED 时通知调用方，且立即中止回退。 */
  readonly onTimeout?: (info: ProbeStopInfo) => void;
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
  markStop: (info: ProbeStopInfo) => void,
  execReg?: ResolveCodexExecutableOptions['execReg'],
  existsFn: (p: string) => boolean = fs.existsSync,
): readonly string[] {
  const rawSysRoot = readEnvCaseInsensitive(env, 'SystemRoot');
  if (explicitEnvProvided && !rawSysRoot) return [];
  const sysRoot = rawSysRoot ?? 'C:\\Windows';
  const regExe = path.win32.join(sysRoot, 'System32', 'reg.exe');
  if (!execReg && !existsFn(regExe)) return [];

  const runReg = (args: readonly string[]): string =>
    execReg
      ? execReg(regExe, args, { timeout: DEFAULT_REG_TIMEOUT_MS })
      : execFileSync(regExe, [...args], {
          encoding: 'utf8',
          timeout: DEFAULT_REG_TIMEOUT_MS,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        });

  let listOut = '';
  try {
    listOut = runReg(['query', CODEX_MSIX_PACKAGES_REG_KEY, '/f', 'OpenAI.Codex_', '/k']);
  } catch (err) {
    const stop = classifyProbeStopError(err);
    if (stop) markStop(stop);
    return [];
  }

  const roots: string[] = [];
  for (const keyPath of parseCodexRegPackageKeys(listOut)) {
    try {
      const valOut = runReg(['query', keyPath, '/v', 'PackageRootFolder']);
      const root = parseCodexPackageRootFolder(valOut);
      if (root) roots.push(root);
    } catch (err) {
      const stop = classifyProbeStopError(err);
      if (stop) {
        markStop(stop);
        return [];
      }
      // 忽略单个损坏/无权访问的注册表子键
    }
  }
  return roots;
}

function collectWindowsDesktopBinCandidates(
  env: Readonly<Record<string, string | undefined>>,
  fsOps: CodexExecutableFsLike | undefined,
  markStop: (info: ProbeStopInfo) => void,
): readonly string[] {
  const candidates: string[] = [];
  const localAppData = readEnvCaseInsensitive(env, 'LOCALAPPDATA');
  if (!localAppData || localAppData.trim().length === 0) return candidates;
  const existsFn = fsOps?.existsSync ?? fs.existsSync;
  const readdirFn = fsOps?.readdirSync ?? fs.readdirSync;
  const statFn = fsOps?.statSync ?? fs.statSync;

  const binRoot = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin');
  try {
    if (existsFn(binRoot)) {
      const entries = readdirFn(binRoot);
      const withMtime: Array<{ readonly file: string; readonly mtimeMs: number }> = [];
      for (const entry of entries) {
        if (!entry || entry === '.' || entry === '..' || /[\\/\0]/.test(entry)) continue;
        const cand =
          entry.toLowerCase() === 'codex.exe'
            ? path.win32.join(binRoot, entry)
            : path.win32.join(binRoot, entry, 'codex.exe');
        try {
          const st = statFn(cand) as { isFile(): boolean; mtimeMs?: number };
          if (st.isFile()) {
            withMtime.push({
              file: cand,
              mtimeMs: typeof st.mtimeMs === 'number' ? st.mtimeMs : 0,
            });
          }
        } catch (err) {
          const stop = classifyProbeStopError(err);
          if (stop) {
            markStop(stop);
            return [];
          }
          // 忽略缺失项
        }
      }
      withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of withMtime) candidates.push(item.file);
    }
  } catch (err) {
    const stop = classifyProbeStopError(err);
    if (stop) markStop(stop);
  }
  return candidates;
}

function collectWindowsExtensionCodexCandidates(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string | undefined,
  fsOps: CodexExecutableFsLike | undefined,
  markStop: (info: ProbeStopInfo) => void,
): readonly string[] {
  const candidates: string[] = [];
  const effectiveHome =
    homeDir ?? readEnvCaseInsensitive(env, 'USERPROFILE') ?? readEnvCaseInsensitive(env, 'HOME');
  if (!effectiveHome || effectiveHome.trim().length === 0) return candidates;

  const existsFn = fsOps?.existsSync ?? fs.existsSync;
  const readdirFn = fsOps?.readdirSync ?? fs.readdirSync;
  const extRoots = [
    path.win32.join(effectiveHome, '.vscode', 'extensions'),
    path.win32.join(effectiveHome, '.antigravity', 'extensions'),
  ];
  const archOrder =
    process.arch === 'arm64'
      ? (['windows-arm64', 'windows-x86_64'] as const)
      : (['windows-x86_64', 'windows-arm64'] as const);

  for (const extRoot of extRoots) {
    try {
      if (!existsFn(extRoot)) continue;
      const dirs = readdirFn(extRoot)
        .filter((name) => name.toLowerCase().startsWith('openai.chatgpt-'))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const dir of dirs) {
        for (const archDir of archOrder) {
          candidates.push(path.win32.join(extRoot, dir, 'bin', archDir, 'codex.exe'));
        }
      }
    } catch (err) {
      const stop = classifyProbeStopError(err);
      if (stop) {
        markStop(stop);
        return [];
      }
      // 忽略不可读扩展目录
    }
  }
  return candidates;
}

/**
 * 跨平台解析 Codex 可执行文件：
 * 1. 优先显式 CODEX_CLI_PATH（若已设置且无效直接返回 null，绝不回退宿主目录或注册表）；
 * 2. PATH 扫描（优先于本地 Desktop/扩展/注册表，且遇 ETIMEDOUT/ABORTED 立即终止，严禁静默降级旧副本）；
 * 3. 若 cmd 为裸 'codex' 且未通过 commonPaths=[] 禁用，依次查 Windows Desktop 本地 bin -> 编辑器扩展目录（.vscode / .antigravity）-> MSIX AppModel 注册表；
 *    高优先级命中即返回，避免慢/异常扩展目录 readdir 抢先阻断 PATH 或 Desktop bin。
 */
export function resolveCodexExecutable(options: ResolveCodexExecutableOptions = {}): string | null {
  const cmd = options.cmd?.trim() || 'codex';
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  let stopInfo: ProbeStopInfo | null = null;
  const markStop = (info: ProbeStopInfo) => {
    if (!stopInfo) {
      stopInfo = info;
      options.onTimeout?.(info);
    }
  };
  const exeCheckOpts = {
    env,
    platform,
    onTimeout: markStop,
    ...(options.fsOps ? { fsOps: options.fsOps } : {}),
  };

  const explicit = readEnvCaseInsensitive(env, CODEX_CLI_PATH_ENV_KEY)?.trim();
  if (explicit && explicit.length > 0) {
    if (classifyUnsafeLocalPath(explicit, platform) !== null) {
      return null;
    }
    const resolvedExplicit = resolveExecutable(explicit, {
      ...exeCheckOpts,
      cwd: options.cwd,
    });
    if (resolvedExplicit) return resolvedExplicit;
    if (stopInfo) return null;
    if (isSupportedWindowsExecutableExt(explicit, platform) && isExecutableFile(explicit, exeCheckOpts)) {
      return explicit;
    }
    return null;
  }

  const fromPath = resolveExecutable(cmd, {
    ...exeCheckOpts,
    cwd: options.cwd,
  });
  if (fromPath) return fromPath;
  // PATH 阶段遇超时/中止严禁继续降级到 Desktop/扩展/注册表旧副本
  if (stopInfo) return null;

  // 仅对裸 'codex' 名称执行桌面安装与 MSIX 注册表回退
  const isBareCodex = cmd.toLowerCase() === 'codex' && !cmd.includes('/') && !cmd.includes('\\');
  if (!isBareCodex) return null;

  if (options.commonPaths !== undefined) {
    for (const candidate of options.commonPaths) {
      const trimmed = candidate.trim();
      if (trimmed.length === 0) continue;
      if (!isSupportedWindowsExecutableExt(trimmed, platform)) continue;
      if (isExecutableFile(trimmed, exeCheckOpts)) return trimmed;
      if (stopInfo) return null;
    }
    return null;
  }

  if (platform === 'win32') {
    // 1) Windows Desktop 本地 bin（先于编辑器扩展目录，命中即返回）
    for (const candidate of collectWindowsDesktopBinCandidates(env, options.fsOps, markStop)) {
      if (stopInfo) return null;
      if (isExecutableFile(candidate, exeCheckOpts)) return candidate;
      if (stopInfo) return null;
    }
    if (stopInfo) return null;

    // 2) 仅高优先级全部未命中后才扫描编辑器扩展目录（.vscode / .antigravity）
    const fallbackHome = options.env ? undefined : os.homedir();
    for (const candidate of collectWindowsExtensionCodexCandidates(
      env,
      options.homeDir ?? fallbackHome,
      options.fsOps,
      markStop,
    )) {
      if (stopInfo) return null;
      if (isExecutableFile(candidate, exeCheckOpts)) return candidate;
      if (stopInfo) return null;
    }
    if (stopInfo) return null;

    // 3) Windows MSIX AppModel 注册表回退
    let roots: readonly string[] = [];
    if (options.queryMsixPackageRoots) {
      try {
        roots = options.queryMsixPackageRoots();
      } catch (err) {
        const stop = classifyProbeStopError(err);
        if (stop) markStop(stop);
        return null;
      }
    } else {
      roots = defaultQueryCodexMsixPackageRoots(
        env,
        options.env !== undefined,
        markStop,
        options.execReg,
        options.fsOps?.existsSync ?? fs.existsSync,
      );
    }
    if (stopInfo) return null;
    for (const pkgRoot of roots) {
      const trimmedRoot = pkgRoot.trim();
      if (trimmedRoot.length === 0 || classifyUnsafeLocalPath(trimmedRoot, platform) !== null) {
        continue;
      }
      const candidate = path.win32.join(trimmedRoot, 'app', 'resources', 'codex.exe');
      if (classifyUnsafeLocalPath(candidate, platform) !== null) {
        continue;
      }
      if (isExecutableFile(candidate, exeCheckOpts)) return candidate;
      if (stopInfo) return null;
    }
  }

  return null;
}
