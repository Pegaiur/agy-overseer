// packages/protocol/src/resume-plan-helpers.ts — resolveResumePlan 类型定义与分支验证器（零 node:*、零 DOM）

import type { CompiledCasePlan } from './case-plan-types.ts';
import type { CaseState, RunAccess } from './domain.ts';
import { ContractError, ERROR_CODES } from './errors.ts';
import {
  computeProtocolSuggestedActions,
  type ProtocolExitFact,
  type ProtocolSuggestedAction,
} from './exit-boundary.ts';
import type { ResumeMessageScope } from './resume-message-scope.ts';
import type { ResumeHistoryScope, SelfOnlyResumeContext } from './resume-self-only.ts';
import type { TurnStage, TurnVia } from './turn-context.ts';

export type ResumeNextAction = 'continue' | 'retry' | 'review' | 'rework' | 'publish';

export type ResumePlanKind =
  | 'answer_human'
  | 'continue'
  | 'retry'
  | 'review'
  | 'rework'
  | 'publish'
  | 'salon_next_turn';

export type BlockingBlindStateKind = 'in_flight' | 'ready_to_publish' | 'failed_incomplete';

export interface BlockingBlindProjection {
  readonly blocked: boolean;
  readonly state: BlockingBlindStateKind | null;
  readonly solicitPostId: number | null;
}

export interface IncompleteBlindSolicitHint {
  readonly solicitPostId: number;
  readonly stage: TurnStage;
  readonly requiredMembers: readonly string[];
  readonly repliedMembers: readonly string[];
  readonly missingMembers: readonly string[];
  readonly deliveryPostId?: number;
  readonly cycle?: number;
  readonly round?: number;
  readonly hasValidReply: boolean;
}

export interface ValidGatherBroadcastRef {
  readonly solicitPostId: number;
  readonly broadcastPostId: number;
  readonly deliveryPostId: number;
  readonly kind: 'gather' | 'ask_gather' | string;
}

export interface LastRunResumeHint {
  readonly runId: string;
  readonly memberId: string;
  readonly access: RunAccess;
  readonly stage: TurnStage;
  readonly via?: TurnVia;
  readonly cycle?: number;
  readonly round?: number;
  readonly originMemberId?: string;
  readonly originAccess?: RunAccess;
}

export interface SalonResumeHint {
  readonly currentRound: number;
  readonly maxSalonTurnRound?: number;
  readonly lastMemberId?: string;
  readonly lastSeatIndex?: number;
  readonly incompleteMemberId?: string;
  readonly isActionErrorRetry?: boolean;
  readonly blindPendingUnpublished?: boolean;
  readonly pendingBlindBroadcastPostId?: number | null;
}

export interface PendingReturnHoldHint {
  readonly askPostId: number;
  readonly askerMemberId: string;
  readonly access: RunAccess;
  readonly stage: TurnStage;
  readonly cycle?: number;
  readonly round?: number;
}

export interface ResolveResumePlanInput {
  readonly plan: CompiledCasePlan;
  readonly caseState: CaseState;
  readonly currentV: number;
  readonly currentQ: number;
  readonly remainingRuns: number;
  readonly extraRuns?: number;
  readonly unresolvedRunIds: readonly string[];
  readonly exitFact: ProtocolExitFact | null;
  readonly blockingBlind?: BlockingBlindProjection | null;
  readonly incompleteBlindSolicit?: IncompleteBlindSolicitHint | null;
  readonly next?: ResumeNextAction;
  readonly targetMembers?: readonly string[];
  readonly message?: string;
  readonly messageScope?: ResumeMessageScope;
  /** 可选历史可见范围覆盖（仅支持 'self_only' 同席增量复核）。 */
  readonly historyScope?: ResumeHistoryScope;
  /** Store 侧装配的 self_only 完整广播、选中答卷、污染与会话链核验事实。 */
  readonly selfOnlyContext?: SelfOnlyResumeContext | null;
  readonly lastDelivery?: { readonly postId: number; readonly producerId?: string } | null;
  readonly validGatherForCurrentV?: ValidGatherBroadcastRef | null;
  readonly lastFailedReviewMembers?: readonly string[];
  readonly lastRun?: LastRunResumeHint | null;
  readonly salon?: SalonResumeHint | null;
  readonly pendingReturnHold?: PendingReturnHoldHint | null;
  readonly nextReworkCycle?: number;
  readonly isBlindConsult?: boolean;
  readonly currentSolicitBlind?: boolean;
  readonly currentSolicitPublished?: boolean;
}

