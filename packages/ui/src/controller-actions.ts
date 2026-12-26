// packages/ui/src/controller-actions.ts — 列表刷新、自适应限流、筛选回滚、双游标分页、选中与停止/现场动作派发

import {
  BOARD_TOOL_NAMES,
  type BoardListPayload,
  type BoardSceneResult,
} from '@ovsr/protocol/ui';
import { isRunBlindHiddenWithDetail } from './blind-visibility.ts';
import type {
  BoardControllerContext,
  BoardDetailLoader,
  ParsedToolResponse,
} from './controller-detail.ts';
import { makeUiRequestId } from './formatters.ts';
import { openAuxFileView } from './host-bridge.ts';
import {
  DEFAULT_BOARD_LIST_LIMIT,
  buildBoardListParams,
  compareCaseAuthority,
  getBoardViewSnapshot,
  mergeBoardSnapshot,
  pruneSelectionAfterFilter,
  shouldRefreshSelectedDetail,
  type BoardCaseTab,
  type BoardDrawerKind,
  type BoardFilters,
  type BoardRunTab,
} from './state-store.ts';

export interface BoardActionHandlers {
  refreshList(options?: {
    readonly silent?: boolean;
    readonly preserveErrorBanner?: boolean;
  }): Promise<boolean>;
  updateFilters(patch: Partial<BoardFilters>): Promise<boolean>;
  loadMoreRuns(): Promise<boolean>;
  loadMoreCases(): Promise<boolean>;
  selectRun(runId: string, options?: { readonly fromCaseId?: string }): Promise<void>;
  selectCase(
    caseId: string,
    options?: { readonly preserveTab?: BoardCaseTab | null },
  ): Promise<void>;
  clearSelection(): void;
  stopRun(runId: string): Promise<void>;
  stopCase(caseId: string): Promise<void>;
  openScene(target: { readonly runId: string } | { readonly caseId: string }): Promise<void>;
  openFileView(runId: string, kind: 'report' | 'diff'): Promise<void>;
  toggleShowAllHistory(): void;
  toggleHistoryLane(domKey: string): void;
  setHistoryLaneMode(domKey: string, mode: 'all' | 'recent'): void;
  toggleCaseRuns(caseId: string): void;
  toggleUnknownLoadedOnly(force?: boolean): void;
  setActiveDrawer(drawer: BoardDrawerKind): void;
  setCaseTab(tab: BoardCaseTab): void;
  setRunTab(tab: BoardRunTab): void;
  setNarrowDetailOpen(open: boolean): void;
  goBackNarrow(): void;
  notifyStatus(message: string | null): void;
  dismissBanner(kind: 'error' | 'status'): void;
}

