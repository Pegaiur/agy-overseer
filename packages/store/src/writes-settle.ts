// packages/store/src/writes-settle.ts — 单事务 Run 结算推进、崩溃 recover() 与 clearPendingWakes

import {
  ContractError,
  ERROR_CODES,
  buildExitFact,
  buildProtocolExitFact,
  decideSingleSettlement,
  isActiveRunStatus,
  type CaseTemplate,
  type PendingWake,
  type SendState,
  type StoreRecoverPortResult,
  type StoreSettlementPortInput,
  type StoreSettlementPortResult,
  type TerminalRunStatus,
} from '@ovsr/protocol';
import { isStopEvidenceSettled } from '@ovsr/platform';
import {
  mergePatchObject,
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import { recordDeferredPeerFailure } from './writes-case-reserve.ts';
import { resolveLatestCaseTurnStage } from './writes-resume-context.ts';
import { cleanPendingThreadOnRealBind, syncRunBindingColumns } from './binding-sync.ts';
import { stripDeliveredBindingKeys } from './writes-start-run.ts';

export interface CommitSettlementInput extends StoreSettlementPortInput {
  readonly now?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Store 独立强降 unknown 时保留既有 result_json，仅在尚未记录 originalStatus 且存在明确前序状态/原因时补记
 * （绝不覆写驱动或 Sidecar 已落盘的最早诊断，也绝不推造无证据的历史）。
 */
export function mergeResultWithForcedUnknownDiagnostics(
  baseResult: Readonly<Record<string, unknown>>,
  patch: Readonly<Record<string, unknown>>,
  prior: {
    readonly status?: string | null;
    readonly reason?: string | null;
  },
): Record<string, unknown> {
  const merged = mergePatchObject(baseResult, patch);
  const existingOrigStatus = nonEmptyString(merged['originalStatus']);
  if (!existingOrigStatus) {
    const priorStatus = nonEmptyString(prior.status);
    const priorReason = nonEmptyString(prior.reason);
    const existingOrigReason = nonEmptyString(merged['originalReason']);
    if (priorStatus) {
      merged['originalStatus'] = priorStatus;
    }
    if (!existingOrigReason && priorReason) {
      merged['originalReason'] = priorReason;
    }
  }
  return merged;
}

/** 将 Run 终态收口为可读中文终态文案（盲审未公开屏蔽仍由 visibility.ts 读层统一覆盖）。 */
export function formatTerminalRunActivityText(
  status: TerminalRunStatus,
  adapter: string,
): string {
  switch (status) {
    case 'completed':
      return adapter === 'codex-gpt' ? 'GPT 回复已完成' : '执行完成';
    case 'failed':
      return '执行失败';
    case 'cancelled':
      return '已取消';
    case 'blocked':
      return '已阻塞';
    case 'unknown':
      return '状态待核实';
  }
}

export function queryUnresolvedUnknownRunIds(
  db: SqliteDatabaseLike,
  caseId: string,
): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM runs
       WHERE case_id = ? AND status = 'unknown' AND released_at IS NULL
       ORDER BY created_at ASC, id ASC`,
    )
    .all(caseId) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/**
 * 单事务 BEGIN IMMEDIATE 完成 Run 结算与 single Case 状态推进：
 * - 非 cancelled_before_send 且存在未停稳证据强制降 unknown，保留写/会话/记忆占位、不设 released_at、不退款；
 * - 正常停稳清 writer_run_id 并设 released_at（未闭案保留 owner_case_id，闭案补清空闲 owner_case_id）；
 * - 写入 delivery 帖并推进 current_v；同步调用 decideSingleSettlement 推进 Case 与追加系统 control 帖。
 */
export function commitRunSettlementAndAdvanceTx(
  db: SqliteDatabaseLike,
  input: CommitSettlementInput,
): StoreSettlementPortResult {
  const now = input.now ?? new Date().toISOString();

  return runImmediateTransaction(db, () => {
    const run = db
      .prepare(
        `SELECT id, case_id, segment, workspace_id, member_id, adapter, instance_id, status,
                send_state, started_at, turn_id, session_key, input_json, execution_json, binding_json, result_json
         FROM runs WHERE id = ?`,
      )
      .get(input.runId) as
      | {
          id: string;
          case_id: string;
          segment: number;
          workspace_id: string | null;
          member_id: string;
          adapter: string;
          instance_id: string;
          status: string;
          send_state: SendState;
          started_at: string | null;
          turn_id: string | null;
          session_key: string | null;
          input_json: string;
          execution_json: string;
          binding_json: string;
          result_json: string | null;
        }
      | undefined;

    if (!run) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${input.runId}`);
    }
    if (run.instance_id !== input.instanceId) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `运行 ${run.id} 归属实例 ${run.instance_id}，拒绝实例 ${input.instanceId} 结算。`,
        { reason: 'stale_instance' },
      );
    }
    if (!isActiveRunStatus(run.status)) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `运行 ${run.id} 已处于终态 ${run.status}，拒绝重复结算。`,
        { reason: 'run_already_terminal' },
      );
    }

    const caseRow = db
      .prepare(
        `SELECT id, state, revision, segment, remaining_runs, current_v
         FROM cases WHERE id = ?`,
      )
      .get(run.case_id) as
      | {
          id: string;
          state: string;
          revision: number;
          segment: number;
          remaining_runs: number;
          current_v: number;
        }
      | undefined;

    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到所属 Case：${run.case_id}`);
    }

    // cancelled_before_send 仅限 send_state === 'none'；
    // preStartBlocked 覆盖未发送（none）及已 bound 但未启动（started_at IS NULL && turn_id IS NULL，如 Codex 发前连续性阻断），
    // 且 unknown 永不退款、不改写 send_state、不同步新派生排他键
    const requestedCancelledBeforeSend =
      input.status === 'cancelled' && input.reason === 'cancelled_before_send';
    const isCancelledBeforeSend =
      requestedCancelledBeforeSend && run.send_state === 'none';
    const isUnstartedBound =
      run.send_state === 'bound' && run.started_at === null && run.turn_id === null;
    const isPreStartBlocked =
      input.preStartBlocked === true && (run.send_state === 'none' || isUnstartedBound);
    // 任何非空且未停稳的 stopEvidence 均强制降 unknown 保留占位（未启动证据已由 isStopEvidenceSettled 判为 true，绝不对 cancelled_before_send 豁免）
    const hasUnsettledEvidence =
      input.stopEvidence != null && !isStopEvidenceSettled(input.stopEvidence);

    const preReason: string | null =
      requestedCancelledBeforeSend && !isCancelledBeforeSend
        ? 'cancelled_after_send'
        : (input.reason ?? null);
    let effectiveStatus: TerminalRunStatus = input.status;
    let effectiveReason: string | null = preReason;
    if (hasUnsettledEvidence) {
      effectiveStatus = 'unknown';
      effectiveReason = input.stopEvidence?.residualRisk ?? 'unsettled_process';
    }

    const effectiveBindingPatch =
      run.send_state === 'none' || isPreStartBlocked
        ? stripDeliveredBindingKeys(input.bindingPatch)
        : input.bindingPatch;
    const mergedBinding = cleanPendingThreadOnRealBind(
      mergePatchObject(parseJsonObject(run.binding_json), effectiveBindingPatch),
      effectiveBindingPatch,
    );
    const resultPatch = {
      ...(input.result ?? {}),
      ...(input.stopEvidence !== undefined ? { stopEvidence: input.stopEvidence } : {}),
      ...(input.ovsrAction !== undefined ? { ovsrAction: input.ovsrAction } : {}),
    };
    const mergedResult =
      hasUnsettledEvidence && input.status !== 'unknown'
        ? mergeResultWithForcedUnknownDiagnostics(parseJsonObject(run.result_json), resultPatch, {
            status: input.status,
            reason: preReason,
          })
        : mergePatchObject(parseJsonObject(run.result_json), resultPatch);

    const isUnknown = effectiveStatus === 'unknown';
    const releasedAt = isUnknown ? null : now;
    const synced = syncRunBindingColumns(db, run, mergedBinding, {
      enforceConflictCheck: isUnknown,
      skipSessionKeyDerivation: isPreStartBlocked || (!isUnknown && isCancelledBeforeSend),
    });

    db.prepare(
      `UPDATE runs
       SET status = ?,
           reason = ?,
           activity_text = ?,
           execution_json = ?,
           binding_json = ?,
           session_key = ?,
           turn_id = ?,
           result_json = ?,
           updated_at = ?,
           ended_at = ?,
           released_at = ?
       WHERE id = ?`,
    ).run(
      effectiveStatus,
      effectiveReason,
      formatTerminalRunActivityText(effectiveStatus, run.adapter),
      synced.executionJson,
      JSON.stringify(mergedBinding),
      synced.sessionKey,
      synced.turnId,
      JSON.stringify(mergedResult),
      now,
      now,
      releasedAt,
      run.id,
    );

    // 资源释放：unknown 严禁释放 writer_run_id / session_key / memory_key 且绝不退款
    if (!isUnknown && run.workspace_id) {
      db.prepare(
        `UPDATE workspaces
         SET writer_run_id = NULL, updated_at = ?
         WHERE id = ? AND writer_run_id = ?`,
      ).run(now, run.workspace_id, run.id);
    }

    const shouldRefund =
      !isUnknown && (input.refundBudget === true || isPreStartBlocked || isCancelledBeforeSend);
    const nextRemainingRuns = shouldRefund ? caseRow.remaining_runs + 1 : caseRow.remaining_runs;

    let nextCurrentV = caseRow.current_v;
    const writeDelivery =
      !isPreStartBlocked &&
      input.deliveryPayload !== null &&
      (!isCancelledBeforeSend || input.deliveryPayload !== undefined);

    if (writeDelivery) {
      const deliveryBody: Record<string, unknown> = input.deliveryPayload
        ? {
            ...input.deliveryPayload,
            runId: run.id,
            status: effectiveStatus,
            ...(effectiveReason !== null ? { reason: effectiveReason } : {}),
          }
        : {
            runId: run.id,
            status: effectiveStatus,
            reason: effectiveReason,
            ...(input.ovsrAction ? { ovsrAction: input.ovsrAction } : {}),
          };
      db.prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'delivery', ?, NULL, NULL, ?, NULL, ?, NULL, ?)`,
      ).run(run.case_id, run.segment, run.member_id, run.id, JSON.stringify(deliveryBody), now);
      nextCurrentV += 1;
    }

    const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, run.case_id);
    const stoppedDuringSettlement = input.stoppedDuringSettlement === true;

    // single 模板合法 ask_human：原子落盘 question 帖保留完整问题与选项
    if (
      effectiveStatus === 'completed' &&
      input.ovsrAction?.action === 'ask_human' &&
      input.ovsrAction.valid !== false &&
      typeof input.ovsrAction.question === 'string' &&
      input.ovsrAction.question.length > 0
    ) {
      db.prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'question', ?, NULL, NULL, ?, NULL, ?, NULL, ?)`,
      ).run(
        run.case_id,
        run.segment,
        run.member_id,
        run.id,
        JSON.stringify({
          kind: 'ask_human',
          question: input.ovsrAction.question,
          ...(input.ovsrAction.options && input.ovsrAction.options.length > 0
            ? { options: [...input.ovsrAction.options] }
            : {}),
        }),
        now,
      );
    }

    const decision = decideSingleSettlement({
      runId: run.id,
      runStatus: effectiveStatus,
      runReason: effectiveReason,
      ovsrAction: input.ovsrAction,
      stoppedDuringSettlement,
      unresolvedRunIds,
    });

    const nextRevision = caseRow.revision + 1;
    const closedAt = decision.nextCaseState === 'closed' ? now : null;

    db.prepare(
      `UPDATE cases
       SET state = ?,
           reason = ?,
           revision = ?,
           remaining_runs = ?,
           current_v = ?,
           updated_at = ?,
           closed_at = ?
       WHERE id = ?`,
    ).run(
      decision.nextCaseState,
      decision.reason,
      nextRevision,
      nextRemainingRuns,
      nextCurrentV,
      now,
      closedAt,
      run.case_id,
    );

    if (decision.nextCaseState === 'closed') {
      db.prepare(
        `UPDATE workspaces
         SET owner_case_id = NULL, updated_at = ?
         WHERE owner_case_id = ? AND writer_run_id IS NULL`,
      ).run(now, run.case_id);
    }

    const sysRequestId = `sys:settle:${run.id}:r${nextRevision}`;
    const controlPayload = {
      action: decision.controlAction,
      source: 'settlement',
      runId: run.id,
      exitFact: decision.exitFact,
    };
    const controlReceipt = {
      caseId: run.case_id,
      runId: run.id,
      state: decision.nextCaseState,
      revision: nextRevision,
      reason: decision.reason,
      exitFact: decision.exitFact,
    };

    db.prepare(
      `INSERT INTO posts (
         case_id, segment, kind, from_member, to_members_json,
         ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
       ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
    ).run(
      run.case_id,
      run.segment,
      sysRequestId,
      JSON.stringify(controlPayload),
      JSON.stringify(controlReceipt),
      now,
    );

    return {
      caseId: run.case_id,
      runId: run.id,
      runStatus: effectiveStatus,
      caseState: decision.nextCaseState,
      revision: nextRevision,
      exit: decision.exitEnvelope,
      unresolvedRunIds,
      refunded: shouldRefund,
    };
  });
}

