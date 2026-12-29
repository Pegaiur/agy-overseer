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

/** 4 态历史可见性：完全隔离 / 仅必需工件 / 公开历史时间线 / 仅本席历史（W4 预留）。 */
export const TURN_HISTORY_VISIBILITIES = Object.freeze([
  'isolated',
  'required_only',
  'public_history',
  'self_only',
] as const);
export type TurnHistoryVisibility = (typeof TURN_HISTORY_VISIBILITIES)[number];

/** 3 态会话寿命：一次性隔离 / 隔离持久 seed / 连续复用。 */
export const TURN_SESSION_LIFESPANS = Object.freeze([
  'ephemeral',
  'isolated_seed',
  'persistent_reuse',
] as const);
export type TurnSessionLifespan = (typeof TURN_SESSION_LIFESPANS)[number];

/** 正交留席策略（W2 默认恒为 'close'，W5 才对外开放 'standby' 受理）。 */
export const CASE_RETENTIONS = Object.freeze(['close', 'standby'] as const);
export type CaseRetention = (typeof CASE_RETENTIONS)[number];

export interface CompiledTurnAllowedActions {
  readonly complete: boolean;
  readonly askHuman: boolean;
  readonly askPeer: boolean;
  readonly handover: boolean;
  readonly inlinePeer: boolean;
  readonly allowedAskTargets: readonly string[];
  readonly allowedHandoverTargets: readonly string[];
}

/** 单源回合执行规范：统一描述业务阶段、目标席、读写权、配对预算、可见性、会话寿命与动作边界。 */
export interface CompiledTurnSpec {
  readonly template: CaseTemplate;
  readonly stage: TurnStage;
  readonly via?: TurnVia;
  readonly targetMembers: readonly string[];
  readonly access: RunAccess;
  readonly writesWorkspace: boolean;
  /** 本轮直接消耗 Run 预算数（不含后续配对评审保留；消费 returnHold 时为 0）。 */
  readonly directBudget: number;
  /** review_loop 写阶段（implement/rework）须为评审名册保留的配对预算。 */
  readonly reviewReserve: number;
  /** 本轮完整配对预算（directBudget + reviewReserve）。 */
  readonly requiredBudget: number;
  readonly historyVisibility: TurnHistoryVisibility;
  readonly sessionLifespan: TurnSessionLifespan;
  /** 当生效驱动为 codex-gpt 时透出单源 Codex 三态策略结论，避免消费层重复调用 resolveCodexEphemeralPolicy。 */
  readonly codexPolicy?: CodexEphemeralPolicyResult;
  /** 是否处于正式盲审隔离（隔离他席答卷、屏蔽协作者名册与同伴通信、脱敏线程标题）。 */
  readonly blindIsolated: boolean;
  /** 是否强制独立会话（禁止继承 resumeSessionId / sessionId / Case 级 threadId：含盲审与 ask_reply/轮内子 Run）。 */
  readonly forceIndependentSession: boolean;
  /** 是否允许在自动复用驱动上尝试接续同成员既有持久会话。 */
  readonly allowSessionResume: boolean;
  /** 是否需要创建征询帖 solicit 并推进 current_q。 */
  readonly needsSolicit: boolean;
  /** 首轮合资格继承 Case 级 threadId 的成员列表（盲审恒空）。 */
  readonly caseThreadEligibleMembers: readonly string[];
  readonly initialRound?: number;
  readonly initialCycle?: number;
  /** 首轮强制覆盖的 purpose（当前仅 review_loop 首轮为 'implement'）。 */
  readonly stagePurposeOverride?: string;
  readonly allowedActions: CompiledTurnAllowedActions;
  readonly retention: CaseRetention;
}

