// scripts/local-install-scan.ts — 目标目录严格扫描、Buffer.equals 差异分类、提交前漂移复验与备份目录零误删清理

import fs from 'node:fs';
import path from 'node:path';
import {
  RELEASE_BUNDLE_FILES,
  STATIC_RUNTIME_REQUIRED_FILES,
  type ReleaseBundleFile,
} from './bundle-manifest.ts';

/** 4 个运行入口/清单文件：任一变更即视为需要排空停稳与整目录换名。 */
export const RUNTIME_ENTRY_FILES: ReadonlySet<ReleaseBundleFile> = new Set<ReleaseBundleFile>([
  'runtime/run-mcp.mjs',
  'runtime/run-sidecar.mjs',
  'mcp_config.json',
  'plugin.json',
]);

const STATIC_RUNTIME_REQUIRED_SET: ReadonlySet<ReleaseBundleFile> = new Set<ReleaseBundleFile>(
  STATIC_RUNTIME_REQUIRED_FILES,
);

const BUNDLE_FILE_SET: ReadonlySet<string> = new Set<string>(RELEASE_BUNDLE_FILES);

const VALID_BUNDLE_DIRS: ReadonlySet<string> = (() => {
  const dirs = new Set<string>();
  for (const rel of RELEASE_BUNDLE_FILES) {
    let dir = path.posix.dirname(rel);
    while (dir !== '.' && dir !== '') {
      dirs.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  return dirs;
})();

const VALID_BUNDLE_DIRS_BOTTOM_UP: readonly string[] = [...VALID_BUNDLE_DIRS].sort(
  (a, b) => b.split('/').length - a.split('/').length || b.localeCompare(a),
);

export type BundleChangeClass =
  | 'no_change'
  | 'first_install'
  | 'runtime_change'
  | 'non_runtime_change';

export type TargetScanResult =
  | {
      readonly ok: true;
      readonly exists: boolean;
      readonly files: ReadonlyMap<ReleaseBundleFile, Buffer>;
      readonly missingFiles: readonly ReleaseBundleFile[];
    }
  | {
      readonly ok: false;
      readonly reason:
        | 'target_symlink_detected'
        | 'target_unknown_entries'
        | 'target_not_directory'
        | 'target_io_error';
      readonly message: string;
      readonly anomalies: readonly string[];
    };

export interface BundleDiffSummary {
  readonly changeClass: BundleChangeClass;
  readonly addedFiles: readonly ReleaseBundleFile[];
  readonly modifiedFiles: readonly ReleaseBundleFile[];
  readonly changedFiles: readonly ReleaseBundleFile[];
  readonly unchangedFiles: readonly ReleaseBundleFile[];
}

export function extractErrnoCode(err: unknown): string | null {
  if (!err || typeof err !== 'object' || !('code' in err)) return null;
  const code = (err as { readonly code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

function toPosixRel(rootDir: string, fullPath: string): string {
  return path.relative(rootDir, fullPath).replaceAll('\\', '/');
}

/**
 * 严格扫描目标插件目录（全量 lstatSync，严禁跟随符号链接/Junction）：
 * - 不存在（ENOENT）返回 exists: false；
 * - 发现任何符号链接/Junction、未知文件、额外目录或非常规文件立即列出全部异常并 Fail-Closed；
 * - 绝不自动删除任何未知项。
 */
export function scanTargetBundleStrict(targetDir: string): TargetScanResult {
  const resolvedTarget = path.resolve(targetDir);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(resolvedTarget);
  } catch (err) {
    const code = extractErrnoCode(err);
    if (code === 'ENOENT') {
      return {
        ok: true,
        exists: false,
        files: new Map<ReleaseBundleFile, Buffer>(),
        missingFiles: [...RELEASE_BUNDLE_FILES],
      };
    }
    return {
      ok: false,
      reason: 'target_io_error',
      message: `无法检查目标插件目录（${code ?? 'UNKNOWN'}）：${err instanceof Error ? err.message : String(err)}`,
      anomalies: [resolvedTarget],
    };
  }

  if (rootStat.isSymbolicLink()) {
    return {
      ok: false,
      reason: 'target_symlink_detected',
      message: `目标插件目录本身为符号链接或 Junction，已拒绝：${resolvedTarget}`,
      anomalies: [resolvedTarget],
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      ok: false,
      reason: 'target_not_directory',
      message: `目标插件路径存在但不是普通目录：${resolvedTarget}`,
      anomalies: [resolvedTarget],
    };
  }

  const symlinks: string[] = [];
  const unknowns: string[] = [];
  const files = new Map<ReleaseBundleFile, Buffer>();

  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir).sort();
    } catch (err) {
      unknowns.push(`${toPosixRel(resolvedTarget, dir) || '.'} (读取失败: ${err instanceof Error ? err.message : String(err)})`);
      return;
    }

    for (const name of entries) {
      const full = path.join(dir, name);
      const rel = toPosixRel(resolvedTarget, full);
      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(full);
      } catch (err) {
        unknowns.push(`${rel} (lstat 失败: ${err instanceof Error ? err.message : String(err)})`);
        continue;
      }
      if (lstat.isSymbolicLink()) {
        symlinks.push(rel);
        continue;
      }
      if (lstat.isDirectory()) {
        if (!VALID_BUNDLE_DIRS.has(rel)) {
          unknowns.push(`${rel}/`);
          walk(full);
          continue;
        }
        walk(full);
        continue;
      }
      if (lstat.isFile()) {
        if (!BUNDLE_FILE_SET.has(rel)) {
          unknowns.push(rel);
          continue;
        }
        files.set(rel as ReleaseBundleFile, fs.readFileSync(full));
        continue;
      }
      unknowns.push(`${rel} (非普通文件类型)`);
    }
  };

  try {
    walk(resolvedTarget);
  } catch (err) {
    return {
      ok: false,
      reason: 'target_io_error',
      message: `扫描目标插件目录失败：${err instanceof Error ? err.message : String(err)}`,
      anomalies: [resolvedTarget],
    };
  }

  if (symlinks.length > 0) {
    const anomalies = [...symlinks, ...unknowns];
    return {
      ok: false,
      reason: 'target_symlink_detected',
      message: `目标插件目录包含符号链接/Junction 或异常项，已拒绝写入：${anomalies.join(', ')}`,
      anomalies,
    };
  }
  if (unknowns.length > 0) {
    return {
      ok: false,
      reason: 'target_unknown_entries',
      message: `目标插件目录存在 ${RELEASE_BUNDLE_FILES.length} 文件白名单之外的未知文件或目录（严禁自动删除）：${unknowns.join(', ')}`,
      anomalies: unknowns,
    };
  }

  const missingFiles = RELEASE_BUNDLE_FILES.filter((rel) => !files.has(rel));
  return {
    ok: true,
    exists: true,
    files,
    missingFiles,
  };
}

