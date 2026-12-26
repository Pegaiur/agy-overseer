// packages/ui/src/state-merge.ts — Case 权威版本比较、防倒退合并、双游标防截断快照合并与产物切片追加

import { isTerminalRunStatus } from '@ovsr/protocol/ui';
import type {
  BoardArtifactSlice,
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardListPayload,
  BoardPostProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import { isRunBlindHidden } from './blind-visibility.ts';
import { parseTimestampMs } from './formatters.ts';
import type { HostContextDraft } from './host-context.ts';
import {
  buildActiveCaseRunsFingerprint,
  mergeListRunIntoCachedDetail,
  shouldMarkRunDetailStaleAfterMerge,
  shouldSyncListRunIntoCachedDetail,
} from './run-merge.ts';
import {
  DEFAULT_BOARD_LIST_LIMIT,
  artifactBufferKey,
  bumpBoardStateVersion,
  type ArtifactBufferState,
  type BoardState,
} from './state-model.ts';

export { mergeListRunIntoCachedDetail };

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

function hasCaseBlindVisibilityChanged(
  a: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'>,
  b: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'>,
): boolean {
  return (
    a.blindReviewPending !== b.blindReviewPending ||
    a.blockingBlind.blocked !== b.blockingBlind.blocked ||
    a.blockingBlind.state !== b.blockingBlind.state ||
    a.blockingBlind.solicitPostId !== b.blockingBlind.solicitPostId
  );
}

/** 校验新列表或详情到达时，已选中详情是否需要刷新（含盲审可见性变化与父 Case 变更联动）。 */
export function shouldRefreshSelectedDetail(
  state: BoardState,
  prevRuns: readonly BoardRunProjection[],
  prevCases: readonly BoardCompactCaseProjection[],
): boolean {
  if (!state.selected) return false;
  if (state.selected.kind === 'run') {
    const id = state.selected.id;
    const prev = prevRuns.find((r) => r.runId === id);
    const next = state.runs.find((r) => r.runId === id);
    const parentCaseId = next?.caseId ?? state.runDetails.get(id)?.caseId ?? null;
    if (parentCaseId) {
      if (state.staleCaseDetailIds.has(parentCaseId)) return true;
      const prevParent = prevCases.find((c) => c.caseId === parentCaseId);
      const nextParent = state.cases.find((c) => c.caseId === parentCaseId);
      if (
        nextParent &&
        prevParent &&
        (prevParent.revision !== nextParent.revision ||
          prevParent.segment !== nextParent.segment ||
          hasCaseBlindVisibilityChanged(prevParent, nextParent))
      ) {
        return true;
      }
    }
    if (!next) return false;
    if (state.staleRunDetailIds.has(id)) return true;
    if (!prev) return true;
    return (
      prev.updatedAt !== next.updatedAt ||
      prev.status !== next.status ||
      prev.activityText !== next.activityText ||
      prev.hidden !== next.hidden ||
      prev.blindPending !== next.blindPending ||
      prev.visibilityReason !== next.visibilityReason
    );
  }
  const id = state.selected.id;
  if (buildActiveCaseRunsFingerprint(prevRuns, id) !== buildActiveCaseRunsFingerprint(state.runs, id)) {
    return true;
  }
  const prev = prevCases.find((c) => c.caseId === id);
  const next = state.cases.find((c) => c.caseId === id);
  if (!next) return false;
  if (state.staleCaseDetailIds.has(id) || state.incompleteCaseDetailIds.has(id)) return true;
  if (!prev) return true;
  return (
    prev.revision !== next.revision ||
    prev.segment !== next.segment ||
    prev.updatedAt !== next.updatedAt ||
    prev.state !== next.state ||
    hasCaseBlindVisibilityChanged(prev, next)
  );
}

/** 筛选切换成功后裁剪已脱离当前结果集的选中项，防止跨会话/跨筛选旧详情与停止按钮继续可见。 */
export function pruneSelectionAfterFilter(state: BoardState): void {
  if (!state.selected) return;
  if (state.selected.kind === 'run') {
    if (!state.runs.some((r) => r.runId === state.selected!.id)) {
      state.selected = null;
      state.originCaseId = null;
      state.originCaseTab = null;
      state.narrowDetailOpen = false;
      bumpBoardStateVersion(state);
    }
    return;
  }
  if (!state.cases.some((c) => c.caseId === state.selected!.id)) {
    state.selected = null;
    state.originCaseId = null;
    state.originCaseTab = null;
    state.detailError = null;
    state.narrowDetailOpen = false;
    bumpBoardStateVersion(state);
  }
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

function dedupeRunsByOrder(
  primary: readonly BoardRunProjection[],
  tail: readonly BoardRunProjection[],
): BoardRunProjection[] {
  const byId = new Map<string, BoardRunProjection>();
  const order: string[] = [];
  for (const r of primary) {
    if (!byId.has(r.runId)) order.push(r.runId);
    byId.set(r.runId, r);
  }
  for (const r of tail) {
    if (!byId.has(r.runId)) {
      order.push(r.runId);
      byId.set(r.runId, r);
    }
  }
  return order.map((id) => byId.get(id)!);
}

function dedupeCasesWithAuthority(
  primary: readonly BoardCompactCaseProjection[],
  tail: readonly BoardCompactCaseProjection[],
  existingMap: ReadonlyMap<string, BoardCompactCaseProjection>,
): BoardCompactCaseProjection[] {
  const byId = new Map<string, BoardCompactCaseProjection>();
  const order: string[] = [];

  for (const c of primary) {
    const prev = byId.get(c.caseId) ?? existingMap.get(c.caseId);
    const merged = mergeCaseProjection(prev, c);
    if (!byId.has(c.caseId)) order.push(c.caseId);
    byId.set(c.caseId, merged);
  }
  for (const c of tail) {
    const prev = byId.get(c.caseId) ?? existingMap.get(c.caseId);
    if (!byId.has(c.caseId)) {
      order.push(c.caseId);
    }
    byId.set(c.caseId, mergeCaseProjection(prev, c));
  }
  return order.map((id) => byId.get(id)!);
}

export type SnapshotMergeMode = 'bootstrap' | 'refresh' | 'more_runs' | 'more_cases';

function readOptionalCount(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : null;
}

function applyBoardSummaryFields(
  state: BoardState,
  payload: BoardListPayload,
  mode: SnapshotMergeMode,
): void {
  const isFullReplace = mode === 'bootstrap' || mode === 'refresh';
  if (isFullReplace || payload.activeRunCount !== undefined) {
    state.activeRunCount = readOptionalCount(payload.activeRunCount);
  }
  if (isFullReplace || payload.activeCaseCount !== undefined) {
    state.activeCaseCount = readOptionalCount(payload.activeCaseCount);
  }
  if (isFullReplace || payload.waitingCaseCount !== undefined) {
    state.waitingCaseCount = readOptionalCount(payload.waitingCaseCount);
  }
  if (isFullReplace || payload.unresolvedUnknownCount !== undefined) {
    state.unresolvedUnknownCount = readOptionalCount(payload.unresolvedUnknownCount);
  }
  if (isFullReplace || payload.totalRunCount !== undefined) {
    state.totalRunCount = readOptionalCount(payload.totalRunCount);
  }
  if (isFullReplace || payload.totalCaseCount !== undefined) {
    state.totalCaseCount = readOptionalCount(payload.totalCaseCount);
  }
  if (typeof payload.hasConversationContext === 'boolean') {
    state.hasConversationContext = payload.hasConversationContext;
  } else if (isFullReplace) {
    state.hasConversationContext = null;
  }
}

/**
 * 合并服务端快照：
 * - 完整列表到达后直接忽略迟到 bootstrap；
 * - instanceId 或 conversationId 变更时重置旧缓存与尾页防串台；
 * - 双游标独立分页：more_runs 仅追加 runs 与 nextCursor，more_cases 仅追加 cases 与 casesNextCursor；
 * - 轮询 refresh 不截断已加载的尾页，仅当新首屏返回游标为 null 确认无续页时才丢弃失效尾页。
 */
export function mergeBoardSnapshot(
  state: BoardState,
  payload: BoardListPayload,
  mode: SnapshotMergeMode,
): { readonly applied: boolean; readonly contextChanged: boolean } {
  if (mode === 'bootstrap' && state.fullListReceived) {
    return { applied: false, contextChanged: false };
  }

  const hasExplicitConversationField =
    Object.prototype.hasOwnProperty.call(payload, 'conversationId') &&
    payload.conversationId !== undefined;
  const incomingConversationId =
    typeof payload.conversationId === 'string' && payload.conversationId.trim().length > 0
      ? payload.conversationId.trim()
      : null;

  let contextChanged = false;
  if (
    typeof payload.instanceId === 'string' &&
    payload.instanceId.length > 0 &&
    state.instanceId !== null &&
    state.instanceId !== payload.instanceId
  ) {
    contextChanged = true;
  }
  const hasEstablishedConversation =
    state.conversationContextEstablished || state.conversationId !== null;
  if (
    hasExplicitConversationField &&
    hasEstablishedConversation &&
    state.conversationId !== incomingConversationId
  ) {
    contextChanged = true;
  }

  const isPaginationTail = mode === 'more_runs' || mode === 'more_cases';
  const lostConversationContext =
    payload.hasConversationContext === false ||
    (hasExplicitConversationField &&
      incomingConversationId === null &&
      payload.hasConversationContext !== true);
  const scopeDowngraded =
    !isPaginationTail && state.filters.scope === 'conversation' && lostConversationContext;

  // 分页尾页请求（more_runs / more_cases）严禁切回旧实例/旧会话，也不得将丢失会话上下文降级为 all 的尾页混入 conversation 列表
  if (
    isPaginationTail &&
    (contextChanged || (state.filters.scope === 'conversation' && lostConversationContext))
  ) {
    return { applied: false, contextChanged: false };
  }

  if (contextChanged) {
    state.filterGeneration += 1;
    state.runPageEpoch += 1;
    state.casePageEpoch += 1;
    state.boardListLimit = DEFAULT_BOARD_LIST_LIMIT;
    state.conversationId = null;
    state.conversationContextEstablished = false;
    state.runs = [];
    state.cases = [];
    state.nextCursor = null;
    state.casesNextCursor = null;
    state.activeRunCount = null;
    state.activeCaseCount = null;
    state.waitingCaseCount = null;
    state.unresolvedUnknownCount = null;
    state.totalRunCount = null;
    state.totalCaseCount = null;
    state.hasConversationContext = null;
    state.hasLoadedRunTail = false;
    state.hasLoadedCaseTail = false;
    state.historyLaneOverrides.clear();
    state.expandedCaseRunIds.clear();
    state.runDetails.clear();
    state.caseDetails.clear();
    state.staleRunDetailIds.clear();
    state.staleCaseDetailIds.clear();
    state.forceFullCaseDetailIds.clear();
    state.incompleteCaseDetailIds.clear();
    state.artifactBuffers.clear();
    state.selected = null;
    state.originCaseId = null;
    state.originCaseTab = null;
    state.detailError = null;
    state.narrowDetailOpen = false;
    state.unknownLoadedOnly = false;
    state.attachedContext = null;
    state.pendingContextDraft = null;
  }

  // 会话上下文丢失时服务端会降级返回全部会话（effectiveScope='all'），前端同步将 scope 回落到 'all' 并失效旧 conversation 尾页游标，避免错标「当前对话」
  if (scopeDowngraded) {
    state.filters = { ...state.filters, scope: 'all' };
    state.committedFilters = { ...state.committedFilters, scope: 'all' };
    if (!contextChanged) {
      state.filterGeneration += 1;
      state.runPageEpoch += 1;
      state.casePageEpoch += 1;
      state.runs = [];
      state.cases = [];
      state.nextCursor = null;
      state.casesNextCursor = null;
      state.hasLoadedRunTail = false;
      state.hasLoadedCaseTail = false;
    }
  }

  if (typeof payload.instanceId === 'string' && payload.instanceId.length > 0) {
    state.instanceId = payload.instanceId;
  }
  if (hasExplicitConversationField && !isPaginationTail) {
    state.conversationId = incomingConversationId;
    state.conversationContextEstablished = true;
  }
  // 分页尾页请求（more_runs / more_cases）仅用于追加对应泳道尾页与游标，严禁覆盖更新轮询已写入的全局 KPI、告警、目录与 asOf
  if (!isPaginationTail) {
    if (typeof payload.asOf === 'string') {
      state.asOf = payload.asOf;
    }
    if (Array.isArray(payload.workspaces)) {
      state.workspaces = [...payload.workspaces];
    }
    if (Array.isArray(payload.workers)) {
      state.workers = [...payload.workers];
    }
    if (Array.isArray(payload.workerWarnings)) {
      state.workerWarnings = payload.workerWarnings.filter((w): w is string => typeof w === 'string');
    } else if (payload.workersStatus === 'ok') {
      state.workerWarnings = [];
    }
    if (typeof payload.workersStatus === 'string') {
      state.workersStatus = payload.workersStatus;
    }
    applyBoardSummaryFields(state, payload, mode);
  }

  const incomingRuns = Array.isArray(payload.runs) ? payload.runs : [];
  const incomingCases = Array.isArray(payload.cases) ? payload.cases : [];
  const existingRunMap = new Map(state.runs.map((r) => [r.runId, r]));
  const existingCaseMap = new Map(state.cases.map((c) => [c.caseId, c]));

  const isRunExplicitlyBlind = (r: {
    readonly hidden?: boolean;
    readonly blindPending?: boolean;
    readonly visibilityReason?: string | null;
  }): boolean =>
    Boolean(r.hidden || r.blindPending || r.visibilityReason === 'blind_review_pending');

  const markParentCaseStaleIfRunUnmasked = (runsToCheck: readonly BoardRunProjection[]): void => {
    for (const r of runsToCheck) {
      const cachedParent = state.caseDetails.get(r.caseId);
      if (!cachedParent) continue;
      const prevRun = existingRunMap.get(r.runId);
      const runNowVisible = !isRunExplicitlyBlind(r);
      const visibilityFlipped =
        prevRun !== undefined && isRunExplicitlyBlind(prevRun) !== isRunExplicitlyBlind(r);
      const cachedEmbedded = cachedParent.runs.find((er) => er.runId === r.runId);
      const parentStillHoldsBlind =
        runNowVisible &&
        (cachedParent.blockingBlind.blocked || cachedParent.blindReviewPending) &&
        (Boolean(cachedEmbedded && isRunExplicitlyBlind(cachedEmbedded)) ||
          (cachedParent.blockingBlind.solicitPostId !== null &&
            r.triggerPostId === cachedParent.blockingBlind.solicitPostId));
      if (visibilityFlipped || parentStillHoldsBlind) {
        state.staleCaseDetailIds.add(r.caseId);
        state.forceFullCaseDetailIds.add(r.caseId);
      }
    }
  };

  if (mode === 'bootstrap') {
    state.bootstrapReceived = true;
    state.runs = dedupeRunsByOrder(incomingRuns, []);
    state.cases = dedupeCasesWithAuthority(incomingCases, [], existingCaseMap);
    state.nextCursor = null;
    state.casesNextCursor = null;
    bumpBoardStateVersion(state);
    return { applied: true, contextChanged };
  }

  state.fullListReceived = true;

  if (mode === 'more_runs') {
    state.runs = dedupeRunsByOrder(state.runs, incomingRuns);
    markParentCaseStaleIfRunUnmasked(incomingRuns);
    state.nextCursor = typeof payload.nextCursor === 'string' ? payload.nextCursor : null;
    state.hasLoadedRunTail = true;
    bumpBoardStateVersion(state);
    return { applied: true, contextChanged };
  }

  if (mode === 'more_cases') {
    state.cases = dedupeCasesWithAuthority(state.cases, incomingCases, existingCaseMap);
    state.casesNextCursor =
      typeof payload.casesNextCursor === 'string' ? payload.casesNextCursor : null;
    state.hasLoadedCaseTail = true;
    syncCachedCaseDetailsFromList(state);
    bumpBoardStateVersion(state);
    return { applied: true, contextChanged };
  }

  // mode === 'refresh'（首屏或 3s 轮询）：
  // 只有新首屏明确确认无续页（nextCursor === null）时才丢弃尾页，否则保留已翻尾页并按 ID 去重合并
  const freshRunCursor = typeof payload.nextCursor === 'string' ? payload.nextCursor : null;
  const freshCaseCursor =
    typeof payload.casesNextCursor === 'string' ? payload.casesNextCursor : null;

  if (state.hasLoadedRunTail && freshRunCursor !== null) {
    state.runs = dedupeRunsByOrder(incomingRuns, state.runs);
    // 保留尾页对应的游标（避免轮询把已翻到第 2/3 页的游标倒退回第 1 页）
  } else {
    state.runs = dedupeRunsByOrder(incomingRuns, []);
    state.nextCursor = freshRunCursor;
    state.hasLoadedRunTail = false;
    // 首屏确认无续页（freshRunCursor === null）时推进分页代次，令任何在途迟到尾页自动作废
    if (freshRunCursor === null) {
      state.runPageEpoch += 1;
    }
  }

  if (state.hasLoadedCaseTail && freshCaseCursor !== null) {
    state.cases = dedupeCasesWithAuthority(incomingCases, state.cases, existingCaseMap);
  } else {
    state.cases = dedupeCasesWithAuthority(incomingCases, [], existingCaseMap);
    state.casesNextCursor = freshCaseCursor;
    state.hasLoadedCaseTail = false;
    if (freshCaseCursor === null) {
      state.casePageEpoch += 1;
    }
  }

  // 同步仅用本轮实际收到的 incomingRuns 校验已缓存 Run 详情（严禁拿保留的旧尾页覆盖已更新的详情缓存）
  markParentCaseStaleIfRunUnmasked(incomingRuns);
  for (const r of incomingRuns) {
    const cachedRun = state.runDetails.get(r.runId);
    if (!cachedRun) continue;
    const enteringBlind = isRunBlindHidden(r) && !isRunBlindHidden(cachedRun);
    if (!enteringBlind && isRunDetailStale(r, cachedRun, null)) continue;
    if (enteringBlind || shouldSyncListRunIntoCachedDetail(cachedRun, r)) {
      if (shouldMarkRunDetailStaleAfterMerge(cachedRun, r)) {
        state.staleRunDetailIds.add(r.runId);
      }
      state.runDetails.set(r.runId, mergeListRunIntoCachedDetail(cachedRun, r));
    }
  }

  syncCachedCaseDetailsFromList(state);

  bumpBoardStateVersion(state);
  return { applied: true, contextChanged };
}

/** 统一判定上下文草稿是否仍与当前最新协作状态及详情一致性相符。 */
export function isContextDraftStillValid(state: BoardState, draft: HostContextDraft): boolean {
  const cid = draft.sourceCaseId;
  if (!cid) return true;
  const listCase = state.cases.find((c) => c.caseId === cid);
  const detail = state.caseDetails.get(cid);
  let authCase: BoardCompactCaseProjection | undefined = listCase ?? detail;
  if (listCase && detail) {
    authCase = compareCaseAuthority(listCase, detail) > 0 ? listCase : detail;
  }
  if (authCase) {
    if (draft.sourceRevision !== undefined && authCase.revision !== draft.sourceRevision) {
      return false;
    }
    if (draft.sourceSegment !== undefined && authCase.segment !== draft.sourceSegment) {
      return false;
    }
  }
  if (draft.key.startsWith('ask:')) {
    if (state.staleCaseDetailIds.has(cid) || state.incompleteCaseDetailIds.has(cid)) {
      return false;
    }
    if (listCase && detail && (listCase.revision !== detail.revision || listCase.segment !== detail.segment)) {
      return false;
    }
  }
  return true;
}

/** 若已打开的上下文预览草稿已过期或对应详情不再完整，立即关闭弹窗并给出提示。 */
export function invalidateStalePendingContextDraft(state: BoardState): boolean {
  const pending = state.pendingContextDraft;
  if (!pending) return false;
  if (isContextDraftStillValid(state, pending)) return false;
  const targetLabel = pending.sourceCaseId ?? pending.label;
  state.pendingContextDraft = null;
  state.statusBanner = `协作 ${targetLabel} 状态或详情完整性已变化，已关闭过期草稿预览，请核对最新详情后重新操作。`;
  return true;
}

function syncCachedCaseDetailsFromList(state: BoardState): void {
  // 普通同段非盲审版本推进仅记 staleCaseDetailIds（允许增量 afterPostId 续拉），
  // 盲审可见性变化或段跳则额外记入 forceFullCaseDetailIds 强制全量重拉。
  for (const c of state.cases) {
    const cachedDetail = state.caseDetails.get(c.caseId);
    if (!cachedDetail) continue;
    const blindChanged = hasCaseBlindVisibilityChanged(c, cachedDetail);
    const segmentChanged = c.segment !== cachedDetail.segment;
    const authorityAdvanced = compareCaseAuthority(c, cachedDetail) > 0;
    if (authorityAdvanced || blindChanged) {
      state.caseDetails.set(c.caseId, syncAuthoritativeCaseToDetail(cachedDetail, c));
      state.staleCaseDetailIds.add(c.caseId);
      if (blindChanged || segmentChanged) {
        state.forceFullCaseDetailIds.add(c.caseId);
      }
    }
  }
  invalidateStalePendingContextDraft(state);
}

export function applyArtifactSliceToBuffer(
  state: BoardState,
  slice: BoardArtifactSlice,
  reset: boolean,
): ArtifactBufferState {
  const key = artifactBufferKey(slice.runId, slice.kind);
  const prev = reset ? undefined : state.artifactBuffers.get(key);
  const nextContent = slice.hidden
    ? ''
    : `${prev?.content ?? ''}${typeof slice.content === 'string' ? slice.content : ''}`;
  const updated: ArtifactBufferState = {
    kind: slice.kind,
    runId: slice.runId,
    content: nextContent,
    nextOffset: slice.nextOffset ?? null,
    totalBytes: slice.totalBytes ?? null,
    hasMore: slice.hidden ? false : slice.hasMore === true,
    hidden: slice.hidden === true || slice.blindPending === true,
    loading: false,
    error: null,
  };
  state.artifactBuffers.set(key, updated);
  bumpBoardStateVersion(state);
  return updated;
}
