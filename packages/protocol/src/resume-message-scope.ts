// packages/protocol/src/resume-message-scope.ts — 协调者 resume 指令三态作用域（turn / public / brief）单源校验与默认推导（零 node:*、零 DOM）

import { ContractError, ERROR_CODES } from './errors.ts';
import type { ResolveResumePlanInput, ResolvedResumePlan } from './resume-plan-helpers.ts';

/** 协调者 resume 指令三态作用域：仅本轮 / 后续非盲公开链 / 中性共同约束附加段（绝不覆写 cases.brief）。 */
export const RESUME_MESSAGE_SCOPES = Object.freeze(['turn', 'public', 'brief'] as const);
export type ResumeMessageScope = (typeof RESUME_MESSAGE_SCOPES)[number];

export const RESUME_MESSAGE_MAX_CHARS = 16_384;
export const INVALID_RESUME_MESSAGE_SCOPE_ERROR =
  '无效的 resume.messageScope（仅允许 turn / public / brief）。';

export function isResumeMessageScope(value: unknown): value is ResumeMessageScope {
  return value === 'turn' || value === 'public' || value === 'brief';
}

export function assertOptionalResumeMessageScope(value: unknown): ResumeMessageScope | undefined {
  if (value === undefined) return undefined;
  if (!isResumeMessageScope(value)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, INVALID_RESUME_MESSAGE_SCOPE_ERROR, {
      reason: 'invalid_message_scope',
    });
  }
  return value;
}

/** 判定恢复计划是否落入正式隔离盲审轮（review / salon_blind / 独立盲审 consult / 原 Q 补缺卷；排除 self_only 同席增量复核）。 */
export function isBlindResumePlan(resolved: ResolvedResumePlan): boolean {
  if (resolved.historyScope === 'self_only') return false;
  return (
    resolved.reuseSolicitPostId !== undefined ||
    resolved.kind === 'review' ||
    resolved.stage === 'salon_blind' ||
    (resolved.stage === 'review' && resolved.kind !== 'continue')
  );
}

/**
 * 校验并推导协调者 resume 指令的生效 messageScope（Fail-Closed 单源真相）：
 * - 未传 message 时禁传 messageScope；next='publish' 禁传 message/messageScope；
 * - 原盲审 Q1 缺卷补跑（reuseSolicitPostId）严禁附加 message 篡改原冻结输入；
 * - 盲审轮与 self_only 严禁传入 messageScope='public'；
 * - 缺省推导（仅携带非空 message 时生效）：
 *   1. 盲审 / self_only / answer_human / standby_ready -> 'turn'；
 *   2. salon 公开轮（含传 targetMembers 指定新段首棒） -> 'public'；
 *   3. 非 salon 显式定向恢复（传 targetMembers） -> 'turn'；
 *   4. 非 salon 无定向非盲恢复 -> 'public'。
 */
export function resolveResumeMessageScope(
  input: ResolveResumePlanInput,
  resolved: ResolvedResumePlan,
): ResumeMessageScope | undefined {
  const hasMessage = input.message !== undefined;
  const explicitScope = assertOptionalResumeMessageScope(input.messageScope);
  if (!hasMessage) {
    if (explicitScope !== undefined) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        '未提供 resume.message 时禁止传入 messageScope。',
        { reason: 'message_scope_requires_message' },
      );
    }
    return undefined;
  }
  if (resolved.kind === 'publish' || input.next === 'publish') {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'next="publish" 仅用于公开广播既有盲审答卷，禁止传入 message 或 messageScope。',
      { reason: 'publish_forbids_message' },
    );
  }
  if (resolved.reuseSolicitPostId !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `原盲审征询 Q${resolved.reuseSolicitPostId} 缺卷补跑严禁附加新的 message 篡改原冻结输入；如需更新共同约束并重审，请显式指定 next="review" 新开盲审。`,
      {
        reason: 'reuse_solicit_forbids_message',
        details: { solicitPostId: resolved.reuseSolicitPostId },
      },
    );
  }

  const isBlind = isBlindResumePlan(resolved);
  const isSelfOnly = input.historyScope === 'self_only';
  if (explicitScope === 'public' && (isBlind || isSelfOnly)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      isSelfOnly
        ? 'self_only 隔离复核禁止传入 messageScope="public"。'
        : '盲审轮（review / salon_blind / 独立盲审 consult）禁止传入 messageScope="public"。',
      {
        reason: isSelfOnly ? 'message_scope_forbidden_for_self_only' : 'message_scope_forbidden_for_blind',
      },
    );
  }
  if (explicitScope !== undefined) {
    return explicitScope;
  }

  const isStandbyRecovery =
    input.plan.template === 'single' &&
    (input.plan.retention === 'standby' ||
      (input.exitFact?.class === 'converged' && input.exitFact.reason === 'standby_ready'));
  if (
    isBlind ||
    isSelfOnly ||
    resolved.kind === 'answer_human' ||
    isStandbyRecovery
  ) {
    return 'turn';
  }
  if (input.plan.template === 'salon' && resolved.stage === 'salon_turn') {
    return 'public';
  }
  if (input.targetMembers !== undefined) {
    return 'turn';
  }
  return 'public';
}
