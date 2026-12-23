// packages/protocol/src/legacy-compat.ts — 历史缺省读边界兼容（硬上限 <= 80 行，严禁向写路径扩散）

import { buildExitEnvelope, buildExitFact, parseExitFact, type ExitEnvelope } from './domain.ts';
import { buildProtocolExitFact, type ProtocolExitFact } from './exit-boundary.ts';
import type { TurnStage } from './turn-context.ts';

/** 读边界 normalize-on-read：旧 waiting 缺 exit 保守 needs_ruling；旧 review_completed 缺全员 approve 归 review_unverified，旧 rework_completed 归 rework_outcome_missing。 */
export function normalizeLegacyWaitingExit(input: {
  readonly rawExit?: unknown;
  readonly caseReason?: string | null;
  readonly unresolvedRunIds?: readonly string[];
  readonly allReviewersExplicitlyApproved?: boolean;
}): ExitEnvelope {
  const parsed = parseExitFact(input.rawExit);
  if (parsed) {
    const unresolved = input.unresolvedRunIds?.length ? input.unresolvedRunIds : parsed.unresolvedRunIds;
    if (parsed.reason === 'review_completed') {
      const ok = input.allReviewersExplicitlyApproved === true;
      return buildExitEnvelope(
        buildExitFact({ exitClass: ok ? 'converged' : 'needs_ruling', reason: ok ? 'review_approved' : 'review_unverified', triggerRunId: parsed.triggerRunId, unresolvedRunIds: unresolved }),
      );
    }
    if (parsed.reason === 'rework_completed') {
      return buildExitEnvelope(
        buildExitFact({ exitClass: 'needs_ruling', reason: 'rework_outcome_missing', triggerRunId: parsed.triggerRunId, unresolvedRunIds: unresolved }),
      );
    }
    return buildExitEnvelope(unresolved ? buildExitFact({ ...parsed, unresolvedRunIds: unresolved }) : parsed);
  }
  const raw = typeof input.caseReason === 'string' && input.caseReason.length > 0 ? input.caseReason : 'legacy_waiting';
  if (raw === 'review_completed') {
    const ok = input.allReviewersExplicitlyApproved === true;
    return buildExitEnvelope(buildExitFact({ exitClass: ok ? 'converged' : 'needs_ruling', reason: ok ? 'review_approved' : 'review_unverified', unresolvedRunIds: input.unresolvedRunIds }));
  }
  const reason = raw === 'rework_completed' ? 'rework_outcome_missing' : raw;
  return buildExitEnvelope(buildExitFact({ exitClass: 'needs_ruling', reason, unresolvedRunIds: input.unresolvedRunIds }));
}

/** 读边界归一化历史 review_completed / rework_completed 为规范 ProtocolExitFact。 */
export function normalizeLegacyProtocolReason(input: {
  readonly reason: string;
  readonly stage: TurnStage;
  readonly allReviewersExplicitlyApproved?: boolean;
  readonly broadcastPostId?: number;
}): ProtocolExitFact {
  if (input.reason === 'review_completed') {
    const approved = input.allReviewersExplicitlyApproved === true && Boolean(input.broadcastPostId);
    return buildProtocolExitFact({ class: approved ? 'converged' : 'needs_ruling', reason: approved ? 'review_approved' : 'review_unverified', anchor: { stage: input.stage, broadcastPostId: input.broadcastPostId } });
  }
  const mapped = input.reason === 'rework_completed' ? 'rework_outcome_missing' : input.reason;
  return buildProtocolExitFact({ class: 'needs_ruling', reason: mapped, anchor: { stage: input.stage } });
}

/** 读边界跨端幂等兼容：旧控制帖缺 ephemeralTriState 仅对齐 unspecified / persistent，绝不模糊 ephemeral=true。 */
export function isLegacyCompatibleCanonicalIntent(storedIntentJson: string, incomingIntentJson: string): boolean {
  if (storedIntentJson === incomingIntentJson) return true;
  try {
    const stored = JSON.parse(storedIntentJson) as Record<string, unknown>;
    const incoming = JSON.parse(incomingIntentJson) as Record<string, unknown>;
    if (!stored || typeof stored !== 'object' || !incoming || typeof incoming !== 'object') return false;
    if ('ephemeralTriState' in stored || incoming['ephemeralTriState'] === 'ephemeral') return false;
    const comparable: Record<string, unknown> = {};
    for (const k of Object.keys(incoming).sort()) if (k !== 'ephemeralTriState') comparable[k] = incoming[k];
    return JSON.stringify(stored) === JSON.stringify(comparable);
  } catch {
    return false;
  }
}

/** 读边界兼容：仅 Codex 历史持久 single（策略持久且缺 binding.ephemeral）剥离误标 sessionMode:'ephemeral'。 */
export function normalizeLegacySingleBinding<T extends Readonly<Record<string, unknown>>>(
  binding: T,
  ctx: { readonly template?: string; readonly adapter?: string; readonly policyEphemeral: boolean },
): T {
  if (ctx.template !== 'single' || ctx.adapter !== 'codex-gpt' || ctx.policyEphemeral) return binding;
  if (binding['ephemeral'] !== undefined || binding['sessionMode'] !== 'ephemeral') return binding;
  const { sessionMode: _stripped, ...rest } = binding;
  return rest as unknown as T;
}
