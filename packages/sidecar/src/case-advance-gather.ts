// packages/sidecar/src/case-advance-gather.ts — 并行齐卷阶段结算规划（consult / review / salon_blind）

import {
  buildProtocolExitFact,
  computeReworkCycleStats,
  decideConsultGather,
  decideReviewGather,
  decideSalonTurn,
  isActiveRunStatus,
  type ReviewBasis,
  type TurnStage,
  type TurnVia,
} from '@ovsr/protocol';
import type { AdvancePlanOutcome, PostView } from '@ovsr/store';
import {
  buildAskPeerReservation,
  buildHandoverOutcome,
  buildPlannedAdvanceRunSpec,
  extractRunTurnContext,
  isInlinePeerChildRun,
  type MultiSettlementPlanContext,
  type TxPlanContext,
} from './case-advance-helpers.ts';
import {
  collectDirectAskHumanReplies,
  extractMaxSalonPublicRound,
  filterScopedPeerFailures,
  mergeScopedPeerFailureAnchor,
  parseReplyPostAction,
} from './case-advance-history.ts';

/** 规划 consult / review / salon_blind 并行齐卷与广播后继推进。 */
export function planGatherStageAdvance(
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
  const fresh = ctx.store.queryCaseDetailAllPosts(txCtx.caseId, { viewer: 'internal_gather' })!;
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
