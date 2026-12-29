// packages/protocol/src/turn-spec.ts — 单源 CompiledTurnSpec 底座（4 模板首轮与单回合统一编译，零 node:*、零 DOM）

import {
  CODEX_ADAPTER_ID,
  resolveCodexEphemeralPolicy,
  type CodexEphemeralPolicyInput,
  type CodexEphemeralPolicyResult,
} from './codex-policy.ts';
import type { CaseTemplate, RunAccess } from './domain.ts';
import type {
  CompiledCaseMember,
  CompiledCasePlan,
  PeerMode,
} from './case-plan-types.ts';
import {
  isTurnStage,
  isTurnVia,
  type ProtocolTurnContext,
  type TurnStage,
  type TurnVia,
} from './turn-context.ts';
import type { EphemeralTriState } from './ui.ts';
import {
  CASE_RETENTIONS,
  TURN_HISTORY_VISIBILITIES,
  TURN_SESSION_LIFESPANS,
  type CaseRetention,
  type CompileRunTurnSpecInput,
  type CompiledTurnAllowedActions,
  type CompiledTurnSpec,
  type TurnHistoryVisibility,
  type TurnSessionLifespan,
} from './turn-spec-types.ts';

export {
  CASE_RETENTIONS,
  TURN_HISTORY_VISIBILITIES,
  TURN_SESSION_LIFESPANS,
  type CaseRetention,
  type CompileRunTurnSpecInput,
  type CompiledTurnAllowedActions,
  type CompiledTurnSpec,
  type TurnHistoryVisibility,
  type TurnSessionLifespan,
};

const EMPTY_STRINGS: readonly string[] = Object.freeze([]);

function triStateToOptionalBool(tri: EphemeralTriState | undefined): boolean | undefined {
  if (tri === 'ephemeral') return true;
  if (tri === 'persistent') return false;
  return undefined;
}

function defaultStageForTemplate(
  template: CaseTemplate,
  purpose?: string | null,
): TurnStage {
  if (template === 'consult') return 'consult';
  if (template === 'salon') return 'salon_turn';
  if (template === 'review_loop') {
    if (purpose === 'review') return 'review';
    if (purpose === 'rework') return 'rework';
    return 'implement';
  }
  return 'single';
}

function computeReviewReserve(params: {
  readonly template: CaseTemplate;
  readonly stage: TurnStage;
  readonly writesWorkspace: boolean;
  readonly reviewerCount: number;
}): number {
  if (
    params.template === 'review_loop' &&
    params.writesWorkspace &&
    (params.stage === 'implement' || params.stage === 'rework')
  ) {
    return params.reviewerCount;
  }
  return 0;
}

/** 统一过滤写席合法交接目标：review_loop 写轮仅允许移交给 producers（与结算门禁完全一致）。 */
function filterHandoverTargetsForTurn(params: {
  readonly rawTargets: readonly string[];
  readonly template: CaseTemplate;
  readonly writesWorkspace: boolean;
  readonly producers?: readonly string[];
}): readonly string[] {
  const { rawTargets, template, writesWorkspace, producers } = params;
  if (rawTargets.length === 0) return EMPTY_STRINGS;
  if (writesWorkspace && template === 'review_loop' && producers) {
    const filtered = rawTargets.filter((id) => producers.includes(id));
    return filtered.length > 0 ? Object.freeze(filtered) : EMPTY_STRINGS;
  }
  return Object.freeze([...rawTargets]);
}

