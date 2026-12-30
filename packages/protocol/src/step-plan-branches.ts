// packages/protocol/src/step-plan-branches.ts — resolveStepPlan 分支校验与 Salon 公开轮推导（零 node:*、零 DOM）

import type { CompiledCasePlan } from './case-plan-types.ts';
import type { CaseState } from './domain.ts';
import { ContractError, ERROR_CODES } from './errors.ts';
import {
  computeProtocolSuggestedActions,
  type ProtocolExitFact,
  type ProtocolSuggestedAction,
} from './exit-boundary.ts';
import type { TurnStage } from './turn-context.ts';
import { computeTurnBudgetRequirement } from './turn-spec.ts';
import { assertNoBorrowedPersistentInBlindBatch } from './v6-room-reconstruct.ts';
import type {
  BlockingBlindProjection,
  IncompleteBlindSolicitHint,
  LastRunResumeHint,
  SalonResumeHint,
  V6RoomConfig,
  ValidGatherBroadcastRef,
} from './v6-types.ts';

export const STEP_NEXT_ACTIONS = Object.freeze([
  'continue',
  'retry',
  'review',
  'rework',
] as const);
export type StepNextAction = (typeof STEP_NEXT_ACTIONS)[number];

export const STEP_MESSAGE_MAX_CHARS = 16_384;

export type StepLaunchKind =
  | 'reuse_blind_solicit'
  | 'answer_human'
  | 'review'
  | 'retry'
  | 'rework'
  | 'salon_next_turn'
  | 'continue';

/** 将 V6 stepLaunchKind 单源映射为既有 resumeKind 语义，保证预留/启动/提示词/结算对盲审与公开续谈判定一致。 */
export function mapStepLaunchKindToResumeKind(launchKind: StepLaunchKind | string): string {
  switch (launchKind) {
    case 'reuse_blind_solicit':
      return 'reuse_solicit';
    case 'answer_human':
      return 'answer_human';
    case 'review':
      return 'review';
    case 'retry':
      return 'retry';
    case 'rework':
      return 'rework';
    case 'salon_next_turn':
    case 'continue':
      return 'continue';
    default:
      return launchKind;
  }
}

/** 从 Run input 归一化提取 resumeKind（兼容显式 resumeKind 与仅含 stepLaunchKind 的历史 V6 Run）。 */
export function resolveRunResumeKind(
  runInput: Readonly<Record<string, unknown>> | undefined,
): string | null {
  if (!runInput) return null;
  if (typeof runInput['resumeKind'] === 'string' && runInput['resumeKind'].trim().length > 0) {
    return runInput['resumeKind'].trim();
  }
  if (
    typeof runInput['stepLaunchKind'] === 'string' &&
    runInput['stepLaunchKind'].trim().length > 0
  ) {
    return mapStepLaunchKindToResumeKind(runInput['stepLaunchKind'].trim());
  }
  return null;
}

export interface StepMutateOnlyPlan {
  readonly kind: 'mutate_only';
  readonly publish: boolean;
  readonly publishSolicitPostId?: number;
  readonly publishStage?: TurnStage;
  readonly publishDeliveryPostId?: number;
  readonly publishCycle?: number;
  readonly publishRound?: number;
  readonly extraRuns: number;
}

export interface StepLaunchPlan {
  readonly kind: 'launch';
  readonly launchKind: StepLaunchKind;
  readonly next: StepNextAction;
  readonly stage: TurnStage;
  readonly writesWorkspace: boolean;
  readonly blind: boolean;
  readonly targetMembers: readonly string[];
  readonly cycle?: number;
  readonly round?: number;
  readonly sourceRunId?: string;
  readonly deliveryPostId?: number;
  readonly solicitPostId?: number;
  readonly reuseSolicitPostId?: number;
  readonly broadcastPostId?: number;
  readonly publish?: boolean;
  readonly publishSolicitPostId?: number;
  readonly extraRuns: number;
}

export type ResolvedStepPlan = StepMutateOnlyPlan | StepLaunchPlan;

