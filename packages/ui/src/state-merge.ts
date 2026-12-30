// packages/ui/src/state-merge.ts — 看板双游标防截断快照合并、详情刷新判定与产物切片追加

import type {
  BoardActiveWorkerSummary,
  BoardArtifactSlice,
  BoardCompactCaseProjection,
  BoardListPayload,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import { hasCaseBlindVisibilityChanged } from './blind-visibility.ts';
import {
  compareCaseAuthority,
  hasWorkerMetaChanged,
  isRunDetailStale,
  mergeCaseProjection,
  syncAuthoritativeCaseToDetail,
} from './case-merge.ts';
import type { HostContextDraft } from './host-context.ts';
import {
  buildActiveCaseRunsFingerprint,
  mergeListRunIntoCachedDetail,
  shouldMarkRunDetailStaleAfterMerge,
  shouldSyncListRunIntoCachedDetail,
} from './run-merge.ts';
import {
  artifactBufferKey,
  bumpBoardStateVersion,
  resetBoardSessionState,
  resetBoardTailPagination,
  type ArtifactBufferState,
  type BoardState,
} from './state-model.ts';

export { mergeListRunIntoCachedDetail };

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
  // 跨筛选/尾页未命中 state.cases 时仍须优先响应已标脏的选中详情（如经借入芯片打开的非首屏持久 Worker）
  if (state.staleCaseDetailIds.has(id) || state.incompleteCaseDetailIds.has(id)) return true;
  const prev = prevCases.find((c) => c.caseId === id);
  const next = state.cases.find((c) => c.caseId === id);
  if (!next) {
    // 组合筛选（如 adapter=agy-acp + status=running）同时排除掉借入持久 Worker 的行、Run、计数与目录项时，
    // 若该单对象仍被用户打开且处于已借入或在途/待核实态，定向单对象刷新详情，不扩大目录探查范围。
    const cachedDetail = state.caseDetails.get(id);
    if (
      cachedDetail?.entityKind === 'worker' &&
      cachedDetail.workerMeta?.keep === true &&
      cachedDetail.workerMeta.runtimeState !== 'retired' &&
      (cachedDetail.workerMeta.leasedCaseId !== null ||
        cachedDetail.workerMeta.runtimeState === 'busy' ||
        cachedDetail.workerMeta.runtimeState === 'unresolved')
    ) {
      return true;
    }
    return false;
  }
  if (!prev) return true;
  return (
    prev.revision !== next.revision ||
    prev.segment !== next.segment ||
    prev.updatedAt !== next.updatedAt ||
    prev.state !== next.state ||
    hasCaseBlindVisibilityChanged(prev, next) ||
    hasWorkerMetaChanged(prev, next)
  );
}

/** 筛选切换成功后裁剪已脱离当前结果集的选中项，防止跨会话/跨筛选旧详情与停止按钮继续可见。 */
export function pruneSelectionAfterFilter(state: BoardState): void {
  if (!state.selected) return;
  if (state.selected.kind === 'run') {
    if (!state.runs.some((r) => r.runId === state.selected!.id)) {
      state.selected = null;
      state.detailAnchorKey = null;
      state.originCaseId = null;
      state.originCaseTab = null;
      state.detailError = null;
      bumpBoardStateVersion(state);
    }
    return;
  }
  if (!state.cases.some((c) => c.caseId === state.selected!.id)) {
    state.selected = null;
    state.detailAnchorKey = null;
    state.originCaseId = null;
    state.originCaseTab = null;
    state.detailError = null;
    bumpBoardStateVersion(state);
  }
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
  prefer: 'primary' | 'tail' = 'primary',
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
    const inPrimary = byId.get(c.caseId);
    if (inPrimary && prefer === 'primary' && compareCaseAuthority(c, inPrimary) <= 0) {
      // refresh 轮询保留尾页时，同版本旧首屏/尾页严禁覆写本轮新鲜 incomingCases（含最新派生 workerMeta）
      continue;
    }
    const prev = inPrimary ?? existingMap.get(c.caseId);
    if (!inPrimary) {
      order.push(c.caseId);
    }
    byId.set(c.caseId, mergeCaseProjection(prev, c));
  }
  return order.map((id) => byId.get(id)!);
}

