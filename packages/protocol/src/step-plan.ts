// packages/protocol/src/step-plan.ts — V6 单源无猜测 step 线性规划主入口（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import type { TurnStage } from './turn-context.ts';
import {
  STEP_MESSAGE_MAX_CHARS,
  STEP_NEXT_ACTIONS,
  assertStepLaunchBudget,
  buildStepBlindReviewLaunch,
  buildStepReuseSolicitLaunch,
  buildStepReworkLaunch,
  buildStepWriteRetryLaunch,
  canRestoreWriteOnAskHuman,
  hasValidGatherForV,
  mapStepLaunchKindToResumeKind,
  normalizeStepTargetMembers,
  resolveRunResumeKind,
  resolveStepSalonPublicTurn,
  throwStepRulingRequired,
  type ResolveStepPlanInput,
  type ResolvedStepPlan,
  type StepLaunchKind,
  type StepLaunchPlan,
  type StepMutateOnlyPlan,
  type StepNextAction,
} from './step-plan-branches.ts';
import {
  assertNoBorrowedPersistentInBlindBatch,
  reconstructPlanFromV6Room,
  resolveCanAskForSeat,
  resolveDynamicCanAskForRoster,
  type ReconstructV6RoomPlanInput,
} from './v6-room-reconstruct.ts';
import type { BlockingBlindProjection, SalonResumeHint } from './v6-types.ts';

export {
  STEP_MESSAGE_MAX_CHARS,
  STEP_NEXT_ACTIONS,
  assertNoBorrowedPersistentInBlindBatch,
  mapStepLaunchKindToResumeKind,
  reconstructPlanFromV6Room,
  resolveCanAskForSeat,
  resolveDynamicCanAskForRoster,
  resolveRunResumeKind,
  type ReconstructV6RoomPlanInput,
  type ResolveStepPlanInput,
  type ResolvedStepPlan,
  type StepLaunchKind,
  type StepLaunchPlan,
  type StepMutateOnlyPlan,
  type StepNextAction,
};

const VALID_STEP_NEXT_SET: ReadonlySet<string> = new Set(STEP_NEXT_ACTIONS);

const AMBIGUOUS_STEP_REASONS: ReadonlySet<string> = new Set([
  'rework_disputed',
  'rework_no_change',
  'rework_outcome_missing',
  'review_approved',
  'review_completed',
  'consult_gathered',
]);

/**
 * V6 单源无猜测 step 线性规划（仅消费调席后最终名册 plan，明确产出 mutate_only 或 launch）：
 * - 覆盖缺卷原 Q 补跑（仅补仍在册原缺席、禁注新 message）、答复 ask_human（恢复原提问者/阶段/写权/周期与配对预算）、
 *   新盲审（blind:true / next:'review'）、写后预算耗尽补预算直评 current_v、写后 retry、rework 与公开 continue；
 * - 任何进入正式盲审的批次均按最终目标集复检零借入持久 Worker。
 */
