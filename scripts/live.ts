// scripts/live.ts — --profile=next 隔离实机联调入口（强校验分层套件、驱动筛选、授权模式、Windows PATH/TEMP 隔离与现役只读 stat 零变更核查）

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CANONICAL_DRIVER_IDS,
  ContractError,
  ERROR_CODES,
  type CanonicalDriverId,
} from '@ovsr/protocol';
import {
  WORKER_ROLE_ENV_KEY,
  assertIsolatedNextDataDir,
  realpathSafe,
  type RealpathResolver,
} from '@ovsr/platform';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

export const LIVE_WORKTREES_DIR_NAME = 'agy-overseer-next-worktrees' as const;
export const LIVE_SUITES = Object.freeze(['doctor', 'drivers', 'runtime', 'all'] as const);
export const LIVE_AUTH_MODES = Object.freeze(['isolated', 'host-readonly'] as const);

export type LiveSuite = (typeof LIVE_SUITES)[number];
export type LiveAuthMode = (typeof LIVE_AUTH_MODES)[number];

export interface LiveCliOptions {
  readonly profile: 'next';
  readonly suite: LiveSuite;
  readonly drivers: readonly CanonicalDriverId[];
  readonly authMode: LiveAuthMode;
  readonly nodeBin?: string;
  readonly pluginDataDir?: string;
  readonly worktreesDir?: string;
  readonly keepTemp?: boolean;
}

export interface LiveIsolationValidationOptions {
  readonly profile: string;
  readonly pluginDataDir: string;
  readonly worktreesDir?: string;
  readonly homeDir?: string;
  readonly tempDir?: string;
  /** 宿主真实临时目录（用于当 tempDir 指向隔离子目录时，仍同步拦截宿主现役临时目录）。 */
  readonly hostTempDir?: string;
  readonly resolveReal?: RealpathResolver;
}

export interface ValidatedLiveIsolation {
  readonly profile: 'next';
  readonly pluginDataDir: string;
  readonly worktreesRoot: string;
  readonly worktreesDir: string;
}

export interface ReadOnlyStatEntry {
  readonly path: string;
  readonly exists: boolean;
  readonly isFile?: boolean;
  readonly isDirectory?: boolean;
  readonly isSymbolicLink?: boolean;
  readonly size?: number;
  readonly mtimeMs?: number;
  readonly ctimeMs?: number;
  readonly errorCode?: string;
}

export interface ReadOnlyStatDiff {
  readonly path: string;
  readonly before: ReadOnlyStatEntry;
  readonly after: ReadOnlyStatEntry;
}

function normalizeForComparison(filePath: string): string {
  const normalized = path.resolve(filePath).replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isPathInsideOrEqual(candidate: string, base: string): boolean {
  const c = normalizeForComparison(candidate);
  const b = normalizeForComparison(base);
  return c === b || c.startsWith(`${b}/`);
}

function pathsOverlap(a: string, b: string): boolean {
  return isPathInsideOrEqual(a, b) || isPathInsideOrEqual(b, a);
}

function parseDriverCsv(raw: string): readonly CanonicalDriverId[] {
  const parts = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (parts.length === 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      `--driver 不能为空，允许值：${CANONICAL_DRIVER_IDS.join(', ')}。`,
    );
  }
  const seen = new Set<CanonicalDriverId>();
  for (const part of parts) {
    if (!(CANONICAL_DRIVER_IDS as readonly string[]).includes(part)) {
      throw new ContractError(
        ERROR_CODES.INVALID_ARGUMENT,
        `--driver 包含未知驱动：${part}，允许值：${CANONICAL_DRIVER_IDS.join(', ')}。`,
      );
    }
    seen.add(part as CanonicalDriverId);
  }
  return Object.freeze([...seen]);
}

function parseLiveSuite(raw: string): LiveSuite {
  if (!(LIVE_SUITES as readonly string[]).includes(raw)) {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      `--suite 非法：${raw}，允许值：${LIVE_SUITES.join('|')}。`,
    );
  }
  return raw as LiveSuite;
}

function parseLiveAuthMode(raw: string): LiveAuthMode {
  if (!(LIVE_AUTH_MODES as readonly string[]).includes(raw)) {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      `--auth-mode 非法：${raw}，允许值：${LIVE_AUTH_MODES.join('|')}。`,
    );
  }
  return raw as LiveAuthMode;
}

