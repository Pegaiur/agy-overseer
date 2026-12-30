// packages/platform/src/layout.ts — 运行时路径布局单一权威源（统一开发态/静态包态与并行隔离护栏）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  isPluginProfile,
  resolvePluginIdentity,
  type PluginIdentity,
  type PluginProfile,
} from '@ovsr/protocol';
import { readEnvCaseInsensitive } from './env.ts';
import {
  assertSafeLocalPath,
  foldPathKey,
  isExtendedLocalDrivePath,
  isNativeAbsoluteLocalPath,
} from './path-lexical.ts';

export type RuntimeMode = 'dev' | 'bundle';

export interface RuntimeLayoutOptions {
  readonly profile?: PluginProfile;
  readonly mode?: RuntimeMode;
  readonly rootDir?: string;
  readonly pluginDataDir?: string;
  readonly tempDir?: string;
  readonly homeDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface RuntimeLayout {
  readonly profile: PluginProfile;
  readonly identity: PluginIdentity;
  readonly mode: RuntimeMode;
  readonly rootDir: string;
  readonly pluginDataDir: string;
  readonly dbPath: string;
  readonly runsDir: string;
  readonly runtimeStatePath: string;
  readonly lockPath: string;
  readonly workersConfigPath: string;
  readonly worktreesDir: string;
  readonly signalsDir: string;
  readonly mcpEntryPath: string;
  readonly sidecarEntryPath: string;
  readonly boardHtmlPath: string;
}

function nonEmptyPath(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export type RealpathResolver = (filePath: string) => string;

/** 解码本地路径或 file:// URI；解码后强制过共享 UNC / 设备路径 / NTFS ADS 守卫，违规 Fail-Closed 抛 INVALID_INPUT。 */
export function decodeLocalPathOrFileUri(
  rawPath: string,
  fieldName: string = 'path',
): string {
  const trimmed = rawPath.trim();
  if (!/^file:\/\//i.test(trimmed)) {
    return assertSafeLocalPath(trimmed, { fieldName });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `非法的本地 file:// 路径 URI：${trimmed}`,
      { cause, reason: 'invalid_file_uri' },
    );
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '' && host !== 'localhost') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `拒绝非本地 file:// URI 主机名（${parsed.hostname}）：${trimmed}`,
      { reason: 'remote_file_uri_host' },
    );
  }
  if (parsed.pathname.startsWith('//')) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${fieldName} 禁止使用 UNC 或网络路径：${trimmed}`,
      { reason: 'unc_or_network_path' },
    );
  }
  let decoded: string;
  try {
    decoded = fileURLToPath(parsed);
  } catch (cause) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `非法的本地 file:// 路径 URI：${trimmed}`,
      { cause, reason: 'invalid_file_uri' },
    );
  }
  assertSafeLocalPath(decoded, { fieldName });
  // 非 win32 下 file:///C:/repo%3Aads 会被解码为 /C:/repo:ads，补检 Windows 盘符语义的 ADS
  if (process.platform !== 'win32' && /^\/[A-Za-z]:[\\/]/.test(decoded)) {
    assertSafeLocalPath(decoded.slice(1), { fieldName, platform: 'win32' });
  }
  return decoded;
}

/** 校验并解码外部 projectPath：必须为安全本地绝对路径或合法 file:// URI，拒绝相对路径、C:foo、Windows 当前盘根路径（\repo、/repo）、UNC、设备路径与 ADS。 */
export function assertAbsoluteLocalPathOrFileUri(
  rawPath: string,
  fieldName: string = 'projectPath',
): string {
  const decoded = decodeLocalPathOrFileUri(rawPath, fieldName);
  const isAbs =
    isNativeAbsoluteLocalPath(decoded, process.platform) ||
    (process.platform !== 'win32' &&
      (/^[A-Za-z]:[\\/]/.test(decoded) || isExtendedLocalDrivePath(decoded)));
  if (!isAbs) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `字段 ${fieldName} 必须为本地绝对路径或 file:// URI，禁止相对路径：${rawPath}`,
      { reason: 'relative_project_path' },
    );
  }
  return decoded;
}

