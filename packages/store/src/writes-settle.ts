// packages/store/src/writes-settle.ts — 单事务 Run 结算推进、崩溃 recover() 与 clearPendingWakes

import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitEnvelope,
  buildProtocolExitFact,
  decideSingleSettlement,
  isActiveRunStatus,
  parseV6WorkerConfig,
  type CaseRetention,
  type CaseTemplate,
  type DeliveryAssessment,
  type PendingWake,
  type SendState,
  type StoreRecoverPortResult,
  type StoreSettlementPortInput,
  type StoreSettlementPortResult,
} from '@ovsr/protocol';
import {
  parseJsonObject,
  requireNonEmptyString,
  runImmediateTransaction,
  type SqliteDatabaseLike,
} from './db-types.ts';
import {
  getPendingWakeLogicalId,
  normalizePendingWakeEntry,
  normalizePendingWakesList,
} from './legacy-payloads.ts';
import {
  applySettledRunRowInTx,
  formatTerminalRunActivityText,
  mergeResultWithForcedUnknownDiagnostics,
  queryUnresolvedUnknownRunIds,
  recordDeferredPeerFailure,
  resolveEffectiveRunSettlement,
} from './writes-primitives.ts';
import { resolveLatestCaseTurnStage } from './writes-resume-context.ts';

