// packages/sidecar/src/case-advance.ts — 多代理协作结算推进规划（consult / review_loop / salon / ask_reply）

import {
  buildProtocolExitFact,
  computeReworkCycleStats,
  decideConsultGather,
  decideReviewGather,
  decideReworkSettlement,
  decideSalonTurn,
  isActiveRunStatus,
  type ReviewBasis,
  type TerminalRunStatus,
  type TurnStage,
  type TurnVia,
} from '@ovsr/protocol';
import type { AdvancePlanOutcome, PostView } from '@ovsr/store';
import {
  buildAskPeerReservation,
  buildHandoverOutcome,
  buildPlannedAdvanceRunSpec,
  buildReplyPayload,
  buildReviewSolicitReservation,
  collectDirectAskHumanReplies,
  extractLastSalonSeatIndex,
  extractMaxSalonPublicRound,
  extractRunTurnContext,
  extractSalonHistory,
  filterScopedPeerFailures,
  isCurrentTurnBlind,
  isInlinePeerChildRun,
  mergeScopedPeerFailureAnchor,
  parseReplyPostAction,
  validatePeerActionEligibility,
  type MultiSettlementPlanContext,
} from './case-advance-helpers.ts';
import {
  planAskReplyAdvance,
  planReadOnlyContinuationAdvance,
} from './case-advance-extra.ts';
import { buildSingleTemplateSettlementPlan } from './case-advance-single.ts';

export {
  compilePlanFromCaseDetail,
  extractRunTurnContext,
  parseFullReportOvsrAction,
  type MultiSettlementPlanContext,
  type PendingHandoverPlan,
} from './case-advance-helpers.ts';

interface TxPlanContext {
  readonly caseId: string;
  readonly segment: number;
  readonly currentV: number;
  readonly currentQ: number;
  readonly remainingRuns: number;
  readonly deliveryPostId: number | null;
  readonly replyPostId: number | null;
  readonly effectiveStatus: TerminalRunStatus;
}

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
      deliveryPostId: txCtx.deliveryPostId ?? undefined,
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

  return buildReviewSolicitReservation({
    ctx,
    plan: ctx.plan,
    deliveryPostId: txCtx.deliveryPostId!,
    cycle,
    workspaceId: ctx.runDetail.workspaceId,
  });
}

