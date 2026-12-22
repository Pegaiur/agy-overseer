// 看板状态模型、快照合并、筛选查询构建与 Run/Case 详情刷新判定（纯浏览器，零副作用）。

/** 读取记录的规范 ID（兼容 runId/id 与 caseId/id）。 */
export function getRunId(run) {
  if (!run || typeof run !== 'object') return null;
  if (typeof run.runId === 'string' && run.runId) return run.runId;
  if (typeof run.id === 'string' && run.id) return run.id;
  return null;
}

export function getCaseId(item) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.caseId === 'string' && item.caseId) return item.caseId;
  if (typeof item.id === 'string' && item.id) return item.id;
  return null;
}

/** 判断是否为 single 模板单发委托。 */
export function isSingleCase(item) {
  return item?.template === 'single';
}

/** 比较两条委托记录的新旧版本（优先 revision，其次 segment，最后 updatedAt）：>0 表示 a 更新，<0 表示 a 更旧。 */
export function compareCaseVersion(a, b) {
  const revA = Number.isSafeInteger(a?.revision) ? a.revision : null;
  const revB = Number.isSafeInteger(b?.revision) ? b.revision : null;
  if (revA !== null && revB !== null && revA !== revB) {
    return revA > revB ? 1 : -1;
  }
  const segA = Number.isSafeInteger(a?.segment) ? a.segment : null;
  const segB = Number.isSafeInteger(b?.segment) ? b.segment : null;
  if (segA !== null && segB !== null && segA !== segB) {
    return segA > segB ? 1 : -1;
  }
  const updA = Number.isFinite(a?.updatedAt) && a.updatedAt > 0 ? a.updatedAt : null;
  const updB = Number.isFinite(b?.updatedAt) && b.updatedAt > 0 ? b.updatedAt : null;
  if (updA !== null && updB !== null && updA !== updB) {
    return updA > updB ? 1 : -1;
  }
  return 0;
}

function mergeCasesPreferNewer(prevCases, nextCases) {
  if (!Array.isArray(nextCases)) return prevCases;
  if (!Array.isArray(prevCases) || prevCases.length === 0) return nextCases;
  const prevById = new Map();
  for (const c of prevCases) {
    const id = getCaseId(c);
    if (id) prevById.set(id, c);
  }
  return nextCases.map((nextRow) => {
    const id = getCaseId(nextRow);
    const prevRow = id ? prevById.get(id) : null;
    if (prevRow && compareCaseVersion(nextRow, prevRow) < 0) {
      return prevRow;
    }
    return nextRow;
  });
}

export function worktreeRetentionItemKey(item) {
  if (item === undefined) return 'absent';
  if (item === null) return 'null';
  if (typeof item !== 'object' || Array.isArray(item)) return 'invalid';
  const group = typeof item.group === 'string' ? item.group : null;
  const primaryProtection =
    typeof item.primaryProtection === 'string' ? item.primaryProtection : null;
  return JSON.stringify({ group, primaryProtection });
}

export function worktreeObservationKey(run) {
  if (!run || typeof run !== 'object') return 'absent';
  const hasState = Object.hasOwn(run, 'worktreeState') && run.worktreeState !== undefined;
  const statePart = hasState ? String(run.worktreeState) : 'absent';
  const hasItem = Object.hasOwn(run, 'worktreeRetentionItem') && run.worktreeRetentionItem !== undefined;
  const itemPart = hasItem ? worktreeRetentionItemKey(run.worktreeRetentionItem) : 'absent';
  return `${statePart}|${itemPart}`;
}