export interface CommitSettlementInput extends StoreSettlementPortInput {
  readonly now?: string;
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
        `SELECT id, state, revision, segment, remaining_runs, current_v, config_json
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
          config_json: string;
        }
      | undefined;

    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到所属 Case：${run.case_id}`);
    }

    const settlement = resolveEffectiveRunSettlement({
      runSendState: run.send_state,
      runStartedAt: run.started_at,
      runTurnId: run.turn_id,
      requestedStatus: input.status,
      requestedReason: input.reason,
      preStartBlocked: input.preStartBlocked,
      stopEvidence: input.stopEvidence,
    });
    const {
      effectiveStatus,
      effectiveReason,
      isUnknown,
      isCancelledBeforeSend,
      isPreStartBlocked,
    } = settlement;

    const deliveryAssessment =
      input.deliveryAssessment ??
      ((input.result?.['deliveryAssessment'] as DeliveryAssessment | null | undefined) ?? null);

    const resultPatch = {
      ...(input.result ?? {}),
      ...(input.stopEvidence !== undefined ? { stopEvidence: input.stopEvidence } : {}),
      ...(input.ovsrAction !== undefined ? { ovsrAction: input.ovsrAction } : {}),
      ...(deliveryAssessment != null ? { deliveryAssessment } : {}),
    };
    applySettledRunRowInTx(db, {
      run,
      settlement,
      bindingPatch: input.bindingPatch,
      resultPatch,
      caseState: caseRow.state,
      now,
    });

    const unresolvedRunIds = queryUnresolvedUnknownRunIds(db, run.case_id);
    const stoppedDuringSettlement = input.stoppedDuringSettlement === true;
    const caseConfig = parseJsonObject(caseRow.config_json);
    const v6Worker = parseV6WorkerConfig(caseConfig['v6']);
    // V6 Worker 免除预算池上限与退预算，remaining_runs 恒守 0 哨兵；干净终态按 turnRetireOnClean 决定自动退役或落 waiting/idle
    const shouldRefund =
      v6Worker === null &&
      !isUnknown &&
      (input.refundBudget === true || isPreStartBlocked || isCancelledBeforeSend);
    const nextRemainingRuns = shouldRefund ? caseRow.remaining_runs + 1 : caseRow.remaining_runs;
    const retention: CaseRetention =
      v6Worker !== null
        ? v6Worker.turnRetireOnClean
          ? 'close'
          : 'standby'
        : caseConfig['retention'] === 'standby'
          ? 'standby'
          : 'close';
    const preDecision = decideSingleSettlement({
      runId: run.id,
      memberId: run.member_id,
      runStatus: effectiveStatus,
      runReason: effectiveReason,
      retention,
      ovsrAction: input.ovsrAction,
      deliveryAssessment,
      stoppedDuringSettlement,
    });
    const isEffectiveSingleDelivery = preDecision.effectiveDelivery;

    let nextCurrentV = caseRow.current_v;
    let deliveryPostId: number | undefined;
    const writeDelivery =
      !isPreStartBlocked &&
      !isCancelledBeforeSend &&
      input.deliveryPayload !== null;

    if (writeDelivery) {
      const deliveryBody: Record<string, unknown> = input.deliveryPayload
        ? {
            ...input.deliveryPayload,
            runId: run.id,
            status: effectiveStatus,
            effective: isEffectiveSingleDelivery,
            ...(effectiveReason !== null ? { reason: effectiveReason } : {}),
            ...(deliveryAssessment != null ? { deliveryAssessment } : {}),
          }
        : {
            runId: run.id,
            status: effectiveStatus,
            reason: effectiveReason,
            effective: isEffectiveSingleDelivery,
            ...(input.ovsrAction ? { ovsrAction: input.ovsrAction } : {}),
            ...(deliveryAssessment != null ? { deliveryAssessment } : {}),
          };
      const dIns = db
        .prepare(
          `INSERT INTO posts (
             case_id, segment, kind, from_member, to_members_json,
             ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
           ) VALUES (?, ?, 'delivery', ?, NULL, NULL, ?, NULL, ?, NULL, ?)`,
        )
        .run(run.case_id, run.segment, run.member_id, run.id, JSON.stringify(deliveryBody), now);
      deliveryPostId = Number(dIns.lastInsertRowid);
      if (isEffectiveSingleDelivery) {
        nextCurrentV = deliveryPostId;
      }
    }

    // single 模板合法 ask_human：原子落盘 question 帖保留完整问题与选项，并获取真实 Post ID 锚入 ProtocolExitFact
    let questionPostId: number | undefined;
    if (
      effectiveStatus === 'completed' &&
      input.ovsrAction?.action === 'ask_human' &&
      input.ovsrAction.valid !== false &&
      typeof input.ovsrAction.question === 'string' &&
      input.ovsrAction.question.length > 0
    ) {
      const qIns = db
        .prepare(
          `INSERT INTO posts (
             case_id, segment, kind, from_member, to_members_json,
             ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
           ) VALUES (?, ?, 'question', ?, NULL, NULL, ?, NULL, ?, NULL, ?)`,
        )
        .run(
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
      questionPostId = Number(qIns.lastInsertRowid);
    }

    const decision = decideSingleSettlement({
      runId: run.id,
      memberId: run.member_id,
      runStatus: effectiveStatus,
      runReason: effectiveReason,
      retention,
      ovsrAction: input.ovsrAction,
      deliveryAssessment,
      stoppedDuringSettlement,
      ...(isEffectiveSingleDelivery && deliveryPostId !== undefined ? { deliveryPostId } : {}),
      ...(questionPostId !== undefined ? { questionPostId } : {}),
    });

    const nextRevision = caseRow.revision + 1;
    const closedAt = decision.nextCaseState === 'closed' ? now : null;
    const nextConfigJson =
      v6Worker !== null
        ? JSON.stringify({
            ...caseConfig,
            v6: {
              ...v6Worker,
              turnRetireOnClean: false,
              ...(decision.nextCaseState === 'closed'
                ? { retiredAt: now, retireReason: decision.reason }
                : {}),
            },
          })
        : caseRow.config_json;

    db.prepare(
      `UPDATE cases
       SET state = ?,
           reason = ?,
           revision = ?,
           remaining_runs = ?,
           current_v = ?,
           config_json = ?,
           updated_at = ?,
           closed_at = ?
       WHERE id = ?`,
    ).run(
      decision.nextCaseState,
      decision.reason,
      nextRevision,
      nextRemainingRuns,
      nextCurrentV,
      nextConfigJson,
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
      ...(decision.stoppedDuringSettlement ? { stoppedDuringSettlement: true } : {}),
      exit: decision.exit,
    };
    const controlReceipt = {
      caseId: run.case_id,
      runId: run.id,
      state: decision.nextCaseState,
      revision: nextRevision,
      reason: decision.reason,
      ...(decision.stoppedDuringSettlement ? { stoppedDuringSettlement: true } : {}),
      exit: decision.exit,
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

    const activeCountRow = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM runs
         WHERE case_id = ? AND status IN ('starting', 'running', 'stopping')`,
      )
      .get(run.case_id) as { cnt?: number } | undefined;
    const activeRunCount = Number(activeCountRow?.cnt ?? 0);
    const exitEnv = buildProtocolExitEnvelope({
      fact: decision.exit,
      caseState: decision.nextCaseState,
      segment: run.segment,
      revision: nextRevision,
      activeRunCount,
      unresolvedRunIds,
    });

    return {
      caseId: run.case_id,
      runId: run.id,
      runStatus: effectiveStatus,
      caseState: decision.nextCaseState,
      revision: nextRevision,
      exit: {
        ...exitEnv,
        exitClass: exitEnv.class,
        ...(decision.exit.anchor.sourceRunId ? { triggerRunId: decision.exit.anchor.sourceRunId } : {}),
      },
      unresolvedRunIds,
      refunded: shouldRefund,
    };
  });
}

/**
 * 单事务崩溃恢复 recover({ instanceId })：
 * - 旧实例在途 Run 置 unknown/handle_lost（保留写/会话/记忆占位与 released_at=NULL）；
 * - 全部遗留 running Case（含 0 孤儿微窗口）转 waiting，revision+1，追加系统 control(pause) + ExitFact；
 * - 写入两级 pendingWakes（Run 级 unknown + 段级 standby）；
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
        `SELECT id, template, segment, revision, config_json, updated_at FROM cases WHERE state = 'running' ORDER BY id ASC`,
      )
      .all() as Array<{
      id: string;
      template: CaseTemplate;
      segment: number;
      revision: number;
      config_json: string;
      updated_at: string;
    }>;

    const recoveredCaseIds: string[] = [];
    const emittedWakes: PendingWake[] = [];

    for (const c of runningCases) {
      const caseOrphans = orphansByCase.get(c.id) ?? [];
      const caseReason =
        caseOrphans.length > 0 ? 'handle_lost' : 'sidecar_crashed_mid_transition';
      const nextRevision = c.revision + 1;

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
      const existingWakes = normalizePendingWakesList(config['pendingWakes'], c.id, c.updated_at);
      const existingLogicalIds = new Set(existingWakes.map(getPendingWakeLogicalId));
      const newWakes: PendingWake[] = [];

      for (const orphanRunId of caseOrphans) {
        const wake: PendingWake = {
          key: `run:${orphanRunId}:unknown`,
          scope: 'run',
          runId: orphanRunId,
          status: 'unknown',
          reason: 'handle_lost',
          createdAt: now,
        };
        const logicalId = getPendingWakeLogicalId(wake);
        if (!existingLogicalIds.has(logicalId)) {
          newWakes.push(wake);
          existingLogicalIds.add(logicalId);
        }
      }

      const waitId = `${c.id}.s${c.segment}`;
      const segWake: PendingWake = {
        key: `segment:${waitId}:r${nextRevision}`,
        scope: 'segment',
        waitId,
        caseId: c.id,
        segment: c.segment,
        status: 'standby',
        reason: caseReason,
        createdAt: now,
      };
      const segLogicalId = getPendingWakeLogicalId(segWake);
      if (!existingLogicalIds.has(segLogicalId)) {
        newWakes.push(segWake);
        existingLogicalIds.add(segLogicalId);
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
      };
      const controlReceipt = {
        caseId: c.id,
        state: 'waiting',
        revision: nextRevision,
        reason: caseReason,
        orphanRunIds: caseOrphans,
        exit: protocolExit,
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
        .prepare(`SELECT id, config_json, updated_at FROM cases WHERE id = ?`)
        .get(orphanCaseId) as { id: string; config_json: string; updated_at: string } | undefined;
      if (!cRow) continue;
      const config = parseJsonObject(cRow.config_json);
      const existingWakes = normalizePendingWakesList(config['pendingWakes'], cRow.id, cRow.updated_at);
      const existingLogicalIds = new Set(existingWakes.map(getPendingWakeLogicalId));
      const extraWakes: PendingWake[] = [];
      for (const orphanRunId of caseOrphans) {
        const wake: PendingWake = {
          key: `run:${orphanRunId}:unknown`,
          scope: 'run',
          runId: orphanRunId,
          status: 'unknown',
          reason: 'handle_lost',
          createdAt: now,
        };
        const logicalId = getPendingWakeLogicalId(wake);
        if (existingLogicalIds.has(logicalId)) continue;
        extraWakes.push(wake);
        existingLogicalIds.add(logicalId);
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
      .prepare(`SELECT config_json, updated_at FROM cases WHERE id = ?`)
      .get(input.caseId) as { config_json: string; updated_at: string } | undefined;
    if (!row) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${input.caseId}`);
    }
    const config = parseJsonObject(row.config_json);
    const rawExisting = Array.isArray(config['pendingWakes'])
      ? (config['pendingWakes'] as unknown[])
      : [];
    let remaining: PendingWake[];
    if (input.wakeKeys === undefined) {
      remaining = [];
    } else {
      const wakeKeySet = new Set(input.wakeKeys);
      const parsedEntries: Array<{ readonly rawKey: string | null; readonly wake: PendingWake }> = [];
      const clearedLogicalIds = new Set<string>();
      for (const raw of rawExisting) {
        const rawKey =
          raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as Record<string, unknown>)['key'] === 'string'
            ? ((raw as Record<string, unknown>)['key'] as string)
            : null;
        const normalized = normalizePendingWakeEntry(raw, input.caseId, row.updated_at);
        if (!normalized) continue;
        parsedEntries.push({ rawKey, wake: normalized });
        if (wakeKeySet.has(normalized.key) || (rawKey !== null && wakeKeySet.has(rawKey))) {
          clearedLogicalIds.add(getPendingWakeLogicalId(normalized));
        }
      }
      remaining = [];
      const seenLogicalIds = new Set<string>();
      for (const { rawKey, wake } of parsedEntries) {
        const logicalId = getPendingWakeLogicalId(wake);
        if (
          wakeKeySet.has(wake.key) ||
          (rawKey !== null && wakeKeySet.has(rawKey)) ||
          clearedLogicalIds.has(logicalId) ||
          seenLogicalIds.has(logicalId)
        ) {
          continue;
        }
        seenLogicalIds.add(logicalId);
        remaining.push(wake);
      }
    }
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
