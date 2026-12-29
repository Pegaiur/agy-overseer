// packages/sidecar/src/case-prompt-replies.ts — 多代理回合可见回复与数字引用帖解析（严格遵循 Worker 盲审隔离）

import type { ProtocolTurnContext, TurnHistoryVisibility } from '@ovsr/protocol';
import type { DeliveryContextLike, ReplyPostLike } from '@ovsr/drivers';
import type { BlindVisibilityContext, CaseDetailView, PostView } from '@ovsr/store';

const ASK_REPLY_MAX_NUMERIC_REFS = 16;
const NUMERIC_REF_RE = /^\s*#?([1-9]\d*)\s*$/;

export function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

export function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function toReplyPostLike(post: PostView): ReplyPostLike {
  const p = post.payload;
  return {
    id: post.id,
    fromMember: post.fromMember ?? undefined,
    hidden: post.hidden === true,
    blindPending: post.blindPending === true,
    payload: p,
    reportPath:
      typeof p['reportPath'] === 'string'
        ? p['reportPath']
        : typeof p['artifactPath'] === 'string'
          ? p['artifactPath']
          : undefined,
    preview: typeof p['preview'] === 'string' ? p['preview'] : undefined,
  };
}

function embeddedGatherReplyToLike(entry: unknown): ReplyPostLike | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const obj = entry as Record<string, unknown>;
  const payload = asObj(obj['payload']);
  if (
    obj['hidden'] === true || obj['blindPending'] === true || obj['masked'] === true ||
    payload['hidden'] === true || payload['blindPending'] === true || payload['masked'] === true
  ) {
    return null;
  }
  const rawId = obj['postId'] ?? obj['id'];
  const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId > 0 ? rawId : undefined;
  const fromMember =
    typeof obj['fromMember'] === 'string'
      ? obj['fromMember']
      : typeof obj['memberId'] === 'string'
        ? obj['memberId']
        : undefined;
  const reportPath =
    typeof obj['reportPath'] === 'string'
      ? obj['reportPath']
      : typeof payload['reportPath'] === 'string'
        ? payload['reportPath']
        : typeof obj['artifactPath'] === 'string'
          ? obj['artifactPath']
          : typeof payload['artifactPath'] === 'string'
            ? payload['artifactPath']
            : undefined;
  const preview =
    typeof obj['preview'] === 'string'
      ? obj['preview']
      : typeof payload['preview'] === 'string'
        ? payload['preview']
        : typeof obj['reportPreview'] === 'string'
          ? obj['reportPreview']
          : typeof payload['reportPreview'] === 'string'
            ? payload['reportPreview']
            : undefined;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(fromMember ? { fromMember } : {}),
    ...(typeof obj['text'] === 'string' ? { text: obj['text'] } : {}),
    ...(typeof obj['body'] === 'string' ? { body: obj['body'] } : {}),
    ...(reportPath ? { reportPath } : {}),
    ...(preview ? { preview } : {}),
    payload: Object.keys(payload).length > 0 ? payload : obj,
  };
}

function isPostBlindOrHidden(post: PostView): boolean {
  return post.hidden === true || post.blindPending === true || post.payload['masked'] === true;
}

function postTextSummaryForRef(post: PostView): string | null {
  const p = post.payload;
  for (const key of ['text', 'body', 'question', 'nextStep', 'message', 'summary'] as const) {
    if (typeof p[key] === 'string' && p[key].trim().length > 0) {
      return p[key].trim();
    }
  }
  return null;
}

