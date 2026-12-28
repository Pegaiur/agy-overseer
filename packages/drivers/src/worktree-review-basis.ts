// packages/drivers/src/worktree-review-basis.ts — ReviewBasis 三态构造与 rework 逐项严格对比

import fs from 'node:fs';
import type {
  ReviewBasis,
  WorktreeFilesManifest,
} from '@ovsr/protocol';

export interface FrozenDeliveryRef {
  readonly runId?: string;
  readonly filesPath: string;
  readonly diffPath: string;
  readonly manifest?: WorktreeFilesManifest;
}

export function buildLiveReviewBasis(input: {
  readonly workspaceId?: string;
  readonly scope?: readonly string[];
}): ReviewBasis {
  return {
    kind: 'live',
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.scope && input.scope.length > 0 ? { scope: [...input.scope] } : {}),
    note: '主工作区未冻结且可能持续演进，请直接核实现场，严禁假定 0/0/0 变更。',
  };
}

export function buildUnavailableReviewBasis(reason: string): ReviewBasis {
  return {
    kind: 'unavailable',
    reason,
  };
}

function sortedUnique(list: readonly string[]): string[] {
  return [...new Set(list)].sort();
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function loadManifest(ref: FrozenDeliveryRef): WorktreeFilesManifest | null {
  if (ref.manifest) return ref.manifest;
  try {
    const raw = fs.readFileSync(ref.filesPath, 'utf8');
    const parsed = JSON.parse(raw) as WorktreeFilesManifest;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !Array.isArray(parsed.changed) ||
      !Array.isArray(parsed.added) ||
      !Array.isArray(parsed.deleted) ||
      !Array.isArray(parsed.addedFiles)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function readFileBytesSafe(filePath: string): Buffer | null {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    return fs.readFileSync(filePath);
  } catch {
    return null;
  }
}

export interface CompareFrozenResult {
  readonly status: 'different' | 'identical' | 'unavailable';
  readonly reason?: string;
}

/**
 * rework 与上一有效交付的严格逐项对比：
 * 1. 排序去重后的 changed / added / deleted 路径数组（不同立即判 different）；
 * 2. diff 截断状态（任一截断则无法确认相同 -> unavailable）；
 * 3. diff.patch 逐字节对比；
 * 4. 各新增文件元数据、截断状态、原始字节长度及冻结文件逐字节对比。
 */
export function compareFrozenDeliveries(
  current: FrozenDeliveryRef,
  previous: FrozenDeliveryRef,
): CompareFrozenResult {
  const currManifest = loadManifest(current);
  const prevManifest = loadManifest(previous);
  if (!currManifest || !prevManifest) {
    return { status: 'unavailable', reason: 'comparison_manifest_unreadable' };
  }

  // 1. 排序去重三类路径数组
  if (
    !arraysEqual(sortedUnique(currManifest.changed), sortedUnique(prevManifest.changed)) ||
    !arraysEqual(sortedUnique(currManifest.added), sortedUnique(prevManifest.added)) ||
    !arraysEqual(sortedUnique(currManifest.deleted), sortedUnique(prevManifest.deleted))
  ) {
    return { status: 'different' };
  }

  // 2. diff 截断状态
  if (currManifest.diffTruncated === true || prevManifest.diffTruncated === true) {
    return { status: 'unavailable', reason: 'comparison_diff_truncated' };
  }

  // 3. diff 逐字节对比
  const currDiff = readFileBytesSafe(current.diffPath);
  const prevDiff = readFileBytesSafe(previous.diffPath);
  if (!currDiff || !prevDiff) {
    return { status: 'unavailable', reason: 'comparison_diff_unreadable' };
  }
  if (!currDiff.equals(prevDiff)) {
    return { status: 'different' };
  }

  // 4. 核验 manifest.added 全量覆盖于 addedFiles（缺件无法验证相同，必须返 unavailable）
  const currAddedMap = new Map(currManifest.addedFiles.map((f) => [f.path, f]));
  const prevAddedMap = new Map(prevManifest.addedFiles.map((f) => [f.path, f]));
  for (const relPath of sortedUnique(currManifest.added)) {
    if (!currAddedMap.has(relPath) || !prevAddedMap.has(relPath)) {
      return { status: 'unavailable', reason: 'comparison_added_file_missing' };
    }
  }

  const currPaths = [...currAddedMap.keys()].sort();
  const prevPaths = [...prevAddedMap.keys()].sort();

  if (!arraysEqual(currPaths, prevPaths)) {
    return { status: 'different' };
  }

  for (const relPath of currPaths) {
    const currEntry = currAddedMap.get(relPath)!;
    const prevEntry = prevAddedMap.get(relPath)!;
    if (currEntry.bytes !== prevEntry.bytes) {
      return { status: 'different' };
    }
    if (currEntry.truncated || prevEntry.truncated) {
      return { status: 'unavailable', reason: 'comparison_added_file_truncated' };
    }
    const currBytes = readFileBytesSafe(currEntry.frozenPath);
    const prevBytes = readFileBytesSafe(prevEntry.frozenPath);
    if (!currBytes || !prevBytes) {
      return { status: 'unavailable', reason: 'comparison_added_file_unreadable' };
    }
    if (!currBytes.equals(prevBytes)) {
      return { status: 'different' };
    }
  }

  return { status: 'identical' };
}

/** 构造冻结交付的 ReviewBasis（含 rework 与上一有效交付对比；requirePreviousDelivery 缺失前版必落 unavailable 防 Fail-Open）。 */
export function buildFrozenReviewBasis(input: {
  readonly filesPath: string;
  readonly diffPath: string;
  readonly manifest: WorktreeFilesManifest;
  readonly previousDelivery?: FrozenDeliveryRef | null;
  readonly requirePreviousDelivery?: boolean;
}): ReviewBasis {
  const { filesPath, diffPath, manifest, previousDelivery, requirePreviousDelivery } = input;
  if (requirePreviousDelivery === true && !previousDelivery) {
    return buildUnavailableReviewBasis('previous_delivery_missing');
  }
  const changedCount = manifest.changed.length;
  const addedCount = manifest.added.length;
  const deletedCount = manifest.deleted.length;
  const hasBaselineChanges = changedCount + addedCount + deletedCount > 0;

  let hasChanges = hasBaselineChanges;
  let comparedToRunId: string | undefined;

  if (hasBaselineChanges && previousDelivery) {
    const cmp = compareFrozenDeliveries(
      { filesPath, diffPath, manifest },
      previousDelivery,
    );
    if (cmp.status === 'unavailable') {
      return buildUnavailableReviewBasis(cmp.reason ?? 'comparison_unavailable');
    }
    hasChanges = cmp.status === 'different';
    comparedToRunId = previousDelivery.runId;
  }

  return {
    kind: 'frozen',
    filesPath,
    diffPath,
    hasChanges,
    changedCount,
    addedCount,
    deletedCount,
    ...(manifest.diffTruncated ? { truncated: true } : {}),
    ...(manifest.scopeGaps && manifest.scopeGaps.length > 0
      ? { scopeGapsCount: manifest.scopeGaps.length }
      : {}),
    ...(manifest.outOfScope.length > 0 ? { outOfScopeCount: manifest.outOfScope.length } : {}),
    ...(comparedToRunId ? { comparedToRunId } : {}),
  };
}
