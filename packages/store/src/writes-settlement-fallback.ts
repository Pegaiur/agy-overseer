// packages/store/src/writes-settlement-fallback.ts — 独立最小故障结算单事务（同实例在途守卫、留全锁不退预算与延迟切案）

import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  isActiveRunStatus,
  type CaseState,
  type CaseTemplate,
  type RunStatus,
  type StoreSettlementFallbackPortInput,
  type StoreSettlementFallbackPortResult,
} from '@ovsr/protocol';
import { parseJsonObject, runImmediateTransaction, type SqliteDatabaseLike } from './db-types.ts';
import { resolveRunStageFromInput } from './writes-case-reserve.ts';
import {
  hasActiveNonInlineSiblingsInSegment,
  insertSystemControlPost,
} from './writes-advance-helpers.ts';
import {
  formatTerminalRunActivityText,
  mergeResultWithForcedUnknownDiagnostics,
} from './writes-primitives.ts';

export type CommitSettlementFallbackInput = StoreSettlementFallbackPortInput;

/**
 * 最小故障结算单事务：
 * - 仅针对本实例仍在途 Run 落 unknown / settlement_failed、`released_at = NULL` 留全锁（写锁/会话键/记忆键全留）、不退预算与 hold；
 * - 已终态或异实例立即停止写入并返回 applied: false；
 * - 轮内子 Run 仅结子 Run 并返回 parentRunId 供上层通知父方，绝不改写 Case；
 * - 非轮内 Run 仅在属当前 running segment 且无其他活跃非轮内兄弟时切案至 waiting/fault，尚有活跃兄弟则延迟切案。
 */
