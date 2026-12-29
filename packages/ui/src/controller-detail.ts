// packages/ui/src/controller-detail.ts — Run/Case 详情与 32 KiB 产物切片加载的竞态隔离与自适应缩页控制

import {
  BOARD_TOOL_NAMES,
  type BoardArtifactSlice,
  type BoardCaseDetailProjection,
  type BoardPostProjection,
  type BoardRunDetailProjection,
  type BoardToolName,
  type McpErrorResultBranch,
} from '@ovsr/protocol/ui';
import { hasCaseBlindVisibilityChanged } from './blind-visibility.ts';
import type { McpAppLike } from './host-bridge.ts';
import { captureRequestContext } from './request-guard.ts';
import {
  applyArtifactSliceToBuffer,
  artifactBufferKey,
  compareCaseAuthority,
  hasWorkerMetaChanged,
  invalidateStalePendingContextDraft,
  isRunDetailStale,
  mergeCaseDetailProjection,
  mergeCaseProjection,
  mergePostsAscending,
  setBoardErrorBanner,
  syncAuthoritativeCaseToDetail,
  type ArtifactBufferState,
  type BoardState,
} from './state-store.ts';

export const ARTIFACT_SLICE_LIMIT_BYTES = 32 * 1024; // 32 KiB 固定切片大小
const CASE_DETAIL_POST_PAGE_LIMIT = 500;
const CASE_DETAIL_MAX_POST_PAGES = 10;

export type ParsedToolResponse<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly errorMessage: string;
      readonly error?: Partial<McpErrorResultBranch>;
    };

export interface BoardControllerContext {
  readonly app: McpAppLike;
  readonly state: BoardState;
  readonly isDisposed: () => boolean;
  readonly commitState: () => void;
  readonly callBoardTool: <T>(
    toolName: BoardToolName,
    args: Readonly<Record<string, unknown>>,
  ) => Promise<ParsedToolResponse<T>>;
}

export interface BoardDetailLoader {
  loadRunDetail(
    runId: string,
    opts?: { readonly preserveErrorBanner?: boolean },
  ): Promise<void>;
  loadCaseDetail(
    caseId: string,
    opts?: { readonly preserveErrorBanner?: boolean; readonly silent?: boolean },
  ): Promise<BoardCaseDetailProjection | null>;
  loadArtifactSlice(runId: string, kind: 'report' | 'diff', reset?: boolean): Promise<void>;
}