export interface ResolveStepPlanInput {
  readonly plan: CompiledCasePlan;
  readonly v6Room: V6RoomConfig;
  readonly caseState: CaseState;
  readonly currentV: number;
  readonly currentQ: number;
  readonly remainingRuns: number;
  /** 段结转时将退还回 remaining_runs 的 return_holds_json 总额（仅 launch 计入可用预算）。 */
  readonly refundableHoldRuns?: number;
  readonly activeRunIds?: readonly string[];
  readonly unresolvedRunIds: readonly string[];
  readonly exitFact: ProtocolExitFact | null;
  readonly blockingBlind?: BlockingBlindProjection | null;
  readonly incompleteBlindSolicit?: IncompleteBlindSolicitHint | null;
  /** 同事务待公开盲审征询的元信息（供 publish:true + next:'rework' 精准核对当前版本 V 归属）。 */
  readonly publishableSolicit?: {
    readonly solicitPostId: number;
    readonly stage: TurnStage;
    readonly deliveryPostId?: number;
    readonly cycle?: number;
    readonly round?: number;
    readonly hasValidReply: boolean;
  } | null;
  readonly lastDelivery?: { readonly postId: number; readonly producerId?: string } | null;
  readonly validGatherForCurrentV?: ValidGatherBroadcastRef | null;
  readonly lastRun?: LastRunResumeHint | null;
  readonly salon?: SalonResumeHint | null;
  readonly nextReworkCycle?: number;
  readonly currentSolicitBlind?: boolean;
  readonly currentSolicitPublished?: boolean;
  readonly hasRosterChanges?: boolean;
  readonly publish?: boolean;
  readonly blind?: boolean;
  readonly next?: StepNextAction;
  readonly message?: string;
  readonly targetMembers?: readonly string[];
  readonly extraRuns?: number;
}

export function normalizeStepTargetMembers(
  raw: readonly string[] | undefined,
  plan: CompiledCasePlan,
): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'targetMembers 必须包含 1–8 项。', {
      reason: 'invalid_target_members',
    });
  }
  const memberSet = new Set(plan.memberIds);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of raw) {
    if (typeof id !== 'string' || !memberSet.has(id)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `targetMembers 包含非当前在册成员：${String(id)}`, {
        reason: 'unknown_target_member',
        details: { memberId: id },
      });
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return Object.freeze(out);
}

export function throwStepRulingRequired(input: ResolveStepPlanInput, message: string): never {
  const suggestedActions: readonly ProtocolSuggestedAction[] = input.exitFact
    ? computeProtocolSuggestedActions({
        exit: input.exitFact,
        unresolvedRunIds: input.unresolvedRunIds,
        blindReadyToPublish: input.blockingBlind?.state === 'ready_to_publish',
      })
    : ['step', 'close'];
  throw new ContractError(ERROR_CODES.INVALID_INPUT, message, {
    reason: 'ruling_direction_required',
    details: { reason: 'ruling_direction_required', suggestedActions },
  });
}

export function hasValidGatherForV(input: ResolveStepPlanInput): boolean {
  const g = input.validGatherForCurrentV;
  return Boolean(
    g &&
      g.kind === 'gather' &&
      input.lastDelivery &&
      g.deliveryPostId === input.lastDelivery.postId &&
      g.solicitPostId >= 1 &&
      g.broadcastPostId >= 1,
  );
}

export function canRestoreWriteOnAskHuman(
  plan: CompiledCasePlan,
  stage: TurnStage,
  targetId: string,
  lastRun: LastRunResumeHint | null | undefined,
): boolean {
  if (plan.template !== 'review_loop') return false;
  if (stage !== 'implement' && stage !== 'rework') return false;
  if (!plan.producers.includes(targetId)) return false;
  if (lastRun?.via === 'ask_reply') {
    return lastRun.originMemberId === targetId && lastRun.originAccess === 'write';
  }
  return !lastRun || (lastRun.memberId === targetId && lastRun.access === 'write');
}

