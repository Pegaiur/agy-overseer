// packages/ui/src/blind-visibility.ts — 盲审遮罩文案、未公开征询收集、Run/Post 可见性判定与传递隐藏闭包

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardEmbeddedCaseRun,
  BoardPostProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';

export const BLIND_MASK_NOTICE = '盲审进行中（齐卷广播前已屏蔽内容）' as const;

const BLIND_DERIVED_QUESTION_KINDS: ReadonlySet<string> = new Set([
  'ask_human',
  'ask',
  'handover',
  'ask_return',
]);

/** 判断 Run 是否携带显式盲审隐藏标记（归口 state-merge / controller-detail / blind-visibility 单源判定）。 */
export function isRunExplicitlyBlind(
  run: Pick<BoardRunProjection | BoardEmbeddedCaseRun, 'hidden' | 'blindPending' | 'visibilityReason'> | null | undefined,
): boolean {
  if (!run) return false;
  return (
    run.hidden === true ||
    run.blindPending === true ||
    run.visibilityReason === 'blind_review_pending'
  );
}

/** 比较两次 Case 投影的盲审可见性边界是否发生翻转或征询切换。 */
export function hasCaseBlindVisibilityChanged(
  a: {
    readonly blindReviewPending: boolean;
    readonly blockingBlind: {
      readonly blocked: boolean;
      readonly state: string | null;
      readonly solicitPostId: number | null;
    };
  },
  b: {
    readonly blindReviewPending: boolean;
    readonly blockingBlind: {
      readonly blocked: boolean;
      readonly state: string | null;
      readonly solicitPostId: number | null;
    };
  },
): boolean {
  return (
    a.blindReviewPending !== b.blindReviewPending ||
    a.blockingBlind.blocked !== b.blockingBlind.blocked ||
    a.blockingBlind.state !== b.blockingBlind.state ||
    a.blockingBlind.solicitPostId !== b.blockingBlind.solicitPostId
  );
}

/** 判断 Run 是否处于盲审隐藏保护期（精确按未公开征询 triggerPostId 比对，不误伤已公开历史轮次）。 */
export function isRunBlindHidden(
  run: Pick<
    BoardRunProjection | BoardEmbeddedCaseRun,
    'hidden' | 'blindPending' | 'visibilityReason' | 'triggerPostId' | 'purpose'
  >,
  parentCase?: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'> | null,
  unpublishedSolicitIds?: ReadonlySet<number>,
): boolean {
  if (isRunExplicitlyBlind(run)) {
    return true;
  }
  if (!parentCase && (!unpublishedSolicitIds || unpublishedSolicitIds.size === 0)) {
    return false;
  }

  const solicitId = parentCase?.blockingBlind?.solicitPostId ?? null;
  if (typeof run.triggerPostId === 'number') {
    if (unpublishedSolicitIds && unpublishedSolicitIds.has(run.triggerPostId)) {
      return true;
    }
    if (solicitId !== null && run.triggerPostId === solicitId) {
      return true;
    }
    // 明确携带其他已公开征询的 triggerPostId（如 R1），严禁误判为 R2 盲审隐藏
    return false;
  }

  // 仅在缺失 triggerPostId 时作为保守兜底
  if (parentCase?.blockingBlind?.blocked === true && run.purpose === 'review') {
    return true;
  }
  return false;
}

/**
 * 判断 Post 是否应因盲审屏蔽（即使缺少显式 hidden 标记）：
 * 覆盖 reply、delivery、真实 Store 结构的 question 派生帖（payload.kind 属 ask_human/ask/handover/ask_return）
 * 以及任何 sourceRunId 归属盲审隐藏 Run 的帖。
 */
