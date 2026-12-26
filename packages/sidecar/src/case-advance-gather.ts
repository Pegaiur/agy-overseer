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
import {
  buildGatherBroadcastPayload,
  selectLatestRepliesForSolicit,
  type AdvancePlanOutcome,
  type ReplyCandidateLike,
} from '@ovsr/store';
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

  // B2 防提前齐卷竞态：在齐卷广播与仲裁之前，无条件核查同一 solicitPostId 是否仍存在直接在途尝试（不限 segment）
  if (
    ctx.store.hasActiveDirectRunForSolicit(txCtx.caseId, solicitPostId, ctx.runDetail.runId) ||
    ctx.hasPendingHandover?.(txCtx.caseId, ctx.runDetail.runId)
  ) {
    return null;
  }

  const directReplyPosts = fresh.posts.filter((p) => p.kind === 'reply' && p.refPostId === solicitPostId);
  const handoverReplyCandidates: ReplyCandidateLike[] = [];
  if (tc.stage === 'consult') {
    const handovers = fresh.posts.filter(
      (p) =>
        p.kind === 'question' &&
        p.payload['kind'] === 'handover' &&
        p.payload['originSolicitPostId'] === solicitPostId,
    );
    // 普通 consult 若交接子 Run 仍在途也需等待停稳后再结算
    const handoverIds = new Set(handovers.map((h) => h.id));
    if (handoverIds.size > 0) {
      const hasActiveHandoverChild = fresh.runs.some((r) => {
        if (r.runId === ctx.runDetail.runId || !isActiveRunStatus(r.status)) return false;
        if (isInlinePeerChildRun(ctx.store, r.runId)) return false;
        const rd = ctx.store.queryRunDetail(r.runId, 'internal_gather');
        return rd?.triggerPostId !== null && rd?.triggerPostId !== undefined && handoverIds.has(rd.triggerPostId);
      });
      if (hasActiveHandoverChild) return null;
    }
    for (const ho of handovers) {
      const hReply = [...fresh.posts]
        .reverse()
        .find((p) => p.kind === 'reply' && p.refPostId === ho.id);
      if (hReply && ho.fromMember) {
        handoverReplyCandidates.push({
          id: hReply.id,
          memberId: ho.fromMember,
          sourceRunId: hReply.sourceRunId,
          payload: hReply.payload,
        });
      }
    }
  }

  const selection = selectLatestRepliesForSolicit({
    requiredMembers,
    directReplies: directReplyPosts
      .filter((r) => typeof r.fromMember === 'string' && r.fromMember.length > 0)
      .map((r) => ({
        id: r.id,
        memberId: r.fromMember!,
        sourceRunId: r.sourceRunId,
        payload: r.payload,
      })),
    handoverReplies: handoverReplyCandidates,
  });
  const allReplied = requiredMembers.length > 0 && !selection.incomplete;

  const scopedPeerFailures =
    tc.stage === 'consult'
      ? filterScopedPeerFailures(fresh.config['peerActionFailures'], txCtx.segment, solicitPostId)
      : undefined;

  if (!allReplied) {
    // 普通 consult 缺卷时仍需等待同段其他在途非轮内兄弟 Run（含 ask_reply），避免 A 发起 ask_peer、B 先答完时提前结算
    if (tc.stage === 'consult') {
      const hasActiveNonInlineSibling = fresh.runs.some(
        (r) =>
          r.runId !== ctx.runDetail.runId &&
          r.segment === txCtx.segment &&
          isActiveRunStatus(r.status) &&
          !isInlinePeerChildRun(ctx.store, r.runId),
      );
      if (hasActiveNonInlineSibling) return null;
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

  const selectedPostById = new Map(fresh.posts.map((p) => [p.id, p]));
  const broadcastSpec = {
    kind: 'gather' as const,
    refPostId: solicitPostId,
    toMembers: selection.requiredMembers,
    payload: buildGatherBroadcastPayload({
      solicitPostId,
      deliveryPostId: tc.deliveryPostId,
      independentReview: solicitPost.payload['independentReview'] === true,
      selectedReplies: selection.selectedReplies,
      missingMembers: selection.missingMembers,
    }),
  };

  const replySamples = selection.selectedReplies.map((r) => {
    const post = selectedPostById.get(r.id);
    return {
      memberId: r.memberId,
      postId: r.id,
      runId: r.sourceRunId ?? undefined,
      parsedAction: post ? parseReplyPostAction(post) : { ok: false as const, implicit: false, errorCode: 'invalid_action' as const, errorMessage: 'missing reply post' },
    };
  });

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
          publishingSelectedRunIds: new Set(
            selection.selectedReplies
              .map((r) => r.sourceRunId)
              .filter((id): id is string => typeof id === 'string' && id.length > 0),
          ),
        }),
      ],
    },
  };
}
