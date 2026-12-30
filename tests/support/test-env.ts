// tests/support/test-env.ts — 测试环境构造助手（剥离外层 Worker 角色 + 严格离线子进程环境隔离）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  WORKER_ROLE_ENV_KEY,
  createRuntimeLayout,
  realpathSafe,
  type RuntimeLayout,
  type RuntimeLayoutOptions,
} from '@ovsr/platform';
import { makeRealTempDir, rmTempDirSafe } from './test-fs.ts';

const HERMES_CLI_PATH_ENV_KEY = 'HERMES_CLI_PATH';
const CODEX_CLI_PATH_ENV_KEY = 'CODEX_CLI_PATH';
const TEMP_ENV_KEYS = ['TEMP', 'TMP', 'TMPDIR'] as const;

/** 大小写不敏感删除环境变量对象中的指定键（解决 Windows PATH/Path、TEMP/Temp 重复键冲突）。 */
export function deleteEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  key: string,
): void {
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper) {
      delete env[existing];
    }
  }
}

/** 大小写不敏感设置环境变量键（先清除同义大小写变体，再写入单一规范键名）。 */
export function setEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  key: string,
  value: string | undefined,
): void {
  deleteEnvCaseInsensitive(env, key);
  if (value !== undefined) {
    env[key] = value;
  }
}

/** 大小写不敏感读取环境变量字符串值。 */
export function getEnvCaseInsensitive(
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

/** 按与 os.tmpdir() 一致的平台优先级（Windows: TEMP→TMP→TMPDIR；POSIX: TMPDIR→TMP→TEMP）解析有效临时目录。 */
function resolveEffectiveTempDir(
  env: Readonly<Record<string, string | undefined>>,
  fallbackTempDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const order =
    platform === 'win32'
      ? (['TEMP', 'TMP', 'TMPDIR'] as const)
      : (['TMPDIR', 'TMP', 'TEMP'] as const);
  for (const key of order) {
    const raw = getEnvCaseInsensitive(env, key);
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0) {
        return realpathSafe(trimmed);
      }
    }
  }
  return realpathSafe(fallbackTempDir);
}

/** 规范化构造带前置 binDir 的非 Worker 环境变量（清除全部 PATH/Path 变体后仅写单一规范 PATH）。 */
export function withPrependedPathEnv(
  binDir: string,
  extra?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const base = createNonWorkerEnv(extra);
  const currentPath = getEnvCaseInsensitive(base, 'PATH') ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const nextPath = currentPath.length > 0 ? `${binDir}${sep}${currentPath}` : binDir;
  setEnvCaseInsensitive(base, 'PATH', nextPath);
  return base;
}

function findGitBinDir(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string | null {
  const pathVar = getEnvCaseInsensitive(sourceEnv, 'PATH') ?? '';
  const sep = platform === 'win32' ? ';' : ':';
  const exeName = platform === 'win32' ? 'git.exe' : 'git';
  for (const rawDir of pathVar.split(sep)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (dir.length === 0) continue;
    // 严格排除 WindowsApps 别名目录，避免顺带引入 codex/hermes 别名
    if (platform === 'win32' && /\\windowsapps(?:\\|$)/i.test(dir)) continue;
    try {
      const candidate = path.join(dir, exeName);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return dir;
      }
    } catch {
      // 忽略不可访问目录
    }
  }
  return null;
}

const DRIVER_CLI_BASENAMES = ['agy', 'codex', 'hermes'] as const;
const WIN_CLI_EXTS = ['.exe', '.cmd', '.bat', '.com', ''] as const;

export type LstatLike = (filePath: string) => {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
};

