// packages/store/src/writes-control.ts — 两事务 stop 预占/定稿与显式 releaseRun

import {
  ContractError,
  ERROR_CODES,
  canonicalIntent,
  isActiveRunStatus,
  type CaseState,
} from '@ovsr/protocol';
import {
  mergePatchObject,
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import { queryUnresolvedUnknownRunIds } from './writes-primitives.ts';
import { buildWorkerCandidateCaseIds, loadV6WorkerRowInTx } from './writes-worker.ts';

export interface ReserveStopInput {
  readonly requestId: string;
  readonly runId?: string;
  readonly caseId?: string;
  readonly workerId?: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
  readonly now?: string;
}

export interface ReserveStopResult {
  readonly replayed: boolean;
  readonly pending: boolean;
  readonly postId: number;
  readonly caseId: string;
  readonly workerId?: string;
  readonly targetRunIds: readonly string[];
  readonly targetCaseIdsByRunId?: Readonly<Record<string, string>>;
  readonly revision: number;
  readonly receipt: Readonly<Record<string, unknown>>;
}

export interface FinalizeStopInput {
  readonly postId: number;
  readonly requestId: string;
  readonly receipt: Readonly<Record<string, unknown>>;
}

export interface ReleaseRunInput {
  readonly requestId: string;
  readonly runId: string;
  readonly caseId?: string;
  readonly workspaceId?: string;
  readonly expectedRevision?: number;
  readonly confirmedStopped?: boolean;
  readonly note?: string;
  readonly reason?: string;
  readonly now?: string;
}

export interface ReleaseRunResult {
  readonly accepted: true;
  readonly requestId: string;
  readonly caseId: string;
  readonly action: 'release';
  readonly state: CaseState;
  readonly segment: number;
  readonly waitId: string;
  readonly runId: string;
  readonly releasedRunId: string;
  readonly releasedWorkspaceWrite: boolean;
  readonly revision: number;
  readonly releasedAt: string;
  readonly unresolvedRunIds: readonly string[];
  readonly replayed: boolean;
}

/** 两事务 stop 协议第一事务：预占 pending: true 控制帖防重入抢号；已定稿则重放原回执。 */
export function reserveStopControlTx(
  db: SqliteDatabaseLike,
  input: ReserveStopInput,
): ReserveStopResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const now = input.now ?? new Date().toISOString();
  if (!input.runId && !input.caseId && !input.workerId) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'stop 必须指定 runId、workerId 或 caseId。');
  }
  if (input.workerId && (input.runId || input.caseId)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'stop 的 workerId 与 runId/caseId 互斥，请仅指定一个停机目标。',
      { reason: 'conflicting_stop_targets' },
    );
  }

  const intentStr = canonicalIntent({
    action: 'stop',
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.caseId ? { caseId: input.caseId } : {}),
    ...(input.workerId ? { workerId: input.workerId } : {}),
  });

  return runImmediateTransaction(db, () => {
    const existing = db
      .prepare(`SELECT id, case_id, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as
      | { id: number; case_id: string; payload_json: string; receipt_json: string }
      | undefined;

    if (existing) {
      const payload = parseJsonObject(existing.payload_json);
      if (payload['action'] !== 'stop' || payload['canonicalIntent'] !== intentStr) {
        throw new ContractError(
          ERROR_CODES.REQUEST_CONFLICT,
          `request_id=${requestId} 已存在但 stop 意图不一致。`,
        );
      }
      const receipt = parseJsonObject(existing.receipt_json);
      const rawMap = receipt['targetCaseIdsByRunId'];
      const targetCaseIdsByRunId =
        rawMap && typeof rawMap === 'object' && !Array.isArray(rawMap)
          ? (rawMap as Readonly<Record<string, string>>)
          : undefined;
      return {
        replayed: true,
        pending: receipt['pending'] === true,
        postId: existing.id,
        caseId: existing.case_id,
        ...(typeof receipt['workerId'] === 'string' ? { workerId: receipt['workerId'] } : {}),
        targetRunIds: Array.isArray(receipt['targetRunIds'])
          ? (receipt['targetRunIds'] as string[])
          : [],
        ...(targetCaseIdsByRunId ? { targetCaseIdsByRunId } : {}),
        revision: Number(receipt['revision'] ?? 1),
        receipt,
      };
    }

    let caseId: string;
    let targetRunIds: string[];
    let targetCaseIdsByRunId: Record<string, string> | undefined;

    if (input.workerId) {
      const workerRow = loadV6WorkerRowInTx(db, input.workerId);
      const candidateCaseIds = buildWorkerCandidateCaseIds(input.workerId, workerRow.v6);
      const placeholders = candidateCaseIds.map(() => '?').join(', ');
      const activeRuns = db
        .prepare(
          `SELECT id, case_id FROM runs
           WHERE case_id IN (${placeholders})
             AND status IN ('starting', 'running', 'stopping')
             AND (case_id = ? OR json_extract(execution_json, '$.workerInstanceId') = ?)
           ORDER BY created_at ASC, id ASC`,
        )
        .all(...candidateCaseIds, input.workerId, input.workerId) as Array<{
        id: string;
        case_id: string;
      }>;
      caseId = input.workerId;
      targetRunIds = activeRuns.map((r) => r.id);
      targetCaseIdsByRunId = {};
      for (const r of activeRuns) {
        targetCaseIdsByRunId[r.id] = r.case_id;
      }
    } else if (input.runId) {
      const runRow = db
        .prepare(`SELECT id, case_id FROM runs WHERE id = ?`)
        .get(input.runId) as { id: string; case_id: string } | undefined;
      if (!runRow) {
        throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${input.runId}`);
      }
      if (input.caseId && runRow.case_id !== input.caseId) {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `运行 ${input.runId} 不属于 Case ${input.caseId}。`,
        );
      }
      caseId = runRow.case_id;
      targetRunIds = [runRow.id];
    } else {
      caseId = input.caseId!;
      const activeRuns = db
        .prepare(
          `SELECT id FROM runs WHERE case_id = ? AND status IN ('starting', 'running', 'stopping') ORDER BY created_at ASC, id ASC`,
        )
        .all(caseId) as Array<{ id: string }>;
      targetRunIds = activeRuns.map((r) => r.id);
    }

    const caseRow = db
      .prepare(`SELECT id, segment, revision FROM cases WHERE id = ?`)
      .get(caseId) as { id: string; segment: number; revision: number } | undefined;

    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${caseId}`);
    }
    if (
      input.expectedRevision !== undefined &&
      caseRow.revision !== input.expectedRevision
    ) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `expectedRevision 不匹配：期望 ${input.expectedRevision}，当前 ${caseRow.revision}。`,
        {
          reason: 'revision_mismatch',
          details: { expectedRevision: input.expectedRevision, actualRevision: caseRow.revision },
        },
      );
    }

    const payload = {
      action: 'stop',
      canonicalIntent: intentStr,
      ...(input.workerId ? { workerId: input.workerId } : {}),
      targetRunIds,
      ...(targetCaseIdsByRunId ? { targetCaseIdsByRunId } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
    };
    const pendingReceipt = {
      pending: true,
      accepted: true,
      requestId,
      caseId,
      ...(input.workerId ? { workerId: input.workerId } : {}),
      targetRunIds,
      ...(targetCaseIdsByRunId ? { targetCaseIdsByRunId } : {}),
      revision: caseRow.revision,
    };

    const insertRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
      )
      .run(
        caseId,
        caseRow.segment,
        requestId,
        JSON.stringify(payload),
        JSON.stringify(pendingReceipt),
        now,
      );

    return {
      replayed: false,
      pending: true,
      postId: Number(insertRes.lastInsertRowid),
      caseId,
      ...(input.workerId ? { workerId: input.workerId } : {}),
      targetRunIds,
      ...(targetCaseIdsByRunId ? { targetCaseIdsByRunId } : {}),
      revision: caseRow.revision,
      receipt: pendingReceipt,
    };
  });
}

/** 两事务 stop 协议第二事务：核验目标帖为 stop；非 pending 时幂等返回原定稿回执不覆写，否则原地定稿并删除 pending 标记。 */
export function finalizeStopControlTx(
  db: SqliteDatabaseLike,
  input: FinalizeStopInput,
): Readonly<Record<string, unknown>> {
  return runImmediateTransaction(db, () => {
    const existing = db
      .prepare(
        `SELECT id, request_id, payload_json, receipt_json FROM posts WHERE id = ? AND kind = 'control'`,
      )
      .get(input.postId) as
      | { id: number; request_id: string; payload_json: string; receipt_json: string }
      | undefined;

    if (!existing || existing.request_id !== input.requestId) {
      throw new ContractError(
        ERROR_CODES.NOT_FOUND,
        `找不到匹配的 stop 控制帖：postId=${input.postId}, requestId=${input.requestId}`,
      );
    }

    const payload = parseJsonObject(existing.payload_json);
    if (payload['action'] !== 'stop') {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `目标控制帖并非 stop 动作：postId=${input.postId}, action=${String(payload['action'])}`,
      );
    }

    const baseReceipt = parseJsonObject(existing.receipt_json);
    if (baseReceipt['pending'] !== true) {
      return baseReceipt;
    }

    const merged = mergePatchObject(baseReceipt, input.receipt);
    const finalized: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(merged)) {
      if (k === 'pending') continue;
      finalized[k] = v;
    }

    db.prepare(`UPDATE posts SET receipt_json = ? WHERE id = ?`).run(
      JSON.stringify(finalized),
      existing.id,
    );

    return finalized;
  });
}

/**
 * 显式释放（action='release'）：
 * - 先重放 requestId（不符抛 REQUEST_CONFLICT）；
 * - confirmedStopped 可省略，仅显式 false 报 INVALID_INPUT；
 * - 核对 expectedRevision 与 Run 归属；仍在途报 STALE_CONTROL；
 * - 清理匹配 writer_run_id（闭案补清空闲 owner_case_id）、设 released_at、记 binding.explicitRelease、revision+1、写 control(release)。
 */
export function releaseRunTx(
  db: SqliteDatabaseLike,
  input: ReleaseRunInput,
): ReleaseRunResult {
  const requestId = requireNonEmptyString(input.requestId, 'requestId');
  const runId = requireNonEmptyString(input.runId, 'runId');
  const now = input.now ?? new Date().toISOString();

  const intentStr = canonicalIntent({
    action: 'release',
    runId,
    ...(input.caseId ? { caseId: input.caseId } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
  });

  return runImmediateTransaction(db, () => {
    const existing = db
      .prepare(`SELECT id, case_id, segment, payload_json, receipt_json FROM posts WHERE request_id = ?`)
      .get(requestId) as
      | { id: number; case_id: string; segment: number; payload_json: string; receipt_json: string }
      | undefined;

    if (existing) {
      const payload = parseJsonObject(existing.payload_json);
      if (payload['action'] !== 'release' || payload['canonicalIntent'] !== intentStr) {
        throw new ContractError(
          ERROR_CODES.REQUEST_CONFLICT,
          `request_id=${requestId} 已存在但 release 意图不一致。`,
        );
      }
      const receipt = parseJsonObject(existing.receipt_json);
      const rid = String(receipt['runId'] ?? runId);
      const cid = String(receipt['caseId'] ?? existing.case_id);
      const seg = Number(receipt['segment'] ?? existing.segment ?? 1);
      let stateVal = receipt['state'] as CaseState | undefined;
      if (!stateVal) {
        const curCase = db.prepare(`SELECT state FROM cases WHERE id = ?`).get(cid) as { state: CaseState } | undefined;
        stateVal = curCase?.state ?? 'waiting';
      }
      return {
        accepted: true,
        requestId,
        caseId: cid,
        action: 'release',
        state: stateVal,
        segment: seg,
        waitId: String(receipt['waitId'] ?? `${cid}.s${seg}`),
        runId: rid,
        releasedRunId: String(receipt['releasedRunId'] ?? rid),
        releasedWorkspaceWrite: receipt['releasedWorkspaceWrite'] === true,
        revision: Number(receipt['revision'] ?? 1),
        releasedAt: String(receipt['releasedAt'] ?? now),
        unresolvedRunIds: Array.isArray(receipt['unresolvedRunIds'])
          ? (receipt['unresolvedRunIds'] as string[])
          : [],
        replayed: true,
      };
    }

    if (input.confirmedStopped === false) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        'confirmedStopped 显式为 false，拒绝释放未知运行占位。',
        { reason: 'confirmed_stopped_false' },
      );
    }

    const run = db
      .prepare(
        `SELECT id, case_id, status, workspace_id, binding_json, released_at
         FROM runs WHERE id = ?`,
      )
      .get(runId) as
      | {
          id: string;
          case_id: string;
          status: string;
          workspace_id: string | null;
          binding_json: string;
          released_at: string | null;
        }
      | undefined;

    if (!run) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${runId}`);
    }
    if (input.caseId !== undefined && run.case_id !== input.caseId) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `运行 ${runId} 归属 Case ${run.case_id}，与传入 caseId=${input.caseId} 不匹配。`,
      );
    }
    if (input.workspaceId !== undefined && run.workspace_id !== input.workspaceId) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `运行 ${runId} 归属工作区 ${String(run.workspace_id)}，与传入 workspaceId=${input.workspaceId} 不匹配。`,
        { reason: 'workspace_mismatch' },
      );
    }

    const caseRow = db
      .prepare(`SELECT id, state, segment, revision FROM cases WHERE id = ?`)
      .get(run.case_id) as
      | { id: string; state: CaseState; segment: number; revision: number }
      | undefined;

    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到所属 Case：${run.case_id}`);
    }
    if (
      input.expectedRevision !== undefined &&
      caseRow.revision !== input.expectedRevision
    ) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `expectedRevision 不匹配：期望 ${input.expectedRevision}，当前 ${caseRow.revision}。`,
        {
          reason: 'revision_mismatch',
          details: { expectedRevision: input.expectedRevision, actualRevision: caseRow.revision },
        },
      );
    }
    if (isActiveRunStatus(run.status)) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `运行 ${runId} 仍在途（status=${run.status}），禁止直接 release；请先执行 stop。`,
        { reason: 'run_still_active' },
      );
    }

    const effectiveReleasedAt = run.released_at ?? now;
    const mergedBinding = mergePatchObject(parseJsonObject(run.binding_json), {
      explicitRelease: {
        requestId,
        releasedAt: effectiveReleasedAt,
        reason: input.reason ?? 'explicit_release',
        ...(input.note ? { note: input.note } : {}),
      },
    });

    db.prepare(
      `UPDATE runs
       SET released_at = ?,
           binding_json = ?,
           updated_at = ?
       WHERE id = ?`,
    ).run(effectiveReleasedAt, JSON.stringify(mergedBinding), now, run.id);

    const wsReleaseRes = db
      .prepare(
        `UPDATE workspaces
         SET writer_run_id = NULL, updated_at = ?
         WHERE writer_run_id = ?`,
      )
      .run(now, run.id);
    const releasedWorkspaceWrite = Number(wsReleaseRes.changes) > 0;

    if (caseRow.state === 'closed') {
      db.prepare(
        `UPDATE workspaces
         SET owner_case_id = NULL, updated_at = ?
         WHERE owner_case_id = ? AND writer_run_id IS NULL`,
      ).run(now, caseRow.id);
    }

    const nextRevision = caseRow.revision + 1;
    db.prepare(`UPDATE cases SET revision = ?, updated_at = ? WHERE id = ?`).run(
      nextRevision,
      now,
      caseRow.id,
    );

    const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, caseRow.id);
    const receipt = {
      accepted: true as const,
      requestId,
      caseId: caseRow.id,
      action: 'release' as const,
      state: caseRow.state,
      segment: caseRow.segment,
      waitId: `${caseRow.id}.s${caseRow.segment}`,
      runId: run.id,
      releasedRunId: run.id,
      releasedWorkspaceWrite,
      revision: nextRevision,
      releasedAt: effectiveReleasedAt,
      unresolvedRunIds,
    };

    const payload = {
      action: 'release',
      canonicalIntent: intentStr,
      runId: run.id,
      ...(input.reason ? { reason: input.reason } : {}),
    };

    db.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    ).run(
      caseRow.id,
      caseRow.segment,
      requestId,
      JSON.stringify(payload),
      JSON.stringify(receipt),
      now,
    );

    return {
      ...receipt,
      replayed: false,
    };
  });
}