export function assertStepLaunchBudget(
  input: ResolveStepPlanInput,
  launch: StepLaunchPlan,
): StepLaunchPlan {
  const { reviewReserve, requiredBudget } = computeTurnBudgetRequirement({
    template: input.plan.template,
    stage: launch.stage,
    writesWorkspace: launch.writesWorkspace,
    targetCount: launch.targetMembers.length,
    reviewerCount: input.plan.reviewers.length,
    consumesReturnHold: false,
  });
  const available = input.remainingRuns + launch.extraRuns + (input.refundableHoldRuns ?? 0);
  if (available < requiredBudget) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `step 计划（${launch.launchKind}）需可用预算 ${requiredBudget}（含配对保留 ${reviewReserve}），当前可用 ${available}，请补充 extraRuns 后重试。`,
      {
        reason: 'budget_exhausted',
        details: {
          reason: 'budget_exhausted',
          remainingRuns: input.remainingRuns,
          extraRuns: launch.extraRuns,
          requiredRuns: requiredBudget,
        },
      },
    );
  }
  return launch;
}

export function resolveStepSalonPublicTurn(params: {
  readonly input: ResolveStepPlanInput;
  readonly targets: readonly string[] | undefined;
  readonly effectiveBlockingBlind: BlockingBlindProjection | null | undefined;
  readonly effectiveSalon: SalonResumeHint | null | undefined;
  readonly publishSolicitPostId?: number;
  readonly fromStage: TurnStage;
  readonly extraRuns: number;
  readonly launchKind?: 'salon_next_turn' | 'answer_human';
  readonly defaultAskerId?: string;
}): StepLaunchPlan {
  const {
    input,
    targets,
    effectiveBlockingBlind,
    effectiveSalon,
    publishSolicitPostId,
    fromStage,
    extraRuns,
  } = params;
  const plan = input.plan;
  if (targets && targets.length > 1) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'round_robin 公开轮为单席顺序轮转模型，禁止在 targetMembers 中同时指定多个成员。',
      { reason: 'salon_single_target_only', details: { targetMembers: [...targets] } },
    );
  }
  if (effectiveBlockingBlind?.blocked || effectiveSalon?.blindPendingUnpublished) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      '当前盲写首轮尚未公开广播，禁止直接切入公开圆桌轮。',
      {
        reason:
          effectiveBlockingBlind?.state === 'failed_incomplete'
            ? 'blind_review_incomplete'
            : 'blind_review_pending',
        details: { solicitPostId: effectiveBlockingBlind?.solicitPostId ?? null },
      },
    );
  }

  const participants = plan.participants;
  const launchKind = params.launchKind ?? 'salon_next_turn';
  const pendingBlindBcId =
    typeof effectiveSalon?.pendingBlindBroadcastPostId === 'number' &&
    effectiveSalon.pendingBlindBroadcastPostId >= 1
      ? effectiveSalon.pendingBlindBroadcastPostId
      : fromStage === 'salon_blind' && input.exitFact?.anchor.broadcastPostId !== undefined
        ? input.exitFact.anchor.broadcastPostId
        : undefined;
  const fromBlind =
    fromStage === 'salon_blind' || pendingBlindBcId !== undefined || publishSolicitPostId !== undefined;
  const maxPublicRound = effectiveSalon?.maxSalonTurnRound;
  const currentRound = fromBlind
    ? Math.max(1, maxPublicRound ?? 1) + 1
    : (effectiveSalon?.currentRound ?? (plan.startMode === 'blind_parallel' ? 2 : 1));

  const refSeatIdx = (() => {
    if (fromBlind) return -1;
    if (
      typeof effectiveSalon?.lastSeatIndex === 'number' &&
      Number.isSafeInteger(effectiveSalon.lastSeatIndex) &&
      effectiveSalon.lastSeatIndex >= 0 &&
      effectiveSalon.lastSeatIndex < participants.length
    ) {
      return effectiveSalon.lastSeatIndex;
    }
    return effectiveSalon?.lastMemberId ? participants.indexOf(effectiveSalon.lastMemberId) : -1;
  })();
  const refIncomplete = Boolean(
    !fromBlind && (effectiveSalon?.incompleteMemberId || effectiveSalon?.isActionErrorRetry),
  );

  let target: string;
  let nextRound = currentRound;

  if (launchKind === 'answer_human') {
    const expectedAsker =
      params.defaultAskerId ??
      input.exitFact?.anchor.askerMemberIds?.[0] ??
      effectiveSalon?.lastMemberId ??
      participants[0]!;
    if (targets && (targets.length !== 1 || targets[0] !== expectedAsker)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `答复 ask_human 必须严格绑定原提问成员 ${expectedAsker}，禁止改派其他成员。`,
        {
          reason: 'invalid_answer_human_target',
          details: { expectedMemberIds: [expectedAsker], targetMembers: [...targets] },
        },
      );
    }
    const candidate = expectedAsker;
    if (!plan.memberIds.includes(candidate)) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `原提问成员 ${candidate} 已被移出房间。`, {
        reason: 'asker_removed',
        details: { memberId: candidate },
      });
    }
    target = candidate;
    // 原席答复 ask_human 严格保留当前逻辑轮次，绝不因显式 targetMembers 误触发回绕递增轮次
  } else if (targets && targets.length === 1) {
    target = targets[0]!;
    if (!fromBlind && refSeatIdx >= 0) {
      const targetIdx = participants.indexOf(target);
      const wraps = refIncomplete
        ? targetIdx >= 0 && targetIdx < refSeatIdx
        : refSeatIdx === participants.length - 1 || (targetIdx >= 0 && targetIdx <= refSeatIdx);
      if (wraps) nextRound = currentRound + 1;
    }
  } else if (
    !fromBlind &&
    effectiveSalon?.incompleteMemberId &&
    plan.memberIds.includes(effectiveSalon.incompleteMemberId)
  ) {
    target = effectiveSalon.incompleteMemberId;
  } else if (
    !fromBlind &&
    effectiveSalon?.isActionErrorRetry &&
    effectiveSalon.lastMemberId &&
    plan.memberIds.includes(effectiveSalon.lastMemberId)
  ) {
    target = effectiveSalon.lastMemberId;
  } else if (!fromBlind && refSeatIdx >= 0) {
    const nextIdx = (refSeatIdx + 1) % participants.length;
    if (nextIdx === 0) nextRound = currentRound + 1;
    target = participants[nextIdx]!;
  } else {
    target = participants[0]!;
  }

  if (plan.maxRounds != null && nextRound > plan.maxRounds) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `圆桌轮次 ${nextRound} 超过上限 maxRounds=${plan.maxRounds}。`,
      { reason: 'max_rounds_reached' },
    );
  }

  const broadcastPostId = pendingBlindBcId ?? input.exitFact?.anchor.broadcastPostId;
  return {
    kind: 'launch',
    launchKind,
    next: 'continue',
    stage: 'salon_turn',
    writesWorkspace: false,
    blind: false,
    targetMembers: Object.freeze([target]),
    round: nextRound,
    ...(broadcastPostId !== undefined ? { broadcastPostId } : {}),
    ...(publishSolicitPostId !== undefined ? { publish: true, publishSolicitPostId } : {}),
    extraRuns,
  };
}