/** 创建详情与产物切片加载器（负责请求序号隔离、上下文校验与续页缩页）。 */
export function createBoardDetailLoader(ctx: BoardControllerContext): BoardDetailLoader {
  const { state, isDisposed, commitState, callBoardTool } = ctx;

  let detailReqSeq = 0;
  const runDetailSeqById = new Map<string, number>();
  const caseDetailSeqById = new Map<string, number>();
  const inFlightCaseDetailById = new Map<
    string,
    {
      readonly seq: number;
      readonly gen: number;
      readonly instanceId: string | null;
      readonly conversationId: string | null;
    }
  >();

  function applyDetailError(
    kind: 'run' | 'case',
    id: string,
    seq: number,
    isStillCurrentForTarget: boolean,
    msg: string,
    preserveErrorBanner: boolean | undefined,
  ): void {
    // 全局序号仅控制顶栏横幅，避免早发并发响应覆盖或清空后发请求的真实报错
    if (seq === detailReqSeq && !(preserveErrorBanner && state.errorBannerSticky)) {
      setBoardErrorBanner(state, msg);
    }
    // 目标维度序号 + 当前仍选中守卫 detailError，防止并发拉取父 Case 时错误被吞没
    if (isStillCurrentForTarget && state.selected?.kind === kind && state.selected.id === id) {
      state.detailError = msg;
    }
  }

  async function loadRunDetail(
    runId: string,
    opts: { readonly preserveErrorBanner?: boolean } = {},
  ): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;
    const seq = ++detailReqSeq;
    runDetailSeqById.set(runId, seq);
    const reqCtx = captureRequestContext(state, isDisposed);

    const res = await callBoardTool<BoardRunDetailProjection>(BOARD_TOOL_NAMES.detail, { runId });
    if (!reqCtx.isFilterAndSessionValid()) return;
    if (runDetailSeqById.get(runId) !== seq) {
      return;
    }

    if (res.ok && res.data) {
      const existing = state.runDetails.get(runId);
      const listRun = state.runs.find((r) => r.runId === runId);
      if (isRunDetailStale(res.data, existing, listRun)) return;
      state.runDetails.set(runId, res.data);
      state.staleRunDetailIds.delete(runId);
      if (state.selected?.kind === 'run' && state.selected.id === runId) {
        state.detailError = null;
      }
      if (seq === detailReqSeq && !opts.preserveErrorBanner && !state.errorBannerSticky) {
        setBoardErrorBanner(state, null);
      }
      commitState();
    } else if (!res.ok && res.errorMessage) {
      const msg = `加载运行详情失败：${res.errorMessage}`;
      applyDetailError('run', runId, seq, true, msg, opts.preserveErrorBanner);
      commitState();
    }
  }

  async function callCaseDetailPageWithShrink(
    caseId: string,
    afterPostId: number | undefined,
    initialLimit: number,
    isContextValid: () => boolean,
  ): Promise<{
    readonly res: ParsedToolResponse<BoardCaseDetailProjection>;
    readonly usedLimit: number;
  }> {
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

  function isPublicDisclosurePost(post: BoardPostProjection): boolean {
    const payloadKind = typeof post.payload['kind'] === 'string' ? post.payload['kind'] : '';
    if (post.kind === 'gather' || post.kind === 'broadcast' || post.kind === 'publish') {
      return true;
    }
    if (payloadKind === 'publish' || payloadKind === 'review_gather' || payloadKind === 'gather') {
      return true;
    }
    const parsedAction =
      post.payload['parsedAction'] && typeof post.payload['parsedAction'] === 'object'
        ? (post.payload['parsedAction'] as Record<string, unknown>)
        : null;
    const innerAction =
      parsedAction?.['action'] && typeof parsedAction['action'] === 'object'
        ? (parsedAction['action'] as Record<string, unknown>)
        : null;
    if (innerAction?.['action'] === 'publish') {
      return true;
    }
    if (post.kind === 'control') {
      const ctrlAction = typeof post.payload['action'] === 'string' ? post.payload['action'] : '';
      const nextAction = typeof post.payload['next'] === 'string' ? post.payload['next'] : '';
      if (ctrlAction === 'publish' || nextAction === 'publish') {
        return true;
      }
    }
    return false;
  }

  function shouldFallbackToFullCaseFetch(
    cached: BoardCaseDetailProjection,
    incoming: BoardCaseDetailProjection,
    incrementalPosts: readonly BoardPostProjection[],
  ): boolean {
    if (incoming.segment !== cached.segment) return true;
    if (hasCaseBlindVisibilityChanged(incoming, cached)) {
      return true;
    }
    return incrementalPosts.some(isPublicDisclosurePost);
  }

  async function fetchCaseDetailPages(
    caseId: string,
    startAfterPostId: number | undefined,
    isContextValid: () => boolean,
  ): Promise<
    | {
        readonly ok: true;
        readonly detail: BoardCaseDetailProjection;
        readonly fetchedPosts: readonly BoardPostProjection[];
        readonly postsIncomplete: boolean;
        readonly incompleteMsg: string | null;
        readonly visibilityBoundaryCrossed: boolean;
      }
    | { readonly ok: false; readonly errorMessage?: string }
    | null
  > {
    const first = await callCaseDetailPageWithShrink(
      caseId,
      startAfterPostId,
      CASE_DETAIL_POST_PAGE_LIMIT,
      isContextValid,
    );
    if (!isContextValid()) return null;
    if (!first.res.ok || !first.res.data) {
      return { ok: false, errorMessage: !first.res.ok ? first.res.errorMessage : undefined };
    }

    const firstData = first.res.data;
    const firstHadHiddenPost = firstData.posts.some((p) => p.hidden === true || p.blindPending === true);
    const firstWasBlind =
      firstHadHiddenPost || firstData.blindReviewPending || firstData.blockingBlind.blocked;

    let assembledDetail: BoardCaseDetailProjection = firstData;
    let fetchedPosts: BoardPostProjection[] = [...firstData.posts];
    let curLimit = first.usedLimit;
    let lastPageCount = assembledDetail.posts.length;
    let pagesFetched = 1;
    let postsIncomplete = false;
    let incompleteMsg: string | null = null;
    let visibilityBoundaryCrossed = false;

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
        incompleteMsg = !next.res.ok ? next.res.errorMessage : '续页加载失败';
        break;
      }
      const nextData = next.res.data;
      const pageVersionMoved =
        nextData.revision !== firstData.revision || nextData.updatedAt !== firstData.updatedAt;
      const pageBlindStateChanged =
        nextData.segment !== firstData.segment ||
        hasCaseBlindVisibilityChanged(nextData, firstData);
      const pageDisclosedAfterVersionMove =
        pageVersionMoved && firstWasBlind && nextData.posts.some(isPublicDisclosurePost);
      if (pageBlindStateChanged || pageDisclosedAfterVersionMove) {
        // 跨页组装期间发生段跳、盲审态翻转或版本推进伴随公开广播：禁止把盲审状态翻转或广播前后的跨页帖拼成混合快照
        visibilityBoundaryCrossed = true;
        break;
      }
      curLimit = next.usedLimit;
      const nextPosts = nextData.posts;
      lastPageCount = nextPosts.length;
      pagesFetched += 1;
      if (nextPosts.length === 0) break;
      fetchedPosts = mergePostsAscending(fetchedPosts, nextPosts);
      assembledDetail = {
        ...nextData,
        posts: fetchedPosts,
      };
    }

    return {
      ok: true,
      detail: assembledDetail,
      fetchedPosts,
      postsIncomplete,
      incompleteMsg,
      visibilityBoundaryCrossed,
    };
  }

  async function fetchConsistentFullCaseDetail(
    caseId: string,
    isContextValid: () => boolean,
  ): Promise<
    | {
        readonly ok: true;
        readonly detail: BoardCaseDetailProjection;
        readonly postsIncomplete: boolean;
        readonly incompleteMsg: string | null;
      }
    | { readonly ok: false; readonly errorMessage?: string }
    | null
  > {
    const MAX_ATTEMPTS = 3;
    let lastResult: {
      readonly detail: BoardCaseDetailProjection;
      readonly postsIncomplete: boolean;
      readonly incompleteMsg: string | null;
    } | null = null;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
      const full = await fetchCaseDetailPages(caseId, undefined, isContextValid);
      if (full === null) return null;
      if (!full.ok) return full;
      if (!full.visibilityBoundaryCrossed) {
        return {
          ok: true,
          detail: full.detail,
          postsIncomplete: full.postsIncomplete,
          incompleteMsg: full.incompleteMsg,
        };
      }
      lastResult = {
        detail: full.detail,
        postsIncomplete: true,
        incompleteMsg: '分页加载期间盲审可见性发生变化，未获得一致全量快照，将在下次刷新重试。',
      };
    }
    return lastResult ? { ok: true, ...lastResult } : null;
  }

  async function loadCaseDetail(
    caseId: string,
    opts: { readonly preserveErrorBanner?: boolean; readonly silent?: boolean } = {},
  ): Promise<BoardCaseDetailProjection | null> {
    if (isDisposed() || !state.hasServerTools) return null;
    const inFlight = inFlightCaseDetailById.get(caseId);
    if (
      opts.silent &&
      inFlight &&
      inFlight.gen === state.filterGeneration &&
      inFlight.instanceId === state.instanceId &&
      inFlight.conversationId === state.conversationId
    ) {
      // 同筛选代次与同会话下该对象详情仍在途时，静默轮询主动礼让跳过重复发包，防慢响应被 3s 轮询持续淘汰
      return null;
    }
    const seq = ++detailReqSeq;
    caseDetailSeqById.set(caseId, seq);
    inFlightCaseDetailById.set(caseId, {
      seq,
      gen: state.filterGeneration,
      instanceId: state.instanceId,
      conversationId: state.conversationId,
    });
    try {
      return await loadCaseDetailWithSeq(caseId, opts, seq);
    } finally {
      if (inFlightCaseDetailById.get(caseId)?.seq === seq) {
        inFlightCaseDetailById.delete(caseId);
      }
    }
  }

  async function loadCaseDetailWithSeq(
    caseId: string,
    opts: { readonly preserveErrorBanner?: boolean; readonly silent?: boolean },
    seq: number,
  ): Promise<BoardCaseDetailProjection | null> {
    const reqCtx = captureRequestContext(state, isDisposed);

    const isContextValid = (): boolean =>
      reqCtx.isFilterAndSessionValid() && caseDetailSeqById.get(caseId) === seq;

    const cachedBefore = state.caseDetails.get(caseId);
    const listCaseBefore = state.cases.find((c) => c.caseId === caseId);
    const startWorkerMetaSource = listCaseBefore ?? cachedBefore ?? null;
    const listBlindBefore = Boolean(
      listCaseBefore && (listCaseBefore.blindReviewPending || listCaseBefore.blockingBlind.blocked),
    );
    const cachedBlindBefore = Boolean(
      cachedBefore && (cachedBefore.blindReviewPending || cachedBefore.blockingBlind.blocked),
    );
    const cachedHasHiddenPost = Boolean(
      cachedBefore?.posts.some((p) => p.hidden === true || p.blindPending === true),
    );
    const sameSegmentBefore =
      cachedBefore !== undefined &&
      cachedBefore.segment === (listCaseBefore?.segment ?? cachedBefore.segment);
    const canUseIncremental =
      cachedBefore !== undefined &&
      cachedBefore.posts.length > 0 &&
      !state.incompleteCaseDetailIds.has(caseId) &&
      !state.forceFullCaseDetailIds.has(caseId) &&
      !cachedBlindBefore &&
      !listBlindBefore &&
      !cachedHasHiddenPost &&
      sameSegmentBefore;

    let assembledDetail: BoardCaseDetailProjection;
    let postsIncomplete = false;
    let incompleteMsg: string | null = null;

    if (canUseIncremental) {
      const anchorPostId = cachedBefore.posts[cachedBefore.posts.length - 1]!.id;
      const inc = await fetchCaseDetailPages(caseId, anchorPostId, isContextValid);
      if (inc === null || !isContextValid()) return null;
      if (!inc.ok) {
        // 增量续拉失败意味着无法确认是否已到达最新末页，必须标记 incompleteCaseDetailIds 防止旧提问冒充最新
        state.incompleteCaseDetailIds.add(caseId);
        state.forceFullCaseDetailIds.add(caseId);
        invalidateStalePendingContextDraft(state);
        const msg = `加载协作历史续页未完成（已显示已缓存内容）：${inc.errorMessage ?? '未知错误'}`;
        applyDetailError('case', caseId, seq, isContextValid(), msg, opts.preserveErrorBanner);
        commitState();
        return null;
      }

      // 增量返回二次核验：遇段跳、盲审态变化、同段 gather/publish 公开事件或跨页边界切换，立即标脏失效旧预览并强制一致全量重拉
      if (
        inc.visibilityBoundaryCrossed ||
        shouldFallbackToFullCaseFetch(cachedBefore, inc.detail, inc.fetchedPosts)
      ) {
        state.staleCaseDetailIds.add(caseId);
        state.forceFullCaseDetailIds.add(caseId);
        if (compareCaseAuthority(inc.detail, cachedBefore) > 0) {
          state.caseDetails.set(caseId, syncAuthoritativeCaseToDetail(cachedBefore, inc.detail));
        }
        invalidateStalePendingContextDraft(state);
        commitState();

        const full = await fetchConsistentFullCaseDetail(caseId, isContextValid);
        if (full === null || !isContextValid()) return null;
        if (!full.ok) {
          state.staleCaseDetailIds.add(caseId);
          state.incompleteCaseDetailIds.add(caseId);
          state.forceFullCaseDetailIds.add(caseId);
          invalidateStalePendingContextDraft(state);
          if (full.errorMessage) {
            const msg = `加载协作详情失败：${full.errorMessage}`;
            applyDetailError('case', caseId, seq, isContextValid(), msg, opts.preserveErrorBanner);
          }
          commitState();
          return null;
        }
        assembledDetail = full.detail;
        postsIncomplete = full.postsIncomplete;
        incompleteMsg = full.incompleteMsg;
      } else {
        assembledDetail = {
          ...inc.detail,
          posts: mergePostsAscending(cachedBefore.posts, inc.fetchedPosts),
        };
        postsIncomplete = inc.postsIncomplete;
        incompleteMsg = inc.incompleteMsg;
      }
    } else {
      const full = await fetchConsistentFullCaseDetail(caseId, isContextValid);
      if (full === null || !isContextValid()) return null;
      if (!full.ok) {
        if (full.errorMessage) {
          const msg = `加载协作详情失败：${full.errorMessage}`;
          applyDetailError('case', caseId, seq, isContextValid(), msg, opts.preserveErrorBanner);
          commitState();
        }
        return null;
      }
      assembledDetail = full.detail;
      postsIncomplete = full.postsIncomplete;
      incompleteMsg = full.incompleteMsg;
    }

    const listCase = state.cases.find((c) => c.caseId === caseId);
    const cached = state.caseDetails.get(caseId);
    if (
      (listCase && compareCaseAuthority(listCase, assembledDetail) > 0) ||
      (cached && compareCaseAuthority(cached, assembledDetail) > 0)
    ) {
      if (listCase && compareCaseAuthority(listCase, assembledDetail) > 0) {
        // 首次无缓存或旧缓存遇列表升版丢弃时，必须保留 stale 标记确保后续轮询立即补拉最新完整详情
        state.staleCaseDetailIds.add(caseId);
      }
      if (listCase && cached && compareCaseAuthority(listCase, cached) > 0) {
        state.caseDetails.set(caseId, mergeCaseDetailProjection(cached, assembledDetail, listCase));
        commitState();
      }
      return state.caseDetails.get(caseId) ?? null;
    }

    // 请求在途期间列表同版本 workerMeta 已被更新且迟到详情仍带旧态时，保留列表最新 workerMeta 并保脏待补拉，避免回退闪烁
    const listWorkerMetaAdvanced =
      listCase !== undefined &&
      compareCaseAuthority(listCase, assembledDetail) === 0 &&
      hasWorkerMetaChanged(startWorkerMetaSource, listCase) &&
      hasWorkerMetaChanged(listCase, assembledDetail);
    const baseMerged = mergeCaseDetailProjection(cached, assembledDetail, listCase);
    const merged: BoardCaseDetailProjection = listWorkerMetaAdvanced
      ? { ...baseMerged, workerMeta: listCase.workerMeta }
      : baseMerged;
    state.caseDetails.set(caseId, merged);
    if (postsIncomplete) {
      state.incompleteCaseDetailIds.add(caseId);
      state.forceFullCaseDetailIds.add(caseId);
    } else {
      state.incompleteCaseDetailIds.delete(caseId);
      if (listWorkerMetaAdvanced) {
        state.staleCaseDetailIds.add(caseId);
      } else {
        state.staleCaseDetailIds.delete(caseId);
      }
      state.forceFullCaseDetailIds.delete(caseId);
    }
    const idx = state.cases.findIndex((c) => c.caseId === caseId);
    if (idx >= 0) {
      state.cases[idx] = mergeCaseProjection(state.cases[idx], merged);
    }
    invalidateStalePendingContextDraft(state);
    if (postsIncomplete) {
      if (seq === detailReqSeq && !(opts.preserveErrorBanner && state.errorBannerSticky)) {
        setBoardErrorBanner(
          state,
          `加载协作历史续页未完成（已显示部分内容）：${incompleteMsg ?? '未知错误'}`,
        );
      }
    } else if (seq === detailReqSeq && !opts.preserveErrorBanner && !state.errorBannerSticky) {
      setBoardErrorBanner(state, null);
    }
    if (state.selected?.kind === 'case' && state.selected.id === caseId) {
      state.detailError = null;
    }
    commitState();
    return merged;
  }

  async function loadArtifactSlice(
    runId: string,
    kind: 'report' | 'diff',
    reset = false,
  ): Promise<void> {
    if (isDisposed() || !state.hasServerTools) return;

    const key = artifactBufferKey(runId, kind);
    const existing = state.artifactBuffers.get(key);
    if (!reset && existing?.loading) return;
    const offset = reset || !existing ? 0 : (existing.nextOffset ?? 0);
    const reqCtx = captureRequestContext(state, isDisposed);
    const loadToken = Object.freeze({});
    const loadingSlot: ArtifactBufferState = {
      kind,
      runId,
      content: existing?.content ?? '',
      nextOffset: existing ? existing.nextOffset : offset,
      totalBytes: existing?.totalBytes ?? null,
      hasMore: existing?.hasMore ?? true,
      hidden: existing?.hidden ?? false,
      loading: true,
      error: null,
      loadToken,
    };

    state.artifactBuffers.set(key, loadingSlot);
    commitState();

    const res = await callBoardTool<BoardArtifactSlice>(BOARD_TOOL_NAMES.detail, {
      runId,
      artifactKind: kind,
      offset,
      limit: ARTIFACT_SLICE_LIMIT_BYTES,
    });
    if (!reqCtx.isSessionValid()) {
      return;
    }
    const currentSlot = state.artifactBuffers.get(key);
    if (currentSlot !== loadingSlot || currentSlot.loadToken !== loadToken) {
      return;
    }

    if (!res.ok || !res.data) {
      state.artifactBuffers.set(key, {
        kind,
        runId,
        content: loadingSlot.content,
        nextOffset: loadingSlot.nextOffset,
        totalBytes: loadingSlot.totalBytes,
        hasMore: loadingSlot.hasMore,
        hidden: loadingSlot.hidden,
        loading: false,
        error: !res.ok ? res.errorMessage : '加载产物切片失败。',
      });
      commitState();
      return;
    }

    applyArtifactSliceToBuffer(state, res.data, reset);
    commitState();
  }

  return {
    loadRunDetail,
    loadCaseDetail,
    loadArtifactSlice,
  };
}
