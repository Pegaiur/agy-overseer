// packages/ui/src/controller.ts — 异步看板工具调度、请求竞态隔离、双游标分页、32KiB 产物切片与停止控制

import {
  BOARD_TOOL_NAMES,
  type BoardArtifactSlice,
  type BoardCaseDetailProjection,
  type BoardListPayload,
  type BoardRunDetailProjection,
  type BoardSceneResult,
} from '@ovsr/protocol/ui';
import { z } from 'zod';
import {
  isRunBlindHidden,
  makeUiRequestId,
  type McpAppLike,
  type McpToolResultLike,
} from './primitives.ts';
import {
  DEFAULT_BOARD_LIST_LIMIT,
  applyArtifactSliceToBuffer,
  artifactBufferKey,
  buildBoardListParams,
  compareCaseAuthority,
  isRunDetailStale,
  mergeBoardSnapshot,
  mergeCaseDetailProjection,
  mergeCaseProjection,
  mergePostsAscending,
  pruneSelectionAfterFilter,
  shouldRefreshSelectedDetail,
  type BoardFilters,
  type BoardState,
} from './state-store.ts';

export const ARTIFACT_SLICE_LIMIT_BYTES = 32 * 1024; // 32 KiB 固定切片大小
const CASE_DETAIL_POST_PAGE_LIMIT = 500;
const CASE_DETAIL_MAX_POST_PAGES = 10;

const toolEnvelopeSchema = z.object({
  ok: z.boolean(),
  data: z.unknown().optional(),
  error: z
    .object({
      code: z.string().optional(),
      message: z.string().optional(),
      reason: z.string().optional(),
    })
    .passthrough()
    .optional(),
});

export interface ParsedToolResponse<T> {
  readonly ok: boolean;
  readonly data?: T;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export function parseStructuredToolResult<T>(
  raw: McpToolResultLike | null | undefined,
): ParsedToolResponse<T> {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errorCode: 'INVALID_RESPONSE', errorMessage: '工具未返回有效响应。' };
  }
  const sc = raw.structuredContent;
  if (sc && typeof sc === 'object') {
    const parsed = toolEnvelopeSchema.safeParse(sc);
    if (parsed.success) {
      if (parsed.data.ok && !raw.isError) {
        return { ok: true, data: parsed.data.data as T };
      }
      return {
        ok: false,
        errorCode: parsed.data.error?.code ?? 'TOOL_ERROR',
        errorMessage: parsed.data.error?.message ?? '工具调用失败。',
      };
    }
  }
  if (raw.isError) {
    const firstText = raw.content?.find((c) => typeof c['text'] === 'string')?.['text'];
    return {
      ok: false,
      errorCode: 'TOOL_ERROR',
      errorMessage: typeof firstText === 'string' ? firstText : '工具返回错误。',
    };
  }
  return { ok: false, errorCode: 'INVALID_RESPONSE', errorMessage: '响应缺少 structuredContent。' };
}

export interface BoardControllerOptions {
  readonly app: McpAppLike;
  readonly state: BoardState;
  readonly onRender: () => void;
  readonly isDisposed: () => boolean;
}

export interface BoardController {
  handleBootstrapResult(result: McpToolResultLike): void;
  refreshList(options?: { readonly silent?: boolean; readonly preserveErrorBanner?: boolean }): Promise<boolean>;
  updateFilters(patch: Partial<BoardFilters>): Promise<boolean>;
  loadMoreRuns(): Promise<boolean>;
  loadMoreCases(): Promise<boolean>;
  selectRun(runId: string): Promise<void>;
  selectCase(caseId: string): Promise<void>;
  clearSelection(): void;
  loadArtifactSlice(runId: string, kind: 'report' | 'diff', reset?: boolean): Promise<void>;
  stopRun(runId: string): Promise<void>;
  stopCase(caseId: string): Promise<void>;
  openScene(target: { readonly runId: string } | { readonly caseId: string }): Promise<void>;
  toggleShowAllHistory(): void;
  requestAuxPane(): Promise<void>;
}

