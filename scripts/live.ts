// scripts/live.ts — --profile=next 隔离实机联调入口（强校验 PLUGIN_DATA 与临时工作树边界，零干扰现役目录）

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  WORKER_ROLE_ENV_KEY,
  assertIsolatedNextDataDir,
  realpathSafe,
  type RealpathResolver,
} from '@ovsr/platform';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

export const LIVE_WORKTREES_DIR_NAME = 'agy-overseer-next-worktrees' as const;

export interface LiveCliOptions {
  readonly profile: 'next';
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
  readonly resolveReal?: RealpathResolver;
}

export interface ValidatedLiveIsolation {
  readonly profile: 'next';
  readonly pluginDataDir: string;
  readonly worktreesRoot: string;
  readonly worktreesDir: string;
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

/**
 * 解析并强校验 live CLI 参数：
 * 默认且强制 --profile=next，传入任何非 next profile 立即 Fail-Closed 拒绝。
 */
export function parseLiveCliOptions(argv: readonly string[]): LiveCliOptions {
  let profile = 'next';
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
      const value = i + 1 < argv.length ? argv[i + 1] : undefined;
      assertProfileNext(value);
      profile = 'next';
      i += 1;
    } else if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length);
      assertProfileNext(value);
      profile = 'next';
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

  if (profile !== 'next') {
    throw new ContractError(
      ERROR_CODES.INVALID_ARGUMENT,
      `实机联调强制仅允许 --profile=next，拒绝 profile=${profile}。`,
      { details: { profile } },
    );
  }

  return {
    profile: 'next',
    pluginDataDir,
    worktreesDir,
    keepTemp,
  };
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
  const resolveReal = options.resolveReal ?? fs.realpathSync.native;

  if (typeof options.pluginDataDir !== 'string' || options.pluginDataDir.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_ARGUMENT, 'PLUGIN_DATA 路径不能为空。');
  }

  const resolvedData = realpathSafe(options.pluginDataDir, resolveReal);
  assertIsolatedNextDataDir(resolvedData, homeDir, resolveReal, tempDir);

  const resolvedHome = realpathSafe(homeDir, resolveReal);
  const resolvedTemp = realpathSafe(tempDir, resolveReal);
  const sensitiveTargets = [
    path.join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-overseer'),
    path.join(resolvedHome, '.gemini', 'config', 'plugins', 'agy-overseer-data'),
    path.join(resolvedHome, '.gemini', 'antigravity', 'plugins', 'agy-overseer'),
    path.join(resolvedHome, '.gemini', 'config', 'config.json'),
    path.join(resolvedHome, '.codex'),
    path.join(resolvedHome, '.hermes'),
    path.join(resolvedTemp, 'agy-overseer-data'),
    path.join(resolvedTemp, 'agy-overseer-worktrees'),
    path.join(resolvedTemp, 'agy-overseer-signals'),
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

function buildCleanChildEnv(
  overrides: Readonly<Record<string, string>>,
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase() === WORKER_ROLE_ENV_KEY) continue;
    clean[k] = v;
  }
  return { ...clean, ...overrides };
}

export async function runIsolatedLiveTests(
  options: LiveCliOptions,
  repoRoot: string = REPO_ROOT,
): Promise<number> {
  const runSuffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const createdTempData = options.pluginDataDir === undefined;
  const rawDataDir =
    options.pluginDataDir ??
    fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-next-live-data-'));

  const worktreesRoot = path.join(os.tmpdir(), LIVE_WORKTREES_DIR_NAME);
  const createdTempWorktreeSubdir = options.worktreesDir === undefined;
  const rawWorktreesDir =
    options.worktreesDir ?? path.join(worktreesRoot, `live-run-${runSuffix}`);

  let validated: ValidatedLiveIsolation;
  try {
    validated = assertLiveIsolation({
      profile: options.profile,
      pluginDataDir: rawDataDir,
      worktreesDir: rawWorktreesDir,
    });
  } catch (err) {
    if (createdTempData && fs.existsSync(rawDataDir)) {
      fs.rmSync(rawDataDir, { recursive: true, force: true });
    }
    throw err;
  }

  const createdTempHome = true;
  const isolatedHomeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-next-live-home-'));
  const isolatedCodexHome = path.join(isolatedHomeDir, '.codex');
  const isolatedHermesHome = path.join(isolatedHomeDir, '.hermes');
  fs.mkdirSync(isolatedCodexHome, { recursive: true });
  fs.mkdirSync(isolatedHermesHome, { recursive: true });

  fs.mkdirSync(validated.pluginDataDir, { recursive: true });
  fs.mkdirSync(validated.worktreesDir, { recursive: true });

  const liveTestsDir = path.join(repoRoot, 'tests', 'live');
  const testFiles = collectLiveTestFiles(liveTestsDir);
  if (testFiles.length === 0) {
    if (createdTempHome && fs.existsSync(isolatedHomeDir)) {
      fs.rmSync(isolatedHomeDir, { recursive: true, force: true });
    }
    throw new Error(`[live] 未在 ${liveTestsDir} 找到任何 *.test.ts 实机测试文件。`);
  }

  try {
    const childEnv = buildCleanChildEnv({
      OVSR_LIVE_PROFILE: 'next',
      OVSR_PLUGIN_DATA: validated.pluginDataDir,
      PLUGIN_DATA: validated.pluginDataDir,
      OVSR_LIVE_WORKTREES_DIR: validated.worktreesDir,
      OVSR_LIVE_ISOLATED_HOME: isolatedHomeDir,
      CODEX_HOME: isolatedCodexHome,
      HERMES_HOME: isolatedHermesHome,
    });

    const exitCode = await new Promise<number>((resolve, reject) => {
      const child = spawn(process.execPath, ['--test', ...testFiles], {
        cwd: repoRoot,
        stdio: 'inherit',
        env: childEnv,
      });
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (signal) {
          resolve(1);
          return;
        }
        resolve(code ?? 1);
      });
    });
    return exitCode;
  } finally {
    if (!options.keepTemp) {
      if (createdTempData && fs.existsSync(validated.pluginDataDir)) {
        fs.rmSync(validated.pluginDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
      if (createdTempWorktreeSubdir && fs.existsSync(validated.worktreesDir)) {
        fs.rmSync(validated.worktreesDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
      if (createdTempHome && fs.existsSync(isolatedHomeDir)) {
        fs.rmSync(isolatedHomeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
