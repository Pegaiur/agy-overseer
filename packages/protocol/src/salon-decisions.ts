// packages/protocol/src/salon-decisions.ts — Salon 轮转收敛与跨 segment 票恢复（零 node:*、零 DOM）

import type { CompiledCasePlan } from './case-plan-types.ts';
import { buildProtocolExitFact, type ProtocolExitFact } from './exit-boundary.ts';
import type { OvsrActionParseResult } from './ovsr-action-validate.ts';
import type { TurnStage, TurnVia } from './turn-context.ts';

export interface ControlPostMessageCheckLike {
  readonly kind?: string | null;
  readonly payload?: Readonly<Record<string, unknown>> | null;
}

/**
 * 共享清票屏障判断（供 Sidecar 与 @ovsr/ui 共同消费）：
 * - V6 `control(step)` 携带非空 `message` 一律清本轮旧 `complete` 票；
 * - 历史 V5 `control(resume)` 仅在 `messageScope` 为 `'public'` 或 `'brief'` 且携带非空 `message` 时清票（`'turn'` 单席私信不清票）。
 */
export function isMessageClearingControlPost(
  post: ControlPostMessageCheckLike | null | undefined,
): boolean {
  if (!post || post.kind !== 'control') return false;
  const payload = post.payload;
  if (!payload || typeof payload !== 'object') return false;
  const msg = payload['message'];
  if (typeof msg !== 'string' || msg.trim().length === 0) return false;
  const action = payload['action'];
  if (action === 'step') return true;
  if (action === 'resume') {
    const scope = payload['messageScope'];
    return scope === 'public' || scope === 'brief';
  }
  return false;
}

export interface SalonRoundReplyRecord {
  readonly postId?: number;
  readonly segment?: number;
  readonly memberId: string;
  readonly stage: TurnStage;
  readonly via?: TurnVia;
  readonly round: number;
  readonly explicitComplete: boolean;
  /** 新公共裁决清票屏障（control(resume) 携带 public/brief 正文时置 true，清空此前已投出的全部旧票）。 */
  readonly voteBarrier?: boolean;
}

export type SalonTurnDecision =
  | {
      readonly kind: 'next_turn';
      readonly nextMemberId: string;
      readonly nextRound: number;
      readonly wrappedRound: boolean;
      readonly votesInRound: readonly string[];
    }
  | {
      readonly kind: 'peer_action';
      readonly action: 'ask_peer' | 'handover';
    }
  | {
      readonly kind: 'wait';
      readonly exitFact: ProtocolExitFact;
      readonly votesInRound: readonly string[];
    };

/**
 * 从跨 segment 历史回复中重建当前公开轮的连续显式 complete 票：
 * - 排除 ask_reply 与非参与席；隐式完成清票；
 * - 遇到新公共裁决清票屏障（voteBarrier===true 或早于 voteBarrierPostId 的旧回复）清空早于该屏障的旧票。
 */
export function reconstructSalonRoundVotes(
  participants: readonly string[],
  round: number,
  history: readonly SalonRoundReplyRecord[],
  options?: {
    readonly voteBarrierPostId?: number | null;
    readonly voteBarrierSegment?: number | null;
  },
): string[] {
  const participantSet = new Set(participants);
  const barrierId =
    typeof options?.voteBarrierPostId === 'number' &&
    Number.isSafeInteger(options.voteBarrierPostId) &&
    options.voteBarrierPostId > 0
      ? options.voteBarrierPostId
      : null;
  let activeBarrierSegment =
    typeof options?.voteBarrierSegment === 'number' &&
    Number.isSafeInteger(options.voteBarrierSegment) &&
    options.voteBarrierSegment > 0
      ? options.voteBarrierSegment
      : null;
  for (const item of history) {
    if (
      item.voteBarrier === true &&
      typeof item.segment === 'number' &&
      Number.isSafeInteger(item.segment) &&
      item.segment > 0
    ) {
      activeBarrierSegment =
        activeBarrierSegment === null ? item.segment : Math.max(activeBarrierSegment, item.segment);
    }
  }
  const votes = new Set<string>();
  for (const item of history) {
    if (item.voteBarrier === true) {
      votes.clear();
      continue;
    }
    if (item.stage !== 'salon_turn') continue;
    if (item.via === 'ask_reply') continue;
    if (item.round !== round) continue;
    if (!participantSet.has(item.memberId)) continue;
    if (barrierId !== null && typeof item.postId === 'number' && item.postId <= barrierId) {
      continue;
    }
    if (
      activeBarrierSegment !== null &&
      typeof item.segment === 'number' &&
      Number.isSafeInteger(item.segment) &&
      item.segment < activeBarrierSegment
    ) {
      continue;
    }
    if (item.explicitComplete) votes.add(item.memberId);
    else votes.clear();
  }
  return [...votes];
}

/**
 * Salon 收敛与轮转纯决策：
 * - blind_parallel 首轮盲审绝不收敛，齐卷进入公开第 max(2, lastPublicRound+1) 轮；
 * - explicit：任一参与席有效显式 complete -> salon_completed；
 * - unanimous：同公开轮全员参与席显式 complete -> salon_converged；隐式完成与回绕换轮清票；超 maxRounds -> max_rounds_reached。
 */