export function commitSettlementFallbackTx(
  db: SqliteDatabaseLike,
  input: CommitSettlementFallbackInput,
): StoreSettlementFallbackPortResult {
  const now = input.now ?? new Date().toISOString();
  const fallbackReason =
    typeof input.reason === 'string' && input.reason.trim().length > 0
      ? input.reason.trim()
      : 'settlement_failed';

  return runImmediateTransaction(db, () => {
    const run = db
      .prepare(
        `SELECT id, case_id, segment, member_id, adapter, purpose, instance_id,
                status, reason, input_json, result_json
         FROM runs WHERE id = ?`,
      )
      .get(input.runId) as
      | {
          id: string;
          case_id: string;
          segment: number;
          member_id: string;
          adapter: string;
          purpose: string;
          instance_id: string;
          status: string;
          reason: string | null;
          input_json: string;
          result_json: string | null;
        }
      | undefined;

    if (!run) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${input.runId}`);
    }

    const caseRow = db
      .prepare(`SELECT id, template, state, revision, segment FROM cases WHERE id = ?`)
      .get(run.case_id) as
      | {
          id: string;
          template: CaseTemplate;
          state: CaseState;
          revision: number;
          segment: number;
        }
      | undefined;

    if (!caseRow) {
      throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${run.case_id}`);
    }

    const runInputObj = parseJsonObject(run.input_json);
    const isInlinePeerChild = runInputObj['inlinePeerAsk'] === true;
    const parentRunId =
      isInlinePeerChild && typeof runInputObj['parentRunId'] === 'string'
        ? (runInputObj['parentRunId'] as string)
        : null;

    // 已终态或异实例立即停止写入，绝不覆写既有事实或跨实例越权结算
    if (run.instance_id !== input.instanceId || !isActiveRunStatus(run.status)) {
      return {
        applied: false,
        caseId: caseRow.id,
        runId: run.id,
        segment: run.segment,
        runStatus: run.status as RunStatus,
        reason: run.reason,
        caseState: caseRow.state,
        revision: caseRow.revision,
        isInlinePeerChild,
        parentRunId,
        transitionedCase: false,
        deferredCaseTransition: false,
      };
    }

    const diagnosticPatch: Record<string, unknown> = {
      settlementFallback: true,
      ...(typeof input.diagnosticMessage === 'string' && input.diagnosticMessage.trim().length > 0
        ? { diagnosticMessage: input.diagnosticMessage.trim() }
        : {}),
    };
    const mergedResult = mergeResultWithForcedUnknownDiagnostics(
      parseJsonObject(run.result_json),
      diagnosticPatch,
      { status: run.status, reason: run.reason },
    );

    // 保留全部锁（writer_run_id / session_key / memory_key）且 released_at = NULL，严禁退还预算或 hold
    db.prepare(
      `UPDATE runs
       SET status = 'unknown',
           reason = ?,
           activity_text = ?,
           result_json = ?,
           updated_at = ?,
           ended_at = ?,
           released_at = NULL
       WHERE id = ?`,
    ).run(
      fallbackReason,
      formatTerminalRunActivityText('unknown', run.adapter),
      JSON.stringify(mergedResult),
      now,
      now,
      run.id,
    );

    if (isInlinePeerChild) {
      return {
        applied: true,
        caseId: caseRow.id,
        runId: run.id,
        segment: run.segment,
        runStatus: 'unknown',
        reason: fallbackReason,
        caseState: caseRow.state,
        revision: caseRow.revision,
        isInlinePeerChild: true,
        parentRunId,
        transitionedCase: false,
        deferredCaseTransition: false,
      };
    }

    const isCurrentRunningSegment =
      caseRow.state === 'running' && run.segment === caseRow.segment;
    if (!isCurrentRunningSegment) {
      return {
        applied: true,
        caseId: caseRow.id,
        runId: run.id,
        segment: run.segment,
        runStatus: 'unknown',
        reason: fallbackReason,
        caseState: caseRow.state,
        revision: caseRow.revision,
        isInlinePeerChild: false,
        parentRunId: null,
        transitionedCase: false,
        deferredCaseTransition: false,
      };
    }

    // 尚有活跃非轮内兄弟时延迟切案，交由最后一个兄弟结算时由本段故障守卫统一收口
    if (
      hasActiveNonInlineSiblingsInSegment(db, caseRow.id, caseRow.segment, run.id, [
        'starting',
        'running',
        'stopping',
      ])
    ) {
      return {
        applied: true,
        caseId: caseRow.id,
        runId: run.id,
        segment: run.segment,
        runStatus: 'unknown',
        reason: fallbackReason,
        caseState: 'running',
        revision: caseRow.revision,
        isInlinePeerChild: false,
        parentRunId: null,
        transitionedCase: false,
        deferredCaseTransition: true,
      };
    }

    const nextRev = caseRow.revision + 1;
    const runStageInfo = resolveRunStageFromInput(run.input_json, caseRow.template, run.purpose);
    const faultFact = buildProtocolExitFact({
      class: 'fault',
      reason: fallbackReason,
      anchor: {
        stage: runStageInfo.stage,
        ...(runStageInfo.cycle !== undefined ? { cycle: runStageInfo.cycle } : {}),
        sourceRunId: run.id,
      },
    });
    db.prepare(
      `UPDATE cases SET state = 'waiting', reason = ?, revision = ?, updated_at = ? WHERE id = ?`,
    ).run(faultFact.reason, nextRev, now, caseRow.id);
    insertSystemControlPost(
      db,
      caseRow.id,
      caseRow.segment,
      `sys:settle-fallback:${run.id}:r${nextRev}`,
      { action: 'pause', source: 'settlement_fallback', runId: run.id, exit: faultFact },
      {
        caseId: caseRow.id,
        runId: run.id,
        state: 'waiting',
        revision: nextRev,
        reason: faultFact.reason,
        exit: faultFact,
      },
      now,
    );

    return {
      applied: true,
      caseId: caseRow.id,
      runId: run.id,
      segment: run.segment,
      runStatus: 'unknown',
      reason: fallbackReason,
      caseState: 'waiting',
      revision: nextRev,
      isInlinePeerChild: false,
      parentRunId: null,
      transitionedCase: true,
      deferredCaseTransition: false,
    };
  });
}