export interface ResolvedResumePlan {
  readonly kind: ResumePlanKind;
  readonly next: ResumeNextAction;
  readonly stage: TurnStage;
  readonly writesWorkspace: boolean;
  readonly autoDerived: boolean;
  readonly targetMembers: readonly string[];
  readonly cycle?: number;
  readonly round?: number;
  readonly sourceRunId?: string;
  readonly deliveryPostId?: number;
  readonly solicitPostId?: number;
  readonly reuseSolicitPostId?: number;
  readonly broadcastPostId?: number;
  readonly consumeReturnHoldAskPostId?: number;
  readonly messageScope?: ResumeMessageScope;
  readonly historyScope?: ResumeHistoryScope;
  readonly extraRuns: number;
}

export function normalizeTargetMembers(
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
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `targetMembers 包含非名册成员：${String(id)}`, {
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

export function isBlindOrMultiAskHuman(input: ResolveResumePlanInput): boolean {
  const exit = input.exitFact;
  if (!exit || exit.reason !== 'ask_human') return false;
  if (exit.class === 'interrupted' || exit.class === 'fault') return false;
  if (exit.anchor.stage === 'review' || exit.anchor.stage === 'salon_blind') return true;
  if (input.plan.template === 'consult' && exit.anchor.stage === 'consult') {
    const effectiveBlindConsult =
      typeof input.currentSolicitBlind === 'boolean'
        ? input.currentSolicitBlind
        : input.isBlindConsult === true;
    if (effectiveBlindConsult) return true;
  }
  if ((exit.anchor.questionPostIds?.length ?? 0) > 1) return true;
  if ((exit.anchor.askerMemberIds?.length ?? 0) > 1) return true;
  return false;
}

export function throwRulingDirectionRequired(input: ResolveResumePlanInput, message: string): never {
  const suggestedActions: readonly ProtocolSuggestedAction[] = input.exitFact
    ? computeProtocolSuggestedActions({
        exit: input.exitFact,
        unresolvedRunIds: input.unresolvedRunIds,
        blindReadyToPublish: input.blockingBlind?.state === 'ready_to_publish',
        isBlindOrMultiAskHuman: isBlindOrMultiAskHuman(input),
      })
    : ['resume', 'close'];

  throw new ContractError(ERROR_CODES.INVALID_INPUT, message, {
    reason: 'ruling_direction_required',
    details: { reason: 'ruling_direction_required', suggestedActions },
  });
}

export function canContinueWrite(
  plan: CompiledCasePlan,
  stage: TurnStage,
  targets: readonly string[],
  lastRun: LastRunResumeHint | null | undefined,
): boolean {
  if (targets.length !== 1) return false;
  const target = targets[0]!;
  if (plan.template === 'single') {
    if (plan.members[0]!.access !== 'write') return false;
    if (lastRun?.via === 'ask_reply') {
      return lastRun.originMemberId === target && lastRun.originAccess === 'write';
    }
    return !lastRun || lastRun.access === 'write';
  }
  if (plan.template === 'review_loop') {
    if (stage !== 'implement' && stage !== 'rework') return false;
    if (!plan.producers.includes(target)) return false;
    if (lastRun?.via === 'ask_reply') {
      // ask_reply 来源仅当目标严格等于原提问者且原提问者为写 producer 时允许写权，绝不升格只读答疑席
      return (
        lastRun.originMemberId === target &&
        lastRun.originAccess === 'write' &&
        plan.producers.includes(target)
      );
    }
    return !lastRun || lastRun.access === 'write';
  }
  return false;
}

export function validateReworkPlan(
  input: ResolveResumePlanInput,
  targets: readonly string[] | undefined,
  autoDerived: boolean,
  extraRuns: number,
  options?: {
    readonly preserveCycle?: number;
    readonly planKind?: 'rework' | 'retry' | 'answer_human' | 'continue';
    readonly planNext?: ResumeNextAction;
    readonly sourceRunId?: string;
    readonly consumeReturnHoldAskPostId?: number;
  },
): ResolvedResumePlan {
  const { plan, remainingRuns, lastDelivery, validGatherForCurrentV } = input;
  if (plan.producers.length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, '当前 Case 不存在可写成员，无法执行 rework。', {
      reason: 'no_writable_member',
    });
  }
  if (targets && (targets.length !== 1 || !plan.producers.includes(targets[0]!))) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'rework 仅允许指定 1 名合格可写成员（producer）。', {
      reason: 'invalid_rework_target',
    });
  }
  const producer =
    targets?.[0] ??
    (lastDelivery?.producerId && plan.producers.includes(lastDelivery.producerId)
      ? lastDelivery.producerId
      : plan.leadMemberId ?? plan.producers[0]!);

  const cycle =
    options?.preserveCycle !== undefined
      ? options.preserveCycle
      : (input.nextReworkCycle ?? ((input.exitFact?.anchor.cycle ?? 0) + 1));
  const kind = options?.planKind ?? 'rework';
  const next = options?.planNext ?? 'rework';
  const holdBonus = options?.consumeReturnHoldAskPostId ? 1 : 0;

  if (plan.template === 'review_loop') {
    const gather = validGatherForCurrentV;
    const validGather =
      gather != null &&
      gather.kind === 'gather' &&
      lastDelivery != null &&
      gather.deliveryPostId === lastDelivery.postId &&
      gather.solicitPostId >= 1 &&
      gather.broadcastPostId >= 1;
    if (!validGather) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        'review_loop 返工必须绑定同案同当前版本 V 的评审 Q 与 gather 广播（排除 ask_gather 或旧版）。',
        { reason: 'no_gather_broadcast' },
      );
    }
    const effectiveRemaining = remainingRuns + extraRuns + holdBonus;
    const requiredPairedRuns = 1 + plan.reviewers.length;
    if (effectiveRemaining < requiredPairedRuns) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `rework 需要完整配对预算 ${requiredPairedRuns}，当前可用 ${effectiveRemaining}。`,
        { reason: 'budget_exhausted', details: { required: requiredPairedRuns, available: effectiveRemaining } },
      );
    }
    return {
      kind,
      next,
      stage: 'rework',
      writesWorkspace: true,
      autoDerived,
      targetMembers: Object.freeze([producer]),
      cycle,
      ...(options?.sourceRunId ? { sourceRunId: options.sourceRunId } : {}),
      deliveryPostId: lastDelivery.postId,
      solicitPostId: gather.solicitPostId,
      broadcastPostId: gather.broadcastPostId,
      ...(options?.consumeReturnHoldAskPostId
        ? { consumeReturnHoldAskPostId: options.consumeReturnHoldAskPostId }
        : {}),
      extraRuns,
    };
  }

  return {
    kind,
    next,
    stage: 'rework',
    writesWorkspace: true,
    autoDerived,
    targetMembers: Object.freeze([producer]),
    cycle,
    ...(options?.sourceRunId ? { sourceRunId: options.sourceRunId } : {}),
    ...(lastDelivery ? { deliveryPostId: lastDelivery.postId } : {}),
    ...(options?.consumeReturnHoldAskPostId
      ? { consumeReturnHoldAskPostId: options.consumeReturnHoldAskPostId }
      : {}),
    extraRuns,
  };
}