/**
 * 解析并强校验 live CLI 参数：
 * - 默认且强制 --profile=next，传入任何非 next profile（含重复参数）立即 Fail-Closed 拒绝；
 * - 默认 --suite=doctor（绝不隐式跑全目录）、--auth-mode=isolated、三驱动全选。
 */
export function parseLiveCliOptions(argv: readonly string[]): LiveCliOptions {
  let profile = 'next';
  let suite: LiveSuite = 'doctor';
  let drivers: readonly CanonicalDriverId[] = [...CANONICAL_DRIVER_IDS];
  let authMode: LiveAuthMode = 'isolated';
  let nodeBin: string | undefined;
  let pluginDataDir: string | undefined;
  let worktreesDir: string | undefined;
  let keepTemp = false;

  const assertProfileNext = (value: string | undefined): void => {
    if (value !== 'next') {
      throw new ContractError(
        ERROR_CODES.INVALID_ARGUMENT,
        `实机联调强制仅允许 --profile=next，拒绝 profile=${String(value)}。`,
        { details: { profile: value } },
      );
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--profile') {
      assertProfileNext(i + 1 < argv.length ? argv[i + 1] : undefined);
      profile = 'next';
      i += 1;
    } else if (arg.startsWith('--profile=')) {
      assertProfileNext(arg.slice('--profile='.length));
      profile = 'next';
    } else if (arg === '--suite' && i + 1 < argv.length) {
      suite = parseLiveSuite(argv[i + 1]!);
      i += 1;
    } else if (arg.startsWith('--suite=')) {
      suite = parseLiveSuite(arg.slice('--suite='.length));
    } else if (arg === '--driver' && i + 1 < argv.length) {
      drivers = parseDriverCsv(argv[i + 1]!);
      i += 1;
    } else if (arg.startsWith('--driver=')) {
      drivers = parseDriverCsv(arg.slice('--driver='.length));
    } else if (arg === '--auth-mode' && i + 1 < argv.length) {
      authMode = parseLiveAuthMode(argv[i + 1]!);
      i += 1;
    } else if (arg.startsWith('--auth-mode=')) {
      authMode = parseLiveAuthMode(arg.slice('--auth-mode='.length));
    } else if (arg === '--node-bin' && i + 1 < argv.length) {
      const val = argv[i + 1]!.trim();
      if (!val) throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, '--node-bin 不能为空。');
      nodeBin = val;
      i += 1;
    } else if (arg.startsWith('--node-bin=')) {
      const val = arg.slice('--node-bin='.length).trim();
      if (!val) throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, '--node-bin 不能为空。');
      nodeBin = val;
    } else if (arg === '--plugin-data' && i + 1 < argv.length) {
      pluginDataDir = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith('--plugin-data=')) {
      pluginDataDir = arg.slice('--plugin-data='.length);
    } else if (arg === '--worktrees-dir' && i + 1 < argv.length) {
      worktreesDir = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith('--worktrees-dir=')) {
      worktreesDir = arg.slice('--worktrees-dir='.length);
    } else if (arg === '--keep-temp') {
      keepTemp = true;
    } else if (arg.startsWith('-')) {
      throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, `live 脚本不支持的参数：${arg}`);
    }
  }

  return {
    profile: 'next',
    suite,
    drivers: Object.freeze([...drivers]),
    authMode,
    nodeBin,
    pluginDataDir,
    worktreesDir,
    keepTemp,
  };
}

