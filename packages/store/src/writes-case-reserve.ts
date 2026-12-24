// packages/store/src/writes-case-reserve.ts — 恢复预留、交接后继预留与轮内 peer-ask 单事务写路径

import crypto from 'node:crypto';
import {
  ContractError, ERROR_CODES, buildProtocolExitFact, isActiveRunStatus,
  type CaseTemplate, type ProtocolExitFact, type ProtocolTurnContext,
  type RunAccess, type TurnStage, type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { parseJsonArray, parseJsonObject, runImmediateTransaction, type SqliteDatabaseLike } from './db-types.ts';
import { consumeReturnHold, parseReturnHolds, serializeReturnHolds } from './return-holds.ts';
import { checkSessionAndMemoryConflicts, normalizeMemoryResourceKey, normalizeSessionResourceKey } from './session-keys.ts';
import { buildBlindVisibilityContext } from './visibility.ts';
import { assertWriteLockAvailable } from './writes-case-multi.ts';
import { queryUnresolvedUnknownRunIds } from './writes-settle.ts';

export interface ReserveRunSpec {
  readonly runId?: string;
  readonly memberId: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly workspaceId?: string | null;
  readonly sessionKey?: string | null;
  readonly pendingThreadId?: string | null;
  readonly memoryKey?: string | null;
  readonly inputPayload?: Readonly<Record<string, unknown>>;
  readonly executionSnapshot?: Readonly<Record<string, unknown>>;
  readonly initialBinding?: Readonly<Record<string, unknown>>;
  readonly turnContext?: ProtocolTurnContext;
}

export interface ReserveCaseRunsInput {
  readonly caseId: string;
  readonly segment: number;
  readonly instanceId: string;
  readonly kind: 'resume' | 'handover';
  readonly stage: TurnStage;
  readonly cycle?: number;
  readonly triggerPost?: {
    readonly kind: 'question' | 'note';
    readonly fromMember?: string | null;
    readonly toMembers?: readonly string[] | null;
    readonly refPostId?: number | null;
    readonly sourceRunId?: string | null;
    readonly payload: Readonly<Record<string, unknown>>;
  };
  readonly existingTriggerPostId?: number;
  readonly setCurrentQ?: boolean;
  readonly independentReview?: boolean;
  readonly consumeReturnHoldAskPostId?: number;
  readonly requirePredecessorSettledRunId?: string;
  readonly runs: readonly ReserveRunSpec[];
  readonly now?: string;
}

export interface ReserveCaseRunsResult {
  readonly ok: boolean;
  readonly caseState: string;
  readonly revision: number;
  readonly remainingRuns: number;
  readonly currentQ: number;
  readonly triggerPostId: number | null;
  readonly reservedRunIds: readonly string[];
  readonly exitFact: ProtocolExitFact | null;
}

export interface ReserveInlinePeerAskInput {
  readonly childRunId?: string;
  readonly caseId: string;
  readonly segment: number;
  readonly parentRunId: string;
  readonly parentMemberId: string;
  readonly instanceId: string;
  readonly toMemberId: string;
  readonly toAdapter: string;
  readonly workspaceId: string | null;
  readonly question: string;
  readonly refs?: readonly string[];
  readonly inlineSeq: number;
  readonly parentStage: TurnStage;
  readonly parentCycle?: number;
  readonly sessionKey?: string | null;
  readonly memoryKey?: string | null;
  readonly now?: string;
}

export interface ReserveInlinePeerAskResult {
  readonly askPostId: number;
  readonly childRunId: string;
  readonly remainingRuns: number;
}

export function normalizeOptionalKey(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isRecoverableReservationError(
  err: unknown,
): { readonly recoverable: boolean; readonly reason: string; readonly isBudget: boolean } {
  if (!(err instanceof ContractError)) {
    return { recoverable: false, reason: 'unexpected_error', isBudget: false };
  }
  if (err.code === ERROR_CODES.BUSY) {
    return { recoverable: true, reason: err.reason ?? 'workspace_busy', isBudget: false };
  }
  if (err.code === ERROR_CODES.REQUEST_CONFLICT) {
    return { recoverable: true, reason: err.reason ?? 'request_conflict', isBudget: false };
  }
  if (err.code === ERROR_CODES.INVALID_INPUT) {
    const r = err.reason ?? (typeof err.details?.['reason'] === 'string' ? err.details['reason'] : '');
    if (r === 'budget_exhausted' || r === 'return_hold_insufficient') {
      return { recoverable: true, reason: r, isBudget: true };
    }
  }
  return { recoverable: false, reason: err.reason ?? err.code, isBudget: false };
}

export function resolveRunStageFromInput(
  inputJson: string,
  template: CaseTemplate,
  purpose: string,
): { readonly stage: TurnStage; readonly cycle?: number } {
  const parsed = parseJsonObject(inputJson);
  const tc = parsed['turnContext'] as Record<string, unknown> | undefined;
  const cycle =
    typeof tc?.['cycle'] === 'number' && Number.isSafeInteger(tc['cycle']) ? tc['cycle'] : undefined;
  if (typeof tc?.['stage'] === 'string') {
    return { stage: tc['stage'] as TurnStage, ...(cycle !== undefined ? { cycle } : {}) };
  }
  if (template === 'consult') return { stage: 'consult' };
  if (template === 'salon') return { stage: 'salon_turn' };
  if (template === 'review_loop') {
    return { stage: purpose === 'review' ? 'review' : purpose === 'rework' ? 'rework' : 'implement' };
  }
  return { stage: 'single' };
}

export function loadWorkspaceProbeById(
  db: SqliteDatabaseLike,
  wsId: string,
): WorkspaceProbeResult | null {
  const row = db
    .prepare(`SELECT checkout_key, checkout_root, repo_key, lifecycle_json FROM workspaces WHERE id = ?`)
    .get(wsId) as
    | { checkout_key: string; checkout_root: string; repo_key: string; lifecycle_json: string }
    | undefined;
  if (!row) return null;
  const lc = parseJsonObject(row.lifecycle_json);
  return {
    cwd: row.checkout_root,
    checkoutRoot: row.checkout_root,
    checkoutKey: row.checkout_key,
    repoKey: row.repo_key,
    cwdRel: '.',
    gitState: (lc['gitState'] as WorkspaceProbeResult['gitState']) ?? 'git',
    ...(typeof lc['gitProbeAnchor'] === 'string' ? { gitProbeAnchor: lc['gitProbeAnchor'] } : {}),
  };
}

export function hasActiveSiblingsInNonBlindConsult(
  db: SqliteDatabaseLike,
  caseRow: {
    readonly id: string;
    readonly template: CaseTemplate;
    readonly segment: number;
    readonly current_q?: number;
    readonly config_json: string;
  },
  excludeRunId: string,
): boolean {
  if (caseRow.template !== 'consult') return false;
  let isCurrentBlind: boolean;
  const curQRow =
    caseRow.current_q && caseRow.current_q > 0
      ? (db.prepare(`SELECT payload_json FROM posts WHERE id = ? AND case_id = ?`).get(caseRow.current_q, caseRow.id) as
          | { payload_json: string }
          | undefined)
      : undefined;
  const curQPayload = curQRow ? parseJsonObject(curQRow.payload_json) : null;
  if (curQPayload && typeof curQPayload['independentReview'] === 'boolean') {
    isCurrentBlind = curQPayload['independentReview'] === true;
  } else {
    isCurrentBlind = parseJsonObject(caseRow.config_json)['independentReview'] === true;
  }
  if (isCurrentBlind) return false;
  const rows = db
    .prepare(
      `SELECT input_json FROM runs
       WHERE case_id = ? AND segment = ? AND id != ? AND status IN ('starting', 'running', 'stopping')`,
    )
    .all(caseRow.id, caseRow.segment, excludeRunId) as Array<{ input_json: string }>;
  return rows.some((r) => parseJsonObject(r.input_json)['inlinePeerAsk'] !== true);
}

export interface DeferredPeerFailureEntry {
  readonly segment: number;
  readonly solicitPostId: number;
  readonly reason: string;
  readonly askerMemberIds?: readonly string[];
  readonly questionPostIds?: readonly number[];
  readonly sourceRunId?: string;
}

export function recordDeferredPeerFailure(
  db: SqliteDatabaseLike,
  caseId: string,
  configJson: string,
  reason: string,
  now: string,
  scope?: Omit<DeferredPeerFailureEntry, 'reason'>,
): void {
  const cfg = parseJsonObject(configJson);
  const existing = Array.isArray(cfg['peerActionFailures']) ? [...(cfg['peerActionFailures'] as unknown[])] : [];
  existing.push(
    scope
      ? {
          segment: scope.segment,
          solicitPostId: scope.solicitPostId,
          reason,
          ...(scope.askerMemberIds?.length ? { askerMemberIds: [...scope.askerMemberIds] } : {}),
          ...(scope.questionPostIds?.length ? { questionPostIds: [...scope.questionPostIds] } : {}),
          ...(scope.sourceRunId ? { sourceRunId: scope.sourceRunId } : {}),
        }
      : reason,
  );
  db.prepare(`UPDATE cases SET config_json = ?, updated_at = ? WHERE id = ?`).run(
    JSON.stringify({ ...cfg, peerActionFailures: existing }),
    now,
    caseId,
  );
}

export interface CaseRowForReserve {
  readonly id: string;
  readonly template: CaseTemplate;
  readonly state: string;
  readonly revision: number;
  readonly segment: number;
  readonly remaining_runs: number;
  readonly return_holds_json: string;
  readonly config_json: string;
  readonly members_json: string;
  readonly current_q: number;
}

function resolveFrozenMemberSnapshotJson(
  configJson: string | undefined,
  memberId: string,
  explicit?: Readonly<Record<string, unknown>>,
): string {
  if (explicit) return JSON.stringify(explicit);
  const snaps = parseJsonObject(configJson)['memberExecutionSnapshots'];
  if (snaps && typeof snaps === 'object' && !Array.isArray(snaps)) {
    const found = (snaps as Record<string, unknown>)[memberId];
    if (found && typeof found === 'object') return JSON.stringify(found);
  }
  return '{}';
}

/** 在调用方既有事务内执行后继 Runs 预留（不吞错，供单事务 resumeCaseTx 与 SAVEPOINT reserveCaseRunsTx 复用）。 */
export function reserveCaseRunsInCurrentTx(
  db: SqliteDatabaseLike,
  caseRow: CaseRowForReserve,
  input: ReserveCaseRunsInput,
  now: string,
): {
  readonly triggerPostId: number | null;
  readonly reservedRunIds: readonly string[];
  readonly nextRemaining: number;
  readonly nextQ: number;
} {
  const visBefore = buildBlindVisibilityContext(db, caseRow.id);
  const bbBefore = visBefore.blockingBlind;
  if (input.kind === 'handover' && bbBefore.blocked) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在阻断盲审，禁止执行 handover。', {
      reason: 'blind_review_pending',
    });
  }

  let triggerPostId: number | null = input.existingTriggerPostId ?? null;
  const reservedRunIds: string[] = [];
  let spRemaining = caseRow.remaining_runs;
  let spHolds = parseReturnHolds(caseRow.return_holds_json);
  let nextQ = caseRow.current_q;

  if (input.triggerPost) {
    const tp = input.triggerPost;
    const ins = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
      )
      .run(
        caseRow.id,
        caseRow.segment,
        tp.kind,
        tp.fromMember ?? null,
        tp.toMembers ? JSON.stringify(tp.toMembers) : null,
        tp.refPostId ?? null,
        tp.sourceRunId ?? null,
        JSON.stringify(tp.payload),
        now,
      );
    triggerPostId = Number(ins.lastInsertRowid);
  }

  let reservedForFutureReview = 0;
  if (
    caseRow.template === 'review_loop' &&
    (input.stage === 'implement' || input.stage === 'rework') &&
    input.runs.some((r) => r.access === 'write')
  ) {
    const members = parseJsonArray<{ role?: string; access?: string }>(caseRow.members_json);
    reservedForFutureReview = members.filter(
      (m) => m.role === 'reviewer' && m.access === 'read',
    ).length;
  }

  if (input.consumeReturnHoldAskPostId !== undefined) {
    spHolds = consumeReturnHold(spHolds, input.consumeReturnHoldAskPostId);
    if (reservedForFutureReview > 0 && spRemaining < reservedForFutureReview) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `返航写返工需保留评审额度 ${reservedForFutureReview}，剩余 ${spRemaining}。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted' } },
      );
    }
  } else {
    const directNeed = input.runs.length;
    const totalNeed = directNeed + reservedForFutureReview;
    if (spRemaining < totalNeed) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `预留需 ${directNeed} 并保留评审额度 ${reservedForFutureReview}，剩余 ${spRemaining}。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted' } },
      );
    }
    spRemaining -= directNeed;
  }

  if (input.setCurrentQ && triggerPostId) {
    const currentQFailed = bbBefore.state === 'failed_incomplete' && bbBefore.solicitPostId === caseRow.current_q;
    if (!bbBefore.blocked && (!currentQFailed || input.independentReview === true)) {
      nextQ = triggerPostId;
    }
  }

  const normalizedBatch = input.runs.map((spec) => ({
    adapter: spec.adapter,
    memberId: spec.memberId,
    sessionKey: normalizeSessionResourceKey(spec.sessionKey, spec.adapter),
    pendingThreadId: spec.pendingThreadId ?? null,
    memoryKey: normalizeMemoryResourceKey(spec.memoryKey),
  }));
  checkSessionAndMemoryConflicts(db, normalizedBatch, { currentCaseId: caseRow.id });

  for (let i = 0; i < input.runs.length; i += 1) {
    const spec = input.runs[i]!;
    const newRunId = spec.runId ?? `run-${crypto.randomUUID()}`;
    const sessionKey = normalizedBatch[i]!.sessionKey;
    const memoryKey = normalizedBatch[i]!.memoryKey;
    const wsId = spec.workspaceId ?? null;
    if (spec.access === 'write' && wsId) {
      const wsProbe = loadWorkspaceProbeById(db, wsId);
      if (wsProbe) assertWriteLockAvailable(db, caseRow.id, wsProbe);
      const lockRes = db
        .prepare(
          `UPDATE workspaces SET writer_run_id = ?, owner_case_id = ?, updated_at = ?
           WHERE id = ? AND writer_run_id IS NULL AND (owner_case_id IS NULL OR owner_case_id = ?)`,
        )
        .run(newRunId, caseRow.id, now, wsId, caseRow.id);
      if (Number(lockRes.changes) !== 1) {
        throw new ContractError(ERROR_CODES.BUSY, '工作区写锁竞争失败。', { reason: 'workspace_busy' });
      }
    }
    const runInput = {
      ...(spec.inputPayload ?? {}),
      ...(spec.turnContext
        ? {
            turnContext: {
              ...spec.turnContext,
              ...(input.setCurrentQ && triggerPostId && !spec.turnContext.solicitPostId
                ? { solicitPostId: triggerPostId }
                : {}),
            },
          }
        : {}),
    };
    const initBinding: Record<string, unknown> = {
      ...(spec.initialBinding ?? {}),
      ...(spec.pendingThreadId ? { pendingThreadId: spec.pendingThreadId } : {}),
    };
    const execJson = resolveFrozenMemberSnapshotJson(caseRow.config_json, spec.memberId, spec.executionSnapshot);
    db.prepare(
      `INSERT INTO runs (
         id, case_id, segment, trigger_post_id, member_id, workspace_id,
         adapter, purpose, access, instance_id,
         input_json, execution_json, binding_json,
         session_key, memory_key, turn_id,
         status, reason, send_state, activity_text, result_json,
         created_at, started_at, updated_at, ended_at, released_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'starting', NULL, 'none', NULL, NULL, ?, NULL, ?, NULL, NULL)`,
    ).run(
      newRunId, caseRow.id, caseRow.segment, triggerPostId, spec.memberId, wsId,
      spec.adapter, spec.purpose, spec.access, input.instanceId,
      JSON.stringify(runInput), execJson, JSON.stringify(initBinding), sessionKey, memoryKey, now, now,
    );
    reservedRunIds.push(newRunId);
  }

  db.prepare(
    `UPDATE cases SET remaining_runs = ?, return_holds_json = ?, current_q = ?, updated_at = ? WHERE id = ?`,
  ).run(spRemaining, serializeReturnHolds(spHolds), nextQ, now, caseRow.id);

  return { triggerPostId, reservedRunIds, nextRemaining: spRemaining, nextQ };
}