export function isPostBlindHidden(
  post: BoardPostProjection,
  caseItem?: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'> | null,
  blindSolicitIds?: ReadonlySet<number>,
  blindRunIds?: ReadonlySet<string>,
  blindPostIds?: ReadonlySet<number>,
): boolean {
  if (blindPostIds?.has(post.id)) return true;
  if (post.hidden === true || post.blindPending === true) return true;
  if (post.payload['blindPending'] === true || post.payload['reason'] === 'blind_review_pending') {
    return true;
  }
  if (typeof post.sourceRunId === 'string' && blindRunIds?.has(post.sourceRunId)) {
    return true;
  }

  const payloadKind = typeof post.payload['kind'] === 'string' ? post.payload['kind'] : '';
  const isBlindDerivedPost =
    post.kind === 'reply' ||
    post.kind === 'delivery' ||
    post.kind === 'ask' ||
    post.kind === 'handover' ||
    (post.kind === 'question' && BLIND_DERIVED_QUESTION_KINDS.has(payloadKind));

  if (!isBlindDerivedPost) return false;

  const activeSolicitId = caseItem?.blockingBlind?.solicitPostId ?? null;
  if (activeSolicitId !== null && post.refPostId === activeSolicitId) {
    return true;
  }
  if (blindSolicitIds && post.refPostId !== null && blindSolicitIds.has(post.refPostId)) {
    return true;
  }
  return false;
}

export interface UiBlindHiddenSets {
  readonly unpublishedSolicitIds: ReadonlySet<number>;
  readonly hiddenPostIds: ReadonlySet<number>;
  readonly hiddenRunIds: ReadonlySet<string>;
}

/** 收集 Case 帖列表中尚未广播公开的独立盲审征询 Post ID（用于前端防御性关联屏蔽）。 */
export function collectUnpublishedBlindSolicitIds(
  posts: readonly BoardPostProjection[],
  caseItem?: Pick<BoardCompactCaseProjection, 'blockingBlind'> | null,
): ReadonlySet<number> {
  const publishedRefs = new Set<number>();
  for (const post of posts) {
    if (
      (post.kind === 'broadcast' || post.kind === 'gather') &&
      post.payload['kind'] !== 'ask_gather' &&
      typeof post.refPostId === 'number'
    ) {
      publishedRefs.add(post.refPostId);
    }
  }
  const unpublished = new Set<number>();
  const blockingSolicitId = caseItem?.blockingBlind?.solicitPostId ?? null;
  if (blockingSolicitId !== null && !publishedRefs.has(blockingSolicitId)) {
    unpublished.add(blockingSolicitId);
  }
  for (const post of posts) {
    if (
      (post.kind === 'solicit' || post.kind === 'question') &&
      post.payload['independentReview'] === true &&
      !publishedRefs.has(post.id)
    ) {
      unpublished.add(post.id);
    }
  }
  return unpublished;
}

/**
 * 统一计算盲审关联隐藏闭环（对齐 Store buildBlindVisibilityContext）：
 * 从未公开独立征询 Q 出发，沿 refPostId / triggerPostId / sourceRunId / parentRunId / originRunId / askPostId / solicitPostId
 * 不动点传播至全部子 ask、子 Run、子回复、ask_return 与 delivery，即使缺少显式 hidden 标记也严格屏蔽。
 */
