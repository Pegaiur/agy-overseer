// packages/protocol/src/resume-self-only.ts — historyScope="self_only" 同席增量复核 5 类 Fail-Closed 拒链校验（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import type { TurnStage } from './turn-context.ts';
import type { ResolveResumePlanInput, ResolvedResumePlan } from './resume-plan-helpers.ts';

export const RESUME_HISTORY_SCOPES = Object.freeze(['self_only'] as const);
export type ResumeHistoryScope = (typeof RESUME_HISTORY_SCOPES)[number];

export function isResumeHistoryScope(value: unknown): value is ResumeHistoryScope {
  return value === 'self_only';
}

export type SelfOnlyIneligibleReason =
  | 'self_only_invalid_target'
  | 'self_only_reply_not_selected'
  | 'self_only_seed_superseded'
  | 'self_only_public_history_polluted'
  | 'self_only_adapter_unsupported'
  | 'self_only_seed_chain_broken';

export interface SelfOnlyMemberEligibility {
  readonly memberId: string;
  readonly adapter: string;
  readonly eligible: boolean;
  readonly reason?: SelfOnlyIneligibleReason;
  readonly seedRunId?: string;
  readonly latestChainRunId?: string;
  readonly detail?: string;
}

export interface SelfOnlyResumeContext {
  readonly solicitPostId?: number;
  readonly broadcastPostId?: number;
  readonly stage?: TurnStage;
  readonly deliveryPostId?: number;
  readonly cycle?: number;
  readonly round?: number;
  readonly broadcastMissing?: boolean;
  readonly broadcastIncomplete?: boolean;
  readonly requiredMembers?: readonly string[];
  readonly memberStates: Readonly<Record<string, SelfOnlyMemberEligibility>>;
}

/**
 * 校验并规划 historyScope="self_only" 同席增量复核：
 * - 必须显式指定 targetMembers，且仅允许省略 next 或显式 next="continue"；
 * - 严格执行 5 类 Fail-Closed 拒链：
 *   1) 缺卷/未完整广播；
 *   2) 局部公开（published 局部广播）；
 *   3) 该席原答卷未被选中或已被重跑替代；
 *   4) 该席在广播后已受其他公开历史污染；
 *   5) 驱动不支持自动会话复用或原隔离持久 seed 会话链已断（严禁静默冷启冒充增量复核）。
 */
export function validateSelfOnlyResumePlan(
  input: ResolveResumePlanInput,
  targets: readonly string[] | undefined,
  extraRuns: number,
): ResolvedResumePlan {
  if (!targets || targets.length === 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'historyScope="self_only" 必须显式指定 targetMembers。',
      { reason: 'self_only_requires_target_members' },
    );
  }
  if (input.next !== undefined && input.next !== 'continue') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `historyScope="self_only" 仅允许省略 next 或传入 next="continue"，拒绝 next="${input.next}"。`,
      { reason: 'invalid_self_only_next' },
    );
  }
  if (input.messageScope === 'public') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'self_only 隔离复核禁止传入 messageScope="public"。',
      { reason: 'message_scope_forbidden_for_self_only' },
    );
  }

  const ctx = input.selfOnlyContext;
  // 拒链 ①：缺卷或尚未广播公开（含盲审仍在途/待公开/无广播）
  if (
    input.blockingBlind?.blocked ||
    !ctx ||
    ctx.broadcastMissing === true ||
    ctx.solicitPostId === undefined ||
    ctx.broadcastPostId === undefined ||
    ctx.stage === undefined
  ) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      '当前不存在已完整广播的盲审征询，禁止发起 historyScope="self_only" 同席增量复核。',
      {
        reason: 'self_only_blind_unpublished',
        details: {
          solicitPostId: ctx?.solicitPostId ?? input.blockingBlind?.solicitPostId ?? null,
        },
      },
    );
  }

  // 拒链 ②：局部公开（incomplete 局部广播）严禁走 self_only 增量复核
  if (ctx.broadcastIncomplete === true) {
    throw new ContractError(
      ERROR_CODES.STALE_CONTROL,
      `原盲审征询 Q${ctx.solicitPostId} 仅进行了局部公开（incomplete），禁止发起 historyScope="self_only" 同席增量复核。`,
      {
        reason: 'self_only_partial_broadcast',
        details: {
          solicitPostId: ctx.solicitPostId,
          broadcastPostId: ctx.broadcastPostId,
        },
      },
    );
  }

  const requiredSet = new Set(ctx.requiredMembers ?? []);
  for (const memberId of targets) {
    if (requiredSet.size > 0 && !requiredSet.has(memberId)) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `成员 ${memberId} 不在原完整盲审广播 Q${ctx.solicitPostId} 的合资格审席名册中。`,
        {
          reason: 'self_only_invalid_target',
          details: { memberId, solicitPostId: ctx.solicitPostId },
        },
      );
    }

    const state = ctx.memberStates[memberId];
    if (!state || !state.eligible) {
      const reason: SelfOnlyIneligibleReason = state?.reason ?? 'self_only_seed_chain_broken';
      const detail = state?.detail;
      if (reason === 'self_only_invalid_target') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          detail ?? `成员 ${memberId} 非原完整盲审广播的合资格审席。`,
          { reason, details: { memberId, solicitPostId: ctx.solicitPostId } },
        );
      }
      if (reason === 'self_only_adapter_unsupported') {
        throw new ContractError(
          ERROR_CODES.UNSUPPORTED,
          detail ?? `成员 ${memberId} 绑定驱动 ${state?.adapter ?? 'unknown'} 不支持自动会话复用，拒绝 self_only 增量复核。`,
          { reason, details: { memberId, adapter: state?.adapter } },
        );
      }
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        detail ?? `成员 ${memberId} 不满足 self_only 同席增量复核条件（${reason}），严禁冷启降级。`,
        {
          reason,
          details: {
            memberId,
            solicitPostId: ctx.solicitPostId,
            broadcastPostId: ctx.broadcastPostId,
            ...(state?.seedRunId ? { seedRunId: state.seedRunId } : {}),
          },
        },
      );
    }
  }

  return {
    kind: 'continue',
    next: 'continue',
    stage: ctx.stage,
    writesWorkspace: false,
    autoDerived: input.next === undefined,
    targetMembers: Object.freeze([...targets]),
    historyScope: 'self_only',
    solicitPostId: ctx.solicitPostId,
    broadcastPostId: ctx.broadcastPostId,
    ...(ctx.deliveryPostId !== undefined ? { deliveryPostId: ctx.deliveryPostId } : {}),
    ...(ctx.cycle !== undefined ? { cycle: ctx.cycle } : {}),
    ...(ctx.round !== undefined ? { round: ctx.round } : {}),
    extraRuns,
  };
}
