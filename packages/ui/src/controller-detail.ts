// packages/ui/src/controller-detail.ts — Run/Case 详情与 32 KiB 产物切片加载的竞态隔离与自适应缩页控制

import {
  BOARD_TOOL_NAMES,
  type BoardArtifactSlice,
  type BoardCaseDetailProjection,
  type BoardRunDetailProjection,
  type BoardToolName,
} from '@ovsr/protocol/ui';
import { isRunBlindHiddenWithDetail } from './blind-visibility.ts';
import type { McpAppLike } from './host-bridge.ts';
import {
  applyArtifactSliceToBuffer,
  artifactBufferKey,
  compareCaseAuthority,
  isRunDetailStale,
  mergeCaseDetailProjection,
  mergeCaseProjection,
  mergePostsAscending,
  type BoardState,
} from './state-store.ts';

export const ARTIFACT_SLICE_LIMIT_BYTES = 32 * 1024; // 32 KiB 固定切片大小
const CASE_DETAIL_POST_PAGE_LIMIT = 500;
const CASE_DETAIL_MAX_POST_PAGES = 10;

export interface ParsedToolResponse<T> {
  readonly ok: boolean;
  readonly data?: T;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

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
  loadRunDetail(runId: string): Promise<void>;
  loadCaseDetail(
    caseId: string,
    opts?: { readonly preserveErrorBanner?: boolean },
  ): Promise<BoardCaseDetailProjection | null>;
  loadArtifactSlice(runId: string, kind: 'report' | 'diff', reset?: boolean): Promise<void>;
}

/** 创建详情与产物切片加载器（负责请求序号隔离、上下文校验、续页缩页与盲审保护）。 */
export function createBoardDetailLoader(ctx: BoardControllerContext): BoardDetailLoader {
  const { state, isDisposed, commitState, callBoardTool } = ctx;

  let detailReqSeq = 0;
  const runDetailSeqById = new Map<string, number>();
  const caseDetailSeqById = new Map<string, number>();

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
      const wasBlind = Boolean(
        existing?.hidden ||
          existing?.blindPending ||
          existing?.visibilityReason === 'blind_review_pending',
      );
      const isNowBlind = Boolean(
        res.data.hidden ||
          res.data.blindPending ||
          res.data.visibilityReason === 'blind_review_pending',
      );
      state.runDetails.set(runId, res.data);
      if (state.selected?.kind === 'run' && state.selected.id === runId) {
        state.detailError = null;
      }
      state.errorBanner = null;
      const runData = res.data;
      const cachedParent = state.caseDetails.get(runData.caseId);
      const cachedEmbedded = cachedParent?.runs.find((er) => er.runId === runData.runId);
      const parentCacheStaleBlind =
        !isNowBlind &&
        cachedParent !== undefined &&
        (cachedParent.blockingBlind.blocked || cachedParent.blindReviewPending) &&
        (Boolean(
          cachedEmbedded &&
            (cachedEmbedded.hidden ||
              cachedEmbedded.blindPending ||
              cachedEmbedded.visibilityReason === 'blind_review_pending'),
        ) ||
          (cachedParent.blockingBlind.solicitPostId !== null &&
            runData.triggerPostId === cachedParent.blockingBlind.solicitPostId));
      // 即使父 Case 被当前列表筛选排除或该 Run 为首次选中，Run 已解封而父 Case 缓存仍处盲审锁定时亦主动重拉父 Case 详情
      if ((wasBlind && !isNowBlind && cachedParent) || parentCacheStaleBlind) {
        state.staleCaseDetailIds.add(runData.caseId);
        commitState();
        void loadCaseDetail(runData.caseId);
        return;
      }
      commitState();
    } else if (seq === detailReqSeq && res.errorMessage) {
      const msg = `加载运行详情失败：${res.errorMessage}`;
      state.errorBanner = msg;
      if (state.selected?.kind === 'run' && state.selected.id === runId) {
        state.detailError = msg;
      }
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
    const first = await callCaseDetailPageWithShrink(
      caseId,
      undefined,
      CASE_DETAIL_POST_PAGE_LIMIT,
      isContextValid,
    );
    if (!isContextValid()) return null;
    if (!first.res.ok || !first.res.data) {
      if (seq === detailReqSeq && first.res.errorMessage) {
        const msg = `加载协作详情失败：${first.res.errorMessage}`;
        state.errorBanner = msg;
        if (state.selected?.kind === 'case' && state.selected.id === caseId) {
          state.detailError = msg;
        }
        commitState();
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
        commitState();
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
    const runObj = state.runDetails.get(runId) ?? state.runs.find((r) => r.runId === runId);
    const parentDetail = runObj ? state.caseDetails.get(runObj.caseId) : undefined;
    const parentCase = runObj
      ? (state.cases.find((c) => c.caseId === runObj.caseId) ?? parentDetail)
      : undefined;
    if (runObj && isRunBlindHiddenWithDetail(runObj, parentCase, parentDetail)) {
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
    commitState();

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