export function buildStepBlindReviewLaunch(params: {
  readonly input: ResolveStepPlanInput;
  readonly targets: readonly string[] | undefined;
  readonly effectiveBlockingBlind: BlockingBlindProjection | null;
  readonly publishSolicitPostId?: number;
  readonly extraRuns: number;
}): StepLaunchPlan {
  const { input, targets, effectiveBlockingBlind, publishSolicitPostId, extraRuns } = params;
  const plan = input.plan;
  if (effectiveBlockingBlind?.blocked) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在阻断中的未公开盲审，无法开启新盲审。', {
      reason: 'blind_review_pending',
      details: { solicitPostId: effectiveBlockingBlind.solicitPostId },
    });
  }
  const publishPatch =
    publishSolicitPostId !== undefined ? { publish: true as const, publishSolicitPostId } : {};

  if (plan.template === 'review_loop') {
    if (input.currentV <= 0 || !input.lastDelivery) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, 'verify_loop 尚无有效交付版本，无法发起评审。', {
        reason: 'no_delivery_to_review',
      });
    }
    if (targets && !targets.every((id) => plan.reviewers.includes(id))) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'verify_loop 评审目标仅允许在册 reviewer 子集。', {
        reason: 'invalid_review_target',
      });
    }
    const chosen = targets ?? plan.reviewers;
    assertNoBorrowedPersistentInBlindBatch(plan, chosen);
    return assertStepLaunchBudget(input, {
      kind: 'launch',
      launchKind: 'review',
      next: 'review',
      stage: 'review',
      writesWorkspace: false,
      blind: true,
      targetMembers: Object.freeze([...chosen]),
      deliveryPostId: input.lastDelivery.postId,
      ...(input.exitFact?.anchor.cycle !== undefined ? { cycle: input.exitFact.anchor.cycle } : {}),
      ...publishPatch,
      extraRuns,
    });
  }

  const reviewStage: TurnStage = plan.template === 'salon' ? 'salon_blind' : 'consult';
  const defaultTargets =
    plan.template === 'salon' && plan.participants.length > 0 ? plan.participants : plan.memberIds;
  const chosen = targets ?? defaultTargets;
  assertNoBorrowedPersistentInBlindBatch(plan, chosen);
  return assertStepLaunchBudget(input, {
    kind: 'launch',
    launchKind: 'review',
    next: 'review',
    stage: reviewStage,
    writesWorkspace: false,
    blind: true,
    targetMembers: Object.freeze([...chosen]),
    ...(input.lastDelivery ? { deliveryPostId: input.lastDelivery.postId } : {}),
    ...publishPatch,
    extraRuns,
  });
}