function isMissingFsError(err: unknown): boolean {
  const code = (err as { readonly code?: string } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function hasNamedCliEntry(
  dir: string,
  baseNames: readonly string[],
  platform: NodeJS.Platform,
  lstatFn: LstatLike = fs.lstatSync,
): boolean {
  const exts = platform === 'win32' ? WIN_CLI_EXTS : ([''] as const);
  for (const base of baseNames) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${base}${ext}`);
      try {
        const lst = lstatFn(candidate);
        // 凡非目录条目（含常规文件、符号链接与 Windows App Execution Alias 重解析点）均视为存在外部 CLI
        if (!lst.isDirectory()) {
          return true;
        }
      } catch (err) {
        // EACCES/EPERM 等非缺失错误按 Fail-Closed 视为可能存在受限别名，避免放行混装目录
        if (!isMissingFsError(err)) {
          return true;
        }
      }
    }
  }
  return false;
}

/** 检测指定目录是否包含任意外部驱动可执行文件、符号链接或 Windows App Execution Alias。 */
export function hasExternalDriverCli(
  dir: string,
  platform: NodeJS.Platform,
  lstatFn: LstatLike = fs.lstatSync,
): boolean {
  return hasNamedCliEntry(dir, DRIVER_CLI_BASENAMES, platform, lstatFn);
}

/** 将单一可执行文件隔离映射至专用 safeBinDir，严禁把混装真实驱动的宿主目录整体放入 PATH。 */
function exposeSingleExeInSafeBin(
  exePath: string,
  safeBinDir: string,
  platform: NodeJS.Platform,
): string {
  fs.mkdirSync(safeBinDir, { recursive: true });
  const baseName = path.basename(exePath);
  const dest = path.join(safeBinDir, baseName);
  if (fs.existsSync(dest)) return safeBinDir;
  try {
    fs.linkSync(exePath, dest);
    return safeBinDir;
  } catch {
    // 跨卷或受限环境退回符号链接 / shim
  }
  try {
    fs.symlinkSync(exePath, dest);
    return safeBinDir;
  } catch {
    // 回退轻量脚本转发
  }
  if (platform === 'win32') {
    const cmdName = `${path.basename(exePath, path.extname(exePath))}.cmd`;
    fs.writeFileSync(path.join(safeBinDir, cmdName), `@echo off\r\n"${exePath}" %*\r\n`, 'utf8');
  } else {
    fs.writeFileSync(dest, `#!/bin/sh\nexec "${exePath}" "$@"\n`, { encoding: 'utf8', mode: 0o755 });
  }
  return safeBinDir;
}

function buildNarrowedOfflinePath(
  sourceEnv: Readonly<Record<string, string | undefined>>,
  extraBinDirs: readonly string[],
  includeGit: boolean,
  platform: NodeJS.Platform,
  safeBinDir: string,
  nodeBinDir: string,
): string {
  const sep = platform === 'win32' ? ';' : ':';
  const rawDirs: string[] = [...extraBinDirs];

  const nodeExeName = platform === 'win32' ? 'node.exe' : 'node';
  const nodeExeCandidate = path.join(nodeBinDir, nodeExeName);
  if (hasExternalDriverCli(nodeBinDir, platform)) {
    if (fs.existsSync(nodeExeCandidate)) {
      rawDirs.push(exposeSingleExeInSafeBin(nodeExeCandidate, safeBinDir, platform));
    }
  } else {
    rawDirs.push(nodeBinDir);
  }

  if (platform === 'win32') {
    const sysRoot = getEnvCaseInsensitive(sourceEnv, 'SystemRoot') ?? 'C:\\Windows';
    rawDirs.push(path.join(sysRoot, 'System32'), sysRoot);
  } else {
    rawDirs.push('/usr/bin', '/bin');
  }

  if (includeGit) {
    const gitDir = findGitBinDir(sourceEnv, platform);
    if (gitDir) {
      if (hasExternalDriverCli(gitDir, platform)) {
        const gitExeName = platform === 'win32' ? 'git.exe' : 'git';
        rawDirs.push(exposeSingleExeInSafeBin(path.join(gitDir, gitExeName), safeBinDir, platform));
      } else {
        rawDirs.push(gitDir);
      }
    }
  }

  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const dir of rawDirs) {
    const clean = dir.trim();
    if (clean.length === 0) continue;
    const key = platform === 'win32' ? clean.toLowerCase() : clean;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(clean);
  }
  return deduped.join(sep);
}

