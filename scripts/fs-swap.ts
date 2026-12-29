// scripts/fs-swap.ts — 跨平台原子目录替换共享原语（含 Windows 文件锁重试与回滚失败备份路径披露）

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export type RenameSyncFn = (oldPath: string, newPath: string) => void;
export type RemoveDirSyncFn = (dirPath: string) => void;

export interface RenameRetryOptions {
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
}

export interface ReplaceDirOptions extends RenameRetryOptions {
  readonly backupDir?: string;
  readonly backupPrefix?: string;
  readonly renameFn?: RenameSyncFn;
}

const WIN_LOCK_ERROR_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES']);
const SLEEP_SAB = new SharedArrayBuffer(4);
const SLEEP_I32 = new Int32Array(SLEEP_SAB);

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_I32, 0, 0, ms);
}

/**
 * 同步重命名并针对 Windows 常见短暂句柄锁（EBUSY / EPERM / EACCES）执行有界线性退避重试。
 */
export function renameSyncWithWinRetry(
  oldPath: string,
  newPath: string,
  renameFn: RenameSyncFn = fs.renameSync,
  options: RenameRetryOptions = {},
): void {
  const maxRetries = options.maxRetries ?? 5;
  const baseDelayMs = options.baseDelayMs ?? 20;
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameFn(oldPath, newPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      const retryable = typeof code === 'string' && WIN_LOCK_ERROR_CODES.has(code);
      if (!retryable || attempt >= maxRetries) {
        throw err;
      }
      sleepSyncMs(baseDelayMs * (attempt + 1));
    }
  }
}

/**
 * 单目录原子替换：先备份旧目录，再换入新目录；换入失败自动回滚。
 * 若回滚本身失败，在抛出的错误消息中显式暴露备份目录路径以便人工恢复。
 */