export function createBoardState() {
  return {
    connected: false,
    hasServerTools: false,
    hostCapabilities: {},
    hostContext: {},
    snapshot: null,
    snapshotSignature: null,
    snapshotEpoch: 0,
    filterEpoch: 0,
    pendingFilterRefresh: false,
    filterRefreshRequired: false,
    filterSwitchInFlight: false,
    rollbackPagination: null,
    committedFilters: {
      scopeFilter: 'all',
      projectFilter: 'all',
      adapterFilter: 'all',
      threadFilter: null,
      caseOnly: false,
    },
    hasFullList: false,
    loadedExtraPages: false,
    extraTailCursor: null,
    headHasMore: false,
    loadedExtraCasePages: false,
    extraCasesTailCursor: null,
    headCasesHasMore: false,
    slidOutVerified: false,
    scopeFilter: 'all', // 默认「全部对话」，存在 conversationId 时可切换回「当前对话」
    projectFilter: 'all',
    adapterFilter: 'all',
    threadFilter: null,
    caseOnly: false,
    selectedRunId: null,
    selectedDetail: null,
    detailLoading: false,
    detailError: null,
    detailInFlight: null,
    failedDetailVersion: null,
    lastDetailCheckedListVersion: null,
    selectedCaseId: null,
    selectedCaseDetail: null,
    caseDetailLoading: false,
    caseDetailError: null,
    caseDetailInFlight: null,
    failedCaseDetailVersion: null,
    casePostReports: new Map(), // childRunId -> { expanded, content, nextOffset, hasMore, loading, error, reqSeq }
    loadedReport: null, // { runId, content, nextOffset, hasMore }
    loadedDiff: null, // { runId, content, nextOffset, hasMore }
    loadingArtifactByKind: { report: false, diff: false },
    artifactErrorByKind: { report: null, diff: null },
    pendingRuns: new Set(),
    pendingCases: new Set(),
    refreshInFlight: false,
    manualRefreshInFlight: false,
    loadingMore: false,
    toast: null,
    connectionError: null,
    refreshSeq: 0,
    latestAppliedSeq: 0,
    latestSharedMetaSeq: 0,
    latestLoadMoreSeq: 0,
    latestLoadMoreCasesSeq: 0,
    detailReqSeq: 0,
    runSelectionEpoch: 0,
    caseDetailReqSeq: 0,
    caseSelectionEpoch: 0,
    artifactReqSeqByKind: { report: 0, diff: 0 },
    laneOverrides: new Map(), // Map<laneKey (string | null), 'collapsed' | 'recent' | 'all'>
    pendingFocusRunId: null,
    pendingFocusCaseId: null,
    pendingFocusLaneKey: undefined,
    calendarDateKey: null,
    disposed: false,
  };
}

export function captureFilterState(state) {
  return {
    scopeFilter: state.scopeFilter,
    projectFilter: state.projectFilter,
    adapterFilter: state.adapterFilter,
    threadFilter: state.threadFilter,
    caseOnly: state.caseOnly,
  };
}

export function restoreFilterState(state, filters) {
  if (!filters) return;
  state.scopeFilter = filters.scopeFilter;
  state.projectFilter = filters.projectFilter;
  state.adapterFilter = filters.adapterFilter;
  state.threadFilter = filters.threadFilter;
  state.caseOnly = filters.caseOnly;
}

/** 统一收口 lastDetailCheckedListVersion 的读取、写入、清理与陈旧 unchecked 列表行补丁。 */
export function patchDetailCheckedListVersion(
  state,
  { incomingData = null, nextVersion = undefined } = {},
) {
  if (incomingData !== null) {
    const checked = state.lastDetailCheckedListVersion;
    if (
      !checked ||
      !Array.isArray(incomingData.runs) ||
      state.selectedRunId !== checked.runId ||
      getRunId(state.selectedDetail?.run) !== checked.runId ||
      state.selectedDetail.run.worktreeState !== (checked.resolvedWorktreeState ?? 'available')
    ) {
      return incomingData;
    }
    const incomingIdx = incomingData.runs.findIndex((r) => getRunId(r) === checked.runId);
    const incomingRow = incomingIdx >= 0 ? incomingData.runs[incomingIdx] : null;
    const prevRow = (state.snapshot?.runs ?? []).find((r) => getRunId(r) === checked.runId) ?? null;
    const stillSameStaleUnchecked =
      incomingRow &&
      prevRow &&
      incomingRow.worktreeState === 'unchecked' &&
      incomingRow.updatedAt === checked.updatedAt &&
      incomingRow.status === checked.status &&
      worktreeObservationKey(incomingRow) === checked.worktreeObsKey &&
      incomingRow.canStop === checked.canStop;
    if (stillSameStaleUnchecked) {
      const patchedRuns = [...incomingData.runs];
      patchedRuns[incomingIdx] = prevRow;
      return { ...incomingData, runs: patchedRuns };
    }
    state.lastDetailCheckedListVersion = null;
    return incomingData;
  }
  state.lastDetailCheckedListVersion = nextVersion === undefined ? null : nextVersion;
  return null;
}

