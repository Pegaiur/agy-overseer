// packages/ui/src/review-loop-visuals.ts — review_loop 阶段轨纯逻辑（对齐 protocol-decisions#decideReviewGather 与续跑归并；零 DOM、零 React）

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardEmbeddedCaseRun,
  BoardPostProjection,
} from '@ovsr/protocol/ui';
import { parseTimestampMs } from './formatters.ts';
import {
  ACTIVE_RUN_STATUSES,
  asRecordObj,
  buildRunSolicitPostIdMap,
  dedupeStrings,
  pickLatestRun,
  readMemberStr,
  readPositivePostId,
  readRunTurnContextObj,
  resolveRunSolicitPostId,
  type VisualTone,
} from './visual-helpers.ts';

export type ReviewVisualTone = VisualTone;
export type ReviewRailNodeKind = 'implement' | 'review';
export type ReviewRailNodeStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'unknown'
  | 'cancelled'
  | 'pending';
export type ReviewRailVerdict = 'approved' | 'changes_requested' | 'unverified' | 'blocked';

export interface ReviewLoopRailNode {
  readonly code: string;
  readonly kind: ReviewRailNodeKind;
  readonly label: string;
  readonly segment: number;
  readonly seatCount: number;
  readonly runCount: number;
  readonly runIds: readonly string[];
  readonly memberIds: readonly string[];
  readonly triggerPostId: number | null;
  readonly status: ReviewRailNodeStatus;
  readonly statusLabel: string;
  readonly dotClass: string;
  readonly verdict: ReviewRailVerdict | null;
  readonly verdictLabel: string | null;
  readonly verdictTone: ReviewVisualTone | null;
}

export interface ReviewLoopRailVisual {
  readonly nodes: readonly ReviewLoopRailNode[];
}

function readNonNegativeInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return value;
  }
  return null;
}

