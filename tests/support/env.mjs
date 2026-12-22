// 测试环境公共工具：临时目录（t.after 自动重试清理）、干净环境变量、告警剥离与异步等待原语。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSafe as platformRealpathSafe } from '../../src/platform/fs-security.mjs';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * 解析测试路径：委托平台层 realpathSafe（优先 .native 展开 Windows 8.3 短名并在 EPERM/EACCES 时回落 realpathSync），失败时回落 path.resolve。
 */
export function resolveTestPath(p, opts = undefined) {
  try {
    return platformRealpathSafe(p, opts);
  } catch {
    return path.resolve(p);
  }
}

export function delay(ms = 10) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function waitFor(predicate, { timeoutMs = 4_000, intervalMs = 10, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}`);
}

export async function removeDirWithRetry(dirPath, { maxAttempts = 30, delayMs = 100 } = {}) {
  if (!dirPath) return;
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const retryable = err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'ENOTEMPTY';
      if (retryable && i < maxAttempts - 1) {
        await delay(delayMs);
        continue;
      }
      throw err;
    }
  }
}

/**
 * 创建隔离临时目录并在测试上下文结束时自动重试清理（兼容 Windows 文件锁瞬时占用）。
 */
export function withTempDir(t, prefix = 'ovsr-test-', { realpath = true } = {}) {
  const base = realpath ? resolveTestPath(os.tmpdir()) : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(base, prefix));
  const resolved = realpath ? resolveTestPath(dir) : dir;
  if (t && typeof t.after === 'function') {
    t.after(async () => {
      await removeDirWithRetry(resolved);
    });
  }
  return resolved;
}

/**
 * 构造隔离环境变量，清除 Worker 防递归标记与宿主路径变量，避免污染本地环境。
 */
export function buildCleanEnv(fakeHome, extraEnv = undefined) {
  const env = { ...process.env };
  delete env.AGY_OVERSEER_WORKER_ROLE;
  delete env.PLUGIN_ROOT;
  delete env.PLUGIN_DATA;
  if (fakeHome) {
    env.USERPROFILE = fakeHome;
    env.HOME = fakeHome;
  }
  if (extraEnv && typeof extraEnv === 'object') {
    Object.assign(env, extraEnv);
  }
  return env;
}

/**
 * 剥离 Node.js 运行 node:sqlite 时输出的固定 ExperimentalWarning 文本。
 */
export function stripSqliteExperimentalWarning(text) {
  return String(text || '')
    .replace(/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n/gm, '')
    .replace(/^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/gm, '')
    .trim();
}
