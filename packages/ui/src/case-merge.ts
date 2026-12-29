// packages/ui/src/case-merge.ts — Case 权威版本比较、防倒退投影合并、帖子升序归并与 Run 详情陈旧判定（纯 TS）

import { isTerminalRunStatus } from '@ovsr/protocol/ui';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import { parseTimestampMs } from './formatters.ts';

/**
 * Case 权威来源严格比较：revision -> segment -> updatedAt。
 * 返回值 > 0 表示 incoming 更权威，< 0 表示 existing 更权威，0 表示版本与时间相等。
 */
export function compareCaseAuthority(
  incoming: Pick<BoardCompactCaseProjection, 'revision' | 'segment' | 'updatedAt'>,
  existing: Pick<BoardCompactCaseProjection, 'revision' | 'segment' | 'updatedAt'>,
): number {
  const revA = Number.isFinite(incoming.revision) ? incoming.revision : 0;
  const revB = Number.isFinite(existing.revision) ? existing.revision : 0;
  if (revA !== revB) return revA - revB;

  const segA = Number.isFinite(incoming.segment) ? incoming.segment : 0;
  const segB = Number.isFinite(existing.segment) ? existing.segment : 0;
  if (segA !== segB) return segA - segB;

  const timeA = parseTimestampMs(incoming.updatedAt);
  const timeB = parseTimestampMs(existing.updatedAt);
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeA - timeB;
  }
  return (incoming.updatedAt ?? '').localeCompare(existing.updatedAt ?? '');
}

/** 比较两份 Case 投影的 V6 持久 Worker 派生运行态与租约元信息是否发生变化（用于同版本跨房状态刷新）。 */
export function hasWorkerMetaChanged(
  a?: Pick<BoardCompactCaseProjection, 'workerMeta'> | null,
  b?: Pick<BoardCompactCaseProjection, 'workerMeta'> | null,
): boolean {
  const ma = a?.workerMeta ?? null;
  const mb = b?.workerMeta ?? null;
  if (ma === mb) return false;
  if (!ma || !mb) return true;
  return (
    ma.keep !== mb.keep ||
    ma.runtimeState !== mb.runtimeState ||
    (ma.profile ?? null) !== (mb.profile ?? null) ||
    ma.adapter !== mb.adapter ||
    ma.leasedCaseId !== mb.leasedCaseId ||
    ma.leasedMemberId !== mb.leasedMemberId
  );
}

/**
 * 合并两个同 ID Case 投影：
 * - 严格按 revision -> segment -> updatedAt 选出权威版本；
 * - 禁止从旧版本恢复旧 exit 或已 release 占位（unresolvedRunIds）；
 * - 仅当 revision 相等且 segment 兼容（相等）时才互补可选字段；
 * - running 状态一律清除 exit。
 */
export function mergeCaseProjection<T extends BoardCompactCaseProjection>(
  existing: T | undefined,
  incoming: T,
): T {
  if (!existing) {
    return incoming.state === 'running' ? { ...incoming, exit: null } : incoming;
  }

  const cmp = compareCaseAuthority(incoming, existing);
  if (cmp < 0) {
    // 拒绝陈旧版本覆盖权威新版本
    return existing;
  }

  if (cmp > 0) {
    // 新版本严格胜出：不回填旧 exit、不回填旧 unresolvedRunIds
    return incoming.state === 'running' ? { ...incoming, exit: null } : incoming;
  }

  // 版本相等且段兼容：以 incoming 为主，仅在 incoming 明确缺省时保留兼容字段
  const sameRevAndSeg =
    existing.revision === incoming.revision && existing.segment === incoming.segment;
  if (!sameRevAndSeg) {
    return incoming.state === 'running' ? { ...incoming, exit: null } : incoming;
  }

  const mergedExit =
    incoming.state === 'running'
      ? null
      : incoming.exit !== null && incoming.exit !== undefined
        ? incoming.exit
        : existing.exit;

  // unresolvedRunIds 空数组具有清除语义：只要 incoming 提供了数组就完全采用
  const mergedUnresolved = Array.isArray(incoming.unresolvedRunIds)
    ? incoming.unresolvedRunIds
    : existing.unresolvedRunIds;

  return {
    ...existing,
    ...incoming,
    exit: mergedExit,
    unresolvedRunIds: mergedUnresolved,
  };
}