function resolveAllowedActionsForMember(params: {
  readonly template: CaseTemplate;
  readonly member?: CompiledCaseMember;
  readonly peerMode: PeerMode;
  readonly writesWorkspace: boolean;
  readonly producers?: readonly string[];
  readonly blindIsolated: boolean;
  readonly isSelfOnly?: boolean;
  readonly isInlineChild: boolean;
  readonly via?: TurnVia;
}): CompiledTurnAllowedActions {
  const {
    template,
    member,
    peerMode,
    writesWorkspace,
    producers,
    blindIsolated,
    isSelfOnly = false,
    isInlineChild,
    via,
  } = params;
  const isAskReply = isInlineChild || via === 'ask_reply';
  const isDepth0 = !isAskReply && via !== 'handover';
  const canCommunicatePeers = isDepth0 && !blindIsolated && !isSelfOnly;
  const allowedAskTargets =
    canCommunicatePeers && member && member.canAsk.length > 0
      ? Object.freeze([...member.canAsk])
      : EMPTY_STRINGS;
  const allowedHandoverTargets =
    canCommunicatePeers && member
      ? filterHandoverTargetsForTurn({
          rawTargets: member.canHandover,
          template,
          writesWorkspace,
          producers,
        })
      : EMPTY_STRINGS;

  return Object.freeze({
    complete: !isAskReply,
    askHuman: !isInlineChild,
    askPeer: allowedAskTargets.length > 0,
    handover: allowedHandoverTargets.length > 0,
    inlinePeer:
      canCommunicatePeers &&
      peerMode === 'inline' &&
      Boolean(member?.inlinePeer) &&
      allowedAskTargets.length > 0,
    allowedAskTargets,
    allowedHandoverTargets,
  });
}

function resolveInitialAggregateAllowedActions(params: {
  readonly plan: CompiledCasePlan;
  readonly targetMembers: readonly string[];
  readonly writesWorkspace: boolean;
  readonly blindIsolated: boolean;
}): CompiledTurnAllowedActions {
  const { plan, targetMembers, writesWorkspace, blindIsolated } = params;
  if (targetMembers.length === 1) {
    const sole = plan.members.find((m) => m.id === targetMembers[0]);
    return resolveAllowedActionsForMember({
      template: plan.template,
      member: sole,
      peerMode: plan.peerMode,
      writesWorkspace,
      producers: plan.producers,
      blindIsolated,
      isInlineChild: false,
    });
  }
  if (blindIsolated) {
    return Object.freeze({
      complete: true,
      askHuman: true,
      askPeer: false,
      handover: false,
      inlinePeer: false,
      allowedAskTargets: EMPTY_STRINGS,
      allowedHandoverTargets: EMPTY_STRINGS,
    });
  }
  const memberById = new Map(plan.members.map((m) => [m.id, m]));
  const askUnion = new Set<string>();
  const handoverUnion = new Set<string>();
  let anyInlinePeer = false;
  for (const id of targetMembers) {
    const m = memberById.get(id);
    if (!m) continue;
    for (const t of m.canAsk) askUnion.add(t);
    for (const t of filterHandoverTargetsForTurn({
      rawTargets: m.canHandover,
      template: plan.template,
      writesWorkspace,
      producers: plan.producers,
    })) {
      handoverUnion.add(t);
    }
    if (plan.peerMode === 'inline' && m.inlinePeer && m.canAsk.length > 0) {
      anyInlinePeer = true;
    }
  }
  const allowedAskTargets = askUnion.size > 0 ? Object.freeze([...askUnion]) : EMPTY_STRINGS;
  const allowedHandoverTargets =
    handoverUnion.size > 0 ? Object.freeze([...handoverUnion]) : EMPTY_STRINGS;
  return Object.freeze({
    complete: true,
    askHuman: true,
    askPeer: allowedAskTargets.length > 0,
    handover: allowedHandoverTargets.length > 0,
    inlinePeer: anyInlinePeer,
    allowedAskTargets,
    allowedHandoverTargets,
  });
}

