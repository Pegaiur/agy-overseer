// packages/sidecar/src/case-advance.ts — 多代理协作结算推进规划（consult / review_loop / salon / ask_reply）

import {
  buildProtocolExitFact,
  decideReworkSettlement,
  decideSalonTurn,
  evaluateWriteDelivery,
  resolveRunResumeKind,
  sanitizeInteractionSummary,
} from '@ovsr/protocol';
import type { AdvancePlanOutcome } from '@ovsr/store';
import {
  buildAskPeerReservation,
  buildHandoverOutcome,
  buildPlannedAdvanceRunSpec,
  buildReplyPayload,
  buildReviewSolicitReservation,
  extractRunTurnContext,
  isCurrentTurnBlind,
  resolveReadOnlyBatchTriggerPostId,
  validatePeerActionEligibility,
  type MultiSettlementPlanContext,
  type TxPlanContext,
} from './case-advance-helpers.ts';
import {
  extractLastSalonSeatIndex,
  extractSalonHistory,
  extractSalonVoteBarrier,
} from './case-advance-history.ts';
import { planGatherStageAdvance } from './case-advance-gather.ts';
import {
  planAskReplyAdvance,
  planReadOnlyContinuationAdvance,
} from './case-advance-extra.ts';
import { buildSingleTemplateSettlementPlan } from './case-advance-single.ts';

export {
  assessMultiRunDelivery,
  compilePlanFromCaseDetail,
  extractRunTurnContext,
  parseFullReportOvsrAction,
  type MultiSettlementPlanContext,
  type PendingHandoverPlan,
} from './case-advance-helpers.ts';