/**
 * 显式 next='retry' 写阶段重试规划（仅对 exitFact.reason === 'write_delivery_unverified' 有效）：
 * - 任何其他退出原因或非写阶段一律 Fail-Closed 抛出 INVALID_INPUT；
 * - 严格绑定原写成员、原阶段（single / implement / rework）与原 cycle，拒绝 targetMembers 改派非写成员；
 * - 保留既有配对预算（review_loop 需 1 + reviewers.length）、single extraRuns 与盲审锁守门。
 */
export function validateWriteDeliveryRetryPlan(
  input: ResolveResumePlanInput,
  targets: readonly string[] | undefined,
  extraRuns: number,
): ResolvedResumePlan {
  const { plan, exitFact, blockingBlind, lastRun, lastDelivery } = input;
  if (
    !exitFact ||
    exitFact.reason !== 'write_delivery_unverified' ||
    exitFact.class !== 'needs_ruling'
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `next="retry" 仅适用于 write_delivery_unverified 停靠态，当前退出原因为 ${exitFact?.reason ?? 'none'}。`,
      { reason: 'retry_requires_write_delivery_unverified' },
    );
  }
  if (blockingBlind?.blocked) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在阻断中的未公开盲审，无法重试当前写阶段。', {
      reason: 'blind_review_pending',
      details: { solicitPostId: blockingBlind.solicitPostId },
    });
  }

  const stage = exitFact.anchor.stage;
  if (stage !== 'single' && stage !== 'implement' && stage !== 'rework') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `next="retry" 仅支持写阶段（single / implement / rework），当前阶段为 ${stage}。`,
      { reason: 'invalid_retry_stage' },
    );
  }

  let originalWriterId: string | undefined;
  if (plan.template === 'single') {
    const sole = plan.members[0];
    if (!sole || sole.access !== 'write') {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '当前单席 Case 为只读任务，不支持写阶段重试。', {
        reason: 'no_writable_member',
      });
    }
    originalWriterId =
      lastRun && lastRun.access === 'write' && lastRun.memberId === sole.id ? lastRun.memberId : sole.id;
  } else if (plan.template === 'review_loop') {
    if (stage !== 'implement' && stage !== 'rework') {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `review_loop 仅支持在 implement / rework 阶段执行 next="retry"，当前阶段为 ${stage}。`,
        { reason: 'invalid_retry_stage' },
      );
    }
    if (plan.producers.length === 0) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, '当前 Case 不存在可写成员，无法执行写阶段重试。', {
        reason: 'no_writable_member',
      });
    }
    originalWriterId =
      lastRun && lastRun.access === 'write' && plan.producers.includes(lastRun.memberId)
        ? lastRun.memberId
        : lastDelivery?.producerId && plan.producers.includes(lastDelivery.producerId)
          ? lastDelivery.producerId
          : (plan.leadMemberId && plan.producers.includes(plan.leadMemberId)
              ? plan.leadMemberId
              : plan.producers[0]!);
  } else {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `模板 ${plan.template} 不支持写阶段重试（next="retry"）。`,
      { reason: 'no_writable_member' },
    );
  }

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

  if (!canContinueWrite(plan, stage, [originalWriterId], lastRun)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `成员 ${originalWriterId} 当前不具备 ${stage} 阶段的写权限，拒绝重试。`,
      { reason: 'invalid_retry_target' },
    );
  }

  const sourceRunId = exitFact.anchor.sourceRunId ?? lastRun?.runId;

  if (plan.template === 'review_loop' && stage === 'rework') {
    const existingCycle = exitFact.anchor.cycle ?? lastRun?.cycle ?? 1;
    return validateReworkPlan(input, [originalWriterId], false, extraRuns, {
      preserveCycle: existingCycle,
      planKind: 'retry',
      planNext: 'retry',
      sourceRunId,
    });
  }

  if (plan.template === 'review_loop' && stage === 'implement') {
    const cycle = exitFact.anchor.cycle ?? lastRun?.cycle ?? 0;
    return {
      kind: 'retry',
      next: 'retry',
      stage: 'implement',
      writesWorkspace: true,
      autoDerived: false,
      targetMembers: Object.freeze([originalWriterId]),
      cycle,
      ...(sourceRunId ? { sourceRunId } : {}),
      extraRuns,
    };
  }

  const singleCycle =
    stage === 'rework'
      ? (exitFact.anchor.cycle ?? lastRun?.cycle ?? 1)
      : exitFact.anchor.cycle;
  return {
    kind: 'retry',
    next: 'retry',
    stage,
    writesWorkspace: true,
    autoDerived: false,
    targetMembers: Object.freeze([originalWriterId]),
    ...(singleCycle !== undefined ? { cycle: singleCycle } : {}),
    ...(sourceRunId ? { sourceRunId } : {}),
    ...(stage === 'rework' && lastDelivery ? { deliveryPostId: lastDelivery.postId } : {}),
    extraRuns,
  };
}