/** 仅在非盲审 ask_reply 或显式数字引用中解析数字 refs（#12 / 12），逐帖核验同案 Worker 可见性并转换为 ReplyPostLike。 */
export function collectReferencedPostsForAskReply(params: {
  readonly caseDetail: CaseDetailView;
  readonly allVisibleReplies: readonly PostView[];
  readonly refs: readonly string[] | undefined;
  readonly isWorkerHidden: (postId: number | undefined | null) => boolean;
}): readonly ReplyPostLike[] {
  const { caseDetail, allVisibleReplies, refs, isWorkerHidden } = params;
  if (!refs || refs.length === 0) return [];
  const postById = new Map<number, PostView>();
  for (const p of caseDetail.posts) postById.set(p.id, p);
  for (const p of allVisibleReplies) {
    if (!postById.has(p.id)) postById.set(p.id, p);
  }

  const out: ReplyPostLike[] = [];
  const seenRefIds = new Set<number>();
  const emittedPostIds = new Set<number>();
  const pushUnique = (item: ReplyPostLike): void => {
    if (isWorkerHidden(item.id)) return;
    if (typeof item.id === 'number' && Number.isSafeInteger(item.id) && item.id > 0) {
      if (emittedPostIds.has(item.id)) return;
      emittedPostIds.add(item.id);
    }
    out.push(item);
  };
  const appendPost = (post: PostView | undefined): void => {
    if (!post || post.kind === 'control' || isPostBlindOrHidden(post) || isWorkerHidden(post.id)) return;
    if (post.kind === 'reply' || post.kind === 'delivery') {
      pushUnique(toReplyPostLike(post));
    } else if (post.kind === 'question' || post.kind === 'note') {
      const text = postTextSummaryForRef(post);
      if (text) {
        pushUnique({
          id: post.id,
          fromMember: post.fromMember ?? undefined,
          text,
          payload: post.payload,
        });
      }
    }
  };

  for (const rawRef of refs) {
    const m = NUMERIC_REF_RE.exec(rawRef);
    if (!m) continue;
    const postId = Number.parseInt(m[1]!, 10);
    if (!Number.isSafeInteger(postId) || postId <= 0 || seenRefIds.has(postId)) continue;
    seenRefIds.add(postId);
    if (seenRefIds.size > ASK_REPLY_MAX_NUMERIC_REFS) break;

    const post = postById.get(postId);
    if (!post || post.kind === 'control' || isPostBlindOrHidden(post) || isWorkerHidden(post.id)) continue;

    if (post.kind === 'gather') {
      const rawIds = post.payload['replyPostIds'];
      let expandedFromIds = false;
      if (Array.isArray(rawIds) && rawIds.length > 0) {
        for (const rawRid of rawIds) {
          if (typeof rawRid !== 'number' || !Number.isSafeInteger(rawRid) || rawRid <= 0) continue;
          const child = postById.get(rawRid);
          if (child && !isPostBlindOrHidden(child) && !isWorkerHidden(child.id) && child.kind !== 'control') {
            appendPost(child);
            expandedFromIds = true;
          }
        }
      }
      if (!expandedFromIds && post.refPostId && !isWorkerHidden(post.refPostId)) {
        for (const rep of allVisibleReplies) {
          if (rep.refPostId === post.refPostId && !isPostBlindOrHidden(rep) && !isWorkerHidden(rep.id)) {
            pushUnique(toReplyPostLike(rep));
            expandedFromIds = true;
          }
        }
      }
      if (!expandedFromIds && Array.isArray(post.payload['replies'])) {
        for (const entry of post.payload['replies']) {
          const liked = embeddedGatherReplyToLike(entry);
          if (liked && !isWorkerHidden(liked.id)) pushUnique(liked);
        }
      }
      continue;
    }

    appendPost(post);
  }
  return out;
}

/** 定位评审或返工回合对应的有效交付帖。 */
export function findDeliveryForReview(
  caseDetail: CaseDetailView,
  turnContext: ProtocolTurnContext | undefined,
  isWorkerHidden: (postId: number | undefined | null) => boolean,
): DeliveryContextLike | null {
  const targetId = turnContext?.deliveryPostId ?? (caseDetail.currentV > 0 ? caseDetail.currentV : undefined);
  if (!targetId || isWorkerHidden(targetId)) return null;
  const post = caseDetail.posts.find((p) => p.id === targetId && p.kind === 'delivery');
  if (!post || isWorkerHidden(post.id)) return null;
  return {
    sourceRunId: post.sourceRunId ?? undefined,
    payload: post.payload,
  };
}