function planGatherStageAdvance(
  ctx: MultiSettlementPlanContext,
  tc: ReturnType<typeof extractRunTurnContext>,
  solicitPostId: number | null,
  isIntermediateAction: boolean,
  txCtx: TxPlanContext,
): AdvancePlanOutcome | null {
  if (isIntermediateAction && ctx.parsedAction.ok) {
    const act = ctx.parsedAction.action!;
    if (act.action === 'ask_peer') {
      return buildAskPeerReservation({
        ctx,
        tc,
        targets: act.to,
        question: act.question,
        refs: act.refs,
        originSolicitPostId: solicitPostId ?? undefined,
      });
    }
    if (act.action === 'handover') {
      return buildHandoverOutcome({
        ctx,
        tc,
        toMemberId: act.to,
        nextStep: act.nextStep,
        refs: act.refs,
        originSolicitPostId: solicitPostId ?? undefined,
      });
    }
  }

  if (!solicitPostId) return null;
  const fresh = ctx.store.queryCaseDetail(txCtx.caseId, { viewer: 'internal_gather', limit: 500 })!;
  const solicitPost = fresh.posts.find((p) => p.id === solicitPostId);
  if (!solicitPost) return null;
  const requiredMembers = solicitPost.toMembers ?? [];

  const repliesForQ = fresh.posts.filter((p) => p.kind === 'reply' && p.refPostId === solicitPostId);
  const repliedMembers = new Set(repliesForQ.map((r) => r.fromMember).filter((m): m is string => Boolean(m)));
  const handoverReplies: PostView[] = [];
  if (tc.stage === 'consult') {
    const handovers = fresh.posts.filter(
      (p) =>
        p.kind === 'question' &&
        p.payload['kind'] === 'handover' &&
        p.payload['originSolicitPostId'] === solicitPostId,
    );
    for (const ho of handovers) {
      const hReply = fresh.posts.find((p) => p.kind === 'reply' && p.refPostId === ho.id);
      if (hReply && ho.fromMember) {
        repliedMembers.add(ho.fromMember);
        handoverReplies.push(hReply);
      }
    }
  }

  const allReplied = requiredMembers.length > 0 && requiredMembers.every((m) => repliedMembers.has(m));
  // 排除轮内 peer-ask 子 Run（子结算永不推进 Case，避免迟答导致整案永久滞留 running）
  const activeSegRuns = fresh.runs.filter(
    (r) =>
      r.runId !== ctx.runDetail.runId &&
      r.segment === txCtx.segment &&
      isActiveRunStatus(r.status) &&
      !isInlinePeerChildRun(ctx.store, r.runId),
  );

  const scopedPeerFailures =
    tc.stage === 'consult'
      ? filterScopedPeerFailures(fresh.config['peerActionFailures'], txCtx.segment, solicitPostId)
      : undefined;

  if (!allReplied) {
    if (activeSegRuns.length > 0 || ctx.hasPendingHandover?.(txCtx.caseId, ctx.runDetail.runId)) {
      return null;
    }
    const firstPeerReason =
      scopedPeerFailures && scopedPeerFailures.length > 0
        ? (typeof scopedPeerFailures[0]! === 'string' ? scopedPeerFailures[0]! : scopedPeerFailures[0]!.reason)
        : null;
    const directAsk =
      tc.stage === 'consult' && firstPeerReason === 'ask_human'
        ? collectDirectAskHumanReplies(fresh.posts, solicitPostId)
        : { askerMemberIds: [], questionPostIds: [] };
    const mergedFail = mergeScopedPeerFailureAnchor(
      scopedPeerFailures,
      directAsk.askerMemberIds,
      directAsk.questionPostIds,
    );
    const failReason = tc.stage === 'review' ? 'review_incomplete' : (mergedFail.reason ?? 'partial_failure');
    const failClass =
      failReason === 'budget_exhausted' || failReason === 'ask_human' || failReason === 'invalid_action' || failReason === 'action_parse_incomplete' || failReason === 'blind_review_pending'
        ? 'needs_ruling'
        : 'fault';
    return {
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: failClass,
          reason: failReason,
          anchor: {
            stage: tc.stage,
            ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
            ...(tc.deliveryPostId ? { deliveryPostId: tc.deliveryPostId } : {}),
            solicitPostId,
            ...(mergedFail.sourceRunId ? { sourceRunId: mergedFail.sourceRunId } : {}),
            ...(mergedFail.askerMemberIds ? { askerMemberIds: mergedFail.askerMemberIds } : {}),
            ...(mergedFail.questionPostIds ? { questionPostIds: mergedFail.questionPostIds } : {}),
          },
        }),
      },
    };
  }

  const allReplies = [...repliesForQ, ...handoverReplies];
  const broadcastSpec = {
    kind: 'gather' as const,
    refPostId: solicitPostId,
    toMembers: requiredMembers,
    payload: {
      kind: 'gather',
      solicitPostId,
      ...(tc.deliveryPostId ? { deliveryPostId: tc.deliveryPostId } : {}),
      independentReview: solicitPost.payload['independentReview'] === true,
      replyPostIds: allReplies.map((r) => r.id),
      replies: allReplies.map((r) => ({
        postId: r.id,
        memberId: r.fromMember,
        runId: r.sourceRunId,
        payload: r.payload,
      })),
    },
  };

  const replySamples = allReplies.map((r) => ({
    memberId: r.fromMember ?? '',
    postId: r.id,
    runId: r.sourceRunId ?? undefined,
    parsedAction: parseReplyPostAction(r),
  }));

  if (tc.stage === 'consult') {
    const decision = decideConsultGather({
      replies: replySamples,
      peerActionFailures: scopedPeerFailures,
      solicitPostId,
    });
    return { broadcast: broadcastSpec, transitionToWaiting: { exitFact: decision.exitFact } };
  }

  if (tc.stage === 'review') {
    const deliveryPostId =
      tc.deliveryPostId ??
      (typeof solicitPost.payload['deliveryPostId'] === 'number'
        ? (solicitPost.payload['deliveryPostId'] as number)
        : fresh.currentV > 0
          ? fresh.currentV
          : undefined);
    const deliveryPost = deliveryPostId
      ? fresh.posts.find((p) => p.id === deliveryPostId && p.kind === 'delivery')
      : undefined;
    const deliveryBasis = (deliveryPost?.payload['reviewBasis'] as ReviewBasis | undefined) ?? null;

    const cycleStats = computeReworkCycleStats(
      fresh.runs.map((r) => {
        const rd = ctx.store.queryRunDetail(r.runId, 'internal_gather');
        const rtc = rd?.input['turnContext'] as { stage?: TurnStage; via?: TurnVia; cycle?: number } | undefined;
        return { turnContext: rtc, purpose: r.purpose, status: r.status };
      }),
    );

    const decision = decideReviewGather({
      plan: ctx.plan,
      replies: replySamples,
      reviewBasis: deliveryBasis,
      reworksUsed: cycleStats.reworksUsed,
      remainingRuns: txCtx.remainingRuns,
      lastEffectiveProducerId: deliveryPost?.fromMember ?? undefined,
      deliveryPostId,
      solicitPostId,
      cycle: tc.cycle ?? 0,
      nextReworkCycle: cycleStats.nextCycle,
    });

    if (decision.kind === 'wait') {
      return { broadcast: broadcastSpec, transitionToWaiting: { exitFact: decision.exitFact } };
    }

    const producer = ctx.plan.members.find((m) => m.id === decision.producerId);
    if (!producer) {
      return {
        broadcast: broadcastSpec,
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'needs_ruling',
            reason: 'review_changes_requested',
            anchor: {
              stage: 'review',
              ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
              ...(deliveryPostId ? { deliveryPostId } : {}),
              solicitPostId,
            },
          }),
        },
      };
    }
    const deliveryRunWsId = deliveryPost?.sourceRunId
      ? ctx.store.queryRunDetail(deliveryPost.sourceRunId, 'internal_gather')?.workspaceId ?? ctx.runDetail.workspaceId
      : ctx.runDetail.workspaceId;

    return {
      broadcast: broadcastSpec,
      reserve: {
        kind: 'rework',
        stage: 'rework',
        cycle: decision.nextCycle,
        deliveryPostId,
        solicitPostId,
        triggerPost: {
          kind: 'note',
          toMembers: [producer.id],
          payload: { kind: 'rework', stage: 'rework', cycle: decision.nextCycle, deliveryPostId, solicitPostId },
        },
        runs: [
          buildPlannedAdvanceRunSpec({
            ctx,
            member: producer,
            purpose: 'rework',
            access: 'write',
            workspaceId: deliveryRunWsId,
            turnContext: {
              stage: 'rework',
              cycle: decision.nextCycle,
              ...(deliveryPostId ? { deliveryPostId } : {}),
              solicitPostId,
            },
          }),
        ],
      },
    };
  }

  // salon_blind
  const badBlind = replySamples.find((s) => !s.parsedAction.ok);
  if (badBlind) {
    return {
      broadcast: broadcastSpec,
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: badBlind.parsedAction.errorCode === 'action_parse_incomplete' ? 'action_parse_incomplete' : 'invalid_action',
          anchor: { stage: 'salon_blind', solicitPostId },
        }),
      },
    };
  }
  const askHumans = replySamples.filter(
    (s) => s.parsedAction.ok && s.parsedAction.action?.action === 'ask_human',
  );
  if (askHumans.length > 0) {
    return {
      broadcast: broadcastSpec,
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'ask_human',
          anchor: {
            stage: 'salon_blind',
            solicitPostId,
            questionPostIds: askHumans.map((a) => a.postId).filter((id): id is number => typeof id === 'number'),
            askerMemberIds: askHumans.map((a) => a.memberId),
          },
        }),
      },
    };
  }

  const lastPublicRound = extractMaxSalonPublicRound(fresh.posts, 1);
  const salonDecision = decideSalonTurn({
    plan: ctx.plan,
    stage: 'salon_blind',
    currentRound: 1,
    lastPublicRound,
    solicitPostId,
  });
  if (salonDecision.kind === 'wait') {
    return { broadcast: broadcastSpec, transitionToWaiting: { exitFact: salonDecision.exitFact } };
  }
  if (salonDecision.kind !== 'next_turn') return null;

  const nextMember = ctx.plan.members.find((m) => m.id === salonDecision.nextMemberId)!;
  return {
    broadcast: broadcastSpec,
    reserve: {
      kind: 'turn',
      stage: 'salon_turn',
      solicitPostId,
      triggerPost: {
        kind: 'note',
        toMembers: [nextMember.id],
        payload: { kind: 'salon_turn', stage: 'salon_turn', round: salonDecision.nextRound },
      },
      runs: [
        buildPlannedAdvanceRunSpec({
          ctx,
          member: nextMember,
          purpose: nextMember.purpose,
          access: 'read',
          workspaceId: ctx.runDetail.workspaceId,
          turnContext: { stage: 'salon_turn', round: salonDecision.nextRound },
          publishingSolicitPostId: solicitPostId,
        }),
      ],
    },
  };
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
      const triggerRefId = ctx.runDetail.triggerPostId;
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
      parsedAction: ctx.parsedAction,
    };
    return {
      reply: null,
      delivery: ctx.effectiveStatus === 'completed' && !isIntermediateProd ? { payload: deliveryPayload, effective: true } : null,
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

    // review_loop 非正式 continue 或非评审员只读续谈，以及 consult 非正式 continue（触发帖非 solicit）：走只读续谈齐卷，绝不替代正式评审
    const isFormalGather =
      (tc.stage === 'review' &&
        ctx.caseDetail.template === 'review_loop' &&
        runInput['resumeKind'] !== 'continue' &&
        ctx.plan.reviewers.includes(ctx.runDetail.memberId) &&
        solicitPost?.kind === 'question' &&
        solicitPost.payload['kind'] === 'solicit') ||
      (tc.stage === 'review' &&
        ctx.caseDetail.template !== 'review_loop' &&
        runInput['resumeKind'] !== 'continue' &&
        solicitPost?.kind === 'question' &&
        solicitPost.payload['kind'] === 'solicit') ||
      (tc.stage === 'consult' &&
        solicitPost?.kind === 'question' &&
        solicitPost.payload['kind'] === 'solicit') ||
      tc.stage === 'salon_blind';
    if (!isFormalGather) {
      const triggerRefId = ctx.runDetail.triggerPostId;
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

      const fresh = ctx.store.queryCaseDetail(txCtx.caseId, { viewer: 'internal_gather', limit: 500 })!;
      const priorPosts = fresh.posts.filter((p) => p.id !== txCtx.replyPostId);
      const historyWithoutCurrent = extractSalonHistory(priorPosts);
      const lastSeatIndex = extractLastSalonSeatIndex(priorPosts, ctx.plan.participants);
      const decision = decideSalonTurn({
        plan: ctx.plan,
        stage: 'salon_turn',
        currentRound: salonRound,
        currentMemberId: ctx.runDetail.memberId,
        ...(lastSeatIndex !== undefined ? { lastSeatIndex } : {}),
        parsedAction: ctx.parsedAction,
        historyInRound: historyWithoutCurrent,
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
