// packages/ui/src/review-basis-delivery.ts — Case 详情交付摘要纯解析（完整性门禁、single 计数防碰撞与结算控制帖原因回溯）

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardEmbeddedCaseRun,
  BoardPostProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import { extractManifestDisclosure, type ManifestDisclosure } from './diff-manifest.ts';
import {
  formatReviewBasisDisplay,
  parseReviewBasis,
  type ReviewBasisDisplay,
} from './review-basis.ts';

export interface CaseDeliveryAttemptInfo {
  readonly postId: number;
  readonly segment: number;
  readonly fromMember: string | null;
  readonly sourceRunId: string | null;
  readonly stage: string | null;
  readonly cycle: number | null;
  readonly status: string | null;
  readonly reason: string | null;
  readonly basis: ReviewBasisDisplay | null;
  readonly disclosure: ManifestDisclosure | null;
}

export interface CaseDeliverySummary {
  readonly hasAnyDelivery: boolean;
  readonly currentV: number;
  readonly incompleteOrStale: boolean;
  readonly incompleteNotice: string | null;
  readonly currentDelivery: CaseDeliveryAttemptInfo | null;
  readonly latestIneffectiveAttempt: CaseDeliveryAttemptInfo | null;
}

export interface DeriveCaseDeliverySummaryInput {
  readonly compact: Pick<
    BoardCompactCaseProjection,
    'caseId' | 'template' | 'blindReviewPending' | 'blockingBlind'
  >;
  readonly full: Pick<
    BoardCaseDetailProjection,
    'caseId' | 'template' | 'currentV' | 'posts' | 'runs' | 'blindReviewPending' | 'blockingBlind'
  > | null;
  readonly postsIncomplete?: boolean;
  readonly detailStale?: boolean;
  readonly runDetails?: Readonly<Record<string, BoardRunDetailProjection>>;
  readonly runs?: readonly BoardRunProjection[];
}

function readNonEmptyStr(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return null;
}

function extractDeliverySourceRunIds(post: BoardPostProjection): readonly string[] {
  const ids: string[] = [];
  const primary = readNonEmptyStr(post.sourceRunId);
  if (primary) ids.push(primary);
  const fromPayload = readNonEmptyStr(post.payload['runId']);
  if (fromPayload && !ids.includes(fromPayload)) ids.push(fromPayload);
  return ids;
}

function isFailedDeliveryPost(
  post: BoardPostProjection,
  embeddedRunById: ReadonlyMap<string, BoardEmbeddedCaseRun>,
): boolean {
  const payloadStatus = readNonEmptyStr(post.payload['status']);
  if (payloadStatus && payloadStatus !== 'completed') return true;
  for (const rid of extractDeliverySourceRunIds(post)) {
    const embedded = embeddedRunById.get(rid);
    if (embedded && embedded.status !== 'completed') return true;
  }
  return false;
}

function findExplicitAcceptedDeliveryPostId(
  posts: readonly BoardPostProjection[],
  currentV: number,
): number | null {
  if (currentV <= 0) return null;
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i]!;
    if (p.kind !== 'control') continue;
    if (p.payload['action'] !== 'close') continue;
    const av = p.payload['acceptedVersion'];
    if (typeof av === 'number' && Number.isSafeInteger(av) && av === currentV) return av;
  }
  return null;
}

function resolveSettlementControlReasonForDelivery(
  posts: readonly BoardPostProjection[],
  deliveryPostId: number,
  sourceRunIds: readonly string[],
): string | null {
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i]!;
    if (p.kind !== 'control') continue;
    const rawExit = p.payload['exit'];
    if (!rawExit || typeof rawExit !== 'object' || Array.isArray(rawExit)) continue;
    const exitObj = rawExit as Record<string, unknown>;
    const rawAnchor = exitObj['anchor'];
    const anchorObj =
      rawAnchor && typeof rawAnchor === 'object' && !Array.isArray(rawAnchor)
        ? (rawAnchor as Record<string, unknown>)
        : null;
    const anchorDeliveryId = anchorObj?.['deliveryPostId'];
    const anchorRunId =
      readNonEmptyStr(anchorObj?.['sourceRunId']) ??
      readNonEmptyStr(anchorObj?.['triggerRunId']);
    const matched =
      anchorDeliveryId === deliveryPostId ||
      (anchorRunId !== null && sourceRunIds.includes(anchorRunId));
    if (!matched) continue;
    const reason = readNonEmptyStr(exitObj['reason']);
    if (reason) return reason;
  }
  return null;
}

