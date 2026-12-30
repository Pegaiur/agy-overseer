// packages/platform/src/fs-atomic.ts — 按调用方完成契约分层的极薄原子写入与 Windows 短暂锁重试原语（零内部依赖、零 node:sqlite）

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export type RenameSyncFn = (oldPath: string, newPath: string) => void;
export type RenameAsyncFn = (oldPath: string, newPath: string) => Promise<void>;

export interface RenameRetryOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly platform?: NodeJS.Platform;
  /** 为 true 时若目标已是目录则立即快速失败，绝不以 EPERM/EACCES 空转重试。 */
  readonly rejectTargetDirectory?: boolean;
  readonly renameFn?: RenameSyncFn;
}

export interface RenameAsyncRetryOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly platform?: NodeJS.Platform;
  /** 为 true 时若目标已是目录则立即快速失败，绝不以 EPERM/EACCES 空转重试。 */
  readonly rejectTargetDirectory?: boolean;
  readonly renameFn?: RenameAsyncFn;
}

export interface WriteFileAtomicOptions {
  readonly encoding?: BufferEncoding;
  readonly mode?: fs.Mode;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly platform?: NodeJS.Platform;
}

const WIN_LOCK_ERROR_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES']);
const DEFAULT_WIN_RENAME_MAX_RETRIES = 5;
const DEFAULT_WIN_RENAME_BASE_DELAY_MS = 20;
const CLEANUP_RM_OPTIONS = { force: true, maxRetries: 5, retryDelay: 50 } as const;

// 仅在同步层首次需要退避时按需分配，避免模块导入即产生副作用
let syncSleepBuf: Int32Array | null = null;

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  if (syncSleepBuf === null) {
    syncSleepBuf = new Int32Array(new SharedArrayBuffer(4));
  }
  Atomics.wait(syncSleepBuf, 0, 0, ms);
}

function sleepAsyncMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveRetryBudget(
  options: { readonly maxRetries?: number; readonly baseDelayMs?: number; readonly platform?: NodeJS.Platform },
): { readonly maxRetries: number; readonly baseDelayMs: number } {
  const platform = options.platform ?? process.platform;
  const maxRetries =
    platform === 'win32'
      ? Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_WIN_RENAME_MAX_RETRIES))
      : 0;
  const baseDelayMs = Math.max(0, Math.floor(options.baseDelayMs ?? DEFAULT_WIN_RENAME_BASE_DELAY_MS));
  return { maxRetries, baseDelayMs };
}

function isRetryableWinLockError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && WIN_LOCK_ERROR_CODES.has(code);
}

function createIsDirectoryError(targetPath: string): NodeJS.ErrnoException {
  const err = new Error(
    `EISDIR: illegal operation on a directory, rename -> '${targetPath}'`,
  ) as NodeJS.ErrnoException;
  err.code = 'EISDIR';
  err.syscall = 'rename';
  err.path = targetPath;
  return err;
}

