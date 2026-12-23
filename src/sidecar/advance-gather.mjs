// Case 齐卷广播与回合结算推进子模块（Sidecar 层）：零 I/O、零嵌套事务、显式布尔广播绑定。
import { isActiveRunStatus } from '../shared/primitives.mjs';
import {
  createExitFact,
  evaluateReviewGather,
  mapActionErrorCodeToReason,
} from '../shared/protocol.mjs';
import { sanitizeReasonToken } from '../shared/validation.mjs';
import {
  planEndTurnAskPeerDirective,
  resolveOriginTurnContext,
} from './peer.mjs';
import {
  buildGatherRepliesSnapshot,
  collectAskHumanRefs,
  computeNextSalonRoundAfterBlindGather,
  evaluateGatherStatus,
  findOriginConsultSolicitPost,
  hasOtherActiveConsultSiblings,
} from './advance-gather-eval.mjs';
import {
  buildAnchor,
  buildReserveFailureExitFact,
  compilePlan,
  findOwnedWorktree,
  getUnresolvedRunIds,
  isCaseWorktreeReusable,
  isNewProtocolCase,
  isValidDeliveryPost,
  makeWaitDirective,
  readSalonCarryMeta,
  resolveActionErrorReason,
  resolveReworkProducer,
  summarizeReworkCycles,
} from './advance-helpers.mjs';

function canSingleAutoCloseOnComplete(actionEval) {
  return !actionEval || (actionEval.ok === true && actionEval.action?.action === 'complete');
}

function waitOutcome(exitClass, reason, anchor, extra = {}) {
  return {
    directive: makeWaitDirective(exitClass, reason, anchor, extra),
    launchMeta: null,
    summary: { action: 'waiting', reason },
  };
}

/**
 * 创建齐卷与结算推进器（已移除零生产调用的 advanceAfterRunSettledSync）。
 */