/** 按单个 gather 广播精确解析选中答卷（replyPostIds 优先 -> 独立 reply -> 历史仅内嵌 payload.replies）。 */
function resolveGatherBroadcastReplies(params: {
  readonly gatherPost: PostView;
  readonly postById: ReadonlyMap<number, PostView>;
  readonly allVisibleReplies: readonly PostView[];
  readonly isWorkerHidden: (postId: number | undefined | null) => boolean;
}): readonly ReplyPostLike[] {
  const { gatherPost, postById, allVisibleReplies, isWorkerHidden } = params;
  const rawIds = gatherPost.payload['replyPostIds'];
  if (Array.isArray(rawIds) && rawIds.length > 0) {
    const selected: ReplyPostLike[] = [];
    const seen = new Set<number>();
    for (const rawId of rawIds) {
      if (typeof rawId !== 'number' || !Number.isSafeInteger(rawId) || rawId <= 0 || seen.has(rawId)) continue;
      seen.add(rawId);
      const post = postById.get(rawId);
      if (post && !post.hidden && !post.blindPending && !isWorkerHidden(post.id)) {
        selected.push(toReplyPostLike(post));
      }
    }
    return selected;
  }

  const standalone = gatherPost.refPostId
    ? allVisibleReplies
        .filter(
          (p) =>
            p.refPostId === gatherPost.refPostId &&
            !p.hidden &&
            !p.blindPending &&
            !isWorkerHidden(p.id),
        )
        .map(toReplyPostLike)
    : [];
  if (standalone.length > 0) {
    return standalone;
  }

  // 兼容样本 B 等仅在 gather.payload.replies 保存公开评审意见的历史案（保留无有效 postId 的答卷）
  const embeddedRaw = gatherPost.payload['replies'];
  if (Array.isArray(embeddedRaw) && embeddedRaw.length > 0) {
    return embeddedRaw
      .map((entry) => embeddedGatherReplyToLike(entry))
      .filter((item): item is ReplyPostLike => item !== null && !isWorkerHidden(item.id));
  }
  return [];
}

/** 单独收集 ask_return 本次 askPostId 对应的已公开答疑回复（与原阶段公开历史解耦，避免冷启返航丢失原阶段必需工件）。 */
export function collectAskReturnRepliesForTurn(params: {
  readonly allVisibleReplies: readonly PostView[];
  readonly via?: ProtocolTurnContext['via'];
  readonly turnContext?: ProtocolTurnContext;
  readonly runInput: Record<string, unknown>;
  readonly isWorkerHidden: (postId: number | undefined | null) => boolean;
}): readonly ReplyPostLike[] {
  const { allVisibleReplies, via, turnContext, runInput, isWorkerHidden } = params;
  if (via !== 'ask_return') return [];
  const askPostId =
    typeof runInput['askPostId'] === 'number'
      ? (runInput['askPostId'] as number)
      : turnContext?.solicitPostId;
  if (!askPostId) return [];
  return allVisibleReplies
    .filter((p) => p.refPostId === askPostId && !p.hidden && !p.blindPending && !isWorkerHidden(p.id))
    .map(toReplyPostLike);
}

