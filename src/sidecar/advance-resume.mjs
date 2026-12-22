// Case 人工恢复规划子模块（Sidecar 层）：advanceOnResume。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  computeRequiredReworkRuns,
  createExitFact,
  isValidGatherBroadcastForDelivery,
} from '../shared/protocol.mjs';
import { sanitizeReasonToken } from '../shared/validation.mjs';
import { findCaseMember } from './peer.mjs';
import {
  buildGatherRepliesSnapshot,
  computeNextSalonRoundAfterBlindGather,
  computeSalonRoundUnanimousMembers,
  evaluateGatherStatus,
} from './advance-gather-eval.mjs';
import {
  buildAnchor,
  compilePlan,
  findOwnedWorktree,
  getUnresolvedRunIds,
  isValidDeliveryPost,
  isWritableMember,
  readSalonCarryMeta,
  resolveReworkProducer,
  summarizeReworkCycles,
} from './advance-helpers.mjs';

/**
 * 创建人工恢复执行器（单向依赖 advance-helpers / advance-gather-eval / advance-ask / advance-gather / advance-rework）。
 */
export function createAdvanceResume(ctx, askMod, gatherMod, reworkMod) {
  const {
    store, dispatcher, getInstanceId, transitionCaseWaiting, scheduleLaunchBatch, tryMakeRunSpecs,
    reserveRunsOrWait, getPostByIdInternal, getExistingGatherBroadcast, getLatestBroadcastPost,
    getLatestControlPost, collectPublishedSalonReplies, materializeLaunchItems,
  } = ctx;

  const waitWithFact = (caseRecord, exitClass, reason, anchor, extra = {}) => {
    transitionCaseWaiting(caseRecord, reason, {
      expectedSegment: caseRecord.segment,
      exitFact: createExitFact({ class: exitClass, reason, anchor }),
    });
    return { action: 'waiting', reason, ...extra };
  };

  /**
   * 推进人工 resume 后的下一步动作（消费 Store 已校验的 resumePlan）。
   */
  async function advanceOnResume({ caseRecord, resumeInput, controlPost = null, resumePlan = null }) {
    let fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };
    const effectivePlan = resumePlan ?? controlPost?.payload?.resumePlan ?? null;
    if (getUnresolvedRunIds(fresh).length > 0) {
      return waitWithFact(fresh, 'fault', 'unresolved_runs', buildAnchor({ stage: effectivePlan?.stage ?? (fresh.template === 'single' ? 'single' : 'review') }));
    }
    if (!effectivePlan) {
      transitionCaseWaiting(fresh, 'resume_plan_missing', { expectedSegment: fresh.segment });
      return { action: 'waiting', reason: 'resume_plan_missing' };
    }
    const plan = compilePlan(fresh);
    const effectiveControlPost = controlPost ?? getLatestControlPost(fresh);

    const holdOutcome = askMod.settlePendingReturnHoldsOnResume({
      fresh,
      next: effectivePlan.next,
      effectivePlan,
      resumeInput,
      controlPost: effectiveControlPost,
    });
    if (holdOutcome?.action === 'launched_ask_return') {
      if (Array.isArray(holdOutcome.launchItems) && holdOutcome.launchItems.length > 0) {
        scheduleLaunchBatch(holdOutcome.launchItems);
      }
      return holdOutcome;
    }
    if (holdOutcome?.action === 'waiting') return holdOutcome;
    if (holdOutcome?.action === 'stale') return { action: 'noop' };

    fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };
    const kind = effectivePlan.kind;

    if (kind === 'publish') {
      const qPost = fresh.currentQ ? getPostByIdInternal(fresh, fresh.currentQ) : null;
      if (!qPost) {
        transitionCaseWaiting(fresh, 'no_pending_solicit', { expectedSegment: fresh.segment });
        return { action: 'waiting', reason: 'no_pending_solicit' };
      }
      const existing = getExistingGatherBroadcast(fresh, qPost.id);
      if (existing) {
        return waitWithFact(fresh, 'needs_ruling', 'already_published', buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id, broadcastPostId: existing.id }), { broadcastPost: existing });
      }
      const gather = evaluateGatherStatus(fresh, qPost, store);
      if (!gather.allRepliesPresent) {
        return waitWithFact(fresh, 'fault', 'replies_incomplete', buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id }));
      }
      const bcRes = store.publishBroadcast({
        caseId: fresh.id,
        segment: fresh.segment,
        refPostId: qPost.id,
        fromMember: null,
        toMembers: fresh.members.map((m) => m.id),
        payload: {
          kind: 'gather',
          solicitPostId: qPost.id,
          deliveryPostId: qPost.payload?.deliveryPostId ?? fresh.currentV ?? null,
          independentReview: qPost.payload?.independentReview === true,
          replyPostIds: gather.replies.map((p) => p.id),
          replies: buildGatherRepliesSnapshot(gather.replies),
        },
      });
      transitionCaseWaiting(fresh, 'published', {
        expectedSegment: fresh.segment,
        exitFact: createExitFact({
          class: 'needs_ruling',
          reason: 'published',
          anchor: buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id, broadcastPostId: bcRes.post.id }),
        }),
      });
      return { action: 'published', broadcastPost: bcRes.post };
    }

    if (kind === 'rework') {
      const anchorBcId = Number.isSafeInteger(effectivePlan.broadcastPostId) ? effectivePlan.broadcastPostId : null;
      const gatherPost =
        (anchorBcId !== null ? getPostByIdInternal(fresh, anchorBcId) : null) ??
        (fresh.currentQ ? getExistingGatherBroadcast(fresh, fresh.currentQ) : null) ??
        null;
      const validGather =
        fresh.template === 'review_loop'
          ? isValidGatherBroadcastForDelivery(gatherPost, fresh.id, {
              currentV: fresh.currentV ?? null,
              planDeliveryPostId: effectivePlan.deliveryPostId ?? null,
              getPostById: (id) => getPostByIdInternal(fresh, id),
            })
          : Boolean(
              gatherPost &&
              gatherPost.caseId === fresh.id &&
              gatherPost.kind === 'broadcast' &&
              gatherPost.payload?.kind !== 'ask_gather',
            );
      if (!validGather) {
        return waitWithFact(fresh, 'needs_ruling', 'no_gather_broadcast', buildAnchor({ stage: fresh.template === 'review_loop' ? 'review' : 'rework' }));
      }
      return reworkMod.launchReworkI2({
        caseRecord: fresh,
        gatherPost,
        triggerPost: effectiveControlPost,
        deliveryPostId: effectivePlan.deliveryPostId ?? fresh.currentV ?? gatherPost.payload?.deliveryPostId ?? null,
        targetMemberId: Array.isArray(effectivePlan.targetMembers) && effectivePlan.targetMembers.length === 1
          ? effectivePlan.targetMembers[0]
          : null,
        message: resumeInput?.message ?? null,
        segment: fresh.segment,
      });
    }

    if (kind === 'review') {
      const effectiveDeliveryId = effectivePlan.deliveryPostId ?? fresh.currentV ?? null;
      if (fresh.template === 'review_loop') {
        const targetDelivPost = Number.isSafeInteger(effectiveDeliveryId)
          ? getPostByIdInternal(fresh, effectiveDeliveryId)
          : null;
        if (!isValidDeliveryPost(targetDelivPost)) {
          return waitWithFact(fresh, 'needs_ruling', 'delivery_missing', buildAnchor({ stage: 'implement' }));
        }
      }
      let latestFailedBlindSolicit = null;
      if (fresh.blindReviewPending) {
        const blindSolicits = store.posts
          .listPostsByCaseAndKind(fresh.id, 'solicit', { viewer: 'internal_gather' })
          .filter((p) => p?.payload?.independentReview === true);
        for (const q of blindSolicits) {
          if (
            !getExistingGatherBroadcast(fresh, q.id) &&
            (effectiveDeliveryId === null || q.payload?.deliveryPostId === effectiveDeliveryId)
          ) {
            latestFailedBlindSolicit = q;
          }
        }
      }
      const reviewPhase =
        fresh.template === 'salon'
          ? 'salon_blind'
          : (fresh.template === 'consult' ? 'consult' : 'review');
      const explicitReviewers =
        Array.isArray(effectivePlan.targetMembers) && effectivePlan.targetMembers.length > 0
          ? effectivePlan.targetMembers.map((id) => findCaseMember(fresh, id)).filter(Boolean)
          : [];
      const retryMembersFromFailedQ = Array.isArray(latestFailedBlindSolicit?.toMembers)
        ? latestFailedBlindSolicit.toMembers.map((id) => findCaseMember(fresh, id)).filter(Boolean)
        : [];
      const reviewers = explicitReviewers.length > 0
        ? explicitReviewers
        : (retryMembersFromFailedQ.length > 0
            ? retryMembersFromFailedQ
            : (plan.kind === 'review_loop'
                ? [...plan.reviewers]
                : (plan.participants ? [...plan.participants] : [...fresh.members])));
      const curCycle = Number.isSafeInteger(effectivePlan.cycle) && effectivePlan.cycle >= 0
        ? effectivePlan.cycle
        : summarizeReworkCycles(fresh).maxCycle;
      const revAnchor = buildAnchor({
        stage: reviewPhase,
        cycle: fresh.template === 'review_loop' ? curCycle : undefined,
        deliveryPostId: effectiveDeliveryId ?? undefined,
      });
      if (reviewers.length === 0) {
        transitionCaseWaiting(fresh, 'reviewers_missing', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: 'reviewers_missing', anchor: revAnchor }),
        });
        return { action: 'waiting', reason: 'reviewers_missing' };
      }
      const tc = {
        stage: reviewPhase,
        ...(fresh.template === 'review_loop' ? { cycle: curCycle } : {}),
        ...(effectiveDeliveryId ? { deliveryPostId: effectiveDeliveryId } : {}),
      };
      const solicitSpec = {
        kind: 'solicit',
        fromMember: null,
        toMembers: reviewers.map((m) => m.id),
        refPostId: effectiveDeliveryId,
        payload: {
          independentReview: true,
          explicitReviewRetry: true,
          phase: reviewPhase,
          deliveryPostId: effectiveDeliveryId,
          turnContext: tc,
          ...(resumeInput?.message ? { message: resumeInput.message } : {}),
        },
      };
      const specsRes = tryMakeRunSpecs(
        reviewers.map((m) => ({
          caseRecord: fresh,
          triggerPost: solicitSpec,
          member: m,
          phase: reviewPhase,
          turnContext: tc,
          accessOverride: 'read',
          purposeOverride: fresh.template === 'review_loop' ? 'review' : m.purpose,
        })),
      );
      if (!specsRes.ok) {
        transitionCaseWaiting(fresh, specsRes.reason, {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: specsRes.reason, anchor: revAnchor }),
        });
        return { action: 'waiting', reason: specsRes.reason };
      }
      const rsv = reserveRunsOrWait({
        caseRecord: fresh,
        triggerPost: solicitSpec,
        expectedSegment: fresh.segment,
        runs: specsRes.specs,
        exitAnchor: revAnchor,
      });
      if (!rsv.ok) return { action: 'waiting', reason: rsv.reason };
      const deliveryPost = effectiveDeliveryId ? getPostByIdInternal(fresh, effectiveDeliveryId) : null;
      scheduleLaunchBatch(
        rsv.reserved.runs.map((r) => ({
          caseRecord: fresh,
          run: r,
          member: findCaseMember(fresh, r.memberId),
          triggerPost: rsv.reserved.triggerPost,
          deliveryPost,
        })),
      );
      return { action: 'launched_review', runs: rsv.reserved.runs };
    }

    // answer_human / retry / salon_next_turn / continue：若存在未齐卷且未公开的真实盲审/齐卷 currentQ，收齐则原子公开并推进
    if (kind !== 'answer_human' && fresh.currentQ) {
      const qPost = getPostByIdInternal(fresh, fresh.currentQ);
      const qPhase = qPost?.payload?.phase ?? null;
      const isGatherableSolicit =
        Boolean(qPost) &&
        qPost.kind === 'solicit' &&
        (qPhase === 'review' ||
          qPhase === 'consult' ||
          qPhase === 'salon_blind' ||
          (fresh.template === 'consult' && qPhase === 'continue'));
      if (isGatherableSolicit && !getExistingGatherBroadcast(fresh, qPost.id)) {
        const gather = evaluateGatherStatus(fresh, qPost, store);
        if (gather.allRepliesPresent) {
          const planned = gatherMod.planGatherDirective({ caseRecord: fresh, plan, solicitPost: qPost });
          if (planned.directive?.broadcast) {
            const hasExplicitTargets =
              Array.isArray(resumeInput?.targetMembers) && resumeInput.targetMembers.length > 0;
            const reserveWouldWrite = Boolean(
              planned.directive.reserve?.runs?.some((spec) => spec?.access === 'write'),
            );
            const reserveViolatesPlan =
              Boolean(planned.directive.reserve) &&
              (hasExplicitTargets || (reserveWouldWrite && effectivePlan.writesWorkspace !== true));
            if (reserveViolatesPlan) {
              // 仅完成齐卷广播落账，严禁以 planned.directive.reserve 覆盖已确认的 effectivePlan；
              // 随后落入下方主推进分支按 effectivePlan 的目标与写权限派发。
              store.publishBroadcast({
                caseId: fresh.id,
                segment: fresh.segment,
                ...planned.directive.broadcast,
              });
              fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
              if (!fresh || fresh.state !== 'running') return { action: 'noop' };
            } else if (planned.directive.reserve) {
              try {
                const atomicRes = store.publishBroadcastAndReserve({
                  caseId: fresh.id,
                  expectedSegment: fresh.segment,
                  expectedCaseState: 'running',
                  broadcast: planned.directive.broadcast,
                  reserve: planned.directive.reserve,
                  instanceId: getInstanceId(),
                });
                scheduleLaunchBatch(
                  materializeLaunchItems({
                    caseRecord: fresh,
                    advanceResult: {
                      reservedRuns: atomicRes.reserved.runs,
                      triggerPost: atomicRes.reserved.triggerPost ?? atomicRes.broadcastPost,
                      broadcastPost: atomicRes.broadcastPost,
                    },
                    launchMeta: planned.launchMeta,
                  }),
                );
                return { action: 'gathered', broadcastPost: atomicRes.broadcastPost };
              } catch (err) {
                if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
                  return { action: 'noop' };
                }
                if (!(err instanceof ContractError)) throw err;
                const reason = err?.details?.reason || err.code || 'reserve_failed';
                const bcRes = store.publishBroadcast({
                  caseId: fresh.id,
                  segment: fresh.segment,
                  ...planned.directive.broadcast,
                });
                const failFact = typeof planned.directive.onReserveFailureExitFact === 'function'
                  ? planned.directive.onReserveFailureExitFact({ code: err.code, reason, message: err.message })
                  : null;
                transitionCaseWaiting(fresh, reason, {
                  expectedSegment: fresh.segment,
                  exitFact: failFact && failFact.anchor?.broadcastPostId === undefined
                    ? createExitFact({ ...failFact, anchor: { ...failFact.anchor, broadcastPostId: bcRes.post.id } })
                    : failFact,
                });
                return { action: 'gathered', broadcastPost: bcRes.post };
              }
            } else {
              const bcRes = store.publishBroadcast({
                caseId: fresh.id,
                segment: fresh.segment,
                ...planned.directive.broadcast,
              });
              if (planned.directive.transition?.state === 'waiting') {
                const rawFact = planned.directive.transition.exitFact;
                const patchedFact = rawFact && rawFact.anchor?.broadcastPostId === undefined
                  ? createExitFact({ ...rawFact, anchor: { ...rawFact.anchor, broadcastPostId: bcRes.post.id } })
                  : rawFact;
                transitionCaseWaiting(fresh, planned.directive.transition.reason, {
                  expectedSegment: fresh.segment,
                  exitFact: patchedFact,
                });
              }
              return { action: 'gathered', broadcastPost: bcRes.post };
            }
          }
        }
        if (!getExistingGatherBroadcast(fresh, qPost.id) && qPost.payload?.independentReview === true && kind !== 'retry') {
          return waitWithFact(fresh, 'needs_ruling', 'blind_review_pending', buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id }), { pendingSolicitId: qPost.id });
        }
      }
    }

    // 消费控制事务层 resolveResumePlan 已校验的单一真相源（严禁再过滤未知成员或静默回退 plan.lead）
    let targetMembers = [];
    if (Array.isArray(effectivePlan.targetMembers) && effectivePlan.targetMembers.length > 0) {
      targetMembers = effectivePlan.targetMembers.map((id) => findCaseMember(fresh, id));
      if (targetMembers.some((m) => !m)) {
        return waitWithFact(fresh, 'fault', 'target_member_missing', buildAnchor({ stage: effectivePlan.stage }));
      }
    }

    const latestBc = getLatestBroadcastPost(fresh);
    const sourceRun = effectivePlan.sourceRunId
      ? (fresh.runs || []).find((r) => r.id === effectivePlan.sourceRunId) ?? null
      : null;

    let targetStage = effectivePlan.stage;
    let targetCycle = effectivePlan.cycle;
    let targetRound = effectivePlan.round ?? sourceRun?.input?.turnContext?.round ?? undefined;
    let targetBcId = effectivePlan.broadcastPostId ?? sourceRun?.input?.turnContext?.broadcastPostId ?? latestBc?.id ?? undefined;
    let targetDelivId = effectivePlan.deliveryPostId ?? sourceRun?.input?.turnContext?.deliveryPostId ?? fresh.currentV ?? undefined;
    let carriedAdvisorSeatIdx = sourceRun ? readSalonCarryMeta(sourceRun).seatIndex : null;
    if (
      fresh.template === 'salon' &&
      plan.kind === 'salon' &&
      targetStage === 'salon_blind' &&
      fresh.currentQ &&
      getExistingGatherBroadcast(fresh, fresh.currentQ)
    ) {
      const nextSalonRound = computeNextSalonRoundAfterBlindGather(fresh, store);
      targetStage = 'salon_turn';
      targetRound = Number.isSafeInteger(effectivePlan.round)
        ? Math.max(effectivePlan.round, nextSalonRound)
        : nextSalonRound;
    }

    if (
      fresh.template === 'salon' &&
      plan.kind === 'salon' &&
      targetStage === 'salon_turn' &&
      plan.maxRounds !== null &&
      Number.isSafeInteger(targetRound) &&
      targetRound > plan.maxRounds
    ) {
      return waitWithFact(
        fresh,
        'needs_ruling',
        'max_rounds_reached',
        buildAnchor({ stage: 'salon_turn', broadcastPostId: targetBcId }),
      );
    }

    if ((kind === 'retry' || kind === 'continue' || kind === 'salon_next_turn') && sourceRun) {
      const isSourceAskReply =
        sourceRun.input?.phase === 'ask_reply' || sourceRun.input?.turnContext?.via === 'ask_reply';
      const srcTc = sourceRun.input?.turnContext ?? null;
      const srcStageMatches = !srcTc || srcTc.stage === effectivePlan.stage;
      if ((kind === 'retry' || kind === 'continue') && isSourceAskReply && (targetStage === 'implement' || targetStage === 'rework')) {
        const askPost = sourceRun.triggerPostId ? getPostByIdInternal(fresh, sourceRun.triggerPostId) : null;
        if (targetMembers.length === 0 && askPost?.fromMember) {
          const origAsker = findCaseMember(fresh, askPost.fromMember);
          if (origAsker) targetMembers = [origAsker];
        }
        if (askPost?.payload?.returnDeliveryPostId) targetDelivId = askPost.payload.returnDeliveryPostId;
        if (askPost?.payload?.returnGatherPostId) targetBcId = askPost.payload.returnGatherPostId;
        if (targetCycle === undefined && Number.isSafeInteger(askPost?.payload?.turnContext?.cycle)) {
          targetCycle = askPost.payload.turnContext.cycle;
        }
      } else if (srcStageMatches) {
        if (targetMembers.length === 0) {
          const srcMember = findCaseMember(fresh, sourceRun.memberId);
          if (srcMember) targetMembers = [srcMember];
        }
        if (srcTc) {
          if (targetCycle === undefined) targetCycle = srcTc.cycle;
          if (targetRound === undefined) targetRound = srcTc.round;
          if (!Number.isSafeInteger(effectivePlan.broadcastPostId)) {
            targetBcId = srcTc.broadcastPostId ?? targetBcId;
          }
          if (!Number.isSafeInteger(effectivePlan.deliveryPostId)) {
            targetDelivId = srcTc.deliveryPostId ?? targetDelivId;
          }
        }
      }
    }

    if (kind === 'answer_human' && targetMembers.length === 1) {
      const askerRuns = (fresh.runs || []).filter((r) => r.memberId === targetMembers[0].id);
      const lastAskerRun = askerRuns.at(-1) ?? null;
      if (carriedAdvisorSeatIdx === null && lastAskerRun) {
        carriedAdvisorSeatIdx = readSalonCarryMeta(lastAskerRun).seatIndex;
      }
      const lastTc = lastAskerRun?.input?.turnContext ?? null;
      if (lastTc && (!lastTc.stage || lastTc.stage === effectivePlan.stage)) {
        if (targetCycle === undefined) targetCycle = lastTc.cycle;
        if (targetRound === undefined) targetRound = lastTc.round;
        const delivCompatible =
          !lastTc.deliveryPostId || !targetDelivId || lastTc.deliveryPostId === targetDelivId;
        if (!Number.isSafeInteger(effectivePlan.broadcastPostId) && lastTc.broadcastPostId && delivCompatible) {
          targetBcId = lastTc.broadcastPostId;
        }
        if (!Number.isSafeInteger(effectivePlan.deliveryPostId) && lastTc.deliveryPostId && delivCompatible) {
          targetDelivId = lastTc.deliveryPostId;
        }
      }
    }

    if (targetMembers.length === 0) {
      if (plan.kind === 'review_loop') {
        if (targetStage === 'review') {
          targetMembers = [...plan.reviewers];
        } else if (targetStage === 'rework') {
          const delivForOwner = Number.isSafeInteger(targetDelivId) ? getPostByIdInternal(fresh, targetDelivId) : null;
          const reworkOwner = resolveReworkProducer(fresh, plan, delivForOwner);
          targetMembers = reworkOwner ? [reworkOwner] : (plan.lead ? [plan.lead] : []);
        } else {
          targetMembers = plan.lead ? [plan.lead] : [];
        }
      } else if (plan.kind === 'salon') {
        targetMembers = plan.participants[0] ? [plan.participants[0]] : [];
        targetStage = 'salon_turn';
        if (targetRound === undefined) {
          targetRound = plan.blindFirst ? 2 : 1;
        }
      } else if (plan.kind === 'consult') {
        targetMembers = [plan.participants[0]];
      } else if (plan.kind === 'single') {
        targetMembers = [plan.member];
      }
    }

    if (targetMembers.length === 0) {
      transitionCaseWaiting(fresh, 'target_member_missing', { expectedSegment: fresh.segment });
      return { action: 'waiting', reason: 'target_member_missing' };
    }

    // 写权限资格消费 resolveResumePlan 单一真相源，并守住只读成员不可被升写的不变量
    const isWriteResume =
      effectivePlan.writesWorkspace === true &&
      targetMembers.length === 1 &&
      isWritableMember(targetMembers[0]);

    if (fresh.template === 'review_loop' && targetStage === 'rework' && isWriteResume) {
      const boundBc = Number.isSafeInteger(targetBcId) ? getPostByIdInternal(fresh, targetBcId) : null;
      const validBoundBc = isValidGatherBroadcastForDelivery(boundBc, fresh.id, {
        currentV: fresh.currentV ?? null,
        planDeliveryPostId: effectivePlan.deliveryPostId ?? targetDelivId ?? null,
        getPostById: (id) => getPostByIdInternal(fresh, id),
      });
      if (!validBoundBc) {
        transitionCaseWaiting(fresh, 'no_gather_broadcast', {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({
            class: 'needs_ruling',
            reason: 'no_gather_broadcast',
            anchor: buildAnchor({ stage: 'review' }),
          }),
        });
        return { action: 'waiting', reason: 'no_gather_broadcast' };
      }
    }

    const resumeFailAnchor = buildAnchor({
      stage: targetStage,
      cycle: targetCycle,
      sourceRunId: sourceRun?.id ?? undefined,
      deliveryPostId: targetDelivId,
      broadcastPostId: targetBcId,
    });
    const requiredReworkBudget =
      fresh.template === 'review_loop' && targetStage === 'rework' && isWriteResume
        ? computeRequiredReworkRuns(plan, targetMembers.length)
        : 0;
    if (requiredReworkBudget > 0 && fresh.remainingRuns < requiredReworkBudget) {
      transitionCaseWaiting(fresh, 'budget_exhausted', {
        expectedSegment: fresh.segment,
        exitFact: createExitFact({
          class: 'needs_ruling',
          reason: 'budget_exhausted',
          anchor: resumeFailAnchor,
        }),
      });
      return { action: 'waiting', reason: 'budget_exhausted' };
    }

    let workspaceInfo = null;
    if (isWriteResume && fresh.config?.workspace?.mode !== 'direct') {
      const hasExistingWt = fresh.config?.workspace?.mode === 'reuse' || findOwnedWorktree(fresh) !== null;
      try {
        workspaceInfo = await dispatcher.prepareWorkspaceBeforeReserve({
          caseRecord: fresh,
          member: { ...targetMembers[0], purpose: 'implement', access: 'write' },
          requireExisting: hasExistingWt,
          expectedSegment: fresh.segment,
        });
      } catch (err) {
        if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
          return { action: 'intercepted', reason: err?.details?.reason || 'state_changed_before_resume' };
        }
        const reason = err?.details?.reason || 'workspace_busy';
        transitionCaseWaiting(fresh, reason, {
          expectedSegment: fresh.segment,
          exitFact: createExitFact({ class: 'fault', reason: sanitizeReasonToken(reason, 'workspace_busy'), anchor: resumeFailAnchor }),
        });
        return { action: 'waiting', reason };
      }
    }

    const phase = fresh.template === 'salon'
      ? 'salon_turn'
      : (targetStage === 'rework' && isWriteResume
          ? 'rework'
          : (targetStage === 'implement' && isWriteResume ? 'implement' : 'continue'));
    // 直接消费 resolveResumePlan 产出的席位游标，保持顺序轮转与顾问席位一致
    let salonSeatIdx = null;
    if (fresh.template === 'salon' && plan.kind === 'salon') {
      if (Number.isSafeInteger(effectivePlan.seatIndex) && effectivePlan.seatIndex >= 0) {
        salonSeatIdx = effectivePlan.seatIndex;
      } else {
        const matchedIdx = plan.participants.findIndex((m) => m.id === targetMembers[0].id);
        salonSeatIdx = matchedIdx >= 0 ? matchedIdx : (carriedAdvisorSeatIdx !== null ? carriedAdvisorSeatIdx : 0);
      }
    }
    const salonRoundForCarry = Number.isSafeInteger(targetRound) && targetRound >= 1
      ? targetRound
      : (plan.kind === 'salon' && plan.blindFirst ? 2 : 1);
    const carryUnanimousMembers = salonSeatIdx !== null
      ? computeSalonRoundUnanimousMembers(fresh, plan, salonRoundForCarry, store)
      : [];
    const isBlindRetry =
      kind === 'retry' &&
      fresh.currentQ &&
      getPostByIdInternal(fresh, fresh.currentQ)?.payload?.independentReview === true &&
      !getExistingGatherBroadcast(fresh, fresh.currentQ);
    if (isBlindRetry && !isWriteResume) {
      transitionCaseWaiting(fresh, 'blind_review_pending', {
        expectedSegment: fresh.segment,
        exitFact: createExitFact({
          class: 'needs_ruling',
          reason: 'blind_review_pending',
          anchor: buildAnchor({ stage: effectivePlan.stage, solicitPostId: fresh.currentQ }),
        }),
      });
      return { action: 'waiting', reason: 'blind_review_pending', pendingSolicitId: fresh.currentQ };
    }

    if (workspaceInfo !== null) {
      const recheck = store.getCase(fresh.id, { viewer: 'internal_gather' });
      if (!recheck || recheck.state !== 'running' || recheck.segment !== fresh.segment) {
        return { action: 'intercepted', reason: 'state_changed_before_resume' };
      }
      if (getUnresolvedRunIds(recheck).length > 0) {
        transitionCaseWaiting(recheck, 'unresolved_runs', {
          expectedSegment: recheck.segment,
          exitFact: createExitFact({ class: 'fault', reason: 'unresolved_runs', anchor: resumeFailAnchor }),
        });
        return { action: 'waiting', reason: 'unresolved_runs' };
      }
      if (requiredReworkBudget > 0 && recheck.remainingRuns < requiredReworkBudget) {
        transitionCaseWaiting(recheck, 'budget_exhausted', {
          expectedSegment: recheck.segment,
          exitFact: createExitFact({
            class: 'needs_ruling',
            reason: 'budget_exhausted',
            anchor: resumeFailAnchor,
          }),
        });
        return { action: 'waiting', reason: 'budget_exhausted' };
      }
      fresh = recheck;
    }

    const solicitSpec = {
      kind: 'solicit',
      fromMember: null,
      toMembers: targetMembers.map((m) => m.id),
      refPostId: targetBcId ?? latestBc?.id ?? null,
      payload: {
        independentReview: false,
        phase,
        ...(targetRound !== undefined ? { round: targetRound } : {}),
        ...(salonSeatIdx !== null ? { seatIndex: salonSeatIdx, unanimousMembers: carryUnanimousMembers } : {}),
        ...(targetBcId ? { gatherPostId: targetBcId } : {}),
        ...(resumeInput?.message ? { message: resumeInput.message } : {}),
      },
    };
    const nextTc = {
      stage: targetStage,
      ...(targetCycle !== undefined ? { cycle: targetCycle } : {}),
      ...(targetRound !== undefined ? { round: targetRound } : {}),
      ...(targetDelivId ? { deliveryPostId: targetDelivId } : {}),
      ...(targetBcId ? { broadcastPostId: targetBcId } : {}),
    };
    const useDirectControlTrigger = isWriteResume && Boolean(effectiveControlPost);
    const effectiveTriggerPost = useDirectControlTrigger ? effectiveControlPost : solicitSpec;
    const forceReadOnly = !isWriteResume;
    const specsRes = tryMakeRunSpecs(
      targetMembers.map((m) => ({
        caseRecord: fresh,
        triggerPost: effectiveTriggerPost,
        member: m,
        phase,
        turnContext: nextTc,
        workspaceId: isWriteResume ? (workspaceInfo?.workspaceId ?? findOwnedWorktree(fresh)?.id ?? null) : null,
        ...(forceReadOnly
          ? {
              accessOverride: 'read',
              purposeOverride: m.purpose === 'implement' ? 'research' : m.purpose,
            }
          : { accessOverride: 'write', purposeOverride: 'implement' }),
        inputExtra: {
          ...(targetBcId ? { gatherPostId: targetBcId } : {}),
          ...(targetDelivId ? { deliveryPostId: targetDelivId } : {}),
          ...(salonSeatIdx !== null ? { seatIndex: salonSeatIdx, unanimousMembers: carryUnanimousMembers } : {}),
          ...(resumeInput?.message ? { message: resumeInput.message } : {}),
        },
      })),
    );
    if (!specsRes.ok) {
      transitionCaseWaiting(fresh, specsRes.reason, {
        expectedSegment: fresh.segment,
        exitFact: createExitFact({ class: 'fault', reason: specsRes.reason, anchor: resumeFailAnchor }),
      });
      return { action: 'waiting', reason: specsRes.reason };
    }
    const rsv = reserveRunsOrWait({
      caseRecord: fresh,
      ...(useDirectControlTrigger ? { triggerPostId: effectiveControlPost.id } : { triggerPost: solicitSpec }),
      expectedSegment: fresh.segment,
      runs: specsRes.specs,
      exitAnchor: resumeFailAnchor,
    });
    if (!rsv.ok) return { action: 'waiting', reason: rsv.reason };
    const deliveryPost = targetDelivId ? getPostByIdInternal(fresh, targetDelivId) : null;
    const contextBc = targetBcId ? getPostByIdInternal(fresh, targetBcId) : latestBc;
    scheduleLaunchBatch(
      rsv.reserved.runs.map((r) => ({
        caseRecord: fresh,
        run: r,
        member: findCaseMember(fresh, r.memberId),
        triggerPost: rsv.reserved.triggerPost ?? effectiveControlPost,
        ...(isWriteResume && workspaceInfo ? { workspaceInfo } : {}),
        ...(deliveryPost ? { deliveryPost } : {}),
        replies: fresh.template === 'salon'
          ? collectPublishedSalonReplies(fresh, { latestBc: contextBc })
          : (contextBc?.payload?.replies ?? []),
      })),
    );
    return { action: 'continued', runs: rsv.reserved.runs };
  }

  return { advanceOnResume };
}