/**
 * 唯一安全路径规范化出口：
 * 循环向上定位最近已存在的祖先目录并执行 realpathSync.native，再拼回尚未创建的尾部路径段，
 * 防止多层未创建子目录穿透符号链接 / Junction 绕过隔离检查。
 */
export function realpathSafe(
  targetPath: string,
  resolveReal: RealpathResolver = fs.realpathSync.native,
): string {
  const resolved = path.resolve(targetPath);
  try {
    return resolveReal(resolved);
  } catch {
    const trailingSegments: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      trailingSegments.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = resolveReal(current);
        return path.join(realAncestor, ...trailingSegments);
      } catch {
        // 继续向上回溯直至找到最近已存在的祖先目录
      }
    }
  }
}

function normalizeForComparison(filePath: string): string {
  return foldPathKey(path.resolve(filePath));
}

function isPathInsideOrEqual(candidate: string, base: string): boolean {
  const c = normalizeForComparison(candidate);
  const b = normalizeForComparison(base);
  if (c === b) return true;
  return b.endsWith('/') ? c.startsWith(b) : c.startsWith(`${b}/`);
}

/**
 * 并行开发期硬隔离护栏：
 * next profile 下严禁将 PLUGIN_DATA 指向现役 agy-overseer 插件目录或现役数据目录。
 * 候选目录与禁区目录均经 realpathSafe 统一规范化后再比对。
 */
export function assertIsolatedNextDataDir(
  pluginDataDir: string,
  homeDir: string = os.homedir(),
  resolveReal: RealpathResolver = fs.realpathSync.native,
  tempDir: string = os.tmpdir(),
): void {
  const resolvedData = realpathSafe(pluginDataDir, resolveReal);
  const resolvedHome = realpathSafe(homeDir, resolveReal);
  const resolvedTemp = realpathSafe(tempDir, resolveReal);
  const forbiddenDirs = [
    path.join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-overseer'),
    path.join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-overseer-data'),
    path.join(resolvedHome, '.gemini', 'antigravity', 'plugins', 'agy-overseer'),
    path.join(resolvedHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer'),
    path.join(resolvedHome, '.codex'),
    path.join(resolvedHome, '.hermes'),
    path.join(resolvedTemp, 'agy-overseer-data'),
    path.join(resolvedTemp, 'agy-overseer-worktrees'),
    path.join(resolvedTemp, 'agy-overseer-signals'),
  ].map((dir) => realpathSafe(dir, resolveReal));

  for (const forbidden of forbiddenDirs) {
    if (isPathInsideOrEqual(resolvedData, forbidden)) {
      throw new ContractError(
        ERROR_CODES.INVALID_ARGUMENT,
        `next 隔离模式禁止使用现役插件或敏感配置目录作为 PLUGIN_DATA：${resolvedData}`,
        { details: { pluginDataDir: resolvedData } },
      );
    }
  }
}

function detectRuntimeMode(rootDir: string): RuntimeMode {
  const devSidecar = path.join(rootDir, 'packages', 'sidecar', 'src', 'bin.ts');
  const bundleSidecar = path.join(rootDir, 'runtime', 'run-sidecar.mjs');
  if (fs.existsSync(bundleSidecar) && !fs.existsSync(devSidecar)) {
    return 'bundle';
  }
  return 'dev';
}

export function parseProfileFlag(
  argv: readonly string[],
  fallback: PluginProfile = 'next',
): PluginProfile {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile' && i + 1 < argv.length) {
      const value = argv[i + 1];
      if (!isPluginProfile(value)) {
        throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `无效的 --profile 值：${String(value)}`);
      }
      return value;
    }
    if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length);
      if (!isPluginProfile(value)) {
        throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `无效的 --profile 值：${value}`);
      }
      return value;
    }
  }
  return fallback;
}

