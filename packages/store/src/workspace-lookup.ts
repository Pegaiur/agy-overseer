// packages/store/src/workspace-lookup.ts — 跨版本工作区路径归一化复用与项目汇总合并

import type { WorkspaceKind, WorkspaceProbeResult } from '@ovsr/protocol';
import { foldPathKey } from '@ovsr/platform';
import type { SqliteDatabaseLike } from './db-types.ts';
import type { ProjectSummaryView } from './queries-types.ts';

export interface MatchedWorkspaceRow {
  readonly id: string;
  readonly checkout_key: string;
  readonly checkout_root: string;
  readonly owner_case_id: string | null;
  readonly writer_run_id: string | null;
  readonly lifecycle_json: string;
}

/** 折叠带前缀的 checkoutKey（如 git:W:\repo 与 git:w:/repo 归一到相同比对键）。 */
export function foldWorkspaceKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  const match = /^([a-z0-9_-]+):(.*)$/i.exec(trimmed);
  if (match) {
    return `${match[1]!.toLowerCase()}:${foldPathKey(match[2]!)}`;
  }
  return foldPathKey(trimmed);
}

/**
 * 查找已有工作区记录：
 * 1. 先按 checkout_key 精确命中；
 * 2. 未命中时按同 kind 回退规范化比较（统一斜杠、Windows 盘符/路径大小写不敏感）；
 *    对 direct 模式额外按规范化 checkout_root 命中复用（兼容 v4.3.0 迁移反斜杠记录）。
 */
export function findExistingWorkspaceRow(
  db: SqliteDatabaseLike,
  workspace: Pick<WorkspaceProbeResult, 'checkoutKey' | 'checkoutRoot'>,
  workspaceKind: WorkspaceKind,
): MatchedWorkspaceRow | undefined {
  const exact = db
    .prepare(
      `SELECT id, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
       FROM workspaces WHERE checkout_key = ?`,
    )
    .get(workspace.checkoutKey) as MatchedWorkspaceRow | undefined;
  if (exact) return exact;

  const targetKeyFolded = foldWorkspaceKey(workspace.checkoutKey);
  const targetRootFolded = foldPathKey(workspace.checkoutRoot);
  const candidates = db
    .prepare(
      `SELECT id, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
       FROM workspaces
       WHERE kind = ?
       ORDER BY updated_at DESC, id ASC`,
    )
    .all(workspaceKind) as MatchedWorkspaceRow[];

  for (const row of candidates) {
    if (foldWorkspaceKey(row.checkout_key) === targetKeyFolded) {
      return row;
    }
    if (workspaceKind === 'direct' && foldPathKey(row.checkout_root) === targetRootFolded) {
      return row;
    }
  }
  return undefined;
}

function isHashProjectId(projectId: string): boolean {
  return /^proj-/i.test(projectId);
}

function compareTimestampDesc(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return tb - ta;
  }
  if (a === b) return 0;
  return a > b ? -1 : 1;
}

function pickPreferredProject(
  current: ProjectSummaryView,
  candidate: ProjectSummaryView,
): ProjectSummaryView {
  const curHash = isHashProjectId(current.projectId);
  const candHash = isHashProjectId(candidate.projectId);
  if (curHash !== candHash) {
    return candHash ? current : candidate;
  }
  const tsCmp = compareTimestampDesc(current.lastUpdatedAt, candidate.lastUpdatedAt);
  if (tsCmp !== 0) {
    return tsCmp < 0 ? current : candidate;
  }
  return current.projectId <= candidate.projectId ? current : candidate;
}

export interface MergedProjectGroup {
  readonly summary: ProjectSummaryView;
  readonly memberProjectIds: ReadonlySet<string>;
}

/**
 * 按规范化 projectRoot 合并历史分裂的项目汇总记录：
 * - 优先保留非 proj- 的可读 projectId（同级取最新更新时间、再按 projectId 字典序稳定决胜）；
 * - 累加 caseCount / activeCaseCount，取最新 lastUpdatedAt；
 * - 保留组内全部原始 projectId 集合供按旧/新任意 projectId 筛选时命中合并项。
 */
export function mergeProjectGroupsByRoot(
  rows: readonly ProjectSummaryView[],
): readonly MergedProjectGroup[] {
  const groups = new Map<
    string,
    {
      preferred: ProjectSummaryView;
      caseCount: number;
      activeCaseCount: number;
      lastUpdatedAt: string;
      memberIds: Set<string>;
    }
  >();

  for (const row of rows) {
    const trimmedRoot = typeof row.projectRoot === 'string' ? row.projectRoot.trim() : '';
    const groupKey = trimmedRoot.length > 0 ? foldPathKey(trimmedRoot) : `id:${row.projectId}`;
    const existing = groups.get(groupKey);
    if (!existing) {
      groups.set(groupKey, {
        preferred: row,
        caseCount: row.caseCount,
        activeCaseCount: row.activeCaseCount,
        lastUpdatedAt: row.lastUpdatedAt,
        memberIds: new Set([row.projectId]),
      });
      continue;
    }
    existing.preferred = pickPreferredProject(existing.preferred, row);
    existing.caseCount += row.caseCount;
    existing.activeCaseCount += row.activeCaseCount;
    if (compareTimestampDesc(row.lastUpdatedAt, existing.lastUpdatedAt) < 0) {
      existing.lastUpdatedAt = row.lastUpdatedAt;
    }
    existing.memberIds.add(row.projectId);
  }

  return [...groups.values()]
    .map((g) => ({
      summary: {
        projectId: g.preferred.projectId,
        projectRoot: g.preferred.projectRoot,
        caseCount: g.caseCount,
        activeCaseCount: g.activeCaseCount,
        lastUpdatedAt: g.lastUpdatedAt,
      },
      memberProjectIds: g.memberIds,
    }))
    .sort((a, b) => {
      const tsCmp = compareTimestampDesc(a.summary.lastUpdatedAt, b.summary.lastUpdatedAt);
      if (tsCmp !== 0) return tsCmp;
      return a.summary.projectId.localeCompare(b.summary.projectId);
    });
}
