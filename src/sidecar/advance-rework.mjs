// Case 异步返工派发与交棒执行子模块（Sidecar 层）：launchReworkI2 与 executePendingHandover。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  computeRequiredReworkRuns,
  createExitFact,
  isValidGatherBroadcastForDelivery,
} from '../shared/protocol.mjs';
import { sanitizeReasonToken } from '../shared/validation.mjs';
import {
  findCaseMember,
  reserveEndTurnHandover,
  resolveOriginTurnContext,
} from './peer.mjs';
import {
  findOriginConsultSolicitPost,
  hasOtherActiveConsultSiblings,
} from './advance-gather-eval.mjs';
import {
  buildAnchor,
  compilePlan,
  getUnresolvedRunIds,
  isWritableMember,
  resolveReworkProducer,
  summarizeReworkCycles,
} from './advance-helpers.mjs';

/**
 * 创建异步返工启动与交棒执行器。
 */
export function createAdvanceRework(ctx, gatherMod = null) {
  const {
    store,
    dispatcher,
    getInstanceId,
    transitionCaseWaiting,
    isRunStopping,
    isHandoverPending,
    markPendingHandoverEnd,
    launchSingle,
    tryMakeRunSpec,
    reserveRunsOrWait,
    getPostByIdInternal,
  } = ctx;

  async function launchReworkI2({
    caseRecord,
    gatherPost,
    triggerPost = null,
    deliveryPostId,
    targetMemberId = null,
    message = null,
    segment = null,
    cycle = null,
  }) {
    const plan = compilePlan(caseRecord);
    const effectiveDeliveryId = deliveryPostId ?? gatherPost.payload?.deliveryPostId ?? caseRecord.currentV ?? null;
    const deliveryPost = effectiveDeliveryId ? getPostByIdInternal(caseRecord, effectiveDeliveryId) : null;
    let rawAuthor = null;
    if (typeof targetMemberId === 'string' && targetMemberId.trim()) {
      const explicitTarget = findCaseMember(caseRecord, targetMemberId.trim());
      if (explicitTarget) {
        const isAllowedTarget = plan.kind === 'review_loop'
          ? Array.isArray(plan.producers) && plan.producers.some((m) => m.id === explicitTarget.id && isWritableMember(m))
          : isWritableMember(explicitTarget);
        rawAuthor = isAllowedTarget ? explicitTarget : null;
      }
    } else {
      rawAuthor = resolveReworkProducer(caseRecord, plan, deliveryPost);
    }
    const targetSegment = Number.isSafeInteger(segment) ? segment : caseRecord.segment;
    const nextCycle = Number.isSafeInteger(cycle) && cycle >= 1 ? cycle : summarizeReworkCycles(caseRecord).maxCycle + 1;
    const baseAnchor = buildAnchor({
      stage: 'rework',
      cycle: nextCycle,
      deliveryPostId: effectiveDeliveryId ?? undefined,
      broadcastPostId: gatherPost.id,
    });
    if (getUnresolvedRunIds(caseRecord).length > 0) {
      transitionCaseWaiting(caseRecord, 'unresolved_runs', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: 'unresolved_runs', anchor: baseAnchor }),
      });
      return { action: 'waiting', reason: 'unresolved_runs' };
    }
    if (
      plan.kind === 'review_loop' &&
      !isValidGatherBroadcastForDelivery(gatherPost, caseRecord.id, {
        currentV: caseRecord.currentV ?? null,
        planDeliveryPostId: deliveryPostId ?? null,
        getPostById: (id) => getPostByIdInternal(caseRecord, id),
      })
    ) {
      transitionCaseWaiting(caseRecord, 'no_gather_broadcast', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({
          class: 'needs_ruling',
          reason: 'no_gather_broadcast',
          anchor: buildAnchor({ stage: 'review' }),
        }),
      });
      return { action: 'waiting', reason: 'no_gather_broadcast' };
    }
    if (!rawAuthor) {
      transitionCaseWaiting(caseRecord, 'writable_author_missing', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: 'writable_author_missing', anchor: baseAnchor }),
      });
      return { action: 'waiting', reason: 'writable_author_missing' };
    }
    const requiredRuns = computeRequiredReworkRuns(plan, 1);
    const budgetAnchor =
      plan.kind === 'review_loop' && !plan.legacyPauseAfterRework
        ? buildAnchor({
            stage: 'review',
            cycle: Math.max(0, nextCycle - 1),
            deliveryPostId: effectiveDeliveryId ?? undefined,
            broadcastPostId: gatherPost.id,
          })
        : baseAnchor;
    if (caseRecord.remainingRuns < requiredRuns) {
      transitionCaseWaiting(caseRecord, 'budget_exhausted', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: budgetAnchor }),
      });
      return { action: 'waiting', reason: 'budget_exhausted' };
    }
    const effectiveAuthor = { ...rawAuthor, purpose: 'implement', access: 'write' };
    try {
      const hasImages = Array.isArray(caseRecord.config?.imagePaths) && caseRecord.config.imagePaths.length > 0;
      await dispatcher.checkDriverForMember({
        member: effectiveAuthor,
        request: {
          supportsWorktree:
            caseRecord.config?.workspace?.mode === 'worktree' || caseRecord.config?.workspace?.mode === 'reuse',
          ...(hasImages ? { supportsImages: true } : {}),
        },
      });
    } catch (err) {
      const reason = err?.details?.reason || 'driver_unavailable';
      transitionCaseWaiting(caseRecord, reason, {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: sanitizeReasonToken(reason, 'driver_unavailable'), anchor: baseAnchor }),
      });
      return { action: 'waiting', reason };
    }

    let workspaceInfo = null;
    try {
      workspaceInfo = await dispatcher.prepareWorkspaceBeforeReserve({
        caseRecord,
        member: effectiveAuthor,
        requireExisting: caseRecord.config?.workspace?.mode !== 'direct',
        expectedSegment: targetSegment,
      });
    } catch (err) {
      if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
        return { action: 'intercepted', reason: err?.details?.reason || 'state_changed_before_rework' };
      }
      const reason = err?.details?.reason || 'workspace_busy';
      transitionCaseWaiting(caseRecord, reason, {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: sanitizeReasonToken(reason, 'workspace_busy'), anchor: baseAnchor }),
      });
      return { action: 'waiting', reason };
    }

    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running' || fresh.segment !== targetSegment) {
      return { action: 'intercepted', reason: 'state_changed_before_rework' };
    }
    if (getUnresolvedRunIds(fresh).length > 0) {
      transitionCaseWaiting(fresh, 'unresolved_runs', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: 'unresolved_runs', anchor: baseAnchor }),
      });
      return { action: 'waiting', reason: 'unresolved_runs' };
    }
    if (fresh.remainingRuns < requiredRuns) {
      transitionCaseWaiting(fresh, 'budget_exhausted', {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: budgetAnchor }),
      });
      return { action: 'waiting', reason: 'budget_exhausted' };
    }

    const effectiveTriggerPost = triggerPost ?? gatherPost;
    const specRes = tryMakeRunSpec({
      caseRecord: fresh,
      triggerPost: effectiveTriggerPost,
      member: effectiveAuthor,
      phase: 'rework',
      turnContext: {
        stage: 'rework',
        cycle: nextCycle,
        ...(effectiveDeliveryId ? { deliveryPostId: effectiveDeliveryId } : {}),
        broadcastPostId: gatherPost.id,
      },
      workspaceId: workspaceInfo?.workspaceId ?? null,
      inputExtra: {
        gatherPostId: gatherPost.id,
        deliveryPostId: effectiveDeliveryId,
        ...(message ? { message } : {}),
      },
    });
    if (!specRes.ok) {
      transitionCaseWaiting(fresh, specRes.reason, {
        expectedSegment: targetSegment,
        exitFact: createExitFact({ class: 'fault', reason: specRes.reason, anchor: baseAnchor }),
      });
      return { action: 'waiting', reason: specRes.reason };
    }

    const rsv = reserveRunsOrWait({
      caseRecord: fresh,
      triggerPostId: effectiveTriggerPost.id,
      expectedSegment: targetSegment,
      runs: [specRes.spec],
      exitAnchor: baseAnchor,
    });
    if (!rsv.ok) {
      return rsv.stale
        ? { action: 'intercepted', reason: rsv.err?.details?.reason || 'state_changed_before_rework' }
        : { action: 'waiting', reason: rsv.reason };
    }
    const reworkRun = rsv.reserved.runs[0];
    launchSingle(fresh, reworkRun, effectiveAuthor, effectiveTriggerPost, {
      workspaceInfo,
      deliveryPost,
      replies: gatherPost.payload?.replies ?? [],
    });
    return { action: 'launched_rework', run: reworkRun };
  }

  async function executePendingHandover({ caseRecord, run, evaluation, triggerPost = null }) {
    const originTc = resolveOriginTurnContext(caseRecord, run, triggerPost);
    const hoAnchor = buildAnchor({ stage: originTc.stage, cycle: originTc.cycle, sourceRunId: run.id });
    if (typeof isRunStopping === 'function' && isRunStopping(run.id)) {
      transitionCaseWaiting(caseRecord, 'stopped_during_handover', {
        expectedSegment: run.segment,
        exitFact: createExitFact({ class: 'interrupted', reason: 'stopped_during_handover', anchor: hoAnchor }),
      });
      return { action: 'waiting', reason: 'stopped_during_handover' };
    }
    const handleHandoverFailure = ({ reason, exitClass }) => {
      if (reason === 'stale_control') {
        return { action: 'intercepted', reason };
      }
      if (reason === 'stopped_during_handover' || reason === 'unresolved_runs') {
        transitionCaseWaiting(caseRecord, reason, {
          expectedSegment: run.segment,
          exitFact: createExitFact({ class: exitClass, reason, anchor: hoAnchor }),
        });
        return { action: 'waiting', reason };
      }
      const curCase = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
      if (!curCase || curCase.state !== 'running' || curCase.segment !== run.segment) {
        return { action: 'noop' };
      }
      const isNonBlindConsult =
        curCase.template === 'consult' &&
        originTc.stage !== 'rework';
      const originConsultSolicit = isNonBlindConsult
        ? findOriginConsultSolicitPost(curCase, triggerPost, originTc, getPostByIdInternal)
        : null;
      if (originConsultSolicit && originConsultSolicit.payload?.independentReview !== true) {
        store.recordRunPeerActionFailure({
          runId: run.id,
          failure: { action: 'handover', code: reason, reason, exitClass },
        });
        // 同步清除本 Run 的交棒在途标记后再核验兄弟态，避免双并发交棒失败互认对方在途导致永久 running
        markPendingHandoverEnd(run.id);
        const afterFail = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
        if (!afterFail || afterFail.state !== 'running' || afterFail.segment !== run.segment) {
          return { action: 'noop' };
        }
        if (hasOtherActiveConsultSiblings({
          caseRecord: afterFail,
          solicitPost: originConsultSolicit,
          excludeRunId: run.id,
          store,
          isHandoverPending,
        })) {
          return { action: 'awaiting_other_runs', reason };
        }
        if (gatherMod && typeof gatherMod.planGatherDirective === 'function') {
          const planned = gatherMod.planGatherDirective({
            caseRecord: afterFail,
            plan: compilePlan(afterFail),
            solicitPost: originConsultSolicit,
            triggerRun: run,
          });
          if (planned?.directive?.broadcast) {
            const bcRes = store.publishBroadcast({
              caseId: afterFail.id,
              segment: afterFail.segment,
              ...planned.directive.broadcast,
            });
            const rawFact = planned.directive.transition?.exitFact ?? null;
            const finalFact = rawFact && rawFact.anchor?.broadcastPostId === undefined
              ? createExitFact({ ...rawFact, anchor: { ...rawFact.anchor, broadcastPostId: bcRes.post.id } })
              : rawFact;
            transitionCaseWaiting(afterFail, planned.directive.transition?.reason || reason, {
              expectedSegment: run.segment,
              exitFact: finalFact,
            });
            return { action: 'waiting', reason: planned.directive.transition?.reason || reason };
          }
          if (planned?.directive?.transition?.state === 'waiting') {
            transitionCaseWaiting(afterFail, planned.directive.transition.reason || reason, {
              expectedSegment: run.segment,
              exitFact: planned.directive.transition.exitFact ?? null,
            });
            return { action: 'waiting', reason: planned.directive.transition.reason || reason };
          }
        }
      }
      transitionCaseWaiting(curCase, reason, {
        expectedSegment: run.segment,
        exitFact: createExitFact({ class: exitClass, reason, anchor: hoAnchor }),
      });
      return { action: 'waiting', reason };
    };

    let res;
    try {
      res = await reserveEndTurnHandover({
        store,
        dispatcher,
        caseRecord,
        run,
        evaluation,
        instanceId: getInstanceId(),
        isStopping: isRunStopping,
        triggerPost,
      });
    } catch (err) {
      const reason = sanitizeReasonToken(err?.details?.reason || err?.code, 'handover_failed');
      return handleHandoverFailure({ reason, exitClass: 'fault' });
    }
    if (!res.ok) {
      const reason = sanitizeReasonToken(res.code, 'handover_rejected');
      const exitClass = reason === 'stopped_during_handover'
        ? 'interrupted'
        : (reason === 'unresolved_runs' || reason === 'worker_preset_missing' || reason === 'member_not_found' || reason === 'workspace_busy'
            ? 'fault'
            : 'needs_ruling');
      return handleHandoverFailure({ reason, exitClass });
    }
    const fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    const targetRun = res.runs[0];
    const rawTargetMember = findCaseMember(fresh, targetRun.memberId);
    const targetMember = rawTargetMember
      ? { ...rawTargetMember, access: targetRun.access, purpose: targetRun.purpose }
      : null;
    const deliveryPost = targetRun.input?.deliveryPostId
      ? getPostByIdInternal(fresh, targetRun.input.deliveryPostId)
      : null;
    const gatherPost = targetRun.input?.gatherPostId
      ? getPostByIdInternal(fresh, targetRun.input.gatherPostId)
      : null;
    launchSingle(fresh, targetRun, targetMember, res.handoverPost, {
      workspaceInfo: res.workspaceInfo,
      ...(deliveryPost ? { deliveryPost } : {}),
      ...(Array.isArray(gatherPost?.payload?.replies) ? { replies: gatherPost.payload.replies } : {}),
    });
    return { action: 'launched_handover', handoverPost: res.handoverPost, run: targetRun };
  }

  return { launchReworkI2, executePendingHandover };
}