export function resolveStepPlan(input: ResolveStepPlanInput): ResolvedStepPlan {
  if (input.caseState !== 'waiting') {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `仅 waiting 状态的房间允许执行 step，当前为 ${input.caseState}。`,
      { reason: 'case_not_waiting' },
    );
  }
  if (input.activeRunIds && input.activeRunIds.length > 0) {
    throw new ContractError(ERROR_CODES.BUSY, '房间仍有在途运行未结束，禁止执行 step。', {
      reason: 'case_has_active_runs',
      details: { conflictingRunIds: [...input.activeRunIds], next: 'wait' },
    });
  }
  if (input.unresolvedRunIds.length > 0) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '房间存在未释放的 unknown 运行占位，请先执行 release。', {
      reason: 'unresolved_runs',
      details: { unresolvedRunIds: [...input.unresolvedRunIds], next: 'release' },
    });
  }

  const extraRuns = input.extraRuns ?? 0;
  if (!Number.isInteger(extraRuns) || extraRuns < 0 || extraRuns > 32) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'extraRuns 必须为 0–32 之间的整数。', {
      reason: 'invalid_extra_runs',
    });
  }
  if (input.next !== undefined && !VALID_STEP_NEXT_SET.has(input.next)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效的 step.next：${String(input.next)}`, {
      reason: 'invalid_step_next',
    });
  }
  let normalizedMessage: string | undefined;
  if (input.message !== undefined) {
    if (
      typeof input.message !== 'string' ||
      input.message.length < 1 ||
      input.message.length > STEP_MESSAGE_MAX_CHARS ||
      input.message.trim().length === 0
    ) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `step.message 长度必须为 1–${STEP_MESSAGE_MAX_CHARS} 字符且不能为空白。`,
        { reason: 'invalid_message' },
      );
    }
    normalizedMessage = input.message.trim();
  }
  if (input.blind === true && (input.next === 'retry' || input.next === 'rework')) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `blind=true 与 next="${input.next}" 冲突，无法同时开启盲审与写操作。`,
      { reason: 'conflicting_step_options' },
    );
  }

  const plan = input.plan;
  const targets = normalizeStepTargetMembers(input.targetMembers, plan);
  const exit = input.exitFact;
  const reason = exit?.reason ?? '';
  const isInterrupted = exit?.class === 'interrupted';
  const isFault = exit?.class === 'fault';
  const stage: TurnStage =
    exit?.anchor.stage ??
    (plan.template === 'salon'
      ? 'salon_turn'
      : plan.template === 'consult'
        ? 'consult'
        : 'implement');

  const bb = input.blockingBlind ?? null;
  const isCurrentSolicitPublished =
    typeof input.currentSolicitPublished === 'boolean'
      ? input.currentSolicitPublished
      : exit?.anchor.broadcastPostId !== undefined;

  const failedIncompleteMatchesCurrent = (() => {
    if (bb?.state !== 'failed_incomplete' || bb.solicitPostId === null) return false;
    if (input.currentQ > 0 && input.currentQ !== bb.solicitPostId) return false;
    if (isCurrentSolicitPublished) return false;
    if (input.currentSolicitBlind === false) return false;
    if (exit?.anchor.broadcastPostId !== undefined) return false;
    if (
      exit?.anchor.stage !== undefined &&
      exit.anchor.stage !== 'consult' &&
      exit.anchor.stage !== 'review' &&
      exit.anchor.stage !== 'salon_blind'
    ) {
      return false;
    }
    if (exit?.anchor.solicitPostId !== undefined) {
      return exit.anchor.solicitPostId === bb.solicitPostId;
    }
    return true;
  })();

  let publishSolicitPostId: number | undefined;
  let publishMeta: {
    readonly stage?: TurnStage;
    readonly deliveryPostId?: number;
    readonly cycle?: number;
    readonly round?: number;
  } = {};
  if (input.publish === true) {
    if (bb?.state === 'in_flight') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审仍在途，无法公开广播。', {
        reason: 'blind_review_pending',
      });
    }
    if (bb?.state === 'failed_incomplete') {
      const hint = input.incompleteBlindSolicit;
      if (!failedIncompleteMatchesCurrent || !hint || hint.solicitPostId !== bb.solicitPostId) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '当前阶段无对应待公开的缺卷盲审。', {
          reason: 'no_ready_blind_review',
          details: { solicitPostId: bb.solicitPostId },
        });
      }
      if (!hint.hasValidReply) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审征询尚无有效回复，无法局部公开。', {
          reason: 'blind_review_empty',
          details: { solicitPostId: bb.solicitPostId },
        });
      }
      publishSolicitPostId = bb.solicitPostId;
      publishMeta = {
        stage: hint.stage,
        deliveryPostId: hint.deliveryPostId,
        cycle: hint.cycle,
        round: hint.round,
      };
    } else if (bb?.state === 'ready_to_publish' && bb.solicitPostId !== null) {
      const pubHint =
        input.publishableSolicit && input.publishableSolicit.solicitPostId === bb.solicitPostId
          ? input.publishableSolicit
          : null;
      if (pubHint && !pubHint.hasValidReply) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审征询尚无有效回复，无法公开广播。', {
          reason: 'blind_review_empty',
          details: { solicitPostId: bb.solicitPostId },
        });
      }
      const pubStage = pubHint?.stage ?? stage;
      const inferredDeliveryPostId =
        pubHint?.deliveryPostId ??
        (exit?.anchor.solicitPostId === bb.solicitPostId ? exit.anchor.deliveryPostId : undefined) ??
        (plan.template === 'review_loop' &&
        pubStage === 'review' &&
        input.currentQ === bb.solicitPostId
          ? input.lastDelivery?.postId
          : undefined);
      publishSolicitPostId = bb.solicitPostId;
      publishMeta = {
        stage: pubStage,
        ...(inferredDeliveryPostId !== undefined ? { deliveryPostId: inferredDeliveryPostId } : {}),
        ...(pubHint?.cycle !== undefined
          ? { cycle: pubHint.cycle }
          : exit?.anchor.cycle !== undefined
            ? { cycle: exit.anchor.cycle }
            : {}),
        ...(pubHint?.round !== undefined ? { round: pubHint.round } : {}),
      };
    } else {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '当前无待公开的未广播盲审（已公开 Q 禁止二次 publish）。', {
        reason: 'no_ready_blind_review',
      });
    }
  }

  const isVerifyLoopPostWriteBudgetExhausted =
    plan.template === 'review_loop' &&
    input.currentV > 0 &&
    input.lastDelivery != null &&
    !hasValidGatherForV(input) &&
    !isInterrupted &&
    reason === 'budget_exhausted' &&
    (stage === 'review' ||
      stage === 'implement' ||
      stage === 'rework' ||
      exit?.anchor.deliveryPostId === input.lastDelivery.postId);

  const hasExplicitLaunchIntent =
    input.next !== undefined ||
    normalizedMessage !== undefined ||
    input.blind === true ||
    targets !== undefined;

  if (!hasExplicitLaunchIntent) {
    if (
      isVerifyLoopPostWriteBudgetExhausted &&
      input.publish !== true &&
      (extraRuns > 0 || input.hasRosterChanges !== true)
    ) {
      const reviewTargets = [...plan.reviewers];
      assertNoBorrowedPersistentInBlindBatch(plan, reviewTargets);
      return assertStepLaunchBudget(input, {
        kind: 'launch',
        launchKind: 'review',
        next: 'review',
        stage: 'review',
        writesWorkspace: false,
        blind: true,
        targetMembers: Object.freeze(reviewTargets),
        deliveryPostId: input.lastDelivery!.postId,
        ...(exit?.anchor.cycle !== undefined ? { cycle: exit.anchor.cycle } : {}),
        extraRuns,
      });
    }
    if (input.publish === true || input.hasRosterChanges === true || extraRuns > 0) {
      return {
        kind: 'mutate_only',
        publish: input.publish === true,
        ...(publishSolicitPostId !== undefined ? { publishSolicitPostId } : {}),
        ...(publishMeta.stage !== undefined ? { publishStage: publishMeta.stage } : {}),
        ...(publishMeta.deliveryPostId !== undefined
          ? { publishDeliveryPostId: publishMeta.deliveryPostId }
          : {}),
        ...(publishMeta.cycle !== undefined ? { publishCycle: publishMeta.cycle } : {}),
        ...(publishMeta.round !== undefined ? { publishRound: publishMeta.round } : {}),
        extraRuns,
      };
    }
  }

  const effectiveBlockingBlind: BlockingBlindProjection | null =
    publishSolicitPostId !== undefined ? { blocked: false, state: null, solicitPostId: null } : bb;
  const effectiveIncompleteBlind =
    publishSolicitPostId !== undefined ? null : (input.incompleteBlindSolicit ?? null);
  const effectiveSalon: SalonResumeHint | null =
    input.salon && publishSolicitPostId !== undefined
      ? { ...input.salon, blindPendingUnpublished: false }
      : (input.salon ?? null);
  const withPublish = (launch: StepLaunchPlan): StepLaunchPlan =>
    publishSolicitPostId !== undefined ? { ...launch, publish: true, publishSolicitPostId } : launch;

  if (input.blind === true || input.next === 'review') {
    return buildStepBlindReviewLaunch({ input, targets, effectiveBlockingBlind, publishSolicitPostId, extraRuns });
  }
  if (input.next === 'retry') {
    return buildStepWriteRetryLaunch({
      input,
      targets,
      effectiveBlockingBlind,
      publishSolicitPostId,
      stage,
      isFault,
      isInterrupted,
      extraRuns,
    });
  }
  const pendingPublishGatherForCurrentV =
    plan.template === 'review_loop' &&
    publishSolicitPostId !== undefined &&
    input.lastDelivery != null &&
    publishMeta.stage === 'review' &&
    publishMeta.deliveryPostId === input.lastDelivery.postId;

  if (input.next === 'rework') {
    return buildStepReworkLaunch({
      input,
      targets,
      effectiveBlockingBlind,
      publishSolicitPostId,
      pendingPublishGatherForCurrentV,
      extraRuns,
    });
  }

  // 缺卷原 Q 补跑
  if (
    publishSolicitPostId === undefined &&
    effectiveBlockingBlind?.state === 'failed_incomplete' &&
    failedIncompleteMatchesCurrent &&
    effectiveIncompleteBlind &&
    effectiveIncompleteBlind.solicitPostId === effectiveBlockingBlind.solicitPostId
  ) {
    return buildStepReuseSolicitLaunch({
      input,
      targets,
      incomplete: effectiveIncompleteBlind,
      normalizedMessage,
      extraRuns,
    });
  }

  // 答复 ask_human：仅当未显式指定 next 且有效退出为 ask_human + 非空 message 时进入，严格绑定原提问者子集
  const isRealAskHuman = reason === 'ask_human' && !isInterrupted && !isFault;
  if (input.next === undefined && isRealAskHuman && normalizedMessage !== undefined) {
    const isBlindOrMultiAsk =
      (stage === 'review' && (input.currentSolicitBlind ?? true)) ||
      stage === 'salon_blind' ||
      (plan.template === 'consult' &&
        stage === 'consult' &&
        (input.currentSolicitBlind ?? input.v6Room.blind)) ||
      (exit?.anchor.questionPostIds?.length ?? 0) > 1 ||
      (exit?.anchor.askerMemberIds?.length ?? 0) > 1;
    if (isBlindOrMultiAsk) {
      throwStepRulingRequired(
        input,
        '盲审或多人 ask_human 存在多方向歧义，请显式指定 next="review" / next="rework" 或 publish 后再继续。',
      );
    }
    const allowedAskers: readonly string[] =
      exit?.anchor.askerMemberIds && exit.anchor.askerMemberIds.length > 0
        ? exit.anchor.askerMemberIds
        : input.lastRun
          ? [
              input.lastRun.via === 'ask_reply' && input.lastRun.originMemberId
                ? input.lastRun.originMemberId
                : input.lastRun.memberId,
            ]
          : plan.template === 'salon'
            ? [effectiveSalon?.lastMemberId ?? plan.participants[0]!]
            : [plan.memberIds[0]!];
    if (targets) {
      const allowedSet = new Set(allowedAskers);
      const invalid = targets.find((id) => !allowedSet.has(id));
      if (invalid !== undefined) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `答复 ask_human 必须严格绑定原提问成员 [${allowedAskers.join(', ')}]，禁止改派 ${invalid}。`,
          {
            reason: 'invalid_answer_human_target',
            details: { expectedMemberIds: [...allowedAskers], targetMembers: [...targets] },
          },
        );
      }
    }
    if (plan.template === 'salon') {
      return assertStepLaunchBudget(
        input,
        resolveStepSalonPublicTurn({
          input,
          targets,
          effectiveBlockingBlind,
          effectiveSalon,
          publishSolicitPostId,
          fromStage: stage,
          extraRuns,
          launchKind: 'answer_human',
          defaultAskerId: allowedAskers[0],
        }),
      );
    }
    const askerTargets = targets ?? allowedAskers;
    for (const id of askerTargets) {
      if (!plan.memberIds.includes(id)) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `原 ask_human 提问成员 ${id} 已不在当前名册中，无法原席恢复。`,
          { reason: 'asker_removed', details: { memberId: id } },
        );
      }
    }
    const writesWorkspace =
      askerTargets.length === 1 && canRestoreWriteOnAskHuman(plan, stage, askerTargets[0]!, input.lastRun);
    const currentCycle = exit?.anchor.cycle ?? input.lastRun?.cycle;
    if (plan.template === 'review_loop' && stage === 'rework' && writesWorkspace) {
      if (!hasValidGatherForV(input)) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          'rework 阶段答复 ask_human 必须绑定当前版本 V 的有效评审 gather 广播。',
          { reason: 'no_gather_broadcast' },
        );
      }
      const gather = input.validGatherForCurrentV!;
      return assertStepLaunchBudget(
        input,
        withPublish({
          kind: 'launch',
          launchKind: 'answer_human',
          next: 'continue',
          stage: 'rework',
          writesWorkspace: true,
          blind: false,
          targetMembers: Object.freeze([...askerTargets]),
          cycle: currentCycle ?? 1,
          ...(input.lastRun?.runId ? { sourceRunId: input.lastRun.runId } : {}),
          deliveryPostId: input.lastDelivery!.postId,
          solicitPostId: gather.solicitPostId,
          broadcastPostId: gather.broadcastPostId,
          extraRuns,
        }),
      );
    }
    return assertStepLaunchBudget(
      input,
      withPublish({
        kind: 'launch',
        launchKind: 'answer_human',
        next: 'continue',
        stage,
        writesWorkspace,
        blind: false,
        targetMembers: Object.freeze([...askerTargets]),
        ...(currentCycle !== undefined ? { cycle: currentCycle } : {}),
        ...(input.lastRun?.runId ? { sourceRunId: input.lastRun.runId } : {}),
        extraRuns,
      }),
    );
  }

  // verify_loop 写后预算耗尽补预算直评 current_v
  if (isVerifyLoopPostWriteBudgetExhausted) {
    const chosen = targets ?? plan.reviewers;
    if (targets && !targets.every((id) => plan.reviewers.includes(id))) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '写后待评审阶段仅允许向在册 reviewer 发起评审。', {
        reason: 'invalid_review_target',
      });
    }
    assertNoBorrowedPersistentInBlindBatch(plan, chosen);
    return assertStepLaunchBudget(
      input,
      withPublish({
        kind: 'launch',
        launchKind: 'review',
        next: 'review',
        stage: 'review',
        writesWorkspace: false,
        blind: true,
        targetMembers: Object.freeze([...chosen]),
        deliveryPostId: input.lastDelivery!.postId,
        ...(exit?.anchor.cycle !== undefined ? { cycle: exit.anchor.cycle } : {}),
        extraRuns,
      }),
    );
  }

  if (!isInterrupted && !isFault && reason === 'write_delivery_unverified') {
    throwStepRulingRequired(
      input,
      '写交付未核实（write_delivery_unverified），请显式指定 next="retry" 重试当前写阶段或执行 close。',
    );
  }

  const isAmbiguous =
    !isInterrupted &&
    !isFault &&
    (AMBIGUOUS_STEP_REASONS.has(reason) || (reason === 'rework_completed' && stage === 'review'));
  if (input.next === undefined && isAmbiguous && normalizedMessage === undefined) {
    throwStepRulingRequired(input, `退出原因 ${reason} 存在多个合法方向，必须显式指定 next 或操作意图。`);
  }

  if (plan.template === 'salon') {
    return assertStepLaunchBudget(
      input,
      resolveStepSalonPublicTurn({
        input,
        targets,
        effectiveBlockingBlind,
        effectiveSalon,
        publishSolicitPostId,
        fromStage: stage,
        extraRuns,
      }),
    );
  }

  if (effectiveBlockingBlind?.blocked) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在阻断中的未公开盲审，请先 publish 或处理盲审后再继续。', {
      reason: 'blind_review_pending',
      details: { solicitPostId: effectiveBlockingBlind.solicitPostId },
    });
  }

  if (plan.template === 'consult') {
    if (
      input.next === 'continue' ||
      normalizedMessage !== undefined ||
      targets !== undefined ||
      isFault ||
      isInterrupted ||
      reason === 'budget_exhausted'
    ) {
      return assertStepLaunchBudget(
        input,
        withPublish({
          kind: 'launch',
          launchKind: 'continue',
          next: 'continue',
          stage: 'consult',
          writesWorkspace: false,
          blind: false,
          targetMembers: Object.freeze([...(targets ?? plan.memberIds)]),
          extraRuns,
        }),
      );
    }
    throwStepRulingRequired(input, `无法为当前退出状态（reason=${reason || 'unknown'}）自动推导唯一后继，请显式指定 next。`);
  }

  if (input.next === 'continue') {
    return assertStepLaunchBudget(
      input,
      withPublish({
        kind: 'launch',
        launchKind: 'continue',
        next: 'continue',
        stage: stage === 'implement' || stage === 'rework' ? 'review' : stage,
        writesWorkspace: false,
        blind: false,
        targetMembers: Object.freeze([...(targets ?? plan.reviewers)]),
        ...(input.lastRun?.runId ? { sourceRunId: input.lastRun.runId } : {}),
        extraRuns,
      }),
    );
  }

  throwStepRulingRequired(
    input,
    `无法为当前退出状态（reason=${reason || 'unknown'}）自动推导唯一后继，请显式指定 next（continue/retry/review/rework）。`,
  );
}