export function validateReuseSolicitPlan(
  input: ResolveResumePlanInput,
  targets: readonly string[] | undefined,
  autoDerived: boolean,
  extraRuns: number,
  incomplete: IncompleteBlindSolicitHint,
): ResolvedResumePlan {
  const requiredSet = new Set(incomplete.requiredMembers);
  if (targets) {
    const invalid = targets.find((id) => !requiredSet.has(id));
    if (invalid !== undefined) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `targetMembers 包含非原征询 Q${incomplete.solicitPostId} 名册成员：${invalid}`,
        {
          reason: 'invalid_target_member',
          details: { memberId: invalid, solicitPostId: incomplete.solicitPostId },
        },
      );
    }
  }
  const chosen = targets ?? incomplete.missingMembers;
  if (chosen.length === 0) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `原征询 Q${incomplete.solicitPostId} 当前无待补缺成员，请显式指定 targetMembers 或执行 publish。`,
      { reason: 'no_missing_blind_members', details: { solicitPostId: incomplete.solicitPostId } },
    );
  }
  return {
    kind: 'review',
    next: 'continue',
    stage: incomplete.stage,
    writesWorkspace: false,
    autoDerived,
    targetMembers: Object.freeze([...chosen]),
    ...(incomplete.deliveryPostId !== undefined ? { deliveryPostId: incomplete.deliveryPostId } : {}),
    ...(incomplete.cycle !== undefined ? { cycle: incomplete.cycle } : {}),
    ...(incomplete.round !== undefined ? { round: incomplete.round } : {}),
    solicitPostId: incomplete.solicitPostId,
    reuseSolicitPostId: incomplete.solicitPostId,
    extraRuns,
  };
}