/** 构造敏感现役路径清单（仅用于只读 stat 快照与隔离边界校验，绝不读取内容）。 */
export function listActiveSensitivePaths(
  homeDir: string = os.homedir(),
  tempDir: string = os.tmpdir(),
): readonly string[] {
  return [
    path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-overseer'),
    path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-overseer-data'),
    path.join(homeDir, '.gemini', 'config', 'plugins', 'agy-overseer-data', 'overseer-v4.sqlite'),
    path.join(homeDir, '.gemini', 'antigravity', 'plugins', 'agy-overseer'),
    path.join(homeDir, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer'),
    path.join(
      homeDir,
      '.gemini',
      'antigravity',
      'plugin_data',
      'agy-overseer',
      'overseer-v4.sqlite',
    ),
    path.join(homeDir, '.gemini', 'config', 'config.json'),
    path.join(homeDir, '.codex'),
    path.join(homeDir, '.hermes'),
    path.join(tempDir, 'agy-overseer-data'),
    path.join(tempDir, 'agy-overseer-data', 'overseer-v4.sqlite'),
  ];
}

/** 纯只读 lstat 元数据快照（绝不读取任何文件内容，不创建或修改任何目录）。 */
export function captureReadOnlyStatSnapshot(
  targets: readonly string[],
): readonly ReadOnlyStatEntry[] {
  return targets.map((target) => {
    try {
      const st = fs.lstatSync(target);
      return {
        path: target,
        exists: true,
        isFile: st.isFile(),
        isDirectory: st.isDirectory(),
        isSymbolicLink: st.isSymbolicLink(),
        size: st.size,
        mtimeMs: st.mtimeMs,
        ctimeMs: st.ctimeMs,
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      return {
        path: target,
        exists: false,
        ...(code && code !== 'ENOENT' ? { errorCode: code } : {}),
      };
    }
  });
}

/** 对比两次只读 stat 快照，返回出现任何元数据变更的条目。 */
export function diffReadOnlyStatSnapshots(
  before: readonly ReadOnlyStatEntry[],
  after: readonly ReadOnlyStatEntry[],
): readonly ReadOnlyStatDiff[] {
  const afterMap = new Map(after.map((e) => [e.path, e]));
  const diffs: ReadOnlyStatDiff[] = [];
  for (const prev of before) {
    const next = afterMap.get(prev.path) ?? { path: prev.path, exists: false };
    const changed =
      prev.exists !== next.exists ||
      prev.isFile !== next.isFile ||
      prev.isDirectory !== next.isDirectory ||
      prev.isSymbolicLink !== next.isSymbolicLink ||
      prev.size !== next.size ||
      prev.mtimeMs !== next.mtimeMs ||
      prev.ctimeMs !== next.ctimeMs ||
      prev.errorCode !== next.errorCode;
    if (changed) {
      diffs.push({ path: prev.path, before: prev, after: next });
    }
  }
  return diffs;
}

/**
 * 实机联调启动前 Fail-Closed 强隔离校验：
 * 1. 强制 profile === 'next'；
 * 2. 调用 assertIsolatedNextDataDir 并双向校验绝不触碰/包含现役插件目录、现役数据目录、~/.codex、~/.hermes 或 ~/.gemini/config/config.json；
 * 3. 工作树根目录严格限定于 path.join(os.tmpdir(), 'agy-overseer-next-worktrees') 内。
 */
export function assertLiveIsolation(options: LiveIsolationValidationOptions): ValidatedLiveIsolation {
  if (options.profile !== 'next') {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      `实机联调仅允许 profile=next，拒绝 profile=${options.profile}。`,
    );
  }

  const homeDir = options.homeDir ?? os.homedir();
  const tempDir = options.tempDir ?? os.tmpdir();
  const hostTempDir = options.hostTempDir ?? tempDir;
  const resolveReal = options.resolveReal ?? fs.realpathSync.native;

  if (typeof options.pluginDataDir !== 'string' || options.pluginDataDir.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, 'PLUGIN_DATA 路径不能为空。');
  }

  const resolvedData = realpathSafe(options.pluginDataDir, resolveReal);
  assertIsolatedNextDataDir(resolvedData, homeDir, resolveReal, tempDir);
  if (normalizeForComparison(hostTempDir) !== normalizeForComparison(tempDir)) {
    assertIsolatedNextDataDir(resolvedData, homeDir, resolveReal, hostTempDir);
  }

  const resolvedHome = realpathSafe(homeDir, resolveReal);
  const resolvedTemp = realpathSafe(tempDir, resolveReal);
  const resolvedHostTemp = realpathSafe(hostTempDir, resolveReal);
  const sensitiveTargets = [
    ...listActiveSensitivePaths(resolvedHome, resolvedTemp),
    ...listActiveSensitivePaths(resolvedHome, resolvedHostTemp),
    path.join(resolvedTemp, 'agy-overseer-worktrees'),
    path.join(resolvedTemp, 'agy-overseer-signals'),
    path.join(resolvedHostTemp, 'agy-overseer-worktrees'),
    path.join(resolvedHostTemp, 'agy-overseer-signals'),
  ].map((p) => realpathSafe(p, resolveReal));

  for (const sensitive of sensitiveTargets) {
    if (pathsOverlap(resolvedData, sensitive)) {
      throw new ContractError(
        ERROR_CODES.INVALID_ARGUMENT,
        `next 实机联调禁止触碰或包含现役/敏感目录：${resolvedData}`,
        { details: { pluginDataDir: resolvedData, sensitive } },
      );
    }
  }

  const expectedWorktreesRoot = path.join(resolvedTemp, LIVE_WORKTREES_DIR_NAME);
  const worktreesRoot = realpathSafe(path.join(tempDir, LIVE_WORKTREES_DIR_NAME), resolveReal);
  const resolvedWorktrees = realpathSafe(options.worktreesDir ?? worktreesRoot, resolveReal);

  // 严禁固定工作树根通过符号链接 / Junction 重定向至任意其它目录（即使仍在 tempDir 内）
  if (normalizeForComparison(worktreesRoot) !== normalizeForComparison(expectedWorktreesRoot)) {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      `实机联调工作树根目录不得通过链接重定向（期望 ${expectedWorktreesRoot}，实际 ${worktreesRoot}）。`,
      { details: { expectedWorktreesRoot, worktreesRoot } },
    );
  }

  assertIsolatedNextDataDir(worktreesRoot, homeDir, resolveReal, tempDir);
  assertIsolatedNextDataDir(resolvedWorktrees, homeDir, resolveReal, tempDir);
  for (const sensitive of sensitiveTargets) {
    if (pathsOverlap(worktreesRoot, sensitive) || pathsOverlap(resolvedWorktrees, sensitive)) {
      throw new ContractError(
        ERROR_CODES.INVALID_ARGUMENT,
        `实机联调工作树目录指向或包含现役/敏感目录：${resolvedWorktrees}`,
        { details: { worktreesRoot, worktreesDir: resolvedWorktrees, sensitive } },
      );
    }
  }
  if (!isPathInsideOrEqual(resolvedWorktrees, expectedWorktreesRoot)) {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      `实机联调工作树目录必须严格位于 ${expectedWorktreesRoot} 内，实际：${resolvedWorktrees}`,
      { details: { worktreesDir: resolvedWorktrees, expectedRoot: expectedWorktreesRoot } },
    );
  }

  return {
    profile: 'next',
    pluginDataDir: resolvedData,
    worktreesRoot,
    worktreesDir: resolvedWorktrees,
  };
}