/**
 * 单事务崩溃恢复 recover({ instanceId })：
 * - 旧实例在途 Run 置 unknown/handle_lost（保留写/会话/记忆占位与 released_at=NULL）；
 * - 全部遗留 running Case（含 0 孤儿微窗口）转 waiting，revision+1，追加系统 control(pause) + ExitFact；
 * - 写入两级 pendingWakes（Run 级 unknown + 段级 awaiting_human）；
 * - 同事务收口遗留 pending: true 的 stop 控制帖。
 */
export function recoverTx(
  db: SqliteDatabaseLike,
  input: { readonly instanceId: string; readonly now?: string },
): StoreRecoverPortResult {
  const instanceId = requireNonEmptyString(input.instanceId, 'instanceId');
  const now = input.now ?? new Date().toISOString();

  return runImmediateTransaction(db, () => {
    const orphanRuns = db
      .prepare(
        `SELECT id, case_id, segment, status, reason, result_json FROM runs
         WHERE status IN ('starting', 'running', 'stopping') AND instance_id != ?
         ORDER BY created_at ASC, id ASC`,
      )
      .all(instanceId) as Array<{
      id: string;
      case_id: string;
      segment: number;
      status: string;
      reason: string | null;
      result_json: string | null;
    }>;

    const orphansByCase = new Map<string, string[]>();
    const recoveredRunIds: string[] = [];

    for (const run of orphanRuns) {
      const mergedResult = mergeResultWithForcedUnknownDiagnostics(
        parseJsonObject(run.result_json),
        {},
        { status: run.status, reason: run.reason },
      );
      db.prepare(
        `UPDATE runs
         SET status = 'unknown',
             reason = 'handle_lost',
             activity_text = ?,
             result_json = ?,
             updated_at = ?,
             ended_at = ?,
             released_at = NULL
         WHERE id = ?`,
      ).run(formatTerminalRunActivityText('unknown', ''), JSON.stringify(mergedResult), now, now, run.id);

      recoveredRunIds.push(run.id);
      const list = orphansByCase.get(run.case_id) ?? [];
      list.push(run.id);
      orphansByCase.set(run.case_id, list);
    }

    const runningCases = db
      .prepare(
        `SELECT id, template, segment, revision, config_json FROM cases WHERE state = 'running' ORDER BY id ASC`,
      )
      .all() as Array<{ id: string; template: CaseTemplate; segment: number; revision: number; config_json: string }>;

    const recoveredCaseIds: string[] = [];
    const emittedWakes: PendingWake[] = [];

    for (const c of runningCases) {
      const caseOrphans = orphansByCase.get(c.id) ?? [];
      const caseReason =
        caseOrphans.length > 0 ? 'handle_lost' : 'sidecar_crashed_mid_transition';
      const nextRevision = c.revision + 1;
      const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, c.id);

      const exitFact = buildExitFact({
        exitClass: 'fault',
        reason: caseReason,
        unresolvedRunIds,
      });

      const config = parseJsonObject(c.config_json);
      const realTurn = resolveLatestCaseTurnStage(db, c.id, c.segment, c.template, config);
      const protocolExit = buildProtocolExitFact({
        class: 'fault',
        reason: caseReason,
        anchor: {
          stage: realTurn.stage,
          ...(realTurn.cycle !== undefined ? { cycle: realTurn.cycle } : {}),
          ...(caseOrphans[0] ? { sourceRunId: caseOrphans[0] } : {}),
        },
      });
      const existingWakes = Array.isArray(config['pendingWakes'])
        ? (config['pendingWakes'] as PendingWake[])
        : [];
      const existingWakeKeys = new Set(existingWakes.map((w) => w.key));
      const newWakes: PendingWake[] = [];

      for (const orphanRunId of caseOrphans) {
        const runWakeKey = `run:${orphanRunId}:unknown`;
        if (!existingWakeKeys.has(runWakeKey)) {
          const wake: PendingWake = {
            key: runWakeKey,
            scope: 'run',
            runId: orphanRunId,
            status: 'unknown',
            reason: 'handle_lost',
            createdAt: now,
          };
          newWakes.push(wake);
          existingWakeKeys.add(runWakeKey);
        }
      }

      const waitId = `${c.id}.s${c.segment}`;
      const segWakeKey = `segment:${waitId}:r${nextRevision}`;
      if (!existingWakeKeys.has(segWakeKey)) {
        const wake: PendingWake = {
          key: segWakeKey,
          scope: 'segment',
          waitId,
          caseId: c.id,
          segment: c.segment,
          status: 'awaiting_human',
          reason: caseReason,
          createdAt: now,
        };
        newWakes.push(wake);
        existingWakeKeys.add(segWakeKey);
      }

      const updatedConfig = {
        ...config,
        pendingWakes: [...existingWakes, ...newWakes],
      };

      db.prepare(
        `UPDATE cases
         SET state = 'waiting',
             reason = ?,
             revision = ?,
             config_json = ?,
             updated_at = ?
         WHERE id = ?`,
      ).run(caseReason, nextRevision, JSON.stringify(updatedConfig), now, c.id);

      const sysRequestId = `sys:recover:${instanceId}:${c.id}:r${nextRevision}`;
      const controlPayload = {
        action: 'pause',
        source: 'recover',
        instanceId,
        orphanRunIds: caseOrphans,
        exit: protocolExit,
        exitFact,
      };
      const controlReceipt = {
        caseId: c.id,
        state: 'waiting',
        revision: nextRevision,
        reason: caseReason,
        orphanRunIds: caseOrphans,
        exit: protocolExit,
        exitFact,
      };

      db.prepare(
        `INSERT INTO posts (
           case_id, segment, kind, from_member, to_members_json,
           ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
         ) VALUES (?, ?, 'control', NULL, NULL, NULL, NULL, ?, ?, ?, ?)`,
      ).run(
        c.id,
        c.segment,
        sysRequestId,
        JSON.stringify(controlPayload),
        JSON.stringify(controlReceipt),
        now,
      );

      recoveredCaseIds.push(c.id);
      emittedWakes.push(...newWakes);
    }

    // 纵深防御：若存在已处于非 running（如历史 waiting）但含孤儿 Run 的 Case，补记 Run 级 unknown wake
    const recoveredCaseSet = new Set(recoveredCaseIds);
    for (const [orphanCaseId, caseOrphans] of orphansByCase.entries()) {
      if (recoveredCaseSet.has(orphanCaseId)) continue;
      const cRow = db
        .prepare(`SELECT id, config_json FROM cases WHERE id = ?`)
        .get(orphanCaseId) as { id: string; config_json: string } | undefined;
      if (!cRow) continue;
      const config = parseJsonObject(cRow.config_json);
      const existingWakes = Array.isArray(config['pendingWakes'])
        ? (config['pendingWakes'] as PendingWake[])
        : [];
      const existingKeys = new Set(existingWakes.map((w) => w.key));
      const extraWakes: PendingWake[] = [];
      for (const orphanRunId of caseOrphans) {
        const key = `run:${orphanRunId}:unknown`;
        if (existingKeys.has(key)) continue;
        extraWakes.push({
          key,
          scope: 'run',
          runId: orphanRunId,
          status: 'unknown',
          reason: 'handle_lost',
          createdAt: now,
        });
        existingKeys.add(key);
      }
      if (extraWakes.length > 0) {
        db.prepare(`UPDATE cases SET config_json = ?, updated_at = ? WHERE id = ?`).run(
          JSON.stringify({ ...config, pendingWakes: [...existingWakes, ...extraWakes] }),
          now,
          cRow.id,
        );
        emittedWakes.push(...extraWakes);
      }
    }

    const pendingStopPosts = db
      .prepare(
        `SELECT id, receipt_json FROM posts
         WHERE kind = 'control' AND json_extract(receipt_json, '$.pending') = 1
         ORDER BY id ASC`,
      )
      .all() as Array<{ id: number; receipt_json: string }>;

    const finalizedStopPostIds: number[] = [];
    for (const post of pendingStopPosts) {
      const receipt = parseJsonObject(post.receipt_json);
      const finalized: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(receipt)) {
        if (k === 'pending') continue;
        finalized[k] = v;
      }
      finalized['finalizedByRecover'] = true;
      finalized['recoveredAt'] = now;

      db.prepare(`UPDATE posts SET receipt_json = ? WHERE id = ?`).run(
        JSON.stringify(finalized),
        post.id,
      );
      finalizedStopPostIds.push(post.id);
    }

    return {
      recoveredRunIds,
      recoveredCaseIds,
      finalizedStopPostIds,
      pendingWakes: emittedWakes,
    };
  });
}