function runOrderTimestamp(run: BoardEmbeddedCaseRun): number {
  const raw = run.createdAt ?? run.startedAt ?? run.updatedAt ?? run.endedAt;
  const ms = parseTimestampMs(raw);
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

function isExcludedPeerAskRun(
  run: BoardEmbeddedCaseRun,
  trigPost: BoardPostProjection | undefined,
  runTc: Record<string, unknown> | null,
): boolean {
  if (run.purpose === 'ask') return true;
  if (runTc?.['via'] === 'ask_reply') return true;
  if (trigPost?.payload['kind'] === 'ask' || trigPost?.payload['via'] === 'ask_reply') {
    return true;
  }
  return false;
}

function classifyReviewLoopRunKind(
  run: BoardEmbeddedCaseRun,
  memberRoleById: ReadonlyMap<string, string>,
  trigPost: BoardPostProjection | undefined,
  runTc: Record<string, unknown> | null,
): ReviewRailNodeKind | null {
  if (isExcludedPeerAskRun(run, trigPost, runTc)) return null;

  const stage =
    typeof trigPost?.payload['stage'] === 'string'
      ? trigPost.payload['stage']
      : typeof runTc?.['stage'] === 'string'
        ? runTc['stage']
        : null;
  if (stage === 'review') return 'review';
  if (stage === 'implement' || stage === 'rework') return 'implement';

  if (run.purpose === 'review') return 'review';
  if (run.purpose === 'implement' || run.purpose === 'rework') return 'implement';
  if (typeof run.purpose === 'string' && run.purpose.trim().length > 0) {
    return null;
  }
  const role = memberRoleById.get(run.memberId);
  if (role === 'reviewer') return 'review';
  if (role === 'author') return 'implement';
  if (run.access === 'write') return 'implement';
  if (trigPost && (trigPost.kind === 'solicit' || trigPost.payload['kind'] === 'solicit')) {
    return 'review';
  }
  return 'implement';
}

function aggregateRailNodeStatus(runs: readonly BoardEmbeddedCaseRun[]): {
  status: ReviewRailNodeStatus;
  label: string;
  dotClass: string;
} {
  if (runs.some((r) => ACTIVE_RUN_STATUSES.has(r.status))) {
    return { status: 'running', label: '进行中', dotClass: 'dot-warn' };
  }
  // 按原席位取最新尝试判定节点状态（跨段补跑成功后不再因历史失败尝试永久滞留失败态）
  const runsByMember = new Map<string, BoardEmbeddedCaseRun[]>();
  for (const r of runs) {
    const list = runsByMember.get(r.memberId);
    if (list) list.push(r);
    else runsByMember.set(r.memberId, [r]);
  }
  const latestPerSeat: BoardEmbeddedCaseRun[] = [];
  for (const seatRuns of runsByMember.values()) {
    const latest = pickLatestRun(seatRuns);
    if (latest) latestPerSeat.push(latest);
  }
  if (latestPerSeat.some((r) => r.status === 'unknown')) {
    return { status: 'unknown', label: '未停稳', dotClass: 'dot-err' };
  }
  if (latestPerSeat.some((r) => r.status === 'failed' || r.status === 'blocked')) {
    return { status: 'failed', label: '异常', dotClass: 'dot-err' };
  }
  if (latestPerSeat.some((r) => r.status === 'cancelled')) {
    return { status: 'cancelled', label: '已取消', dotClass: 'dot-muted' };
  }
  if (latestPerSeat.length > 0 && latestPerSeat.every((r) => r.status === 'completed')) {
    return { status: 'completed', label: '已完成', dotClass: 'dot-ok' };
  }
  return { status: 'pending', label: '待命', dotClass: 'dot-muted' };
}

interface AnalyzedReviewReply {
  readonly blocked: boolean;
  readonly invalidOrUnverified: boolean;
  readonly changesRequested: boolean;
  readonly explicitApproved: boolean;
}

function analyzePublicReviewReply(payload: Readonly<Record<string, unknown>>): AnalyzedReviewReply {
  const parsedAction = asRecordObj(payload['parsedAction']);
  const innerAction = asRecordObj(parsedAction?.['action']) ?? asRecordObj(payload['action']);
  const actionName =
    typeof innerAction?.['action'] === 'string' && innerAction['action'].trim().length > 0
      ? innerAction['action'].trim().toLowerCase()
      : typeof payload['action'] === 'string' && payload['action'].trim().length > 0
        ? payload['action'].trim().toLowerCase()
        : null;

  let outcome: string | null = null;
  if (typeof innerAction?.['outcome'] === 'string' && innerAction['outcome'].trim().length > 0) {
    outcome = innerAction['outcome'].trim().toLowerCase();
  } else {
    for (const key of ['outcome', 'verdict'] as const) {
      const val = payload[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        outcome = val.trim().toLowerCase();
        break;
      }
    }
  }

  const rawErr = payload['actionError'];
  const hasActionError =
    (rawErr !== undefined && rawErr !== null && rawErr !== '') || parsedAction?.['ok'] === false;
  const isImplicit = parsedAction ? parsedAction['implicit'] === true : false;

  if (outcome === 'blocked') {
    return { blocked: true, invalidOrUnverified: false, changesRequested: false, explicitApproved: false };
  }
  if (
    hasActionError ||
    isImplicit ||
    actionName === 'ask_human' ||
    (actionName !== null && actionName !== 'complete' && actionName !== 'review') ||
    outcome === null ||
    outcome === 'unverified'
  ) {
    return { blocked: false, invalidOrUnverified: true, changesRequested: false, explicitApproved: false };
  }
  if (outcome === 'changes_requested' || outcome === 'rework') {
    return { blocked: false, invalidOrUnverified: false, changesRequested: true, explicitApproved: false };
  }
  if (outcome === 'approve' || outcome === 'approved') {
    return { blocked: false, invalidOrUnverified: false, changesRequested: false, explicitApproved: true };
  }
  return { blocked: false, invalidOrUnverified: true, changesRequested: false, explicitApproved: false };
}

function isUnavailableReviewBasis(raw: unknown): boolean {
  const obj = asRecordObj(raw);
  return obj?.['kind'] === 'unavailable';
}

/**
 * 核对当前评审征询关联的交付依据（reviewBasis）：
 * 对齐 protocol-decisions.ts:146-151，交付依据为 unavailable 时即便全员显式批准也必须降级为待核实（review_unverified）。
 */
function hasUnavailableDeliveryBasis(params: {
  readonly posts: readonly BoardPostProjection[];
  readonly postsById: ReadonlyMap<number, BoardPostProjection>;
  readonly runs: readonly BoardEmbeddedCaseRun[];
  readonly solicitPost: BoardPostProjection | undefined;
  readonly triggerPostId: number | null;
  readonly replies: Iterable<BoardPostProjection>;
}): boolean {
  const { posts, postsById, runs, solicitPost, triggerPostId, replies } = params;
  if (solicitPost && isUnavailableReviewBasis(solicitPost.payload['reviewBasis'])) {
    return true;
  }

  const deliveryIds = new Set<number>();
  const addDeliveryId = (raw: unknown): void => {
    const id = readPositivePostId(raw);
    if (id !== null) deliveryIds.add(id);
  };

  if (solicitPost) {
    addDeliveryId(solicitPost.payload['deliveryPostId']);
    if (typeof solicitPost.refPostId === 'number') {
      const refPost = postsById.get(solicitPost.refPostId);
      if (refPost?.kind === 'delivery') deliveryIds.add(refPost.id);
    }
  }

  for (const run of runs) {
    const tc = readRunTurnContextObj(run);
    addDeliveryId(tc?.['deliveryPostId']);
  }

  for (const reply of replies) {
    if (isUnavailableReviewBasis(reply.payload['reviewBasis'])) return true;
    addDeliveryId(reply.payload['deliveryPostId']);
  }

  if (triggerPostId !== null) {
    for (const post of posts) {
      if (
        (post.kind === 'gather' || post.kind === 'broadcast') &&
        post.refPostId === triggerPostId &&
        post.payload['kind'] !== 'ask_gather'
      ) {
        if (isUnavailableReviewBasis(post.payload['reviewBasis'])) return true;
        addDeliveryId(post.payload['deliveryPostId']);
      }
    }
  }

  for (const deliveryId of deliveryIds) {
    const deliveryPost = postsById.get(deliveryId);
    if (!deliveryPost || deliveryPost.kind !== 'delivery') continue;
    if (isUnavailableReviewBasis(deliveryPost.payload['reviewBasis'])) {
      return true;
    }
  }

  return false;
}

/**
 * 对齐 protocol-decisions.ts#decideReviewGather 聚合评审阶段结论：
 * - 按原席位（solicitPost.toMembers ∪ bucket.memberIds）取 id 最大的最新有效答卷判定；
 * - 历史失败尝试或后续失败重跑不得把已有新有效答卷或已通过的同 Q 降级为 unverified；
 * - 任一席缺席 / unverified / 隐式 / !ok / ask_human 或交付依据 unavailable 严禁误报「已通过」。
 */
function resolvePublicReviewVerdict(params: {
  readonly posts: readonly BoardPostProjection[];
  readonly postsById: ReadonlyMap<number, BoardPostProjection>;
  readonly runs: readonly BoardEmbeddedCaseRun[];
  readonly memberIds: readonly string[];
  readonly triggerPostId: number | null;
}): { verdict: ReviewRailVerdict; label: string; tone: ReviewVisualTone } | null {
  const { posts, postsById, runs, memberIds, triggerPostId } = params;
  const nodeRunIds = new Set(runs.map((r) => r.runId));
  const runMemberById = new Map(runs.map((r) => [r.runId, r.memberId]));

  const solicitPost = triggerPostId !== null ? postsById.get(triggerPostId) : undefined;
  const solicitMembers =
    solicitPost && Array.isArray(solicitPost.toMembers)
      ? solicitPost.toMembers.filter((m): m is string => typeof m === 'string')
      : [];
  const expectedSeats = dedupeStrings([...solicitMembers, ...memberIds]);
  const expectedSeatSet = new Set(expectedSeats);

  const latestReplyBySeat = new Map<string, BoardPostProjection>();
  for (const post of posts) {
    if (post.kind !== 'reply') continue;
    if (post.payload['via'] === 'ask_reply') continue;
    const matchedByRun = typeof post.sourceRunId === 'string' && nodeRunIds.has(post.sourceRunId);
    const matchedByRef = triggerPostId !== null && post.refPostId === triggerPostId;
    const matchedBySolicit =
      triggerPostId !== null && post.payload['solicitPostId'] === triggerPostId;
    if (!matchedByRun && !matchedByRef && !matchedBySolicit) continue;

    const seatId =
      (typeof post.fromMember === 'string' && post.fromMember.trim().length > 0
        ? post.fromMember.trim()
        : null) ??
      (typeof post.sourceRunId === 'string' ? (runMemberById.get(post.sourceRunId) ?? null) : null);
    if (!seatId) continue;
    if (expectedSeatSet.size > 0 && !expectedSeatSet.has(seatId)) continue;
    const existing = latestReplyBySeat.get(seatId);
    if (!existing || post.id > existing.id) {
      latestReplyBySeat.set(seatId, post);
    }
  }

  if (latestReplyBySeat.size === 0) return null;

  let sawBlocked = false;
  let sawInvalidOrUnverified = false;
  let sawChangesRequested = false;
  let allExplicitApproved = expectedSeats.length > 0;

  if (expectedSeats.some((seat) => !latestReplyBySeat.has(seat))) {
    sawInvalidOrUnverified = true;
    allExplicitApproved = false;
  }

  for (const reply of latestReplyBySeat.values()) {
    const analyzed = analyzePublicReviewReply(reply.payload);
    if (analyzed.blocked) sawBlocked = true;
    if (analyzed.invalidOrUnverified) sawInvalidOrUnverified = true;
    if (analyzed.changesRequested) sawChangesRequested = true;
    if (!analyzed.explicitApproved) allExplicitApproved = false;
  }

  if (sawBlocked) return { verdict: 'blocked', label: '已阻断', tone: 'red' };
  if (sawInvalidOrUnverified) return { verdict: 'unverified', label: '待核实', tone: 'amber' };
  if (sawChangesRequested) return { verdict: 'changes_requested', label: '需返工', tone: 'amber' };
  if (allExplicitApproved) {
    if (
      hasUnavailableDeliveryBasis({
        posts,
        postsById,
        runs,
        solicitPost,
        triggerPostId,
        replies: latestReplyBySeat.values(),
      })
    ) {
      return { verdict: 'unverified', label: '待核实', tone: 'amber' };
    }
    return { verdict: 'approved', label: '已通过', tone: 'green' };
  }
  return { verdict: 'unverified', label: '待核实', tone: 'amber' };
}

/**
 * 推导 review_loop 阶段轨（I1 → R1 → I2 → R2 ...）：
 * - 排除 ask_reply 子 Run；同 (stage/cycle) 或首轮评审前的 ask_return/handover 续跑合并入同一 Ik 节点；
 * - 正式评审按真实 solicitPostId 跨 segment 聚合（不把 segment 混入分组键），避免跨段补跑拆裂；
 * - 按原席位最新有效答卷判定结论，不再对盲审节点强制遮罩隐藏。
 */
export function deriveReviewLoopRail(
  compact: Pick<BoardCompactCaseProjection, 'template' | 'blindReviewPending' | 'blockingBlind'>,
  full: Pick<BoardCaseDetailProjection, 'members' | 'posts' | 'runs'>,
): ReviewLoopRailVisual | null {
  if (compact.template !== 'review_loop') return null;

  const memberRoleById = new Map<string, string>();
  for (const m of full.members) {
    const id = readMemberStr(m, ['id']);
    const role = readMemberStr(m, ['role']);
    if (id && role) memberRoleById.set(id, role);
  }
  const postsById = new Map<number, BoardPostProjection>();
  for (const p of full.posts) {
    postsById.set(p.id, p);
  }
  const runSolicitMap = buildRunSolicitPostIdMap(full.posts, full.runs);

  interface ClassifiedRun {
    readonly run: BoardEmbeddedCaseRun;
    readonly kind: ReviewRailNodeKind;
    readonly segment: number;
    readonly solicitPostId: number | null;
    readonly ts: number;
    readonly index: number;
    readonly trigStage: string | null;
    readonly trigKind: string | null;
    readonly cycle: number | null;
    readonly isExplicitRework: boolean;
  }

  const classified: ClassifiedRun[] = [];
  for (let idx = 0; idx < full.runs.length; idx += 1) {
    const run = full.runs[idx]!;
    const runTc = readRunTurnContextObj(run);
    const resolvedSolicitId = resolveRunSolicitPostId(run, postsById, runSolicitMap);
    const directTrigPost =
      typeof run.triggerPostId === 'number' ? postsById.get(run.triggerPostId) : undefined;
    const trigPost =
      directTrigPost ?? (resolvedSolicitId !== null ? postsById.get(resolvedSolicitId) : undefined);
    const kind = classifyReviewLoopRunKind(run, memberRoleById, trigPost, runTc);
    if (!kind) continue;

    const trigStage =
      typeof trigPost?.payload['stage'] === 'string'
        ? trigPost.payload['stage']
        : typeof runTc?.['stage'] === 'string'
          ? runTc['stage']
          : null;
    const trigKind =
      typeof trigPost?.payload['kind'] === 'string'
        ? trigPost.payload['kind']
        : typeof trigPost?.payload['action'] === 'string'
          ? trigPost.payload['action']
          : (trigPost?.kind ?? null);
    const cycle =
      readNonNegativeInt(trigPost?.payload['cycle']) ?? readNonNegativeInt(runTc?.['cycle']);
    const isExplicitRework =
      trigStage === 'rework' ||
      trigKind === 'rework' ||
      run.purpose === 'rework' ||
      (cycle !== null && cycle > 0);
    const segment =
      typeof run.segment === 'number' && Number.isFinite(run.segment)
        ? run.segment
        : (trigPost?.segment ?? 1);

    classified.push({
      run,
      kind,
      segment,
      solicitPostId: kind === 'review' ? resolvedSolicitId : null,
      ts: runOrderTimestamp(run),
      index: idx,
      trigStage,
      trigKind,
      cycle,
      isExplicitRework,
    });
  }

  classified.sort((a, b) => {
    if (a.segment !== b.segment) return a.segment - b.segment;
    if (a.ts !== b.ts) return a.ts - b.ts;
    const aTrig = a.solicitPostId ?? (typeof a.run.triggerPostId === 'number' ? a.run.triggerPostId : -1);
    const bTrig = b.solicitPostId ?? (typeof b.run.triggerPostId === 'number' ? b.run.triggerPostId : -1);
    if (aTrig !== bTrig) return aTrig - bTrig;
    if (a.kind !== b.kind) return a.kind === 'implement' ? -1 : 1;
    return a.index - b.index;
  });

  interface MutableBucket {
    readonly kind: ReviewRailNodeKind;
    readonly segment: number;
    readonly triggerPostId: number | null;
    cycle: number | null;
    isRework: boolean;
    readonly runs: BoardEmbeddedCaseRun[];
  }

  const buckets: MutableBucket[] = [];
  const reviewBucketByKey = new Map<string, MutableBucket>();
  const implBucketByKey = new Map<string, MutableBucket>();
  let sawReviewBucket = false;

  for (const item of classified) {
    if (item.kind === 'review') {
      // 正式评审按真实 solicitPostId 跨 segment 聚合，绝不混入 segment 避免补跑拆裂节点
      const trigId = item.solicitPostId;
      const key =
        trigId !== null
          ? `review:t${trigId}`
          : item.cycle !== null
            ? `review:c${item.cycle}`
            : `review:${item.segment}:auto`;
      const existing = reviewBucketByKey.get(key);
      if (existing) {
        existing.runs.push(item.run);
      } else {
        const created: MutableBucket = {
          kind: 'review',
          segment: item.segment,
          triggerPostId: trigId,
          cycle: item.cycle,
          isRework: false,
          runs: [item.run],
        };
        reviewBucketByKey.set(key, created);
        buckets.push(created);
        sawReviewBucket = true;
      }
      continue;
    }

    const stageKey =
      item.trigStage === 'rework' || item.trigStage === 'implement'
        ? item.trigStage
        : item.isExplicitRework
          ? 'rework'
          : 'implement';
    const cycleKey = item.cycle !== null ? `impl:${stageKey}:c${item.cycle}` : null;
    const byCycle = cycleKey ? implBucketByKey.get(cycleKey) : undefined;
    if (byCycle) {
      byCycle.runs.push(item.run);
      continue;
    }

    const prev = buckets[buckets.length - 1];
    const canMergeIntoPrevImpl =
      prev !== undefined &&
      prev.kind === 'implement' &&
      ((item.cycle === null && !item.isExplicitRework && !prev.isRework) ||
        (prev.cycle === null && item.cycle === 0 && !item.isExplicitRework && !prev.isRework) ||
        (prev.cycle === null &&
          item.cycle === null &&
          prev.isRework === item.isExplicitRework &&
          prev.segment === item.segment));

    if (canMergeIntoPrevImpl && prev) {
      prev.runs.push(item.run);
      if (prev.cycle === null && item.cycle !== null) {
        prev.cycle = item.cycle;
        if (cycleKey) implBucketByKey.set(cycleKey, prev);
      }
      continue;
    }

    const created: MutableBucket = {
      kind: 'implement',
      segment: item.segment,
      triggerPostId: typeof item.run.triggerPostId === 'number' ? item.run.triggerPostId : null,
      cycle: item.cycle,
      isRework: item.isExplicitRework || sawReviewBucket,
      runs: [item.run],
    };
    buckets.push(created);
    if (cycleKey) implBucketByKey.set(cycleKey, created);
  }

  let implSeq = 0;
  let reviewSeq = 0;

  const nodes: ReviewLoopRailNode[] = buckets.map((bucket) => {
    const isImpl = bucket.kind === 'implement';
    const code = isImpl ? `I${++implSeq}` : `R${++reviewSeq}`;
    const label = isImpl ? (bucket.isRework ? '返工' : '实现') : '评审';
    const memberIds = dedupeStrings(bucket.runs.map((r) => r.memberId));
    const runIds = bucket.runs.map((r) => r.runId);
    const statusInfo = aggregateRailNodeStatus(bucket.runs);

    const isTerminalNode = statusInfo.status !== 'running' && statusInfo.status !== 'pending';
    const verdictInfo =
      bucket.kind === 'review' && isTerminalNode
        ? resolvePublicReviewVerdict({
            posts: full.posts,
            postsById,
            runs: bucket.runs,
            memberIds,
            triggerPostId: bucket.triggerPostId,
          })
        : null;

    return {
      code,
      kind: bucket.kind,
      label,
      segment: bucket.segment,
      seatCount: Math.max(1, memberIds.length),
      runCount: bucket.runs.length,
      runIds,
      memberIds,
      triggerPostId: bucket.triggerPostId,
      status: statusInfo.status,
      statusLabel: statusInfo.label,
      dotClass: statusInfo.dotClass,
      verdict: verdictInfo?.verdict ?? null,
      verdictLabel: verdictInfo?.label ?? null,
      verdictTone: verdictInfo?.tone ?? null,
    };
  });

  return { nodes };
}