function isTargetDirectorySync(targetPath: string): boolean {
  try {
    return fs.lstatSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

async function isTargetDirectoryAsync(targetPath: string): Promise<boolean> {
  try {
    return (await fsp.lstat(targetPath)).isDirectory();
  } catch {
    return false;
  }
}

function buildTmpFilePath(filePath: string): string {
  return `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
}

function buildWriteOptions(
  data: string | Uint8Array,
  options: WriteFileAtomicOptions,
): fs.WriteFileOptions | undefined {
  if (typeof data === 'string') {
    return {
      encoding: options.encoding ?? 'utf8',
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
    };
  }
  return options.mode !== undefined ? { mode: options.mode } : undefined;
}

/**
 * 同步重命名（仅限启动、目录交换或独立同步场景；严禁扩入 Sidecar/Driver 异步热路径）。
 * 在 win32 针对 EBUSY/EPERM/EACCES 执行有限线性退避；rejectTargetDirectory 为 true 时目标目录快速失败。
 */
export function renameSyncWithWinRetry(
  oldPath: string,
  newPath: string,
  options: RenameRetryOptions = {},
): void {
  const renameFn = options.renameFn ?? fs.renameSync;
  const rejectTargetDirectory = options.rejectTargetDirectory === true;
  const { maxRetries, baseDelayMs } = resolveRetryBudget(options);

  if (rejectTargetDirectory && isTargetDirectorySync(newPath)) {
    throw createIsDirectoryError(newPath);
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      renameFn(oldPath, newPath);
      return;
    } catch (err) {
      if (!isRetryableWinLockError(err)) {
        throw err;
      }
      if (rejectTargetDirectory && isTargetDirectorySync(newPath)) {
        throw err;
      }
      if (attempt >= maxRetries) {
        throw err;
      }
      sleepSyncMs(baseDelayMs * (attempt + 1));
    }
  }
}

/**
 * 同步原子写文件（仅限启动、目录交换或独立同步场景）：
 * - 目标为目录时立即抛 EISDIR（不写 .tmp、不空转重试）；
 * - 写 .tmp 与改名同处 try 内，任一步失败均尝试清理 .tmp 且不遮蔽主错误。
 */
export function writeFileAtomicSync(
  filePath: string,
  data: string | Uint8Array,
  options: WriteFileAtomicOptions = {},
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (isTargetDirectorySync(filePath)) {
    throw createIsDirectoryError(filePath);
  }

  const tmpPath = buildTmpFilePath(filePath);
  const writeOpts = buildWriteOptions(data, options);
  try {
    if (writeOpts !== undefined) {
      fs.writeFileSync(tmpPath, data, writeOpts);
    } else {
      fs.writeFileSync(tmpPath, data);
    }
    renameSyncWithWinRetry(tmpPath, filePath, {
      maxRetries: options.maxRetries,
      baseDelayMs: options.baseDelayMs,
      platform: options.platform,
      rejectTargetDirectory: true,
    });
  } catch (err) {
    try {
      fs.rmSync(tmpPath, CLEANUP_RM_OPTIONS);
    } catch {
      // 忽略残余临时文件清理错误，绝不遮蔽主错误
    }
    throw err;
  }
}

/**
 * 异步重命名（零 Atomics.wait，纯 fs/promises + setTimeout 有限线性退避）。
 * 在 win32 针对 EBUSY/EPERM/EACCES 执行有限退避；rejectTargetDirectory 为 true 时目标目录快速失败。
 */
export async function renameWithWinRetry(
  oldPath: string,
  newPath: string,
  options: RenameAsyncRetryOptions = {},
): Promise<void> {
  const renameFn = options.renameFn ?? fsp.rename;
  const rejectTargetDirectory = options.rejectTargetDirectory === true;
  const { maxRetries, baseDelayMs } = resolveRetryBudget(options);

  if (rejectTargetDirectory && (await isTargetDirectoryAsync(newPath))) {
    throw createIsDirectoryError(newPath);
  }

  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(oldPath, newPath);
      return;
    } catch (err) {
      if (!isRetryableWinLockError(err)) {
        throw err;
      }
      if (rejectTargetDirectory && (await isTargetDirectoryAsync(newPath))) {
        throw err;
      }
      if (attempt >= maxRetries) {
        throw err;
      }
      await sleepAsyncMs(baseDelayMs * (attempt + 1));
    }
  }
}

/**
 * 异步原子写文件（零 Atomics.wait）：
 * - 目标为目录时立即抛 EISDIR（不写 .tmp、不空转重试）；
 * - 写 .tmp 与改名同处 try 内，任一步失败均尝试异步清理 .tmp 且不遮蔽主错误。
 */
export async function writeFileAtomicAsync(
  filePath: string,
  data: string | Uint8Array,
  options: WriteFileAtomicOptions = {},
): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  if (await isTargetDirectoryAsync(filePath)) {
    throw createIsDirectoryError(filePath);
  }

  const tmpPath = buildTmpFilePath(filePath);
  const writeOpts = buildWriteOptions(data, options);
  try {
    if (writeOpts !== undefined) {
      await fsp.writeFile(tmpPath, data, writeOpts);
    } else {
      await fsp.writeFile(tmpPath, data);
    }
    await renameWithWinRetry(tmpPath, filePath, {
      maxRetries: options.maxRetries,
      baseDelayMs: options.baseDelayMs,
      platform: options.platform,
      rejectTargetDirectory: true,
    });
  } catch (err) {
    try {
      await fsp.rm(tmpPath, CLEANUP_RM_OPTIONS);
    } catch {
      // 忽略残余临时文件清理错误，绝不遮蔽主错误
    }
    throw err;
  }
}