/** 单源判定会话寿命：codex-gpt 严格复用 resolveCodexEphemeralPolicy，非 Codex 按回合语义判定。 */
function resolveTurnSessionLifespan(params: {
  readonly adapter?: string;
  readonly template: CaseTemplate;
  readonly stage: TurnStage;
  readonly via?: TurnVia;
  readonly isInlineChild: boolean;
  readonly blindIsolated: boolean;
  readonly isSelfOnly?: boolean;
  readonly explicitReviewRetry: boolean;
  readonly retention: CaseRetention;
  readonly isBorrowedPersistentWorker?: boolean;
  readonly v6Keep?: boolean;
  readonly codexIndependentReview?: boolean;
  readonly planIndependentReview: boolean;
  readonly runEphemeral?: boolean | null;
  readonly runThreadId?: string | null;
  readonly caseEphemeral?: boolean | null;
  readonly caseThreadId?: string | null;
  readonly codexDefaultEphemeral?: boolean | null;
  readonly hasPriorPersistentHistory: boolean;
  readonly triggerPost?: CodexEphemeralPolicyInput['triggerPost'];
}): {
  readonly sessionLifespan: TurnSessionLifespan;
  readonly codexPolicy?: CodexEphemeralPolicyResult;
} {
  const {
    adapter,
    template,
    stage,
    via,
    isInlineChild,
    blindIsolated,
    isSelfOnly = false,
    explicitReviewRetry,
    retention,
    isBorrowedPersistentWorker = false,
    v6Keep = false,
  } = params;
  const isAskReply = isInlineChild || via === 'ask_reply';
  const isBorrowedNonInline = isBorrowedPersistentWorker && !isInlineChild && !blindIsolated;

  // self_only 同席增量复核仅在支持自动复用的驱动（agy-acp / codex-gpt）上走 persistent_reuse，不按盲审隔离重开新轮
  if (isSelfOnly) {
    const supportsReuse = adapter === CODEX_ADAPTER_ID || adapter === 'agy-acp' || adapter === undefined;
    if (adapter === CODEX_ADAPTER_ID) {
      return {
        sessionLifespan: 'persistent_reuse',
        codexPolicy: {
          isCodex: true,
          ephemeral: false,
          forcedIsolated: false,
          isBlindSeed: false,
          suppressCaseThread: true,
          suppressRunThread: false,
          defaultEphemeral: false,
          reason: 'persistent_default',
        },
      };
    }
    return { sessionLifespan: supportsReuse ? 'persistent_reuse' : 'ephemeral' };
  }

  if (adapter === CODEX_ADAPTER_ID) {
    const codexRetryFlag =
      explicitReviewRetry || (stage === 'review' && !blindIsolated && !isBorrowedNonInline);
    const codexPolicy = resolveCodexEphemeralPolicy({
      adapter: CODEX_ADAPTER_ID,
      template,
      stage,
      via: via ?? (isInlineChild ? 'ask_reply' : undefined),
      independentReview: isBorrowedNonInline ? false : params.codexIndependentReview,
      explicitReviewRetry: codexRetryFlag,
      triggerPost: params.triggerPost ?? null,
      runInput: {
        ephemeral: isBorrowedNonInline ? false : params.runEphemeral,
        threadId: params.runThreadId,
        explicitReviewRetry: codexRetryFlag,
      },
      caseConfig: {
        ephemeral: params.caseEphemeral,
        threadId: params.caseThreadId,
        codexDefaultEphemeral: params.codexDefaultEphemeral,
        independentReview: params.planIndependentReview,
        retention,
        ...(v6Keep ? { v6Keep: true } : {}),
      },
      hasPriorPersistentHistory: params.hasPriorPersistentHistory,
      ...(isBorrowedNonInline ? { isBorrowedPersistentWorker: true } : {}),
    });
    const sessionLifespan: TurnSessionLifespan = codexPolicy.ephemeral
      ? 'ephemeral'
      : codexPolicy.isBlindSeed
        ? 'isolated_seed'
        : 'persistent_reuse';
    return { sessionLifespan, codexPolicy };
  }

  if (isBorrowedNonInline) {
    return { sessionLifespan: 'persistent_reuse' };
  }
  if (isAskReply) {
    return { sessionLifespan: 'ephemeral' };
  }
  const supportsNonCodexBlindSeed = adapter === 'agy-acp' || adapter === undefined;
  if (stage === 'review') {
    if (!blindIsolated) return { sessionLifespan: 'ephemeral' };
    return {
      sessionLifespan:
        supportsNonCodexBlindSeed && !explicitReviewRetry && !params.hasPriorPersistentHistory
          ? 'isolated_seed'
          : 'ephemeral',
    };
  }
  if (stage === 'salon_blind') {
    return {
      sessionLifespan:
        supportsNonCodexBlindSeed && !explicitReviewRetry && !params.hasPriorPersistentHistory
          ? 'isolated_seed'
          : 'ephemeral',
    };
  }
  if (stage === 'consult' && blindIsolated) {
    return {
      sessionLifespan:
        supportsNonCodexBlindSeed && !explicitReviewRetry && !params.hasPriorPersistentHistory
          ? 'isolated_seed'
          : 'ephemeral',
    };
  }
  if (template === 'single') {
    return {
      sessionLifespan: retention === 'standby' || v6Keep ? 'persistent_reuse' : 'ephemeral',
    };
  }
  return { sessionLifespan: 'persistent_reuse' };
}