/**
 * 将更权威的列表紧凑 Case 同步到已缓存详情，防止旧缓存保留已释放占位或旧状态：
 * - 当权威列表 unresolvedRunIds 为空数组 [] 时，同步清理缓存旧 runs 的未释放 unknown 标记与对应遗留 writerRunId；
 * - 同步更新 state / revision / segment / exit / unresolvedRunIds 等全部权威字段。
 */
export function syncAuthoritativeCaseToDetail(
  cachedDetail: BoardCaseDetailProjection,
  authoritative: BoardCompactCaseProjection,
): BoardCaseDetailProjection {
  const nextUnresolved = authoritative.unresolvedRunIds;
  const unresolvedSet = new Set(nextUnresolved);
  const releasedNow = authoritative.updatedAt;

  // 若权威列表已明确清除某 unknown Run 的占位（或清空全部 unresolvedRunIds），同步更新缓存中的旧 runs 与旧 writerRunId
  const clearedUnknownIds = new Set<string>();
  const nextRuns = cachedDetail.runs.map((r) => {
    if (r.status === 'unknown' && !r.releasedAt && !unresolvedSet.has(r.runId)) {
      clearedUnknownIds.add(r.runId);
      return { ...r, releasedAt: releasedNow, isUnresolvedUnknown: false };
    }
    return r;
  });

  const nextWorkspaces = cachedDetail.workspaces.map((w) => {
    const wid = typeof w.writerRunId === 'string' ? w.writerRunId.trim() : '';
    if (
      wid.length > 0 &&
      (clearedUnknownIds.has(wid) ||
        (authoritative.state === 'closed' && authoritative.activeRunCount === 0))
    ) {
      return { ...w, writerRunId: null };
    }
    return w;
  });

  return {
    ...cachedDetail,
    ...authoritative,
    exit: authoritative.state === 'running' ? null : authoritative.exit,
    unresolvedRunIds: nextUnresolved,
    runs: nextRuns,
    workspaces: nextWorkspaces,
  };
}

/** 合并 Case 详情：同时与已有详情及权威列表项比较，拒绝低版本详情倒退覆写高版本状态。 */
export function mergeCaseDetailProjection(
  existing: BoardCaseDetailProjection | undefined,
  incoming: BoardCaseDetailProjection,
  authoritativeListCase?: BoardCompactCaseProjection,
): BoardCaseDetailProjection {
  const normalizedIncoming: BoardCaseDetailProjection =
    incoming.state === 'running' ? { ...incoming, exit: null } : incoming;

  if (
    authoritativeListCase &&
    compareCaseAuthority(authoritativeListCase, normalizedIncoming) > 0
  ) {
    // 返回的详情严格旧于当前列表权威版本：保留旧详情基础数据（若有）并强制以更高版本列表状态覆盖权威字段
    const base = existing ?? normalizedIncoming;
    return syncAuthoritativeCaseToDetail(base, authoritativeListCase);
  }

  if (!existing) {
    return normalizedIncoming;
  }
  const cmp = compareCaseAuthority(normalizedIncoming, existing);
  if (cmp < 0) return existing;
  if (cmp > 0) {
    return normalizedIncoming;
  }
  const mergedCompact = mergeCaseProjection(existing, normalizedIncoming);
  return {
    ...existing,
    ...normalizedIncoming,
    ...mergedCompact,
  };
}

/**
 * 判断新到达的 Run 详情是否陈旧（防止迟到的旧活跃态详情覆盖已终态或更新时间戳的 Run 状态）。
 */
export function isRunDetailStale(
  incoming: Pick<BoardRunProjection, 'status' | 'updatedAt'>,
  existing?: Pick<BoardRunProjection, 'status' | 'updatedAt'> | null,
  listRun?: Pick<BoardRunProjection, 'status' | 'updatedAt'> | null,
): boolean {
  const incomingTerminal = isTerminalRunStatus(incoming.status);
  const incomingTime = parseTimestampMs(incoming.updatedAt);

  for (const ref of [existing, listRun]) {
    if (!ref) continue;
    // 终态不可倒退回活跃态
    if (isTerminalRunStatus(ref.status) && !incomingTerminal) {
      return true;
    }
    const refTime = parseTimestampMs(ref.updatedAt);
    if (Number.isFinite(incomingTime) && Number.isFinite(refTime) && incomingTime < refTime) {
      return true;
    }
  }
  return false;
}

export function mergePostsAscending(
  existing: readonly BoardPostProjection[],
  incoming: readonly BoardPostProjection[],
): BoardPostProjection[] {
  const byId = new Map<number, BoardPostProjection>();
  for (const p of existing) byId.set(p.id, p);
  for (const p of incoming) byId.set(p.id, p);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}
