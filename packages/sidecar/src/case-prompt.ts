// packages/sidecar/src/case-prompt.ts — 统一多代理上下文与提示装配（严禁 fallbackPrepareCaseContext，严格盲审隔离）

import type {
  CompiledCaseMember,
  CompiledCasePlan,
  ImageAttachmentSpec,
  ProtocolTurnContext,
} from '@ovsr/protocol';
import {
  prepareCaseContext,
  wrapSourceContextSections,
  type DeliveryContextLike,
  type ReplyPostLike,
  type StaticGuideInput,
} from '@ovsr/drivers';
import type { BlindVisibilityContext, CaseDetailView, PostView, StoreHandle } from '@ovsr/store';
import type { PreparedPromptBundle } from './driver-start-context.ts';
import { collectResumeDeltaChain, type ResumeDeltaChain } from './session-reuse.ts';

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return out.length > 0 ? out : undefined;
}

function asObj(value: unknown): Record<string, unknown> {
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

const ASK_HUMAN_ACTION_HINT =
  '如遇阻塞需人工拍板，可替代 complete 在末尾输出唯一顶层 ```ovsr-action``` JSON：`{"action":"ask_human","question":"...","options":["..."]}`（question 1–2000 字，options 可选 ≤5 项 × ≤200 字）。';

const ASK_REPLY_TITLE_MAX_CHARS = 120;
const ASK_REPLY_MAX_NUMERIC_REFS = 16;
const NUMERIC_REF_RE = /^\s*#?([1-9]\d*)\s*$/;

function sanitizeSingleLineTitle(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > ASK_REPLY_TITLE_MAX_CHARS
    ? `${cleaned.slice(0, ASK_REPLY_TITLE_MAX_CHARS - 1)}…`
    : cleaned;
}

function isPostBlindOrHidden(post: PostView): boolean {
  return post.hidden === true || post.blindPending === true || post.payload['masked'] === true;
}

function postTextSummaryForRef(post: PostView): string | null {
  const p = post.payload;
  for (const key of ['question', 'nextStep', 'message', 'summary', 'text', 'body'] as const) {
    if (typeof p[key] === 'string' && p[key].trim().length > 0) {
      return p[key].trim();
    }
  }
  return null;
}

/** 仅在非盲审 ask_reply 中解析数字 refs（#12 / 12），逐帖核验同案 Worker 可见性并转换为 ReplyPostLike。 */
function collectReferencedPostsForAskReply(params: {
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

function buildActionGuide(params: {
  readonly stage: ProtocolTurnContext['stage'];
  readonly via?: ProtocolTurnContext['via'];
  readonly member?: CompiledCaseMember;
  readonly isBlindTurn: boolean;
  readonly isInlineChild: boolean;
  readonly inlinePeerActive: boolean;
  readonly allowedAskTargets: readonly string[];
}): StaticGuideInput | null {
  const { stage, via, member, isBlindTurn, isInlineChild, inlinePeerActive, allowedAskTargets } = params;
  const lines: string[] = [];

  if (stage === 'review' && isBlindTurn) {
    lines.push(
      '独立盲审完成后，报告末尾必须附带唯一顶层 ```ovsr-action``` JSON 围栏：',
      '- 通过：`{"action":"complete","outcome":"approve"}`',
      '- 退回修改：`{"action":"complete","outcome":"changes_requested"}`',
      '- 证据不足无法验证：`{"action":"complete","outcome":"unverified"}`',
    );
  } else if (stage === 'rework' && via !== 'ask_reply') {
    lines.push(
      '返工完成后，报告末尾附带唯一顶层 ```ovsr-action``` JSON 围栏：',
      '- 已完成修改：`{"action":"complete","outcome":"changed"}`',
      '- 存在争议需裁决：`{"action":"complete","outcome":"disputed"}`',
      '- 确认无需变更：`{"action":"complete","outcome":"no_change"}`',
    );
  } else if (stage === 'implement' && via !== 'ask_reply') {
    lines.push('初次实现完工时末尾仅输出 `{"action":"complete"}`（切勿附带 outcome）。');
  } else if (stage === 'salon_turn' && via !== 'ask_reply') {
    lines.push(
      '公开轮发言结束时，若认为本议题已可收敛请显式输出 `{"action":"complete"}`；若继续讨论则省略或输出其他动作。',
    );
  }

  const isDepth0 = via !== 'ask_reply' && via !== 'handover';
  if (isBlindTurn) {
    // 盲审回合（review / salon_blind / 盲 consult）严格隔离协作者名册与临时直连指引
  } else if (isDepth0) {
    if (inlinePeerActive && allowedAskTargets.length > 0) {
      lines.push(
        `轮内直连已启用：可直接调用 MCP 工具 \`ovsr-peer/ask_peer\` 向白名单成员 [${allowedAskTargets.join(', ')}] 只读问询（问题应尽量自足，必要时通过 refs 附文件路径或 #postId）。`,
      );
    } else if (member && member.canAsk.length > 0) {
      lines.push(
        `回合末可经 \`ovsr-action\` 发起只读问询（目标白名单：[${member.canAsk.join(', ')}]；问题应尽量自足，必要时在 refs 附文件路径或 #postId）：\`{"action":"ask_peer","to":"<memberId>","question":"..."}\``,
      );
    }
    // handover 仅支持回合末 ovsr-action，即使启用轮内直连也必须向具备 canHandover 的成员暴露交接指引
    if (member && member.canHandover.length > 0) {
      lines.push(
        `回合末可经 \`ovsr-action\` 发起单目标交接（目标白名单：[${member.canHandover.join(', ')}]）：\`{"action":"handover","to":"<memberId>","nextStep":"..."}\``,
      );
    }
  } else if (isInlineChild) {
    lines.push('当前为深度 1 轮内只读答疑回合，禁止继续发起 ask_peer、handover 或 ask_human。');
  } else {
    lines.push('当前为深度 1 只读/接手回合，禁止继续发起 ask_peer 或 handover。');
  }

  // 全部非轮内回合均受状态机支持 ask_human（含盲审回合，且不暴露协作者名册）；轮内子 Run 不推进 Case，禁止下发 ask_human
  if (!isInlineChild) {
    lines.push(ASK_HUMAN_ACTION_HINT);
  }

  if (lines.length === 0) return null;
  return { label: '协作动作规范', text: lines.join('\n') };
}

function findDeliveryForReview(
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

function collectVisibleRepliesForTurn(params: {
  readonly caseDetail: CaseDetailView;
  readonly allVisibleReplies: readonly PostView[];
  readonly stage: ProtocolTurnContext['stage'];
  readonly via?: ProtocolTurnContext['via'];
  readonly turnContext?: ProtocolTurnContext;
  readonly runInput: Record<string, unknown>;
  readonly isFormalBlind: boolean;
  readonly workerVis: BlindVisibilityContext;
  readonly isWorkerHidden: (postId: number | undefined | null) => boolean;
}): readonly ReplyPostLike[] {
  const { caseDetail, allVisibleReplies, stage, via, turnContext, runInput, isFormalBlind, workerVis, isWorkerHidden } = params;

  // ask_return：优先透出对应 askPostId 的已公开 ask_gather 回复（合法发起 ask_peer 的回合绝非正式盲审）
  if (via === 'ask_return') {
    const askPostId =
      typeof runInput['askPostId'] === 'number'
        ? runInput['askPostId']
        : turnContext?.solicitPostId;
    if (askPostId) {
      return allVisibleReplies
        .filter((p) => p.refPostId === askPostId && !p.hidden && !p.blindPending && !isWorkerHidden(p.id))
        .map(toReplyPostLike);
    }
  }

  // 硬隔离：正式盲审（正式 review / salon_blind / 盲 consult）绝不透出其他成员回复或临时问询！
  if (isFormalBlind) {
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

  // rework：精确消费广播 gather 选中集（杜绝被替代旧答卷混入返工）与历史仅内嵌 replies 兼容路径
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

  // salon_turn / 持久非盲 consult 续聊：按真实时间线合并广播选中集与公开回复（保序防旧发言挤出最新广播），并显式过滤未广播盲卷
  if (stage === 'salon_turn' || stage === 'consult') {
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
      if (p.refPostId !== null) {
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

/**
 * 唯一多代理上下文装配入口（零 fallbackPrepareCaseContext）：
 * 直接复用 @ovsr/drivers 的 prepareCaseContext + wrapSourceContextSections；
 * 当 contextMode === 'delta' 且存在 resumedFromRunId 时启用精确跨轮去重。
 */
export function buildMultiMemberPromptBundle(params: {
  readonly store: StoreHandle;
  readonly caseId: string;
  readonly segment: number;
  readonly runId: string;
  readonly memberId: string;
  readonly brief: string;
  readonly plan?: CompiledCasePlan;
  readonly entryPaths?: readonly string[];
  readonly imagePaths?: readonly string[];
  readonly scope?: readonly string[];
  readonly runsDir?: string;
  readonly inlinePeerActive: boolean;
  readonly allowedAskTargets: readonly string[];
  readonly contextMode?: 'full' | 'delta';
  readonly resumedFromRunId?: string;
  readonly access?: 'read' | 'write';
}): PreparedPromptBundle & { readonly skipCaseSourceRun?: boolean } {
  const { store } = params;
  // B1 显式 Worker 盲审隔离上下文（不依赖外部视图 hidden 标志！）
  const workerVis = store.getBlindVisibilityContext(params.caseId);
  const isWorkerHidden = (postId: number | undefined | null): boolean =>
    typeof postId === 'number' && !store.isPostVisibleToWorker(workerVis, postId);
  const caseDetail = store.queryCaseDetailAllPosts(params.caseId, { viewer: 'external' });
  const runDetail = store.queryRunDetail(params.runId, 'internal_gather');

  // 定向查询全部 reply 帖（绕过默认 100 帖分页）
  const allVisibleReplies: readonly PostView[] = store.queryAllCaseReplies(params.caseId, 'external');

  const isDelta = params.contextMode === 'delta' && Boolean(params.resumedFromRunId);
  let deltaChain: ResumeDeltaChain | null = null;
  if (isDelta && params.resumedFromRunId) {
    deltaChain = collectResumeDeltaChain({
      store,
      caseId: params.caseId,
      memberId: params.memberId,
      resumedFromRunId: params.resumedFromRunId,
      allReplies: allVisibleReplies,
    });
  }

  const runInput = asObj(runDetail?.input);
  const turnContext = runInput['turnContext'] as ProtocolTurnContext | undefined;
  const stage: ProtocolTurnContext['stage'] =
    turnContext?.stage ??
    (caseDetail?.template === 'consult'
      ? 'consult'
      : caseDetail?.template === 'review_loop'
        ? 'implement'
        : caseDetail?.template === 'salon'
          ? 'salon_turn'
          : 'single');
  const via = turnContext?.via;
  const isAskReply = via === 'ask_reply';
  const isInlineChild = runInput['inlinePeerAsk'] === true;
  const config = caseDetail?.config ?? {};
  const independentReview =
    params.plan?.independentReview ?? config['independentReview'] === true;

  const effectiveEntryPaths = readStringArray(config['entryPaths']) ?? params.entryPaths;
  // ask_reply 瘦身：严禁向答疑子 Run 重复复制父案图片附件（避免流量浪费或触发非图驱动拦截）
  const effectiveImagePaths = isAskReply
    ? undefined
    : (readStringArray(config['imagePaths']) ?? params.imagePaths);
  const effectiveScope = readStringArray(config['scope']) ?? params.scope;

  const member = params.plan?.members.find((m) => m.id === params.memberId);
  const delivery =
    caseDetail && (stage === 'review' || stage === 'rework')
      ? findDeliveryForReview(caseDetail, turnContext, isWorkerHidden)
      : null;

  const consultSolicitPost =
    stage === 'consult' && turnContext?.solicitPostId && caseDetail
      ? caseDetail.posts.find((p) => p.id === turnContext.solicitPostId)
      : undefined;
  const isConsultBlind =
    stage === 'consult' &&
    runInput['resumeKind'] !== 'continue' &&
    runInput['resumeKind'] !== 'answer_human' &&
    (isAskReply
      ? runInput['independentBlind'] === true ||
        (consultSolicitPost ? consultSolicitPost.payload['independentReview'] === true : false)
      : consultSolicitPost
        ? consultSolicitPost.payload['independentReview'] === true
        : runInput['independentBlind'] === true ||
          (runInput['independentBlind'] !== false && independentReview));
  const isFormalBlind =
    (stage === 'review' &&
      runInput['resumeKind'] !== 'continue' &&
      (params.plan?.template !== 'review_loop' || params.plan.reviewers.includes(params.memberId))) ||
    stage === 'salon_blind' ||
    isConsultBlind;

  // 先解析全部候选答卷，再对 delta 连续链已读集做精确差集（保留无有效 postId 的答卷，合法空差集保持为空）
  const candidateReplies = caseDetail
    ? collectVisibleRepliesForTurn({
        caseDetail,
        allVisibleReplies,
        stage,
        via,
        turnContext,
        runInput,
        isFormalBlind,
        workerVis,
        isWorkerHidden,
      })
    : [];

  const replies = deltaChain
    ? candidateReplies.filter(
        (r) =>
          !(
            typeof r.id === 'number' &&
            Number.isSafeInteger(r.id) &&
            r.id > 0 &&
            deltaChain!.seenReplyPostIds.has(r.id)
          ),
      )
    : candidateReplies;

  // 仅本连续链自产交付省略补丁与新增文件正文，保留交付依据、范围与缺口
  const omitDeliveryPatchBody = Boolean(
    deltaChain &&
      delivery?.sourceRunId &&
      deltaChain.chainRunIds.has(delivery.sourceRunId),
  );

  // Case 来源在 ask_reply 或 delta 链内已完整交付相同 sourceRunId:sourceMode 且无 Run 显式来源时省略
  const caseSourceRunId =
    typeof config['sourceRunId'] === 'string' && config['sourceRunId'].trim().length > 0
      ? config['sourceRunId'].trim()
      : undefined;
  const caseSourceMode = config['sourceMode'] === 'changes' ? 'changes' : 'default';
  const hasExplicitRunSource =
    typeof runInput['sourceRunId'] === 'string' && runInput['sourceRunId'].trim().length > 0;
  const skipCaseSourceRun = Boolean(
    !hasExplicitRunSource &&
      (isAskReply ||
        (deltaChain &&
          caseSourceRunId &&
          deltaChain.deliveredSourceKeys.has(`${caseSourceRunId}:${caseSourceMode}`))),
  );

  const staticGuides: StaticGuideInput[] = [];
  const actionGuide = buildActionGuide({
    stage,
    via,
    member,
    isBlindTurn: isFormalBlind,
    isInlineChild,
    inlinePeerActive: params.inlinePeerActive,
    allowedAskTargets: params.allowedAskTargets,
  });
  if (actionGuide) staticGuides.push(actionGuide);

  const priorityReplyPostId =
    (via === 'ask_return' || stage === 'salon_turn' || stage === 'consult') && replies.length > 0
      ? [...replies].reverse().find((r) => typeof r.id === 'number')?.id
      : undefined;

  const effectiveAccess =
    params.access ??
    (runDetail?.access === 'read' || runDetail?.access === 'write' ? runDetail.access : undefined);
  const prepared = prepareCaseContext({
    caseRecord: {
      caseId: params.caseId,
      template: caseDetail?.template ?? params.plan?.template ?? 'single',
      segment: params.segment,
      brief: caseDetail?.brief ?? params.brief,
      title: caseDetail?.title,
      config,
    },
    ...(effectiveAccess ? { access: effectiveAccess } : {}),
    delivery,
    replies,
    staticGuides,
    scope: effectiveScope,
    entryPaths: effectiveEntryPaths,
    runsDir: params.runsDir,
    ...(typeof priorityReplyPostId === 'number' ? { priorityReplyPostId } : {}),
    ...(isAskReply ? { omitBrief: true } : {}),
    ...(isDelta
      ? {
          isDelta: true,
          deltaHeader: '[同一会话增量续聊] 以下仅补充上次发言后的新增材料与本轮指令。',
          omitBrief: true,
          omitScope: true,
          omitStaticGuides: true,
          omitDeliveryPatchBody,
          ...(deltaChain?.previouslyDeliveredEntryPaths
            ? { previouslyDeliveredEntryPaths: deltaChain.previouslyDeliveredEntryPaths }
            : {}),
        }
      : {}),
  });

  const wrappedCase = wrapSourceContextSections(prepared.sections, prepared.mode);

  // 构造本回合具体任务指令（ask_reply / handover / resume message / 首轮简短导语，避免与 wrappedCase 重复注入整段简报）
  const singleLineTitle =
    isAskReply && !isFormalBlind ? sanitizeSingleLineTitle(caseDetail?.title) : null;
  const instructionParts: string[] = [
    `[成员身份] 你是成员 ${params.memberId}（stage=${stage}${via ? `, via=${via}` : ''}${singleLineTitle ? `，协作主题：${singleLineTitle}` : ''}）。`,
  ];
  if (isAskReply && typeof runInput['question'] === 'string') {
    instructionParts.push(`[同伴问询]\n${runInput['question']}`);
    const refs = readStringArray(runInput['refs']);
    if (refs) instructionParts.push(`[相关引用]\n${refs.map((r) => `- ${r}`).join('\n')}`);
  } else if (via === 'handover' && typeof runInput['nextStep'] === 'string') {
    instructionParts.push(`[交接指令]\n${runInput['nextStep']}`);
    const refs = readStringArray(runInput['refs']);
    if (refs) instructionParts.push(`[交接引用]\n${refs.map((r) => `- ${r}`).join('\n')}`);
  } else if (typeof runInput['resumeMessage'] === 'string' && runInput['resumeMessage'].trim().length > 0) {
    instructionParts.push(`[协调者补充指令]\n${runInput['resumeMessage'].trim()}`);
  } else if (isDelta) {
    instructionParts.push(
      stage === 'rework'
        ? '请基于以上新增评审意见与本轮上下文继续修订并交付更新。'
        : '请基于以上新增材料继续本轮协作。',
    );
  } else if (wrappedCase.length > 0) {
    instructionParts.push('请按以上委托简报与协作上下文完成本轮任务。');
  } else {
    instructionParts.push(params.brief);
  }

  // delta 模式省略静态协作指南时，仍须向非轮内回合透出简洁 ask_human 指引，防止持久续聊丢失人工裁决出口
  if (isDelta && !isInlineChild) {
    instructionParts.push(ASK_HUMAN_ACTION_HINT);
  }

  const instructionText = instructionParts.join('\n\n');
  const rawPrompt = wrappedCase.length > 0 ? `${wrappedCase}\n\n${instructionText}` : instructionText;
  const images: readonly ImageAttachmentSpec[] | undefined =
    effectiveImagePaths && effectiveImagePaths.length > 0
      ? effectiveImagePaths.map((imgPath) => ({ path: imgPath }))
      : undefined;

  return {
    rawPrompt,
    caseContextEmbeddedInRawPrompt: true,
    pendingDeliveryMeta: prepared.pendingDeliveryMeta,
    ...(effectiveEntryPaths ? { entryPaths: effectiveEntryPaths } : {}),
    ...(effectiveScope ? { scope: effectiveScope } : {}),
    ...(effectiveImagePaths ? { imagePaths: effectiveImagePaths } : {}),
    ...(images ? { images } : {}),
    ...(skipCaseSourceRun ? { skipCaseSourceRun: true } : {}),
  };
}