export function resetDetailFields(state, { clearSelection = true } = {}) {
  state.detailReqSeq += 1;
  state.artifactReqSeqByKind.report += 1;
  state.artifactReqSeqByKind.diff += 1;
  if (clearSelection) {
    state.runSelectionEpoch += 1;
    state.selectedRunId = null;
    state.slidOutVerified = false;
  }
  state.selectedDetail = null;
  state.detailLoading = false;
  state.detailError = null;
  state.detailInFlight = null;
  state.failedDetailVersion = null;
  patchDetailCheckedListVersion(state);
  state.loadedReport = null;
  state.loadedDiff = null;
  state.loadingArtifactByKind = { report: false, diff: false };
  state.artifactErrorByKind = { report: null, diff: null };
}

export function closeRunDetail(state, { restoreFocus = false } = {}) {
  const prevRunId = state.selectedRunId;
  resetDetailFields(state, { clearSelection: true });
  if (restoreFocus && prevRunId) {
    state.pendingFocusRunId = prevRunId;
  }
}

export function closeCaseDetail(state, { restoreFocus = false } = {}) {
  const prevCaseId = state.selectedCaseId;
  state.caseDetailReqSeq += 1;
  state.caseSelectionEpoch += 1;
  state.selectedCaseId = null;
  state.selectedCaseDetail = null;
  state.caseDetailLoading = false;
  state.caseDetailError = null;
  state.caseDetailInFlight = null;
  state.failedCaseDetailVersion = null;
  state.casePostReports = new Map();
  if (restoreFocus && prevCaseId) {
    state.pendingFocusCaseId = prevCaseId;
  }
}

function normalizeWorkersSignature(workers) {
  if (!Array.isArray(workers)) return null;
  return workers.map((w) => ({
    id: w?.id ?? null,
    adapter: w?.adapter ?? null,
    enabled: w?.enabled ?? null,
    available: w?.available ?? null,
    model: w?.model ?? null,
    effort: w?.effort ?? null,
    memoryScope: w?.memoryScope ?? null,
  }));
}

/**
 * 在两条委托记录（如列表行与详情）之间按版本选出单一权威来源：
 * - 同版本默认优先第二参数（detailItem）；
 * - allowFallback 仅在同版本且同段（或未声明段号）时为 true，严禁从更旧版本或跨段记录回退陈旧 exit 或已释放占位。
 */
export function pickAuthoritativeCase(listItem, detailItem) {
  const hasList = Boolean(listItem && typeof listItem === 'object');
  const hasDetail = Boolean(detailItem && typeof detailItem === 'object');
  if (!hasList && !hasDetail) {
    return { primary: null, secondary: null, allowFallback: false, versionCmp: 0, listIsNewer: false, detailIsNewer: false };
  }
  if (!hasDetail) {
    return { primary: listItem, secondary: null, allowFallback: false, versionCmp: 1, listIsNewer: true, detailIsNewer: false };
  }
  if (!hasList) {
    return { primary: detailItem, secondary: null, allowFallback: false, versionCmp: -1, listIsNewer: false, detailIsNewer: true };
  }
  const versionCmp = compareCaseVersion(listItem, detailItem);
  const listIsNewer = versionCmp > 0;
  const detailIsNewer = versionCmp < 0;
  const primary = listIsNewer ? listItem : detailItem;
  const secondary = listIsNewer ? detailItem : listItem;
  const sameSegment =
    !Number.isSafeInteger(primary.segment) ||
    !Number.isSafeInteger(secondary.segment) ||
    primary.segment === secondary.segment;
  return {
    primary,
    secondary,
    allowFallback: versionCmp === 0 && primary !== secondary && sameSegment,
    versionCmp,
    listIsNewer,
    detailIsNewer,
  };
}

function sameScalarArray(a, b) {
  const listA = Array.isArray(a) ? a : [];
  const listB = Array.isArray(b) ? b : [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    if (listA[i] !== listB[i]) return false;
  }
  return true;
}

function sameAnchor(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key)) return false;
    const va = a[key];
    const vb = b[key];
    if (Array.isArray(va) || Array.isArray(vb)) {
      if (!Array.isArray(va) || !Array.isArray(vb) || !sameScalarArray(va, vb)) return false;
    } else if (va !== vb) {
      return false;
    }
  }
  return true;
}

