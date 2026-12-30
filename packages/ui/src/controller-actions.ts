// packages/ui/src/controller-actions.ts — 列表刷新、自适应限流、筛选回滚、双游标分页与选中编排

import {
  BOARD_TOOL_NAMES,
  type BoardListPayload,
} from '@ovsr/protocol/ui';
import { hasCaseBlindVisibilityChanged } from './blind-visibility.ts';
import type {
  BoardControllerContext,
  BoardDetailLoader,
  ParsedToolResponse,
} from './controller-detail.ts';
import {
  createBoardControlAndViewHandlers,
  formatStructuredBoardError,
  type BoardControlAndViewHandlers,
} from './controller-ui-actions.ts';
import {
  computeHistoryLoadDelta,
  hasMoreHistoryForView,
} from './history-pager.ts';
import { lookupUiControlReasonLabel } from './reason-labels.ts';
import { captureRequestContext } from './request-guard.ts';
import {
  DEFAULT_BOARD_LIST_LIMIT,
  buildBoardListParams,
  deriveBoardLanes,
  mergeBoardSnapshot,
  pruneSelectionAfterFilter,
  resetBoardTailPagination,
  setBoardErrorBanner,
  shouldRefreshSelectedDetail,
  type BoardCaseTab,
  type BoardFilters,
} from './state-store.ts';

export interface BoardActionHandlers extends BoardControlAndViewHandlers {
  refreshList(options?: {
    readonly silent?: boolean;
    readonly preserveErrorBanner?: boolean;
  }): Promise<boolean>;
  updateFilters(patch: Partial<BoardFilters>): Promise<boolean>;
  loadMoreHistory(): Promise<boolean>;
  loadMoreRuns(): Promise<boolean>;
  loadMoreCases(): Promise<boolean>;
  selectRun(
    runId: string,
    options?: { readonly fromCaseId?: string; readonly fromCaseTab?: BoardCaseTab | null },
  ): Promise<void>;
  selectCase(
    caseId: string,
    options?: { readonly preserveTab?: BoardCaseTab | null },
  ): Promise<void>;
}

