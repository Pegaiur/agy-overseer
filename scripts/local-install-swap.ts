// scripts/local-install-swap.ts — 本机刷新同卷两阶段换名、逐文件原位/Windows EPERM/EBUSY 降级与逆序逐字节回滚

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { renameSyncWithWinRetry } from '@ovsr/platform';
import { RELEASE_BUNDLE_FILES, type ReleaseBundleFile } from './bundle-manifest.ts';
import {
  RUNTIME_ENTRY_FILES,
  cleanupBackupDirSafely,
  diffBundleBuffers,
  extractErrnoCode,
  scanTargetBundleStrict,
  snapshotsEqualExact,
  verifyTargetNoDrift,
  type BundleChangeClass,
  type BundleDiffSummary,
  type TargetScanResult,
} from './local-install-scan.ts';

export {
  RUNTIME_ENTRY_FILES,
  cleanupBackupDirSafely,
  diffBundleBuffers,
  scanTargetBundleStrict,
  snapshotsEqualExact,
  verifyTargetNoDrift,
  type BundleChangeClass,
  type BundleDiffSummary,
  type TargetScanResult,
};

export type SwapRollbackStatus =
  | 'none'
  | 'restored'
  | 'rollback_failed'
  | 'partial_rollback_failed';

export interface SwapResult {
  readonly ok: boolean;
  readonly mode: 'noop' | 'non_runtime_inplace' | 'two_phase_rename' | 'windows_file_fallback';
  readonly filesApplied: boolean;
  readonly rollbackStatus: SwapRollbackStatus;
  readonly backupCleanupWarning?: string;
  readonly retainedBackupDir?: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface SwapHooks {
  readonly beforeFirstRenameHook?: (context: {
    readonly targetDir: string;
    readonly stagingDir: string;
    readonly backupDir: string;
  }) => void;
  readonly beforeSecondRenameHook?: (context: {
    readonly targetDir: string;
    readonly stagingDir: string;
    readonly backupDir: string;
  }) => void;
  readonly renameSyncImpl?: (oldPath: string, newPath: string) => void;
  readonly beforeFileWriteHook?: (relPath: ReleaseBundleFile, targetPath: string) => void;
  readonly fileRenameSyncImpl?: (oldPath: string, newPath: string) => void;
  readonly readFileSyncImpl?: (filePath: string) => Buffer;
  readonly writeFileSyncImpl?: (filePath: string, data: Buffer) => void;
  readonly unlinkSyncImpl?: (filePath: string) => void;
}

function isFileLockError(err: unknown): boolean {
  const code = extractErrnoCode(err);
  return code === 'EPERM' || code === 'EBUSY';
}

function defaultDirRenameSync(oldPath: string, newPath: string): void {
  renameSyncWithWinRetry(oldPath, newPath);
}

function defaultFileRenameSync(oldPath: string, newPath: string): void {
  renameSyncWithWinRetry(oldPath, newPath, { rejectTargetDirectory: true });
}

function uniqueSuffix(): string {
  return `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
}

function writeBufferViaTempRename(
  targetFile: string,
  content: Buffer,
  renameFn: (oldPath: string, newPath: string) => void,
  options?: {
    readonly beforeRename?: () => void;
    readonly onRenamed?: () => void;
    readonly onTempCleanupFailed?: (tmpFile: string, cleanupErr: unknown) => void;
    readonly readFileFn?: (filePath: string) => Buffer;
    readonly writeFileFn?: (filePath: string, data: Buffer) => void;
    readonly unlinkFn?: (filePath: string) => void;
  },
): void {
  const dir = path.dirname(targetFile);
  const tmpFile = path.join(dir, `.ovsr-tmp-${path.basename(targetFile)}-${uniqueSuffix()}`);
  try {
    if (options?.writeFileFn) {
      options.writeFileFn(tmpFile, content);
    } else {
      fs.writeFileSync(tmpFile, content);
    }
    options?.beforeRename?.();
    renameFn(tmpFile, targetFile);
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) {
        if (options?.unlinkFn) {
          options.unlinkFn(tmpFile);
        } else {
          fs.unlinkSync(tmpFile);
        }
      }
    } catch (cleanupErr) {
      options?.onTempCleanupFailed?.(tmpFile, cleanupErr);
    }
    throw err;
  }
  // 改名成功即立即登记回滚责任，随后再执行读回复验（防读回失败漏回滚）
  options?.onRenamed?.();
  const readBack = options?.readFileFn ? options.readFileFn(targetFile) : fs.readFileSync(targetFile);
  if (!readBack.equals(content)) {
    throw new Error(`写后复验字节不一致：${targetFile}`);
  }
}

function ensureDirsTracked(dir: string, createdDirs: string[]): void {
  const toCreate: string[] = [];
  let cursor = path.resolve(dir);
  while (!fs.existsSync(cursor)) {
    toCreate.push(cursor);
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  for (let i = toCreate.length - 1; i >= 0; i -= 1) {
    fs.mkdirSync(toCreate[i]!);
    createdDirs.push(toCreate[i]!);
  }
}

/**
 * 逐文件同卷临时文件 rename + Buffer.equals 复验，并支持逆序逐字节回滚（仅修改指定文件列表）。
 */
export function applyFilesInPlaceWithRollback(
  targetDir: string,
  filesToApply: readonly ReleaseBundleFile[],
  sourceFiles: ReadonlyMap<ReleaseBundleFile, Buffer>,
  oldFiles: ReadonlyMap<ReleaseBundleFile, Buffer>,
  mode: 'non_runtime_inplace' | 'windows_file_fallback',
  hooks?: SwapHooks,
): SwapResult {
  const resolvedTarget = path.resolve(targetDir);
  const renameFn = hooks?.fileRenameSyncImpl ?? defaultFileRenameSync;
  const applied: Array<{
    readonly relPath: ReleaseBundleFile;
    readonly targetFile: string;
    readonly oldBuf: Buffer | undefined;
  }> = [];
  const createdDirs: string[] = [];
  const tempCleanupErrors: string[] = [];

  try {
    for (const relPath of filesToApply) {
      const content = sourceFiles.get(relPath);
      if (!content) {
        throw new Error(`源包缺少待写入文件：${relPath}`);
      }
      const targetFile = path.join(resolvedTarget, relPath);
      ensureDirsTracked(path.dirname(targetFile), createdDirs);
      writeBufferViaTempRename(targetFile, content, renameFn, {
        beforeRename: () => {
          hooks?.beforeFileWriteHook?.(relPath, targetFile);
        },
        onRenamed: () => {
          applied.push({
            relPath,
            targetFile,
            oldBuf: oldFiles.get(relPath),
          });
        },
        onTempCleanupFailed: (tmpFile, cleanupErr) => {
          tempCleanupErrors.push(
            `${tmpFile}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
          );
        },
        readFileFn: hooks?.readFileSyncImpl,
        writeFileFn: hooks?.writeFileSyncImpl,
        unlinkFn: hooks?.unlinkSyncImpl,
      });
    }
    return {
      ok: true,
      mode,
      filesApplied: true,
      rollbackStatus: 'none',
    };
  } catch (err) {
    let allRestored = true;
    for (let i = applied.length - 1; i >= 0; i -= 1) {
      const item = applied[i]!;
      try {
        if (item.oldBuf !== undefined) {
          writeBufferViaTempRename(item.targetFile, item.oldBuf, renameFn, {
            onTempCleanupFailed: (tmpFile, cleanupErr) => {
              allRestored = false;
              tempCleanupErrors.push(
                `${tmpFile}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
              );
            },
          });
        } else if (fs.existsSync(item.targetFile)) {
          fs.unlinkSync(item.targetFile);
        }
      } catch {
        allRestored = false;
      }
    }
    for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
      try {
        fs.rmdirSync(createdDirs[i]!);
      } catch {
        // 仅删空目录
      }
    }
    const baseMsg = err instanceof Error ? err.message : String(err);
    const errorMessage =
      tempCleanupErrors.length > 0
        ? `${baseMsg}；临时文件清理失败：${tempCleanupErrors.join('; ')}`
        : baseMsg;
    return {
      ok: false,
      mode,
      filesApplied: false,
      rollbackStatus: allRestored && tempCleanupErrors.length === 0 ? 'restored' : 'partial_rollback_failed',
      errorCode: mode === 'windows_file_fallback' ? 'FALLBACK_SWAP_FAILED' : 'INPLACE_SWAP_FAILED',
      errorMessage,
    };
  }
}

function stageBundleFiles(
  stagingDir: string,
  sourceFiles: ReadonlyMap<ReleaseBundleFile, Buffer>,
): void {
  fs.mkdirSync(stagingDir, { recursive: true });
  for (const rel of RELEASE_BUNDLE_FILES) {
    const buf = sourceFiles.get(rel);
    if (!buf) {
      throw new Error(`源包缺少必需文件：${rel}`);
    }
    const full = path.join(stagingDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buf);
  }
  const check = scanTargetBundleStrict(stagingDir);
  if (!check.ok || !check.exists || check.missingFiles.length > 0) {
    throw new Error(
      `暂存目录 ${RELEASE_BUNDLE_FILES.length} 文件核验失败：${check.ok ? `缺失 ${check.missingFiles.join(', ')}` : check.message}`,
    );
  }
  if (!snapshotsEqualExact(check.files, sourceFiles)) {
    throw new Error('暂存目录写入后字节与内存源包不一致。');
  }
}

function cleanupOwnStagingDir(stagingDir: string): void {
  try {
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  } catch {
    // 尽力清理本次自建暂存目录
  }
}

/**
 * 同卷两阶段目录换名（失败恢复旧目录；既有合法目录第一步遇 EPERM/EBUSY 降级逐文件替换与逆序回滚）。
 */
export function applyTwoPhaseSwap(
  targetDir: string,
  sourceFiles: ReadonlyMap<ReleaseBundleFile, Buffer>,
  targetScan: Extract<TargetScanResult, { readonly ok: true }>,
  hooks?: SwapHooks,
): SwapResult {
  const resolvedTarget = path.resolve(targetDir);
  const parentDir = path.dirname(resolvedTarget);
  fs.mkdirSync(parentDir, { recursive: true });

  const suffix = uniqueSuffix();
  const baseName = path.basename(resolvedTarget);
  const stagingDir = path.join(parentDir, `.ovsr-stage-${baseName}-${suffix}`);
  const backupDir = path.join(parentDir, `.ovsr-backup-${baseName}-${suffix}`);
  const renameFn = hooks?.renameSyncImpl ?? defaultDirRenameSync;

  try {
    stageBundleFiles(stagingDir, sourceFiles);
  } catch (err) {
    cleanupOwnStagingDir(stagingDir);
    return {
      ok: false,
      mode: 'two_phase_rename',
      filesApplied: false,
      rollbackStatus: 'none',
      errorCode: 'STAGING_FAILED',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  hooks?.beforeFirstRenameHook?.({ targetDir: resolvedTarget, stagingDir, backupDir });

  if (targetScan.exists) {
    try {
      renameFn(resolvedTarget, backupDir);
    } catch (err) {
      cleanupOwnStagingDir(stagingDir);
      if (isFileLockError(err)) {
        // Windows 降级逐文件前再次复验目标未漂移，防止覆盖提交前复验后产生的外部修改或绕过未知文件门禁
        const fallbackDrift = verifyTargetNoDrift(resolvedTarget, targetScan.exists, targetScan.files);
        if (!fallbackDrift.ok) {
          return {
            ok: false,
            mode: 'windows_file_fallback',
            filesApplied: false,
            rollbackStatus: 'none',
            errorCode: 'target_dir_drifted',
            errorMessage: fallbackDrift.message,
          };
        }
        const diff = diffBundleBuffers(targetScan, sourceFiles);
        return applyFilesInPlaceWithRollback(
          resolvedTarget,
          diff.changedFiles,
          sourceFiles,
          targetScan.files,
          'windows_file_fallback',
          hooks,
        );
      }
      return {
        ok: false,
        mode: 'two_phase_rename',
        filesApplied: false,
        rollbackStatus: 'none',
        errorCode: 'SWAP_FIRST_RENAME_FAILED',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  try {
    hooks?.beforeSecondRenameHook?.({ targetDir: resolvedTarget, stagingDir, backupDir });
    renameFn(stagingDir, resolvedTarget);
  } catch (err) {
    let rollbackStatus: SwapRollbackStatus = 'none';
    if (targetScan.exists) {
      try {
        if (fs.existsSync(backupDir) && !fs.existsSync(resolvedTarget)) {
          renameFn(backupDir, resolvedTarget);
          rollbackStatus = 'restored';
        } else {
          rollbackStatus = 'rollback_failed';
        }
      } catch {
        rollbackStatus = 'rollback_failed';
      }
    }
    cleanupOwnStagingDir(stagingDir);
    return {
      ok: false,
      mode: 'two_phase_rename',
      filesApplied: false,
      rollbackStatus,
      errorCode: 'SWAP_SECOND_RENAME_FAILED',
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }

  if (targetScan.exists) {
    const cleanup = cleanupBackupDirSafely(backupDir, targetScan.files);
    return {
      ok: true,
      mode: 'two_phase_rename',
      filesApplied: true,
      rollbackStatus: 'none',
      ...(cleanup.backupCleanupWarning ? { backupCleanupWarning: cleanup.backupCleanupWarning } : {}),
      ...(cleanup.retainedBackupDir ? { retainedBackupDir: cleanup.retainedBackupDir } : {}),
    };
  }

  return {
    ok: true,
    mode: 'two_phase_rename',
    filesApplied: true,
    rollbackStatus: 'none',
  };
}