export function validateReviewPlan(
  input: ResolveResumePlanInput,
  targets: readonly string[] | undefined,
  autoDerived: boolean,
  extraRuns: number,
): ResolvedResumePlan {
  const { plan, blockingBlind, lastDelivery, currentV } = input;
  if (blockingBlind?.blocked) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在阻断中的未公开盲审，无法开启新评审。', {
      reason: 'blind_review_pending',
      details: { solicitPostId: blockingBlind.solicitPostId },
    });
  }
  if (plan.template === 'review_loop') {
    if (currentV <= 0 || !lastDelivery) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, 'review_loop 尚无有效交付版本，无法发起评审。', {
        reason: 'no_delivery_to_review',
      });
    }
    if (targets && !targets.every((id) => plan.reviewers.includes(id))) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, 'review_loop 评审目标仅允许 reviewer 子集。', {
        reason: 'invalid_review_target',
      });
    }
    const chosen =
      targets ??
      (input.lastFailedReviewMembers && input.lastFailedReviewMembers.length > 0
        ? input.lastFailedReviewMembers
        : plan.reviewers);
    return {
      kind: 'review',
      next: 'review',
      stage: 'review',
      writesWorkspace: false,
      autoDerived,
      targetMembers: Object.freeze([...chosen]),
      deliveryPostId: lastDelivery.postId,
      ...(input.exitFact?.anchor.cycle !== undefined ? { cycle: input.exitFact.anchor.cycle } : {}),
      extraRuns,
    };
  }

  const reviewStage: TurnStage =
    plan.template === 'salon'
      ? 'salon_blind'
      : plan.template === 'consult'
        ? 'consult'
        : 'review';
  const defaultTargets =
    plan.template === 'salon' && plan.participants.length > 0 ? plan.participants : plan.memberIds;
  return {
    kind: 'review',
    next: 'review',
    stage: reviewStage,
    writesWorkspace: false,
    autoDerived,
    targetMembers: Object.freeze([...(targets ?? defaultTargets)]),
    ...(lastDelivery ? { deliveryPostId: lastDelivery.postId } : {}),
    extraRuns,
  };
}