function sameExitSummary(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return (
    a.class === b.class &&
    (a.reason ?? null) === (b.reason ?? null) &&
    (a.segment ?? null) === (b.segment ?? null) &&
    (a.revision ?? null) === (b.revision ?? null) &&
    sameScalarArray(a.suggestedActions, b.suggestedActions) &&
    sameScalarArray(a.unresolvedRunIds, b.unresolvedRunIds) &&
    sameAnchor(a.anchor ?? null, b.anchor ?? null)
  );
}

function sameBlockingBlind(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return (
    Boolean(a.blocked) === Boolean(b.blocked) &&
    (a.state ?? null) === (b.state ?? null) &&
    (a.solicitPostId ?? null) === (b.solicitPostId ?? null)
  );
}

/**
 * 轻量浅比较两条委托摘要的关键展示与同步字段（零 JSON.stringify 深比较）。
 */
export function hasCaseSummaryChanged(prev, next) {
  if (!prev || !next) return prev !== next;
  return (
    prev.updatedAt !== next.updatedAt ||
    prev.state !== next.state ||
    (prev.reason ?? null) !== (next.reason ?? null) ||
    prev.revision !== next.revision ||
    prev.segment !== next.segment ||
    prev.remainingRuns !== next.remainingRuns ||
    Boolean(prev.blindReviewPending) !== Boolean(next.blindReviewPending) ||
    (Number.isSafeInteger(next.activeRunCount) && prev.activeRunCount !== next.activeRunCount) ||
    !sameExitSummary(prev.exit ?? null, next.exit ?? null) ||
    !sameScalarArray(prev.unresolvedRunIds, next.unresolvedRunIds) ||
    !sameBlockingBlind(prev.blockingBlind ?? null, next.blockingBlind ?? null)
  );
}

function isAbsoluteWorkspacePath(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return /^[a-zA-Z]:[\\/]/.test(trimmed) || /^file:\/\/\//i.test(trimmed) || trimmed.startsWith('/');
}

function workspaceActiveWeight(ws) {
  return (ws.activeRuns ?? 0) + (ws.activeCases ?? 0) + (ws.waitingCases ?? 0);
}

/** 对结构化 workspaces[] 去重并按「聚焦当前工作区 -> 有活跃/待决策项 -> 历史最近活跃」排序。 */
export function sortWorkspaces(workspaces) {
  if (!Array.isArray(workspaces) || workspaces.length === 0) return [];
  const byKey = new Map();
  for (const ws of workspaces) {
    if (!ws || typeof ws !== 'object') continue;
    const key =
      (typeof ws.checkoutRoot === 'string' && ws.checkoutRoot.trim()) ||
      (typeof ws.projectId === 'string' && ws.projectId.trim()) ||
      '';
    if (!key) continue;
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, ws);
      continue;
    }
    const prevFocused = Boolean(prev.isFocused);
    const nextFocused = Boolean(ws.isFocused);
    const prevActive = workspaceActiveWeight(prev);
    const nextActive = workspaceActiveWeight(ws);
    const prevTs = Number.isFinite(prev.lastActiveAt) ? prev.lastActiveAt : 0;
    const nextTs = Number.isFinite(ws.lastActiveAt) ? ws.lastActiveAt : 0;
    if (
      (nextFocused && !prevFocused) ||
      (nextFocused === prevFocused && nextActive > prevActive) ||
      (nextFocused === prevFocused && nextActive === prevActive && nextTs > prevTs)
    ) {
      byKey.set(key, ws);
    }
  }
  return [...byKey.values()].sort((a, b) => {
    const aFocused = Boolean(a.isFocused);
    const bFocused = Boolean(b.isFocused);
    if (aFocused !== bFocused) return aFocused ? -1 : 1;

    const aHasActive = workspaceActiveWeight(a) > 0;
    const bHasActive = workspaceActiveWeight(b) > 0;
    if (aHasActive !== bHasActive) return aHasActive ? -1 : 1;

    const aTs = Number.isFinite(a.lastActiveAt) && a.lastActiveAt > 0 ? a.lastActiveAt : 0;
    const bTs = Number.isFinite(b.lastActiveAt) && b.lastActiveAt > 0 ? b.lastActiveAt : 0;
    if (bTs !== aTs) return bTs - aTs;

    const aName = String(a.displayName || a.projectId || a.checkoutRoot || '');
    const bName = String(b.displayName || b.projectId || b.checkoutRoot || '');
    if (aName !== bName) return aName < bName ? -1 : 1;

    const aRoot = String(a.checkoutRoot || '');
    const bRoot = String(b.checkoutRoot || '');
    return aRoot < bRoot ? -1 : aRoot > bRoot ? 1 : 0;
  });
}