export function buildStepWriteRetryLaunch(params: {
  readonly input: ResolveStepPlanInput;
  readonly targets: readonly string[] | undefined;
  readonly effectiveBlockingBlind: BlockingBlindProjection | null;
  readonly publishSolicitPostId?: number;
  readonly stage: TurnStage;
  readonly isFault: boolean;
  readonly isInterrupted: boolean;
  readonly extraRuns: number;
}): StepLaunchPlan {
  const { input, targets, effectiveBlockingBlind, publishSolicitPostId, stage, isFault, isInterrupted, extraRuns } =
    params;
  const plan = input.plan;
  const exit = input.exitFact;
  if (plan.template !== 'review_loop' || plan.producers.length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '仅 verify_loop 写审房间支持 next="retry" 重试写阶段。', {
      reason: 'no_writable_member',
    });
  }
  if (effectiveBlockingBlind?.blocked) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在阻断中的未公开盲审，无法重试当前写阶段。', {
      reason: 'blind_review_pending',
      details: { solicitPostId: effectiveBlockingBlind.solicitPostId },
    });
  }
  const isWriteRetryEligible =
    (exit?.reason === 'write_delivery_unverified' && exit.class === 'needs_ruling') ||
    (stage === 'implement' && exit?.reason === 'budget_exhausted' && input.currentV === 0) ||
    ((stage === 'implement' || stage === 'rework') && (isFault || isInterrupted));
  if (!isWriteRetryEligible || (stage !== 'implement' && stage !== 'rework')) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `next="retry" 仅适用于写阶段未核实交付或写失败/中断态，当前为 stage=${stage}, reason=${exit?.reason ?? 'none'}。`,
      { reason: 'retry_requires_write_failure' },
    );
  }
  const originalWriterId =
    input.lastRun && input.lastRun.access === 'write' && plan.producers.includes(input.lastRun.memberId)
      ? input.lastRun.memberId
      : input.lastDelivery?.producerId && plan.producers.includes(input.lastDelivery.producerId)
        ? input.lastDelivery.producerId
        : (plan.leadMemberId && plan.producers.includes(plan.leadMemberId)
            ? plan.leadMemberId
            : plan.producers[0]!);
  if (targets && (targets.length !== 1 || targets[0] !== originalWriterId)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `next="retry" 必须严格绑定原写成员 ${originalWriterId}，禁止改派其他成员。`,
      {
        reason: 'invalid_retry_target',
        details: { expectedMemberId: originalWriterId, targetMembers: [...targets] },
      },
    );
  }
  const sourceRunId = exit?.anchor.sourceRunId ?? input.lastRun?.runId;
  const publishPatch =
    publishSolicitPostId !== undefined ? { publish: true as const, publishSolicitPostId } : {};

  if (stage === 'rework') {
    if (!hasValidGatherForV(input)) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        'verify_loop 返工重试必须绑定当前版本 V 的有效评审 gather 广播。',
        { reason: 'no_gather_broadcast' },
      );
    }
    const gather = input.validGatherForCurrentV!;
    return assertStepLaunchBudget(input, {
      kind: 'launch',
      launchKind: 'retry',
      next: 'retry',
      stage: 'rework',
      writesWorkspace: true,
      blind: false,
      targetMembers: Object.freeze([originalWriterId]),
      cycle: exit?.anchor.cycle ?? input.lastRun?.cycle ?? 1,
      ...(sourceRunId ? { sourceRunId } : {}),
      deliveryPostId: input.lastDelivery!.postId,
      solicitPostId: gather.solicitPostId,
      broadcastPostId: gather.broadcastPostId,
      ...publishPatch,
      extraRuns,
    });
  }
  return assertStepLaunchBudget(input, {
    kind: 'launch',
    launchKind: 'retry',
    next: 'retry',
    stage: 'implement',
    writesWorkspace: true,
    blind: false,
    targetMembers: Object.freeze([originalWriterId]),
    cycle: exit?.anchor.cycle ?? input.lastRun?.cycle ?? 0,
    ...(sourceRunId ? { sourceRunId } : {}),
    ...publishPatch,
    extraRuns,
  });
}

