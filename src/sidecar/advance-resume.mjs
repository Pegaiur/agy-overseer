// Case 人工恢复规划子模块（Sidecar 层）：拆分为 publish / review / pending-solicit gather / continued 四项子处理器。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';
import {
  computeRequiredReworkRuns,
  createExitFact,
  isValidGatherBroadcastForDelivery,
  isWritableMember,
  readSalonCarryMeta,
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
  resolveReworkProducer,
  summarizeReworkCycles,
} from './advance-helpers.mjs';

/**
 * 创建人工恢复执行器（单向依赖 advance-helpers / advance-gather-eval / advance-ask / advance-gather / advance-rework）。
 */
export function createAdvanceResume(ctx, askMod, gatherMod, reworkMod) {
  const {
    store,
    dispatcher,
    getInstanceId,
    transitionCaseWaiting,
    scheduleLaunchBatch,
    isHandoverPending,
    tryMakeRunSpecs,
    reserveRunsOrWait,
    getPostByIdInternal,
    getExistingGatherBroadcast,
    getLatestBroadcastPost,
    getLatestControlPost,
    publishBroadcastAndWait,
    collectPublishedSalonReplies,
    materializeLaunchItems,
  } = ctx;

  const waitWithFact = (caseRecord, exitClass, reason, anchor, extra = {}) => {
    transitionCaseWaiting(caseRecord, reason, {
      expectedSegment: caseRecord.segment,
      exitFact: createExitFact({ class: exitClass, reason, anchor }),
    });
    return { action: 'waiting', reason, ...extra };
  };

  /**
   * 子处理器 1：显式 publish（公开已齐卷独立盲审，绝不绕过裁决启动写盘）。
   */
  function handlePublishResume({ fresh, effectivePlan }) {
    const qPost = fresh.currentQ ? getPostByIdInternal(fresh, fresh.currentQ) : null;
    if (!qPost) {
      return waitWithFact(fresh, 'needs_ruling', 'no_pending_solicit', buildAnchor({ stage: effectivePlan.stage }));
    }
    const existing = getExistingGatherBroadcast(fresh, qPost.id);
    if (existing) {
      return waitWithFact(
        fresh,
        'needs_ruling',
        'already_published',
        buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id, broadcastPostId: existing.id }),
        { broadcastPost: existing },
      );
    }
    const gather = evaluateGatherStatus(fresh, qPost, store, { isHandoverPending });
    if (!gather.allRepliesPresent) {
      return waitWithFact(
        fresh,
        'fault',
        'replies_incomplete',
        buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id }),
      );
    }
    const bcRes = publishBroadcastAndWait({
      caseRecord: fresh,
      broadcast: {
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
      },
      reason: 'published',
      exitFact: createExitFact({
        class: 'needs_ruling',
        reason: 'published',
        anchor: buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id }),
      }),
    });
    return { action: 'published', broadcastPost: bcRes.post };
  }

  /**
   * 子处理器 2：发起或重开隔离盲审（review / salon_blind / 盲审 consult），revAnchor 携带当前盲写 Q 锚点。
   */
  function handleReviewResume({ fresh, plan, effectivePlan, resumeInput }) {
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

    // 携带当前盲写 Q 锚点，避免重审预留遇 budget_exhausted 补额后再恢复时误落 blind_review_pending
    let revAnchorSolicitId = latestFailedBlindSolicit?.id;
    if (revAnchorSolicitId === undefined && Number.isSafeInteger(effectivePlan.solicitPostId) && effectivePlan.solicitPostId >= 1) {
      const planQ = getPostByIdInternal(fresh, effectivePlan.solicitPostId);
      if (
        planQ &&
        planQ.kind === 'solicit' &&
        planQ.payload?.independentReview === true &&
        !getExistingGatherBroadcast(fresh, planQ.id) &&
        (effectiveDeliveryId === null || planQ.payload?.deliveryPostId === effectiveDeliveryId)
      ) {
        revAnchorSolicitId = planQ.id;
      }
    }
    const revAnchor = buildAnchor({
      stage: reviewPhase,
      cycle: fresh.template === 'review_loop' ? curCycle : undefined,
      deliveryPostId: effectiveDeliveryId ?? undefined,
      solicitPostId: revAnchorSolicitId,
    });
    if (reviewers.length === 0) {
      return waitWithFact(fresh, 'fault', 'reviewers_missing', revAnchor);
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
      return waitWithFact(fresh, 'fault', specsRes.reason, revAnchor);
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

  /**
   * 子处理器 3：处理尚未公开的待齐卷 currentQ（暂停期答齐则原子发布广播并按计划推进；真正在途盲审竞态则保底转 waiting）。
   * 返回 { handled: true, result } 或 { handled: false, fresh } 以落入 continued 子处理器。
   */
  function handlePendingSolicitGather({ fresh, plan, effectivePlan, resumeInput }) {
    if (effectivePlan.kind === 'answer_human' || !fresh.currentQ) {
      return { handled: false, fresh };
    }
    const qPost = getPostByIdInternal(fresh, fresh.currentQ);
    const qPhase = qPost?.payload?.phase ?? null;
    const isGatherableSolicit =
      Boolean(qPost) &&
      qPost.kind === 'solicit' &&
      (qPhase === 'review' ||
        qPhase === 'consult' ||
        qPhase === 'salon_blind' ||
        (fresh.template === 'consult' && qPhase === 'continue'));
    if (!isGatherableSolicit || getExistingGatherBroadcast(fresh, qPost.id)) {
      return { handled: false, fresh };
    }
    const gather = evaluateGatherStatus(fresh, qPost, store, { isHandoverPending });
    if (gather.allRepliesPresent) {
      const planned = gatherMod.planGatherDirective({
        caseRecord: fresh,
        plan,
        solicitPost: qPost,
        gatherStatus: gather,
      });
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
          // 随后落入 continued 子处理器按 effectivePlan 的目标与写权限派发。
          store.publishBroadcast({
            caseId: fresh.id,
            segment: fresh.segment,
            ...planned.directive.broadcast,
          });
          const refreshed = store.getCase(fresh.id, { viewer: 'internal_gather' });
          if (!refreshed || refreshed.state !== 'running') {
            return { handled: true, result: { action: 'noop' } };
          }
          return { handled: false, fresh: refreshed };
        }
        if (planned.directive.reserve) {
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
            return { handled: true, result: { action: 'gathered', broadcastPost: atomicRes.broadcastPost } };
          } catch (err) {
            if (err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL) {
              return { handled: true, result: { action: 'noop' } };
            }
            if (!(err instanceof ContractError)) throw err;
            const reason = err?.details?.reason || err.code || 'reserve_failed';
            const failFact = typeof planned.directive.onReserveFailureExitFact === 'function'
              ? planned.directive.onReserveFailureExitFact({ code: err.code, reason, message: err.message })
              : null;
            const bcRes = publishBroadcastAndWait({
              caseRecord: fresh,
              broadcast: planned.directive.broadcast,
              reason,
              exitFact: failFact,
            });
            return { handled: true, result: { action: 'gathered', broadcastPost: bcRes.post } };
          }
        }
        if (planned.directive.transition?.state === 'waiting') {
          const bcRes = publishBroadcastAndWait({
            caseRecord: fresh,
            broadcast: planned.directive.broadcast,
            reason: planned.directive.transition.reason,
            exitFact: planned.directive.transition.exitFact ?? null,
          });
          return { handled: true, result: { action: 'gathered', broadcastPost: bcRes.post } };
        }
        const bcRes = store.publishBroadcast({
          caseId: fresh.id,
          segment: fresh.segment,
          ...planned.directive.broadcast,
        });
        return { handled: true, result: { action: 'gathered', broadcastPost: bcRes.post } };
      }
    }
    // 仅拦截真正在途的未公开盲审竞态（含跨段仍在途的 blockingBlind.state==='in_flight'），不误伤历史已封存的失败盲审 Q0
    const isCurrentQInFlight =
      gather.anyInFlight ||
      (fresh.blockingBlind?.state === 'in_flight' && fresh.blockingBlind?.solicitPostId === qPost.id);
    if (!getExistingGatherBroadcast(fresh, qPost.id) && qPost.payload?.independentReview === true && isCurrentQInFlight) {
      return {
        handled: true,
        result: waitWithFact(
          fresh,
          'needs_ruling',
          'blind_review_pending',
          buildAnchor({ stage: effectivePlan.stage, solicitPostId: qPost.id }),
          { pendingSolicitId: qPost.id },
        ),
      };
    }
    return { handled: false, fresh };
  }

  /**
   * 子处理器 4：执行 answer_human / retry / salon_next_turn / continue 后续派发（含盲写刚广播后的转阶与 maxRounds 守卫）。
   */
  async function handleContinuedResume({ fresh, plan, effectivePlan, effectiveControlPost, resumeInput }) {
    const kind = effectivePlan.kind;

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

    // 保留 ready_to_publish 刚发布广播后转阶与 maxRounds 拦截（与 shared#computeNextSalonRoundAfterBlind 共享单一真相源）
    if (
      fresh.template === 'salon' &&
      plan.kind === 'salon' &&
      targetStage === 'salon_blind' &&
      fresh.currentQ
    ) {
      const justPublishedBc = getExistingGatherBroadcast(fresh, fresh.currentQ);
      if (justPublishedBc) {
        const nextSalonRound = computeNextSalonRoundAfterBlindGather(fresh, store);
        targetStage = 'salon_turn';
        targetBcId = justPublishedBc.id;
        targetRound = Number.isSafeInteger(effectivePlan.round)
          ? Math.max(effectivePlan.round, nextSalonRound)
          : nextSalonRound;
      }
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

    if (fresh.template === 'salon' && targetStage === 'salon_turn' && targetMembers.length > 1) {
      return waitWithFact(
        fresh,
        'needs_ruling',
        'salon_single_target_only',
        buildAnchor({ stage: 'salon_turn', broadcastPostId: targetBcId }),
      );
    }

    if ((kind === 'retry' || kind === 'continue' || kind === 'salon_next_turn') && sourceRun) {
      const isSourceAskReply =
        sourceRun.input?.phase === 'ask_reply' || sourceRun.input?.turnContext?.via === 'ask_reply';
      const srcTc = sourceRun.input?.turnContext ?? null;
      const srcStageMatches = !srcTc || srcTc.stage === effectivePlan.stage;
      if ((kind === 'retry' || kind === 'continue') && isSourceAskReply) {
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
      return waitWithFact(fresh, 'fault', 'target_member_missing', buildAnchor({ stage: targetStage }));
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
        return waitWithFact(fresh, 'needs_ruling', 'no_gather_broadcast', buildAnchor({ stage: 'review' }));
      }
    }

    // 若盲写已公开但盲写后首个 salon_turn 尚未成功预留，预留失败锚点须保持 stage='salon_blind' + broadcastPostId，
    // 防止补额/重试时丢失首次公开轮依据并错误回落复用盲写前旧轮投票。
    const targetBcPost = Number.isSafeInteger(targetBcId) ? getPostByIdInternal(fresh, targetBcId) : null;
    const isPendingFirstPostBlindSalonTurn = Boolean(
      fresh.template === 'salon' &&
      plan.kind === 'salon' &&
      targetStage === 'salon_turn' &&
      targetBcPost?.kind === 'broadcast' &&
      targetBcPost.payload?.independentReview === true &&
      !(fresh.runs || []).some((r) => {
        const isTurn =
          (r?.input?.turnContext?.stage === 'salon_turn' || r?.input?.phase === 'salon_turn') &&
          r?.input?.phase !== 'ask_reply';
        return isTurn && (
          r.input?.turnContext?.broadcastPostId === targetBcPost.id ||
          r.input?.gatherPostId === targetBcPost.id ||
          (Number.isSafeInteger(r.triggerPostId) && r.triggerPostId > targetBcPost.id)
        );
      }),
    );

    const resumeFailAnchor = isPendingFirstPostBlindSalonTurn
      ? buildAnchor({
          stage: 'salon_blind',
          solicitPostId: targetBcPost.refPostId ?? targetBcPost.payload?.solicitPostId ?? undefined,
          broadcastPostId: targetBcPost.id,
        })
      : buildAnchor({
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
      return waitWithFact(fresh, 'needs_ruling', 'budget_exhausted', resumeFailAnchor);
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
        return waitWithFact(fresh, 'fault', sanitizeReasonToken(reason, 'workspace_busy'), resumeFailAnchor);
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

    if (workspaceInfo !== null) {
      const recheck = store.getCase(fresh.id, { viewer: 'internal_gather' });
      if (!recheck || recheck.state !== 'running' || recheck.segment !== fresh.segment) {
        return { action: 'intercepted', reason: 'state_changed_before_resume' };
      }
      if (getUnresolvedRunIds(recheck).length > 0) {
        return waitWithFact(recheck, 'fault', 'unresolved_runs', resumeFailAnchor);
      }
      if (requiredReworkBudget > 0 && recheck.remainingRuns < requiredReworkBudget) {
        return waitWithFact(recheck, 'needs_ruling', 'budget_exhausted', resumeFailAnchor);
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
      return waitWithFact(fresh, 'fault', specsRes.reason, resumeFailAnchor);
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

  /**
   * 推进人工 resume 后的下一步动作（消费 Store 已校验的 resumePlan）。
   */
  async function advanceOnResume({ caseRecord, resumeInput, controlPost = null, resumePlan = null }) {
    let fresh = store.getCase(caseRecord.id, { viewer: 'internal_gather' });
    if (!fresh || fresh.state !== 'running') return { action: 'noop' };
    const effectivePlan = resumePlan ?? controlPost?.payload?.resumePlan ?? null;
    if (getUnresolvedRunIds(fresh).length > 0) {
      return waitWithFact(
        fresh,
        'fault',
        'unresolved_runs',
        buildAnchor({ stage: effectivePlan?.stage ?? (fresh.template === 'single' ? 'single' : 'review') }),
      );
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
      return handlePublishResume({ fresh, effectivePlan });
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
        return waitWithFact(
          fresh,
          'needs_ruling',
          'no_gather_broadcast',
          buildAnchor({ stage: fresh.template === 'review_loop' ? 'review' : 'rework' }),
        );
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
      return handleReviewResume({ fresh, plan, effectivePlan, resumeInput });
    }

    const gatherRes = handlePendingSolicitGather({ fresh, plan, effectivePlan, resumeInput });
    if (gatherRes.handled) return gatherRes.result;

    return handleContinuedResume({
      fresh: gatherRes.fresh,
      plan,
      effectivePlan,
      effectiveControlPost,
      resumeInput,
    });
  }

  return { advanceOnResume };
}
