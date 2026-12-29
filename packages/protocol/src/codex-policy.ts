// packages/protocol/src/codex-policy.ts — Codex ephemeral 三态决策单一真相源（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import type { CaseTemplate } from './domain.ts';
import type { CaseRetention } from './turn-spec-types.ts';
import { isEphemeralRun, type EphemeralRunLike } from './ui.ts';

export { isEphemeralRun, type EphemeralRunLike };

export const CODEX_ADAPTER_ID = 'codex-gpt' as const;

export type CodexEphemeralReason =
  | 'non_codex'
  | 'forced_ask_reply'
  | 'forced_ask_trigger'
  | 'forced_review'
  | 'forced_independent_consult'
  | 'forced_independent_review'
  | 'forced_salon_blind_retry'
  | 'review_blind_explicit_ephemeral'
  | 'review_blind_prior_exists'
  | 'review_blind_seed'
  | 'consult_blind_explicit_ephemeral'
  | 'consult_blind_prior_exists'
  | 'consult_blind_seed'
  | 'salon_blind_explicit_ephemeral'
  | 'salon_blind_prior_exists'
  | 'salon_blind_seed'
  | 'run_thread_id_persistent'
  | 'run_explicit_ephemeral'
  | 'run_explicit_persistent'
  | 'case_explicit_ephemeral'
  | 'case_explicit_persistent'
  | 'case_thread_id_persistent'
  | 'codex_default_ephemeral'
  | 'persistent_default';

export interface CodexEphemeralPolicyInput {
  /** 生效驱动适配器 ID（严禁按槽位名猜测）。 */
  readonly adapter: string;
  readonly template?: CaseTemplate | string;
  readonly stage?: string | null;
  readonly via?: string | null;
  readonly independentReview?: boolean;
  readonly explicitReviewRetry?: boolean;
  readonly triggerPost?: {
    readonly kind?: string | null;
    readonly explicitReviewRetry?: boolean;
    readonly via?: string | null;
    readonly payload?: Readonly<Record<string, unknown>> | null;
  } | null;
  readonly runInput?: {
    readonly ephemeral?: boolean | null;
    readonly threadId?: string | null;
    readonly explicitReviewRetry?: boolean;
  } | null;
  readonly caseConfig?: {
    readonly ephemeral?: boolean | null;
    readonly threadId?: string | null;
    readonly codexDefaultEphemeral?: boolean | null;
    readonly independentReview?: boolean;
    readonly retention?: CaseRetention;
    readonly v6Keep?: boolean;
  } | null;
  /** 同成员在当前回合前是否已有持久历史。 */
  readonly hasPriorPersistentHistory?: boolean;
  /** V6 借入持久 Worker 在非盲、非轮内子轮场景下免除 forced_ask_reply 隔离并冻结持久态。 */
  readonly isBorrowedPersistentWorker?: boolean;
}

export interface CodexEphemeralPolicyResult {
  readonly isCodex: boolean;
  readonly ephemeral: boolean;
  readonly forcedIsolated: boolean;
  readonly isBlindSeed: boolean;
  readonly suppressCaseThread: boolean;
  readonly suppressRunThread: boolean;
  readonly defaultEphemeral: boolean;
  readonly reason: CodexEphemeralReason;
}

const NON_BLIND_PERSISTENT_STAGES: ReadonlySet<string> = new Set([
  'single',
  'implement',
  'rework',
  'salon_turn',
]);