export function buildStepReworkLaunch(params: {
  readonly input: ResolveStepPlanInput;
  readonly targets: readonly string[] | undefined;
  readonly effectiveBlockingBlind: BlockingBlindProjection | null;
  readonly publishSolicitPostId?: number;
  readonly pendingPublishGatherForCurrentV?: boolean;
  readonly extraRuns: number;
}): StepLaunchPlan {
  const {
    input,
    targets,
    effectiveBlockingBlind,
    publishSolicitPostId,
    pendingPublishGatherForCurrentV = false,
    extraRuns,
  } = params;
  const plan = input.plan;
  if (plan.template !== 'review_loop' || plan.producers.length === 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '仅 verify_loop 房间允许执行 next="rework"，禁止只读房间升权写。',
      { reason: 'no_writable_member' },
    );
  }
  if (effectiveBlockingBlind?.blocked) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在阻断中的未公开盲审，无法发起返工。', {
      reason: 'blind_review_pending',
      details: { solicitPostId: effectiveBlockingBlind.solicitPostId },
    });
  }
  if (targets && (targets.length !== 1 || !plan.producers.includes(targets[0]!))) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'rework 仅允许指定 1 名在册可写成员（author）。', {
      reason: 'invalid_rework_target',
    });
  }
  const useSameTxPublishedGather =
    pendingPublishGatherForCurrentV &&
    publishSolicitPostId !== undefined &&
    input.lastDelivery != null;
  if (!useSameTxPublishedGather && !hasValidGatherForV(input)) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      'verify_loop 返工必须绑定同案当前版本 V 的有效评审 Q 与 gather 广播。',
      { reason: 'no_gather_broadcast' },
    );
  }
  const producer =
    targets?.[0] ??
    (input.lastDelivery?.producerId && plan.producers.includes(input.lastDelivery.producerId)
      ? input.lastDelivery.producerId
      : (plan.leadMemberId ?? plan.producers[0]!));
  const gather = useSameTxPublishedGather ? null : input.validGatherForCurrentV!;
  const cycle = input.nextReworkCycle ?? ((input.exitFact?.anchor.cycle ?? 0) + 1);
  return assertStepLaunchBudget(input, {
    kind: 'launch',
    launchKind: 'rework',
    next: 'rework',
    stage: 'rework',
    writesWorkspace: true,
    blind: false,
    targetMembers: Object.freeze([producer]),
    cycle,
    deliveryPostId: input.lastDelivery!.postId,
    solicitPostId: useSameTxPublishedGather ? publishSolicitPostId : gather!.solicitPostId,
    ...(gather ? { broadcastPostId: gather.broadcastPostId } : {}),
    ...(publishSolicitPostId !== undefined ? { publish: true as const, publishSolicitPostId } : {}),
    extraRuns,
  });
}

