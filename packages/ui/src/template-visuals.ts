// packages/ui/src/template-visuals.ts — 模板微图纯逻辑统一出口（blockingBlind 齐卷三态 + 重导出 review-loop-visuals 与 salon-visuals；零 DOM、零 React）

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardEmbeddedCaseRun,
} from '@ovsr/protocol/ui';
import {
  ACTIVE_RUN_STATUSES,
  INCOMPLETE_RUN_STATUSES,
  dedupeStrings,
  pickLatestRun,
  readMemberStr,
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
      return { label: '征询中等待齐卷', tone: 'info' };
    case 'ready_to_publish':
      return { label: '已齐卷待主对话 publish', tone: 'green' };
    case 'failed_incomplete':
      return { label: '未齐卷存在失败/中断席位', tone: 'red' };
  }
}

function mapNeutralBlindSeatStatus(run: BoardEmbeddedCaseRun | null): {
  status: BlindSeatSubmissionStatus;
  label: string;
  tone: VisualTone;
} {
  if (!run) {
    return { status: 'pending', label: '待命', tone: 'neutral' };
  }
  if (run.status === 'completed') {
    return { status: 'submitted', label: '已交卷', tone: 'green' };
  }
  if (ACTIVE_RUN_STATUSES.has(run.status)) {
    return { status: 'reviewing', label: '评审中', tone: 'info' };
  }
  if (INCOMPLETE_RUN_STATUSES.has(run.status)) {
    return { status: 'incomplete', label: '未完成', tone: 'red' };
  }
  return { status: 'pending', label: '待命', tone: 'neutral' };
}

/**
 * 推导 blockingBlind 齐卷三态进度条（严守盲审零泄漏：仅读取 memberId 与运行中性状态，
 * 绝不读取任何盲审帖正文、preview、outcome、verdict 或 ask_human 选项）。
 */
export function deriveBlockingBlindVisual(
  compact: Pick<BoardCompactCaseProjection, 'blockingBlind' | 'segment'>,
  full?: Pick<BoardCaseDetailProjection, 'members' | 'posts' | 'runs'> | null,
): BlockingBlindVisual | null {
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

  // 目标评审席位优先级：solicitPost.toMembers -> role === 'reviewer' 成员 -> triggerPostId === solicitPostId 的 runs
  let targetSeats: readonly string[] = [];
  if (solicitPostId !== null) {
    const solicitPost = posts.find((p) => p.id === solicitPostId);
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
        ? runs.filter((r) => r.triggerPostId === solicitPostId)
        : runs.filter((r) => r.purpose === 'review');
    targetSeats = dedupeStrings(fallbackRuns.map((r) => r.memberId));
  }

  const seats: BlockingBlindSeatProgress[] = targetSeats.map((memberId) => {
    const matchingRuns = runs.filter((r) => {
      if (r.memberId !== memberId) return false;
      if (solicitPostId !== null) {
        if (typeof r.triggerPostId === 'number') {
          return r.triggerPostId === solicitPostId;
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
    const latestRun = pickLatestRun(matchingRuns);
    const mapped = mapNeutralBlindSeatStatus(latestRun);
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
    { state: 'in_flight', label: '征询中', active: state === 'in_flight' },
    { state: 'ready_to_publish', label: '已齐卷待 publish', active: state === 'ready_to_publish' },
    { state: 'failed_incomplete', label: '未齐卷异常', active: state === 'failed_incomplete' },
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
