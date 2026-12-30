// packages/store/src/writes-case-reserve.ts — 推进预留与轮内 peer-ask 单事务写路径

import crypto from 'node:crypto';
import {
  ContractError, ERROR_CODES, assertNoBorrowedPersistentInBlindBatch,
  buildProtocolExitFact, isActiveRunStatus,
  parseV6RoomConfig, parseV6WorkerConfig,
  type CaseTemplate, type ProtocolExitFact, type ProtocolTurnContext,
  type RunAccess, type TurnStage, type WorkspaceKind,
} from '@ovsr/protocol';
import type { RealpathResolver } from '@ovsr/platform';
import { parseJsonArray, parseJsonObject, runImmediateTransaction, type SqliteDatabaseLike } from './db-types.ts';
import { consumeReturnHold, parseReturnHolds, reserveReturnHold, serializeReturnHolds } from './return-holds.ts';
import { checkSessionAndMemoryConflicts, normalizeMemoryResourceKey, normalizeSessionResourceKey } from './session-keys.ts';
import { buildBlindVisibilityContext } from './visibility.ts';
import { acquireWorkspaceWriteLock } from './workspace-locks.ts';
import {
  extractRunExpectedLockedCheckout,
  preResolveWorkspaceAliasesRead,
  resolveExpectedLockedCheckoutInTx,
  type FrozenPhysicalCheckout,
  type MatchedWorkspaceRow,
  type PreResolvedWorkspaceAliases,
} from './workspace-lookup.ts';
import {
  assertTargetMembersNotBusy,
  insertRunRow,
  queryUnresolvedUnknownRunIds,
  resolveFrozenMemberSnapshotJson,
} from './writes-primitives.ts';
import { assertWorkerInstancePhysicallyFreeInTx } from './writes-worker-lease.ts';

export {
  reserveInlinePeerAskTx,
  type ReserveInlinePeerAskInput,
  type ReserveInlinePeerAskResult,
} from './writes-inline-peer.ts';

export interface ReserveRunSpec {
  readonly runId?: string;
  readonly memberId: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly workspaceId?: string | null;
  readonly workerInstanceId?: string | null;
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
  readonly kind: 'resume';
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
  readonly resolveReal?: RealpathResolver;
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

export type ReserveCaseRunsCoreKind =
  | 'resume'
  | 'solicit'
  | 'ask_peer'
  | 'ask_return'
  | 'rework'
  | 'turn';

export interface ReserveCaseRunsCoreInput extends Omit<ReserveCaseRunsInput, 'kind'> {
  readonly kind: ReserveCaseRunsCoreKind;
  readonly triggerBroadcastPostId?: number | null;
  readonly runBroadcastPostId?: number | null;
  readonly runTurnBroadcastKind?: 'gather' | 'ask_gather' | null;
  readonly defaultWorkspaceId?: string | null;
  readonly excludeBusyRunId?: string;
  readonly preResolved?: PreResolvedWorkspaceAliases;
  readonly injectSavepointError?: () => void;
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

/** 在调用方既有事务内执行后继 Runs 预留（不吞错，供 stepV6RoomTx、reserveCaseRunsTx 与结算 SAVEPOINT 复用）。 */
export function reserveCaseRunsInCurrentTx(
  db: SqliteDatabaseLike,
  caseRow: CaseRowForReserve,
  input: ReserveCaseRunsCoreInput,
  now: string,
): {
  readonly triggerPostId: number | null;
  readonly reservedRunIds: readonly string[];
  readonly nextRemaining: number;
  readonly nextQ: number;
} {
  const visBefore = buildBlindVisibilityContext(db, caseRow.id, caseRow.state);
  const bbBefore = visBefore.blockingBlind;

  const rosterMembers = parseJsonArray<Record<string, unknown>>(caseRow.members_json);
  // 共享预留路径盲审门禁：建房、调席、手动盲审与自动盲审同源拦截借入持久 Worker
  const isBlindReservationBatch = (() => {
    if (input.kind === 'ask_peer' || input.kind === 'ask_return') return false;
    if (input.independentReview === true) return true;
    if (input.triggerPost?.payload?.['independentReview'] === true) return true;
    if (input.stage === 'salon_blind') return true;
    if (input.stage === 'review' && input.kind === 'solicit' && input.independentReview !== false) {
      return true;
    }
    if (input.runs.some((r) => r.inputPayload?.['independentBlind'] === true)) return true;
    if (input.existingTriggerPostId !== undefined) {
      const existingRow = db
        .prepare(`SELECT payload_json FROM posts WHERE id = ? AND case_id = ?`)
        .get(input.existingTriggerPostId, caseRow.id) as { payload_json: string } | undefined;
      if (existingRow) {
        const ep = parseJsonObject(existingRow.payload_json);
        if (ep['independentReview'] === true || ep['stage'] === 'salon_blind') return true;
      }
    }
    return false;
  })();
  if (isBlindReservationBatch) {
    assertNoBorrowedPersistentInBlindBatch(
      { members: rosterMembers },
      input.runs.map((spec) => spec.memberId),
    );
  }

  let triggerPostId: number | null = input.existingTriggerPostId ?? null;
  const reservedRunIds: string[] = [];
  let spRemaining = caseRow.remaining_runs;
  let spHolds = parseReturnHolds(caseRow.return_holds_json);
  let nextQ = caseRow.current_q;

  if (input.triggerPost) {
    const tp = input.triggerPost;
    const tpPayload = {
      ...tp.payload,
      ...(input.triggerBroadcastPostId ? { broadcastPostId: input.triggerBroadcastPostId } : {}),
    };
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
        JSON.stringify(tpPayload),
        now,
      );
    triggerPostId = Number(ins.lastInsertRowid);
  }