function buildDeliveryAttemptInfo(params: {
  readonly post: BoardPostProjection;
  readonly posts: readonly BoardPostProjection[];
  readonly embeddedRunById: ReadonlyMap<string, BoardEmbeddedCaseRun>;
  readonly globalRunById: ReadonlyMap<string, BoardRunProjection>;
}): CaseDeliveryAttemptInfo {
  const { post, posts, embeddedRunById, globalRunById } = params;
  const candidateRunIds = extractDeliverySourceRunIds(post);
  const sourceRunId = candidateRunIds[0] ?? null;
  const embeddedRun = sourceRunId ? embeddedRunById.get(sourceRunId) : undefined;
  const globalRun = sourceRunId ? globalRunById.get(sourceRunId) : undefined;
  const access: 'read' | 'write' =
    globalRun?.access === 'read' || embeddedRun?.access === 'read' ? 'read' : 'write';

  const parsedBasis = parseReviewBasis(post.payload['reviewBasis']);
  const basis = parsedBasis ? formatReviewBasisDisplay(parsedBasis, { access }) : null;
  const disclosure = globalRun ? extractManifestDisclosure(globalRun) : null;

  // 真实生产链路由结算控制帖写入裁决原因，unavailable.reason 独立留在 basis 证据区不混写；
  // 若未生效交付帖自身仅携带常规完卷 reason（如 end_turn/completed），优先回溯关联结算裁决或 deliveryAssessment.reason
  const rawPayloadReason = readNonEmptyStr(post.payload['reason']);
  const isGenericRunCompletionReason =
    rawPayloadReason === 'end_turn' || rawPayloadReason === 'completed';
  const assessmentReason =
    post.payload['deliveryAssessment'] &&
    typeof post.payload['deliveryAssessment'] === 'object' &&
    !Array.isArray(post.payload['deliveryAssessment'])
      ? readNonEmptyStr((post.payload['deliveryAssessment'] as Record<string, unknown>)['reason'])
      : null;
  const controlReason = resolveSettlementControlReasonForDelivery(posts, post.id, candidateRunIds);
  const reason =
    post.payload['effective'] === false && isGenericRunCompletionReason
      ? (controlReason ?? assessmentReason ?? rawPayloadReason)
      : (rawPayloadReason ?? controlReason ?? assessmentReason);

  return {
    postId: post.id,
    segment: post.segment,
    fromMember: readNonEmptyStr(post.fromMember),
    sourceRunId,
    stage: readNonEmptyStr(post.payload['stage']),
    cycle: readNonNegativeInt(post.payload['cycle']),
    status: readNonEmptyStr(post.payload['status']) ?? embeddedRun?.status ?? null,
    reason,
    basis,
    disclosure,
  };
}

/**
 * 推导 Case 详情概览区的「交付摘要」：
 * - 先执行 postsIncomplete / detailStale 完整性门禁，未确认最新详情时绝不将旧帖标为当前有效交付或最近尝试；
 * - 区分 single 递增计数语义与显式 numeric acceptVersion 重采纳，消除整数碰撞错选；
 * - 仅消费命中交付自身的 payload.reviewBasis，结算裁决原因自 control 帖回溯。
 */
export function deriveCaseDeliverySummary(
  input: DeriveCaseDeliverySummaryInput,
): CaseDeliverySummary | null {
  const { full, postsIncomplete = false, detailStale = false } = input;
  if (!full) return null;

  const deliveryPosts = full.posts
    .filter((p) => p.kind === 'delivery')
    .sort((a, b) => a.id - b.id);
  const incompleteOrStale = postsIncomplete || detailStale;
  const incompleteNotice = postsIncomplete
    ? '详情时间线未完整续页至末页，暂不宣称最新交付。'
    : detailStale
      ? '协作版本已更新、详情尚未同步至最新，暂不宣称最新交付。'
      : null;

  if (deliveryPosts.length === 0 && (!incompleteOrStale || full.currentV === 0)) {
    return null;
  }

  // 完整性与陈旧门禁优先于交付挑选：未确认末页/最新修订时不呈现可能过时的“当前有效交付”或“最近尝试”
  if (incompleteOrStale) {
    return {
      hasAnyDelivery: true,
      currentV: full.currentV,
      incompleteOrStale: true,
      incompleteNotice,
      currentDelivery: null,
      latestIneffectiveAttempt: null,
    };
  }

  const embeddedRunById = new Map<string, BoardEmbeddedCaseRun>();
  for (const r of full.runs) {
    embeddedRunById.set(r.runId, r);
  }

  const globalRunById = new Map<string, BoardRunProjection>();
  if (input.runs) {
    for (const r of input.runs) {
      globalRunById.set(r.runId, r);
    }
  }
  if (input.runDetails) {
    for (const [rid, detail] of Object.entries(input.runDetails)) {
      globalRunById.set(rid, detail);
    }
  }

  let currentDelivery: CaseDeliveryAttemptInfo | null = null;

  if (full.currentV > 0) {
    const explicitAcceptedId = findExplicitAcceptedDeliveryPostId(full.posts, full.currentV);
    const useSingleCounterSemantics =
      full.template === 'single' && explicitAcceptedId === null;

    if (useSingleCounterSemantics) {
      // single 递增计数语义（失败归档也会递增 current_v）：绝不按 post.id === currentV 碰撞匹配
      for (let i = deliveryPosts.length - 1; i >= 0; i -= 1) {
        const candidate = deliveryPosts[i]!;
        if (candidate.payload['effective'] === false) continue;
        if (isFailedDeliveryPost(candidate, embeddedRunById)) continue;
        currentDelivery = buildDeliveryAttemptInfo({
          post: candidate,
          posts: full.posts,
          embeddedRunById,
          globalRunById,
        });
        break;
      }
    } else {
      const targetPostId = explicitAcceptedId ?? full.currentV;
      const exactPost = deliveryPosts.find((p) => p.id === targetPostId);
      if (
        exactPost &&
        exactPost.payload['effective'] !== false &&
        !isFailedDeliveryPost(exactPost, embeddedRunById)
      ) {
        currentDelivery = buildDeliveryAttemptInfo({
          post: exactPost,
          posts: full.posts,
          embeddedRunById,
          globalRunById,
        });
      }
    }
  }

  let latestIneffectiveAttempt: CaseDeliveryAttemptInfo | null = null;
  const latestPost = deliveryPosts[deliveryPosts.length - 1]!;
  if (latestPost.id !== currentDelivery?.postId && latestPost.payload['effective'] === false) {
    latestIneffectiveAttempt = buildDeliveryAttemptInfo({
      post: latestPost,
      posts: full.posts,
      embeddedRunById,
      globalRunById,
    });
  }

  return {
    hasAnyDelivery: true,
    currentV: full.currentV,
    incompleteOrStale: false,
    incompleteNotice: null,
    currentDelivery,
    latestIneffectiveAttempt,
  };
}