function nonEmptyTrimmed(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readTriggerTurnContext(
  input: CodexEphemeralPolicyInput,
): Record<string, unknown> | null {
  const payload = input.triggerPost?.payload;
  if (!payload || typeof payload !== 'object') return null;
  const tc = payload['turnContext'];
  return tc && typeof tc === 'object' && !Array.isArray(tc)
    ? (tc as Record<string, unknown>)
    : null;
}

function resolveEffectiveVia(input: CodexEphemeralPolicyInput): string | null {
  const direct = nonEmptyTrimmed(input.via);
  if (direct) return direct;
  const fromTrigger = nonEmptyTrimmed(input.triggerPost?.via);
  if (fromTrigger) return fromTrigger;
  const tc = readTriggerTurnContext(input);
  return nonEmptyTrimmed(tc?.['via']);
}

function readExplicitReviewRetry(input: CodexEphemeralPolicyInput): boolean {
  if (input.explicitReviewRetry === true) return true;
  if (input.runInput?.explicitReviewRetry === true) return true;
  if (input.triggerPost?.explicitReviewRetry === true) return true;
  const payload = input.triggerPost?.payload;
  if (payload && typeof payload === 'object') {
    if (payload['explicitReviewRetry'] === true) return true;
    const tc = readTriggerTurnContext(input);
    if (tc?.['explicitReviewRetry'] === true) return true;
  }
  return false;
}

/**
 * 仅将真实的 ask 触发判为 ask_trigger（payload.kind === 'ask' 或 via === 'ask' 或兼容 triggerPost.kind === 'ask'）。
 * 严禁将所有 posts.kind === 'question' 泛判为 ask，因为 solicit / ask_return / handover 的表级 kind 均为 'question'。
 */
function isAskTriggered(input: CodexEphemeralPolicyInput, effectiveVia: string | null): boolean {
  if (effectiveVia === 'ask') return true;
  if (input.triggerPost?.kind === 'ask') return true;
  const payload = input.triggerPost?.payload;
  if (payload && typeof payload === 'object' && payload['kind'] === 'ask') {
    return true;
  }
  return false;
}

/**
 * 仅对适用的回合解析独立盲审属性：
 * - 显式轮级 input.independentReview 优先；
 * - 其次触发征询帖 triggerPost.payload.independentReview；
 * - caseConfig.independentReview 仅由 consult 模板继承，绝不得误伤 review_loop 作者（implement/rework）、公开 salon_turn 或 single。
 */
function resolveTurnIndependentReview(
  input: CodexEphemeralPolicyInput,
  stage: string | null,
): boolean {
  if (stage !== null && NON_BLIND_PERSISTENT_STAGES.has(stage)) {
    return input.independentReview === true;
  }
  if (typeof input.independentReview === 'boolean') {
    return input.independentReview;
  }
  const payload = input.triggerPost?.payload;
  if (payload && typeof payload === 'object' && typeof payload['independentReview'] === 'boolean') {
    return payload['independentReview'];
  }
  const isConsultContext =
    stage === 'consult' || (stage === null && input.template === 'consult');
  if (isConsultContext && typeof input.caseConfig?.independentReview === 'boolean') {
    return input.caseConfig.independentReview;
  }
  return false;
}

/**
 * 判定是否为 Codex 强制隔离轮（优先级 1）：
 * - via === 'ask_reply'（标准 TurnContext 编码）或兼容 stage === 'ask_reply'；
 * - ask 触发（payload.kind === 'ask' / via === 'ask'）；
 * - review（即使 independentReview:false）；
 * - 独立盲咨、其他独立盲审；
 * - salon_blind 显式重试（explicitReviewRetry:true）。
 */
export function isForceIsolatedCodexTurn(input: CodexEphemeralPolicyInput): {
  readonly forced: boolean;
  readonly reason?:
    | 'forced_ask_reply'
    | 'forced_ask_trigger'
    | 'forced_review'
    | 'forced_independent_consult'
    | 'forced_independent_review'
    | 'forced_salon_blind_retry';
} {
  const stage = nonEmptyTrimmed(input.stage);
  const via = resolveEffectiveVia(input);
  const explicitRetry = readExplicitReviewRetry(input);

  if (via === 'ask_reply' || stage === 'ask_reply') {
    if (input.isBorrowedPersistentWorker === true) {
      return { forced: false };
    }
    return { forced: true, reason: 'forced_ask_reply' };
  }
  if (isAskTriggered(input, via)) {
    if (input.isBorrowedPersistentWorker === true) {
      return { forced: false };
    }
    return { forced: true, reason: 'forced_ask_trigger' };
  }
  // review_loop.review：显式重试/补卷仍强制隔离；借入持久 Worker 在非盲公开续谈下不强制隔离
  if (stage === 'review') {
    if (input.isBorrowedPersistentWorker === true && input.independentReview !== true) {
      return { forced: false };
    }
    if (explicitRetry) {
      return { forced: true, reason: 'forced_review' };
    }
    return { forced: false };
  }
  if (stage === 'salon_blind') {
    if (explicitRetry) {
      return { forced: true, reason: 'forced_salon_blind_retry' };
    }
    return { forced: false };
  }

  const independentReview = resolveTurnIndependentReview(input, stage);
  if (independentReview) {
    if (input.template === 'consult' || stage === 'consult') {
      if (explicitRetry) {
        return { forced: true, reason: 'forced_independent_consult' };
      }
      return { forced: false };
    }
    return { forced: true, reason: 'forced_independent_review' };
  }
  return { forced: false };
}

/**
 * Codex ephemeral 三态决策单一真相源（优先级 0–6）：
 * Store 预留、会话规划、实际派发必须共享此判定，严格按生效 adapter 判断，绝不按槽位名猜测。
 */
export function resolveCodexEphemeralPolicy(
  input: CodexEphemeralPolicyInput,
): CodexEphemeralPolicyResult {
  // 优先级 0：非 codex-gpt 不介入
  if (nonEmptyTrimmed(input.adapter) !== CODEX_ADAPTER_ID) {
    return {
      isCodex: false,
      ephemeral: false,
      forcedIsolated: false,
      isBlindSeed: false,
      suppressCaseThread: false,
      suppressRunThread: false,
      defaultEphemeral: false,
      reason: 'non_codex',
    };
  }

  // 优先级 1：强制隔离轮（不受 ephemeral:false 或遗留 threadId 影响）
  const forcedCheck = isForceIsolatedCodexTurn(input);
  if (forcedCheck.forced && forcedCheck.reason) {
    return {
      isCodex: true,
      ephemeral: true,
      forcedIsolated: true,
      isBlindSeed: false,
      suppressCaseThread: true,
      suppressRunThread: true,
      defaultEphemeral: false,
      reason: forcedCheck.reason,
    };
  }

  const stage = nonEmptyTrimmed(input.stage);
  const runEphemeral = input.runInput?.ephemeral;
  const runThreadId = nonEmptyTrimmed(input.runInput?.threadId);
  const configEphemeral = input.caseConfig?.ephemeral;
  const configThreadId = nonEmptyTrimmed(input.caseConfig?.threadId);
  const independentReview = resolveTurnIndependentReview(input, stage);

  // 已确认为非盲、非轮内的借入持久 Worker 在盲审 seed 分支之前提前确定持久复用语义（含公开 review 续谈 / ask_reply）
  const isExplicitBlindContext =
    stage === 'salon_blind' ||
    (independentReview && (input.template === 'consult' || stage === 'consult')) ||
    (stage === 'review' && input.independentReview === true);
  if (input.isBorrowedPersistentWorker === true && !isExplicitBlindContext) {
    return {
      isCodex: true,
      ephemeral: false,
      forcedIsolated: false,
      isBlindSeed: false,
      suppressCaseThread: false,
      suppressRunThread: false,
      defaultEphemeral: false,
      reason: 'run_explicit_persistent',
    };
  }

  // 优先级 2：独立盲审首审席位（review / 独立盲审 consult / salon_blind）走隔离持久 seed（首轮空白上下文 + 物理盲审隔离，抑制 Case/Run 既定线程）
  const isBlindSeedStage =
    stage === 'salon_blind' ||
    stage === 'review' ||
    (independentReview && (input.template === 'consult' || stage === 'consult'));
  if (isBlindSeedStage) {
    const reasonPrefix =
      stage === 'salon_blind' ? 'salon_blind' : stage === 'review' ? 'review_blind' : 'consult_blind';
    if (runEphemeral === true || configEphemeral === true) {
      return {
        isCodex: true,
        ephemeral: true,
        forcedIsolated: false,
        isBlindSeed: true,
        suppressCaseThread: true,
        suppressRunThread: true,
        defaultEphemeral: false,
        reason: `${reasonPrefix}_explicit_ephemeral`,
      };
    }
    if (input.hasPriorPersistentHistory === true) {
      return {
        isCodex: true,
        ephemeral: true,
        forcedIsolated: false,
        isBlindSeed: true,
        suppressCaseThread: true,
        suppressRunThread: true,
        defaultEphemeral: false,
        reason: `${reasonPrefix}_prior_exists`,
      };
    }
    return {
      isCodex: true,
      ephemeral: false,
      forcedIsolated: false,
      isBlindSeed: true,
      suppressCaseThread: true,
      // 独立盲审 review / consult seed 严禁继承既有 Run 级 threadId，始终从空白线程起跑
      suppressRunThread: stage !== 'salon_blind',
      defaultEphemeral: false,
      reason: `${reasonPrefix}_seed`,
    };
  }

  // 优先级 3：Run 级显式值（非隔离时 input.threadId 优先持久，即使内部同时出现 ephemeral:true）
  if (runThreadId !== null) {
    return {
      isCodex: true,
      ephemeral: false,
      forcedIsolated: false,
      isBlindSeed: false,
      suppressCaseThread: false,
      suppressRunThread: false,
      defaultEphemeral: false,
      reason: 'run_thread_id_persistent',
    };
  }
  if (runEphemeral === true) {
    return {
      isCodex: true,
      ephemeral: true,
      forcedIsolated: false,
      isBlindSeed: false,
      suppressCaseThread: false,
      suppressRunThread: false,
      defaultEphemeral: false,
      reason: 'run_explicit_ephemeral',
    };
  }
  if (runEphemeral === false) {
    return {
      isCodex: true,
      ephemeral: false,
      forcedIsolated: false,
      isBlindSeed: false,
      suppressCaseThread: false,
      suppressRunThread: false,
      defaultEphemeral: false,
      reason: 'run_explicit_persistent',
    };
  }

  // 优先级 4：Case 级显式值
  if (configEphemeral === true) {
    return {
      isCodex: true,
      ephemeral: true,
      forcedIsolated: false,
      isBlindSeed: false,
      suppressCaseThread: false,
      suppressRunThread: false,
      defaultEphemeral: false,
      reason: 'case_explicit_ephemeral',
    };
  }
  if (configEphemeral === false) {
    return {
      isCodex: true,
      ephemeral: false,
      forcedIsolated: false,
      isBlindSeed: false,
      suppressCaseThread: false,
      suppressRunThread: false,
      defaultEphemeral: false,
      reason: 'case_explicit_persistent',
    };
  }
  if (configThreadId !== null) {
    return {
      isCodex: true,
      ephemeral: false,
      forcedIsolated: false,
      isBlindSeed: false,
      suppressCaseThread: false,
      suppressRunThread: false,
      defaultEphemeral: false,
      reason: 'case_thread_id_persistent',
    };
  }

  // 优先级 5：single（非 standby 且非 V6 keep:true）或非盲 consult 且已固化 codexDefaultEphemeral === true
  const isStandbyRetention =
    input.caseConfig?.retention === 'standby' || input.caseConfig?.v6Keep === true;
  const isEligibleDefaultEphemeral =
    (!isStandbyRetention && input.template === 'single') ||
    (input.template === 'consult' && independentReview !== true);
  if (isEligibleDefaultEphemeral && input.caseConfig?.codexDefaultEphemeral === true) {
    return {
      isCodex: true,
      ephemeral: true,
      forcedIsolated: false,
      isBlindSeed: false,
      suppressCaseThread: false,
      suppressRunThread: false,
      defaultEphemeral: true,
      reason: 'codex_default_ephemeral',
    };
  }

  // 优先级 6：其余（含未标记旧案、作者主线程、公开 salon）沿用持久语义
  return {
    isCodex: true,
    ephemeral: false,
    forcedIsolated: false,
    isBlindSeed: false,
    suppressCaseThread: false,
    suppressRunThread: false,
    defaultEphemeral: false,
    reason: 'persistent_default',
  };
}

/**
 * 规则 2：仅新建 single 或非盲 consult（independentReview !== true），
 * 且同时省略 ephemeral 与 threadId 时固化 config.codexDefaultEphemeral = true；
 * 严禁在读取历史旧案时补算新默认。
 */
export function shouldPersistCodexDefaultEphemeral(input: {
  readonly template: CaseTemplate | string;
  readonly retention?: CaseRetention;
  readonly keep?: boolean;
  readonly independentReview?: boolean;
  readonly ephemeral?: boolean | undefined;
  readonly threadId?: string | null | undefined;
}): boolean {
  if (input.retention === 'standby' || input.keep === true) return false;
  const isEligible =
    input.template === 'single' ||
    (input.template === 'consult' && input.independentReview !== true);
  if (!isEligible) return false;
  if (input.ephemeral !== undefined) return false;
  if (nonEmptyTrimmed(input.threadId) !== null) return false;
  return true;
}

export interface ValidateExternalEphemeralInput {
  readonly adapter?: string;
  readonly memberAdapters?: readonly string[];
  readonly template?: CaseTemplate | string;
  readonly keep?: boolean;
  readonly ephemeral?: boolean | undefined;
  readonly threadId?: string | null | undefined;
}

/**
 * 外部边界校验：
 * 1. keep:true + ephemeral:true 报 INVALID_INPUT/keep_forbids_ephemeral；
 * 2. ephemeral:true + 非空 threadId 报 INVALID_INPUT（ephemeral:false 可与 threadId 并存）；
 * 3. 非 Codex 单发显式传 ephemeral（含 false）报 INVALID_INPUT/driver_param_unsupported；
 * 4. 混合驱动 consult（成员含 codex-gpt）不误伤其他驱动成员。
 */
export function validateExternalCodexEphemeralInput(
  input: ValidateExternalEphemeralInput,
): void {
  if (input.keep === true && input.ephemeral === true) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'keep=true 与 ephemeral=true 互斥，持久 Worker 禁止使用临时隔离线程。',
      { reason: 'keep_forbids_ephemeral' },
    );
  }
  const hasThreadId = nonEmptyTrimmed(input.threadId) !== null;
  if (input.ephemeral === true && hasThreadId) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'ephemeral=true 与显式 threadId 互斥，无法在临时隔离线程上指定续聊线程。',
      { reason: 'ephemeral_with_thread_id' },
    );
  }

  if (input.ephemeral === undefined) {
    return;
  }

  // 混合驱动 consult 若包含至少一个 codex-gpt 成员，则放行 Case 级 ephemeral 参数且不误伤其他驱动
  if (
    input.template === 'consult' &&
    Array.isArray(input.memberAdapters) &&
    input.memberAdapters.length > 0
  ) {
    const hasCodex = input.memberAdapters.some((a) => nonEmptyTrimmed(a) === CODEX_ADAPTER_ID);
    if (hasCodex) return;
  }

  if (input.adapter !== undefined && nonEmptyTrimmed(input.adapter) !== CODEX_ADAPTER_ID) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `驱动 ${input.adapter} 不支持 ephemeral 参数（仅 codex-gpt 支持）。`,
      { reason: 'driver_param_unsupported', details: { adapter: input.adapter, param: 'ephemeral' } },
    );
  }

  if (
    input.adapter === undefined &&
    Array.isArray(input.memberAdapters) &&
    input.memberAdapters.length > 0 &&
    !input.memberAdapters.some((a) => nonEmptyTrimmed(a) === CODEX_ADAPTER_ID)
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '当前所有成员驱动均非 codex-gpt，不支持显式 ephemeral 参数。',
      { reason: 'driver_param_unsupported', details: { param: 'ephemeral' } },
    );
  }
}