export function computeBlindHiddenSets(
  posts: readonly BoardPostProjection[],
  runs: readonly BoardEmbeddedCaseRun[],
  caseItem?: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'> | null,
): UiBlindHiddenSets {
  const unpublishedSolicitIds = collectUnpublishedBlindSolicitIds(posts, caseItem);
  const hiddenPostIds = new Set<number>();
  const hiddenRunIds = new Set<string>();

  for (const r of runs) {
    if (isRunBlindHidden(r, caseItem, unpublishedSolicitIds)) {
      hiddenRunIds.add(r.runId);
    }
  }
  for (const p of posts) {
    const isExplicitHidden =
      p.hidden === true ||
      p.blindPending === true ||
      p.payload['blindPending'] === true ||
      p.payload['reason'] === 'blind_review_pending';
    const isDirectFromUnpublished =
      p.refPostId !== null &&
      unpublishedSolicitIds.has(p.refPostId) &&
      p.kind !== 'broadcast' &&
      (p.kind !== 'gather' || p.payload['kind'] === 'ask_gather');
    if (isExplicitHidden || isDirectFromUnpublished) {
      hiddenPostIds.add(p.id);
      if (typeof p.sourceRunId === 'string' && p.sourceRunId.length > 0) {
        hiddenRunIds.add(p.sourceRunId);
      }
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const r of runs) {
      if (hiddenRunIds.has(r.runId)) continue;
      const rawInput = (r as { readonly input?: unknown }).input;
      const inp =
        rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
          ? (rawInput as Record<string, unknown>)
          : null;
      const parentRunId = typeof inp?.['parentRunId'] === 'string' ? inp['parentRunId'] : null;
      const tc =
        inp?.['turnContext'] && typeof inp['turnContext'] === 'object'
          ? (inp['turnContext'] as Record<string, unknown>)
          : null;
      const originRunId = typeof tc?.['originRunId'] === 'string' ? tc['originRunId'] : null;
      const solicitPostId = typeof tc?.['solicitPostId'] === 'number' ? tc['solicitPostId'] : null;

      if (
        (typeof r.triggerPostId === 'number' && hiddenPostIds.has(r.triggerPostId)) ||
        (parentRunId !== null && hiddenRunIds.has(parentRunId)) ||
        (originRunId !== null && hiddenRunIds.has(originRunId)) ||
        (solicitPostId !== null && unpublishedSolicitIds.has(solicitPostId))
      ) {
        hiddenRunIds.add(r.runId);
        changed = true;
      }
    }

    for (const p of posts) {
      if (hiddenPostIds.has(p.id) || unpublishedSolicitIds.has(p.id)) continue;
      const payload = p.payload;
      const parentRunId = typeof payload['parentRunId'] === 'string' ? payload['parentRunId'] : null;
      const originRunId = typeof payload['originRunId'] === 'string' ? payload['originRunId'] : null;
      const askPostId = typeof payload['askPostId'] === 'number' ? payload['askPostId'] : null;
      const solicitPostId = typeof payload['solicitPostId'] === 'number' ? payload['solicitPostId'] : null;
      const nonPublicGather =
        p.kind !== 'broadcast' && (p.kind !== 'gather' || payload['kind'] === 'ask_gather');

      if (
        (typeof p.sourceRunId === 'string' && hiddenRunIds.has(p.sourceRunId)) ||
        (p.refPostId !== null && hiddenPostIds.has(p.refPostId)) ||
        (parentRunId !== null && hiddenRunIds.has(parentRunId)) ||
        (originRunId !== null && hiddenRunIds.has(originRunId)) ||
        (askPostId !== null && hiddenPostIds.has(askPostId)) ||
        (solicitPostId !== null && unpublishedSolicitIds.has(solicitPostId) && nonPublicGather)
      ) {
        hiddenPostIds.add(p.id);
        if (
          typeof p.sourceRunId === 'string' &&
          p.sourceRunId.length > 0 &&
          !hiddenRunIds.has(p.sourceRunId)
        ) {
          hiddenRunIds.add(p.sourceRunId);
        }
        changed = true;
      }
    }
  }

  return { unpublishedSolicitIds, hiddenPostIds, hiddenRunIds };
}

/**
 * 统一判定某次 Run 是否处于盲审隐藏保护期（覆盖主列表、关联运行、Run 详情、产物切片与 fileView 全部出口）：
 * - 先检查显式 hidden / blindPending / visibilityReason / triggerPostId 命中未公开征询；
 * - 若所属 Case 存在已缓存完整详情或预计算隐藏闭包，严格消费完整传递隐藏闭包（computeBlindHiddenSets），
 *   阻断「未公开征询 -> 隐藏提问 -> 无显式 hidden 标记子 Run」在任何出口泄漏。
 */