export function resolveSalonPublicTurn(
  input: ResolveResumePlanInput,
  targets: readonly string[] | undefined,
  autoDerived: boolean,
  extraRuns: number,
  fromStage?: TurnStage,
  options?: {
    readonly planKind?: 'salon_next_turn' | 'answer_human';
    readonly defaultAskerId?: string;
  },
): ResolvedResumePlan {
  const { plan, blockingBlind, salon } = input;
  if (targets && targets.length > 1) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '顺序公开圆桌（salon_turn）为单席顺序轮转模型，禁止在 targetMembers 中同时指定多个成员。',
      { reason: 'salon_single_target_only', details: { targetMembers: [...targets] } },
    );
  }
  if (blockingBlind?.blocked) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审首轮仍有未公开征询，禁止直接切入公开圆桌轮。', {
      reason: 'blind_review_pending',
      details: { solicitPostId: blockingBlind.solicitPostId },
    });
  }
  if (salon?.blindPendingUnpublished) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '当前盲写首轮尚未广播公开（可能缺卷未齐），禁止直接切入公开圆桌轮。', {
      reason: blockingBlind?.state === 'failed_incomplete' ? 'blind_review_incomplete' : 'blind_review_pending',
      details: { solicitPostId: blockingBlind?.solicitPostId ?? null },
    });
  }

  const participants = plan.participants;
  const planKind = options?.planKind ?? 'salon_next_turn';
  const pendingBlindBcId =
    typeof salon?.pendingBlindBroadcastPostId === 'number' && salon.pendingBlindBroadcastPostId >= 1
      ? salon.pendingBlindBroadcastPostId
      : fromStage === 'salon_blind' && input.exitFact?.anchor.broadcastPostId !== undefined
        ? input.exitFact.anchor.broadcastPostId
        : undefined;
  const fromBlind = fromStage === 'salon_blind' || pendingBlindBcId !== undefined;
  const maxPublicRound = salon?.maxSalonTurnRound;
  const currentRound = fromBlind
    ? Math.max(1, maxPublicRound ?? 1) + 1
    : (salon?.currentRound ?? (plan.startMode === 'blind_parallel' ? 2 : 1));

  // 检查兼容本公开轮的待返航 hold（answer_human 绝不消费旧 returnHold；fromBlind 切新轮也不沿用盲写前旧 hold）
  const hold = input.pendingReturnHold;
  const compatibleHold =
    !fromBlind &&
    planKind !== 'answer_human' &&
    hold != null &&
    hold.stage === 'salon_turn' &&
    (hold.round === undefined || hold.round === currentRound)
      ? hold
      : null;

  const refSeatIdx = (() => {
    if (fromBlind) return -1;
    if (
      typeof salon?.lastSeatIndex === 'number' &&
      Number.isSafeInteger(salon.lastSeatIndex) &&
      salon.lastSeatIndex >= 0 &&
      salon.lastSeatIndex < participants.length
    ) {
      return salon.lastSeatIndex;
    }
    return salon?.lastMemberId ? participants.indexOf(salon.lastMemberId) : -1;
  })();
  const refIncomplete = Boolean(
    !fromBlind && (salon?.incompleteMemberId || salon?.isActionErrorRetry || compatibleHold != null),
  );

  let target: string;
  let nextRound = currentRound;
  let consumeReturnHoldAskPostId: number | undefined;

  if (planKind === 'answer_human') {
    target =
      targets?.[0] ??
      options?.defaultAskerId ??
      input.exitFact?.anchor.askerMemberIds?.[0] ??
      salon?.lastMemberId ??
      participants[0]!;
    if (!fromBlind && targets && targets.length === 1 && refSeatIdx >= 0) {
      const targetIdx = participants.indexOf(target);
      if (targetIdx >= 0 && targetIdx < refSeatIdx) {
        nextRound = currentRound + 1;
      }
    }
  } else if (targets && targets.length === 1) {
    target = targets[0]!;
    if (compatibleHold && compatibleHold.askerMemberId === target) {
      consumeReturnHoldAskPostId = compatibleHold.askPostId;
    } else if (!fromBlind && refSeatIdx >= 0) {
      const targetIdx = participants.indexOf(target);
      // 未完成/重试态允许重跑同席或向后推进，但显式回绕至前席（targetIdx < refSeatIdx）必推进到下一轮；
      // 已完成态在末席或显式指定不晚于当前席（targetIdx <= refSeatIdx）时均推进到下一轮并受 maxRounds 约束
      const wrapsToNextRound = refIncomplete
        ? targetIdx >= 0 && targetIdx < refSeatIdx
        : refSeatIdx === participants.length - 1 || (targetIdx >= 0 && targetIdx <= refSeatIdx);
      if (wrapsToNextRound) {
        nextRound = currentRound + 1;
      }
    }
  } else if (compatibleHold) {
    target = compatibleHold.askerMemberId;
    consumeReturnHoldAskPostId = compatibleHold.askPostId;
  } else if (!fromBlind && salon?.incompleteMemberId) {
    target = salon.incompleteMemberId;
  } else if (!fromBlind && salon?.isActionErrorRetry && salon.lastMemberId) {
    target = salon.lastMemberId;
  } else if (!fromBlind && refSeatIdx >= 0) {
    const nextIdx = (refSeatIdx + 1) % participants.length;
    if (nextIdx === 0) nextRound = currentRound + 1;
    target = participants[nextIdx]!;
  } else {
    target = participants[0]!;
  }

  if (plan.maxRounds != null && nextRound > plan.maxRounds) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, `圆桌轮次 ${nextRound} 超过上限 maxRounds=${plan.maxRounds}。`, {
      reason: 'max_rounds_reached',
    });
  }

  const broadcastPostId = pendingBlindBcId ?? input.exitFact?.anchor.broadcastPostId;
  return {
    kind: planKind,
    next: 'continue',
    stage: 'salon_turn',
    writesWorkspace: false,
    autoDerived,
    targetMembers: Object.freeze([target]),
    round: nextRound,
    ...(broadcastPostId !== undefined ? { broadcastPostId } : {}),
    ...(consumeReturnHoldAskPostId !== undefined ? { consumeReturnHoldAskPostId } : {}),
    extraRuns,
  };
}
