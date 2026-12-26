// packages/ui/src/template-visuals.ts — 模板微图纯逻辑统一出口（blockingBlind 齐卷三态 + 重导出 review-loop-visuals 与 salon-visuals；零 DOM、零 React）

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardEmbeddedCaseRun,
} from '@ovsr/protocol/ui';
import {
  ACTIVE_RUN_STATUSES,
  INCOMPLETE_RUN_STATUSES,
  buildRunSolicitPostIdMap,
  dedupeStrings,
  pickLatestRun,
  readMemberStr,
  resolveRunSolicitPostId,
  type VisualTone,
} from './visual-helpers.ts';

export type { VisualTone };
export {
  deriveReviewLoopRail,
  type ReviewLoopRailNode,
  type ReviewLoopRailVisual,
  type ReviewRailNodeKind,
  type ReviewRailNodeStatus,
  type ReviewRailVerdict,
} from './review-loop-visuals.ts';
export {
  deriveSalonConsensusMatrix,
  type SalonConsensusMatrixVisual,
  type SalonConsensusMode,
  type SalonPhase,
  type SalonSeatMatrixRow,
  type SalonSeatRoundStatus,
} from './salon-visuals.ts';

export type BlockingBlindState = 'in_flight' | 'ready_to_publish' | 'failed_incomplete';

export type BlindSeatSubmissionStatus = 'submitted' | 'reviewing' | 'incomplete' | 'pending';

export interface BlockingBlindSeatProgress {
  readonly memberId: string;
  readonly status: BlindSeatSubmissionStatus;
  readonly label: string;
  readonly tone: VisualTone;
  readonly runStatus: string | null;
}

export interface BlockingBlindStageStep {
  readonly state: BlockingBlindState;
  readonly label: string;
  readonly active: boolean;
}

export interface BlockingBlindVisual {
  readonly state: BlockingBlindState;
  readonly stateLabel: string;
  readonly stateTone: VisualTone;
  readonly solicitPostId: number | null;
  readonly steps: readonly BlockingBlindStageStep[];
  readonly seats: readonly BlockingBlindSeatProgress[];
  readonly submittedCount: number;
  readonly inFlightCount: number;
  readonly incompleteCount: number;
  readonly pendingCount: number;
  readonly totalSeats: number;
  readonly progressPercent: number;
}

function resolveBlockingBlindMeta(state: BlockingBlindState): { label: string; tone: VisualTone } {
  switch (state) {
    case 'in_flight':
      return { label: '盲审齐卷中（在途轻提示）', tone: 'info' };
    case 'ready_to_publish':
      return { label: '已齐卷待主对话 publish', tone: 'green' };
    case 'failed_incomplete':
      return { label: '缺卷可补跑或显式公开', tone: 'amber' };
  }
}

function mapBlindSeatStatus(
  latestRun: BoardEmbeddedCaseRun | null,
  hasValidSubmission: boolean,
  hasActiveRun: boolean,
): {
  status: BlindSeatSubmissionStatus;
  label: string;
  tone: VisualTone;
} {
  if (hasValidSubmission) {
    if (hasActiveRun || (latestRun && ACTIVE_RUN_STATUSES.has(latestRun.status))) {
      return { status: 'submitted', label: '已交卷（重跑中）', tone: 'info' };
    }
    if (latestRun && INCOMPLETE_RUN_STATUSES.has(latestRun.status)) {
      return { status: 'submitted', label: '已交卷（最新尝试异常）', tone: 'amber' };
    }
    return { status: 'submitted', label: '已交卷', tone: 'green' };
  }
  if (hasActiveRun) {
    return { status: 'reviewing', label: '评审中', tone: 'info' };
  }
  if (!latestRun) {
    return { status: 'pending', label: '待命', tone: 'neutral' };
  }
  if (latestRun.status === 'completed') {
    return { status: 'submitted', label: '已交卷', tone: 'green' };
  }
  if (INCOMPLETE_RUN_STATUSES.has(latestRun.status)) {
    return { status: 'incomplete', label: '未完成', tone: 'red' };
  }
  return { status: 'pending', label: '待命', tone: 'neutral' };
}

/**
 * 推导 blockingBlind 齐卷三态轻提示进度条：
 * - Case 已结案（closed）或无活跃/未广播阻塞态时返回 null；
 * - 复用 buildRunSolicitPostIdMap 跨 segment 聚合（兼容无 input 且 triggerPostId: null 的补跑投影）；
 * - 严格区分「实际交卷态」与「最新尝试状态」：在途重跑显式显示 reviewing/重跑中，已交卷成员主动重跑失败时保持 submitted 并附注最新尝试异常。
 */