function planProductionStageAdvance(
  ctx: MultiSettlementPlanContext,
  tc: ReturnType<typeof extractRunTurnContext>,
  isRework: boolean,
  cycle: number,
  txCtx: TxPlanContext,
): AdvancePlanOutcome | null {
  if (isRework) {
    const decision = decideReworkSettlement({
      runId: ctx.runDetail.runId,
      memberId: ctx.runDetail.memberId,
      runStatus: txCtx.effectiveStatus,
      runReason: ctx.effectiveReason,
      parsedAction: ctx.parsedAction,
      reviewBasis: ctx.reviewBasis,
      sameAsPreviousDelivery: ctx.sameAsPreviousDelivery,
      cycle,
      broadcastPostId: tc.broadcastPostId,
    });
    if (decision.kind === 'peer_action') {
      const act = ctx.parsedAction.action!;
      if (act.action === 'ask_peer') {
        return buildAskPeerReservation({ ctx, tc, targets: act.to, question: act.question, refs: act.refs });
      }
      if (act.action === 'handover') {
        return buildHandoverOutcome({ ctx, tc, toMemberId: act.to, nextStep: act.nextStep, refs: act.refs });
      }
    }
    if (decision.kind === 'wait') {
      const act = ctx.parsedAction.ok ? ctx.parsedAction.action : undefined;
      return {
        ...(act?.action === 'ask_human'
          ? {
              askHumanPost: {
                fromMember: ctx.runDetail.memberId,
                sourceRunId: ctx.runDetail.runId,
                payload: { question: act.question, ...(act.options ? { options: act.options } : {}) },
              },
            }
          : {}),
        transitionToWaiting: { exitFact: decision.exitFact },
      };
    }
    const reworkAssessment =
      ctx.deliveryAssessment ??
      evaluateWriteDelivery({
        access: ctx.runDetail.access,
        runStatus: txCtx.effectiveStatus,
        runReason: ctx.effectiveReason,
        reviewBasis: ctx.reviewBasis,
        interaction: sanitizeInteractionSummary(ctx.runDetail.result?.['interaction']) ?? null,
        hasReport:
          typeof ctx.summary === 'string' ||
          typeof ctx.preview === 'string' ||
          ctx.artifactPath !== null,
        parsedAction: ctx.parsedAction,
        isRework: true,
      });
    if (
      ctx.reviewBasis?.kind !== 'frozen' &&
      reworkAssessment.effective === false &&
      reworkAssessment.reason === 'write_delivery_unverified'
    ) {
      return {
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'needs_ruling',
            reason: 'write_delivery_unverified',
            anchor: { stage: 'rework', cycle, sourceRunId: ctx.runDetail.runId },
          }),
        },
      };
    }
    return buildReviewSolicitReservation({
      ctx,
      plan: ctx.plan,
      deliveryPostId: txCtx.deliveryPostId!,
      cycle,
      workspaceId: ctx.runDetail.workspaceId,
    });
  }

  if (txCtx.effectiveStatus !== 'completed') {
    const isCancelled = txCtx.effectiveStatus === 'cancelled';
    const reason =
      isCancelled && ctx.effectiveReason === 'cancelled_before_send'
        ? 'cancelled_before_send'
        : `run_${txCtx.effectiveStatus}`;
    return {
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: isCancelled ? 'interrupted' : 'fault',
          reason,
          anchor: { stage: 'implement', cycle, sourceRunId: ctx.runDetail.runId },
        }),
      },
    };
  }

  const p = ctx.parsedAction;
  if (!p.ok) {
    return {
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: p.errorCode === 'action_parse_incomplete' ? 'action_parse_incomplete' : 'invalid_action',
          anchor: { stage: 'implement', cycle, sourceRunId: ctx.runDetail.runId },
        }),
      },
    };
  }
  if (p.action?.action === 'ask_peer') {
    return buildAskPeerReservation({ ctx, tc, targets: p.action.to, question: p.action.question, refs: p.action.refs });
  }
  if (p.action?.action === 'handover') {
    return buildHandoverOutcome({ ctx, tc, toMemberId: p.action.to, nextStep: p.action.nextStep, refs: p.action.refs });
  }
  if (p.action?.action === 'ask_human') {
    return {
      askHumanPost: {
        fromMember: ctx.runDetail.memberId,
        sourceRunId: ctx.runDetail.runId,
        payload: {
          question: p.action.question,
          ...(p.action.options ? { options: p.action.options } : {}),
        },
      },
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'ask_human',
          anchor: {
            stage: 'implement',
            cycle,
            sourceRunId: ctx.runDetail.runId,
            askerMemberIds: [ctx.runDetail.memberId],
          },
        }),
      },
    };
  }

  const implementAssessment =
    ctx.deliveryAssessment ??
    evaluateWriteDelivery({
      access: ctx.runDetail.access,
      runStatus: txCtx.effectiveStatus,
      runReason: ctx.effectiveReason,
      reviewBasis: ctx.reviewBasis,
      interaction: sanitizeInteractionSummary(ctx.runDetail.result?.['interaction']) ?? null,
      hasReport:
        typeof ctx.summary === 'string' ||
        typeof ctx.preview === 'string' ||
        ctx.artifactPath !== null,
      parsedAction: ctx.parsedAction,
      isRework: false,
    });
  if (
    implementAssessment.effective === false &&
    implementAssessment.reason === 'write_delivery_unverified'
  ) {
    return {
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'write_delivery_unverified',
          anchor: { stage: 'implement', cycle, sourceRunId: ctx.runDetail.runId },
        }),
      },
    };
  }

  return buildReviewSolicitReservation({
    ctx,
    plan: ctx.plan,
    deliveryPostId: txCtx.deliveryPostId!,
    cycle,
    workspaceId: ctx.runDetail.workspaceId,
  });
}