/** 创建列表、筛选、分页、选中、停止与现场动作处理器集合。 */
export function createBoardActionHandlers(
  ctx: BoardControllerContext,
  detailLoader: BoardDetailLoader,
): BoardActionHandlers {
  const { app, state, isDisposed, commitState, callBoardTool } = ctx;

  let inFlightListCount = 0;
  let inFlightListGen = -1;
  let silentCatalogSkipCount = 0;
  const SILENT_CATALOG_SYNC_INTERVAL = 5;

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
        prevParent.blindReviewPending !== nextParent.blindReviewPending ||
        prevParent.blockingBlind.blocked !== nextParent.blockingBlind.blocked ||
        prevParent.blockingBlind.solicitPostId !== nextParent.blockingBlind.solicitPostId)
    ) {
      void detailLoader.loadCaseDetail(caseId, { preserveErrorBanner });
    }
  }

  async function refreshList(
    opts: { readonly silent?: boolean; readonly preserveErrorBanner?: boolean } = {},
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
        state.errorBanner = res.errorMessage ?? '刷新看板列表失败。';
        commitState();
        return false;
      }

      const prevRuns = [...state.runs];
      const prevCases = [...state.cases];
      const wasFilterReset = state.needsTailReset;
      if (wasFilterReset) {
        state.hasLoadedRunTail = false;
        state.hasLoadedCaseTail = false;
        state.nextCursor = null;
        state.casesNextCursor = null;
        state.runPageEpoch += 1;
        state.casePageEpoch += 1;
        state.needsTailReset = false;
      }
      mergeBoardSnapshot(state, res.data, 'refresh');
      if (wasFilterReset) {
        pruneSelectionAfterFilter(state);
      }
      state.committedFilters = { ...state.filters };
      if (!opts.preserveErrorBanner) {
        state.errorBanner = null;
      }
      commitState();

      if (shouldRefreshSelectedDetail(state, prevRuns, prevCases)) {
        if (state.selected?.kind === 'run') {
          void detailLoader.loadRunDetail(state.selected.id);
          refreshSelectedRunParentCaseIfNeeded(
            state.selected.id,
            prevRuns,
            prevCases,
            opts.preserveErrorBanner,
          );
        } else if (state.selected?.kind === 'case') {
          void detailLoader.loadCaseDetail(state.selected.id, {
            preserveErrorBanner: opts.preserveErrorBanner,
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
    if (onlyViewModeChanged) {
      state.committedFilters = { ...state.committedFilters, viewMode: nextFilters.viewMode };
      commitState();
      return true;
    }

    silentCatalogSkipCount = 0;
    const gen = ++state.filterGeneration;
    const seq = ++state.requestSeq;
    state.latestListSeq = seq;
    state.pendingFilterOps += 1;
    state.needsTailReset = true;
    state.loading = true;
    state.errorBanner = null;
    commitState();

    if (!state.hasServerTools) {
      state.pendingFilterOps = Math.max(0, state.pendingFilterOps - 1);
      state.committedFilters = { ...nextFilters };
      state.needsTailReset = false;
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
        // 筛选失败回滚到最近一次已确认成功的筛选条件，避免连续重叠失败回滚到未确认筛选
        state.filters = { ...state.committedFilters };
        state.needsTailReset = false;
        state.errorBanner = `筛选失败，已恢复原条件：${res.errorMessage ?? '未知错误'}`;
        commitState();
        return false;
      }

      // 新筛选成功后重置双侧尾页标记再合并首屏，同时裁剪已脱离结果集的选中项并触发留存选中项增量刷新
      const prevRuns = [...state.runs];
      const prevCases = [...state.cases];
      state.hasLoadedRunTail = false;
      state.hasLoadedCaseTail = false;
      state.nextCursor = null;
      state.casesNextCursor = null;
      state.runPageEpoch += 1;
      state.casePageEpoch += 1;
      state.needsTailReset = false;
      mergeBoardSnapshot(state, res.data, 'refresh');
      pruneSelectionAfterFilter(state);
      state.committedFilters = { ...nextFilters };
      state.errorBanner = null;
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

  async function loadMorePaged(side: 'runs' | 'cases'): Promise<boolean> {
    const isRuns = side === 'runs';
    const cursor = isRuns ? state.nextCursor : state.casesNextCursor;
    const busy = isRuns ? state.loadingMoreRuns : state.loadingMoreCases;
    if (isDisposed() || !state.hasServerTools || busy || state.pendingFilterOps > 0 || !cursor) {
      return false;
    }
    const gen = state.filterGeneration;
    const startEpoch = isRuns ? state.runPageEpoch : state.casePageEpoch;
    const startInstanceId = state.instanceId;
    const startConversationId = state.conversationId;
    if (isRuns) state.loadingMoreRuns = true;
    else state.loadingMoreCases = true;
    commitState();

    const isStillCurrent = (): boolean =>
      gen === state.filterGeneration &&
      (isRuns ? state.runPageEpoch : state.casePageEpoch) === startEpoch &&
      (startInstanceId === null || state.instanceId === startInstanceId) &&
      (startConversationId === null || state.conversationId === startConversationId);

    // 严格单侧传参：runs 仅发 cursor，cases 仅发 casesCursor；遇 TOO_LARGE 自适应降 limit
    const cursorOpts = isRuns ? { cursor } : { casesCursor: cursor };
    const res = await callBoardListWithAdaptiveLimit(state.filters, cursorOpts, isStillCurrent);
    if (isDisposed()) return false;
    if (isRuns) state.loadingMoreRuns = false;
    else state.loadingMoreCases = false;

    if (!isStillCurrent()) {
      commitState();
      return false;
    }
    if (!res.ok || !res.data) {
      state.errorBanner = `${isRuns ? '加载更多运行' : '加载更多协作'}失败：${res.errorMessage ?? '未知错误'}`;
      commitState();
      return false;
    }

    const { applied } = mergeBoardSnapshot(state, res.data, isRuns ? 'more_runs' : 'more_cases');
    if (applied) state.errorBanner = null;
    commitState();
    return applied;
  }

  const loadMoreRuns = (): Promise<boolean> => loadMorePaged('runs');
  const loadMoreCases = (): Promise<boolean> => loadMorePaged('cases');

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
    // Run / Case 单选互斥
    state.selected = { kind: 'run', id: runId };
    state.originCaseId = fromCaseId;
    state.originCaseTab = savedCaseTab;
    state.narrowDetailOpen = true;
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
    state.originCaseId = null;
    state.originCaseTab = null;
    state.narrowDetailOpen = true;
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

  function clearSelection(): void {
    if (isDisposed() || state.selected === null) return;
    state.selected = null;
    state.originCaseId = null;
    state.originCaseTab = null;
    state.narrowDetailOpen = false;
    state.detailError = null;
    commitState();
  }

  async function stopRun(runId: string): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    const res = await callBoardTool<Record<string, unknown>>(BOARD_TOOL_NAMES.stop, {
      requestId: makeUiRequestId('stop-run'),
      runId,
    });
    if (isDisposed()) return;
    if (!res.ok) {
      state.errorBanner = `停止运行失败：${res.errorMessage ?? '未知错误'}`;
      commitState();
      return;
    }
    state.statusBanner = `已提交停止运行：${runId}`;
    state.errorBanner = null;
    commitState();
    await refreshList({ silent: true });
    if (state.selected?.kind === 'run' && state.selected.id === runId) {
      await detailLoader.loadRunDetail(runId);
    }
  }

  function getAuthoritativeCase(caseId: string) {
    const detail = state.caseDetails.get(caseId);
    const listItem = state.cases.find((c) => c.caseId === caseId);
    if (detail && listItem) {
      return compareCaseAuthority(listItem, detail) > 0 ? listItem : detail;
    }
    return detail ?? listItem ?? null;
  }

  async function stopCase(caseId: string): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    let current = getAuthoritativeCase(caseId);

    if (current?.state === 'closed') {
      return;
    }

    // 缺少有效 expectedRevision 时先刷新 Case 详情再发停止
    let revision =
      current && Number.isInteger(current.revision) && current.revision >= 1
        ? current.revision
        : null;
    if (revision === null) {
      await detailLoader.loadCaseDetail(caseId);
      if (isDisposed()) return;
      current = getAuthoritativeCase(caseId);
      if (current?.state === 'closed') return;
      revision =
        current && Number.isInteger(current.revision) && current.revision >= 1
          ? current.revision
          : null;
    }
    if (revision === null) {
      state.errorBanner = '无法获取协作最新版本号，请先刷新后重试停止。';
      commitState();
      return;
    }

    const res = await callBoardTool<Record<string, unknown>>(BOARD_TOOL_NAMES.stop, {
      requestId: makeUiRequestId('stop-case'),
      caseId,
      expectedRevision: revision,
    });
    if (isDisposed()) return;

    if (!res.ok) {
      if (res.errorCode === 'STALE_CONTROL') {
        // 版本过期：刷新列表与详情且保留提示条，绝不自动重发！
        state.errorBanner =
          '协作版本已变化（STALE_CONTROL），已自动刷新状态，请确认后再手动操作。';
        commitState();
        await refreshList({ silent: true, preserveErrorBanner: true });
        await detailLoader.loadCaseDetail(caseId, { preserveErrorBanner: true });
        return;
      }
      state.errorBanner = `停止协作失败：${res.errorMessage ?? '未知错误'}`;
      commitState();
      return;
    }

    state.statusBanner = `已提交停止协作：${caseId}`;
    state.errorBanner = null;
    commitState();
    await refreshList({ silent: true });
    await detailLoader.loadCaseDetail(caseId);
  }

  async function openScene(
    target: { readonly runId: string } | { readonly caseId: string },
  ): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    const res = await callBoardTool<{ readonly scene?: BoardSceneResult }>(
      BOARD_TOOL_NAMES.openScene,
      target,
    );
    if (isDisposed()) return;
    if (!res.ok) {
      state.errorBanner = `打开现场失败：${res.errorMessage ?? '未知错误'}`;
      commitState();
      return;
    }
    const scene = res.data?.scene;
    if (scene) {
      state.statusBanner = scene.opened
        ? `已打开${scene.label}：${scene.copyId}`
        : `无法自动打开${scene.label}，目标位置：${scene.fallback ?? scene.copyId}`;
    } else {
      state.statusBanner = '现场指令已返回。';
    }
    state.errorBanner = null;
    commitState();
  }

  async function openFileView(runId: string, kind: 'report' | 'diff'): Promise<void> {
    if (isDisposed()) return;
    const runObj = state.runDetails.get(runId) ?? state.runs.find((r) => r.runId === runId);
    if (!runObj) return;

    const parentDetail = state.caseDetails.get(runObj.caseId);
    const parentCase = state.cases.find((c) => c.caseId === runObj.caseId) ?? parentDetail;
    // 盲审硬拦截：统一走传递隐藏闭包，盲审隐藏 Run 严禁触发 fileView 或暴露路径
    if (isRunBlindHiddenWithDetail(runObj, parentCase, parentDetail)) {
      return;
    }

    const authorizedPath = kind === 'report' ? runObj.reportPath : runObj.diffPath;
    if (typeof authorizedPath !== 'string' || authorizedPath.trim().length === 0) {
      state.statusBanner = `当前运行暂无已授权的${kind === 'report' ? '报告' : 'Diff'}文件路径。`;
      commitState();
      return;
    }

    const result = await openAuxFileView(app, authorizedPath);
    if (isDisposed()) return;
    if (result.opened) {
      state.statusBanner = `已在侧栏打开${kind === 'report' ? '报告' : 'Diff'}文件：${authorizedPath}`;
      state.errorBanner = null;
    } else {
      state.statusBanner = `${result.reason ?? '无法在侧栏打开文件视图。'} 路径：${authorizedPath}`;
    }
    commitState();
  }

  function toggleShowAllHistory(): void {
    if (isDisposed()) return;
    state.showAllHistory = !state.showAllHistory;
    state.historyLaneOverrides.clear();
    commitState();
  }

  function toggleHistoryLane(domKey: string): void {
    if (isDisposed() || typeof domKey !== 'string' || domKey.length === 0) return;
    const lane = getBoardViewSnapshot(state).lanes.historyLanes.find((l) => l.domKey === domKey);
    const currentMode = lane?.mode ?? state.historyLaneOverrides.get(domKey) ?? 'collapsed';
    const nextMode =
      currentMode === 'collapsed' ? (state.showAllHistory ? 'all' : 'recent') : 'collapsed';
    state.historyLaneOverrides.set(domKey, nextMode);
    commitState();
  }

  function setHistoryLaneMode(domKey: string, mode: 'all' | 'recent'): void {
    if (isDisposed() || typeof domKey !== 'string' || domKey.length === 0) return;
    if (state.historyLaneOverrides.get(domKey) === mode) {
      const lane = getBoardViewSnapshot(state).lanes.historyLanes.find((l) => l.domKey === domKey);
      if (lane?.mode === mode) return;
    }
    state.historyLaneOverrides.set(domKey, mode);
    commitState();
  }

  function toggleCaseRuns(caseId: string): void {
    if (isDisposed() || typeof caseId !== 'string' || caseId.length === 0) return;
    if (state.expandedCaseRunIds.has(caseId)) {
      state.expandedCaseRunIds.delete(caseId);
    } else {
      state.expandedCaseRunIds.add(caseId);
    }
    commitState();
  }

  function toggleUnknownLoadedOnly(force?: boolean): void {
    if (isDisposed()) return;
    const next = typeof force === 'boolean' ? force : !state.unknownLoadedOnly;
    if (next === state.unknownLoadedOnly) return;
    // 严格仅筛选已加载范围：绝不修改 filters.status，绝不遍历历史分页
    state.unknownLoadedOnly = next;
    commitState();
  }

  function setActiveDrawer(drawer: BoardDrawerKind): void {
    if (isDisposed()) return;
    const next: BoardDrawerKind = state.activeDrawer === drawer ? 'none' : drawer;
    if (next === state.activeDrawer) return;
    state.activeDrawer = next;
    commitState();
  }

  function setCaseTab(tab: BoardCaseTab): void {
    if (isDisposed() || state.activeCaseTab === tab) return;
    state.activeCaseTab = tab;
    commitState();
  }

  function setRunTab(tab: BoardRunTab): void {
    if (isDisposed() || state.activeRunTab === tab) return;
    state.activeRunTab = tab;
    commitState();
  }

  function setNarrowDetailOpen(open: boolean): void {
    if (isDisposed() || state.narrowDetailOpen === open) return;
    state.narrowDetailOpen = open;
    commitState();
  }

  function goBackNarrow(): void {
    if (isDisposed()) return;
    if (state.selected?.kind === 'run' && state.originCaseId) {
      const targetCaseId = state.originCaseId;
      const restoreTab = state.originCaseTab;
      void selectCase(targetCaseId, { preserveTab: restoreTab });
      return;
    }
    if (state.narrowDetailOpen) {
      state.narrowDetailOpen = false;
      commitState();
    }
  }

  function notifyStatus(message: string | null): void {
    if (isDisposed()) return;
    state.statusBanner = message;
    commitState();
  }

  function dismissBanner(kind: 'error' | 'status'): void {
    if (isDisposed()) return;
    if (kind === 'error') {
      if (state.errorBanner === null) return;
      state.errorBanner = null;
    } else {
      if (state.statusBanner === null) return;
      state.statusBanner = null;
    }
    commitState();
  }

  return {
    refreshList,
    updateFilters,
    loadMoreRuns,
    loadMoreCases,
    selectRun,
    selectCase,
    clearSelection,
    stopRun,
    stopCase,
    openScene,
    openFileView,
    toggleShowAllHistory,
    toggleHistoryLane,
    setHistoryLaneMode,
    toggleCaseRuns,
    toggleUnknownLoadedOnly,
    setActiveDrawer,
    setCaseTab,
    setRunTab,
    setNarrowDetailOpen,
    goBackNarrow,
    notifyStatus,
    dismissBanner,
  };
}
