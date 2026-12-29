// packages/sidecar/src/case-advance-extra.ts — 非正式只读续谈与深度 1 ask_reply 结算规划（零循环依赖）

import {
  buildProtocolExitFact,
  decideConsultGather,
  isActiveRunStatus,
  type ProtocolTurnContext,
  type RunAccess,
  type TerminalRunStatus,
  type TurnStage,
} from '@ovsr/protocol';
import type { AdvancePlanOutcome } from '@ovsr/store';
import {
  buildAskPeerReservation,
  buildHandoverOutcome,
  isInlinePeerChildRun,
  type MultiSettlementPlanContext,
} from './case-advance-helpers.ts';
import {
  collectDirectAskHumanReplies,
  filterScopedPeerFailures,
  mergeScopedPeerFailureAnchor,
  parseReplyPostAction,
} from './case-advance-history.ts';
import { prepareReservationSessionAndKeys } from './session-wiring.ts';

/** 非正式只读续谈（含多人 continue / review_loop 顾问续谈）：校验同触发帖全体成员齐卷且无失败/unknown，单一来源登记 ask_human 避免重复 questionPostIds。 */
export function planReadOnlyContinuationAdvance(
  ctx: MultiSettlementPlanContext,
  tc: ProtocolTurnContext,
  effectiveStatus: TerminalRunStatus,
  segment: number,
): AdvancePlanOutcome | null {
  if (effectiveStatus === 'completed' && ctx.parsedAction.ok) {
    const act = ctx.parsedAction.action;
    if (act?.action === 'ask_peer') {
      return buildAskPeerReservation({ ctx, tc, targets: act.to, question: act.question, refs: act.refs });
    }
    if (act?.action === 'handover') {
      return buildHandoverOutcome({ ctx, tc, toMemberId: act.to, nextStep: act.nextStep, refs: act.refs });
    }
  }

  const triggerId = ctx.runDetail.triggerPostId;
  const fresh = ctx.store.queryCaseDetailAllPosts(ctx.caseDetail.caseId, { viewer: 'internal_gather' })!;
  const activeSiblings = fresh.runs.filter(
    (r) =>
      r.runId !== ctx.runDetail.runId &&
      r.segment === segment &&
      isActiveRunStatus(r.status) &&
      !isInlinePeerChildRun(ctx.store, r.runId),
  );
  if (activeSiblings.length > 0) return null;

  if (triggerId) {
    const triggerPost = fresh.posts.find((p) => p.id === triggerId);
    const batchRuns = fresh.runs.filter((r) => {
      if (r.segment !== segment || isInlinePeerChildRun(ctx.store, r.runId)) return false;
      const rd = ctx.store.queryRunDetail(r.runId, 'internal_gather');
      return rd?.triggerPostId === triggerId;
    });
    const requiredMembers =
      triggerPost?.toMembers && triggerPost.toMembers.length > 0
        ? triggerPost.toMembers
        : batchRuns.map((r) => r.memberId);
    const replies = fresh.posts.filter((p) => p.kind === 'reply' && p.refPostId === triggerId);
    const repliedSet = new Set(replies.map((r) => r.fromMember).filter((m): m is string => Boolean(m)));
    const failedRuns = batchRuns.filter((r) => r.status !== 'completed');
    const missingAny = requiredMembers.some((m) => !repliedSet.has(m));

    if (failedRuns.length > 0 || missingAny || effectiveStatus !== 'completed') {
      const hasUnknown = failedRuns.some((r) => r.status === 'unknown') || effectiveStatus === 'unknown';
      const isSingleRun = batchRuns.length <= 1;
      const isAllCancelled = failedRuns.length > 0 && failedRuns.every((r) => r.status === 'cancelled') && replies.length === 0;
      const reason = hasUnknown
        ? 'run_unknown'
        : isSingleRun && effectiveStatus !== 'completed'
          ? effectiveStatus === 'cancelled' && ctx.effectiveReason === 'cancelled_before_send'
            ? 'cancelled_before_send'
            : `run_${effectiveStatus}`
          : isAllCancelled
            ? 'run_cancelled'
            : 'partial_failure';
      const exitClass = hasUnknown ? 'fault' : (isSingleRun && effectiveStatus === 'cancelled') || isAllCancelled ? 'interrupted' : 'fault';
      return {
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: exitClass,
            reason,
            anchor: { stage: tc.stage, ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}), sourceRunId: ctx.runDetail.runId },
          }),
        },
      };
    }

    if (replies.length > 0) {
      const samples = replies.map((r) => ({
        memberId: r.fromMember ?? '',
        postId: r.id,
        runId: r.sourceRunId ?? undefined,
        parsedAction: parseReplyPostAction(r),
      }));
      const dec = decideConsultGather({ replies: samples });
      const askHumanPosts = replies
        .map((r) => ({ reply: r, parsed: parseReplyPostAction(r) }))
        .filter((item) => item.parsed.ok && item.parsed.action?.action === 'ask_human')
        .map(({ reply, parsed }) => {
          const act = parsed.action as { readonly action: 'ask_human'; readonly question: string; readonly options?: readonly string[] };
          return {
            fromMember: reply.fromMember ?? ctx.runDetail.memberId,
            sourceRunId: reply.sourceRunId ?? ctx.runDetail.runId,
            payload: { question: act.question, ...(act.options ? { options: act.options } : {}) },
          };
        });
      // 有派生 askHumanPosts 时以新写入的权威 question 帖 ID 为准，剔除 dec.exitFact.anchor 中同 Run 的 reply ID 避免单人求助被双计
      const { questionPostIds: _replyAskIds, ...anchorWithoutReplyIds } = dec.exitFact.anchor;
      return {
        ...(askHumanPosts.length > 0 ? { askHumanPosts } : {}),
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: dec.exitFact.class,
            reason: dec.exitFact.reason,
            anchor: {
              ...(askHumanPosts.length > 0 ? anchorWithoutReplyIds : dec.exitFact.anchor),
              stage: tc.stage,
              ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
              sourceRunId: ctx.runDetail.runId,
            },
          }),
        },
      };
    }
  }

  const isCancelled = effectiveStatus === 'cancelled';
  const reason =
    effectiveStatus !== 'completed'
      ? isCancelled && ctx.effectiveReason === 'cancelled_before_send'
        ? 'cancelled_before_send'
        : `run_${effectiveStatus}`
      : !ctx.parsedAction.ok
        ? ctx.parsedAction.errorCode === 'action_parse_incomplete'
          ? 'action_parse_incomplete'
          : 'invalid_action'
        : 'consult_gathered';
  return {
    transitionToWaiting: {
      exitFact: buildProtocolExitFact({
        class: effectiveStatus !== 'completed' ? (isCancelled ? 'interrupted' : 'fault') : !ctx.parsedAction.ok ? 'needs_ruling' : 'converged',
        reason,
        anchor: { stage: tc.stage, ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}), sourceRunId: ctx.runDetail.runId },
      }),
    },
  };
}

