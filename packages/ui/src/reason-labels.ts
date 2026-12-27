// packages/ui/src/reason-labels.ts — 包内私有单源中文原因格式化（直连 @ovsr/protocol/ui 字典，零手写原因表、零 DOM、零 React、不进 index.ts）

import {
  isTerminalRunStatus,
  lookupCaseExitReasonLabel,
  lookupControlReasonLabel,
  lookupDeliveryReasonLabel,
  lookupReviewBasisUnavailableReasonLabel,
  lookupRunReasonLabel,
  type BoardCompactCaseProjection,
  type BoardRunProjection,
} from '@ovsr/protocol/ui';
import { resolveCaseExitDisplay } from './formatters.ts';

/** Case 顶层状态中文映射表。 */
export const CASE_STATE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  running: '运行中',
  waiting: '等待处理',
  closed: '已结案',
});

/** 仅对这 3 类子运行异常出口拼接服务端已验证的 triggerRunReason。 */
const TRIGGER_SUBREASON_EXIT_SET: ReadonlySet<string> = new Set([
  'run_blocked',
  'run_failed',
  'run_unknown',
]);

/** Store 终态泛化 activityText 集合（异常态展示时避免拿泛化短语充当具体预览）。 */
const GENERIC_TERMINAL_ACTIVITY_SET: ReadonlySet<string> = new Set([
  '执行完成',
  'GPT 回复已完成',
  '执行失败',
  '已取消',
  '已阻塞',
  '状态待核实',
]);

export interface FormattedCaseExitSummary {
  readonly text: string;
  readonly primaryLabel: string;
  readonly triggerReasonLabel: string | null;
  readonly rawTitle: string;
}

/** 映射 Case 状态为中文，未知令牌回退原串。 */
export function formatCaseStateLabel(state: string): string {
  const trimmed = state.trim();
  return CASE_STATE_LABELS[trimmed] ?? state;
}

/** 委托 @ovsr/protocol/ui 单源字典映射 Case 出口/状态原因为中文，未知令牌回退原串。 */
export function formatCaseExitReasonLabel(reason: string): string {
  return lookupCaseExitReasonLabel(reason) ?? reason;
}

/** 委托 @ovsr/protocol/ui 单源字典映射 Run 原因为中文，未知令牌回退原串。 */
export function formatRunReasonLabel(reason: string): string {
  return lookupRunReasonLabel(reason) ?? reason;
}

/** 委托 @ovsr/protocol/ui 单源字典查询控制冲突与跨边界通信原因中文标签，未知令牌返回 null。 */
export function lookupUiControlReasonLabel(reason: string): string | null {
  return lookupControlReasonLabel(reason);
}

/** 委托 @ovsr/protocol/ui 单源字典查询冻结评审依据 unavailable 原因中文标签，未知令牌返回 null。 */
export function lookupUiReviewBasisUnavailableReason(reason: string): string | null {
  return lookupReviewBasisUnavailableReasonLabel(reason);
}

/** 委托 @ovsr/protocol/ui 单源字典格式化未生效交付专属原因，保留展示域差异与 `（${reason}）` 后缀契约。 */
export function formatUiDeliveryReasonWithCode(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length === 0) return null;
  const label = lookupDeliveryReasonLabel(trimmed);
  return label !== null ? `${label}（${trimmed}）` : null;
}

/**
 * 格式化 Case 出点中文摘要：
 * - 将 exit.reason 映射为中文主因；
 * - 仅当 exit.reason 属于 run_blocked/run_failed/run_unknown 且服务端已回填 triggerRunReason 时，
 *   拼接「主因 · 具体子因」，严格信任服务端盲审与同态过滤，绝不从旧 runs 列表反查补全；
 * - 返回原始令牌 rawTitle 供 DOM title 属性挂载。
 */
export function formatCaseExitSummary(
  caseItem: Pick<BoardCompactCaseProjection, 'state' | 'reason' | 'exit'>,
): FormattedCaseExitSummary | null {
  const exitDisplay = resolveCaseExitDisplay(caseItem);
  if (!exitDisplay) return null;

  const rawReason = exitDisplay.reason;
  const primaryLabel = formatCaseExitReasonLabel(rawReason);
  const rawTriggerReason =
    !exitDisplay.isFallback &&
    TRIGGER_SUBREASON_EXIT_SET.has(rawReason) &&
    typeof caseItem.exit?.triggerRunReason === 'string' &&
    caseItem.exit.triggerRunReason.trim().length > 0
      ? caseItem.exit.triggerRunReason.trim()
      : null;

  if (rawTriggerReason) {
    const triggerReasonLabel = formatRunReasonLabel(rawTriggerReason);
    return {
      text: `${primaryLabel} · ${triggerReasonLabel}`,
      primaryLabel,
      triggerReasonLabel,
      rawTitle: `${rawReason} (${rawTriggerReason})`,
    };
  }

  return {
    text: primaryLabel,
    primaryLabel,
    triggerReasonLabel: null,
    rawTitle: rawReason,
  };
}

/**
 * 格式化主列表/附庸行 Run 卡片摘要：
 * - 活跃 Run 优先 activityText ?? preview；
 * - 终态 completed 优先非空 preview（解除 Store 泛化「执行完成」短路），为空再回退 activityText；
 * - 终态异常（blocked/failed/cancelled/unknown）优先「中文 run.reason + 非泛化 preview」，缺失时回退 activityText。
 */
export function formatRunCardSummary(
  run: Pick<BoardRunProjection, 'status' | 'reason' | 'activityText' | 'preview' | 'purpose' | 'access'>,
): string {
  const activity =
    typeof run.activityText === 'string' && run.activityText.trim().length > 0
      ? run.activityText.trim()
      : null;
  const preview =
    typeof run.preview === 'string' && run.preview.trim().length > 0
      ? run.preview.trim()
      : null;
  const fallback = `${run.purpose}/${run.access}`;

  if (!isTerminalRunStatus(run.status)) {
    return activity ?? preview ?? fallback;
  }

  if (run.status === 'completed') {
    return preview ?? activity ?? fallback;
  }

  const rawReason =
    typeof run.reason === 'string' && run.reason.trim().length > 0 ? run.reason.trim() : null;
  const reasonLabel = rawReason ? formatRunReasonLabel(rawReason) : null;
  const nonGenericPreview =
    preview && !GENERIC_TERMINAL_ACTIVITY_SET.has(preview) ? preview : null;

  if (reasonLabel && nonGenericPreview) {
    return nonGenericPreview === reasonLabel
      ? reasonLabel
      : `${reasonLabel} · ${nonGenericPreview}`;
  }
  if (reasonLabel) return reasonLabel;
  if (nonGenericPreview) return nonGenericPreview;
  return activity ?? preview ?? fallback;
}