/** 构造单次多成员 Run 结算时的 reply / delivery 与外层事务内 planAdvance 回调。 */
export function buildMultiSettlementPlan(ctx: MultiSettlementPlanContext): {
  readonly reply: { readonly refPostId: number; readonly payload: Readonly<Record<string, unknown>> } | null;
  readonly delivery: { readonly payload: Readonly<Record<string, unknown>>; readonly effective?: boolean } | null;
  readonly usedReturnHoldAskPostId?: number;
  readonly planAdvance: (txCtx: TxPlanContext) => AdvancePlanOutcome | null;
} {
  const tc = extractRunTurnContext(ctx.runDetail, ctx.caseDetail.template);
  const runInput = ctx.runDetail.input;
  const isInlineChild = runInput['inlinePeerAsk'] === true;
  const replyPayload = buildReplyPayload(ctx, tc);
  const usedReturnHoldAskPostId =
    tc.via === 'ask_return' && typeof runInput['askPostId'] === 'number'
      ? (runInput['askPostId'] as number)
      : undefined;

  if (isInlineChild) {
    const askPostId =
      typeof runInput['askPostId'] === 'number'
        ? (runInput['askPostId'] as number)
        : ctx.runDetail.triggerPostId;
    return {
      reply:
        askPostId && ctx.effectiveStatus === 'completed'
          ? {
              refPostId: askPostId,
              payload: {
                ...replyPayload,
                inline: true,
                parentRunId: runInput['parentRunId'],
                inlineSeq: runInput['inlineSeq'],
              },
            }
          : null,
      delivery: null,
      planAdvance: () => null,
    };
  }

  if (tc.via === 'ask_reply') {
    const askPostId =
      typeof runInput['askPostId'] === 'number'
        ? (runInput['askPostId'] as number)
        : ctx.runDetail.triggerPostId;
    return {
      reply:
        askPostId && ctx.effectiveStatus === 'completed'
          ? { refPostId: askPostId, payload: replyPayload }
          : null,
      delivery: null,
      planAdvance: (txCtx) => planAskReplyAdvance(ctx, tc, askPostId, txCtx.segment),
    };
  }

  if (ctx.caseDetail.template === 'review_loop' && (tc.stage === 'implement' || tc.stage === 'rework')) {
    const canProduceDelivery =
      ctx.runDetail.access === 'write' && ctx.plan.producers.includes(ctx.runDetail.memberId);
    if (!canProduceDelivery) {
      const triggerRefId = resolveReadOnlyBatchTriggerPostId(ctx.runDetail);
      const isPeerAct =
        ctx.effectiveStatus === 'completed' &&
        ctx.parsedAction.ok &&
        (ctx.parsedAction.action?.action === 'ask_peer' || ctx.parsedAction.action?.action === 'handover');
      return {
        reply: triggerRefId && ctx.effectiveStatus === 'completed' && !isPeerAct ? { refPostId: triggerRefId, payload: replyPayload } : null,
        delivery: null,
        usedReturnHoldAskPostId,
        planAdvance: (txCtx) => planReadOnlyContinuationAdvance(ctx, tc, txCtx.effectiveStatus, txCtx.segment),
      };
    }

    const isRework = tc.stage === 'rework';
    const cycle = tc.cycle ?? (isRework ? 1 : 0);
    // ask_peer / handover 为中间协作动作，严禁将尚未完工的生产回合记为有效交付或推进 current_v
    const isIntermediateProd =
      ctx.effectiveStatus === 'completed' &&
      ctx.parsedAction.ok &&
      (ctx.parsedAction.action?.action === 'ask_peer' || ctx.parsedAction.action?.action === 'handover');
    const deliveryPayload: Record<string, unknown> = {
      runId: ctx.runDetail.runId,
      stage: tc.stage,
      cycle,
      status: ctx.effectiveStatus,
      ...(ctx.effectiveReason ? { reason: ctx.effectiveReason } : {}),
      ...(ctx.summary !== undefined ? { summary: ctx.summary } : {}),
      ...(ctx.preview !== undefined ? { preview: ctx.preview } : {}),
      ...(ctx.artifactPath !== null ? { artifactPath: ctx.artifactPath, reportPath: ctx.artifactPath } : {}),
      ...(ctx.reviewBasis ? { reviewBasis: ctx.reviewBasis } : {}),
      ...(ctx.deliveryAssessment ? { deliveryAssessment: ctx.deliveryAssessment } : {}),
      parsedAction: ctx.parsedAction,
    };
    const requestedEffective = ctx.deliveryAssessment ? ctx.deliveryAssessment.effective : true;
    return {
      reply: null,
      delivery:
        ctx.effectiveStatus === 'completed' && !isIntermediateProd
          ? { payload: deliveryPayload, effective: requestedEffective }
          : null,
      usedReturnHoldAskPostId,
      planAdvance: (txCtx) => planProductionStageAdvance(ctx, tc, isRework, cycle, txCtx),
    };
  }

  if (tc.stage === 'consult' || tc.stage === 'review' || tc.stage === 'salon_blind') {
    const solicitPostId =
      tc.solicitPostId ??
      (typeof runInput['originSolicitPostId'] === 'number'
        ? (runInput['originSolicitPostId'] as number)
        : ctx.runDetail.triggerPostId ?? ctx.caseDetail.currentQ);
    const solicitPost = solicitPostId
      ? ctx.caseDetail.posts.find((p) => p.id === solicitPostId)
      : undefined;

    // review_loop 非正式 continue / self_only 或非评审员只读续谈，以及 consult / salon_blind 的 self_only 与非正式续谈：走只读续谈齐卷，绝不替代正式盲审
    const isSelfOnlyRun = runInput['historyScope'] === 'self_only';
    const effectiveResumeKind = resolveRunResumeKind(runInput);
    const isNonBlindReviewResume =
      effectiveResumeKind === 'continue' ||
      (effectiveResumeKind === 'answer_human' && runInput['independentBlind'] !== true);
    const isFormalGather =
      !isSelfOnlyRun &&
      ((tc.stage === 'review' &&
        ctx.caseDetail.template === 'review_loop' &&
        !isNonBlindReviewResume &&
        ctx.plan.reviewers.includes(ctx.runDetail.memberId) &&
        solicitPost?.kind === 'question' &&
        solicitPost.payload['kind'] === 'solicit') ||
      (tc.stage === 'review' &&
        ctx.caseDetail.template !== 'review_loop' &&
        !isNonBlindReviewResume &&
        solicitPost?.kind === 'question' &&
        solicitPost.payload['kind'] === 'solicit') ||
      (tc.stage === 'consult' &&
        solicitPost?.kind === 'question' &&
        solicitPost.payload['kind'] === 'solicit') ||
      (tc.stage === 'salon_blind' &&
        solicitPost?.kind === 'question' &&
        solicitPost.payload['kind'] === 'solicit'));
    if (!isFormalGather) {
      const triggerRefId = resolveReadOnlyBatchTriggerPostId(ctx.runDetail);
      const isPeerAct =
        ctx.effectiveStatus === 'completed' &&
        ctx.parsedAction.ok &&
        (ctx.parsedAction.action?.action === 'ask_peer' || ctx.parsedAction.action?.action === 'handover');
      return {
        reply: triggerRefId && ctx.effectiveStatus === 'completed' && !isPeerAct ? { refPostId: triggerRefId, payload: replyPayload } : null,
        delivery: null,
        usedReturnHoldAskPostId,
        planAdvance: (txCtx) => planReadOnlyContinuationAdvance(ctx, tc, txCtx.effectiveStatus, txCtx.segment),
      };
    }

    const isBlind = isCurrentTurnBlind(
      tc.stage,
      solicitPost
        ? solicitPost.payload['independentReview'] === true
        : tc.stage === 'consult' && ctx.plan.independentReview === true,
    );
    const rawPeerAct =
      ctx.effectiveStatus === 'completed' &&
      ctx.parsedAction.ok &&
      (ctx.parsedAction.action?.action === 'ask_peer' || ctx.parsedAction.action?.action === 'handover')
        ? ctx.parsedAction.action
        : null;

    let isIntermediate = false;
    let effectiveReplyPayload = replyPayload;
    if (rawPeerAct) {
      const elig = validatePeerActionEligibility({
        ctx,
        tc,
        isBlindTurn: isBlind,
        action: rawPeerAct.action,
        targets: rawPeerAct.action === 'ask_peer' ? rawPeerAct.to : [rawPeerAct.to],
      });
      if (elig.ok) {
        isIntermediate = true;
      } else {
        // 盲审回合（含最后一名盲审者）或并行齐卷遇越权直连：写入带 actionError 的 reply，绝不绕过盲审禁令或提前踢案抛弃在途同侪
        effectiveReplyPayload = {
          ...replyPayload,
          parsedAction: {
            ok: false,
            implicit: false,
            errorCode: 'invalid_action',
            errorMessage: elig.message,
          },
          explicitComplete: false,
          actionError: 'invalid_action',
        };
      }
    }

    const replyRefId =
      tc.via === 'handover' && ctx.runDetail.triggerPostId ? ctx.runDetail.triggerPostId : solicitPostId;

    return {
      reply:
        !isIntermediate && replyRefId && ctx.effectiveStatus === 'completed'
          ? { refPostId: replyRefId, payload: effectiveReplyPayload }
          : null,
      delivery: null,
      usedReturnHoldAskPostId,
      planAdvance: (txCtx) => planGatherStageAdvance(ctx, tc, solicitPostId, isIntermediate, txCtx),
    };
  }

  if (ctx.caseDetail.template === 'single') {
    return buildSingleTemplateSettlementPlan(ctx, tc, usedReturnHoldAskPostId);
  }

  // salon_turn
  const salonRound = tc.round ?? 1;
  const triggerRefId = ctx.runDetail.triggerPostId;
  const isPeerAct =
    ctx.parsedAction.ok &&
    (ctx.parsedAction.action?.action === 'ask_peer' || ctx.parsedAction.action?.action === 'handover');
  return {
    reply: triggerRefId && ctx.effectiveStatus === 'completed' && !isPeerAct ? { refPostId: triggerRefId, payload: replyPayload } : null,
    delivery: null,
    usedReturnHoldAskPostId,
    planAdvance: (txCtx) => {
      if (txCtx.effectiveStatus !== 'completed') {
        const isCancelled = txCtx.effectiveStatus === 'cancelled';
        const reason =
          isCancelled && ctx.effectiveReason === 'cancelled_before_send'
            ? 'cancelled_before_send'
            : `run_${txCtx.effectiveStatus}`;
        return {
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: isCancelled ? 'interrupted' : 'fault',
              reason,
              anchor: { stage: 'salon_turn', sourceRunId: ctx.runDetail.runId },
            }),
          },
        };
      }

      const fresh = ctx.store.queryCaseDetailAllPosts(txCtx.caseId, { viewer: 'internal_gather' })!;
      const priorPosts = fresh.posts.filter((p) => p.id !== txCtx.replyPostId);
      const historyWithoutCurrent = extractSalonHistory(priorPosts);
      const voteBarrier = extractSalonVoteBarrier(priorPosts);
      const lastSeatIndex = extractLastSalonSeatIndex(priorPosts, ctx.plan.participants);
      const decision = decideSalonTurn({
        plan: ctx.plan,
        stage: 'salon_turn',
        currentRound: salonRound,
        currentMemberId: ctx.runDetail.memberId,
        ...(lastSeatIndex !== undefined ? { lastSeatIndex } : {}),
        parsedAction: ctx.parsedAction,
        historyInRound: historyWithoutCurrent,
        ...(voteBarrier !== null
          ? { voteBarrierPostId: voteBarrier.postId, voteBarrierSegment: voteBarrier.segment }
          : {}),
        sourceRunId: ctx.runDetail.runId,
      });

      if (decision.kind === 'peer_action') {
        const act = ctx.parsedAction.action!;
        if (act.action === 'ask_peer') {
          return buildAskPeerReservation({ ctx, tc, targets: act.to, question: act.question, refs: act.refs });
        }
        if (act.action === 'handover') {
          return buildHandoverOutcome({ ctx, tc, toMemberId: act.to, nextStep: act.nextStep, refs: act.refs });
        }
        return null;
      }

      if (decision.kind === 'wait') {
        const act = ctx.parsedAction.ok ? ctx.parsedAction.action : undefined;
        return {
          ...(act?.action === 'ask_human'
            ? {
                askHumanPost: {
                  fromMember: ctx.runDetail.memberId,
                  sourceRunId: ctx.runDetail.runId,
                  payload: { question: act.question, ...(act.options ? { options: act.options } : {}) },
                },
              }
            : {}),
          transitionToWaiting: { exitFact: decision.exitFact },
        };
      }

      const nextMember = ctx.plan.members.find((m) => m.id === decision.nextMemberId)!;
      return {
        reserve: {
          kind: 'turn',
          stage: 'salon_turn',
          triggerPost: {
            kind: 'note',
            toMembers: [nextMember.id],
            payload: { kind: 'salon_turn', stage: 'salon_turn', round: decision.nextRound },
          },
          runs: [
            buildPlannedAdvanceRunSpec({
              ctx,
              member: nextMember,
              purpose: nextMember.purpose,
              access: 'read',
              workspaceId: ctx.runDetail.workspaceId,
              turnContext: { stage: 'salon_turn', round: decision.nextRound },
            }),
          ],
        },
      };
    },
  };
}