function collectLiveTestFiles(liveDir: string): string[] {
  if (!fs.existsSync(liveDir)) return [];
  const files: string[] = [];
  for (const entry of fs.readdirSync(liveDir, { withFileTypes: true })) {
    const full = path.join(liveDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectLiveTestFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      files.push(full);
    }
  }
  return files.sort();
}

/**
 * 按 --suite 显式筛选实机测试文件（绝不在默认 doctor 下隐式扫描并执行整目录）：
 * - doctor：仅 isolated-live-harness.test.ts 及 doctor/ 子目录或 *-doctor.test.ts；
 * - drivers：仅 drivers/ 子目录或 driver-*.test.ts / *-drivers.test.ts；
 * - runtime：仅 runtime/ 子目录或 runtime-*.test.ts / *-runtime.test.ts；
 * - all：全部 tests/live 下 *.test.ts。
 */
export function selectLiveTestFiles(liveDir: string, suite: LiveSuite): readonly string[] {
  const allFiles = collectLiveTestFiles(liveDir);
  if (suite === 'all') return allFiles;

  const normalizedRoot = path.resolve(liveDir);
  return allFiles.filter((filePath) => {
    const rel = path.relative(normalizedRoot, filePath).replaceAll('\\', '/');
    const base = path.basename(rel);
    if (suite === 'doctor') {
      return (
        rel === 'isolated-live-harness.test.ts' ||
        rel.startsWith('doctor/') ||
        base.endsWith('-doctor.test.ts')
      );
    }
    if (suite === 'drivers') {
      return (
        rel.startsWith('drivers/') ||
        base.startsWith('driver-') ||
        base.endsWith('-drivers.test.ts')
      );
    }
    return (
      rel.startsWith('runtime/') ||
      base.startsWith('runtime-') ||
      base.endsWith('-runtime.test.ts')
    );
  });
}

function setEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  key: string,
  value: string | undefined,
): void {
  const upper = key.toUpperCase();
  for (const existing of Object.keys(env)) {
    if (existing.toUpperCase() === upper) {
      delete env[existing];
    }
  }
  if (value !== undefined) {
    env[key] = value;
  }
}

