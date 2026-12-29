// packages/protocol/src/turn-spec-types.ts — CompiledTurnSpec 单源回合规范类型与枚举常量（零 node:*、零 DOM）

import type {
  CodexEphemeralPolicyInput,
  CodexEphemeralPolicyResult,
} from './codex-policy.ts';
import type { CaseTemplate, RunAccess } from './domain.ts';
import type {
  CompiledCaseMember,
  CompiledCasePlan,
  PeerMode,
} from './case-plan-types.ts';
import type { ProtocolTurnContext, TurnStage, TurnVia } from './turn-context.ts';

/** 4 态历史可见性：完全隔离 / 仅必需工件 / 公开历史时间线 / 仅本席历史。 */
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
  /** 同成员在当前回合前是否已有持久历史（影响 blind seed 判定）。 */
  readonly hasPriorPersistentHistory?: boolean;
  /** 触发帖快照（供 codex-policy 判定 forced_ask_trigger 等精确语义）。 */
  readonly triggerPost?: CodexEphemeralPolicyInput['triggerPost'];
  /** W4 开放：同席隔离增量复核标记。 */
  readonly historyScope?: 'self_only';
  /** 正交留席策略（W2/W4 缺省恒为 'close'）。 */
  readonly retention?: CaseRetention;
  /** V6 借入持久 Worker 席位标志（非盲非轮内时免除 forced_ask_reply 与 implement 复用限制并冻结持久态）。 */
  readonly isBorrowedPersistentWorker?: boolean;
  /** V6 独立 Worker 持久标志（keep: true 时允许连续复用且默认 Codex 持久）。 */
  readonly v6Keep?: boolean;
}