export function deriveBlockingBlindVisual(
  compact: Pick<BoardCompactCaseProjection, 'blockingBlind' | 'segment'> & {
    readonly state?: string;
  },
  full?: Pick<BoardCaseDetailProjection, 'members' | 'posts' | 'runs'> | null,
): BlockingBlindVisual | null {
  if (compact.state === 'closed') return null;
  const rawState = compact.blockingBlind.state;
  const active = compact.blockingBlind.blocked || rawState !== null;
  if (!active) return null;

  const state: BlockingBlindState =
    rawState === 'in_flight' || rawState === 'ready_to_publish' || rawState === 'failed_incomplete'
      ? rawState
      : 'in_flight';
  const solicitPostId = compact.blockingBlind.solicitPostId ?? null;
  const posts = full?.posts ?? [];
  const members = full?.members ?? [];
  const runs = full?.runs ?? [];
  const postsById = new Map(posts.map((p) => [p.id, p]));
  const runSolicitMap = buildRunSolicitPostIdMap(posts, runs);

  // 目标评审席位优先级：solicitPost.toMembers -> role === 'reviewer' 成员 -> solicitPostId 匹配 runs
  let targetSeats: readonly string[] = [];
  if (solicitPostId !== null) {
    const solicitPost = postsById.get(solicitPostId);
    if (solicitPost && Array.isArray(solicitPost.toMembers) && solicitPost.toMembers.length > 0) {
      targetSeats = dedupeStrings(
        solicitPost.toMembers.filter((m): m is string => typeof m === 'string'),
      );
    }
  }
  if (targetSeats.length === 0) {
    targetSeats = dedupeStrings(
      members
        .filter((m) => readMemberStr(m, ['role']) === 'reviewer')
        .map((m) => readMemberStr(m, ['id']) ?? ''),
    );
  }
  if (targetSeats.length === 0) {
    const fallbackRuns =
      solicitPostId !== null
        ? runs.filter((r) => resolveRunSolicitPostId(r, postsById, runSolicitMap) === solicitPostId)
        : runs.filter((r) => r.purpose === 'review');
    targetSeats = dedupeStrings(fallbackRuns.map((r) => r.memberId));
  }

  const solicitReplyPosts =
    solicitPostId !== null
      ? posts.filter(
          (p) =>
            p.kind === 'reply' &&
            p.payload['via'] !== 'ask_reply' &&
            (p.refPostId === solicitPostId || p.payload['solicitPostId'] === solicitPostId),
        )
      : [];
  const solicitHasReplyPosts = solicitReplyPosts.length > 0;

  const seats: BlockingBlindSeatProgress[] = targetSeats.map((memberId) => {
    const matchingRuns = runs.filter((r) => {
      if (r.memberId !== memberId) return false;
      if (solicitPostId !== null) {
        const runSolicitId = resolveRunSolicitPostId(r, postsById, runSolicitMap);
        if (runSolicitId !== null) {
          return runSolicitId === solicitPostId;
        }
        return (
          (r.segment === undefined || r.segment === compact.segment) &&
          (r.purpose === 'review' || r.blindPending === true || r.hidden === true)
        );
      }
      return (
        (r.segment === undefined || r.segment === compact.segment) &&
        (r.purpose === 'review' || r.blindPending === true || r.hidden === true)
      );
    });
    const matchingRunIds = new Set(matchingRuns.map((r) => r.runId));
    const hasReplyPost =
      solicitPostId !== null &&
      posts.some(
        (p) =>
          p.kind === 'reply' &&
          p.payload['via'] !== 'ask_reply' &&
          (p.refPostId === solicitPostId ||
            p.payload['solicitPostId'] === solicitPostId ||
            (typeof p.sourceRunId === 'string' && matchingRunIds.has(p.sourceRunId))) &&
          (p.fromMember === memberId ||
            (typeof p.sourceRunId === 'string' && matchingRunIds.has(p.sourceRunId))),
      );
    const hasCompletedRun = matchingRuns.some((r) => r.status === 'completed');
    // 若存在答卷帖则以真实有效答卷帖为准；若为纯 runs 轻夹具无答卷帖，则回退 completed 尝试保交卷态
    const hasValidSubmission = hasReplyPost || (!solicitHasReplyPosts && hasCompletedRun);

    const activeRun = matchingRuns.find((r) => ACTIVE_RUN_STATUSES.has(r.status)) ?? null;
    const latestRun = activeRun ?? pickLatestRun(matchingRuns);
    const mapped = mapBlindSeatStatus(latestRun, hasValidSubmission, activeRun !== null);
    return {
      memberId,
      status: mapped.status,
      label: mapped.label,
      tone: mapped.tone,
      runStatus: latestRun?.status ?? null,
    };
  });

  const submittedCount = seats.filter((s) => s.status === 'submitted').length;
  const inFlightCount = seats.filter((s) => s.status === 'reviewing').length;
  const incompleteCount = seats.filter((s) => s.status === 'incomplete').length;
  const pendingCount = seats.filter((s) => s.status === 'pending').length;
  const totalSeats = seats.length;
  const progressPercent = totalSeats > 0 ? Math.round((submittedCount / totalSeats) * 100) : 0;
  const meta = resolveBlockingBlindMeta(state);

  const steps: readonly BlockingBlindStageStep[] = [
    { state: 'in_flight', label: '盲审齐卷中', active: state === 'in_flight' },
    { state: 'ready_to_publish', label: '已齐卷待 publish', active: state === 'ready_to_publish' },
    { state: 'failed_incomplete', label: '缺卷可补跑/公开', active: state === 'failed_incomplete' },
  ];

  return {
    state,
    stateLabel: meta.label,
    stateTone: meta.tone,
    solicitPostId,
    steps,
    seats,
    submittedCount,
    inFlightCount,
    incompleteCount,
    pendingCount,
    totalSeats,
    progressPercent,
  };
}