/** 创建列表、筛选、分页、选中与控制/视图动作处理器集合。 */
export function createBoardActionHandlers(
  ctx: BoardControllerContext,
  detailLoader: BoardDetailLoader,
): BoardActionHandlers {
  const { state, isDisposed, commitState, callBoardTool } = ctx;

  let inFlightListCount = 0;
  let inFlightListGen = -1;
  let silentCatalogSkipCount = 0;
  let activeRunPageToken: object | null = null;
  let activeCasePageToken: object | null = null;
  const SILENT_CATALOG_SYNC_INTERVAL = 5;

  function clearInFlightPaginationTokens(): void {
    activeRunPageToken = null;
    activeCasePageToken = null;
    state.loadingMoreRuns = false;
    state.loadingMoreCases = false;
  }

  function deriveCurrentLanesSnapshot() {
    return deriveBoardLanes({
      runs: state.runs,
      cases: state.cases,
      filters: state.filters,
      selected: state.selected,
      detailAnchorKey: state.detailAnchorKey,
      conversationId: state.conversationId,
      showAllHistory: state.showAllHistory,
      unknownLoadedOnly: state.unknownLoadedOnly,
      historyLaneOverrides: state.historyLaneOverrides,
      expandedCaseRunIds: state.expandedCaseRunIds,
      caseDetails: state.caseDetails,
    });
  }

  /**
   * 调用 overseer_board_list 并在触发 512 KiB TOO_LARGE 门禁时自适应折半降低 limit 重试（30 -> 15 -> 7 -> 3 -> 1），
   * 成功后记住可安全通过预算的 boardListLimit，避免后续轮询与翻页持续撞墙。
   */
  async function callBoardListWithAdaptiveLimit(
    filters: BoardFilters,
    listOpts: {
      readonly cursor?: string | null;
      readonly casesCursor?: string | null;
      readonly includeCatalog?: boolean;
    } = {},
    isStillCurrent?: () => boolean,
  ): Promise<ParsedToolResponse<BoardListPayload>> {
    let limit = Math.max(1, Math.min(50, state.boardListLimit));
    let explicitLimit = limit < DEFAULT_BOARD_LIST_LIMIT;

    while (true) {
      const params = buildBoardListParams(filters, {
        ...listOpts,
        ...(explicitLimit ? { limit } : {}),
      });
      const res = await callBoardTool<BoardListPayload>(BOARD_TOOL_NAMES.list, params);
      if (isDisposed() || (isStillCurrent && !isStillCurrent())) {
        return res;
      }
      if (res.ok) {
        state.boardListLimit = limit;
        return res;
      }
      if (res.errorCode === 'TOO_LARGE' && limit > 1) {
        limit = Math.max(1, Math.floor(limit / 2));
        explicitLimit = true;
        continue;
      }
      return res;
    }
  }

  function refreshSelectedRunParentCaseIfNeeded(
    runId: string,
    prevRuns: readonly {
      readonly runId: string;
      readonly caseId: string;
      readonly status: string;
      readonly hidden?: boolean;
      readonly blindPending?: boolean;
      readonly visibilityReason?: string | null;
    }[],
    prevCases: readonly {
      readonly caseId: string;
      readonly revision: number;
      readonly segment: number;
      readonly blindReviewPending: boolean;
      readonly blockingBlind: {
        readonly blocked: boolean;
        readonly state: string | null;
        readonly solicitPostId: number | null;
      };
    }[],
    preserveErrorBanner?: boolean,
  ): void {
    const runObj = state.runDetails.get(runId) ?? state.runs.find((r) => r.runId === runId);
    if (!runObj) return;
    const caseId = runObj.caseId;
    if (state.staleCaseDetailIds.has(caseId)) {
      void detailLoader.loadCaseDetail(caseId, { preserveErrorBanner });
      return;
    }
    if (!state.caseDetails.has(caseId)) return;

    const prevRun = prevRuns.find((r) => r.runId === runId);
    const nextRun = state.runs.find((r) => r.runId === runId);
    const runVisibilityChanged =
      prevRun !== undefined &&
      nextRun !== undefined &&
      (prevRun.hidden !== nextRun.hidden ||
        prevRun.blindPending !== nextRun.blindPending ||
        prevRun.visibilityReason !== nextRun.visibilityReason ||
        prevRun.status !== nextRun.status);
    if (runVisibilityChanged) {
      void detailLoader.loadCaseDetail(caseId, { preserveErrorBanner });
      return;
    }

    const prevParent = prevCases.find((c) => c.caseId === caseId);
    const nextParent = state.cases.find((c) => c.caseId === caseId);
    if (
      prevParent &&
      nextParent &&
      (prevParent.revision !== nextParent.revision ||
        prevParent.segment !== nextParent.segment ||
        hasCaseBlindVisibilityChanged(prevParent, nextParent))
    ) {
      void detailLoader.loadCaseDetail(caseId, { preserveErrorBanner });
    }
  }

  async function refreshList(
    opts: {
      readonly silent?: boolean;
      readonly preserveErrorBanner?: boolean;
      readonly markTailRecoveryOnFailure?: boolean;
    } = {},
  ): Promise<boolean> {
    if (isDisposed() || !state.hasServerTools) return false;
    // 同代列表刷新或筛选变更在途时，静默 3s 轮询主动礼让，杜绝慢响应被轮询持续淘汰
    if (
      opts.silent &&
      (state.pendingFilterOps > 0 ||
        (inFlightListCount > 0 && inFlightListGen === state.filterGeneration))
    ) {
      return false;
    }
    const seq = ++state.requestSeq;
    state.latestListSeq = seq;
    const gen = state.filterGeneration;
    const targetFilters: BoardFilters = { ...state.filters };

    if (!opts.silent) {
      state.pollBackoffResetSeq += 1;
      state.loading = true;
      state.lastHistoryLoadFeedback = null;
      commitState();
    }

    // 首屏拉取、手动刷新、抽屉打开态或每 5 次静默轮询同步一次完整目录；其余抽屉关闭时的静默轮询跳过目录探测
    let includeCatalogOpt: boolean | undefined;
    if (!opts.silent || !state.fullListReceived || state.activeDrawer !== 'none') {
      silentCatalogSkipCount = 0;
      includeCatalogOpt = undefined;
    } else {
      silentCatalogSkipCount += 1;
      if (silentCatalogSkipCount >= SILENT_CATALOG_SYNC_INTERVAL) {
        silentCatalogSkipCount = 0;
        includeCatalogOpt = undefined;
      } else {
        includeCatalogOpt = false;
      }
    }

    inFlightListCount += 1;
    inFlightListGen = gen;
    try {
      const res = await callBoardListWithAdaptiveLimit(
        targetFilters,
        includeCatalogOpt === false ? { includeCatalog: false } : {},
        () => gen === state.filterGeneration && seq === state.latestListSeq,
      );
      if (isDisposed()) return false;
      if (gen !== state.filterGeneration || seq !== state.latestListSeq) {
        return false;
      }

      state.loading = false;
      if (!res.ok || !res.data) {
        if (state.needsTailReset) {
          state.filters = { ...state.committedFilters };
          state.needsTailReset = false;
        }
        if (opts.markTailRecoveryOnFailure || state.tailRecoveryState === 'recovering') {
          state.tailRecoveryState = 'failed';
        }
        if (!(opts.silent && state.errorBannerSticky)) {
          setBoardErrorBanner(state, !res.ok ? res.errorMessage : '刷新看板列表失败。');
        }
        commitState();
        return false;
      }

      const prevRuns = [...state.runs];
      const prevCases = [...state.cases];
      const wasFilterReset = state.needsTailReset;
      if (wasFilterReset) {
        clearInFlightPaginationTokens();
        resetBoardTailPagination(state);
        state.lastHistoryLoadFeedback = null;
        state.needsTailReset = false;
      }
      const { contextChanged } = mergeBoardSnapshot(state, res.data, 'refresh');
      if (contextChanged) {
        clearInFlightPaginationTokens();
      }
      state.tailRecoveryState = 'idle';
      if (wasFilterReset) {
        pruneSelectionAfterFilter(state);
      }
      state.committedFilters = { ...state.filters };
      const keepStickyBanner = Boolean(opts.silent && state.errorBannerSticky);
      const preserveBanner = Boolean(opts.preserveErrorBanner || keepStickyBanner);
      if (!preserveBanner) {
        setBoardErrorBanner(state, null);
      }
      commitState();

      // 静默轮询触发的关联详情刷新须独立于列表提交瞬间的粘滞态：在途期间若产生 write_uncertain，迟到详情成功/失败均不得覆盖核实指引
      const detailPreserveBanner = Boolean(opts.preserveErrorBanner || opts.silent);
      if (shouldRefreshSelectedDetail(state, prevRuns, prevCases)) {
        if (state.selected?.kind === 'run') {
          void detailLoader.loadRunDetail(state.selected.id, {
            preserveErrorBanner: detailPreserveBanner,
          });
          refreshSelectedRunParentCaseIfNeeded(
            state.selected.id,
            prevRuns,
            prevCases,
            detailPreserveBanner,
          );
        } else if (state.selected?.kind === 'case') {
          void detailLoader.loadCaseDetail(state.selected.id, {
            preserveErrorBanner: detailPreserveBanner,
            silent: Boolean(opts.silent),
          });
        }
      }
      return true;
    } finally {
      inFlightListCount = Math.max(0, inFlightListCount - 1);
    }
  }

  async function updateFilters(patch: Partial<BoardFilters>): Promise<boolean> {
    if (isDisposed()) return false;
    const prevFilters: BoardFilters = { ...state.filters };
    const nextFilters: BoardFilters = { ...state.filters, ...patch };

    // 仅视图模式切换（mixed <-> cases）属于本地展示切换，不丢弃分页也不发请求
    const onlyViewModeChanged =
      prevFilters.scope === nextFilters.scope &&
      prevFilters.projectId === nextFilters.projectId &&
      prevFilters.adapter === nextFilters.adapter &&
      prevFilters.status === nextFilters.status &&
      prevFilters.threadId === nextFilters.threadId &&
      prevFilters.viewMode !== nextFilters.viewMode;

    state.filters = nextFilters;
    state.pollBackoffResetSeq += 1;
    state.lastHistoryLoadFeedback = null;
    if (onlyViewModeChanged) {
      state.committedFilters = { ...state.committedFilters, viewMode: nextFilters.viewMode };
      commitState();
      return true;
    }

    clearInFlightPaginationTokens();
    silentCatalogSkipCount = 0;
    const gen = ++state.filterGeneration;
    const seq = ++state.requestSeq;
    state.latestListSeq = seq;
    state.pendingFilterOps += 1;
    state.needsTailReset = true;
    state.loading = true;
    setBoardErrorBanner(state, null);
    commitState();

    if (!state.hasServerTools) {
      state.pendingFilterOps = Math.max(0, state.pendingFilterOps - 1);
      state.committedFilters = { ...nextFilters };
      state.needsTailReset = false;
      state.tailRecoveryState = 'idle';
      state.loading = false;
      commitState();
      return true;
    }

    try {
      const res = await callBoardListWithAdaptiveLimit(
        nextFilters,
        {},
        () => gen === state.filterGeneration && seq === state.latestListSeq,
      );
      if (isDisposed()) return false;
      if (gen !== state.filterGeneration || seq !== state.latestListSeq) {
        return false;
      }

      state.loading = false;
      if (!res.ok || !res.data) {
        // 筛选失败回滚到最近一次已确认成功的筛选条件，避免连续重叠失败回滚到未确认筛选；同时保留游标恢复失败态（若恢复中遭中断则落为失败以便重试）
        state.filters = { ...state.committedFilters };
        state.needsTailReset = false;
        if (state.tailRecoveryState === 'recovering') {
          state.tailRecoveryState = 'failed';
        }
        setBoardErrorBanner(
          state,
          `筛选失败，已恢复原条件：${!res.ok ? res.errorMessage : '未知错误'}`,
        );
        commitState();
        return false;
      }

      // 新筛选成功后重置双侧尾页标记再合并首屏，同时裁剪已脱离结果集的选中项并触发留存选中项增量刷新
      const prevRuns = [...state.runs];
      const prevCases = [...state.cases];
      clearInFlightPaginationTokens();
      resetBoardTailPagination(state);
      state.tailRecoveryState = 'idle';
      state.needsTailReset = false;
      mergeBoardSnapshot(state, res.data, 'refresh');
      pruneSelectionAfterFilter(state);
      state.committedFilters = { ...nextFilters };
      setBoardErrorBanner(state, null);
      commitState();

      if (shouldRefreshSelectedDetail(state, prevRuns, prevCases)) {
        if (state.selected?.kind === 'run') {
          void detailLoader.loadRunDetail(state.selected.id);
          refreshSelectedRunParentCaseIfNeeded(state.selected.id, prevRuns, prevCases);
        } else if (state.selected?.kind === 'case') {
          void detailLoader.loadCaseDetail(state.selected.id);
        }
      }
      return true;
    } finally {
      state.pendingFilterOps = Math.max(0, state.pendingFilterOps - 1);
    }
  }

  async function executePagedLoad(
    mode: 'more_runs' | 'more_cases' | 'more_both',
    opts: { readonly emitFeedback: boolean; readonly actionLabel: string },
  ): Promise<boolean> {
    const advancesRuns = mode === 'more_runs' || mode === 'more_both';
    const advancesCases = mode === 'more_cases' || mode === 'more_both';
    const runCursor = advancesRuns ? state.nextCursor : null;
    const caseCursor = advancesCases ? state.casesNextCursor : null;
    if (
      isDisposed() ||
      !state.hasServerTools ||
      state.loading ||
      state.loadingMoreRuns ||
      state.loadingMoreCases ||
      state.pendingFilterOps > 0 ||
      (advancesRuns && !runCursor) ||
      (advancesCases && !caseCursor)
    ) {
      return false;
    }
    const reqCtx = captureRequestContext(state, isDisposed);
    const startViewMode = state.filters.viewMode;
    const startUnknownOnly = state.unknownLoadedOnly;
    const guardSide = mode === 'more_both' ? 'both' : mode === 'more_runs' ? 'runs' : 'cases';
    const runToken = advancesRuns ? {} : null;
    const caseToken = advancesCases ? {} : null;
    if (runToken) {
      activeRunPageToken = runToken;
      state.loadingMoreRuns = true;
    }
    if (caseToken) {
      activeCasePageToken = caseToken;
      state.loadingMoreCases = true;
    }
    commitState();

    const releaseTokens = (): void => {
      if (runToken && activeRunPageToken === runToken) {
        activeRunPageToken = null;
        state.loadingMoreRuns = false;
      }
      if (caseToken && activeCasePageToken === caseToken) {
        activeCasePageToken = null;
        state.loadingMoreCases = false;
      }
    };

    const isStillCurrent = (): boolean => reqCtx.isPageValid(guardSide);

    // 按请求模式精准传参并关闭翻页目录探活；单侧模式仅发对应游标，双侧模式单次联发；遇 TOO_LARGE 自适应降 limit
    const cursorOpts = {
      ...(runCursor ? { cursor: runCursor } : {}),
      ...(caseCursor ? { casesCursor: caseCursor } : {}),
      includeCatalog: false,
    };
    const res = await callBoardListWithAdaptiveLimit(state.filters, cursorOpts, isStillCurrent);
    if (isDisposed()) return false;
    releaseTokens();

    if (!isStillCurrent()) {
      commitState();
      return false;
    }
    if (!res.ok || !res.data) {
      if (!res.ok && res.error?.reason === 'stale_cursor') {
        state.lastHistoryLoadFeedback = null;
        state.tailRecoveryState = 'recovering';
        if (mode === 'more_both') {
          resetBoardTailPagination(state);
        } else if (advancesRuns) {
          state.nextCursor = null;
          state.hasLoadedRunTail = false;
          state.runPageEpoch += 1;
        } else {
          state.casesNextCursor = null;
          state.hasLoadedCaseTail = false;
          state.casePageEpoch += 1;
        }
        const reasonLabel =
          lookupUiControlReasonLabel('stale_cursor') ?? '分页游标已失效，请刷新列表';
        setBoardErrorBanner(
          state,
          `${opts.actionLabel}失败（STALE_CONTROL）：${reasonLabel}，正在刷新首屏。`,
        );
        commitState();
        await refreshList({ preserveErrorBanner: true, markTailRecoveryOnFailure: true });
        return false;
      }
      setBoardErrorBanner(
        state,
        !res.ok
          ? formatStructuredBoardError(opts.actionLabel, res)
          : `${opts.actionLabel}失败：未知错误`,
      );
      commitState();
      return false;
    }

    const canEmitFeedback =
      opts.emitFeedback &&
      state.filters.viewMode === startViewMode &&
      state.unknownLoadedOnly === startUnknownOnly;
    const beforeRunCount = state.runs.length;
    const beforeCaseCount = state.cases.length;
    const beforeLanes = canEmitFeedback ? deriveCurrentLanesSnapshot() : null;

    const { applied } = mergeBoardSnapshot(state, res.data, mode);
    if (applied) {
      state.tailRecoveryState = 'idle';
      setBoardErrorBanner(state, null);
      if (beforeLanes) {
        const afterLanes = deriveCurrentLanesSnapshot();
        const addedRuns = advancesRuns ? Math.max(0, state.runs.length - beforeRunCount) : 0;
        const addedCases = advancesCases ? Math.max(0, state.cases.length - beforeCaseCount) : 0;
        const hasMoreAfter = hasMoreHistoryForView(
          state.filters.viewMode,
          state.nextCursor,
          state.casesNextCursor,
        );
        state.historyLoadBatchSeq += 1;
        state.lastHistoryLoadFeedback = computeHistoryLoadDelta(
          beforeLanes,
          afterLanes,
          addedRuns + addedCases,
          state.historyLoadBatchSeq,
          !hasMoreAfter,
        );
      }
    }
    commitState();
    return applied;
  }

  async function loadMoreHistory(): Promise<boolean> {
    if (isDisposed() || state.unknownLoadedOnly) return false;
    const mode = state.filters.viewMode;
    const hasRuns = Boolean(state.nextCursor);
    const hasCases = Boolean(state.casesNextCursor);
    if (mode === 'runs') {
      return hasRuns
        ? executePagedLoad('more_runs', { emitFeedback: true, actionLabel: '加载更多记录' })
        : false;
    }
    if (mode === 'cases') {
      return hasCases
        ? executePagedLoad('more_cases', { emitFeedback: true, actionLabel: '加载更多记录' })
        : false;
    }
    if (hasRuns && hasCases) {
      return executePagedLoad('more_both', { emitFeedback: true, actionLabel: '加载更多记录' });
    }
    if (hasRuns) {
      return executePagedLoad('more_runs', { emitFeedback: true, actionLabel: '加载更多记录' });
    }
    if (hasCases) {
      return executePagedLoad('more_cases', { emitFeedback: true, actionLabel: '加载更多记录' });
    }
    return false;
  }

  const loadMoreRuns = (): Promise<boolean> =>
    executePagedLoad('more_runs', { emitFeedback: false, actionLabel: '加载更多运行' });
  const loadMoreCases = (): Promise<boolean> =>
    executePagedLoad('more_cases', { emitFeedback: false, actionLabel: '加载更多协作' });

  async function selectRun(
    runId: string,
    opts?: { readonly fromCaseId?: string; readonly fromCaseTab?: BoardCaseTab | null },
  ): Promise<void> {
    if (isDisposed()) return;
    const isDifferentRun = state.selected?.kind !== 'run' || state.selected.id !== runId;
    const fromCaseId = opts?.fromCaseId ?? null;
    // 从 Case 钻入子 Run 或重试时保留原 activeCaseTab，供「返回所属协作」完整恢复
    const savedCaseTab =
      opts?.fromCaseTab !== undefined
        ? opts.fromCaseTab
        : fromCaseId
          ? state.activeCaseTab
          : null;
    // Run / Case 单选互斥；从 Case 钻入子 Run 时保持锚点停留在原 Case 卡，防止 Popover 跳动
    state.selected = { kind: 'run', id: runId };
    state.detailAnchorKey = fromCaseId
      ? (state.detailAnchorKey ?? `case:${fromCaseId}`)
      : `run:${runId}`;
    state.originCaseId = fromCaseId;
    state.originCaseTab = savedCaseTab;
    state.detailError = null;
    if (isDifferentRun) {
      state.activeRunTab = 'overview';
    }
    state.statusBanner = null;
    commitState();
    const knownRun = state.runDetails.get(runId) ?? state.runs.find((r) => r.runId === runId);
    const staleCaseIdBefore =
      knownRun && state.staleCaseDetailIds.has(knownRun.caseId) ? knownRun.caseId : null;
    if (staleCaseIdBefore) {
      await Promise.all([
        detailLoader.loadRunDetail(runId),
        detailLoader.loadCaseDetail(staleCaseIdBefore),
      ]);
      return;
    }
    await detailLoader.loadRunDetail(runId);
    if (isDisposed()) return;
    const resolvedRun = state.runDetails.get(runId) ?? state.runs.find((r) => r.runId === runId);
    if (resolvedRun && state.staleCaseDetailIds.has(resolvedRun.caseId)) {
      await detailLoader.loadCaseDetail(resolvedRun.caseId);
    }
  }

  async function selectCase(
    caseId: string,
    opts?: { readonly preserveTab?: BoardCaseTab | null },
  ): Promise<void> {
    if (isDisposed()) return;
    const isDifferentCase = state.selected?.kind !== 'case' || state.selected.id !== caseId;
    // Run / Case 单选互斥
    state.selected = { kind: 'case', id: caseId };
    state.detailAnchorKey = `case:${caseId}`;
    state.originCaseId = null;
    state.originCaseTab = null;
    state.detailError = null;
    if (opts?.preserveTab) {
      state.activeCaseTab = opts.preserveTab;
    } else if (isDifferentCase) {
      state.activeCaseTab = 'overview';
    }
    state.statusBanner = null;
    commitState();
    await detailLoader.loadCaseDetail(caseId);
  }

  const controlAndView = createBoardControlAndViewHandlers(ctx, detailLoader, {
    refreshList,
    selectCase,
  });

  return {
    refreshList,
    updateFilters,
    loadMoreHistory,
    loadMoreRuns,
    loadMoreCases,
    selectRun,
    selectCase,
    ...controlAndView,
  };
}