/**
 * 统一计算本轮配对预算需求（供首轮编译、单回合编译与恢复规划共享单一权威公式）。
 */
export function computeTurnBudgetRequirement(params: {
  readonly template: CaseTemplate;
  readonly stage: TurnStage;
  readonly writesWorkspace: boolean;
  readonly targetCount: number;
  readonly reviewerCount: number;
  readonly consumesReturnHold?: boolean;
}): {
  readonly directBudget: number;
  readonly reviewReserve: number;
  readonly requiredBudget: number;
} {
  const directBudget = params.consumesReturnHold ? 0 : Math.max(0, params.targetCount);
  const reviewReserve = computeReviewReserve({
    template: params.template,
    stage: params.stage,
    writesWorkspace: params.writesWorkspace,
    reviewerCount: params.reviewerCount,
  });
  return {
    directBudget,
    reviewReserve,
    requiredBudget: directBudget + reviewReserve,
  };
}

/**
 * 4 模板首轮单源编译：消除 Store 建案与 Sidecar 启动装配对阶段、目标席、读写权、盲审与会话寿命的平行推导。
 */
export function compileInitialTurnSpec(
  plan: CompiledCasePlan,
  options?: { readonly retention?: CaseRetention },
): CompiledTurnSpec {
  const retention: CaseRetention = options?.retention ?? 'close';
  let stage: TurnStage;
  let targetMembers: readonly string[];
  let access: RunAccess;
  let blindIsolated = false;
  let needsSolicit = false;
  let initialRound: number | undefined;
  let initialCycle: number | undefined;
  let stagePurposeOverride: string | undefined;
  let historyVisibility: TurnHistoryVisibility;

  if (plan.template === 'single') {
    const sole = plan.members[0]!;
    stage = 'single';
    targetMembers = Object.freeze([sole.id]);
    access = sole.access;
    historyVisibility = 'required_only';
  } else if (plan.template === 'consult') {
    stage = 'consult';
    targetMembers = Object.freeze([...plan.memberIds]);
    access = 'read';
    blindIsolated = plan.independentReview === true;
    needsSolicit = true;
    historyVisibility = blindIsolated ? 'isolated' : 'public_history';
  } else if (plan.template === 'review_loop') {
    const leadId = plan.leadMemberId ?? plan.producers[0]!;
    stage = 'implement';
    targetMembers = Object.freeze([leadId]);
    access = 'write';
    initialCycle = 0;
    initialRound = 1;
    stagePurposeOverride = 'implement';
    historyVisibility = 'required_only';
  } else if (plan.startMode === 'blind_parallel') {
    stage = 'salon_blind';
    targetMembers = Object.freeze([...plan.participants]);
    access = 'read';
    blindIsolated = true;
    needsSolicit = true;
    initialRound = 1;
    historyVisibility = 'isolated';
  } else {
    stage = 'salon_turn';
    targetMembers = Object.freeze([plan.participants[0]!]);
    access = 'read';
    initialRound = 1;
    historyVisibility = 'public_history';
  }

  const memberById = new Map(plan.members.map((m) => [m.id, m]));
  const caseEphemeral = triStateToOptionalBool(plan.ephemeralTriState);
  const perTargetLifespans = targetMembers.map((id) => {
    const m = memberById.get(id);
    return resolveTurnSessionLifespan({
      adapter: m?.adapter,
      template: plan.template,
      stage,
      isInlineChild: false,
      blindIsolated,
      explicitReviewRetry: false,
      retention,
      isBorrowedPersistentWorker: m?.seatKind === 'borrowed',
      codexIndependentReview: stage === 'consult' ? blindIsolated : undefined,
      planIndependentReview: plan.independentReview,
      runEphemeral:
        m?.seatKind === 'borrowed' ? false : triStateToOptionalBool(m?.ephemeralTriState),
      runThreadId: m?.threadId ?? null,
      caseEphemeral,
      caseThreadId: plan.threadId ?? null,
      codexDefaultEphemeral: plan.codexDefaultEphemeral,
      hasPriorPersistentHistory: false,
    });
  });

  let sessionLifespan: TurnSessionLifespan;
  let codexPolicy: CodexEphemeralPolicyResult | undefined;
  if (perTargetLifespans.length === 1) {
    sessionLifespan = perTargetLifespans[0]!.sessionLifespan;
    codexPolicy = perTargetLifespans[0]!.codexPolicy;
  } else if (perTargetLifespans.every((item) => item.sessionLifespan === 'ephemeral')) {
    sessionLifespan = 'ephemeral';
  } else if (perTargetLifespans.some((item) => item.sessionLifespan === 'isolated_seed')) {
    sessionLifespan = 'isolated_seed';
  } else {
    sessionLifespan = 'persistent_reuse';
  }

  const writesWorkspace = access === 'write';
  const budget = computeTurnBudgetRequirement({
    template: plan.template,
    stage,
    writesWorkspace,
    targetCount: targetMembers.length,
    reviewerCount: plan.reviewers.length,
  });
  const caseThreadEligibleMembers = blindIsolated ? EMPTY_STRINGS : targetMembers;
  const allowSessionResume =
    sessionLifespan === 'persistent_reuse' &&
    (plan.template !== 'single' || retention === 'standby') &&
    stage !== 'implement';

  return Object.freeze({
    template: plan.template,
    stage,
    targetMembers,
    access,
    writesWorkspace,
    directBudget: budget.directBudget,
    reviewReserve: budget.reviewReserve,
    requiredBudget: budget.requiredBudget,
    historyVisibility,
    sessionLifespan,
    ...(codexPolicy ? { codexPolicy } : {}),
    blindIsolated,
    forceIndependentSession: blindIsolated,
    allowSessionResume,
    needsSolicit,
    caseThreadEligibleMembers,
    ...(initialRound !== undefined ? { initialRound } : {}),
    ...(initialCycle !== undefined ? { initialCycle } : {}),
    ...(stagePurposeOverride ? { stagePurposeOverride } : {}),
    allowedActions: resolveInitialAggregateAllowedActions({
      plan,
      targetMembers,
      writesWorkspace,
      blindIsolated,
    }),
    retention,
  });
}

