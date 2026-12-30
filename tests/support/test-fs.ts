// tests/support/test-fs.ts — 规范化临时目录创建与有界重试清理原语（零 node:child_process 依赖）

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TestTimeoutError } from './test-wait.ts';

const RETRYABLE_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);

export interface RmTempDirSafeOptions {
  /** 总重试预算（毫秒，默认 4000）。 */
  readonly timeoutMs?: number;
  /** 初始重试间隔（毫秒，默认 50，按退避封顶递增）。 */
  readonly intervalMs?: number;
  /** 可选注入的删除函数（供单元测试确定性模拟 EBUSY/EPERM/ENOTEMPTY/EACCES 重试与超期）。 */
  readonly rmFn?: (target: string) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultRmSync(target: string): void {
  fs.rmSync(target, { recursive: true, force: true });
}

/** 仅基于 node:fs/node:path 实现祖先回溯规范化（与 layout.ts#realpathSafe 对齐且零 node:child_process 依赖）。 */
function realpathLocal(target: string): string {
  const resolved = path.resolve(target);
  const nativeRealpath =
    typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync;
  try {
    return nativeRealpath(resolved);
  } catch {
    let cursor = resolved;
    const tail: string[] = [];
    for (;;) {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.unshift(path.basename(cursor));
      cursor = parent;
      try {
        return path.join(nativeRealpath(cursor), ...tail);
      } catch {
        // 继续向上回溯已存在祖先
      }
    }
  }
}

/** 创建真实规范化（realpathSync.native）的临时目录，消除 Windows 8.3 短路径与符号链接别名差异。 */
export function makeRealTempDir(prefix: string, baseDir: string = os.tmpdir()): string {
  return realpathLocal(fs.mkdtempSync(path.join(baseDir, prefix)));
}

/**
 * 有界异步退避删除临时目录：
 * - ENOENT 视为幂等成功；
 * - 仅对 EBUSY / EPERM / ENOTEMPTY / EACCES 在 deadline 内退避重试；
 * - 非可重试错误原样抛出；
 * - 超期仍未删净必抛 TestTimeoutError(kind='cleanup') 并保留原始 cause（绝不静默吞错掩盖句柄泄漏）。
 */
export async function rmTempDirSafe(
  dir: string,
  options: RmTempDirSafeOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 4_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`rmTempDirSafe timeoutMs 必须为非负有限数，实得：${String(timeoutMs)}`);
  }
  const baseIntervalMs = Math.max(1, options.intervalMs ?? 50);
  const maxIntervalMs = Math.max(baseIntervalMs, 250);
  const rmFn = options.rmFn ?? defaultRmSync;
  const deadline = Date.now() + timeoutMs;

  let attempt = 0;
  for (;;) {
    try {
      rmFn(dir);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        return;
      }
      if (!code || !RETRYABLE_RM_CODES.has(code)) {
        throw err;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new TestTimeoutError('cleanup', timeoutMs, `删除临时目录 ${dir}`, { cause: err });
      }
      const backoff = Math.min(maxIntervalMs, baseIntervalMs * (1 << Math.min(attempt, 2)));
      attempt += 1;
      await sleep(Math.min(backoff, remaining));
      // 定时器唤醒可能已到达或越过 deadline，严禁在超期后再发起重试导致假绿
      if (Date.now() >= deadline) {
        throw new TestTimeoutError('cleanup', timeoutMs, `删除临时目录 ${dir}`, { cause: err });
      }
    }
  }
}
