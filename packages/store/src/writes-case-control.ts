// packages/store/src/writes-case-control.ts — Case 级 close 控制写路径（单事务 BEGIN IMMEDIATE）

import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  canonicalIntent,
  classifyExitReason,
  isActiveRunStatus,
  isV6WorkerCaseConfig,
  normalizeExitReasonToken,
  type CaseState,
  type CaseTemplate,
  type StoreCaseControlPortResult,
} from '@ovsr/protocol';
import {
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import { resolveLatestCaseTurnStage } from './writes-resume-context.ts';
import { releaseAllRoomWorkerLeasesInTx } from './writes-worker.ts';

export interface CloseCaseInput {
  readonly requestId: string;
  readonly caseId: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
  readonly summary?: string;
  readonly now?: string;
}

function replayCaseCloseIfExists(
  db: SqliteDatabaseLike,
  requestId: string,
  expectedIntent: string,
): (StoreCaseControlPortResult & { readonly currentV?: number }) | null {
  const existing = db
    .prepare(`SELECT id, case_id, segment, payload_json, receipt_json FROM posts WHERE request_id = ?`)
    .get(requestId) as
    | { id: number; case_id: string; segment: number; payload_json: string; receipt_json: string }
    | undefined;
  if (!existing) return null;

  const payload = parseJsonObject(existing.payload_json);
  if (payload['action'] !== 'close' || payload['canonicalIntent'] !== expectedIntent) {
    throw new ContractError(
      ERROR_CODES.REQUEST_CONFLICT,
      `request_id=${requestId} 已存在但 close 意图不一致。`,
      { reason: 'idempotency_mismatch', details: { requestId, existingCaseId: existing.case_id } },
    );
  }
  const receipt = parseJsonObject(existing.receipt_json);
  const seg = Number(receipt['segment'] ?? existing.segment);
  const currentV = typeof receipt['currentV'] === 'number' ? receipt['currentV'] : undefined;
  return {
    accepted: true,
    requestId,
    caseId: String(receipt['caseId'] ?? existing.case_id),
    action: 'close',
    state: (receipt['state'] as CaseState | undefined) ?? 'closed',
    revision: Number(receipt['revision'] ?? 1),
    segment: seg,
    waitId: String(receipt['waitId'] ?? `${existing.case_id}.s${seg}`),
    ...(currentV !== undefined ? { currentV } : {}),
    replayed: true,
  };
}

/** 单事务关闭 Case（全房统一零 released_at IS NULL 核查、归还借入持久 Worker 租约、清空闲 owner_case_id，兼容 V6 Room 与历史 V5 Case）。 */
export function closeCaseTx(
  db: SqliteDatabaseLike,
  input: CloseCaseInput,
): StoreCaseControlPortResult & {
  readonly currentV?: number;
} {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const caseId = requireNonEmptyString(input.caseId, 'caseId');
  const now = input.now ?? new Date().toISOString();
  const intentStr = canonicalIntent({
    action: 'close',
    caseId,
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
  });

  return runImmediateTransaction(db, () => {
    const replayed = replayCaseCloseIfExists(db, requestId, intentStr);
    if (replayed) return replayed;

    const caseRow = db
      .prepare(`SELECT id, template, config_json, state, segment, revision, current_v FROM cases WHERE id = ?`)
      .get(caseId) as { id: string; template: CaseTemplate; config_json: string; state: CaseState; segment: number; revision: number; current_v: number } | undefined;
    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
    }
    const caseConfig = parseJsonObject(caseRow.config_json);
    const rawV6 = caseConfig['v6'];
    const isV6Worker =
      isV6WorkerCaseConfig(caseConfig) ||
      (rawV6 !== null &&
        typeof rawV6 === 'object' &&
        !Array.isArray(rawV6) &&
        (rawV6 as Record<string, unknown>)['kind'] === 'worker');
    if (isV6Worker) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `目标 ${caseId} 为 V6 Worker 实例，请改用 retire（retireWorkerTx）执行退役，禁止调用 closeCase。`,
        { reason: 'use_retire_for_worker', details: { workerId: caseId } },
      );
    }
    if (input.expectedRevision !== undefined && caseRow.revision !== input.expectedRevision) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `expectedRevision 不匹配：期望 ${input.expectedRevision}，当前 ${caseRow.revision}。`,
        {
          reason: 'revision_mismatch',
          details: { expectedRevision: input.expectedRevision, actualRevision: caseRow.revision },
        },
      );
    }
    if (caseRow.state === 'closed') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `Case ${caseId} 已处于关闭状态。`, {
        reason: 'case_already_closed',
      });
    }

    // 全房统一物理占用核查（彻底封堵 case-78df606f：覆盖在途与未释放 unknown 及历史异常未释放孤儿）
    const unreleasedRuns = db
      .prepare(
        `SELECT id, status, member_id
         FROM runs
         WHERE case_id = ? AND released_at IS NULL
         ORDER BY created_at ASC, id ASC`,
      )
      .all(caseId) as Array<{ id: string; status: string; member_id: string }>;

    if (unreleasedRuns.length > 0) {
      const activeRunIds = unreleasedRuns
        .filter((r) => isActiveRunStatus(r.status))
        .map((r) => r.id);
      const unresolvedRunIds = unreleasedRuns
        .filter((r) => !isActiveRunStatus(r.status))
        .map((r) => r.id);
      if (activeRunIds.length > 0) {
        throw new ContractError(
          ERROR_CODES.BUSY,
          `Case ${caseId} 仍有活跃运行未结束，禁止直接关闭；请先停止并等待停稳。`,
          {
            reason: 'case_has_active_runs',
            details: {
              reason: 'case_has_active_runs',
              conflictingRunIds: activeRunIds,
              next: 'wait',
              ...(unresolvedRunIds.length > 0 ? { unresolvedRunIds } : {}),
            },
          },
        );
      }
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `Case ${caseId} 存在未释放的运行占位（unknown 或遗留未释放行），必须先显式 release。`,
        {
          reason: 'unresolved_runs',
          details: {
            reason: 'unresolved_runs',
            unresolvedRunIds,
            next: 'release',
          },
        },
      );
    }

    const nextCurrentV = caseRow.current_v;
    const reason = normalizeExitReasonToken(input.reason ?? 'manual_close', 'manual_close');
    const nextRevision = caseRow.revision + 1;
    const exitClass = classifyExitReason(reason, true);
    const realTurn = resolveLatestCaseTurnStage(
      db,
      caseId,
      caseRow.segment,
      caseRow.template,
      parseJsonObject(caseRow.config_json),
    );
    const protocolExit = buildProtocolExitFact({
      class: exitClass,
      reason,
      anchor: {
        stage: realTurn.stage,
        ...(realTurn.cycle !== undefined ? { cycle: realTurn.cycle } : {}),
      },
    });

    db.prepare(
      `UPDATE cases
       SET state = 'closed', reason = ?, revision = ?, current_v = ?, updated_at = ?, closed_at = ?
       WHERE id = ?`,
    ).run(reason, nextRevision, nextCurrentV, now, now, caseId);

    // 原子归还本房全部借入持久 Worker 的 0..1 租约（不删除其 AGY 目录，保留 participatedCaseIds）
    releaseAllRoomWorkerLeasesInTx(db, caseId, now);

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
      action: 'close' as const,
      state: 'closed' as const,
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      reason,
      exit: protocolExit,
      currentV: nextCurrentV,
      ...(input.summary ? { summary: input.summary } : {}),
    };
    const payload = {
      action: 'close',
      canonicalIntent: intentStr,
      reason,
      exit: protocolExit,
      ...(input.summary ? { summary: input.summary } : {}),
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
      action: 'close',
      state: 'closed',
      revision: nextRevision,
      segment: caseRow.segment,
      waitId,
      currentV: nextCurrentV,
      replayed: false,
    };
  });
}