/**
 * 构造隔离实机子进程环境（做好 Windows PATH/Path 大小写归一化与隔离临时目录透传）：
 * - isolated 模式：覆写 HOME/USERPROFILE/CODEX_HOME/HERMES_HOME 至空隔离目录；
 * - host-readonly 模式：不覆写宿主 HOME/USERPROFILE/CODEX_HOME/HERMES_HOME，仅显式传递 OVSR_LIVE_AUTH_MODE=host-readonly。
 */
export function buildLiveChildEnv(params: {
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly authMode: LiveAuthMode;
  readonly suite: LiveSuite;
  readonly drivers: readonly CanonicalDriverId[];
  readonly pluginDataDir: string;
  readonly worktreesDir: string;
  readonly isolatedHomeDir: string;
  readonly isolatedTempDir: string;
}): Record<string, string | undefined> {
  const source = params.baseEnv ?? process.env;
  const clean: Record<string, string | undefined> = {};
  let capturedPath: string | undefined;

  for (const [k, v] of Object.entries(source)) {
    if (k.toUpperCase() === WORKER_ROLE_ENV_KEY) continue;
    if (k.toUpperCase() === 'PATH') {
      if (typeof v === 'string' && v.length > 0 && capturedPath === undefined) {
        capturedPath = v;
      }
      continue;
    }
    clean[k] = v;
  }

  if (capturedPath !== undefined) {
    clean['PATH'] = capturedPath;
  }

  setEnvCaseInsensitive(clean, 'TEMP', params.isolatedTempDir);
  setEnvCaseInsensitive(clean, 'TMP', params.isolatedTempDir);
  setEnvCaseInsensitive(clean, 'TMPDIR', params.isolatedTempDir);
  setEnvCaseInsensitive(clean, 'OVSR_LIVE_PROFILE', 'next');
  setEnvCaseInsensitive(clean, 'OVSR_LIVE_SUITE', params.suite);
  setEnvCaseInsensitive(clean, 'OVSR_LIVE_DRIVERS', params.drivers.join(','));
  setEnvCaseInsensitive(clean, 'OVSR_LIVE_AUTH_MODE', params.authMode);
  setEnvCaseInsensitive(clean, 'OVSR_PLUGIN_DATA', params.pluginDataDir);
  setEnvCaseInsensitive(clean, 'PLUGIN_DATA', params.pluginDataDir);
  setEnvCaseInsensitive(clean, 'OVSR_LIVE_WORKTREES_DIR', params.worktreesDir);
  setEnvCaseInsensitive(clean, 'OVSR_LIVE_ISOLATED_HOME', params.isolatedHomeDir);

  if (params.authMode === 'isolated') {
    const isolatedCodexHome = path.join(params.isolatedHomeDir, '.codex');
    const isolatedHermesHome = path.join(params.isolatedHomeDir, '.hermes');
    setEnvCaseInsensitive(clean, 'HOME', params.isolatedHomeDir);
    setEnvCaseInsensitive(clean, 'USERPROFILE', params.isolatedHomeDir);
    setEnvCaseInsensitive(clean, 'CODEX_HOME', isolatedCodexHome);
    setEnvCaseInsensitive(clean, 'HERMES_HOME', isolatedHermesHome);
  }

  return clean;
}