export function createBoardController(options: BoardControllerOptions): BoardController {
  const { app, state, onRender, isDisposed } = options;

  let detailReqSeq = 0;
  let inFlightListCount = 0;
  let inFlightListGen = -1;
  const runDetailSeqById = new Map<string, number>();
  const caseDetailSeqById = new Map<string, number>();

  async function callBoardTool<T>(
    toolName: (typeof BOARD_TOOL_NAMES)[keyof typeof BOARD_TOOL_NAMES],
    args: Readonly<Record<string, unknown>>,
  ): Promise<ParsedToolResponse<T>> {
    if (typeof app.callServerTool !== 'function') {
      return { ok: false, errorCode: 'UNSUPPORTED', errorMessage: '当前宿主不支持工具调用。' };
    }
    try {
      const raw = await app.callServerTool({ name: toolName, arguments: args });
      return parseStructuredToolResult<T>(raw);
    } catch (err) {
      return {
        ok: false,
        errorCode: 'CALL_FAILED',
        errorMessage: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 调用 overseer_board_list 并在触发 512 KiB TOO_LARGE 门禁时自适应折半降低 limit 重试（30 -> 15 -> 7 -> 3 -> 1），
   * 成功后记住可安全通过预算的 boardListLimit，避免后续轮询与翻页持续撞墙。
   */
  async function callBoardListWithAdaptiveLimit(
    filters: BoardFilters,
    cursorOpts: { readonly cursor?: string | null; readonly casesCursor?: string | null } = {},
    isStillCurrent?: () => boolean,
  ): Promise<ParsedToolResponse<BoardListPayload>> {
    let limit = Math.max(1, Math.min(50, state.boardListLimit));
    let explicitLimit = limit < DEFAULT_BOARD_LIST_LIMIT;

    while (true) {
      const params = buildBoardListParams(filters, {
        ...cursorOpts,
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

  async function loadRunDetail(runId: string): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    const seq = ++detailReqSeq;
    runDetailSeqById.set(runId, seq);
    const startFilterGen = state.filterGeneration;
    const startInstanceId = state.instanceId;
    const startConversationId = state.conversationId;

    const res = await callBoardTool<BoardRunDetailProjection>(BOARD_TOOL_NAMES.detail, { runId });
    if (isDisposed() || startFilterGen !== state.filterGeneration) return;
    if (
      (startInstanceId !== null && state.instanceId !== startInstanceId) ||
      (startConversationId !== null && state.conversationId !== startConversationId)
    ) {
      return;
    }
    if (runDetailSeqById.get(runId) !== seq) {
      return;
    }

    if (res.ok && res.data) {
      const existing = state.runDetails.get(runId);
      const listRun = state.runs.find((r) => r.runId === runId);
      if (isRunDetailStale(res.data, existing, listRun)) return;
      state.runDetails.set(runId, res.data);
      state.errorBanner = null;
      onRender();
    } else if (seq === detailReqSeq && res.errorMessage) {
      state.errorBanner = `加载运行详情失败：${res.errorMessage}`;
      onRender();
    }
  }

  async function callCaseDetailPageWithShrink(
    caseId: string,
    afterPostId: number | undefined,
    initialLimit: number,
    isContextValid: () => boolean,
  ): Promise<{ readonly res: ParsedToolResponse<BoardCaseDetailProjection>; readonly usedLimit: number }> {
    let limit = Math.max(1, Math.min(CASE_DETAIL_POST_PAGE_LIMIT, initialLimit));
    while (true) {
      const args: Record<string, unknown> =
        afterPostId !== undefined ? { caseId, afterPostId, limit } : { caseId, limit };
      const res = await callBoardTool<BoardCaseDetailProjection>(BOARD_TOOL_NAMES.detail, args);
      if (!isContextValid()) return { res, usedLimit: limit };
      if (res.ok || res.errorCode !== 'TOO_LARGE' || limit <= 1) {
        return { res, usedLimit: limit };
      }
      limit = limit > 100 ? 100 : limit > 30 ? 30 : Math.max(1, Math.floor(limit / 2));
    }
  }

  async function loadCaseDetail(
    caseId: string,
    opts: { readonly preserveErrorBanner?: boolean } = {},
  ): Promise<BoardCaseDetailProjection | null> {
    if (isDisposed() || !state.hasServerTools) return null;
    const seq = ++detailReqSeq;
    caseDetailSeqById.set(caseId, seq);
    const startFilterGen = state.filterGeneration;
    const startInstanceId = state.instanceId;
    const startConversationId = state.conversationId;

    const isContextValid = (): boolean =>
      !isDisposed() &&
      startFilterGen === state.filterGeneration &&
      caseDetailSeqById.get(caseId) === seq &&
      (startInstanceId === null || state.instanceId === startInstanceId) &&
      (startConversationId === null || state.conversationId === startConversationId);

    // 1. 首屏拉取（遇 TOO_LARGE 自适应降档直至 1）
    const first = await callCaseDetailPageWithShrink(caseId, undefined, CASE_DETAIL_POST_PAGE_LIMIT, isContextValid);
    if (!isContextValid()) return null;
    if (!first.res.ok || !first.res.data) {
      if (seq === detailReqSeq && first.res.errorMessage) {
        state.errorBanner = `加载协作详情失败：${first.res.errorMessage}`;
        onRender();
      }
      return null;
    }

    // 2. 满页续拉（续页同样遇 TOO_LARGE 自适应缩页；未确认达末页记 postsIncomplete 防止旧提问冒充最新）
    let assembledDetail: BoardCaseDetailProjection = first.res.data;
    let curLimit = first.usedLimit;
    let lastPageCount = assembledDetail.posts.length;
    let pagesFetched = 1;
    let postsIncomplete = false;
    let incompleteMsg: string | null = null;

    while (lastPageCount >= curLimit && assembledDetail.posts.length > 0) {
      if (pagesFetched >= CASE_DETAIL_MAX_POST_PAGES) {
        postsIncomplete = true;
        incompleteMsg = '协作帖子超过单次加载页上限，未确认到达末页。';
        break;
      }
      const lastPostId = assembledDetail.posts[assembledDetail.posts.length - 1]!.id;
      const next = await callCaseDetailPageWithShrink(caseId, lastPostId, curLimit, isContextValid);
      if (!isContextValid()) return null;
      if (!next.res.ok || !next.res.data) {
        postsIncomplete = true;
        incompleteMsg = next.res.errorMessage ?? '续页加载失败';
        break;
      }
      curLimit = next.usedLimit;
      const nextPosts = next.res.data.posts;
      lastPageCount = nextPosts.length;
      pagesFetched += 1;
      if (nextPosts.length === 0) break;
      assembledDetail = {
        ...next.res.data,
        posts: mergePostsAscending(assembledDetail.posts, nextPosts),
      };
    }

    const listCase = state.cases.find((c) => c.caseId === caseId);
    const cached = state.caseDetails.get(caseId);
    if (
      (listCase && compareCaseAuthority(listCase, assembledDetail) > 0) ||
      (cached && compareCaseAuthority(cached, assembledDetail) > 0)
    ) {
      if (listCase && cached && compareCaseAuthority(listCase, cached) > 0) {
        state.caseDetails.set(caseId, mergeCaseDetailProjection(cached, assembledDetail, listCase));
        onRender();
      }
      return state.caseDetails.get(caseId) ?? null;
    }

    const merged = mergeCaseDetailProjection(cached, assembledDetail, listCase);
    state.caseDetails.set(caseId, merged);
    if (postsIncomplete) {
      state.incompleteCaseDetailIds.add(caseId);
    } else {
      state.incompleteCaseDetailIds.delete(caseId);
      state.staleCaseDetailIds.delete(caseId);
    }
    const idx = state.cases.findIndex((c) => c.caseId === caseId);
    if (idx >= 0) {
      state.cases[idx] = mergeCaseProjection(state.cases[idx], merged);
    }
    if (postsIncomplete) {
      state.errorBanner = `加载协作历史续页未完成（已显示部分内容）：${incompleteMsg ?? '未知错误'}`;
    } else if (!opts.preserveErrorBanner) {
      state.errorBanner = null;
    }
    onRender();
    return merged;
  }

  async function refreshList(
    opts: { readonly silent?: boolean; readonly preserveErrorBanner?: boolean } = {},
  ): Promise<boolean> {
    if (isDisposed() || !state.hasServerTools) return false;
    // 同代列表刷新或筛选变更在途时，静默 3s 轮询主动礼让，杜绝慢响应被轮询持续淘汰
    if (
      opts.silent &&
      (state.pendingFilterOps > 0 || (inFlightListCount > 0 && inFlightListGen === state.filterGeneration))
    ) {
      return false;
    }
    const seq = ++state.requestSeq;
    state.latestListSeq = seq;
    const gen = state.filterGeneration;
    const targetFilters: BoardFilters = { ...state.filters };

    if (!opts.silent) {
      state.loading = true;
      onRender();
    }

    inFlightListCount += 1;
    inFlightListGen = gen;
    try {
      const res = await callBoardListWithAdaptiveLimit(
        targetFilters,
        {},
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
        onRender();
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
      onRender();

      if (shouldRefreshSelectedDetail(state, prevRuns, prevCases)) {
        if (state.selected?.kind === 'run') {
          void loadRunDetail(state.selected.id);
        } else if (state.selected?.kind === 'case') {
          void loadCaseDetail(state.selected.id, { preserveErrorBanner: opts.preserveErrorBanner });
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
    if (onlyViewModeChanged) {
      state.committedFilters = { ...state.committedFilters, viewMode: nextFilters.viewMode };
      onRender();
      return true;
    }

    const gen = ++state.filterGeneration;
    const seq = ++state.requestSeq;
    state.latestListSeq = seq;
    state.pendingFilterOps += 1;
    state.needsTailReset = true;
    state.loading = true;
    state.errorBanner = null;
    onRender();

    if (!state.hasServerTools) {
      state.pendingFilterOps = Math.max(0, state.pendingFilterOps - 1);
      state.committedFilters = { ...nextFilters };
      state.needsTailReset = false;
      state.loading = false;
      onRender();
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
        onRender();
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
      onRender();

      if (shouldRefreshSelectedDetail(state, prevRuns, prevCases)) {
        if (state.selected?.kind === 'run') {
          void loadRunDetail(state.selected.id);
        } else if (state.selected?.kind === 'case') {
          void loadCaseDetail(state.selected.id);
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
    onRender();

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
      onRender();
      return false;
    }
    if (!res.ok || !res.data) {
      state.errorBanner = `${isRuns ? '加载更多运行' : '加载更多协作'}失败：${res.errorMessage ?? '未知错误'}`;
      onRender();
      return false;
    }

    const { applied } = mergeBoardSnapshot(state, res.data, isRuns ? 'more_runs' : 'more_cases');
    if (applied) state.errorBanner = null;
    onRender();
    return applied;
  }

  const loadMoreRuns = (): Promise<boolean> => loadMorePaged('runs');
  const loadMoreCases = (): Promise<boolean> => loadMorePaged('cases');

  async function selectRun(runId: string): Promise<void> {
    if (isDisposed()) return;
    // Run / Case 单选互斥
    state.selected = { kind: 'run', id: runId };
    state.statusBanner = null;
    onRender();
    await loadRunDetail(runId);
  }

  async function selectCase(caseId: string): Promise<void> {
    if (isDisposed()) return;
    // Run / Case 单选互斥
    state.selected = { kind: 'case', id: caseId };
    state.statusBanner = null;
    onRender();
    await loadCaseDetail(caseId);
  }

  function clearSelection(): void {
    state.selected = null;
    onRender();
  }

  async function loadArtifactSlice(
    runId: string,
    kind: 'report' | 'diff',
    reset = false,
  ): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    const runObj = state.runDetails.get(runId) ?? state.runs.find((r) => r.runId === runId);
    const parentCase = runObj
      ? (state.caseDetails.get(runObj.caseId) ?? state.cases.find((c) => c.caseId === runObj.caseId))
      : undefined;
    if (runObj && isRunBlindHidden(runObj, parentCase)) {
      return;
    }

    const key = artifactBufferKey(runId, kind);
    const existing = reset ? undefined : state.artifactBuffers.get(key);
    if (existing?.loading) return;
    const offset = reset || !existing ? 0 : (existing.nextOffset ?? 0);
    const startInstanceId = state.instanceId;
    const startConversationId = state.conversationId;

    state.artifactBuffers.set(key, {
      kind,
      runId,
      content: existing?.content ?? '',
      nextOffset: existing?.nextOffset ?? offset,
      totalBytes: existing?.totalBytes ?? null,
      hasMore: existing?.hasMore ?? true,
      hidden: false,
      loading: true,
      error: null,
    });
    onRender();

    const res = await callBoardTool<BoardArtifactSlice>(BOARD_TOOL_NAMES.detail, {
      runId,
      artifactKind: kind,
      offset,
      limit: ARTIFACT_SLICE_LIMIT_BYTES,
    });
    if (isDisposed()) return;
    if (
      (startInstanceId !== null && state.instanceId !== startInstanceId) ||
      (startConversationId !== null && state.conversationId !== startConversationId)
    ) {
      return;
    }

    if (!res.ok || !res.data) {
      const prev = state.artifactBuffers.get(key);
      state.artifactBuffers.set(key, {
        kind,
        runId,
        content: prev?.content ?? '',
        nextOffset: prev?.nextOffset ?? offset,
        totalBytes: prev?.totalBytes ?? null,
        hasMore: prev?.hasMore ?? false,
        hidden: false,
        loading: false,
        error: res.errorMessage ?? '加载产物切片失败。',
      });
      onRender();
      return;
    }

    applyArtifactSliceToBuffer(state, res.data, reset);
    onRender();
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
      onRender();
      return;
    }
    state.statusBanner = `已提交停止运行：${runId}`;
    state.errorBanner = null;
    onRender();
    await refreshList({ silent: true });
    if (state.selected?.kind === 'run' && state.selected.id === runId) {
      await loadRunDetail(runId);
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
      await loadCaseDetail(caseId);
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
      onRender();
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
        state.errorBanner = '协作版本已变化（STALE_CONTROL），已自动刷新状态，请确认后再手动操作。';
        onRender();
        await refreshList({ silent: true, preserveErrorBanner: true });
        await loadCaseDetail(caseId, { preserveErrorBanner: true });
        return;
      }
      state.errorBanner = `停止协作失败：${res.errorMessage ?? '未知错误'}`;
      onRender();
      return;
    }

    state.statusBanner = `已提交停止协作：${caseId}`;
    state.errorBanner = null;
    onRender();
    await refreshList({ silent: true });
    await loadCaseDetail(caseId);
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
      onRender();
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
    onRender();
  }

  function handleBootstrapResult(result: McpToolResultLike): void {
    if (isDisposed()) return;
    const parsed = parseStructuredToolResult<BoardListPayload>(result);
    if (!parsed.ok || !parsed.data) return;
    const data = parsed.data;
    const isBootstrap = data.bootstrapOnly === true;
    const { applied } = mergeBoardSnapshot(state, data, isBootstrap ? 'bootstrap' : 'refresh');
    if (applied) {
      state.errorBanner = null;
      onRender();
    }
  }

  function toggleShowAllHistory(): void {
    state.showAllHistory = !state.showAllHistory;
    onRender();
  }

  async function requestAuxPane(): Promise<void> {
    if (isDisposed() || typeof app.requestDisplayMode !== 'function') return;
    try {
      await app.requestDisplayMode({ mode: 'fullscreen' });
    } catch {
      // 忽略宿主不支持的展示模式切换异常
    }
  }

  return {
    handleBootstrapResult,
    refreshList,
    updateFilters,
    loadMoreRuns,
    loadMoreCases,
    selectRun,
    selectCase,
    clearSelection,
    loadArtifactSlice,
    stopRun,
    stopCase,
    openScene,
    toggleShowAllHistory,
    requestAuxPane,
  };
}