export function isRunBlindHiddenWithDetail(
  run: Pick<
    BoardRunProjection | BoardEmbeddedCaseRun,
    'runId' | 'hidden' | 'blindPending' | 'visibilityReason' | 'triggerPostId' | 'purpose'
  > & { readonly input?: Readonly<Record<string, unknown>> },
  parentCase?: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'> | null,
  parentCaseDetail?: Pick<
    BoardCaseDetailProjection,
    'blindReviewPending' | 'blockingBlind' | 'posts' | 'runs'
  > | null,
  precomputedSets?: UiBlindHiddenSets | null,
): boolean {
  const effectiveCase = parentCase ?? parentCaseDetail ?? null;
  const sets =
    precomputedSets ??
    (parentCaseDetail
      ? computeBlindHiddenSets(parentCaseDetail.posts, parentCaseDetail.runs, effectiveCase)
      : null);

  if (isRunBlindHidden(run, effectiveCase, sets?.unpublishedSolicitIds)) {
    return true;
  }
  if (!sets) {
    return false;
  }
  if (sets.hiddenRunIds.has(run.runId)) {
    return true;
  }
  if (typeof run.triggerPostId === 'number' && sets.hiddenPostIds.has(run.triggerPostId)) {
    return true;
  }
  const inp = run.input && typeof run.input === 'object' && !Array.isArray(run.input) ? run.input : null;
  const parentRunId = typeof inp?.['parentRunId'] === 'string' ? inp['parentRunId'] : null;
  if (parentRunId !== null && sets.hiddenRunIds.has(parentRunId)) {
    return true;
  }
  const tc =
    inp?.['turnContext'] && typeof inp['turnContext'] === 'object' && !Array.isArray(inp['turnContext'])
      ? (inp['turnContext'] as Record<string, unknown>)
      : null;
  const originRunId = typeof tc?.['originRunId'] === 'string' ? tc['originRunId'] : null;
  if (originRunId !== null && sets.hiddenRunIds.has(originRunId)) {
    return true;
  }
  const solicitPostId = typeof tc?.['solicitPostId'] === 'number' ? tc['solicitPostId'] : null;
  if (solicitPostId !== null && sets.unpublishedSolicitIds.has(solicitPostId)) {
    return true;
  }
  return false;
}

export interface AskHumanOption {
  readonly label: string;
  readonly description: string | null;
}

export interface VisibleAskHumanInfo {
  readonly postId: number;
  readonly question: string;
  readonly options: readonly AskHumanOption[];
}

function normalizeAskHumanOptions(raw: unknown): readonly AskHumanOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AskHumanOption[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      const label = item.trim();
      if (label.length > 0 && !seen.has(label)) {
        seen.add(label);
        out.push({ label, description: null });
      }
      continue;
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>;
      const rawLabel = typeof obj['label'] === 'string' ? obj['label'].trim() : '';
      if (rawLabel.length > 0 && !seen.has(rawLabel)) {
        seen.add(rawLabel);
        const rawDesc = typeof obj['description'] === 'string' ? obj['description'].trim() : '';
        out.push({ label: rawLabel, description: rawDesc.length > 0 ? rawDesc : null });
      }
    }
  }
  return out;
}

function readAskHumanOptionsFromPayload(
  payload: Readonly<Record<string, unknown>>,
): readonly AskHumanOption[] {
  const parsedAction =
    payload['parsedAction'] && typeof payload['parsedAction'] === 'object'
      ? (payload['parsedAction'] as Record<string, unknown>)
      : null;
  if (parsedAction && parsedAction['ok'] !== false) {
    const inner =
      parsedAction['action'] && typeof parsedAction['action'] === 'object'
        ? (parsedAction['action'] as Record<string, unknown>)
        : null;
    if (inner?.['action'] === 'ask_human') {
      const opts = normalizeAskHumanOptions(inner['options']);
      if (opts.length > 0) return opts;
    }
  }

  const topOpts = normalizeAskHumanOptions(payload['options']);
  if (topOpts.length > 0) return topOpts;

  const action =
    payload['action'] && typeof payload['action'] === 'object'
      ? (payload['action'] as Record<string, unknown>)
      : null;
  if (action?.['action'] === 'ask_human') {
    const opts = normalizeAskHumanOptions(action['options']);
    if (opts.length > 0) return opts;
  }

  const askHuman =
    payload['ask_human'] && typeof payload['ask_human'] === 'object'
      ? (payload['ask_human'] as Record<string, unknown>)
      : null;
  if (askHuman) {
    return normalizeAskHumanOptions(askHuman['options']);
  }
  return [];
}