/**
 * 单回合单源编译：依据模板/计划、TurnContext、成员与征询盲审事实产出盲审隔离、历史可见性、会话寿命与动作边界。
 */
export function compileRunTurnSpec(input: CompileRunTurnSpecInput): CompiledTurnSpec {
  const template: CaseTemplate = input.plan?.template ?? input.template ?? 'single';
  const member = input.member ?? input.plan?.members.find((m) => m.id === input.memberId);
  const retention: CaseRetention = input.retention ?? 'close';

  // 兼容旧式 rawStage === 'ask_reply' 编码：归一为 via = 'ask_reply' 并按模板/目的回退业务 stage
  const legacyStageIsAskReply = input.rawStage === 'ask_reply';
  const stage: TurnStage =
    input.turnContext?.stage ??
    (!legacyStageIsAskReply && isTurnStage(input.rawStage)
      ? input.rawStage
      : defaultStageForTemplate(template, input.purpose ?? member?.purpose));
  const via: TurnVia | undefined =
    input.turnContext?.via ??
    (isTurnVia(input.rawVia)
      ? input.rawVia
      : legacyStageIsAskReply
        ? 'ask_reply'
        : undefined);

  const isInlineChild = input.isInlineChild === true;
  const isAskReply = isInlineChild || via === 'ask_reply';
  const access: RunAccess =
    input.access ??
    member?.access ??
    (stage === 'implement' || stage === 'rework' ? 'write' : 'read');
  const writesWorkspace = access === 'write';

  const producers = input.producers ?? input.plan?.producers;
  const reviewers = input.reviewers ?? input.plan?.reviewers;
  const planIndependentReview =
    input.independentReview ?? input.plan?.independentReview ?? false;

  const isSelfOnly = input.historyScope === 'self_only';
  // 合法的深度 0 正式盲审轮严禁发起 ask_peer，因此 via='ask_reply' / inline 子轮绝不是正式盲审轮；
  // 其独立会话要求（ephemeral / 不继父线程 / 不继承跨案 sources[]）由 forceIndependentSession 单独守卫，
  // 未公开盲卷隔离由 Worker 侧 visibility.ts 逐帖守卫。
  const isFormalReview =
    !isSelfOnly &&
    !isAskReply &&
    stage === 'review' &&
    input.resumeKind !== 'continue' &&
    !(
      input.resumeKind === 'answer_human' &&
      input.runIndependentBlind !== true &&
      input.solicitIndependentReview !== true
    ) &&
    (template !== 'review_loop' || !reviewers || reviewers.includes(input.memberId));
  const isConsultBlind =
    !isSelfOnly &&
    !isAskReply &&
    stage === 'consult' &&
    input.resumeKind !== 'continue' &&
    input.resumeKind !== 'answer_human' &&
    (typeof input.solicitIndependentReview === 'boolean'
      ? input.solicitIndependentReview
      : typeof input.runIndependentBlind === 'boolean'
        ? input.runIndependentBlind
        : planIndependentReview);

  const blindIsolated =
    !isSelfOnly && !isAskReply && (isFormalReview || stage === 'salon_blind' || isConsultBlind);
  const isBorrowedPersistentWorker =
    input.isBorrowedPersistentWorker === true || member?.seatKind === 'borrowed';
  const isBorrowedNonInline = isBorrowedPersistentWorker && !isInlineChild && !blindIsolated;
  const forceIndependentSession = blindIsolated || (isAskReply && !isBorrowedNonInline);

  const effectiveAdapter = input.adapter ?? member?.adapter;
  const hasPriorHistory = input.hasPriorPersistentHistory === true;
  const resolvedRunEphemeral = isBorrowedNonInline
    ? false
    : input.runEphemeral !== undefined
      ? input.runEphemeral
      : triStateToOptionalBool(member?.ephemeralTriState);
  const resolvedRunThreadId =
    input.runThreadId !== undefined
      ? input.runThreadId
      : (hasPriorHistory ? null : (member?.threadId ?? null));
  const resolvedCaseEphemeral =
    input.caseEphemeral !== undefined
      ? input.caseEphemeral
      : triStateToOptionalBool(input.plan?.ephemeralTriState);
  const resolvedCaseThreadId =
    input.caseThreadId !== undefined ? input.caseThreadId : (input.plan?.threadId ?? null);
  const resolvedCodexDefaultEphemeral =
    input.codexDefaultEphemeral !== undefined
      ? input.codexDefaultEphemeral
      : (input.plan?.codexDefaultEphemeral ?? undefined);
  const codexIndependentReview =
    stage === 'consult' &&
    (input.resumeKind === 'continue' || input.resumeKind === 'answer_human')
      ? false
      : typeof input.solicitIndependentReview === 'boolean'
        ? input.solicitIndependentReview
        : typeof input.runIndependentBlind === 'boolean'
          ? input.runIndependentBlind
          : undefined;

  const { sessionLifespan, codexPolicy } = resolveTurnSessionLifespan({
    adapter: effectiveAdapter,
    template,
    stage,
    via,
    isInlineChild,
    blindIsolated,
    isSelfOnly,
    explicitReviewRetry: input.explicitReviewRetry === true,
    retention,
    isBorrowedPersistentWorker: isBorrowedNonInline,
    v6Keep: input.v6Keep === true,
    codexIndependentReview,
    planIndependentReview,
    runEphemeral: resolvedRunEphemeral,
    runThreadId: resolvedRunThreadId,
    caseEphemeral: resolvedCaseEphemeral,
    caseThreadId: resolvedCaseThreadId,
    codexDefaultEphemeral: resolvedCodexDefaultEphemeral,
    hasPriorPersistentHistory: hasPriorHistory,
    triggerPost: input.triggerPost,
  });

  const allowSessionResume =
    sessionLifespan === 'persistent_reuse' &&
    (template !== 'single' || retention === 'standby' || input.v6Keep === true) &&
    (isSelfOnly ||
      isBorrowedNonInline ||
      via === 'ask_return' ||
      via === 'handover' ||
      stage !== 'implement');

  let historyVisibility: TurnHistoryVisibility;
  if (input.historyScope === 'self_only') {
    historyVisibility = 'self_only';
  } else if (blindIsolated) {
    historyVisibility = 'isolated';
  } else if (via === 'ask_return' || isAskReply) {
    historyVisibility = 'required_only';
  } else if (stage === 'salon_turn' || stage === 'consult') {
    historyVisibility = 'public_history';
  } else {
    historyVisibility = 'required_only';
  }

  const budget = computeTurnBudgetRequirement({
    template,
    stage,
    writesWorkspace,
    targetCount: 1,
    reviewerCount: reviewers?.length ?? 0,
    consumesReturnHold: input.consumesReturnHold ?? via === 'ask_return',
  });

  const peerMode: PeerMode = input.peerMode ?? input.plan?.peerMode ?? 'end_turn';
  const allowedActions = resolveAllowedActionsForMember({
    template,
    member,
    peerMode,
    writesWorkspace,
    producers,
    blindIsolated,
    isSelfOnly,
    isInlineChild,
    via,
  });
  const needsSolicit =
    !isSelfOnly &&
    (isFormalReview ||
      stage === 'salon_blind' ||
      (stage === 'consult' && !isAskReply && via === undefined));

  return Object.freeze({
    template,
    stage,
    ...(via !== undefined ? { via } : {}),
    targetMembers: Object.freeze([input.memberId]),
    access,
    writesWorkspace,
    directBudget: budget.directBudget,
    reviewReserve: budget.reviewReserve,
    requiredBudget: budget.requiredBudget,
    historyVisibility,
    sessionLifespan,
    ...(codexPolicy ? { codexPolicy } : {}),
    blindIsolated,
    forceIndependentSession,
    allowSessionResume,
    needsSolicit,
    caseThreadEligibleMembers: EMPTY_STRINGS,
    allowedActions,
    retention,
  });
}

/**
 * 轻量化判定成员在建案首轮是否合资格继承 Case 级 threadId（供未持完整 CompiledCasePlan 的会话规划器共享单源口径）。
 */
export function isMemberEligibleForInitialCaseThread(params: {
  readonly template: CaseTemplate;
  readonly caseConfig: Readonly<Record<string, unknown>>;
  readonly rosterMembers: readonly Readonly<Record<string, unknown>>[];
  readonly memberId: string;
}): boolean {
  const { template, caseConfig, rosterMembers, memberId } = params;
  if (template === 'single') return true;
  if (template === 'consult') return caseConfig['independentReview'] !== true;
  if (template === 'review_loop') {
    const lead =
      rosterMembers.find((m) => m['role'] === 'author' && m['access'] === 'write') ??
      rosterMembers.find((m) => m['access'] === 'write') ??
      rosterMembers[0];
    return lead?.['id'] === memberId;
  }
  if (template === 'salon') {
    if (caseConfig['startMode'] !== 'sequential') return false;
    const firstParticipant = rosterMembers.find((m) => m['role'] !== 'advisor') ?? rosterMembers[0];
    return firstParticipant?.['id'] === memberId;
  }
  return false;
}
