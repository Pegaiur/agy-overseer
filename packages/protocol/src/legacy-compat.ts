// packages/protocol/src/legacy-compat.ts — 历史缺省读边界兼容（硬上限 <= 80 行，严禁向写路径扩散）

import { isExitClass, type ExitClass } from './domain.ts';
import { buildProtocolExitFact, classifyExitReason, normalizeExitReasonToken, type ProtocolExitFact } from './exit-boundary.ts';
import type { TurnStage } from './turn-context.ts';

function mapLegacyReason(rawReason: string | null | undefined, approved: boolean): { readonly cls: ExitClass; readonly reason: string } {
  const raw = typeof rawReason === 'string' ? normalizeExitReasonToken(rawReason, 'legacy_waiting') : 'legacy_waiting';
  if (raw === 'review_completed') return { cls: approved ? 'converged' : 'needs_ruling', reason: approved ? 'review_approved' : 'review_unverified' };
  const reason = raw === 'rework_completed' ? 'rework_outcome_missing' : raw;
  return { cls: reason === 'legacy_waiting' || reason === 'rework_outcome_missing' ? 'needs_ruling' : classifyExitReason(reason), reason };
}

/** 读边界升格历史 exitFact 或缺失结构化出点为规范 ProtocolExitFact（保留旧 review/rework_completed 兼容语义）。 */
export function upgradeLegacyExitFactToProtocol(input: {
  readonly rawExit?: unknown; readonly caseReason?: string | null; readonly stage?: TurnStage; readonly isClosed?: boolean;
  readonly allReviewersExplicitlyApproved?: boolean; readonly cycle?: number; readonly deliveryPostId?: number; readonly solicitPostId?: number; readonly broadcastPostId?: number;
}): ProtocolExitFact {
  const ok = input.allReviewersExplicitlyApproved === true, raw = input.rawExit && typeof input.rawExit === 'object' && !Array.isArray(input.rawExit) ? (input.rawExit as Record<string, unknown>) : null;
  let sourceRunId: string | undefined, mapped: { readonly cls: ExitClass; readonly reason: string };
  if (raw && isExitClass(raw['exitClass']) && typeof raw['reason'] === 'string' && raw['reason'].length > 0) {
    sourceRunId = typeof raw['triggerRunId'] === 'string' && raw['triggerRunId'].trim().length > 0 ? raw['triggerRunId'].trim() : undefined;
    mapped = raw['reason'] === 'review_completed' || raw['reason'] === 'rework_completed' ? mapLegacyReason(raw['reason'], ok) : { cls: raw['exitClass'], reason: normalizeExitReasonToken(raw['reason'], 'legacy_waiting') };
  } else if (input.isClosed) {
    const reason = typeof input.caseReason === 'string' ? normalizeExitReasonToken(input.caseReason, 'closed') : 'closed';
    mapped = { cls: classifyExitReason(reason, true), reason };
  } else mapped = mapLegacyReason(input.caseReason, ok);
  return buildProtocolExitFact({ class: mapped.cls, reason: mapped.reason, anchor: { stage: input.stage ?? 'single', cycle: input.cycle, sourceRunId, deliveryPostId: input.deliveryPostId, solicitPostId: input.solicitPostId, broadcastPostId: input.broadcastPostId } });
}

/** 读边界归一化历史 waiting / review_completed / rework_completed 为规范 ProtocolExitFact。 */
export function normalizeLegacyProtocolReason(input: {
  readonly reason: string | null | undefined; readonly stage: TurnStage; readonly allReviewersExplicitlyApproved?: boolean;
  readonly deliveryPostId?: number; readonly solicitPostId?: number; readonly broadcastPostId?: number;
}): ProtocolExitFact {
  return upgradeLegacyExitFactToProtocol({ ...input, caseReason: input.reason, allReviewersExplicitlyApproved: input.allReviewersExplicitlyApproved === true && Boolean(input.broadcastPostId) });
}

/** 读边界跨端幂等兼容：旧控制帖缺 ephemeralTriState 仅对齐 unspecified / persistent，绝不模糊 ephemeral=true。 */
export function isLegacyCompatibleCanonicalIntent(storedIntentJson: string, incomingIntentJson: string): boolean {
  if (storedIntentJson === incomingIntentJson) return true;
  try {
    const stored = JSON.parse(storedIntentJson) as Record<string, unknown>, incoming = JSON.parse(incomingIntentJson) as Record<string, unknown>;
    if (!stored || typeof stored !== 'object' || !incoming || typeof incoming !== 'object') return false;
    if ('ephemeralTriState' in stored || incoming['ephemeralTriState'] === 'ephemeral') return false;
    const comparable: Record<string, unknown> = {};
    for (const k of Object.keys(incoming).sort()) {
      if (k === 'ephemeralTriState' || (k === 'codexDefaultEphemeral' && !('codexDefaultEphemeral' in stored))) continue;
      if (k === 'codexDefaultEphemeral' && stored[k] === false && incoming['ephemeralTriState'] === 'unspecified') { comparable[k] = false; continue; }
      if (k === 'members' && Array.isArray(incoming[k]) && Array.isArray(stored[k])) {
        const sm = stored[k] as Record<string, unknown>[], im = incoming[k] as Record<string, unknown>[];
        if (sm.length !== im.length) return false;
        const norm = im.map((m, i) => ('ephemeralTriState' in sm[i]! ? m : m['ephemeralTriState'] === 'ephemeral' ? null : (({ ephemeralTriState: _, ...r }) => r)(m)));
        if (norm.some((x) => x === null)) return false;
        comparable[k] = norm; continue;
      }
      comparable[k] = incoming[k];
    }
    return JSON.stringify(stored) === JSON.stringify(comparable);
  } catch { return false; }
}

/** 读边界兼容：仅 Codex 历史持久 single（策略持久且缺 binding.ephemeral）剥离误标 sessionMode:'ephemeral'。 */
export function normalizeLegacySingleBinding<T extends Readonly<Record<string, unknown>>>(
  binding: T, ctx: { readonly template?: string; readonly adapter?: string; readonly policyEphemeral: boolean },
): T {
  if (ctx.template !== 'single' || ctx.adapter !== 'codex-gpt' || ctx.policyEphemeral) return binding;
  if (binding['ephemeral'] !== undefined || binding['sessionMode'] !== 'ephemeral') return binding;
  const { sessionMode: _stripped, ...rest } = binding;
  return rest as unknown as T;
}

const LEGACY_SUGGESTED_ACTION_MAP: Readonly<Record<string, string>> = Object.freeze({
  resume: 'step', 'resume:retry': 'step:retry', 'resume:rework': 'step:rework', 'resume:review': 'step:review', 'resume:publish': 'step:publish', retry: 'step',
});
/** 读边界兼容：将历史 V5 建议动作（resume / resume:* / retry）映射为 V6 step / step:*。 */
export function mapLegacySuggestedAction(raw: string): string { return LEGACY_SUGGESTED_ACTION_MAP[raw] ?? raw; }