export function replaceDirectoryAtomically(
  targetDir: string,
  stagedNewDir: string,
  options: ReplaceDirOptions = {},
): void {
  const resolvedTarget = path.resolve(targetDir);
  const parentDir = path.dirname(resolvedTarget);
  const renameFn = options.renameFn ?? fs.renameSync;
  const backupPrefix = options.backupPrefix ?? '.rehearsal-old';
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const backupDir =
    options.backupDir ??
    path.join(parentDir, `${backupPrefix}-${path.basename(resolvedTarget)}-${suffix}`);

  const hadTarget = fs.existsSync(resolvedTarget);
  if (hadTarget) {
    renameSyncWithWinRetry(resolvedTarget, backupDir, renameFn, options);
  }
  try {
    renameSyncWithWinRetry(stagedNewDir, resolvedTarget, renameFn, options);
  } catch (swapErr) {
    if (hadTarget && fs.existsSync(backupDir)) {
      if (!fs.existsSync(resolvedTarget)) {
        try {
          renameSyncWithWinRetry(backupDir, resolvedTarget, renameFn, options);
        } catch (rollbackErr) {
          const swapMsg = swapErr instanceof Error ? swapErr.message : String(swapErr);
          const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
          throw new Error(
            `目录原子替换失败（${swapMsg}），且自动回滚失败（${rbMsg}）；旧目录备份保留于：${backupDir}`,
            { cause: swapErr },
          );
        }
      } else {
        // 目标已被其他进程重新创建/占用，严禁覆盖，必须显式披露仍留存的备份路径
        const swapMsg = swapErr instanceof Error ? swapErr.message : String(swapErr);
        throw new Error(
          `目录原子替换失败（${swapMsg}），且目标路径已被重新占用未覆盖回滚；旧目录备份保留于：${backupDir}`,
          { cause: swapErr },
        );
      }
    }
    throw swapErr;
  }
  if (hadTarget && fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

/**
 * 双目录两阶段原子替换（保留两份切换前目录直至两项替换均成功后再清理，任一步失败自动回滚两目录一致状态；
 * 若回滚失败，在错误消息中显式暴露全部仍留存的备份路径）。
 */
export function replaceDirectoryPairAtomically(
  first: { readonly targetDir: string; readonly stagedNewDir: string },
  second: { readonly targetDir: string; readonly stagedNewDir: string },
  renameFn: RenameSyncFn = fs.renameSync,
  options: RenameRetryOptions = {},
): void {
  const t1 = path.resolve(first.targetDir);
  const t2 = path.resolve(second.targetDir);
  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const old1 = path.join(path.dirname(t1), `.rehearsal-old-${path.basename(t1)}-${suffix}`);
  const old2 = path.join(path.dirname(t2), `.rehearsal-old-${path.basename(t2)}-${suffix}`);

  const had1 = fs.existsSync(t1);
  const had2 = fs.existsSync(t2);
  let movedOld1 = false;
  let placedNew1 = false;
  let movedOld2 = false;
  let placedNew2 = false;

  try {
    if (had1) {
      renameSyncWithWinRetry(t1, old1, renameFn, options);
      movedOld1 = true;
    }
    renameSyncWithWinRetry(first.stagedNewDir, t1, renameFn, options);
    placedNew1 = true;

    if (had2) {
      renameSyncWithWinRetry(t2, old2, renameFn, options);
      movedOld2 = true;
    }
    renameSyncWithWinRetry(second.stagedNewDir, t2, renameFn, options);
    placedNew2 = true;
  } catch (err) {
    const rollbackErrors: string[] = [];
    if (placedNew2) {
      try {
        renameSyncWithWinRetry(t2, second.stagedNewDir, renameFn, options);
      } catch (rbErr) {
        rollbackErrors.push(`还原 second 新目录失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
      }
    }
    if (movedOld2 && !fs.existsSync(t2)) {
      try {
        renameSyncWithWinRetry(old2, t2, renameFn, options);
      } catch (rbErr) {
        rollbackErrors.push(`还原 second 旧目录失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
      }
    }
    if (placedNew1) {
      try {
        renameSyncWithWinRetry(t1, first.stagedNewDir, renameFn, options);
      } catch (rbErr) {
        rollbackErrors.push(`还原 first 新目录失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
      }
    }
    if (movedOld1 && !fs.existsSync(t1)) {
      try {
        renameSyncWithWinRetry(old1, t1, renameFn, options);
      } catch (rbErr) {
        rollbackErrors.push(`还原 first 旧目录失败：${rbErr instanceof Error ? rbErr.message : String(rbErr)}`);
      }
    }
    // 统一核实磁盘上仍留存的旧目录备份（即使因新目录未能移回导致跳过还原分支，也必须披露）
    const survivingBackups: string[] = [];
    if (movedOld2 && fs.existsSync(old2)) survivingBackups.push(old2);
    if (movedOld1 && fs.existsSync(old1)) survivingBackups.push(old1);
    if (rollbackErrors.length > 0 || survivingBackups.length > 0) {
      const baseMsg = err instanceof Error ? err.message : String(err);
      const errDetail = rollbackErrors.length > 0 ? `，且回滚异常（${rollbackErrors.join('；')}）` : '';
      const backupHint =
        survivingBackups.length > 0 ? `；备份保留于：${survivingBackups.join(', ')}` : '';
      throw new Error(
        `双目录原子替换失败（${baseMsg}）${errDetail}${backupHint}`,
        { cause: err },
      );
    }
    throw err;
  }

  for (const stale of [old1, old2]) {
    if (fs.existsSync(stale)) {
      fs.rmSync(stale, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  }
}

function defaultRemoveStagedDirSync(dirPath: string): void {
  if (fs.existsSync(dirPath)) {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/**
 * 执行带暂存目录清理的原子替换步骤：
 * - 主操作已抛错（如含回滚失败与备份路径诊断）时，绝不被暂存目录清理二次异常覆盖，
 *   保留原错误消息与 cause，并将清理失败作为附加诊断追加；
 * - 主操作成功时若清理失败，正常抛出清理错误。
 */
export function runWithStagedDirCleanup<T>(
  stagedDirs: readonly string[],
  fn: () => T,
  rmDirFn: RemoveDirSyncFn = defaultRemoveStagedDirSync,
): T {
  let primaryErr: unknown;
  let hasPrimaryErr = false;
  let result!: T;
  try {
    result = fn();
  } catch (err) {
    primaryErr = err;
    hasPrimaryErr = true;
  }

  const cleanupErrors: string[] = [];
  let firstCleanupErr: unknown;
  for (const dir of stagedDirs) {
    try {
      rmDirFn(dir);
    } catch (cleanErr) {
      if (firstCleanupErr === undefined) firstCleanupErr = cleanErr;
      const msg = cleanErr instanceof Error ? cleanErr.message : String(cleanErr);
      cleanupErrors.push(`${dir}: ${msg}`);
    }
  }

  if (hasPrimaryErr) {
    if (cleanupErrors.length > 0) {
      const primaryMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      throw new Error(
        `${primaryMsg}；附加诊断：暂存目录清理失败（${cleanupErrors.join('；')}）`,
        { cause: primaryErr },
      );
    }
    throw primaryErr;
  }
  if (cleanupErrors.length > 0) {
    throw new Error(`暂存目录清理失败（${cleanupErrors.join('；')}）`, { cause: firstCleanupErr });
  }
  return result;
}