export function snapshotSignature(snap) {
  if (!snap) return null;
  return JSON.stringify({
    instanceId: snap.instanceId ?? null,
    conversationId: snap.conversationId ?? null,
    projects: snap.projects ?? [],
    workspaces: snap.workspaces ?? [],
    workerWarnings: snap.workerWarnings ?? [],
    workers: normalizeWorkersSignature(snap.workers),
    nextCursor: snap.nextCursor ?? null,
    casesNextCursor: snap.casesNextCursor ?? null,
    activeRunCount: snap.activeRunCount ?? null,
    activeCaseCount: snap.activeCaseCount ?? null,
    waitingCaseCount: snap.waitingCaseCount ?? null,
    runs: snap.runs ?? [],
    cases: snap.cases ?? [],
  });
}

/** 复位分页状态（支持 'runs' | 'cases' | 'both'）。 */
export function resetPagination(state, kind = 'both') {
  if (kind === 'runs' || kind === 'both') {
    state.loadedExtraPages = false;
    state.extraTailCursor = null;
    state.headHasMore = false;
    state.latestLoadMoreSeq = 0;
  }
  if (kind === 'cases' || kind === 'both') {
    state.loadedExtraCasePages = false;
    state.extraCasesTailCursor = null;
    state.headCasesHasMore = false;
    state.latestLoadMoreCasesSeq = 0;
  }
}

/** 按 ID 去重合并分页记录：preferNewer 存在时保留较新版本，否则仅保留 existing 序位并追加未见项。 */
function mergePageById(existingList, incomingList, readId, { preferNewer = null } = {}) {
  const existing = Array.isArray(existingList) ? existingList : [];
  const incoming = Array.isArray(incomingList) ? incomingList : [];
  if (!preferNewer) {
    const seenIds = new Set(existing.map(readId).filter(Boolean));
    const merged = [...existing];
    for (const item of incoming) {
      const id = readId(item);
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        merged.push(item);
      }
    }
    return merged;
  }
  const incomingById = new Map(incoming.map((item) => [readId(item), item]).filter(([id]) => Boolean(id)));
  const merged = existing.map((oldItem) => {
    const id = readId(oldItem);
    const nextItem = id ? incomingById.get(id) : null;
    return nextItem && preferNewer(nextItem, oldItem) ? nextItem : oldItem;
  });
  const seenIds = new Set(merged.map(readId).filter(Boolean));
  for (const nextItem of incoming) {
    const id = readId(nextItem);
    if (id && !seenIds.has(id)) {
      seenIds.add(id);
      merged.push(nextItem);
    }
  }
  return merged;
}