  let reservedForFutureReview = 0;
  if (
    caseRow.template === 'review_loop' &&
    (input.stage === 'implement' || input.stage === 'rework') &&
    (input.kind === 'ask_peer' || input.runs.some((r) => r.access === 'write'))
  ) {
    const members = parseJsonArray<{ role?: string; access?: string }>(caseRow.members_json);
    reservedForFutureReview = members.filter(
      (m) => m.role === 'reviewer' && m.access === 'read',
    ).length;
  }

  if (input.kind === 'ask_peer') {
    const directNeed = input.runs.length + 1;
    const totalNeed = directNeed + reservedForFutureReview;
    if (spRemaining < totalNeed) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `ask_peer 需预扣 ${directNeed} 并保留评审额度 ${reservedForFutureReview}，剩余 ${spRemaining}。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted', needed: totalNeed, available: spRemaining } },
      );
    }
    if (!triggerPostId) throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer 缺少 askPostId。');
    spRemaining -= directNeed;
    spHolds = reserveReturnHold(spHolds, triggerPostId, 1);
  } else if (input.consumeReturnHoldAskPostId !== undefined) {
    spHolds = consumeReturnHold(spHolds, input.consumeReturnHoldAskPostId);
    if (reservedForFutureReview > 0 && spRemaining < reservedForFutureReview) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `返航写返工需保留评审额度 ${reservedForFutureReview}，剩余 ${spRemaining}。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted' } },
      );
    }
  } else if (input.kind === 'ask_return') {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_return 缺少 askReturnPostId。', {
      reason: 'return_hold_insufficient',
      details: { reason: 'return_hold_insufficient' },
    });
  } else {
    const directNeed = input.runs.length;
    const extraReserve =
      input.kind === 'rework' || input.kind === 'resume'
        ? reservedForFutureReview
        : 0;
    const totalNeed = directNeed + extraReserve;
    if (spRemaining < totalNeed) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `预留需 ${directNeed} 并保留评审额度 ${extraReserve}，剩余 ${spRemaining}。`,
        { reason: 'budget_exhausted', details: { reason: 'budget_exhausted', needed: totalNeed, available: spRemaining } },
      );
    }
    spRemaining -= directNeed;
  }

  // 保护 current_q：仅当无阻断盲审（且遇失败旧卷时须为新独立评审）且非 ask_return 才更新 current_q
  if (input.setCurrentQ && triggerPostId && input.kind !== 'ask_return') {
    const currentQFailed = bbBefore.state === 'failed_incomplete' && bbBefore.solicitPostId === caseRow.current_q;
    if (!bbBefore.blocked && (!currentQFailed || input.independentReview === true)) {
      nextQ = triggerPostId;
    }
  }

  const caseConfigObj = parseJsonObject(caseRow.config_json);
  const v6RoomCfg = parseV6RoomConfig(caseConfigObj['v6']);
  const v6WorkerCfg = parseV6WorkerConfig(caseConfigObj['v6']);
  const workerIdByMember = new Map<string, string>();
  for (const m of rosterMembers) {
    if (typeof m['id'] === 'string' && typeof m['workerInstanceId'] === 'string' && m['workerInstanceId'].trim().length > 0) {
      workerIdByMember.set(m['id'], m['workerInstanceId'].trim());
    }
  }
  const resolveSpecWorkerInstanceId = (spec: ReserveRunSpec): string | null => {
    if (typeof spec.workerInstanceId === 'string' && spec.workerInstanceId.trim().length > 0) {
      return spec.workerInstanceId.trim();
    }
    const fromRoster = workerIdByMember.get(spec.memberId);
    if (fromRoster) return fromRoster;
    return v6WorkerCfg ? caseRow.id : null;
  };

  const normalizedBatch = input.runs.map((spec) => ({
    adapter: spec.adapter,
    memberId: spec.memberId,
    workerInstanceId: resolveSpecWorkerInstanceId(spec),
    sessionKey: normalizeSessionResourceKey(spec.sessionKey, spec.adapter),
    pendingThreadId: spec.pendingThreadId ?? null,
    memoryKey: normalizeMemoryResourceKey(spec.memoryKey),
  }));

  // 凡预留批次成员/项具备 workerInstanceId，强制校验跨房外+已参与房零未释放占位（防 session/memory 为 NULL 时并发重入）
  const seenBatchWorkerIds = new Set<string>();
  for (const item of normalizedBatch) {
    if (!item.workerInstanceId) continue;
    if (seenBatchWorkerIds.has(item.workerInstanceId)) {
      throw new ContractError(
        ERROR_CODES.BUSY,
        `同一预留批次重复调度持久 Worker ${item.workerInstanceId}，拒绝并发重入。`,
        {
          reason: 'worker_busy',
          details: { reason: 'worker_busy', workerId: item.workerInstanceId, next: 'wait' },
        },
      );
    }
    seenBatchWorkerIds.add(item.workerInstanceId);
    assertWorkerInstancePhysicallyFreeInTx(db, item.workerInstanceId, [caseRow.id]);
  }

  checkSessionAndMemoryConflicts(db, normalizedBatch, { currentCaseId: caseRow.id });
  assertTargetMembersNotBusy(
    db,
    caseRow.id,
    input.runs.map((spec) => spec.memberId),
    visBefore,
    {
      ...(input.excludeBusyRunId ? { excludeRunId: input.excludeBusyRunId } : {}),
      onlyInlineChildren: true,
    },
  );

  for (let i = 0; i < input.runs.length; i += 1) {
    const spec = input.runs[i]!;
    const newRunId = spec.runId ?? `run-${crypto.randomUUID()}`;
    const sessionKey = normalizedBatch[i]!.sessionKey;
    const memoryKey = normalizedBatch[i]!.memoryKey;
    const wsId = spec.workspaceId ?? input.defaultWorkspaceId ?? null;
    if (spec.access === 'write' && wsId) {
      acquireWorkspaceWriteLock(db, {
        workspaceId: wsId,
        caseId: caseRow.id,
        runId: newRunId,
        now,
        preResolved: input.preResolved,
      });
    }
    let expectedLockedCheckout: FrozenPhysicalCheckout | undefined;
    if (wsId) {
      const wsRow = db
        .prepare(
          `SELECT id, kind, checkout_key, checkout_root, owner_case_id, writer_run_id, lifecycle_json
           FROM workspaces WHERE id = ?`,
        )
        .get(wsId) as (MatchedWorkspaceRow & { readonly kind: WorkspaceKind }) | undefined;
      if (wsRow) {
        // direct 与 worktree 后继轮均延续本案既有冻结物理归属，防止无锁共享行改指或他案写锁导致执行目录与交付归属分裂
        const prevRuns = db
          .prepare(
            `SELECT input_json FROM runs
             WHERE case_id = ? AND workspace_id = ?
             ORDER BY created_at DESC, id DESC`,
          )
          .all(caseRow.id, wsRow.id) as Array<{ input_json: string }>;
        let fallbackFrozen: FrozenPhysicalCheckout | null = null;
        for (const r of prevRuns) {
          const parsed = extractRunExpectedLockedCheckout(r.input_json);
          if (parsed) {
            fallbackFrozen = parsed;
            break;
          }
        }
        expectedLockedCheckout = resolveExpectedLockedCheckoutInTx({
          workspaceRow: wsRow,
          workspaceKind: wsRow.kind,
          currentCaseId: caseRow.id,
          preResolved: input.preResolved,
          fallbackFrozen,
        });
      }
    }
    // 复用既有 solicitPostId 重跑同席时，受零 DDL 约束 UNIQUE(trigger_post_id, member_id) 限制：
    // 若 (triggerPostId, memberId) 已存在历史 Run，则本重试 Run 行 trigger_post_id 置 NULL，原 Q 锚点由 turnContext.solicitPostId 严格承载
    const runTriggerPostId =
      triggerPostId !== null && input.existingTriggerPostId !== undefined && !input.triggerPost
        ? (db
            .prepare(`SELECT 1 FROM runs WHERE trigger_post_id = ? AND member_id = ? LIMIT 1`)
            .get(triggerPostId, spec.memberId)
            ? null
            : triggerPostId)
        : triggerPostId;
    const resolvedTurnContext = spec.turnContext
      ? {
          ...spec.turnContext,
          ...((input.setCurrentQ || input.existingTriggerPostId !== undefined) &&
          triggerPostId &&
          !spec.turnContext.solicitPostId
            ? { solicitPostId: triggerPostId }
            : {}),
          ...(input.runBroadcastPostId &&
          input.runTurnBroadcastKind === 'gather' &&
          !spec.turnContext.broadcastPostId
            ? { broadcastPostId: input.runBroadcastPostId }
            : {}),
        }
      : undefined;
    const runInput = {
      ...(spec.inputPayload ?? {}),
      ...(v6RoomCfg !== null && spec.inputPayload?.['rosterRevision'] === undefined
        ? { rosterRevision: v6RoomCfg.rosterRevision }
        : {}),
      ...(resolvedTurnContext ? { turnContext: resolvedTurnContext } : {}),
      ...(input.kind === 'ask_peer' && triggerPostId ? { askPostId: triggerPostId } : {}),
      ...(input.runBroadcastPostId ? { broadcastPostId: input.runBroadcastPostId } : {}),
      ...(expectedLockedCheckout ? { expectedLockedCheckout } : {}),
    };
    const initBinding: Record<string, unknown> = {
      ...(spec.initialBinding ?? {}),
      ...(spec.pendingThreadId ? { pendingThreadId: spec.pendingThreadId } : {}),
    };
    const execJson = resolveFrozenMemberSnapshotJson(
      caseRow.config_json,
      spec.memberId,
      spec.executionSnapshot,
      {
        membersJson: caseRow.members_json,
        workerInstanceId: normalizedBatch[i]!.workerInstanceId,
        caseId: caseRow.id,
      },
    );
    insertRunRow(db, {
      id: newRunId,
      caseId: caseRow.id,
      segment: caseRow.segment,
      triggerPostId: runTriggerPostId,
      memberId: spec.memberId,
      workspaceId: wsId,
      adapter: spec.adapter,
      purpose: spec.purpose,
      access: spec.access,
      instanceId: input.instanceId,
      inputJson: JSON.stringify(runInput),
      executionJson: execJson,
      bindingJson: JSON.stringify(initBinding),
      sessionKey,
      memoryKey,
      now,
    });
    reservedRunIds.push(newRunId);
  }

  if (input.injectSavepointError) input.injectSavepointError();

  db.prepare(
    `UPDATE cases SET remaining_runs = ?, return_holds_json = ?, current_q = ?, updated_at = ? WHERE id = ?`,
  ).run(spRemaining, serializeReturnHolds(spHolds), nextQ, now, caseRow.id);

  return { triggerPostId, reservedRunIds, nextRemaining: spRemaining, nextQ };
}

/**
 * 单事务原子预留后继 Runs（带 SAVEPOINT 局部回滚至 waiting）：
 * - 强校验 Case running / segment / 无未释放 unknown；
 * - review_loop 生产期保留完整评审名册配对预算。
 */
export function reserveCaseRunsTx(
  db: SqliteDatabaseLike,
  input: ReserveCaseRunsInput,
): ReserveCaseRunsResult {
  const now = input.now ?? new Date().toISOString();
  const preResolved = preResolveWorkspaceAliasesRead(db, {
    resolveReal: input.resolveReal,
  });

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
      const res = reserveCaseRunsInCurrentTx(db, caseRow, { ...input, preResolved }, now);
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

/** 当 Case 仍处 running 但无在途非轮内 Run 时，原子切回 waiting 防滞留。 */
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
