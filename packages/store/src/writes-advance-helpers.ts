// packages/store/src/writes-advance-helpers.ts — 零环叶模块：系统控制帖落盘、交付生效推进与同段故障结算/活跃兄弟检查

import {
  buildProtocolExitFact,
  type ProtocolExitFact,
  type TerminalRunStatus,
  type TurnStage,
} from '@ovsr/protocol';
import { parseJsonObject, type SqliteDatabaseLike } from './db-types.ts';

export const INVALID_DELIVERY_WAIT_REASONS: ReadonlySet<string> = new Set([
  'rework_no_change',
  'rework_disputed',
  'rework_outcome_missing',
  'write_delivery_unverified',
  'ask_human',
  'invalid_action',
  'action_parse_incomplete',
  'review_unverified',
  'blind_review_pending',
]);

export function insertSystemControlPost(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
  requestId: string,
  payload: Readonly<Record<string, unknown>>,
  receipt: Readonly<Record<string, unknown>>,
  now: string,
): void {
  db.prepare(
    `INSERT INTO posts (case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
     VALUES (?, ?, 'control', ?, ?, ?, ?)`,
  ).run(caseId, segment, requestId, JSON.stringify(payload), JSON.stringify(receipt), now);
}

/** 查询当前段除指定 Run 外是否仍有活跃的非轮内兄弟 Run。 */
export function hasActiveNonInlineSiblingsInSegment(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
  excludeRunId: string,
  statuses: readonly ('starting' | 'running' | 'stopping')[] = ['starting', 'running', 'stopping'],
): boolean {
  if (statuses.length === 0) return false;
  const placeholders = statuses.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT input_json FROM runs
       WHERE case_id = ? AND segment = ? AND id != ? AND status IN (${placeholders})`,
    )
    .all(caseId, segment, excludeRunId, ...statuses) as Array<{ input_json: string }>;
  return rows.some((r) => parseJsonObject(r.input_json)['inlinePeerAsk'] !== true);
}

export interface SegmentFaultSettlementInfo {
  readonly faultRunId: string;
  readonly reason: 'settlement_failed' | 'run_unknown';
}

/**
 * 检查当前 running 段是否已出现故障结算（含 settlement_failed 或任一 unknown，含已显式 release 的同段 unknown）：
 * release 仅解除占用占位，不消除该段既有故障终态事实；优先返回 settlement_failed 记录，供多成员推进阻断广播与误退 hold。
 */
export function findSegmentFaultSettlementInTx(
  db: SqliteDatabaseLike,
  caseId: string,
  segment: number,
): SegmentFaultSettlementInfo | null {
  const rows = db
    .prepare(
      `SELECT id, status, reason FROM runs
       WHERE case_id = ? AND segment = ?
         AND (
           reason = 'settlement_failed'
           OR status = 'unknown'
         )
       ORDER BY created_at ASC, id ASC`,
    )
    .all(caseId, segment) as Array<{ id: string; status: string; reason: string | null }>;
  if (rows.length === 0) return null;
  const settlementFailed = rows.find((r) => r.reason === 'settlement_failed');
  if (settlementFailed) {
    return { faultRunId: settlementFailed.id, reason: 'settlement_failed' };
  }
  return { faultRunId: rows[0]!.id, reason: 'run_unknown' };
}

export interface DeliveryCommitCheckPlan {
  readonly isIntermediatePeerAction?: boolean;
  readonly reserve?: { readonly kind: string };
  readonly transitionToWaiting?: { readonly exitFact: { readonly reason: string } };
}

/** 仅当已完成且未被中间协作动作或无效返工/停靠理由否决时，标记交付 effective: true 并推进 current_v。 */
export function commitEffectiveDeliveryInTx(
  db: SqliteDatabaseLike,
  params: {
    readonly caseId: string;
    readonly currentV: number;
    readonly deliveryPostId: number | null;
    readonly deliveryPayload: Readonly<Record<string, unknown>> | null;
    readonly deliveryRequestedEffective: boolean;
    readonly effectiveStatus: TerminalRunStatus;
    readonly planOutcome: DeliveryCommitCheckPlan | null | undefined;
    readonly now: string;
  },
): { readonly currentV: number; readonly committed: boolean } {
  const {
    caseId,
    currentV,
    deliveryPostId,
    deliveryPayload,
    deliveryRequestedEffective,
    effectiveStatus,
    planOutcome,
    now,
  } = params;
  if (!deliveryPostId || !deliveryPayload) {
    return { currentV, committed: false };
  }
  const waitReason = planOutcome?.transitionToWaiting?.exitFact.reason;
  const isIntermediatePeerAction =
    planOutcome?.isIntermediatePeerAction === true ||
    planOutcome?.reserve?.kind === 'ask_peer' ||
    planOutcome?.reserve?.kind === 'handover';
  const invalidated =
    isIntermediatePeerAction ||
    (waitReason !== undefined && INVALID_DELIVERY_WAIT_REASONS.has(waitReason));
  const isValid = effectiveStatus === 'completed' && deliveryRequestedEffective && !invalidated;
  if (!isValid) {
    return { currentV, committed: false };
  }
  db.prepare(`UPDATE posts SET payload_json = ? WHERE id = ?`).run(
    JSON.stringify({ ...deliveryPayload, effective: true }),
    deliveryPostId,
  );
  db.prepare(`UPDATE cases SET current_v = ?, updated_at = ? WHERE id = ?`).run(
    deliveryPostId,
    now,
    caseId,
  );
  return { currentV: deliveryPostId, committed: true };
}

/** 命中本段故障结算时处理跨成员推进阻断：仍有活跃兄弟则延迟切案，最后一个非轮内兄弟收口切至 waiting/fault。 */
export function resolveSegmentFaultBlockInTx(
  db: SqliteDatabaseLike,
  params: {
    readonly caseId: string;
    readonly segment: number;
    readonly revision: number;
    readonly runId: string;
    readonly stage: TurnStage;
    readonly cycle?: number;
    readonly fault: SegmentFaultSettlementInfo;
    readonly now: string;
  },
): {
  readonly caseState: 'running' | 'waiting';
  readonly revision: number;
  readonly exitFact: ProtocolExitFact | null;
} {
  const { caseId, segment, revision, runId, stage, cycle, fault, now } = params;
  if (
    hasActiveNonInlineSiblingsInSegment(db, caseId, segment, runId, [
      'starting',
      'running',
      'stopping',
    ])
  ) {
    return { caseState: 'running', revision, exitFact: null };
  }
  const nextRev = revision + 1;
  const faultFact = buildProtocolExitFact({
    class: 'fault',
    reason: fault.reason,
    anchor: {
      stage,
      ...(cycle !== undefined ? { cycle } : {}),
      sourceRunId: fault.faultRunId,
    },
  });
  db.prepare(
    `UPDATE cases SET state = 'waiting', reason = ?, revision = ?, updated_at = ? WHERE id = ?`,
  ).run(faultFact.reason, nextRev, now, caseId);
  insertSystemControlPost(
    db,
    caseId,
    segment,
    `sys:settle-fault:${runId}:r${nextRev}`,
    { action: 'pause', source: 'segment_fault_blocked', faultRunId: fault.faultRunId, exit: faultFact },
    { caseId, state: 'waiting', revision: nextRev, reason: faultFact.reason, exit: faultFact },
    now,
  );
  return { caseState: 'waiting', revision: nextRev, exitFact: faultFact };
}