export function clearPendingWakesTx(
  db: SqliteDatabaseLike,
  input: { readonly caseId: string; readonly wakeKeys?: readonly string[]; readonly now?: string },
): void {
  const now = input.now ?? new Date().toISOString();
  runImmediateTransaction(db, () => {
    const row = db
      .prepare(`SELECT config_json FROM cases WHERE id = ?`)
      .get(input.caseId) as { config_json: string } | undefined;
    if (!row) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${input.caseId}`);
    }
    const config = parseJsonObject(row.config_json);
    const existing = Array.isArray(config['pendingWakes'])
      ? (config['pendingWakes'] as PendingWake[])
      : [];
    const remaining =
      input.wakeKeys === undefined
        ? []
        : existing.filter((w) => !input.wakeKeys!.includes(w.key));
    const updated = { ...config, pendingWakes: remaining };
    db.prepare(`UPDATE cases SET config_json = ?, updated_at = ? WHERE id = ?`).run(
      JSON.stringify(updated),
      now,
      input.caseId,
    );
  });
}

/** 独立单事务记录延迟同伴动作失败（用于非盲 consult 交棒预检失败且仍有兄弟在途时统一收敛）。 */
export function recordDeferredPeerFailureTx(
  db: SqliteDatabaseLike,
  input: {
    readonly caseId: string;
    readonly segment: number;
    readonly solicitPostId?: number;
    readonly reason: string;
    readonly sourceRunId?: string;
    readonly askerMemberIds?: readonly string[];
    readonly questionPostIds?: readonly number[];
    readonly now?: string;
  },
): void {
  runImmediateTransaction(db, () => {
    const row = db
      .prepare(`SELECT segment, current_q, config_json FROM cases WHERE id = ?`)
      .get(input.caseId) as { segment: number; current_q: number; config_json: string } | undefined;
    if (!row || row.segment !== input.segment) return;
    recordDeferredPeerFailure(db, input.caseId, row.config_json, input.reason, input.now ?? new Date().toISOString(), {
      segment: input.segment,
      solicitPostId: input.solicitPostId ?? row.current_q,
      ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
      ...(input.askerMemberIds ? { askerMemberIds: input.askerMemberIds } : {}),
      ...(input.questionPostIds ? { questionPostIds: input.questionPostIds } : {}),
    });
  });
}