/** 构造剥离 AGY_OVERSEER_WORKER_ROLE 的干净环境变量副本（供非防递归测试在 Worker 宿主下自举运行）。 */
export function createNonWorkerEnv(
  overrides: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() === WORKER_ROLE_ENV_KEY) continue;
    clean[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (key.toUpperCase() === 'PATH') {
      setEnvCaseInsensitive(clean, 'PATH', value);
    } else if (value === undefined) {
      deleteEnvCaseInsensitive(clean, key);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

export interface IsolatedOfflineEnvOptions {
  /** 隔离目录父级（省略则在 os.tmpdir() 下创建并在 cleanup() 中删除）。 */
  readonly rootDir?: string;
  /** 可选外部临时目录（显式传入时规范化并确保存在，且 cleanup/cleanupAsync 绝不删除该外部目录）。 */
  readonly tempDir?: string;
  /** 需前置到收窄 PATH 的测试假 bin 目录（如假 agy.cmd 所在目录）。 */
  readonly extraBinDirs?: readonly string[];
  /** 是否在收窄 PATH 中保留 git 所在目录（默认 true）。 */
  readonly includeGit?: boolean;
  /** Node 所在目录（默认 path.dirname(process.execPath)，供测试注入混装目录）。 */
  readonly nodeBinDir?: string;
  /** 额外覆盖的环境变量（undefined 表示大小写不敏感删除）。 */
  readonly overrides?: Readonly<Record<string, string | undefined>>;
}

export interface IsolatedOfflineEnv {
  readonly env: Record<string, string | undefined>;
  readonly rootDir: string;
  readonly tempDir: string;
  readonly homeDir: string;
  readonly appDataDir: string;
  readonly localAppDataDir: string;
  readonly codexHome: string;
  readonly hermesHome: string;
  readonly narrowedPath: string;
  readonly cleanup: () => void;
  readonly cleanupAsync: () => Promise<void>;
}

/**
 * 构造严格的离线子进程隔离环境：
 * - 剥离 AGY_OVERSEER_WORKER_ROLE 与 HERMES_CLI_PATH；
 * - 隔离 HOME / USERPROFILE / APPDATA / LOCALAPPDATA / CODEX_HOME / HERMES_HOME 至空目录；
 * - 大小写不敏感写入单一规范 TEMP / TMP / TMPDIR（若 overrides 显式覆写非空临时键，则 tempDir 按平台 os.tmpdir() 优先级同步解析）；
 * - Windows 下大小写归一化 PATH/Path 并收窄至测试所需最小系统/Node/Git + 测试假 bin 目录，
 *   从源头封堵离线测试误启真实外部 codex / hermes / agy CLI 的缺口。
 */
export function createIsolatedOfflineEnv(
  options: IsolatedOfflineEnvOptions = {},
): IsolatedOfflineEnv {
  const ownedRoot = options.rootDir === undefined;
  const rootDir = ownedRoot
    ? makeRealTempDir('ovsr-offline-env-')
    : realpathSafe(
        path.join(
          options.rootDir,
          `.offline-env-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
        ),
      );

  const defaultTempDir = path.join(rootDir, 'tmp');
  const requestedTempDir = options.tempDir ?? defaultTempDir;
  const homeDir = path.join(rootDir, 'home');
  const appDataDir = path.join(rootDir, 'appdata');
  const localAppDataDir = path.join(rootDir, 'localappdata');
  const codexHome = path.join(homeDir, '.codex');
  const hermesHome = path.join(homeDir, '.hermes');

  for (const dir of [requestedTempDir, homeDir, appDataDir, localAppDataDir, codexHome, hermesHome]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const initialTempDir = realpathSafe(requestedTempDir);

  const baseEnv = createNonWorkerEnv();
  const extraBinDirs = options.extraBinDirs ?? [];
  const hasFakeHermesInExtra = extraBinDirs.some((dir) =>
    hasNamedCliEntry(dir, ['hermes'], process.platform),
  );
  if (hasFakeHermesInExtra) {
    deleteEnvCaseInsensitive(baseEnv, HERMES_CLI_PATH_ENV_KEY);
  } else {
    // 指向隔离目录内不存在的哨兵路径，既清除宿主 HERMES_CLI_PATH，又彻底阻断 POSIX 固定安装路径（/opt/homebrew/bin/hermes、/usr/local/bin/hermes）回退
    setEnvCaseInsensitive(
      baseEnv,
      HERMES_CLI_PATH_ENV_KEY,
      path.join(rootDir, '__offline_hermes_disabled__'),
    );
  }
  const hasFakeCodexInExtra = extraBinDirs.some((dir) =>
    hasNamedCliEntry(dir, ['codex'], process.platform),
  );
  if (hasFakeCodexInExtra) {
    deleteEnvCaseInsensitive(baseEnv, CODEX_CLI_PATH_ENV_KEY);
  } else {
    // 指向隔离目录内不存在的哨兵路径，阻断离线测试误发现宿主 Windows Codex Desktop / MSIX 注册表
    setEnvCaseInsensitive(
      baseEnv,
      CODEX_CLI_PATH_ENV_KEY,
      path.join(rootDir, '__offline_codex_disabled__'),
    );
  }

  const narrowedPath = buildNarrowedOfflinePath(
    process.env,
    extraBinDirs,
    options.includeGit !== false,
    process.platform,
    path.join(rootDir, 'safe-bin'),
    options.nodeBinDir ?? path.dirname(process.execPath),
  );

  setEnvCaseInsensitive(baseEnv, 'PATH', narrowedPath);
  setEnvCaseInsensitive(baseEnv, 'HOME', homeDir);
  setEnvCaseInsensitive(baseEnv, 'USERPROFILE', homeDir);
  setEnvCaseInsensitive(baseEnv, 'APPDATA', appDataDir);
  setEnvCaseInsensitive(baseEnv, 'LOCALAPPDATA', localAppDataDir);
  setEnvCaseInsensitive(baseEnv, 'CODEX_HOME', codexHome);
  setEnvCaseInsensitive(baseEnv, 'HERMES_HOME', hermesHome);
  for (const tempKey of TEMP_ENV_KEYS) {
    setEnvCaseInsensitive(baseEnv, tempKey, initialTempDir);
  }

  const explicitTempKeys = new Set<string>();
  const explicitTempValues: Record<string, string | undefined> = {};
  if (options.overrides) {
    for (const [key, value] of Object.entries(options.overrides)) {
      const upper = key.toUpperCase();
      if (upper === 'PATH') {
        setEnvCaseInsensitive(baseEnv, 'PATH', value);
      } else if (upper === 'TEMP' || upper === 'TMP' || upper === 'TMPDIR') {
        explicitTempKeys.add(upper);
        // 若调用方以相对路径覆写临时目录，统一规范化为绝对路径，避免不同 cwd 的子进程解析到不同目录
        const normalizedTempValue =
          typeof value === 'string' && value.trim().length > 0
            ? realpathSafe(path.resolve(value.trim()))
            : value;
        explicitTempValues[upper] = normalizedTempValue;
        setEnvCaseInsensitive(baseEnv, upper, normalizedTempValue);
      } else if (value === undefined) {
        deleteEnvCaseInsensitive(baseEnv, key);
      } else {
        setEnvCaseInsensitive(baseEnv, key, value);
      }
    }
  }

  // 若调用方显式覆写了任一非空临时键，将未显式指定的同义临时键同步为该有效覆写目录，
  // 防止默认写入的 TMPDIR（POSIX 最高优先级）或 TEMP（Windows 最高优先级）架空既有调用方的显式覆写
  const explicitOrder =
    process.platform === 'win32'
      ? (['TEMP', 'TMP', 'TMPDIR'] as const)
      : (['TMPDIR', 'TMP', 'TEMP'] as const);
  let explicitEffectiveTemp: string | undefined;
  for (const key of explicitOrder) {
    const raw = explicitTempValues[key];
    if (typeof raw === 'string' && raw.trim().length > 0) {
      explicitEffectiveTemp = raw.trim();
      break;
    }
  }
  if (explicitEffectiveTemp !== undefined) {
    for (const key of TEMP_ENV_KEYS) {
      if (!explicitTempKeys.has(key)) {
        setEnvCaseInsensitive(baseEnv, key, explicitEffectiveTemp);
      }
    }
  }

  const effectiveTempDir = resolveEffectiveTempDir(baseEnv, initialTempDir);

  return {
    env: baseEnv,
    rootDir,
    tempDir: effectiveTempDir,
    homeDir,
    appDataDir,
    localAppDataDir,
    codexHome,
    hermesHome,
    narrowedPath,
    cleanup() {
      // 仅删除本函数自建的 rootDir，绝不误删调用方传入的 options.tempDir 或 overrides 指定的外部临时目录
      if (fs.existsSync(rootDir)) {
        try {
          fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {
          // Windows 句柄延迟释放兜底
        }
      }
    },
    async cleanupAsync() {
      await rmTempDirSafe(rootDir);
    },
  };
}

/** 基于隔离环境构造父子对齐的 RuntimeLayout（显式透传 homeDir / tempDir / env，规避生产 layout.ts 忽略 options.env）。 */
export function createIsolatedRuntimeLayout(
  offlineEnv: Pick<IsolatedOfflineEnv, 'env' | 'homeDir' | 'tempDir'>,
  layoutOptions: RuntimeLayoutOptions = {},
): RuntimeLayout {
  return createRuntimeLayout({
    ...layoutOptions,
    homeDir: layoutOptions.homeDir ?? offlineEnv.homeDir,
    tempDir: layoutOptions.tempDir ?? offlineEnv.tempDir,
    env: layoutOptions.env ?? offlineEnv.env,
  });
}

/**
 * 构造纯 ASCII Windows .cmd 包装脚本：
 * 英文 Windows cmd.exe（CP437）直接解析含中文路径的 .cmd 会产生乱码，
 * 通过 Base64 在 Node.js 运行时按 UTF-8 还原脚本路径，并原样保留 process.argv.slice(2)。
 */
export function formatWinNodeScriptCmd(
  scriptPath: string,
  nodeExe: string = process.execPath,
): string {
  const b64 = Buffer.from(scriptPath, 'utf8').toString('base64');
  const label = path.basename(scriptPath).replace(/[^A-Za-z0-9._-]/g, '_') || 'script';
  return `@echo off\r\n"${nodeExe}" --input-type=module -e "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(Buffer.from('${b64}','base64').toString('utf8')).href);" -- ${label} %*\r\n`;
}
