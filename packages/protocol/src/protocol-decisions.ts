// packages/protocol/src/protocol-decisions.ts — Review 5 级仲裁、Consult 齐卷、返工证据结算与 Salon 统一出口（零 node:*、零 DOM）

import type { CompiledCasePlan } from './case-plan-types.ts';
import type { TerminalRunStatus } from './domain.ts';
import type { ReviewBasis } from './drivers.ts';
import { buildProtocolExitFact, type ProtocolExitFact } from './exit-boundary.ts';
import type { OvsrActionParseResult } from './ovsr-action-validate.ts';

export {
  decideSalonTurn,
  isMessageClearingControlPost,
  reconstructSalonRoundVotes,
  type ControlPostMessageCheckLike,
  type SalonRoundReplyRecord,
  type SalonTurnDecision,
} from './salon-decisions.ts';

export interface GatherReplySample {
  readonly memberId: string;
  readonly postId?: number;
  readonly runId?: string;
  readonly parsedAction: OvsrActionParseResult;
}

export interface ReviewGatherDecisionInput {
  readonly plan: CompiledCasePlan;
  readonly replies: readonly GatherReplySample[];
  readonly reviewBasis?: ReviewBasis | null;
  readonly reworksUsed: number;
  readonly remainingRuns: number;
  readonly lastEffectiveProducerId?: string;
  readonly deliveryPostId?: number;
  readonly solicitPostId?: number;
  readonly broadcastPostId?: number;
  readonly cycle: number;
  readonly nextReworkCycle?: number;
}

export type ReviewGatherDecision =
  | { readonly kind: 'rework'; readonly producerId: string; readonly nextCycle: number; readonly requiredPairedRuns: number }
  | { readonly kind: 'wait'; readonly exitFact: ProtocolExitFact };

/**
 * Review 5 级固定仲裁（命中即停止）：
 * 1. actionError（action_parse_incomplete 优先，否则 invalid_action）；
 * 2. 有效 ask_human；
 * 3. 空答卷、缺/非法 outcome、unverified -> review_unverified；
 * 4. changes_requested -> 先检 maxReworks 再检 1 + reviewers.length 配对预算，否则返工；
 * 5. 全员显式 approve -> unavailable 降为 review_unverified，否则 waiting/converged/review_approved。
 */
export function decideReviewGather(input: ReviewGatherDecisionInput): ReviewGatherDecision {
  const { plan, replies, reviewBasis, reworksUsed, remainingRuns, cycle } = input;
  const baseAnchor = {
    stage: 'review' as const,
    cycle,
    ...(input.deliveryPostId ? { deliveryPostId: input.deliveryPostId } : {}),
    ...(input.solicitPostId ? { solicitPostId: input.solicitPostId } : {}),
    ...(input.broadcastPostId ? { broadcastPostId: input.broadcastPostId } : {}),
  };

  let sawParseIncomplete = false;
  let sawInvalidAction = false;
  for (const r of replies) {
    const p = r.parsedAction;
    if (p.ok) continue;
    if (p.errorCode === 'action_parse_incomplete') sawParseIncomplete = true;
    else if (p.errorCode !== 'missing_outcome' && p.errorCode !== 'invalid_outcome') sawInvalidAction = true;
  }
  if (sawParseIncomplete || sawInvalidAction) {
    return {
      kind: 'wait',
      exitFact: buildProtocolExitFact({
        class: 'needs_ruling',
        reason: sawParseIncomplete ? 'action_parse_incomplete' : 'invalid_action',
        anchor: baseAnchor,
      }),
    };
  }

  const questionPostIds: number[] = [];
  const askerMemberIds: string[] = [];
  for (const r of replies) {
    if (r.parsedAction.ok && r.parsedAction.action?.action === 'ask_human') {
      if (typeof r.postId === 'number' && r.postId >= 1) questionPostIds.push(r.postId);
      askerMemberIds.push(r.memberId);
    }
  }
  if (askerMemberIds.length > 0) {
    return {
      kind: 'wait',
      exitFact: buildProtocolExitFact({
        class: 'needs_ruling',
        reason: 'ask_human',
        anchor: { ...baseAnchor, ...(questionPostIds.length > 0 ? { questionPostIds } : {}), askerMemberIds },
      }),
    };
  }

  if (replies.length === 0) {
    return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }) };
  }

  let sawChangesRequested = false;
  let allExplicitApprove = true;
  for (const r of replies) {
    const p = r.parsedAction;
    if (!p.ok || p.implicit || p.action?.action !== 'complete') {
      return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }) };
    }
    const outcome = p.action.outcome;
    if (outcome === 'approve') continue;
    allExplicitApprove = false;
    if (outcome === 'changes_requested') sawChangesRequested = true;
    else return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }) };
  }

  if (sawChangesRequested) {
    // 非 review_loop 或无写 producer（如 consult/single 恢复评审）绝不触发自动返工，交由人类裁决
    if (plan.template !== 'review_loop' || plan.producers.length === 0) {
      return {
        kind: 'wait',
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'review_changes_requested',
          anchor: baseAnchor,
        }),
      };
    }
    if (reworksUsed >= plan.maxReworks) {
      return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'max_reworks_reached', anchor: baseAnchor }) };
    }
    const requiredPairedRuns = 1 + plan.reviewers.length;
    if (remainingRuns < requiredPairedRuns) {
      return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: baseAnchor }) };
    }
    const producerId =
      input.lastEffectiveProducerId && plan.producers.includes(input.lastEffectiveProducerId)
        ? input.lastEffectiveProducerId
        : (plan.leadMemberId ?? plan.producers[0]!);
    return {
      kind: 'rework',
      producerId,
      nextCycle: Math.max(cycle + 1, input.nextReworkCycle ?? 0),
      requiredPairedRuns,
    };
  }

  if (allExplicitApprove) {
    if (reviewBasis?.kind === 'unavailable') {
      return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }) };
    }
    return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'converged', reason: 'review_approved', anchor: baseAnchor }) };
  }

  return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }) };
}

