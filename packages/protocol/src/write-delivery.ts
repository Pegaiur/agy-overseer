// packages/protocol/src/write-delivery.ts — 统一纯写交付诚实性评估（零 node:*、零 DOM）

import type { RunAccess, TerminalRunStatus } from './domain.ts';
import type { DeliveryAssessment, InteractionSummary } from './driver-policy.ts';
import type { ReviewBasis } from './drivers.ts';
import type { OvsrActionParseResult } from './ovsr-action-validate.ts';
import type { ParsedOvsrAction } from './settlement.ts';

const VALID_SINGLE_ACTIONS: ReadonlySet<string> = new Set([
  'complete',
  'ask_human',
  'approve',
  'changes_requested',
  'ask_peer',
  'continue',
]);

const VALID_SINGLE_OUTCOMES: ReadonlySet<string> = new Set(['changed', 'no_change']);

export interface EvaluateWriteDeliveryInput {
  readonly access: RunAccess;
  readonly runStatus: TerminalRunStatus;
  readonly runReason?: string | null;
  readonly reviewBasis?: ReviewBasis | null;
  readonly interaction?: InteractionSummary | null;
  readonly hasReport?: boolean;
  readonly ovsrAction?: ParsedOvsrAction | null;
  readonly parsedAction?: OvsrActionParseResult | null;
  readonly stoppedDuringSettlement?: boolean;
  /** rework 阶段仍由 decideReworkSettlement 保留 rework_no_change / rework_outcome_missing / rework_disputed / review_unverified 契约。 */
  readonly isRework?: boolean;
  /** 可选由 decideReworkSettlement 产出的非交付停靠原因（确保 rework 场景下 deliveryAssessment 与交付帖/UI 单源一致）。 */
  readonly reworkWaitReason?: string | null;
}

function resolveHighPriorityStopReason(input: EvaluateWriteDeliveryInput): string | null {
  if (input.parsedAction) {
    const p = input.parsedAction;
    if (!p.ok) {
      if (p.errorCode === 'action_parse_incomplete') return 'action_parse_incomplete';
      if (p.errorCode === 'missing_outcome') {
        return input.isRework ? null : 'invalid_action';
      }
      return 'invalid_action';
    }
    const act = p.action?.action;
    if (act === 'ask_human' || act === 'ask_peer' || act === 'handover') {
      return act;
    }
    return null;
  }

  if (input.ovsrAction) {
    const act = input.ovsrAction;
    const validStructure =
      act.valid !== false &&
      (act.action === undefined || VALID_SINGLE_ACTIONS.has(act.action)) &&
      (act.outcome === undefined || VALID_SINGLE_OUTCOMES.has(act.outcome));
    if (!validStructure) {
      return 'invalid_action';
    }
    if (act.action === 'ask_human' || act.action === 'ask_peer' || act.action === 'handover') {
      return act.action;
    }
    if (act.action !== undefined && act.action !== 'complete') {
      return 'invalid_action';
    }
  }

  return null;
}

/**
 * 统一纯写交付评估（零副作用、无 I/O）：
 * - 仅对 access === 'write' 且 runStatus === 'completed' 的写回合触发写交付核验；
 * - 严禁破坏 failed/empty_output 优先级：非 completed Run 原样返回非 write_delivery_unverified 评估；
 * - 严禁覆盖合法 ask_human / ask_peer / handover 或动作解析错；
 * - stoppedDuringSettlement 由调用方按模板语义裁决：single 合法有效交付遇停仍可闭案，多成员路径由 assessMultiRunDelivery 收敛为 effective: false / stopped_during_settlement；
 * - 两类明确触发 effective: false, reason: 'write_delivery_unverified'：
 *   1. 非 rework 写轮冻结评审依据 reviewBasis.kind === 'frozen' && reviewBasis.hasChanges === false；
 *   2. direct 原地写轮（reviewBasis.kind !== 'frozen'）观测到写类审批拒收（interaction.writeDenied > 0）；
 *      普通命令执行或用户输入拒收（writeDenied === 0 或未定义）严禁误触发。
 */
export function evaluateWriteDelivery(input: EvaluateWriteDeliveryInput): DeliveryAssessment {
  const reviewBasisKind = input.reviewBasis?.kind ?? null;
  const hasChanges =
    input.reviewBasis?.kind === 'frozen' ? input.reviewBasis.hasChanges : undefined;
  const hasReport = typeof input.hasReport === 'boolean' ? input.hasReport : undefined;
  const base = {
    reviewBasisKind,
    ...(hasChanges !== undefined ? { hasChanges } : {}),
    ...(hasReport !== undefined ? { hasReport } : {}),
  };

  if (input.runStatus !== 'completed') {
    const safeReason =
      typeof input.runReason === 'string' &&
      input.runReason.trim().length > 0 &&
      input.runReason.trim() !== 'write_delivery_unverified'
        ? input.runReason.trim()
        : undefined;
    return {
      effective: false,
      ...(safeReason !== undefined ? { reason: safeReason } : {}),
      ...base,
    };
  }

  if (input.access !== 'write') {
    return {
      effective: true,
      ...base,
    };
  }

  const highPriorityReason = resolveHighPriorityStopReason(input);
  if (highPriorityReason !== null) {
    return {
      effective: false,
      reason: highPriorityReason,
      ...base,
    };
  }

  // 1. rework 阶段复用 decideReworkSettlement 裁决（或冻结零变更/unavailable 兜底），使 deliveryAssessment 与交付帖/UI 严格一致
  if (input.isRework === true) {
    const rwReason =
      typeof input.reworkWaitReason === 'string' && input.reworkWaitReason.trim().length > 0
        ? input.reworkWaitReason.trim()
        : null;
    if (rwReason !== null) {
      return {
        effective: false,
        reason: rwReason,
        ...base,
      };
    }
    if (input.reviewBasis?.kind === 'unavailable') {
      return {
        effective: false,
        reason: 'review_unverified',
        ...base,
      };
    }
    if (input.reviewBasis?.kind === 'frozen' && input.reviewBasis.hasChanges === false) {
      return {
        effective: false,
        reason: 'rework_no_change',
        ...base,
      };
    }
  }

  // 2. 隔离工作树非 rework 写轮零变更
  if (
    input.isRework !== true &&
    input.reviewBasis?.kind === 'frozen' &&
    input.reviewBasis.hasChanges === false
  ) {
    return {
      effective: false,
      reason: 'write_delivery_unverified',
      ...base,
    };
  }

  // 2. direct 原地写轮观测到写类审批拒收（仅 writeDenied > 0 触发，严禁误杀普通命令/用户输入拒收）
  const writeDenied =
    typeof input.interaction?.writeDenied === 'number' &&
    Number.isFinite(input.interaction.writeDenied)
      ? input.interaction.writeDenied
      : 0;
  if (input.reviewBasis?.kind !== 'frozen' && writeDenied > 0) {
    return {
      effective: false,
      reason: 'write_delivery_unverified',
      ...base,
    };
  }

  return {
    effective: true,
    ...base,
  };
}
