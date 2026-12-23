// packages/store/src/writes-case-control.ts — Case 级 pause / close 控制写路径（单事务 BEGIN IMMEDIATE）

import {
  ContractError,
  ERROR_CODES,
  buildExitFact,
  canonicalIntent,
  type CaseState,
  type StoreCaseControlPortResult,
} from '@ovsr/protocol';
import {
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import { queryUnresolvedUnknownRunIds } from './writes-settle.ts';

export interface PauseCaseInput {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
  readonly now?: string;
}

export interface CloseCaseInput {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
  readonly now?: string;
}

function replayCaseControlIfExists(
  db: SqliteDatabaseLike,
  requestId: string,
  expectedAction: 'pause' | 'close',
  expectedIntent: string,
): StoreCaseControlPortResult | null {
  const existing = db
    .prepare(`SELECT id, case_id, segment, payload_json, receipt_json FROM posts WHERE request_id = ?`)
    .get(requestId) as
    | { id: number; case_id: string; segment: number; payload_json: string; receipt_json: string }
    | undefined;
  if (!existing) return null;

  const payload = parseJsonObject(existing.payload_json);
  if (payload['action'] !== expectedAction || payload['canonicalIntent'] !== expectedIntent) {
    throw new ContractError(
      ERROR_CODES.REQUEST_CONFLICT,
      `request_id=${requestId} 已存在但 ${expectedAction} 意图不一致。`,
      { reason: 'idempotency_mismatch', details: { requestId, existingCaseId: existing.case_id } },
    );
  }
  const receipt = parseJsonObject(existing.receipt_json);
  const seg = Number(receipt['segment'] ?? existing.segment);
  return {
    accepted: true,
    requestId,
    caseId: String(receipt['caseId'] ?? existing.case_id),
    state: (receipt['state'] as CaseState | undefined) ?? (expectedAction === 'close' ? 'closed' : 'waiting'),
    revision: Number(receipt['revision'] ?? 1),
    segment: seg,
    waitId: String(receipt['waitId'] ?? `${existing.case_id}.s${seg}`),
    replayed: true,
  };
}

/** 单事务将 Case 暂停至 waiting（支持幂等重放与 expectedRevision 校验）。 */
export function pauseCaseTx(
  db: SqliteDatabaseLike,
  input: PauseCaseInput,
): StoreCaseControlPortResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const caseId = requireNonEmptyString(input.caseId, 'caseId');
  const now = input.now ?? new Date().toISOString();
  const intentStr = canonicalIntent({ action: 'pause', caseId });

  return runImmediateTransaction(db, () => {
    const replayed = replayCaseControlIfExists(db, requestId, 'pause', intentStr);
    if (replayed) return replayed;

    const caseRow = db
      .prepare(`SELECT id, state, segment, revision FROM cases WHERE id = ?`)
      .get(caseId) as { id: string; state: CaseState; segment: number; revision: number } | undefined;
    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
    }
    if (input.expectedRevision !== undefined && caseRow.revision !== input.expectedRevision) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `expectedRevision 不匹配：期望 ${input.expectedRevision}，当前 ${caseRow.revision}。`,
        { details: { expectedRevision: input.expectedRevision, actualRevision: caseRow.revision } },
      );
    }
    if (caseRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `Case ${caseId} 已关闭，无法暂停。`, {
        reason: 'case_already_closed',
      });
    }

    const activeRuns = db
      .prepare(
        `SELECT id FROM runs WHERE case_id = ? AND status IN ('starting', 'running', 'stopping')`,
      )
      .all(caseId) as Array<{ id: string }>;
    if (activeRuns.length > 0) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `Case ${caseId} 仍有活跃运行未结束，禁止直接暂停；请先执行 stop。`,
        {
          reason: 'case_has_active_runs',
          details: { conflictingRunIds: activeRuns.map((r) => r.id) },
        },
      );
    }

    const reason = input.reason?.trim() || 'manual_pause';
    const nextRevision = caseRow.revision + 1;
    const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, caseId);
    const exitFact = buildExitFact({
      exitClass: 'interrupted',
      reason,
      unresolvedRunIds,
    });

    db.prepare(
      `UPDATE cases SET state = 'waiting', reason = ?, revision = ?, updated_at = ? WHERE id = ?`,
    ).run(reason, nextRevision, now, caseId);

    const waitId = `${caseId}.s${caseRow.segment}`;
    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      state: 'waiting' as const,
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      reason,
      exitFact,
    };
    const payload = {
      action: 'pause',
      canonicalIntent: intentStr,
      reason,
      exitFact,
    };

    db.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    ).run(caseId, caseRow.segment, requestId, JSON.stringify(payload), JSON.stringify(receipt), now);

    return {
      accepted: true,
      requestId,
      caseId,
      state: 'waiting',
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      replayed: false,
    };
  });
}