/**
 * 单事务原子预留 resume 或 handover 后继 Runs（带 SAVEPOINT 局部回滚至 waiting）：
 * - 强校验 Case running / segment / 无未释放 unknown；
 * - handover 额外核验前任 Run 已终态且已释放，且同树复用既有工作区；
 * - review_loop 生产期保留完整评审名册配对预算。
 */
export function reserveCaseRunsTx(
  db: SqliteDatabaseLike,
  input: ReserveCaseRunsInput,
): ReserveCaseRunsResult {
  const now = input.now ?? new Date().toISOString();

  return runImmediateTransaction(db, () => {
    const caseRow = db
      .prepare(
        `SELECT id, template, state, revision, segment, remaining_runs, return_holds_json,
                config_json, members_json, current_q
         FROM cases WHERE id = ?`,
      )
      .get(input.caseId) as (CaseRowForReserve & { readonly config_json: string }) | undefined;

    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${input.caseId}`);
    }
    if (caseRow.state !== 'running' || caseRow.segment !== input.segment) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, 'Case 状态或段号已变化，取消后继预留。', {
        reason: 'stale_advance',
      });
    }

    const unresolved = queryUnresolvedUnknownRunIds(db, caseRow.id);
    if (unresolved.length > 0) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在未释放的 unknown 运行占位，拒绝预留后继。', {
        reason: 'unresolved_runs',
        details: { unresolvedRunIds: unresolved },
      });
    }

    if (input.requirePredecessorSettledRunId) {
      const pred = db
        .prepare(`SELECT status, released_at FROM runs WHERE id = ? AND case_id = ?`)
        .get(input.requirePredecessorSettledRunId, caseRow.id) as
        | { status: string; released_at: string | null }
        | undefined;
      if (!pred || isActiveRunStatus(pred.status) || pred.released_at === null) {
        throw new ContractError(
          ERROR_CODES.STALE_CONTROL,
          `前任运行 ${input.requirePredecessorSettledRunId} 尚未结算并确认释放，拒绝交接。`,
          { reason: 'predecessor_not_settled' },
        );
      }
    }

    let triggerPostId: number | null = null;
    let reservedRunIds: readonly string[] = [];
    let nextRemaining = caseRow.remaining_runs;
    let nextQ = caseRow.current_q;

    db.exec('SAVEPOINT ovsr_reserve_sp;');
    try {
      const res = reserveCaseRunsInCurrentTx(db, caseRow, input, now);
      triggerPostId = res.triggerPostId;
      reservedRunIds = res.reservedRunIds;
      nextRemaining = res.nextRemaining;
      nextQ = res.nextQ;
      db.exec('RELEASE SAVEPOINT ovsr_reserve_sp;');
    } catch (err) {
      const check = isRecoverableReservationError(err);
      if (!check.recoverable) throw err;
      db.exec('ROLLBACK TO SAVEPOINT ovsr_reserve_sp;');
      db.exec('RELEASE SAVEPOINT ovsr_reserve_sp;');
      reservedRunIds = [];

      // 非盲 consult 仍有活跃兄弟 Run 时延迟退出，保留直连失败原因待齐卷汇总
      if (
        input.kind === 'handover' &&
        hasActiveSiblingsInNonBlindConsult(db, caseRow, input.requirePredecessorSettledRunId ?? '')
      ) {
        recordDeferredPeerFailure(db, caseRow.id, caseRow.config_json, check.reason, now, {
          segment: caseRow.segment,
          solicitPostId: caseRow.current_q,
        });
        return {
          ok: false,
          caseState: 'running',
          revision: caseRow.revision,
          remainingRuns: caseRow.remaining_runs,
          currentQ: caseRow.current_q,
          triggerPostId: null,
          reservedRunIds: [],
          exitFact: null,
        };
      }

      const waitFact = buildProtocolExitFact({
        class: check.isBudget ? 'needs_ruling' : 'fault',
        reason: check.reason,
        anchor: {
          stage: input.stage,
          ...(input.cycle !== undefined ? { cycle: input.cycle } : {}),
          ...(input.requirePredecessorSettledRunId
            ? { sourceRunId: input.requirePredecessorSettledRunId }
            : {}),
        },
      });
      const nextRev = caseRow.revision + 1;
      db.prepare(`UPDATE cases SET state = 'waiting', reason = ?, revision = ?, updated_at = ? WHERE id = ?`)
        .run(waitFact.reason, nextRev, now, caseRow.id);
      db.prepare(
        `INSERT INTO posts (case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
         VALUES (?, ?, 'control', ?, ?, ?, ?)`,
      ).run(
        caseRow.id,
        caseRow.segment,
        `sys:reserve-fail:${input.kind}:s${caseRow.segment}:r${nextRev}`,
        JSON.stringify({ action: 'pause', source: `${input.kind}_reserve_failed`, exit: waitFact }),
        JSON.stringify({ caseId: caseRow.id, state: 'waiting', revision: nextRev, exit: waitFact }),
        now,
      );
      return {
        ok: false,
        caseState: 'waiting',
        revision: nextRev,
        remainingRuns: caseRow.remaining_runs,
        currentQ: caseRow.current_q,
        triggerPostId: null,
        reservedRunIds: [],
        exitFact: waitFact,
      };
    }

    return {
      ok: true,
      caseState: 'running',
      revision: caseRow.revision,
      remainingRuns: nextRemaining,
      currentQ: nextQ,
      triggerPostId,
      reservedRunIds,
      exitFact: null,
    };
  });
}

export interface TransitionIdleCaseToWaitingInput {
  readonly caseId: string;
  readonly segment: number;
  readonly exitFact: ProtocolExitFact;
  readonly sourceTag: string;
  readonly now?: string;
}

/** 当 Case 仍处 running 但无在途非轮内 Run 时（如 handover 复核被阻断），原子切回 waiting 防滞留。 */
export function transitionIdleCaseToWaitingTx(
  db: SqliteDatabaseLike,
  input: TransitionIdleCaseToWaitingInput,
): { readonly transitioned: boolean; readonly revision: number } {
  const now = input.now ?? new Date().toISOString();
  return runImmediateTransaction(db, () => {
    const row = db
      .prepare(`SELECT state, segment, revision FROM cases WHERE id = ?`)
      .get(input.caseId) as { state: string; segment: number; revision: number } | undefined;
    if (!row || row.state !== 'running' || row.segment !== input.segment) {
      return { transitioned: false, revision: row?.revision ?? 0 };
    }
    const activeRows = db
      .prepare(
        `SELECT input_json FROM runs
         WHERE case_id = ? AND segment = ? AND status IN ('starting', 'running', 'stopping')`,
      )
      .all(input.caseId, input.segment) as Array<{ input_json: string }>;
    if (activeRows.some((r) => parseJsonObject(r.input_json)['inlinePeerAsk'] !== true)) {
      return { transitioned: false, revision: row.revision };
    }
    const nextRev = row.revision + 1;
    db.prepare(`UPDATE cases SET state = 'waiting', reason = ?, revision = ?, updated_at = ? WHERE id = ?`)
      .run(input.exitFact.reason, nextRev, now, input.caseId);
    db.prepare(
      `INSERT INTO posts (case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
       VALUES (?, ?, 'control', ?, ?, ?, ?)`,
    ).run(
      input.caseId,
      input.segment,
      `sys:${input.sourceTag}:s${input.segment}:r${nextRev}`,
      JSON.stringify({ action: 'pause', source: input.sourceTag, exit: input.exitFact }),
      JSON.stringify({ caseId: input.caseId, state: 'waiting', revision: nextRev, exit: input.exitFact }),
      now,
    );
    return { transitioned: true, revision: nextRev };
  });
}

/**
 * 轮内 peer-ask 原子预留：
 * - 校验 Case running / segment / 父 Run 活跃且未停止 / 无阻断盲审；
 * - 原子写 ask 帖（source_run_id = NULL，payload 携带 parentRunId 与 inlineSeq）及单个只读子 Run；
 * - 仅扣 1 次额度，无 returnHold（review_loop 生产期保留评审名册配对余额）。
 */
export function reserveInlinePeerAskTx(
  db: SqliteDatabaseLike,
  input: ReserveInlinePeerAskInput,
): ReserveInlinePeerAskResult {
  const now = input.now ?? new Date().toISOString();

  return runImmediateTransaction(db, () => {
    const parent = db
      .prepare(`SELECT id, case_id, segment, instance_id, status, access FROM runs WHERE id = ?`)
      .get(input.parentRunId) as
      | { id: string; case_id: string; segment: number; instance_id: string; status: string; access: RunAccess }
      | undefined;

    if (!parent || parent.case_id !== input.caseId) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到父运行：${input.parentRunId}`, {
        reason: 'parent_run_not_found',
      });
    }
    if (parent.instance_id !== input.instanceId) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行归属实例不匹配。', {
        reason: 'instance_mismatch',
      });
    }
    if (parent.status !== 'starting' && parent.status !== 'running') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行已停止或结束，拒绝轮内问询。', {
        reason: 'PARENT_STOPPED',
      });
    }
    if (parent.segment !== input.segment) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '父运行段号已失效。', {
        reason: 'stale_segment',
      });
    }

    const caseRow = db
      .prepare(`SELECT id, template, state, segment, remaining_runs, config_json, members_json FROM cases WHERE id = ?`)
      .get(input.caseId) as
      | {
          id: string;
          template: CaseTemplate;
          state: string;
          segment: number;
          remaining_runs: number;
          config_json: string;
          members_json: string;
        }
      | undefined;
    if (!caseRow || caseRow.state !== 'running' || caseRow.segment !== input.segment) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, 'Case 不处于当前运行段，拒绝轮内问询。', {
        reason: 'PARENT_STOPPED',
      });
    }

    const vis = buildBlindVisibilityContext(db, caseRow.id);
    if (vis.blockingBlind.blocked) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '阻断盲审期间禁止轮内问询。', {
        reason: 'blind_review_pending',
      });
    }

    let reservedForReview = 0;
    if (
      caseRow.template === 'review_loop' &&
      (input.parentStage === 'implement' || input.parentStage === 'rework')
    ) {
      const members = parseJsonArray<{ role?: string; access?: string }>(caseRow.members_json);
      reservedForReview = members.filter((m) => m.role === 'reviewer' && m.access === 'read').length;
    }

    if (caseRow.remaining_runs < 1 + reservedForReview) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `剩余预算不足（需 1 + 保留评审 ${reservedForReview}，剩余 ${caseRow.remaining_runs}）。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted' } },
      );
    }

    const sessionKey = normalizeSessionResourceKey(input.sessionKey, input.toAdapter);
    const memoryKey = normalizeMemoryResourceKey(input.memoryKey);
    checkSessionAndMemoryConflicts(db, [{ adapter: input.toAdapter, sessionKey, memoryKey }], {
      currentCaseId: caseRow.id,
    });

    const askPayload = {
      kind: 'ask',
      inline: true,
      parentRunId: input.parentRunId,
      inlineSeq: input.inlineSeq,
      originAccess: parent.access,
      question: input.question,
      ...(input.refs && input.refs.length > 0 ? { refs: [...input.refs] } : {}),
      stage: input.parentStage,
      ...(input.parentCycle !== undefined ? { cycle: input.parentCycle } : {}),
    };
    const askRes = db
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'question', ?, ?, NULL, NULL, NULL, ?, NULL, ?)`,
      )
      .run(
        caseRow.id,
        caseRow.segment,
        input.parentMemberId,
        JSON.stringify([input.toMemberId]),
        JSON.stringify(askPayload),
        now,
      );
    const askPostId = Number(askRes.lastInsertRowid);

    const childRunId =
      typeof input.childRunId === 'string' && input.childRunId.trim().length > 0
        ? input.childRunId.trim()
        : `run-${crypto.randomUUID()}`;
    const turnContext: ProtocolTurnContext = {
      stage: input.parentStage,
      via: 'ask_reply',
      originRunId: input.parentRunId,
      ...(input.parentCycle !== undefined ? { cycle: input.parentCycle } : {}),
    };
    const isCodexInline = input.toAdapter === 'codex-gpt';
    const childInput = {
      inlinePeerAsk: true,
      parentRunId: input.parentRunId,
      inlineSeq: input.inlineSeq,
      askPostId,
      question: input.question,
      ...(input.refs && input.refs.length > 0 ? { refs: [...input.refs] } : {}),
      originMemberId: input.parentMemberId,
      originAccess: parent.access,
      ...(isCodexInline ? { ephemeral: true } : {}),
      turnContext,
    };
    const inlineExecJson = resolveFrozenMemberSnapshotJson(caseRow.config_json, input.toMemberId);
    const inlineBindingJson = isCodexInline ? JSON.stringify({ sessionMode: 'ephemeral' }) : '{}';
    db.prepare(
      `INSERT INTO runs (
         id, case_id, segment, trigger_post_id, member_id, workspace_id,
         adapter, purpose, access, instance_id,
         input_json, execution_json, binding_json,
         session_key, memory_key, turn_id,
         status, reason, send_state, activity_text, result_json,
         created_at, started_at, updated_at, ended_at, released_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'consult', 'read', ?, ?, ?, ?, ?, ?, NULL, 'starting', NULL, 'none', NULL, NULL, ?, NULL, ?, NULL, NULL)`,
    ).run(
      childRunId, caseRow.id, caseRow.segment, askPostId, input.toMemberId, input.workspaceId,
      input.toAdapter, input.instanceId, JSON.stringify(childInput), inlineExecJson,
      inlineBindingJson, sessionKey, memoryKey, now, now,
    );

    const nextRemaining = caseRow.remaining_runs - 1;
    db.prepare(`UPDATE cases SET remaining_runs = ?, updated_at = ? WHERE id = ?`).run(
      nextRemaining,
      now,
      caseRow.id,
    );

    return {
      askPostId,
      childRunId,
      remainingRuns: nextRemaining,
    };
  });
}