/** 使用 Buffer.equals 逐文件比对目标目录与源包内存字节（RELEASE_BUNDLE_FILES），并分类变更类型。 */
export function diffBundleBuffers(
  targetScan: Extract<TargetScanResult, { readonly ok: true }>,
  sourceFiles: ReadonlyMap<ReleaseBundleFile, Buffer>,
): BundleDiffSummary {
  if (!targetScan.exists) {
    return {
      changeClass: 'first_install',
      addedFiles: [...RELEASE_BUNDLE_FILES],
      modifiedFiles: [],
      changedFiles: [...RELEASE_BUNDLE_FILES],
      unchangedFiles: [],
    };
  }

  const addedFiles: ReleaseBundleFile[] = [];
  const modifiedFiles: ReleaseBundleFile[] = [];
  const unchangedFiles: ReleaseBundleFile[] = [];

  for (const rel of RELEASE_BUNDLE_FILES) {
    const sourceBuf = sourceFiles.get(rel);
    if (!sourceBuf) {
      throw new Error(`源包缺少必需文件：${rel}`);
    }
    const targetBuf = targetScan.files.get(rel);
    if (!targetBuf) {
      addedFiles.push(rel);
    } else if (targetBuf.equals(sourceBuf)) {
      unchangedFiles.push(rel);
    } else {
      modifiedFiles.push(rel);
    }
  }

  const changedFiles = [...addedFiles, ...modifiedFiles];
  if (changedFiles.length === 0 && targetScan.missingFiles.length === 0) {
    return {
      changeClass: 'no_change',
      addedFiles,
      modifiedFiles,
      changedFiles,
      unchangedFiles,
    };
  }

  // 仅当缺失前 8 项运行必需文件之一，或变更涉及 4 个运行入口/清单文件时，才走运行入口切换与排空
  const touchesRuntime =
    targetScan.missingFiles.some((rel) => STATIC_RUNTIME_REQUIRED_SET.has(rel)) ||
    changedFiles.some((rel) => RUNTIME_ENTRY_FILES.has(rel));

  return {
    changeClass: touchesRuntime ? 'runtime_change' : 'non_runtime_change',
    addedFiles,
    modifiedFiles,
    changedFiles,
    unchangedFiles,
  };
}

/** 精确核对两份文件映射的键集合与全部 Buffer 内容是否一致。 */
export function snapshotsEqualExact(
  a: ReadonlyMap<ReleaseBundleFile, Buffer>,
  b: ReadonlyMap<ReleaseBundleFile, Buffer>,
): boolean {
  if (a.size !== b.size) return false;
  for (const [rel, bufA] of a.entries()) {
    const bufB = b.get(rel);
    if (!bufB || !bufA.equals(bufB)) return false;
  }
  return true;
}