export type SnapshotMergeMode =
  | 'bootstrap'
  | 'refresh'
  | 'more_runs'
  | 'more_cases'
  | 'more_both';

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

  const isPaginationTail =
    mode === 'more_runs' || mode === 'more_cases' || mode === 'more_both';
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
    resetBoardSessionState(state);
  }

  // 会话上下文丢失时服务端会降级返回全部会话（effectiveScope='all'），前端同步将 scope 回落到 'all' 并失效旧 conversation 尾页游标，避免错标「当前对话」
  if (scopeDowngraded) {
    state.filters = { ...state.filters, scope: 'all' };
    state.committedFilters = { ...state.committedFilters, scope: 'all' };
    if (!contextChanged) {
      state.filterGeneration += 1;
      resetBoardTailPagination(state);
      state.runs = [];
      state.cases = [];
    }
  }

  if (typeof payload.instanceId === 'string' && payload.instanceId.length > 0) {
    state.instanceId = payload.instanceId;
  }
  if (hasExplicitConversationField && !isPaginationTail) {
    state.conversationId = incomingConversationId;
    state.conversationContextEstablished = true;
  }
  const prevUnresolvedUnknownCount = state.unresolvedUnknownCount;
  const incomingActiveWorkers =
    !isPaginationTail && Array.isArray(payload.activeWorkers) ? payload.activeWorkers : null;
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
    if (Array.isArray(payload.activeWorkers)) {
      state.activeWorkers = [...payload.activeWorkers];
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
  const existingCaseMap = new Map(state.cases.map((c) => [c.caseId, c]));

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
    state.nextCursor = typeof payload.nextCursor === 'string' ? payload.nextCursor : null;
    state.hasLoadedRunTail = true;
    bumpBoardStateVersion(state);
    return { applied: true, contextChanged };
  }

  if (mode === 'more_cases') {
    state.cases = dedupeCasesWithAuthority(state.cases, incomingCases, existingCaseMap, 'tail');
    state.casesNextCursor =
      typeof payload.casesNextCursor === 'string' ? payload.casesNextCursor : null;
    state.hasLoadedCaseTail = true;
    syncCachedCaseDetailsFromList(state);
    bumpBoardStateVersion(state);
    return { applied: true, contextChanged };
  }

  if (mode === 'more_both') {
    state.runs = dedupeRunsByOrder(state.runs, incomingRuns);
    state.nextCursor = typeof payload.nextCursor === 'string' ? payload.nextCursor : null;
    state.hasLoadedRunTail = true;
    state.cases = dedupeCasesWithAuthority(state.cases, incomingCases, existingCaseMap, 'tail');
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
  for (const r of incomingRuns) {
    const cachedRun = state.runDetails.get(r.runId);
    if (!cachedRun) continue;
    if (isRunDetailStale(r, cachedRun, null)) continue;
    if (shouldSyncListRunIntoCachedDetail(cachedRun, r)) {
      if (shouldMarkRunDetailStaleAfterMerge(cachedRun, r)) {
        state.staleRunDetailIds.add(r.runId);
      }
      state.runDetails.set(r.runId, mergeListRunIntoCachedDetail(cachedRun, r));
    }
  }

  syncCachedCaseDetailsFromList(
    state,
    incomingCases,
    incomingActiveWorkers,
    prevUnresolvedUnknownCount !== null &&
      state.unresolvedUnknownCount !== null &&
      prevUnresolvedUnknownCount !== state.unresolvedUnknownCount,
  );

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

function syncCachedCaseDetailsFromList(
  state: BoardState,
  incomingCases: readonly BoardCompactCaseProjection[] = state.cases,
  incomingActiveWorkers: readonly BoardActiveWorkerSummary[] | null = null,
  unresolvedCountChanged = false,
): void {
  const incomingCaseIds = new Set(incomingCases.map((c) => c.caseId));

  // 1. 本轮返回 activeWorkers 时，对未覆盖于首屏（尾页或被筛选排除）的持久 Worker 同步最新跨房运行态与租约
  if (incomingActiveWorkers && incomingActiveWorkers.length > 0) {
    const activeById = new Map(incomingActiveWorkers.map((w) => [w.workerId, w]));
    for (let i = 0; i < state.cases.length; i += 1) {
      const c = state.cases[i]!;
      if (incomingCaseIds.has(c.caseId) || c.entityKind !== 'worker' || !c.workerMeta?.keep) {
        continue;
      }
      const fresh = activeById.get(c.caseId);
      if (!fresh) continue;
      const nextMeta = {
        ...c.workerMeta,
        runtimeState: fresh.runtimeState,
        leasedCaseId: fresh.leasedCaseId,
        leasedMemberId: fresh.leasedMemberId,
      };
      if (hasWorkerMetaChanged(c, { workerMeta: nextMeta })) {
        state.cases[i] = { ...c, workerMeta: nextMeta };
      }
    }
    for (const [cid, cachedDetail] of state.caseDetails.entries()) {
      if (cachedDetail.entityKind !== 'worker' || !cachedDetail.workerMeta?.keep) continue;
      const fresh = activeById.get(cid);
      if (!fresh) continue;
      const nextMeta = {
        ...cachedDetail.workerMeta,
        runtimeState: fresh.runtimeState,
        leasedCaseId: fresh.leasedCaseId,
        leasedMemberId: fresh.leasedMemberId,
      };
      if (hasWorkerMetaChanged(cachedDetail, { workerMeta: nextMeta })) {
        state.caseDetails.set(cid, { ...cachedDetail, workerMeta: nextMeta });
        state.staleCaseDetailIds.add(cid);
      }
    }
  }

  // 2. 全局未停稳计数变化时（含 includeCatalog: false 静默轮询），对未覆盖于首屏的待核实/运行中持久 Worker 标脏触发定向详情重拉
  if (unresolvedCountChanged) {
    for (const [cid, cachedDetail] of state.caseDetails.entries()) {
      if (incomingCaseIds.has(cid)) continue;
      if (cachedDetail.entityKind !== 'worker' || !cachedDetail.workerMeta?.keep) continue;
      const rt = cachedDetail.workerMeta.runtimeState;
      if (rt === 'unresolved' || rt === 'busy') {
        state.staleCaseDetailIds.add(cid);
      }
    }
  }

  // 3. 普通同段非盲审版本推进仅记 staleCaseDetailIds（允许增量 afterPostId 续拉），
  // 盲审可见性变化或段跳则额外记入 forceFullCaseDetailIds 强制全量重拉。
  for (const c of state.cases) {
    const cachedDetail = state.caseDetails.get(c.caseId);
    if (!cachedDetail) continue;
    const blindChanged = hasCaseBlindVisibilityChanged(c, cachedDetail);
    const segmentChanged = c.segment !== cachedDetail.segment;
    const authorityAdvanced = compareCaseAuthority(c, cachedDetail) > 0;
    const workerMetaChanged =
      compareCaseAuthority(c, cachedDetail) === 0 && hasWorkerMetaChanged(c, cachedDetail);
    if (authorityAdvanced || blindChanged || workerMetaChanged) {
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
  const nextContent = `${prev?.content ?? ''}${typeof slice.content === 'string' ? slice.content : ''}`;
  const updated: ArtifactBufferState = {
    kind: slice.kind,
    runId: slice.runId,
    content: nextContent,
    nextOffset: slice.nextOffset ?? null,
    totalBytes: slice.totalBytes ?? null,
    hasMore: slice.hasMore === true,
    hidden: false,
    loading: false,
    error: null,
  };
  state.artifactBuffers.set(key, updated);
  bumpBoardStateVersion(state);
  return updated;
}