/** 收集当前回合按盲审可见性与阶段规则可注入的原阶段候选答卷列表（ask_return 不再截断原阶段必需工件）。 */
export function collectVisibleRepliesForTurn(params: {
  readonly caseDetail: CaseDetailView;
  readonly allVisibleReplies: readonly PostView[];
  readonly stage: ProtocolTurnContext['stage'];
  readonly via?: ProtocolTurnContext['via'];
  readonly turnContext?: ProtocolTurnContext;
  readonly runInput: Record<string, unknown>;
  readonly isFormalBlind: boolean;
  readonly historyVisibility: TurnHistoryVisibility;
  readonly workerVis: BlindVisibilityContext;
  readonly isWorkerHidden: (postId: number | undefined | null) => boolean;
}): readonly ReplyPostLike[] {
  const {
    caseDetail,
    allVisibleReplies,
    stage,
    via,
    turnContext,
    runInput,
    isFormalBlind,
    historyVisibility,
    workerVis,
    isWorkerHidden,
  } = params;

  // 硬隔离：正式盲审（historyVisibility='isolated'）或 self_only 绝不透出其他成员回复或临时问询！
  if (isFormalBlind || historyVisibility === 'isolated' || historyVisibility === 'self_only') {
    return [];
  }

  // ask_reply：默认不注入无关历史；仅按显式数字 refs（#N/N）展开同案 Worker 可见非控制帖
  if (via === 'ask_reply') {
    return collectReferencedPostsForAskReply({
      caseDetail,
      allVisibleReplies,
      refs: readStringArray(runInput['refs']),
      isWorkerHidden,
    });
  }

  const postById = new Map<number, PostView>();
  for (const p of caseDetail.posts) postById.set(p.id, p);
  for (const p of allVisibleReplies) {
    if (!postById.has(p.id)) postById.set(p.id, p);
  }

  // rework（含 via='ask_return' 冷启返航）：精确消费当版广播 gather 选中集与历史仅内嵌 replies 兼容路径
  if (stage === 'rework') {
    const broadcastId =
      turnContext?.broadcastPostId ??
      (typeof runInput['broadcastPostId'] === 'number' ? runInput['broadcastPostId'] : undefined);
    const gatherPost = broadcastId
      ? caseDetail.posts.find((p) => p.id === broadcastId && p.kind === 'gather')
      : [...caseDetail.posts]
          .reverse()
          .find((p) => p.kind === 'gather' && p.payload['kind'] !== 'ask_gather');
    return gatherPost
      ? resolveGatherBroadcastReplies({ gatherPost, postById, allVisibleReplies, isWorkerHidden })
      : [];
  }

  // salon_turn（含 via='ask_return' 冷启返航）或持久非盲 consult 续聊：按真实时间线合并广播选中集与公开回复（严禁把 ask_reply 混作公开发言）
  const shouldCollectPublicTimeline =
    historyVisibility === 'public_history' ||
    (via === 'ask_return' && (stage === 'salon_turn' || stage === 'consult'));
  if (shouldCollectPublicTimeline) {
    const askPostIds = new Set<number>();
    for (const p of caseDetail.posts) {
      if (p.kind === 'question' && p.payload['kind'] === 'ask') {
        askPostIds.add(p.id);
      }
    }
    const latestGatherBySolicit = new Map<number, PostView>();
    for (const p of caseDetail.posts) {
      if (p.kind !== 'gather' || p.payload['kind'] === 'ask_gather' || p.refPostId === null) continue;
      latestGatherBySolicit.set(p.refPostId, p);
    }

    const timeline: Array<{ readonly order: number; readonly subOrder: number; readonly item: ReplyPostLike }> = [];
    const orderedGathers = [...latestGatherBySolicit.values()].sort((a, b) => a.id - b.id);
    for (const gatherPost of orderedGathers) {
      if (gatherPost.refPostId !== null && workerVis.unpublishedSolicitIds.has(gatherPost.refPostId)) {
        continue;
      }
      const selected = resolveGatherBroadcastReplies({
        gatherPost,
        postById,
        allVisibleReplies,
        isWorkerHidden,
      });
      for (let idx = 0; idx < selected.length; idx += 1) {
        timeline.push({ order: gatherPost.id, subOrder: idx, item: selected[idx]! });
      }
    }

    for (const p of allVisibleReplies) {
      if (p.hidden || p.blindPending || isWorkerHidden(p.id)) continue;
      if (p.payload['via'] === 'ask_reply' || p.payload['inline'] === true) continue;
      if (p.refPostId !== null) {
        if (askPostIds.has(p.refPostId)) continue;
        if (workerVis.unpublishedSolicitIds.has(p.refPostId)) continue;
        if (latestGatherBySolicit.has(p.refPostId)) continue;
      }
      timeline.push({ order: p.id, subOrder: 0, item: toReplyPostLike(p) });
    }

    timeline.sort((a, b) => a.order - b.order || a.subOrder - b.subOrder);
    const result: ReplyPostLike[] = [];
    const seenIds = new Set<number>();
    for (const entry of timeline) {
      const id = entry.item.id;
      if (typeof id === 'number') {
        if (seenIds.has(id)) continue;
        seenIds.add(id);
      }
      result.push(entry.item);
    }

    return result;
  }

  return [];
}