export function applySnapshotToState(
  state,
  nextSnap,
  seq = null,
  {
    isFullReplace = false,
    silentIfUnchanged = false,
    markFullList = false,
    fromLoadMore = false,
    fromLoadMoreCases = false,
    loadMoreSeq = null,
  } = {},
) {
  if (seq !== null && seq < state.latestAppliedSeq) return { applied: false, verifyRunId: null };
  if (seq !== null) state.latestAppliedSeq = seq;
  if (markFullList) state.hasFullList = true;

  const prevSnap = state.snapshot;
  const prevInst = prevSnap?.instanceId ?? null;
  const nextInst = nextSnap?.instanceId ?? null;
  const prevConv = prevSnap?.conversationId ?? null;
  const nextConv = nextSnap?.conversationId ?? null;
  const contextChanged = prevSnap !== null && (prevInst !== nextInst || prevConv !== nextConv);

  if (contextChanged) {
    closeRunDetail(state, { restoreFocus: false });
    closeCaseDetail(state, { restoreFocus: false });
    state.laneOverrides.clear();
    state.pendingFocusLaneKey = undefined;
    resetPagination(state, 'both');
    state.latestSharedMetaSeq = seq ?? 0;
    state.loadingMore = false;
    state.snapshotEpoch += 1;
  }

  let finalSnap = nextSnap;
  let verifyRunId = null;

  if (nextSnap?.bootstrapOnly === true) {
    resetPagination(state, 'both');
    if (seq !== null && seq >= state.latestSharedMetaSeq) {
      state.latestSharedMetaSeq = seq;
    }
    if (state.selectedRunId && !(nextSnap.runs || []).some((r) => getRunId(r) === state.selectedRunId)) {
      closeRunDetail(state, { restoreFocus: false });
    }
    if (state.selectedCaseId && !(nextSnap.cases || []).some((c) => getCaseId(c) === state.selectedCaseId)) {
      closeCaseDetail(state, { restoreFocus: false });
    }
  } else if (fromLoadMore || fromLoadMoreCases) {
    const isCases = fromLoadMoreCases;
    const listKey = isCases ? 'cases' : 'runs';
    const cursorKey = isCases ? 'casesNextCursor' : 'nextCursor';
    const loadedFlagKey = isCases ? 'loadedExtraCasePages' : 'loadedExtraPages';
    const tailCursorKey = isCases ? 'extraCasesTailCursor' : 'extraTailCursor';
    const headHasMoreKey = isCases ? 'headCasesHasMore' : 'headHasMore';
    const seqKey = isCases ? 'latestLoadMoreCasesSeq' : 'latestLoadMoreSeq';
    const readId = isCases ? getCaseId : getRunId;

    const hasNewerHead = loadMoreSeq !== null && state.latestAppliedSeq > loadMoreSeq;
    // 更晚发出的最新首屏已明确无续页时，废弃失效尾页
    if (hasNewerHead && !state[headHasMoreKey]) {
      return { applied: false, verifyRunId: null };
    }
    // 按 ID 去重：保留当前首屏/新轮询行，仅追加未见尾页记录，绝不让较旧续页覆盖新行
    const mergedItems = mergePageById(prevSnap?.[listKey], nextSnap[listKey], readId);
    state[loadedFlagKey] = true;
    if (loadMoreSeq === null || loadMoreSeq >= state[seqKey]) {
      state[tailCursorKey] = nextSnap[cursorKey] ?? null;
      if (loadMoreSeq !== null) state[seqKey] = loadMoreSeq;
    }
    const acceptSharedMeta = !prevSnap || loadMoreSeq === null || loadMoreSeq >= state.latestSharedMetaSeq;
    if (!acceptSharedMeta && prevSnap) {
      finalSnap = {
        ...prevSnap,
        [listKey]: mergedItems,
        [cursorKey]: state[tailCursorKey],
      };
    } else {
      if (loadMoreSeq !== null) state.latestSharedMetaSeq = loadMoreSeq;
      if (isCases) {
        finalSnap = {
          ...nextSnap,
          runs: prevSnap?.runs ?? nextSnap.runs ?? [],
          nextCursor: prevSnap?.nextCursor ?? nextSnap.nextCursor ?? null,
          cases: mergedItems,
          casesNextCursor: state.extraCasesTailCursor,
          ...(!Array.isArray(nextSnap.workers) && Array.isArray(prevSnap?.workers)
            ? { workers: prevSnap.workers }
            : {}),
        };
      } else {
        let mergedCases = prevSnap?.cases;
        if (state.loadedExtraCasePages && Array.isArray(prevSnap?.cases)) {
          mergedCases = mergePageById(prevSnap.cases, nextSnap.cases, getCaseId, {
            preferNewer: (nextC, oldC) => compareCaseVersion(nextC, oldC) >= 0,
          });
        } else if (Array.isArray(nextSnap.cases)) {
          mergedCases = mergeCasesPreferNewer(prevSnap?.cases, nextSnap.cases);
        }
        finalSnap = {
          ...nextSnap,
          runs: mergedItems,
          nextCursor: state.extraTailCursor,
          casesNextCursor: state.loadedExtraCasePages
            ? (state.extraCasesTailCursor ?? null)
            : (nextSnap.casesNextCursor ?? null),
          ...(Array.isArray(mergedCases) ? { cases: mergedCases } : {}),
          ...(!Array.isArray(nextSnap.workers) && Array.isArray(prevSnap?.workers)
            ? { workers: prevSnap.workers }
            : {}),
        };
      }
    }
    if (!isCases && state.selectedRunId && !(finalSnap.runs || []).some((r) => getRunId(r) === state.selectedRunId)) {
      closeRunDetail(state, { restoreFocus: false });
    }
    if (
      state.selectedCaseId &&
      Array.isArray(finalSnap.cases) &&
      !finalSnap.cases.some((c) => getCaseId(c) === state.selectedCaseId)
    ) {
      closeCaseDetail(state, { restoreFocus: false });
    }
  } else if (isFullReplace || contextChanged || !prevSnap || prevSnap.bootstrapOnly === true) {
    if (isFullReplace) {
      resetPagination(state, 'both');
      patchDetailCheckedListVersion(state);
    }
    state.headHasMore = Boolean(nextSnap?.nextCursor);
    state.headCasesHasMore = Boolean(nextSnap?.casesNextCursor);
    if (seq !== null) state.latestSharedMetaSeq = Math.max(state.latestSharedMetaSeq, seq);
    finalSnap = nextSnap;
    if (state.selectedRunId) {
      const stillExists = (nextSnap.runs || []).some((r) => getRunId(r) === state.selectedRunId);
      if (!stillExists) {
        closeRunDetail(state, { restoreFocus: false });
      } else {
        state.slidOutVerified = false;
      }
    }
    if (state.selectedCaseId && !(nextSnap.cases || []).some((c) => getCaseId(c) === state.selectedCaseId)) {
      closeCaseDetail(state, { restoreFocus: false });
    }
  } else {
    state.headHasMore = Boolean(nextSnap?.nextCursor);
    state.headCasesHasMore = Boolean(nextSnap?.casesNextCursor);
    const page1Runs = Array.isArray(nextSnap.runs) ? nextSnap.runs : [];
    const page1ById = new Map(page1Runs.map((r) => [getRunId(r), r]).filter(([id]) => Boolean(id)));
    const page1Cases = Array.isArray(nextSnap.cases) ? nextSnap.cases : [];
    const acceptSharedMeta = seq === null || seq >= state.latestSharedMetaSeq;
    if (acceptSharedMeta && seq !== null) {
      state.latestSharedMetaSeq = seq;
    }
    let nextCasesMerged = page1Cases;
    let nextCasesCursor = nextSnap.casesNextCursor ?? null;
    if (acceptSharedMeta && state.loadedExtraCasePages) {
      const headCasesNewer = seq === null || seq > state.latestLoadMoreCasesSeq;
      if (nextSnap.casesNextCursor || !headCasesNewer) {
        nextCasesMerged = mergePageById(
          mergeCasesPreferNewer(prevSnap.cases, page1Cases),
          prevSnap.cases,
          getCaseId,
        );
        nextCasesCursor = state.extraCasesTailCursor ?? null;
      } else {
        resetPagination(state, 'cases');
        nextCasesMerged = page1Cases;
        nextCasesCursor = null;
      }
    }
    const baseSnap =
      !acceptSharedMeta && prevSnap
        ? {
            ...nextSnap,
            cases: prevSnap.cases,
            casesNextCursor: prevSnap.casesNextCursor ?? null,
            projects: prevSnap.projects,
            workspaces: prevSnap.workspaces,
            workerWarnings: prevSnap.workerWarnings,
            workers: prevSnap.workers,
            ...(Object.hasOwn(prevSnap, 'workersStatus') ? { workersStatus: prevSnap.workersStatus } : {}),
            ...(Object.hasOwn(prevSnap, 'workersRevision') ? { workersRevision: prevSnap.workersRevision } : {}),
          }
        : {
            ...nextSnap,
            cases: nextCasesMerged,
            casesNextCursor: nextCasesCursor,
          };

    if (state.loadedExtraPages) {
      const headIsNewerThanTail = seq === null || seq > state.latestLoadMoreSeq;
      if (nextSnap.nextCursor || !headIsNewerThanTail) {
        const merged = mergePageById(page1Runs, prevSnap.runs, getRunId);
        if (state.selectedRunId) {
          if (page1ById.has(state.selectedRunId)) {
            state.slidOutVerified = false;
          } else if (!merged.some((r) => getRunId(r) === state.selectedRunId)) {
            closeRunDetail(state, { restoreFocus: false });
          }
        }
        finalSnap = {
          ...baseSnap,
          runs: merged,
          nextCursor: state.extraTailCursor ?? null,
        };
      } else {
        resetPagination(state, 'runs');
        if (state.selectedRunId) {
          if (page1ById.has(state.selectedRunId)) {
            state.slidOutVerified = false;
          } else {
            closeRunDetail(state, { restoreFocus: false });
          }
        }
        finalSnap = { ...baseSnap, runs: page1Runs, nextCursor: null };
      }
    } else if (state.selectedRunId) {
      if (page1ById.has(state.selectedRunId)) {
        state.slidOutVerified = false;
        finalSnap = { ...baseSnap, runs: page1Runs };
      } else if (nextSnap.nextCursor) {
        const preserved =
          (prevSnap.runs ?? []).find((r) => getRunId(r) === state.selectedRunId) ??
          (getRunId(state.selectedDetail?.run) === state.selectedRunId ? state.selectedDetail.run : null);
        if (preserved) {
          finalSnap = { ...baseSnap, runs: [...page1Runs, preserved] };
          if (!state.slidOutVerified) {
            state.slidOutVerified = true;
            verifyRunId = state.selectedRunId;
          }
        } else {
          closeRunDetail(state, { restoreFocus: false });
          finalSnap = { ...baseSnap, runs: page1Runs };
        }
      } else {
        closeRunDetail(state, { restoreFocus: false });
        finalSnap = { ...baseSnap, runs: page1Runs };
      }
    } else {
      finalSnap = { ...baseSnap, runs: page1Runs };
    }

    if (state.selectedCaseId) {
      const nextCases = Array.isArray(finalSnap.cases) ? finalSnap.cases : [];
      if (!nextCases.some((c) => getCaseId(c) === state.selectedCaseId)) {
        closeCaseDetail(state, { restoreFocus: false });
      }
    }
  }

  const sig = snapshotSignature(finalSnap);
  if (silentIfUnchanged && state.snapshot !== null && sig === state.snapshotSignature && !contextChanged) {
    state.snapshot = finalSnap;
    return { applied: false, verifyRunId };
  }

  state.snapshot = finalSnap;
  state.snapshotSignature = sig;
  return { applied: true, verifyRunId };
}

