// packages/ui/src/run-merge.ts — 轻重 Run 投影字段所有权隔离与活跃子 Run 指纹（已拆除盲审清缓存墙；零 DOM、零 React）

import { isTerminalRunStatus } from '@ovsr/protocol/ui';
import type { BoardRunDetailProjection, BoardRunProjection } from '@ovsr/protocol/ui';

type RunWithOptionalUnresolved = BoardRunProjection & {
  readonly isUnresolvedUnknown?: boolean;
};

type RunDetailWithOptionalUnresolved = BoardRunDetailProjection & {
  readonly isUnresolvedUnknown?: boolean;
};

function applyListVisibilityFields(
  target: Record<string, unknown>,
  listItem: BoardRunProjection,
): void {
  if (listItem.hidden !== undefined) {
    target['hidden'] = listItem.hidden;
  } else {
    delete target['hidden'];
  }

  if (listItem.blindPending !== undefined) {
    target['blindPending'] = listItem.blindPending;
  } else {
    delete target['blindPending'];
  }

  if (listItem.visibilityReason !== undefined) {
    target['visibilityReason'] = listItem.visibilityReason;
  } else {
    delete target['visibilityReason'];
  }
}

function applyUnresolvedUnknownField(
  target: Record<string, unknown>,
  cached: RunDetailWithOptionalUnresolved,
  listItem: RunWithOptionalUnresolved,
): void {
  if (Object.prototype.hasOwnProperty.call(listItem, 'isUnresolvedUnknown')) {
    if (listItem.isUnresolvedUnknown === undefined) {
      delete target['isUnresolvedUnknown'];
    } else {
      target['isUnresolvedUnknown'] = listItem.isUnresolvedUnknown;
    }
    return;
  }
  if (Object.prototype.hasOwnProperty.call(cached, 'isUnresolvedUnknown')) {
    target['isUnresolvedUnknown'] =
      listItem.status === 'unknown' && listItem.releasedAt === null;
  }
}

function applyListAuthoritativeFields(
  target: Record<string, unknown>,
  cached: RunDetailWithOptionalUnresolved,
  listItem: RunWithOptionalUnresolved,
): void {
  target['status'] = listItem.status;
  target['reason'] = listItem.reason;
  target['sendState'] = listItem.sendState;
  target['activityText'] = listItem.activityText;
  target['startedAt'] = listItem.startedAt;
  target['updatedAt'] = listItem.updatedAt;
  target['endedAt'] = listItem.endedAt;
  target['releasedAt'] = listItem.releasedAt;
  target['canStop'] = listItem.canStop;
  applyUnresolvedUnknownField(target, cached, listItem);
  applyListVisibilityFields(target, listItem);
}

/**
 * 轻重 Run 投影合并（显式隔离列表权威字段与详情重核验字段所有权）：
 * - 列表权威字段恒由 listItem 更新（status / reason / sendState / activityText / startedAt /
 *   updatedAt / endedAt / releasedAt / canStop / isUnresolvedUnknown / blindPending / hidden /
 *   visibilityReason）；
 * - 仅在未进入/切换终态时保留详情权威重核验字段（worktreeState / worktreeRetentionItem /
 *   reportBytes / diffBytes / result / binding / input / execution 含 stopEvidence），
 *   严防列表轻投影的 diffBytes: 0 覆写已核验 diffBytes 误触发 confirmedZeroBytePatch。
 */
export function mergeListRunIntoCachedDetail(
  cached: BoardRunDetailProjection,
  listItem: BoardRunProjection,
): BoardRunDetailProjection {
  const terminalTransition =
    isTerminalRunStatus(listItem.status) && cached.status !== listItem.status;

  if (terminalTransition) {
    const replaced: Record<string, unknown> = {
      ...cached,
      ...listItem,
      projectRoot: cached.projectRoot,
      caseState: cached.caseState,
      workspace: cached.workspace,
    };
    applyListAuthoritativeFields(replaced, cached, listItem);
    return replaced as unknown as BoardRunDetailProjection;
  }

  const merged: Record<string, unknown> = {
    ...cached,
  };
  applyListAuthoritativeFields(merged, cached, listItem);
  return merged as unknown as BoardRunDetailProjection;
}

/** 判断列表项与已缓存 Run 详情在任一列表权威字段上存在差异。 */
export function shouldSyncListRunIntoCachedDetail(
  cached: BoardRunDetailProjection,
  listItem: BoardRunProjection,
): boolean {
  if (
    cached.status !== listItem.status ||
    cached.reason !== listItem.reason ||
    cached.sendState !== listItem.sendState ||
    cached.activityText !== listItem.activityText ||
    cached.startedAt !== listItem.startedAt ||
    cached.updatedAt !== listItem.updatedAt ||
    cached.endedAt !== listItem.endedAt ||
    cached.releasedAt !== listItem.releasedAt ||
    cached.canStop !== listItem.canStop ||
    cached.hidden !== listItem.hidden ||
    cached.blindPending !== listItem.blindPending ||
    cached.visibilityReason !== listItem.visibilityReason
  ) {
    return true;
  }
  const listUnresolved = (listItem as RunWithOptionalUnresolved).isUnresolvedUnknown;
  const cachedUnresolved = (cached as RunDetailWithOptionalUnresolved).isUnresolvedUnknown;
  if (
    Object.prototype.hasOwnProperty.call(listItem, 'isUnresolvedUnknown') &&
    listUnresolved !== cachedUnresolved
  ) {
    return true;
  }
  return false;
}

/** 判断合并列表项后是否应将缓存详情标记陈旧，交由 loadRunDetail 全量重核验。 */
export function shouldMarkRunDetailStaleAfterMerge(
  prev: BoardRunDetailProjection,
  listItem: BoardRunProjection,
): boolean {
  return isTerminalRunStatus(listItem.status) && prev.status !== listItem.status;
}

/** 构造选中 Case / 持久 Worker 关联在途及未停稳 Run 的确定性活动指纹（含跨房借入 workerInstanceId）。 */
export function buildActiveCaseRunsFingerprint(
  runs: readonly BoardRunProjection[],
  caseId: string,
): string {
  const activeEntries: Array<readonly [string, string, string, string]> = [];
  for (const r of runs) {
    if (r.caseId !== caseId && r.workerInstanceId !== caseId) continue;
    const isUnresolvedUnknown = r.status === 'unknown' && !r.releasedAt;
    if (isTerminalRunStatus(r.status) && !isUnresolvedUnknown) continue;
    activeEntries.push([r.runId, r.status, r.updatedAt, r.activityText ?? '']);
  }
  if (activeEntries.length === 0) return '';
  activeEntries.sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify(activeEntries);
}