/** 单事务关闭 Case（需无活跃在途 Run 且无未释放 unknown 占位，关闭时释放空闲 owner_case_id）。 */
export function closeCaseTx(
  db: SqliteDatabaseLike,
  input: CloseCaseInput,
): StoreCaseControlPortResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const caseId = requireNonEmptyString(input.caseId, 'caseId');
  const now = input.now ?? new Date().toISOString();
  const intentStr = canonicalIntent({ action: 'close', caseId });

  return runImmediateTransaction(db, () => {
    const replayed = replayCaseControlIfExists(db, requestId, 'close', intentStr);
    if (replayed) return replayed;

    const caseRow = db
      .prepare(`SELECT id, state, segment, revision FROM cases WHERE id = ?`)
      .get(caseId) as { id: string; state: CaseState; segment: number; revision: number } | undefined;
    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
    }
    if (input.expectedRevision !== undefined && caseRow.revision !== input.expectedRevision) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `expectedRevision 不匹配：期望 ${input.expectedRevision}，当前 ${caseRow.revision}。`,
        { details: { expectedRevision: input.expectedRevision, actualRevision: caseRow.revision } },
      );
    }
    if (caseRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `Case ${caseId} 已处于关闭状态。`, {
        reason: 'case_already_closed',
      });
    }

    const activeRuns = db
      .prepare(
        `SELECT id FROM runs WHERE case_id = ? AND status IN ('starting', 'running', 'stopping')`,
      )
      .all(caseId) as Array<{ id: string }>;
    if (activeRuns.length > 0) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `Case ${caseId} 仍有活跃运行未结束，禁止直接关闭；请先停止。`,
        {
          reason: 'case_has_active_runs',
          details: { conflictingRunIds: activeRuns.map((r) => r.id) },
        },
      );
    }

    const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, caseId);
    if (unresolvedRunIds.length > 0) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `Case ${caseId} 存在未释放的 unknown 运行占位，必须先显式 release。`,
        {
          reason: 'unresolved_unknown_runs',
          details: { unresolvedRunIds },
        },
      );
    }

    const reason = input.reason?.trim() || 'manual_close';
    const nextRevision = caseRow.revision + 1;
    const exitFact = buildExitFact({
      exitClass: 'interrupted',
      reason,
    });

    db.prepare(
      `UPDATE cases
       SET state = 'closed', reason = ?, revision = ?, updated_at = ?, closed_at = ?
       WHERE id = ?`,
    ).run(reason, nextRevision, now, now, caseId);

    db.prepare(
      `UPDATE workspaces
       SET owner_case_id = NULL, updated_at = ?
       WHERE owner_case_id = ? AND writer_run_id IS NULL`,
    ).run(now, caseId);

    const waitId = `${caseId}.s${caseRow.segment}`;
    const receipt = {
      accepted: true as const,
      requestId,
      caseId,
      state: 'closed' as const,
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      reason,
      exitFact,
    };
    const payload = {
      action: 'close',
      canonicalIntent: intentStr,
      reason,
      exitFact,
    };

    db.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    ).run(caseId, caseRow.segment, requestId, JSON.stringify(payload), JSON.stringify(receipt), now);

    return {
      accepted: true,
      requestId,
      caseId,
      state: 'closed',
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      replayed: false,
    };
  });
}