export function buildListArgs(state, cursor = undefined, { casesCursor = undefined } = {}) {
  const args = {};
  const conversationPreferred =
    state.scopeFilter === 'conversation' &&
    (!state.hasFullList || Boolean(state.snapshot?.conversationId));
  args.scope = conversationPreferred ? 'conversation' : 'all';
  if (state.projectFilter !== 'all') {
    const workspaces = Array.isArray(state.snapshot?.workspaces) ? state.snapshot.workspaces : [];
    const matchedWs = workspaces.find((ws) => ws && ws.checkoutRoot === state.projectFilter);
    if (matchedWs?.checkoutRoot) {
      args.projectPath = matchedWs.checkoutRoot;
    } else if (isAbsoluteWorkspacePath(state.projectFilter)) {
      args.projectPath = state.projectFilter;
    } else {
      args.projectId = state.projectFilter;
    }
  }
  if (state.adapterFilter !== 'all') args.adapter = state.adapterFilter;
  if (state.threadFilter) args.threadId = state.threadFilter;
  if (cursor) args.cursor = cursor;
  if (casesCursor) args.casesCursor = casesCursor;
  return args;
}

/** 仅当当前展开 Run 的 updatedAt、status、盲审公开态、worktreeState 或 worktreeRetentionItem 变化时才重拉详情。 */
export function needsRunDetailRefresh(state) {
  if (!state.selectedRunId || state.slidOutVerified) return null;
  const cur = (state.snapshot?.runs || []).find((r) => getRunId(r) === state.selectedRunId);
  const prev = state.selectedDetail?.run;
  if (!cur) return null;
  if (
    !prev ||
    cur.updatedAt !== prev.updatedAt ||
    cur.status !== prev.status ||
    Boolean(cur.blindPending) !== Boolean(prev.blindPending) ||
    Boolean(cur.hidden) !== Boolean(prev.hidden) ||
    worktreeObservationKey(cur) !== worktreeObservationKey(prev)
  ) {
    return getRunId(cur);
  }
  return null;
}

/** 仅当当前展开 Case 的关键版本或状态字段变化时才重拉详情。 */
export function needsCaseDetailRefresh(state) {
  if (!state.selectedCaseId) return null;
  const curCase = (state.snapshot?.cases || []).find((c) => getCaseId(c) === state.selectedCaseId);
  const prevCase = state.selectedCaseDetail;
  if (curCase && (!prevCase || hasCaseSummaryChanged(prevCase, curCase))) {
    return getCaseId(curCase);
  }
  return null;
}