export function buildStepReuseSolicitLaunch(params: {
  readonly input: ResolveStepPlanInput;
  readonly targets: readonly string[] | undefined;
  readonly incomplete: IncompleteBlindSolicitHint;
  readonly normalizedMessage: string | undefined;
  readonly extraRuns: number;
}): StepLaunchPlan {
  const { input, targets, incomplete, normalizedMessage, extraRuns } = params;
  if (normalizedMessage !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `未公开盲审原 Q${incomplete.solicitPostId} 缺卷补跑禁止注入新 message；若需追加新约束，请传 blind=true 开启新盲审 Q2。`,
      {
        reason: 'incomplete_blind_refill_forbids_message',
        details: { solicitPostId: incomplete.solicitPostId },
      },
    );
  }
  const requiredSet = new Set(incomplete.requiredMembers);
  const currentMemberSet = new Set(input.plan.memberIds);
  const survivingMissing = incomplete.missingMembers.filter((id) => currentMemberSet.has(id));
  const survivingMissingSet = new Set(survivingMissing);
  if (targets) {
    const invalid = targets.find((id) => !requiredSet.has(id));
    if (invalid !== undefined) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `缺卷补跑禁止换人顶替旧盲审 Q${incomplete.solicitPostId}：${invalid} 不在原名册中。`,
        {
          reason: 'invalid_target_member',
          details: { memberId: invalid, solicitPostId: incomplete.solicitPostId },
        },
      );
    }
    const notMissing = targets.find((id) => !survivingMissingSet.has(id));
    if (notMissing !== undefined) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `原缺卷盲审 Q${incomplete.solicitPostId} 补跑仅允许指定当前在册缺卷成员 [${survivingMissing.join(', ')}]，禁止重跑已交卷或非缺卷成员 ${notMissing}。`,
        {
          reason: 'target_already_replied',
          details: {
            memberId: notMissing,
            solicitPostId: incomplete.solicitPostId,
            survivingMissing,
          },
        },
      );
    }
  }
  const chosen = targets ?? survivingMissing;
  if (chosen.length === 0) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `原缺卷盲审 Q${incomplete.solicitPostId} 的原缺席成员均已移除，无法原 Q 补跑；请改用 publish 局部公开或传 blind=true 开启新盲审。`,
      {
        reason: 'no_surviving_missing_members',
        details: { solicitPostId: incomplete.solicitPostId },
      },
    );
  }
  assertNoBorrowedPersistentInBlindBatch(input.plan, chosen);
  return assertStepLaunchBudget(input, {
    kind: 'launch',
    launchKind: 'reuse_blind_solicit',
    next: 'continue',
    stage: incomplete.stage,
    writesWorkspace: false,
    blind: true,
    targetMembers: Object.freeze([...chosen]),
    ...(incomplete.deliveryPostId !== undefined ? { deliveryPostId: incomplete.deliveryPostId } : {}),
    ...(incomplete.cycle !== undefined ? { cycle: incomplete.cycle } : {}),
    ...(incomplete.round !== undefined ? { round: incomplete.round } : {}),
    solicitPostId: incomplete.solicitPostId,
    reuseSolicitPostId: incomplete.solicitPostId,
    extraRuns,
  });
}