/** 提交前漂移复验：确保目标目录自预检以来未出现链接、未知文件或字节变动。 */
export function verifyTargetNoDrift(
  targetDir: string,
  expectedExists: boolean,
  expectedFiles: ReadonlyMap<ReleaseBundleFile, Buffer>,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly anomalies?: readonly string[] } {
  const current = scanTargetBundleStrict(targetDir);
  if (!current.ok) {
    return {
      ok: false,
      message: `提交前复验发现目标目录异常：${current.message}`,
      anomalies: current.anomalies,
    };
  }
  if (current.exists !== expectedExists) {
    return {
      ok: false,
      message: `提交前复验发现目标目录存在状态漂移（期望 exists=${expectedExists}，实际 exists=${current.exists}）。`,
    };
  }
  if (!snapshotsEqualExact(current.files, expectedFiles)) {
    return {
      ok: false,
      message: '提交前复验发现目标目录文件内容已被外部修改（发生漂移）。',
    };
  }
  return { ok: true };
}

/**
 * 清理换名后的备份目录：
 * - 严禁直接 rmSync(backupDir, { recursive: true })；
 * - 仅允许逐项删除确属 oldSnapshotFiles（键与 Buffer.equals 均匹配）的已知文件，再自底向上 rmdirSync 空目录；
 * - 一旦发现任何额外未知文件、额外目录、符号链接/Junction 或内容不符，立即停止清理、完整保留 backupDir 并返回告警。
 */
export function cleanupBackupDirSafely(
  backupDir: string,
  oldSnapshotFiles: ReadonlyMap<ReleaseBundleFile, Buffer>,
): {
  readonly cleaned: boolean;
  readonly backupCleanupWarning?: string;
  readonly retainedBackupDir?: string;
} {
  const resolvedBackup = path.resolve(backupDir);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(resolvedBackup);
  } catch (err) {
    if (extractErrnoCode(err) === 'ENOENT') {
      return { cleaned: true };
    }
    return {
      cleaned: false,
      backupCleanupWarning: `无法检查备份目录状态，已保留备份目录：${resolvedBackup}（${err instanceof Error ? err.message : String(err)}）`,
      retainedBackupDir: resolvedBackup,
    };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      cleaned: false,
      backupCleanupWarning: `备份目录不是普通目录或为符号链接，已停止清理并保留：${resolvedBackup}`,
      retainedBackupDir: resolvedBackup,
    };
  }

  const anomalies: string[] = [];
  const knownFilesToDelete: string[] = [];
  const dirsPresent = new Set<string>();

  const inspectDir = (dir: string): void => {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = toPosixRel(resolvedBackup, full);
      const lstat = fs.lstatSync(full);
      if (lstat.isSymbolicLink()) {
        anomalies.push(`${rel} (符号链接/Junction)`);
        continue;
      }
      if (lstat.isDirectory()) {
        if (!VALID_BUNDLE_DIRS.has(rel)) {
          anomalies.push(`${rel}/ (未知目录)`);
          continue;
        }
        dirsPresent.add(rel);
        inspectDir(full);
        continue;
      }
      if (lstat.isFile()) {
        const expectedBuf = oldSnapshotFiles.get(rel as ReleaseBundleFile);
        if (!expectedBuf) {
          anomalies.push(`${rel} (未知文件)`);
          continue;
        }
        const actualBuf = fs.readFileSync(full);
        if (!actualBuf.equals(expectedBuf)) {
          anomalies.push(`${rel} (内容与旧快照不一致)`);
          continue;
        }
        knownFilesToDelete.push(full);
        continue;
      }
      anomalies.push(`${rel} (非普通文件)`);
    }
  };

  try {
    inspectDir(resolvedBackup);
  } catch (err) {
    return {
      cleaned: false,
      backupCleanupWarning: `备份目录校验异常，已停止清理并完整保留：${resolvedBackup}（${err instanceof Error ? err.message : String(err)}）`,
      retainedBackupDir: resolvedBackup,
    };
  }

  if (anomalies.length > 0) {
    return {
      cleaned: false,
      backupCleanupWarning: `备份目录检测到异常或未知项（已停止清理并完整保留 ${resolvedBackup}）：${anomalies.join(', ')}`,
      retainedBackupDir: resolvedBackup,
    };
  }

  try {
    for (const filePath of knownFilesToDelete) {
      fs.unlinkSync(filePath);
    }
    for (const relDir of VALID_BUNDLE_DIRS_BOTTOM_UP) {
      if (dirsPresent.has(relDir)) {
        fs.rmdirSync(path.join(resolvedBackup, relDir));
      }
    }
    fs.rmdirSync(resolvedBackup);
    return { cleaned: true };
  } catch (err) {
    return {
      cleaned: false,
      backupCleanupWarning: `备份目录清理未完成，已保留残余目录 ${resolvedBackup}：${err instanceof Error ? err.message : String(err)}`,
      retainedBackupDir: resolvedBackup,
    };
  }
}