export type PeerActionFailureSample =
  | string
  | {
      readonly reason: string;
      readonly askerMemberIds?: readonly string[];
      readonly questionPostIds?: readonly number[];
      readonly sourceRunId?: string;
    };

/** Consult 齐卷仲裁：依次处理动作错误、直连失败、ask_human，正常落 waiting/converged/consult_gathered。 */
export function decideConsultGather(input: {
  readonly replies: readonly GatherReplySample[];
  readonly peerActionFailures?: readonly PeerActionFailureSample[];
  readonly solicitPostId?: number;
  readonly broadcastPostId?: number;
}): { readonly exitFact: ProtocolExitFact } {
  const baseAnchor = {
    stage: 'consult' as const,
    ...(input.solicitPostId ? { solicitPostId: input.solicitPostId } : {}),
    ...(input.broadcastPostId ? { broadcastPostId: input.broadcastPostId } : {}),
  };

  let sawParseIncomplete = false;
  let sawInvalidAction = false;
  for (const r of input.replies) {
    if (!r.parsedAction.ok) {
      if (r.parsedAction.errorCode === 'action_parse_incomplete') sawParseIncomplete = true;
      else sawInvalidAction = true;
    }
  }
  if (sawParseIncomplete || sawInvalidAction) {
    return {
      exitFact: buildProtocolExitFact({
        class: 'needs_ruling',
        reason: sawParseIncomplete ? 'action_parse_incomplete' : 'invalid_action',
        anchor: baseAnchor,
      }),
    };
  }
  if (input.peerActionFailures && input.peerActionFailures.length > 0) {
    const first = input.peerActionFailures[0]!;
    const firstReason = typeof first === 'string' ? first : first.reason;
    const isNeedsRuling =
      firstReason === 'budget_exhausted' ||
      firstReason === 'ask_human' ||
      firstReason === 'invalid_action' ||
      firstReason === 'action_parse_incomplete' ||
      firstReason === 'blind_review_pending';
    const mergedAskers: string[] = [];
    const mergedQIds: number[] = [];
    let firstSourceRunId: string | undefined;
    const relevantEntries =
      firstReason === 'ask_human'
        ? input.peerActionFailures.filter((item) => typeof item !== 'string' && item.reason === 'ask_human')
        : [first];
    for (const entry of relevantEntries) {
      if (typeof entry === 'string') continue;
      if (!firstSourceRunId && entry.sourceRunId) firstSourceRunId = entry.sourceRunId;
      for (const m of entry.askerMemberIds ?? []) {
        if (m && !mergedAskers.includes(m)) mergedAskers.push(m);
      }
      for (const qid of entry.questionPostIds ?? []) {
        if (!mergedQIds.includes(qid)) mergedQIds.push(qid);
      }
    }
    return {
      exitFact: buildProtocolExitFact({
        class: isNeedsRuling ? 'needs_ruling' : 'fault',
        reason: firstReason,
        anchor: {
          ...baseAnchor,
          ...(firstSourceRunId ? { sourceRunId: firstSourceRunId } : {}),
          ...(mergedAskers.length > 0 ? { askerMemberIds: mergedAskers } : {}),
          ...(mergedQIds.length > 0 ? { questionPostIds: mergedQIds } : {}),
        },
      }),
    };
  }

  const questionPostIds: number[] = [];
  const askerMemberIds: string[] = [];
  for (const r of input.replies) {
    if (r.parsedAction.ok && r.parsedAction.action?.action === 'ask_human') {
      if (typeof r.postId === 'number' && r.postId >= 1) questionPostIds.push(r.postId);
      askerMemberIds.push(r.memberId);
    }
  }
  if (askerMemberIds.length > 0) {
    return {
      exitFact: buildProtocolExitFact({
        class: 'needs_ruling',
        reason: 'ask_human',
        anchor: { ...baseAnchor, ...(questionPostIds.length > 0 ? { questionPostIds } : {}), askerMemberIds },
      }),
    };
  }

  return { exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: baseAnchor }) };
}