export interface CompileRunTurnSpecInput {
  readonly plan?: CompiledCasePlan;
  /** 仅持有模板与配置（未编译完整 CasePlan）时的轻量化入参。 */
  readonly template?: CaseTemplate;
  readonly independentReview?: boolean;
  readonly peerMode?: PeerMode;
  readonly producers?: readonly string[];
  readonly reviewers?: readonly string[];
  readonly member?: CompiledCaseMember;
  readonly memberId: string;
  readonly adapter?: string;
  readonly access?: RunAccess;
  readonly turnContext?: Partial<ProtocolTurnContext> | null;
  readonly rawStage?: string | null;
  readonly rawVia?: string | null;
  readonly purpose?: string | null;
  readonly isInlineChild?: boolean;
  readonly resumeKind?: string | null;
  /** 当前关联征询帖的 independentReview 事实（优先级高于 Case 级默认配置）。 */
  readonly solicitIndependentReview?: boolean;
  /** 当前 Run 持久化记录的 independentBlind 标志（兼容历史或显式覆盖）。 */
  readonly runIndependentBlind?: boolean;
  readonly explicitReviewRetry?: boolean;
  /** 是否消费既有 returnHold（缺省在 via === 'ask_return' 时为 true，避免重复计入已预扣额度）。 */
  readonly consumesReturnHold?: boolean;
  /** Run 级显式 ephemeral（undefined 回退 member.ephemeralTriState；null 表示 Run 级未指定，不回退成员配置）。 */
  readonly runEphemeral?: boolean | null;
  /** Run 级显式 threadId（undefined 回退未有持久历史时的 member.threadId；null 表示无 Run 级 threadId）。 */
  readonly runThreadId?: string | null;
  /** Case 级显式 ephemeral（undefined 回退 plan.ephemeralTriState）。 */
  readonly caseEphemeral?: boolean | null;
  /** Case 级显式 threadId（undefined 回退 plan.threadId）。 */
  readonly caseThreadId?: string | null;
  /** Case 级默认临时标记（undefined 回退 plan.codexDefaultEphemeral）。 */
  readonly codexDefaultEphemeral?: boolean | null;
  /** 同成员在当前回合前是否已有持久历史（影响 salon_blind seed 判定）。 */
  readonly hasPriorPersistentHistory?: boolean;
  /** 触发帖快照（供 codex-policy 判定 forced_ask_trigger 等精确语义）。 */
  readonly triggerPost?: CodexEphemeralPolicyInput['triggerPost'];
  /** 内部预留：仅由后续波次传入 'self_only'，W2 不对外开放受理。 */
  readonly historyScope?: 'self_only';
  /** 正交留席策略（W2 缺省恒为 'close'）。 */
  readonly retention?: CaseRetention;
}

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
  readonly isInlineChild: boolean;
  readonly via?: TurnVia;
}): CompiledTurnAllowedActions {
  const { template, member, peerMode, writesWorkspace, producers, blindIsolated, isInlineChild, via } =
    params;
  const isAskReply = isInlineChild || via === 'ask_reply';
  const isDepth0 = !isAskReply && via !== 'handover';
  const canCommunicatePeers = isDepth0 && !blindIsolated;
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
  readonly explicitReviewRetry: boolean;
  readonly retention: CaseRetention;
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
    explicitReviewRetry,
    retention,
  } = params;
  const isAskReply = isInlineChild || via === 'ask_reply';

  if (adapter === CODEX_ADAPTER_ID) {
    const codexPolicy = resolveCodexEphemeralPolicy({
      adapter: CODEX_ADAPTER_ID,
      template,
      stage,
      via: via ?? (isInlineChild ? 'ask_reply' : undefined),
      independentReview: params.codexIndependentReview,
      explicitReviewRetry,
      triggerPost: params.triggerPost ?? null,
      runInput: {
        ephemeral: params.runEphemeral,
        threadId: params.runThreadId,
        explicitReviewRetry,
      },
      caseConfig: {
        ephemeral: params.caseEphemeral,
        threadId: params.caseThreadId,
        codexDefaultEphemeral: params.codexDefaultEphemeral,
        independentReview: params.planIndependentReview,
      },
      hasPriorPersistentHistory: params.hasPriorPersistentHistory,
    });
    const sessionLifespan: TurnSessionLifespan = codexPolicy.ephemeral
      ? 'ephemeral'
      : codexPolicy.isBlindSeed
        ? 'isolated_seed'
        : 'persistent_reuse';
    return { sessionLifespan, codexPolicy };
  }

  if (isAskReply || stage === 'review') {
    return { sessionLifespan: 'ephemeral' };
  }
  if (stage === 'salon_blind') {
    return { sessionLifespan: explicitReviewRetry ? 'ephemeral' : 'isolated_seed' };
  }
  if (stage === 'consult' && blindIsolated) {
    return { sessionLifespan: 'ephemeral' };
  }
  if (template === 'single') {
    return { sessionLifespan: retention === 'standby' ? 'persistent_reuse' : 'ephemeral' };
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
      codexIndependentReview: stage === 'consult' ? blindIsolated : undefined,
      planIndependentReview: plan.independentReview,
      runEphemeral: triStateToOptionalBool(m?.ephemeralTriState),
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

  const isFormalReview =
    stage === 'review' &&
    input.resumeKind !== 'continue' &&
    (template !== 'review_loop' || !reviewers || reviewers.includes(input.memberId));
  const isConsultBlind =
    stage === 'consult' &&
    input.resumeKind !== 'continue' &&
    input.resumeKind !== 'answer_human' &&
    (isAskReply
      ? input.runIndependentBlind === true || input.solicitIndependentReview === true
      : typeof input.solicitIndependentReview === 'boolean'
        ? input.solicitIndependentReview
        : typeof input.runIndependentBlind === 'boolean'
          ? input.runIndependentBlind
          : planIndependentReview);

  const blindIsolated = isFormalReview || stage === 'salon_blind' || isConsultBlind;
  const forceIndependentSession = isAskReply || blindIsolated;

  const effectiveAdapter = input.adapter ?? member?.adapter;
  const hasPriorHistory = input.hasPriorPersistentHistory === true;
  const resolvedRunEphemeral =
    input.runEphemeral !== undefined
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
    explicitReviewRetry: input.explicitReviewRetry === true,
    retention,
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
    (template !== 'single' || retention === 'standby') &&
    (via === 'ask_return' || via === 'handover' || stage !== 'implement');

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
    isInlineChild,
    via,
  });
  const needsSolicit =
    isFormalReview ||
    stage === 'salon_blind' ||
    (stage === 'consult' && !isAskReply && via === undefined);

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