function readAskHumanQuestionFromPayload(
  payload: Readonly<Record<string, unknown>>,
): string | null {
  const parsedAction =
    payload['parsedAction'] && typeof payload['parsedAction'] === 'object'
      ? (payload['parsedAction'] as Record<string, unknown>)
      : null;
  if (parsedAction && parsedAction['ok'] !== false) {
    const inner =
      parsedAction['action'] && typeof parsedAction['action'] === 'object'
        ? (parsedAction['action'] as Record<string, unknown>)
        : null;
    if (inner?.['action'] === 'ask_human' && typeof inner['question'] === 'string') {
      const q = inner['question'].trim();
      if (q.length > 0) return q;
    }
  }

  if (payload['kind'] === 'ask_human' && typeof payload['question'] === 'string') {
    const q = payload['question'].trim();
    if (q.length > 0) return q;
  }

  const action =
    payload['action'] && typeof payload['action'] === 'object'
      ? (payload['action'] as Record<string, unknown>)
      : null;
  if (action?.['action'] === 'ask_human' && typeof action['question'] === 'string') {
    const q = action['question'].trim();
    if (q.length > 0) return q;
  }

  const askHuman =
    payload['ask_human'] && typeof payload['ask_human'] === 'object'
      ? (payload['ask_human'] as Record<string, unknown>)
      : null;
  if (typeof askHuman?.['question'] === 'string' && askHuman['question'].trim().length > 0) {
    return askHuman['question'].trim();
  }
  return null;
}

/** 从单条非盲审帖中提取可见的 ask_human 提问与只读选项列表（盲审隐藏帖一律短路返回 null）。 */
export function extractVisibleAskHumanFromPost(
  post: BoardPostProjection,
  isBlind: boolean,
): VisibleAskHumanInfo | null {
  if (isBlind) return null;
  const question = readAskHumanQuestionFromPayload(post.payload);
  if (!question) return null;
  return {
    postId: post.id,
    question,
    options: readAskHumanOptionsFromPayload(post.payload),
  };
}

/** 提取最新可见的 ask_human 提问与只读选项列表（严格跳过一切盲审隐藏帖及传递关联答卷/派生帖）。 */
export function extractLatestVisibleAskHuman(
  posts: readonly BoardPostProjection[],
  caseItem: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'>,
  runs: readonly BoardEmbeddedCaseRun[] = [],
): VisibleAskHumanInfo | null {
  const { unpublishedSolicitIds, hiddenPostIds, hiddenRunIds } = computeBlindHiddenSets(
    posts,
    runs,
    caseItem,
  );
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const post = posts[i]!;
    const blind = isPostBlindHidden(
      post,
      caseItem,
      unpublishedSolicitIds,
      hiddenRunIds,
      hiddenPostIds,
    );
    const info = extractVisibleAskHumanFromPost(post, blind);
    if (info) return info;
  }
  return null;
}

/** 提取最新可见的 ask_human.question（严格跳过一切盲审隐藏帖及传递关联答卷/派生帖）。 */
export function extractLatestVisibleAskHumanQuestion(
  posts: readonly BoardPostProjection[],
  caseItem: Pick<BoardCompactCaseProjection, 'blindReviewPending' | 'blockingBlind'>,
  runs: readonly BoardEmbeddedCaseRun[] = [],
): string | null {
  return extractLatestVisibleAskHuman(posts, caseItem, runs)?.question ?? null;
}