export interface ReworkSettlementDecisionInput {
  readonly runId: string;
  readonly memberId: string;
  readonly runStatus: TerminalRunStatus;
  readonly runReason?: string | null;
  readonly parsedAction: OvsrActionParseResult;
  readonly reviewBasis?: ReviewBasis | null;
  readonly sameAsPreviousDelivery?: boolean;
  readonly cycle: number;
  readonly deliveryPostId?: number;
  readonly broadcastPostId?: number;
  readonly questionPostId?: number;
}

export type ReworkSettlementDecision =
  | { readonly kind: 'trigger_review'; readonly implicitOutcome: boolean }
  | { readonly kind: 'peer_action'; readonly action: 'ask_peer' | 'handover' }
  | { readonly kind: 'wait'; readonly exitFact: ProtocolExitFact };

/** 返工证据结算纯决策（live 须显式 changed、frozen 有变更容忍隐式且零变更/同前版落 rework_no_change、unavailable 落 review_unverified）。 */
export function decideReworkSettlement(input: ReworkSettlementDecisionInput): ReworkSettlementDecision {
  const baseAnchor = {
    stage: 'rework' as const,
    cycle: input.cycle,
    sourceRunId: input.runId,
    ...(input.deliveryPostId ? { deliveryPostId: input.deliveryPostId } : {}),
    ...(input.broadcastPostId ? { broadcastPostId: input.broadcastPostId } : {}),
  };

  if (input.runStatus !== 'completed') {
    const isCancelled = input.runStatus === 'cancelled';
    const reason = isCancelled && input.runReason === 'cancelled_before_send' ? 'cancelled_before_send' : `run_${input.runStatus}`;
    return { kind: 'wait', exitFact: buildProtocolExitFact({ class: isCancelled ? 'interrupted' : 'fault', reason, anchor: baseAnchor }) };
  }

  const p = input.parsedAction;
  if (!p.ok && p.errorCode !== 'missing_outcome') {
    return {
      kind: 'wait',
      exitFact: buildProtocolExitFact({
        class: 'needs_ruling',
        reason: p.errorCode === 'action_parse_incomplete' ? 'action_parse_incomplete' : 'invalid_action',
        anchor: baseAnchor,
      }),
    };
  }

  const act = p.action;
  if (act?.action === 'ask_peer' || act?.action === 'handover') return { kind: 'peer_action', action: act.action };
  if (act?.action === 'ask_human') {
    return {
      kind: 'wait',
      exitFact: buildProtocolExitFact({
        class: 'needs_ruling',
        reason: 'ask_human',
        anchor: { ...baseAnchor, ...(input.questionPostId ? { questionPostIds: [input.questionPostId] } : {}), askerMemberIds: [input.memberId] },
      }),
    };
  }

  const outcome = act?.action === 'complete' ? act.outcome : undefined;
  if (outcome === 'disputed') return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_disputed', anchor: baseAnchor }) };
  if (outcome === 'no_change') return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_no_change', anchor: baseAnchor }) };

  const basis = input.reviewBasis;
  if (!basis || basis.kind === 'unavailable') {
    return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }) };
  }
  if (basis.kind === 'live') {
    if (outcome !== 'changed') {
      return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_outcome_missing', anchor: baseAnchor }) };
    }
    return { kind: 'trigger_review', implicitOutcome: false };
  }
  if (basis.truncated === true && !basis.hasChanges) {
    return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }) };
  }
  if (!basis.hasChanges || input.sameAsPreviousDelivery === true) {
    return { kind: 'wait', exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_no_change', anchor: baseAnchor }) };
  }
  return { kind: 'trigger_review', implicitOutcome: outcome !== 'changed' };
}