export async function runIsolatedLiveTests(
  options: LiveCliOptions,
  repoRoot: string = REPO_ROOT,
): Promise<number> {
  const runSuffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const createdTempData = options.pluginDataDir === undefined;
  const rawDataDir =
    options.pluginDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-next-live-data-'));

  const hostTempDir = os.tmpdir();
  const createdTempWorktreeSubdir = options.worktreesDir === undefined;
  const createdTempDir = options.worktreesDir === undefined;
  const isolatedTempDir = createdTempDir
    ? fs.mkdtempSync(path.join(hostTempDir, 'ovsr-next-live-tmp-'))
    : hostTempDir;

  // 保证父进程派生的 validated.worktreesDir 与子进程 os.tmpdir() 始终同源对齐
  const worktreesRoot = path.join(isolatedTempDir, LIVE_WORKTREES_DIR_NAME);
  const rawWorktreesDir =
    options.worktreesDir ?? path.join(worktreesRoot, `live-run-${runSuffix}`);

  let validated: ValidatedLiveIsolation;
  try {
    validated = assertLiveIsolation({
      profile: options.profile,
      pluginDataDir: rawDataDir,
      worktreesDir: rawWorktreesDir,
      tempDir: isolatedTempDir,
      hostTempDir,
    });
  } catch (err) {
    if (createdTempData && fs.existsSync(rawDataDir)) {
      fs.rmSync(rawDataDir, { recursive: true, force: true });
    }
    if (createdTempDir && fs.existsSync(isolatedTempDir)) {
      fs.rmSync(isolatedTempDir, { recursive: true, force: true });
    }
    throw err;
  }

  const isolatedHomeDir = fs.mkdtempSync(path.join(hostTempDir, 'ovsr-next-live-home-'));
  fs.mkdirSync(path.join(isolatedHomeDir, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(isolatedHomeDir, '.hermes'), { recursive: true });
  fs.mkdirSync(validated.pluginDataDir, { recursive: true });
  fs.mkdirSync(validated.worktreesDir, { recursive: true });

  const liveTestsDir = path.join(repoRoot, 'tests', 'live');
  const testFiles = selectLiveTestFiles(liveTestsDir, options.suite);
  if (testFiles.length === 0) {
    fs.rmSync(isolatedHomeDir, { recursive: true, force: true });
    if (createdTempDir && fs.existsSync(isolatedTempDir)) {
      fs.rmSync(isolatedTempDir, { recursive: true, force: true });
    }
    if (createdTempData && fs.existsSync(validated.pluginDataDir)) {
      fs.rmSync(validated.pluginDataDir, { recursive: true, force: true });
    }
    throw new ContractError(
      ERROR_CODES.NOT_FOUND,
      `[live] 当前 --suite=${options.suite} 在 ${liveTestsDir} 下未匹配到任何实机测试文件。`,
      { details: { suite: options.suite, liveTestsDir } },
    );
  }

  const sensitiveTargets = listActiveSensitivePaths(os.homedir(), hostTempDir);
  const beforeSnapshot = captureReadOnlyStatSnapshot(sensitiveTargets);

  try {
    const childEnv = buildLiveChildEnv({
      authMode: options.authMode,
      suite: options.suite,
      drivers: options.drivers,
      pluginDataDir: validated.pluginDataDir,
      worktreesDir: validated.worktreesDir,
      isolatedHomeDir,
      isolatedTempDir,
    });

    const nodeBin = options.nodeBin ?? process.execPath;
    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(nodeBin, ['--test', ...testFiles], {
        cwd: repoRoot,
        stdio: 'inherit',
        env: childEnv,
      });
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        resolve(signal ? 1 : (code ?? 1));
      });
    });

    const afterSnapshot = captureReadOnlyStatSnapshot(sensitiveTargets);
    const diffs = diffReadOnlyStatSnapshots(beforeSnapshot, afterSnapshot);
    if (diffs.length > 0) {
      const cliHomes = new Set(
        [path.join(os.homedir(), '.codex'), path.join(os.homedir(), '.hermes')].map((p) =>
          normalizeForComparison(p),
        ),
      );
      const hardDiffs =
        options.authMode === 'host-readonly'
          ? diffs.filter((d) => !cliHomes.has(normalizeForComparison(d.path)))
          : diffs;
      const expectedCliDiffs =
        options.authMode === 'host-readonly'
          ? diffs.filter((d) => cliHomes.has(normalizeForComparison(d.path)))
          : [];
      if (expectedCliDiffs.length > 0) {
        console.warn(
          `[live:audit-notice] host-readonly 模式下外部 CLI 主目录元数据发生预期变更（非现役 OVSR 目录）：${JSON.stringify(expectedCliDiffs.map((d) => d.path))}`,
        );
      }
      if (hardDiffs.length > 0) {
        console.error(
          `[live] 现役敏感路径在运行前后发生元数据变更：${JSON.stringify(hardDiffs.map((d) => d.path))}`,
        );
        return 1;
      }
    }

    return exitCode;
  } finally {
    if (!options.keepTemp) {
      const toRemove = [
        ...(createdTempData ? [validated.pluginDataDir] : []),
        ...(createdTempWorktreeSubdir ? [validated.worktreesDir] : []),
        isolatedHomeDir,
        ...(createdTempDir ? [isolatedTempDir] : []),
      ];
      for (const dir of toRemove) {
        if (fs.existsSync(dir)) {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
      }
    }
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const cliOptions = parseLiveCliOptions(process.argv.slice(2));
  const exitCode = await runIsolatedLiveTests(cliOptions);
  process.exitCode = exitCode;
}