export function createRuntimeLayout(options: RuntimeLayoutOptions = {}): RuntimeLayout {
  const env = options.env ?? process.env;
  const profile: PluginProfile = options.profile ?? 'next';
  const identity = resolvePluginIdentity(profile);
  const rootDir = realpathSafe(nonEmptyPath(options.rootDir) ?? process.cwd());
  const mode = options.mode ?? detectRuntimeMode(rootDir);
  const explicitHomeDir = nonEmptyPath(options.homeDir);
  const explicitTempDir = nonEmptyPath(options.tempDir);
  const envHomeDir =
    nonEmptyPath(readEnvCaseInsensitive(env, 'USERPROFILE')) ??
    nonEmptyPath(readEnvCaseInsensitive(env, 'HOME'));
  const envTempDir =
    nonEmptyPath(readEnvCaseInsensitive(env, 'TEMP')) ??
    nonEmptyPath(readEnvCaseInsensitive(env, 'TMP')) ??
    nonEmptyPath(readEnvCaseInsensitive(env, 'TMPDIR'));
  const hostHomeDir = os.homedir();
  const hostTempDir = os.tmpdir();
  const homeDir = explicitHomeDir ?? envHomeDir ?? hostHomeDir;
  const tempDir = realpathSafe(explicitTempDir ?? envTempDir ?? hostTempDir);

  const defaultDataDir =
    mode === 'dev'
      ? path.join(rootDir, 'dev-temp', `${identity.pluginName}-data`)
      : path.join(tempDir, `${identity.pluginName}-data`);

  const rawPluginDataDir =
    nonEmptyPath(options.pluginDataDir) ??
    nonEmptyPath(readEnvCaseInsensitive(env, 'OVSR_PLUGIN_DATA')) ??
    nonEmptyPath(readEnvCaseInsensitive(env, 'PLUGIN_DATA')) ??
    defaultDataDir;

  const pluginDataDir = realpathSafe(rawPluginDataDir);
  const worktreesDir = path.join(tempDir, identity.worktreeDirName);
  const signalsDir = path.join(tempDir, `${identity.pluginName}-signals`);

  if (profile === 'next') {
    const dirsToIsolate = [pluginDataDir, worktreesDir, signalsDir];
    for (const dir of dirsToIsolate) {
      assertIsolatedNextDataDir(dir, homeDir, fs.realpathSync.native, tempDir);
    }
    // 未显式覆盖 options.homeDir/options.tempDir 时双检宿主真实目录，杜绝凭 options.env 绕过隔离防线
    if (!explicitHomeDir || !explicitTempDir) {
      const hostFallbackHome = explicitHomeDir ?? hostHomeDir;
      const hostFallbackTemp = realpathSafe(explicitTempDir ?? hostTempDir);
      if (
        foldPathKey(realpathSafe(hostFallbackHome)) !== foldPathKey(realpathSafe(homeDir)) ||
        foldPathKey(hostFallbackTemp) !== foldPathKey(tempDir)
      ) {
        for (const dir of dirsToIsolate) {
          assertIsolatedNextDataDir(
            dir,
            hostFallbackHome,
            fs.realpathSync.native,
            hostFallbackTemp,
          );
        }
      }
    }
  }

  const mcpEntryPath =
    mode === 'bundle'
      ? path.join(rootDir, 'runtime', 'run-mcp.mjs')
      : path.join(rootDir, 'packages', 'mcp', 'src', 'bin.ts');

  const sidecarEntryPath =
    mode === 'bundle'
      ? path.join(rootDir, 'runtime', 'run-sidecar.mjs')
      : path.join(rootDir, 'packages', 'sidecar', 'src', 'bin.ts');

  return Object.freeze({
    profile,
    identity,
    mode,
    rootDir,
    pluginDataDir,
    dbPath: path.join(pluginDataDir, 'overseer-v4.sqlite'),
    runsDir: path.join(pluginDataDir, 'runs-v4'),
    runtimeStatePath: path.join(pluginDataDir, 'sidecar-runtime.json'),
    lockPath: path.join(pluginDataDir, 'sidecar.lock'),
    workersConfigPath: path.join(pluginDataDir, 'workers.json'),
    worktreesDir,
    signalsDir,
    mcpEntryPath,
    sidecarEntryPath,
    boardHtmlPath: path.join(rootDir, 'dist', 'board.html'),
  });
}
