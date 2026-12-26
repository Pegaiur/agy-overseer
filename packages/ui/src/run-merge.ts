// packages/ui/src/run-merge.ts — 轻重 Run 投影字段所有权隔离、盲审清缓存与活跃子 Run 指纹（零 DOM、零 React）

import { isTerminalRunStatus } from '@ovsr/protocol/ui';
import type { BoardRunDetailProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import { isRunBlindHidden } from './blind-visibility.ts';

type RunWithOptionalUnresolved = BoardRunProjection & {
  readonly isUnresolvedUnknown?: boolean;
};

type RunDetailWithOptionalUnresolved = BoardRunDetailProjection & {
  readonly isUnresolvedUnknown?: boolean;
};

const SAFE_BLIND_EXECUTION_KEYS = ['progress', 'phase', 'stage', 'inlinePeerActive'] as const;

function sanitizeBlindExecution(
  execution: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const safeExec: Record<string, unknown> = {};
  for (const key of SAFE_BLIND_EXECUTION_KEYS) {
    if (execution[key] !== undefined) {
      safeExec[key] = execution[key];
    }
  }
  return safeExec;
}

function applyListVisibilityFields(
  target: Record<string, unknown>,
  listItem: BoardRunProjection,
  isNowBlind: boolean,
): void {
  if (listItem.hidden !== undefined) {
    target['hidden'] = listItem.hidden;
  } else if (!isNowBlind) {
    delete target['hidden'];
  }

  if (listItem.blindPending !== undefined) {
    target['blindPending'] = listItem.blindPending;
  } else if (!isNowBlind) {
    delete target['blindPending'];
  }

  // 盲审解封时显式清除失效的 visibilityReason，避免详情残留 blind_review_pending 标记
  if (listItem.visibilityReason !== undefined) {
    target['visibilityReason'] = listItem.visibilityReason;
  } else if (!isNowBlind) {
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
  isNowBlind: boolean,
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
  applyListVisibilityFields(target, listItem, isNowBlind);
}

/**
 * 轻重 Run 投影合并（显式隔离列表权威字段与详情重核验字段所有权）：
 * - 列表权威字段恒由 listItem 更新（status / reason / sendState / activityText / startedAt /
 *   updatedAt / endedAt / releasedAt / canStop / isUnresolvedUnknown / blindPending / hidden /
 *   visibilityReason）；盲审解封时显式清除失效的 hidden / blindPending / visibilityReason。
 * - 若 listItem 进入盲审隐藏态（isRunBlindHidden），立即清空 result / binding / input 等敏感详情缓存。
 * - 仅在可见性未变化且未进入/切换终态时，保留详情权威重核验字段（worktreeState /
 *   worktreeRetentionItem / reportBytes / diffBytes / result / binding / input / execution 含
 *   stopEvidence），严防列表轻投影的 diffBytes: 0 覆写已核验 diffBytes 误触发 confirmedZeroBytePatch。
 */
export function mergeListRunIntoCachedDetail(
  cached: BoardRunDetailProjection,
  listItem: BoardRunProjection,
): BoardRunDetailProjection {
  const wasBlind = isRunBlindHidden(cached);
  const isNowBlind = isRunBlindHidden(listItem);
  const visibilityChanged = wasBlind !== isNowBlind;
  const terminalTransition =
    isTerminalRunStatus(listItem.status) && cached.status !== listItem.status;

  if (isNowBlind) {
    const masked: Record<string, unknown> = {
      ...cached,
      caseTitle: null,
      input: {},
      execution: sanitizeBlindExecution(listItem.execution),
      binding: {},
      sessionKey: null,
      memoryKey: null,
      turnId: null,
      result: null,
      hasScene: false,
      canOpenScene: false,
      preview: null,
      reportPreview: null,
      reportTruncated: false,
      hasReport: false,
      hasDiff: false,
      reportBytes: 0,
      diffBytes: 0,
      reportPath: null,
      diffPath: null,
      beforeCount: 0,
      afterCount: 0,
    };
    delete masked['threadId'];
    delete masked['worktree'];
    delete masked['worktreeState'];
    delete masked['worktreeRetentionItem'];
    delete masked['changedCount'];
    delete masked['addedCount'];
    delete masked['deletedCount'];
    applyListAuthoritativeFields(masked, cached, listItem, true);
    // 进入盲审遮罩时清空敏感载荷，但若已缓存为终态而新收列表项仍为旧活跃态，不倒退生命周期状态与可停标记
    if (isTerminalRunStatus(cached.status) && !isTerminalRunStatus(listItem.status)) {
      masked['status'] = cached.status;
      masked['reason'] = cached.reason;
      masked['endedAt'] = cached.endedAt;
      masked['releasedAt'] = cached.releasedAt;
      masked['canStop'] = false;
    }
    return masked as unknown as BoardRunDetailProjection;
  }

  // 可见性翻转（解封）或进入/切换终态：不再保留旧缓存详情权威字段，待 loadRunDetail 全量刷新重核验
  if (visibilityChanged || terminalTransition) {
    const replaced: Record<string, unknown> = {
      ...cached,
      ...listItem,
      projectRoot: cached.projectRoot,
      caseState: cached.caseState,
      workspace: cached.workspace,
    };
    applyListAuthoritativeFields(replaced, cached, listItem, false);
    return replaced as unknown as BoardRunDetailProjection;
  }

  // 可见性未变且未切换终态：保留详情权威重核验字段，仅覆盖列表权威字段
  const merged: Record<string, unknown> = {
    ...cached,
  };
  applyListAuthoritativeFields(merged, cached, listItem, false);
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
  const visibilityFlipped = isRunBlindHidden(prev) !== isRunBlindHidden(listItem);
  const terminalTransition =
    isTerminalRunStatus(listItem.status) && prev.status !== listItem.status;
  return visibilityFlipped || terminalTransition;
}

/** 构造选中 Case 下属活跃 Run 的确定性活动指纹，用于感知任一子 Run 进度推进。 */
export function buildActiveCaseRunsFingerprint(
  runs: readonly BoardRunProjection[],
  caseId: string,
): string {
  const activeEntries: Array<readonly [string, string, string, string]> = [];
  for (const r of runs) {
    if (r.caseId !== caseId || isTerminalRunStatus(r.status)) continue;
    activeEntries.push([r.runId, r.status, r.updatedAt, r.activityText ?? '']);
  }
  if (activeEntries.length === 0) return '';
  activeEntries.sort((a, b) => a[0].localeCompare(b[0]));
  return JSON.stringify(activeEntries);
}