/** 深度 1 ask_reply 齐卷广播、越权动作拦截（PEER_MAX_DEPTH=1）、ask_human 挂起与 ask_return 返航预留。 */
export function planAskReplyAdvance(
  ctx: MultiSettlementPlanContext,
  tc: ProtocolTurnContext,
  askPostId: number | null,
  segment: number,
): AdvancePlanOutcome | null {
  if (!askPostId) return null;
  const fresh = ctx.store.queryCaseDetailAllPosts(ctx.caseDetail.caseId, { viewer: 'internal_gather' })!;
  const askPost = fresh.posts.find((p) => p.id === askPostId);
  if (!askPost) return null;
  const required = askPost.toMembers ?? [];
  const replies = fresh.posts.filter((p) => p.kind === 'reply' && p.refPostId === askPostId);
  const repliedSet = new Set(replies.map((r) => r.fromMember).filter((m): m is string => Boolean(m)));
  const allReplied = required.length > 0 && required.every((m) => repliedSet.has(m));
  const activeAskSiblings = fresh.runs.filter((r) => {
    if (r.runId === ctx.runDetail.runId || !isActiveRunStatus(r.status) || r.segment !== segment) {
      return false;
    }
    const rd = ctx.store.queryRunDetail(r.runId, 'internal_gather');
    return rd?.triggerPostId === askPostId && rd.input['inlinePeerAsk'] !== true;
  });

  const ap = askPost.payload;
  const originSolicitPostId =
    typeof ap['originSolicitPostId'] === 'number'
      ? ap['originSolicitPostId']
      : typeof askPost.refPostId === 'number' && ctx.caseDetail.template === 'consult'
        ? askPost.refPostId
        : tc.solicitPostId;
  const consultSolicitPost =
    ctx.caseDetail.template === 'consult'
      ? fresh.posts.find((p) => p.id === (originSolicitPostId ?? fresh.currentQ))
      : undefined;
  const isCurrentConsultBlind =
    consultSolicitPost && typeof consultSolicitPost.payload['independentReview'] === 'boolean'
      ? consultSolicitPost.payload['independentReview'] === true
      : ctx.plan.independentReview;
  const hasNonBlindConsultSiblings =
    ctx.caseDetail.template === 'consult' &&
    !isCurrentConsultBlind &&
    (fresh.runs.some(
      (r) =>
        r.runId !== ctx.runDetail.runId &&
        r.segment === segment &&
        isActiveRunStatus(r.status) &&
        !isInlinePeerChildRun(ctx.store, r.runId),
    ) ||
      ctx.hasPendingHandover?.(ctx.caseDetail.caseId, ctx.runDetail.runId) === true);
  const originSourceRunId = askPost.sourceRunId ?? ctx.runDetail.runId;

  if (!allReplied) {
    if (activeAskSiblings.length > 0) return null;
    if (hasNonBlindConsultSiblings) {
      return { refundAskPostIds: [askPostId], recordDeferredPeerFailureReason: 'peer_ask_incomplete' };
    }
    return {
      refundAskPostIds: [askPostId],
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'fault',
          reason: 'peer_ask_incomplete',
          anchor: { stage: tc.stage, ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}), sourceRunId: originSourceRunId },
        }),
      },
    };
  }

  const broadcastSpec = {
    kind: 'ask_gather' as const,
    refPostId: askPostId,
    toMembers: required,
    payload: {
      kind: 'ask_gather',
      askPostId,
      replyPostIds: replies.map((r) => r.id),
      replies: replies.map((r) => ({
        postId: r.id,
        memberId: r.fromMember,
        runId: r.sourceRunId,
        payload: r.payload,
      })),
    },
  };

  const badReply = replies.find((r) => {
    const p = parseReplyPostAction(r);
    return !p.ok || p.action?.action === 'ask_peer' || p.action?.action === 'handover';
  });
  if (badReply) {
    const badParsed = parseReplyPostAction(badReply);
    const badReason =
      badParsed.errorCode === 'action_parse_incomplete' ? 'action_parse_incomplete' : 'invalid_action';
    if (hasNonBlindConsultSiblings) {
      return {
        broadcast: broadcastSpec,
        refundAskPostIds: [askPostId],
        recordDeferredPeerFailureReason: badReason,
        recordDeferredPeerFailureMeta: { sourceRunId: badReply.sourceRunId ?? ctx.runDetail.runId },
      };
    }
    return {
      broadcast: broadcastSpec,
      refundAskPostIds: [askPostId],
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: badReason,
          anchor: {
            stage: tc.stage,
            ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
            ...(originSolicitPostId ? { solicitPostId: originSolicitPostId } : {}),
            sourceRunId: badReply.sourceRunId ?? ctx.runDetail.runId,
          },
        }),
      },
    };
  }

  const askHumanReplies = replies
    .map((r) => ({ reply: r, parsed: parseReplyPostAction(r) }))
    .filter((item) => item.parsed.ok && item.parsed.action?.action === 'ask_human');
  if (askHumanReplies.length > 0) {
    const askHumanPosts = askHumanReplies.map(({ reply, parsed }) => {
      const act = parsed.action as { readonly action: 'ask_human'; readonly question: string; readonly options?: readonly string[] };
      return {
        fromMember: reply.fromMember ?? ctx.runDetail.memberId,
        sourceRunId: reply.sourceRunId ?? ctx.runDetail.runId,
        payload: { question: act.question, ...(act.options ? { options: act.options } : {}) },
      };
    });
    const currentAskers = askHumanReplies
      .map(({ reply }) => reply.fromMember)
      .filter((m): m is string => Boolean(m));
    if (hasNonBlindConsultSiblings) {
      return {
        broadcast: broadcastSpec,
        refundAskPostIds: [askPostId],
        askHumanPosts,
        recordDeferredPeerFailureReason: 'ask_human',
        recordDeferredPeerFailureMeta: {
          askerMemberIds: currentAskers,
          sourceRunId: askHumanReplies[0]!.reply.sourceRunId ?? ctx.runDetail.runId,
        },
      };
    }
    // 合并同 Q 下先完成的并行顾问延迟 ask_human 与已落账普通成员直接 ask_human，避免遗漏普通成员或只留最后完成者
    const priorScoped =
      ctx.caseDetail.template === 'consult'
        ? filterScopedPeerFailures(fresh.config['peerActionFailures'], segment, originSolicitPostId ?? fresh.currentQ)
        : undefined;
    const priorAskOnly = priorScoped?.filter((f) => typeof f !== 'string' && f.reason === 'ask_human');
    const directAsk =
      ctx.caseDetail.template === 'consult'
        ? collectDirectAskHumanReplies(fresh.posts, originSolicitPostId ?? fresh.currentQ)
        : { askerMemberIds: [], questionPostIds: [] };
    const mergedPrior = mergeScopedPeerFailureAnchor(
      priorAskOnly,
      [...directAsk.askerMemberIds, ...currentAskers],
      directAsk.questionPostIds,
    );
    return {
      broadcast: broadcastSpec,
      refundAskPostIds: [askPostId],
      askHumanPosts,
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'ask_human',
          anchor: {
            stage: tc.stage,
            ...(tc.cycle !== undefined ? { cycle: tc.cycle } : {}),
            ...(originSolicitPostId ? { solicitPostId: originSolicitPostId } : {}),
            sourceRunId: mergedPrior.sourceRunId ?? askHumanReplies[0]!.reply.sourceRunId ?? ctx.runDetail.runId,
            ...(mergedPrior.askerMemberIds ? { askerMemberIds: mergedPrior.askerMemberIds } : { askerMemberIds: currentAskers }),
            ...(mergedPrior.questionPostIds ? { questionPostIds: mergedPrior.questionPostIds } : {}),
          },
        }),
      },
    };
  }

  const askerId = askPost.fromMember ?? (ctx.runDetail.input['originMemberId'] as string);
  const asker = ctx.plan.members.find((m) => m.id === askerId);
  if (!asker) {
    if (hasNonBlindConsultSiblings) {
      return {
        broadcast: broadcastSpec,
        refundAskPostIds: [askPostId],
        recordDeferredPeerFailureReason: 'peer_ask_incomplete',
      };
    }
    return {
      broadcast: broadcastSpec,
      refundAskPostIds: [askPostId],
      transitionToWaiting: {
        exitFact: buildProtocolExitFact({
          class: 'fault',
          reason: 'peer_ask_incomplete',
          anchor: {
            stage: tc.stage,
            ...(originSolicitPostId ? { solicitPostId: originSolicitPostId } : {}),
            sourceRunId: ctx.runDetail.runId,
          },
        }),
      },
    };
  }

  const originAccess: RunAccess =
    ap['originAccess'] === 'write' || ap['originAccess'] === 'read' ? (ap['originAccess'] as RunAccess) : asker.access;
  const originPurpose = typeof ap['originPurpose'] === 'string' ? ap['originPurpose'] : asker.purpose;
  const originWsId = typeof ap['originWorkspaceId'] === 'string' ? ap['originWorkspaceId'] : ctx.runDetail.workspaceId;
  const originStage: TurnStage = typeof ap['stage'] === 'string' ? (ap['stage'] as TurnStage) : tc.stage;
  const originCycle = typeof ap['cycle'] === 'number' ? ap['cycle'] : tc.cycle;
  const originRound = typeof ap['round'] === 'number' ? ap['round'] : tc.round;
  const originRunDetail = askPost.sourceRunId ? ctx.store.queryRunDetail(askPost.sourceRunId, 'internal_gather') : null;
  const originResumeKind =
    typeof originRunDetail?.input['resumeKind'] === 'string' ? originRunDetail.input['resumeKind'] : undefined;
  const originSolicitPost = originSolicitPostId ? fresh.posts.find((p) => p.id === originSolicitPostId) : undefined;
  const originSolicitBlind =
    originSolicitPost && typeof originSolicitPost.payload['independentReview'] === 'boolean'
      ? originSolicitPost.payload['independentReview'] === true
      : originStage === 'consult'
        ? ctx.plan.independentReview
        : false;

  const originDeliveryPostId =
    typeof ap['deliveryPostId'] === 'number' ? (ap['deliveryPostId'] as number) : undefined;
  const originBroadcastPostId =
    typeof ap['broadcastPostId'] === 'number' ? (ap['broadcastPostId'] as number) : undefined;
  const askReturnTc: ProtocolTurnContext = {
    stage: originStage,
    via: 'ask_return',
    originRunId: askPost.sourceRunId ?? ctx.runDetail.runId,
    ...(originCycle !== undefined ? { cycle: originCycle } : {}),
    ...(originRound !== undefined ? { round: originRound } : {}),
    ...(originSolicitPostId ? { solicitPostId: originSolicitPostId } : {}),
    ...(originDeliveryPostId !== undefined ? { deliveryPostId: originDeliveryPostId } : {}),
    ...(originBroadcastPostId !== undefined ? { broadcastPostId: originBroadcastPostId } : {}),
  };
  const askReturnTriggerPayload = {
    kind: 'ask_return',
    askPostId,
    stage: originStage,
    independentReview: originSolicitBlind,
    ...(originCycle !== undefined ? { cycle: originCycle } : {}),
    ...(originRound !== undefined ? { round: originRound } : {}),
    ...(originSolicitPostId ? { originSolicitPostId } : {}),
    ...(originDeliveryPostId !== undefined ? { deliveryPostId: originDeliveryPostId } : {}),
    ...(originBroadcastPostId !== undefined ? { broadcastPostId: originBroadcastPostId } : {}),
  };
  const prep = prepareReservationSessionAndKeys({
    store: ctx.store,
    caseDetail: ctx.caseDetail,
    plan: ctx.plan,
    member: asker,
    access: originAccess,
    purpose: originPurpose,
    turnContext: askReturnTc,
    independentBlind: originSolicitBlind,
    triggerPostPayload: askReturnTriggerPayload,
    baseInputPayload: {
      askPostId,
      ...(originSolicitPostId ? { originSolicitPostId } : {}),
      ...(originDeliveryPostId !== undefined ? { deliveryPostId: originDeliveryPostId } : {}),
      ...(originBroadcastPostId !== undefined ? { broadcastPostId: originBroadcastPostId } : {}),
      ...(originResumeKind ? { resumeKind: originResumeKind } : {}),
      brief: ctx.plan.brief,
    },
    worktreesDir: ctx.worktreesDir,
  });

  return {
    broadcast: broadcastSpec,
    reserve: {
      kind: 'ask_return',
      stage: originStage,
      ...(originCycle !== undefined ? { cycle: originCycle } : {}),
      askReturnPostId: askPostId,
      triggerPost: {
        kind: 'question',
        fromMember: null,
        toMembers: [asker.id],
        refPostId: askPostId,
        payload: askReturnTriggerPayload,
      },
      runs: [
        {
          runId: prep.runId,
          memberId: asker.id,
          adapter: asker.adapter,
          purpose: originPurpose,
          access: originAccess,
          workspaceId: originWsId,
          sessionKey: prep.sessionKey,
          pendingThreadId: prep.pendingThreadId,
          memoryKey: prep.memoryKey,
          inputPayload: prep.inputPayload,
          initialBinding: prep.initialBinding,
          turnContext: askReturnTc,
        },
      ],
    },
  };
}