export function decideSalonTurn(input: {
  readonly plan: CompiledCasePlan;
  readonly stage: 'salon_blind' | 'salon_turn';
  readonly currentRound: number;
  readonly currentMemberId?: string;
  readonly lastSeatIndex?: number;
  readonly parsedAction?: OvsrActionParseResult;
  readonly historyInRound?: readonly SalonRoundReplyRecord[];
  readonly voteBarrierPostId?: number | null;
  readonly voteBarrierSegment?: number | null;
  readonly lastPublicRound?: number;
  readonly sourceRunId?: string;
  readonly solicitPostId?: number;
  readonly broadcastPostId?: number;
  readonly questionPostId?: number;
}): SalonTurnDecision {
  const { plan, stage, currentRound } = input;
  const participants = plan.participants;

  if (stage === 'salon_blind') {
    const nextRound = Math.max(2, (input.lastPublicRound ?? 1) + 1);
    if (plan.maxRounds != null && nextRound > plan.maxRounds) {
      return {
        kind: 'wait',
        votesInRound: [],
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'max_rounds_reached',
          anchor: {
            stage: 'salon_blind',
            ...(input.solicitPostId ? { solicitPostId: input.solicitPostId } : {}),
            ...(input.broadcastPostId ? { broadcastPostId: input.broadcastPostId } : {}),
          },
        }),
      };
    }
    return {
      kind: 'next_turn',
      nextMemberId: participants[0]!,
      nextRound,
      wrappedRound: true,
      votesInRound: [],
    };
  }

  const memberId = input.currentMemberId ?? participants[0]!;
  const p = input.parsedAction ?? { ok: true, implicit: true, action: { action: 'complete' } };
  const baseAnchor = {
    stage: 'salon_turn' as const,
    ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
    ...(input.solicitPostId ? { solicitPostId: input.solicitPostId } : {}),
    ...(input.broadcastPostId ? { broadcastPostId: input.broadcastPostId } : {}),
  };

  const voteOpts =
    input.voteBarrierPostId !== undefined || input.voteBarrierSegment !== undefined
      ? {
          ...(input.voteBarrierPostId !== undefined ? { voteBarrierPostId: input.voteBarrierPostId } : {}),
          ...(input.voteBarrierSegment !== undefined ? { voteBarrierSegment: input.voteBarrierSegment } : {}),
        }
      : undefined;

  if (!p.ok) {
    return {
      kind: 'wait',
      votesInRound: reconstructSalonRoundVotes(participants, currentRound, input.historyInRound ?? [], voteOpts),
      exitFact: buildProtocolExitFact({
        class: 'needs_ruling',
        reason: p.errorCode === 'action_parse_incomplete' ? 'action_parse_incomplete' : 'invalid_action',
        anchor: baseAnchor,
      }),
    };
  }
  if (p.action?.action === 'ask_peer' || p.action?.action === 'handover') {
    return { kind: 'peer_action', action: p.action.action };
  }
  if (p.action?.action === 'ask_human') {
    return {
      kind: 'wait',
      votesInRound: reconstructSalonRoundVotes(participants, currentRound, input.historyInRound ?? [], voteOpts),
      exitFact: buildProtocolExitFact({
        class: 'needs_ruling',
        reason: 'ask_human',
        anchor: {
          ...baseAnchor,
          ...(input.questionPostId ? { questionPostIds: [input.questionPostId] } : {}),
          askerMemberIds: [memberId],
        },
      }),
    };
  }

  const explicitComplete = !p.implicit && p.action?.action === 'complete';
  const salonEnd = plan.salonEnd ?? 'unanimous';
  const isParticipant = participants.includes(memberId);

  // advisor/read 不参与计票与收敛（除非全员均为顾问已在 compileCasePlan 转为 participants）
  if (salonEnd === 'explicit' && explicitComplete && isParticipant) {
    return {
      kind: 'wait',
      votesInRound: [memberId],
      exitFact: buildProtocolExitFact({ class: 'converged', reason: 'salon_completed', anchor: baseAnchor }),
    };
  }

  const votes = new Set(reconstructSalonRoundVotes(participants, currentRound, input.historyInRound ?? [], voteOpts));
  if (salonEnd === 'unanimous' && isParticipant) {
    if (explicitComplete) votes.add(memberId);
    else votes.clear();
    if (participants.length > 0 && participants.every((id) => votes.has(id))) {
      return {
        kind: 'wait',
        votesInRound: [...votes],
        exitFact: buildProtocolExitFact({ class: 'converged', reason: 'salon_converged', anchor: baseAnchor }),
      };
    }
  }

  const directIdx = participants.indexOf(memberId);
  // 顾问席发言时保留上一次参与席的 seatIndex 游标，严禁把轮转重置回 participants[0]
  const curIdx =
    directIdx >= 0
      ? directIdx
      : typeof input.lastSeatIndex === 'number' &&
          Number.isSafeInteger(input.lastSeatIndex) &&
          input.lastSeatIndex >= 0 &&
          input.lastSeatIndex < participants.length
        ? input.lastSeatIndex
        : -1;
  const nextIdx = curIdx >= 0 ? (curIdx + 1) % participants.length : 0;
  const wrappedRound = curIdx >= 0 && nextIdx === 0;
  const nextRound = wrappedRound ? currentRound + 1 : currentRound;
  const nextVotes = wrappedRound ? [] : [...votes];

  if (wrappedRound && plan.maxRounds != null && nextRound > plan.maxRounds) {
    return {
      kind: 'wait',
      votesInRound: [],
      exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'max_rounds_reached', anchor: baseAnchor }),
    };
  }

  return {
    kind: 'next_turn',
    nextMemberId: participants[nextIdx]!,
    nextRound,
    wrappedRound,
    votesInRound: nextVotes,
  };
}
