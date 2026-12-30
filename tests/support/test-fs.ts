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

export interface SwitchableDirLink {
  readonly linkPath: string;
  readonly isRealSymlink: boolean;
  retarget(nextTargetDir: string): void;
  dispose(): void;
}

const fallbackDirLinks = new Map<string, { readonly rawLinkPath: string; targetPath: string }>();
let origRealpathSyncFn: typeof fs.realpathSync | null = null;
let origRealpathNativeFn: typeof fs.realpathSync.native | null = null;

function normalizeKeyForLink(rawPath: string): string {
  const resolved = path.resolve(rawPath).replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveThroughFallbackMap(
  inputPath: fs.PathLike,
  delegate: (p: fs.PathLike, opts?: unknown) => string,
  opts?: unknown,
): string {
  const rawStr = typeof inputPath === 'string' ? inputPath : String(inputPath);
  const stripped = rawStr.replace(/^\\\\\?\\/, '');
  const normKey = normalizeKeyForLink(stripped);
  for (const [linkKey, entry] of fallbackDirLinks.entries()) {
    if (normKey === linkKey) {
      return delegate(entry.targetPath, opts);
    }
    if (normKey.startsWith(`${linkKey}/`)) {
      const resolvedInput = path.resolve(stripped).replaceAll('\\', '/');
      const resolvedLink = path.resolve(entry.rawLinkPath).replaceAll('\\', '/').replace(/\/+$/, '');
      const suffix = resolvedInput.slice(resolvedLink.length);
      return delegate(path.join(entry.targetPath, suffix), opts);
    }
  }
  return delegate(inputPath, opts);
}

function ensureFallbackRealpathHookInstalled(): void {
  if (origRealpathSyncFn !== null) return;
  origRealpathSyncFn = fs.realpathSync;
  origRealpathNativeFn = fs.realpathSync.native;
  const origSync = origRealpathSyncFn;
  const origNative = origRealpathNativeFn;

  const wrappedSync = ((p: fs.PathLike, opts?: unknown) =>
    resolveThroughFallbackMap(
      p,
      (target, o) => origSync(target, o as Parameters<typeof fs.realpathSync>[1]) as string,
      opts,
    )) as typeof fs.realpathSync;
  wrappedSync.native = ((p: fs.PathLike, opts?: unknown) =>
    resolveThroughFallbackMap(
      p,
      (target, o) => origNative(target, o as Parameters<typeof fs.realpathSync.native>[1]) as string,
      opts,
    )) as typeof fs.realpathSync.native;

  (fs as { realpathSync: typeof fs.realpathSync }).realpathSync = wrappedSync;
}

function uninstallFallbackRealpathHookIfEmpty(): void {
  if (fallbackDirLinks.size > 0 || origRealpathSyncFn === null) return;
  (fs as { realpathSync: typeof fs.realpathSync }).realpathSync = origRealpathSyncFn;
  origRealpathSyncFn = null;
  origRealpathNativeFn = null;
}

/**
 * 创建可切换目标的目录 Junction/Symlink：
 * - 宿主允许时优先建真实 OS Junction（win32）/ 目录符号链接（POSIX）；
 * - 仅在受限沙盒（EPERM/EACCES）无法创建重解析点时，回退至真实占位目录 + realpathSync/realpathSync.native 精确重定向，确保所有生产路径（attachExistingWorktree / probeWorkspace / foldFrozenCwdKey / preResolveWorkspaceAliasesRead）完整实跑。
 */
export function createSwitchableDirLink(targetDir: string, linkDir: string): SwitchableDirLink {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  let isRealSymlink = false;
  try {
    fs.symlinkSync(targetDir, linkDir, linkType);
    isRealSymlink = true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'EPERM' && code !== 'EACCES') {
      throw err;
    }
    fs.mkdirSync(linkDir, { recursive: true });
    ensureFallbackRealpathHookInstalled();
    fallbackDirLinks.set(normalizeKeyForLink(linkDir), {
      rawLinkPath: linkDir,
      targetPath: targetDir,
    });
  }

  let disposed = false;
  return {
    linkPath: linkDir,
    isRealSymlink,
    retarget(nextTargetDir: string) {
      if (disposed) throw new Error(`已释放的目录链接不可改指：${linkDir}`);
      if (isRealSymlink) {
        if (process.platform === 'win32') {
          fs.rmdirSync(linkDir);
        } else {
          fs.unlinkSync(linkDir);
        }
        fs.symlinkSync(nextTargetDir, linkDir, linkType);
      } else {
        const entry = fallbackDirLinks.get(normalizeKeyForLink(linkDir));
        if (entry) {
          entry.targetPath = nextTargetDir;
        }
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      if (!isRealSymlink) {
        fallbackDirLinks.delete(normalizeKeyForLink(linkDir));
        uninstallFallbackRealpathHookIfEmpty();
      }
    },
  };
}