export function createAdvanceGather(ctx, askMod) {
  const {
    store,
    dispatcher,
    tryMakeRunSpec,
    getPostByIdInternal,
    getExistingGatherBroadcast,
    planLaunchBlindReview,
    buildSalonTurnDirective,
    isHandoverPending,
  } = ctx;

  function makeSingleOutcomeDirective({ caseRecord, settledRun, settledPost, actionEval, stopped = false }) {
    const validDeliveryId =
      settledPost?.kind === 'delivery' && settledPost?.payload?.isValidDelivery !== false
        ? settledPost.id
        : null;
    const anchor = buildAnchor({
      stage: 'single',
      sourceRunId: settledRun.id,
      deliveryPostId: validDeliveryId ?? caseRecord.currentV ?? undefined,
    });
    if (settledRun.status === 'completed' && canSingleAutoCloseOnComplete(actionEval)) {
      return {
        directive: {
          transition: {
            state: 'closed',
            acceptVersion: validDeliveryId,
            summary: '单发委托已完成并交付。',
            exitFact: createExitFact({ class: 'converged', reason: 'single_completed', anchor }),
          },
        },
        launchMeta: null,
        summary: { action: 'closed' },
      };
    }
    if (settledRun.status === 'cancelled' && settledRun.reason === 'cancelled_before_send') {
      return {
        directive: {
          transition: {
            state: 'closed',
            summary: '单发委托在发送前已取消并关闭。',
            exitFact: createExitFact({ class: 'interrupted', reason: 'cancelled_before_send', anchor }),
          },
        },
        launchMeta: null,
        summary: { action: 'closed', reason: 'cancelled_before_send' },
      };
    }
    if (settledRun.status === 'completed') {
      if (stopped) {
        const hasSuccessorAction = Boolean(
          actionEval?.ok &&
          (actionEval.action?.action === 'ask_peer' || actionEval.action?.action === 'handover'),
        );
        if (hasSuccessorAction) {
          return {
            directive: makeWaitDirective('interrupted', 'stopped_during_settlement', anchor),
            launchMeta: null,
            summary: { action: 'waiting', reason: 'stopped_during_settlement' },
          };
        }
        const reason = actionEval?.ok === false
          ? resolveActionErrorReason(actionEval)
          : (actionEval?.action?.action === 'ask_human' ? 'ask_human' : 'stopped_during_settlement');
        const exitClass = reason === 'stopped_during_settlement' ? 'interrupted' : 'needs_ruling';
        const finalAnchor = reason === 'ask_human'
          ? buildAnchor({ ...anchor, askerMemberIds: [settledRun.memberId] })
          : anchor;
        return {
          directive: makeWaitDirective(exitClass, reason, finalAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      const reason = actionEval?.ok === false
        ? resolveActionErrorReason(actionEval)
        : (actionEval?.action?.action || 'action_required');
      const finalAnchor = reason === 'ask_human'
        ? buildAnchor({ ...anchor, askerMemberIds: [settledRun.memberId] })
        : anchor;
      return {
        directive: makeWaitDirective('needs_ruling', reason, finalAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason },
      };
    }
    const reason = stopped ? 'stopped_during_settlement' : `run_${settledRun.status}`;
    const exitClass = stopped || settledRun.status === 'cancelled' ? 'interrupted' : 'fault';
    return {
      directive: makeWaitDirective(exitClass, reason, anchor),
      launchMeta: null,
      summary: { action: 'waiting', reason },
    };
  }

  /**
   * 纯指令版齐卷判定与后继预留（review_loop / consult / salon_blind 统一入口）。
   */
  function planGatherDirective({ caseRecord, plan, solicitPost, triggerRun = null, gatherStatus = null }) {
    const existingBroadcast = getExistingGatherBroadcast(caseRecord, solicitPost.id);
    if (existingBroadcast) {
      return { directive: null, launchMeta: null, summary: { action: 'already_gathered', broadcastPost: existingBroadcast } };
    }
    const gather = gatherStatus ?? evaluateGatherStatus(caseRecord, solicitPost, store, { isHandoverPending });
    const deliveryPostId = solicitPost.payload?.deliveryPostId ?? caseRecord.currentV ?? undefined;
    const rawCycle = solicitPost.payload?.turnContext?.cycle ?? triggerRun?.input?.turnContext?.cycle;
    const cycle = Number.isSafeInteger(rawCycle) && rawCycle >= 0 ? rawCycle : undefined;
    const solicitStage = caseRecord.template === 'consult'
      ? 'consult'
      : (caseRecord.template === 'salon' ? 'salon_blind' : 'review');

    if (!gather.allRepliesPresent) {
      if (!gather.anyInFlight) {
        if (caseRecord.template === 'consult' && Array.isArray(gather.actionFailures) && gather.actionFailures.length > 0) {
          const firstFail = gather.actionFailures[0];
          const failClass =
            firstFail.exitClass === 'fault'
              ? 'fault'
              : (firstFail.exitClass === 'interrupted' ? 'interrupted' : 'needs_ruling');
          const failReason = sanitizeReasonToken(firstFail.reason || firstFail.code, 'partial_failure');
          return {
            directive: makeWaitDirective(
              failClass,
              failReason,
              buildAnchor({ stage: solicitStage, cycle, deliveryPostId, solicitPostId: solicitPost.id, sourceRunId: firstFail.sourceRunId }),
            ),
            launchMeta: null,
            summary: { action: 'waiting', reason: failReason },
          };
        }
        const reason = caseRecord.template === 'review_loop' ? 'review_incomplete' : 'partial_failure';
        return {
          directive: makeWaitDirective(
            'fault',
            reason,
            buildAnchor({ stage: solicitStage, cycle, deliveryPostId, solicitPostId: solicitPost.id }),
          ),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      return { directive: null, launchMeta: null, summary: { action: 'awaiting_more_replies' } };
    }

    const repliesSnapshot = buildGatherRepliesSnapshot(gather.replies);
    const bcTargets = plan.kind === 'review_loop' && plan.lead ? [plan.lead.id] : [];
    const bcDirective = {
      refPostId: solicitPost.id,
      fromMember: null,
      toMembers: bcTargets,
      payload: {
        kind: 'gather',
        solicitPostId: solicitPost.id,
        deliveryPostId: deliveryPostId ?? null,
        independentReview: solicitPost.payload?.independentReview === true,
        replyPostIds: gather.replies.map((p) => p.id),
        replies: repliesSnapshot,
      },
    };

    if (caseRecord.template === 'consult' || caseRecord.template === 'salon') {
      const stageAnchor = buildAnchor({
        stage: solicitStage,
        solicitPostId: solicitPost.id,
        ...(caseRecord.template === 'consult' ? { deliveryPostId } : {}),
      });
      const errReply = gather.replies.find((r) => r.payload?.actionError);
      if (errReply) {
        const reason = mapActionErrorCodeToReason(errReply.payload.actionError.code);
        return {
          directive: makeWaitDirective('needs_ruling', reason, stageAnchor, { broadcast: bcDirective }),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      if (caseRecord.template === 'consult' && Array.isArray(gather.actionFailures) && gather.actionFailures.length > 0) {
        const firstFail = gather.actionFailures[0];
        const failClass =
          firstFail.exitClass === 'fault'
            ? 'fault'
            : (firstFail.exitClass === 'interrupted' ? 'interrupted' : 'needs_ruling');
        const failReason = sanitizeReasonToken(firstFail.reason || firstFail.code, 'peer_action_failed');
        return {
          directive: makeWaitDirective(
            failClass,
            failReason,
            buildAnchor({ ...stageAnchor, sourceRunId: firstFail.sourceRunId }),
            { broadcast: bcDirective },
          ),
          launchMeta: null,
          summary: { action: 'waiting', reason: failReason },
        };
      }
      const askInfo = collectAskHumanRefs(gather.replies);
      if (askInfo.hasAskHuman) {
        return {
          directive: makeWaitDirective(
            'needs_ruling',
            'ask_human',
            buildAnchor({
              ...stageAnchor,
              questionPostIds: askInfo.questionPostIds,
              askerMemberIds: askInfo.askerMemberIds,
            }),
            { broadcast: bcDirective },
          ),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'ask_human' },
        };
      }
      if (caseRecord.template === 'consult') {
        return {
          directive: makeWaitDirective('converged', 'consult_gathered', stageAnchor, { broadcast: bcDirective }),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'consult_gathered' },
        };
      }
      const nextSalonRound = computeNextSalonRoundAfterBlindGather(caseRecord, store);
      if (plan.maxRounds !== null && nextSalonRound > plan.maxRounds) {
        return {
          directive: makeWaitDirective('needs_ruling', 'max_rounds_reached', stageAnchor, { broadcast: bcDirective }),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'max_rounds_reached' },
        };
      }
      const nextMember = plan.participants[0];
      const turnSolicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: [nextMember.id],
        bindRefPostIdToBroadcast: true,
        bindGatherPostIdToBroadcast: true,
        payload: {
          independentReview: false,
          phase: 'salon_turn',
          round: nextSalonRound,
          seatIndex: 0,
          unanimousMembers: [],
        },
      };
      const specRes = tryMakeRunSpec({
        caseRecord,
        triggerPost: turnSolicitSpec,
        member: nextMember,
        phase: 'salon_turn',
        turnContext: { stage: 'salon_turn', round: nextSalonRound },
        accessOverride: 'read',
        bindGatherPostIdToBroadcast: true,
        bindTurnContextBroadcastToBroadcast: true,
        publishingGatherSolicitPostId: solicitPost.id,
        inputExtra: {
          seatIndex: 0,
          unanimousMembers: [],
        },
      });
      if (!specRes.ok) {
        return {
          directive: makeWaitDirective('fault', specRes.reason, stageAnchor, { broadcast: bcDirective }),
          launchMeta: null,
          summary: { action: 'waiting', reason: specRes.reason },
        };
      }
      return {
        directive: {
          broadcast: bcDirective,
          reserve: { triggerPost: turnSolicitSpec, runs: [specRes.spec] },
          onReserveFailureExitFact: (reserveErr) =>
            buildReserveFailureExitFact(reserveErr, stageAnchor),
        },
        launchMeta: { kind: 'salon_turn', replies: repliesSnapshot },
        summary: { action: 'gathered_and_reserved' },
      };
    }

    // review_loop：统一经 evaluateReviewGather 5 级优先级仲裁
    const deliveryPost = deliveryPostId ? getPostByIdInternal(caseRecord, deliveryPostId) : null;
    const hasValidDelivery = isValidDeliveryPost(deliveryPost);
    const reviewBasis = hasValidDelivery
      ? (deliveryPost?.payload?.reviewBasis ?? null)
      : { kind: 'unavailable', reason: 'delivery_missing' };
    const reviewAnchor = buildAnchor({
      stage: 'review',
      cycle,
      deliveryPostId,
      solicitPostId: solicitPost.id,
    });
    const reworkStats = summarizeReworkCycles(caseRecord);
    const evalRes = evaluateReviewGather({
      plan,
      replies: gather.replies,
      reworksUsed: reworkStats.used,
      maxReworks: plan.maxReworks,
      remainingRuns: caseRecord.remainingRuns,
      reviewBasis,
      anchor: reviewAnchor,
    });

    if (!hasValidDelivery && (evalRes.decision === 'rework' || evalRes.exitFact?.reason === 'review_approved')) {
      return {
        directive: {
          broadcast: bcDirective,
          transition: {
            state: 'waiting',
            reason: 'delivery_missing',
            exitFact: createExitFact({ class: 'needs_ruling', reason: 'delivery_missing', anchor: reviewAnchor }),
          },
        },
        launchMeta: null,
        summary: { action: 'waiting', reason: 'delivery_missing' },
      };
    }

    if (evalRes.decision === 'wait') {
      return {
        directive: {
          broadcast: bcDirective,
          transition: {
            state: 'waiting',
            reason: evalRes.exitFact.reason,
            exitFact: evalRes.exitFact,
          },
        },
        launchMeta: null,
        summary: { action: 'waiting', reason: evalRes.exitFact.reason },
      };
    }

    const wsReusable = isCaseWorktreeReusable(caseRecord);
    const reworkProducer = resolveReworkProducer(caseRecord, plan, deliveryPost);
    if (!wsReusable || !reworkProducer) {
      const reason = reworkProducer ? 'workspace_busy' : 'writable_author_missing';
      return {
        directive: makeWaitDirective('fault', reason, reviewAnchor, { broadcast: bcDirective }),
        launchMeta: null,
        summary: { action: 'waiting', reason },
      };
    }
    const effectiveAuthor = { ...reworkProducer, purpose: 'implement', access: 'write' };
    const ownedWt = findOwnedWorktree(caseRecord);
    const nextCycle = reworkStats.maxCycle + 1;
    const specRes = tryMakeRunSpec({
      caseRecord,
      triggerPost: null,
      member: effectiveAuthor,
      phase: 'rework',
      turnContext: {
        stage: 'rework',
        cycle: nextCycle,
        ...(deliveryPostId ? { deliveryPostId } : {}),
        solicitPostId: solicitPost.id,
      },
      workspaceId: ownedWt?.id ?? null,
      bindGatherPostIdToBroadcast: true,
      bindTurnContextBroadcastToBroadcast: true,
      inputExtra: {
        deliveryPostId: deliveryPostId ?? null,
        fromReviewQ: solicitPost.id,
      },
    });
    if (!specRes.ok) {
      return {
        directive: makeWaitDirective('fault', specRes.reason, reviewAnchor, { broadcast: bcDirective }),
        launchMeta: null,
        summary: { action: 'waiting', reason: specRes.reason },
      };
    }

    return {
      directive: {
        broadcast: bcDirective,
        reserve: { useBroadcastPostId: true, runs: [specRes.spec] },
        onReserveFailureExitFact: (reserveErr) =>
          buildReserveFailureExitFact(reserveErr, reviewAnchor),
      },
      launchMeta: {
        kind: 'rework',
        deliveryPost,
        replies: repliesSnapshot,
        requireExistingWorkspace: caseRecord.config?.workspace?.mode !== 'direct',
      },
      summary: { action: 'gathered_and_reserved' },
    };
  }

  /**
   * 结算完成后的纯指令推进规划（在 commitRunSettlementAndAdvance 短事务内调用：零 I/O、零嵌套事务）。
   */
  function planAdvanceAfterRunSettled({
    caseRecord,
    settledRun,
    settledPost,
    triggerPost,
    actionEval,
    reworkDecision = null,
    stoppedDuringSettlement = false,
  }) {
    if (!caseRecord || caseRecord.state !== 'running') {
      return { directive: null, launchMeta: null, summary: { action: 'sealed_not_running', reason: caseRecord?.state || 'missing' } };
    }
    if (settledRun.segment !== caseRecord.segment) {
      return { directive: null, launchMeta: null, summary: { action: 'stale_segment', reason: 'segment_mismatch' } };
    }
    if (triggerPost?.kind === 'ask' && triggerPost.payload?.inline === true) {
      return { directive: null, launchMeta: null, summary: { action: 'inline_peer_handled' } };
    }

    const plan = compilePlan(caseRecord);
    const originTc = resolveOriginTurnContext(caseRecord, settledRun, triggerPost);
    const currentAnchor = buildAnchor({
      stage: originTc.stage,
      cycle: originTc.cycle,
      sourceRunId: settledRun.id,
      deliveryPostId: originTc.deliveryPostId ?? caseRecord.currentV ?? undefined,
      solicitPostId: originTc.solicitPostId ?? (triggerPost?.kind === 'solicit' ? triggerPost.id : undefined),
      broadcastPostId: originTc.broadcastPostId,
    });

    if (stoppedDuringSettlement) {
      if (caseRecord.template === 'single') {
        return makeSingleOutcomeDirective({ caseRecord, settledRun, settledPost, actionEval, stopped: true });
      }
      return {
        directive: makeWaitDirective('interrupted', 'stopped_during_settlement', currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'stopped_during_settlement' },
      };
    }

    const unresolvedIds = getUnresolvedRunIds(caseRecord);
    if (unresolvedIds.some((id) => id !== settledRun.id)) {
      return {
        directive: makeWaitDirective('fault', 'unresolved_runs', currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'unresolved_runs' },
      };
    }

    const guardNoReserveIfUnresolved = (result) => {
      if (unresolvedIds.length === 0 || !result) return result;
      const wouldProceed =
        Boolean(result.directive?.reserve) ||
        result.directive?.transition?.state === 'closed' ||
        result.launchMeta?.kind === 'pending_handover';
      if (!wouldProceed) return result;
      return {
        directive: makeWaitDirective('fault', 'unresolved_runs', currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'unresolved_runs' },
      };
    };

    /**
     * 非盲 consult 求助子 Run 失败且无活跃兄弟时，统一走原 consult Q 仲裁（支持单事务双广播与 SAVEPOINT 回滚复裁）。
     */
    const arbitrateOriginConsultAfterAskFailure = ({
      patchedCase,
      originConsultSolicit: origQ,
      settledRun: trigRun,
      peerActionFailure = null,
      askBroadcast = null,
      refundHoldPostId = undefined,
      refundHold = undefined,
      fromSavepointRollback = false,
    }) => {
      const gathered = planGatherDirective({
        caseRecord: patchedCase,
        plan: compilePlan(patchedCase),
        solicitPost: origQ,
        triggerRun: trigRun,
      });
      if (fromSavepointRollback) {
        return gathered;
      }
      const gDir = gathered.directive ?? {};
      const bcList = [askBroadcast, gDir.broadcast].filter(Boolean);
      const mergedDirective = {
        ...(peerActionFailure ? { peerActionFailure } : {}),
        ...(bcList.length > 1 ? { broadcasts: bcList } : (bcList.length === 1 ? { broadcast: bcList[0] } : {})),
        ...(refundHoldPostId !== undefined ? { refundHoldPostId } : {}),
        ...(refundHold !== undefined ? { refundHold } : {}),
        ...(gDir.transition ? { transition: gDir.transition } : {}),
      };
      return {
        directive: Object.keys(mergedDirective).length > 0 ? mergedDirective : null,
        launchMeta: gathered.launchMeta,
        summary: gathered.summary,
      };
    };

    if (triggerPost?.kind === 'ask' && triggerPost.payload?.inline !== true) {
      return guardNoReserveIfUnresolved(
        askMod.planAskGatherAndReturn({
          caseRecord,
          askPost: triggerPost,
          settledRun,
          arbitrateOriginConsult: arbitrateOriginConsultAfterAskFailure,
        }),
      );
    }

    const isReworkStage = originTc.stage === 'rework' || settledRun.input?.phase === 'rework';
    const originConsultSolicit =
      caseRecord.template === 'consult' && !isReworkStage
        ? findOriginConsultSolicitPost(caseRecord, triggerPost, originTc, getPostByIdInternal)
        : null;
    const isNonBlindConsultSolicit =
      caseRecord.template === 'consult' &&
      !isReworkStage &&
      Boolean(originConsultSolicit) &&
      originConsultSolicit.payload?.independentReview !== true;

    const hasOtherActiveSiblingRuns = isNonBlindConsultSolicit && hasOtherActiveConsultSiblings({
      caseRecord,
      solicitPost: originConsultSolicit,
      excludeRunId: settledRun.id,
      store,
      isHandoverPending,
    });

    function tryPlanEndTurnPeerAction({ allowEarlyExit = true, deferOnActiveSiblings = false } = {}) {
      if (allowEarlyExit && actionEval && actionEval.ok === false && actionEval.hasAction) {
        const reason = resolveActionErrorReason(actionEval);
        return {
          directive: makeWaitDirective('needs_ruling', reason, currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      if (settledRun.status === 'completed' && actionEval?.ok && actionEval.action?.action === 'ask_peer') {
        const askPlan = planEndTurnAskPeerDirective({
          dispatcher,
          caseRecord,
          run: settledRun,
          evaluation: actionEval,
          triggerPost,
        });
        if (!askPlan.ok) {
          const reason = sanitizeReasonToken(askPlan.code, 'peer_ask_rejected');
          const exitClass = reason === 'worker_preset_missing' || reason === 'member_not_found'
            ? 'fault'
            : 'needs_ruling';
          if (deferOnActiveSiblings && originConsultSolicit) {
            const peerActionFailure = {
              action: 'ask_peer',
              code: reason,
              reason,
              exitClass,
            };
            if (hasOtherActiveSiblingRuns) {
              return {
                directive: { peerActionFailure },
                launchMeta: null,
                summary: { action: 'awaiting_other_runs', reason },
              };
            }
            const patchedCase = {
              ...caseRecord,
              runs: (caseRecord.runs || []).map((r) =>
                r.id === settledRun.id
                  ? { ...r, result: { ...(r.result || {}), peerActionFailure } }
                  : r,
              ),
            };
            const gathered = planGatherDirective({
              caseRecord: patchedCase,
              plan,
              solicitPost: originConsultSolicit,
              triggerRun: settledRun,
            });
            return {
              ...gathered,
              directive: gathered.directive
                ? { ...gathered.directive, peerActionFailure }
                : { peerActionFailure },
            };
          }
          return {
            directive: makeWaitDirective(exitClass, reason, currentAnchor),
            launchMeta: null,
            summary: { action: 'waiting', reason },
          };
        }
        return {
          directive: {
            reserve: askPlan.reserve,
            ...(deferOnActiveSiblings && hasOtherActiveSiblingRuns
              ? { deferReserveFailureWhileActiveSiblings: true, peerActionKind: 'ask_peer' }
              : (deferOnActiveSiblings && originConsultSolicit
                  ? {
                      peerActionKind: 'ask_peer',
                      peerActionTargetRunId: settledRun.id,
                      onReserveFailurePlan: (_reserveErr, txState) =>
                        planGatherDirective({
                          caseRecord: txState.caseRecord,
                          plan: compilePlan(txState.caseRecord),
                          solicitPost: originConsultSolicit,
                          triggerRun: txState.settledRun,
                        }),
                    }
                  : {})),
            onReserveFailureExitFact: (reserveErr) =>
              buildReserveFailureExitFact(reserveErr, currentAnchor),
          },
          launchMeta: { kind: 'peer_ask' },
          summary: { action: 'launched_peer_ask' },
        };
      }
      if (settledRun.status === 'completed' && actionEval?.ok && actionEval.action?.action === 'handover') {
        return {
          directive: null,
          launchMeta: { kind: 'pending_handover', evaluation: actionEval, triggerPost },
          summary: { action: 'pending_handover', evaluation: actionEval },
        };
      }
      if (allowEarlyExit && settledRun.status === 'completed' && actionEval?.ok && actionEval.action?.action === 'ask_human') {
        return {
          directive: makeWaitDirective(
            'needs_ruling',
            'ask_human',
            buildAnchor({ ...currentAnchor, askerMemberIds: [settledRun.memberId] }),
          ),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'ask_human' },
        };
      }
      return null;
    }

    if (isNonBlindConsultSolicit) {
      const peerPlan = tryPlanEndTurnPeerAction({ allowEarlyExit: false, deferOnActiveSiblings: true });
      if (peerPlan) return guardNoReserveIfUnresolved(peerPlan);
    }

    const gatherSolicitPost =
      originConsultSolicit ??
      (triggerPost?.kind === 'solicit' &&
      (triggerPost.payload?.independentReview === true ||
        (caseRecord.template === 'review_loop' && triggerPost.payload?.phase === 'review') ||
        (caseRecord.template === 'salon' && triggerPost.payload?.phase === 'salon_blind'))
        ? triggerPost
        : null);
    if (gatherSolicitPost) {
      return guardNoReserveIfUnresolved(
        planGatherDirective({ caseRecord, plan, solicitPost: gatherSolicitPost, triggerRun: settledRun }),
      );
    }

    const peerPlan = tryPlanEndTurnPeerAction();
    if (peerPlan) return guardNoReserveIfUnresolved(peerPlan);

    if (isReworkStage) {
      if (settledRun.status !== 'completed') {
        const exitClass = settledRun.status === 'cancelled' ? 'interrupted' : 'fault';
        const reason = `rework_${settledRun.status}`;
        return {
          directive: makeWaitDirective(exitClass, reason, currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason },
        };
      }
      if (caseRecord.template === 'review_loop' && !isValidDeliveryPost(settledPost) && !reworkDecision) {
        return {
          directive: makeWaitDirective('needs_ruling', 'continue_completed', currentAnchor),
          launchMeta: null,
          summary: { action: 'waiting', reason: 'continue_completed' },
        };
      }
      if (caseRecord.template === 'review_loop' && isNewProtocolCase(caseRecord) && reworkDecision) {
        if (reworkDecision.decision === 'wait') {
          const ef = reworkDecision.exitFact;
          const patchedAnchor = buildAnchor({
            ...ef.anchor,
            cycle: originTc.cycle ?? ef.anchor.cycle,
            sourceRunId: settledRun.id,
            deliveryPostId: originTc.deliveryPostId ?? caseRecord.currentV ?? ef.anchor.deliveryPostId,
            broadcastPostId: originTc.broadcastPostId ?? ef.anchor.broadcastPostId,
            ...(ef.reason === 'ask_human' ? { askerMemberIds: [settledRun.memberId] } : {}),
          });
          return {
            directive: {
              transition: {
                state: 'waiting',
                reason: ef.reason,
                exitFact: createExitFact({ class: ef.class, reason: ef.reason, anchor: patchedAnchor }),
              },
            },
            launchMeta: null,
            summary: { action: 'waiting', reason: ef.reason },
          };
        }
        if (!isValidDeliveryPost(settledPost)) {
          return {
            directive: makeWaitDirective('needs_ruling', 'continue_completed', currentAnchor),
            launchMeta: null,
            summary: { action: 'waiting', reason: 'continue_completed' },
          };
        }
        return guardNoReserveIfUnresolved(planLaunchBlindReview({
          caseRecord,
          plan,
          deliveryPost: settledPost,
          cycle: originTc.cycle ?? summarizeReworkCycles(caseRecord).maxCycle,
          sourceRunId: settledRun.id,
        }));
      }
      return {
        directive: makeWaitDirective('needs_ruling', 'rework_completed', currentAnchor),
        launchMeta: null,
        summary: { action: 'waiting', reason: 'rework_completed' },
      };
    }

    if (caseRecord.template === 'single') {
      return guardNoReserveIfUnresolved(makeSingleOutcomeDirective({ caseRecord, settledRun, settledPost, actionEval, stopped: false }));
    }

    if (caseRecord.template === 'consult') {
      const anyOtherActive = (caseRecord.runs || []).some((r) => r.id !== settledRun.id && isActiveRunStatus(r.status));
      if (anyOtherActive) return { directive: null, launchMeta: null, summary: { action: 'awaiting_other_runs' } };
      const isOk = settledRun.status === 'completed';
      return waitOutcome(isOk ? 'converged' : (settledRun.status === 'cancelled' ? 'interrupted' : 'fault'), isOk ? 'consult_completed' : `run_${settledRun.status}`, currentAnchor);
    }

    if (caseRecord.template === 'review_loop') {
      if (settledRun.status !== 'completed') {
        return waitOutcome(settledRun.status === 'cancelled' ? 'interrupted' : 'fault', `implement_${settledRun.status}`, currentAnchor);
      }
      if (settledRun.access !== 'write' || !isValidDeliveryPost(settledPost)) {
        return waitOutcome('needs_ruling', 'continue_completed', currentAnchor);
      }
      return guardNoReserveIfUnresolved(planLaunchBlindReview({
        caseRecord,
        plan,
        deliveryPost: settledPost,
        cycle: originTc.cycle ?? 0,
        sourceRunId: settledRun.id,
      }));
    }

    if (caseRecord.template === 'salon') {
      if (settledRun.status !== 'completed') {
        return waitOutcome(settledRun.status === 'cancelled' ? 'interrupted' : 'fault', `run_${settledRun.status}`, currentAnchor);
      }
      const isExplicitComplete = actionEval?.ok === true && actionEval.action?.action === 'complete' && actionEval.action.implicit !== true;
      let carryUnanimous = [];
      if (plan.end === 'explicit') {
        if (isExplicitComplete) return waitOutcome('converged', 'salon_completed', currentAnchor);
      } else {
        const activeIds = new Set(plan.participants.map((m) => m.id));
        const { unanimousMembers: prevUnanimous } = readSalonCarryMeta(settledRun, triggerPost);
        const nextUnanimousSet = new Set(prevUnanimous.filter((id) => activeIds.has(id)));
        if (activeIds.has(settledRun.memberId)) {
          if (isExplicitComplete) nextUnanimousSet.add(settledRun.memberId);
          else nextUnanimousSet.clear();
        }
        if (plan.participants.length > 0 && nextUnanimousSet.size === plan.participants.length) {
          return waitOutcome('converged', 'salon_converged', currentAnchor);
        }
        carryUnanimous = [...nextUnanimousSet];
      }
      return buildSalonTurnDirective({ caseRecord, plan, settledRun, settledPost, triggerPost, originTc, currentAnchor, carryUnanimous });
    }

    if (settledRun.status !== 'completed') {
      return waitOutcome(settledRun.status === 'cancelled' ? 'interrupted' : 'fault', `run_${settledRun.status}`, currentAnchor);
    }
    return { directive: null, launchMeta: null, summary: { action: 'noop' } };
  }

  return {
    planGatherDirective,
    planAdvanceAfterRunSettled,
  };
}
