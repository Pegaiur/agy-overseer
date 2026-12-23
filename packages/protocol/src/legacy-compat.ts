// packages/protocol/src/legacy-compat.ts — 历史缺省读边界兼容（设计硬上限 <= 80 行，严禁向写路径扩散）

import { buildExitEnvelope, buildExitFact, parseExitFact, type ExitEnvelope } from './domain.ts';

/**
 * 读边界 normalize-on-read：旧 waiting 缺结构化 exit 保守归 needs_ruling；
 * 旧 review_completed 缺全员显式 approve 证据亦保守归 needs_ruling / review_unverified。
 */
export function normalizeLegacyWaitingExit(input: {
  readonly rawExit?: unknown;
  readonly caseReason?: string | null;
  readonly unresolvedRunIds?: readonly string[];
  readonly allReviewersExplicitlyApproved?: boolean;
}): ExitEnvelope {
  const parsed = parseExitFact(input.rawExit);
  if (parsed) {
    if (parsed.reason === 'review_completed' && input.allReviewersExplicitlyApproved !== true) {
      return buildExitEnvelope(
        buildExitFact({
          exitClass: 'needs_ruling',
          reason: 'review_unverified',
          triggerRunId: parsed.triggerRunId,
          unresolvedRunIds: input.unresolvedRunIds ?? parsed.unresolvedRunIds,
        }),
      );
    }
    const fact =
      input.unresolvedRunIds && input.unresolvedRunIds.length > 0
        ? buildExitFact({ ...parsed, unresolvedRunIds: input.unresolvedRunIds })
        : parsed;
    return buildExitEnvelope(fact);
  }

  const rawReason =
    typeof input.caseReason === 'string' && input.caseReason.length > 0
      ? input.caseReason
      : 'legacy_waiting';
  const reason =
    rawReason === 'review_completed' && input.allReviewersExplicitlyApproved !== true
      ? 'review_unverified'
      : rawReason;
  return buildExitEnvelope(
    buildExitFact({ exitClass: 'needs_ruling', reason, unresolvedRunIds: input.unresolvedRunIds }),
  );
}

/**
 * 读边界跨端幂等兼容：旧控制帖缺失 ephemeralTriState 时，
 * 仅允许与新请求中未显式启用临时隔离（unspecified / persistent）对齐，绝不模糊 ephemeral=true。
 */
export function isLegacyCompatibleCanonicalIntent(
  storedIntentJson: string,
  incomingIntentJson: string,
): boolean {
  if (storedIntentJson === incomingIntentJson) return true;
  try {
    const stored = JSON.parse(storedIntentJson) as Record<string, unknown>;
    const incoming = JSON.parse(incomingIntentJson) as Record<string, unknown>;
    if (!stored || typeof stored !== 'object' || !incoming || typeof incoming !== 'object') {
      return false;
    }
    if ('ephemeralTriState' in stored || incoming['ephemeralTriState'] === 'ephemeral') {
      return false;
    }
    const comparableIncoming: Record<string, unknown> = {};
    for (const key of Object.keys(incoming).sort()) {
      if (key !== 'ephemeralTriState') comparableIncoming[key] = incoming[key];
    }
    return JSON.stringify(stored) === JSON.stringify(comparableIncoming);
  } catch {
    return false;
  }
}
