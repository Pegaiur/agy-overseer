// packages/store/src/writes-advance.ts — 多成员结算推进、规划期容错与 SAVEPOINT ovsr_advance_sp 精确局部回滚

import crypto from 'node:crypto';
import {
  ContractError, ERROR_CODES, buildProtocolExitFact, isActiveRunStatus,
  type CaseTemplate, type ProtocolExitFact, type ProtocolTurnContext,
  type RunAccess, type SendState, type StopEvidence, type TerminalRunStatus,
} from '@ovsr/protocol';
import { isStopEvidenceSettled } from '@ovsr/platform';
import {
  mergePatchObject, parseJsonArray, parseJsonObject, runImmediateTransaction, type SqliteDatabaseLike,
} from './db-types.ts';
import {
  consumeReturnHold, parseReturnHolds, refundReturnHold, reserveReturnHold,
  restoreReturnHoldOnPreSendFailure, serializeReturnHolds,
} from './return-holds.ts';
import { buildBlindVisibilityContext } from './visibility.ts';
import { checkSessionAndMemoryConflicts, normalizeMemoryResourceKey, normalizeSessionResourceKey } from './session-keys.ts';
import { acquireWorkspaceWriteLock } from './workspace-locks.ts';
import {
  hasActiveSiblingsInNonBlindConsult, isRecoverableReservationError,
  recordDeferredPeerFailure, resolveRunStageFromInput,
} from './writes-case-reserve.ts';
import { formatTerminalRunActivityText, mergeResultWithForcedUnknownDiagnostics } from './writes-settle.ts';
import { cleanPendingThreadOnRealBind, syncRunBindingColumns } from './binding-sync.ts';
import { stripDeliveredBindingKeys } from './writes-start-run.ts';

export interface AdvanceBroadcastSpec {
  readonly kind: 'gather' | 'ask_gather';
  readonly refPostId: number;
  readonly toMembers?: readonly string[];
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface AdvanceRunReservationSpec {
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

export interface AdvanceReservationPlan {
  readonly kind: 'solicit' | 'ask_peer' | 'ask_return' | 'handover' | 'rework' | 'turn';
  readonly existingTriggerPostId?: number;
  readonly triggerPost?: {
    readonly kind: 'question' | 'note';
    readonly fromMember?: string | null;
    readonly toMembers?: readonly string[] | null;
    readonly refPostId?: number | null;
    readonly sourceRunId?: string | null;
    readonly payload: Readonly<Record<string, unknown>>;
  };
  readonly setCurrentQ?: boolean;
  readonly independentReview?: boolean;
  readonly askReturnPostId?: number;
  readonly runs: readonly AdvanceRunReservationSpec[];
  readonly stage: ProtocolTurnContext['stage'];
  readonly cycle?: number;
  readonly deliveryPostId?: number;
  readonly solicitPostId?: number;
}

export interface AskHumanPostSpec {
  readonly fromMember: string;
  readonly sourceRunId: string;
  readonly refPostId?: number | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface AdvancePlanOutcome {
  readonly broadcast?: AdvanceBroadcastSpec;
  readonly askHumanPost?: AskHumanPostSpec;
  readonly askHumanPosts?: readonly AskHumanPostSpec[];
  readonly refundAskPostIds?: readonly number[];
  readonly recordDeferredPeerFailureReason?: string;
  readonly recordDeferredPeerFailureMeta?: { readonly askerMemberIds?: readonly string[]; readonly sourceRunId?: string };
  readonly isIntermediatePeerAction?: boolean;
  readonly reserve?: AdvanceReservationPlan;
  readonly transitionToWaiting?: { readonly exitFact: ProtocolExitFact };
  readonly transitionToClosed?: { readonly exitFact: ProtocolExitFact };
}

export interface SettleAndAdvanceInput {
  readonly runId: string;
  readonly instanceId: string;
  readonly status: TerminalRunStatus;
  readonly reason?: string | null;
  readonly bindingPatch?: Readonly<Record<string, unknown>>;
  readonly result?: Readonly<Record<string, unknown>>;
  readonly stopEvidence?: StopEvidence | null;
  readonly stoppedDuringSettlement?: boolean;
  readonly preStartBlocked?: boolean;
  readonly refundBudget?: boolean;
  readonly usedReturnHoldAskPostId?: number;
  readonly reply?: { readonly refPostId: number; readonly payload: Readonly<Record<string, unknown>> } | null;
  readonly delivery?: {
    readonly payload: Readonly<Record<string, unknown>>;
    /** 显式标为 false 时归档交付但绝不推进 current_v（如返工未生效/失败归档）。 */
    readonly effective?: boolean;
  } | null;
  readonly planAdvance?: (ctx: {
    readonly caseId: string;
    readonly segment: number;
    readonly currentV: number;
    readonly currentQ: number;
    readonly remainingRuns: number;
    readonly deliveryPostId: number | null;
    readonly replyPostId: number | null;
    readonly effectiveStatus: TerminalRunStatus;
  }) => AdvancePlanOutcome | null;
  /** 仅用于测试在 SAVEPOINT ovsr_advance_sp 内精确注入故障。 */
  readonly injectSavepointError?: () => void;
  readonly now?: string;
}

export interface SettleAndAdvanceResult {
  readonly caseId: string;
  readonly runId: string;
  readonly runStatus: TerminalRunStatus;
  readonly reason: string | null;
  readonly caseState: string;
  readonly revision: number;
  readonly currentV: number;
  readonly currentQ: number;
  readonly remainingRuns: number;
  readonly deliveryPostId: number | null;
  readonly replyPostId: number | null;
  readonly broadcastPostId: number | null;
  readonly reservedRunIds: readonly string[];
  readonly savepointRolledBack: boolean;
  readonly exitFact: ProtocolExitFact | null;
  readonly idempotentReplay: boolean;
}

const INVALID_DELIVERY_WAIT_REASONS: ReadonlySet<string> = new Set([
  'rework_no_change',
  'rework_disputed',
  'rework_outcome_missing',
  'ask_human',
  'invalid_action',
  'action_parse_incomplete',
  'review_unverified',
  'blind_review_pending',
]);

function insertSystemControlPost(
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

/**
 * 单外层 BEGIN IMMEDIATE 事务执行 Run 结算 + 规划期容错 + 外层落盘广播 + SAVEPOINT ovsr_advance_sp 局部回滚：
 * - 仅当前 running segment 的有效 completed delivery 推进 current_v = deliveryPostId（无效返工不推进）；
 * - 无论是否 unknown，stoppedDuringSettlement 均阻断广播与新派发；
 * - planAdvance 抛出可恢复错误时保留结算与交付事实（不标记 savepointRolledBack）；
 * - SAVEPOINT 前置盲审检查与全表工作区重叠路径写锁校验；非盲 consult 仍有活跃兄弟时延迟退出。
 */
export function settleRunAndAdvanceWithSavepointTx(
  db: SqliteDatabaseLike,
  input: SettleAndAdvanceInput,
): SettleAndAdvanceResult {
  const now = input.now ?? new Date().toISOString();

  return runImmediateTransaction(db, () => {
    const run = db
      .prepare(
        `SELECT id, case_id, segment, workspace_id, member_id, adapter, purpose, instance_id, status, reason,
                send_state, started_at, turn_id, session_key, input_json, execution_json, binding_json, result_json
         FROM runs WHERE id = ?`,
      )
      .get(input.runId) as
      | {
          id: string; case_id: string; segment: number; workspace_id: string | null;
          member_id: string; adapter: string; purpose: string; instance_id: string; status: string; reason: string | null;
          send_state: SendState; started_at: string | null; turn_id: string | null; session_key: string | null;
          input_json: string; execution_json: string; binding_json: string; result_json: string | null;
        }
      | undefined;

    if (!run) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到运行记录：${input.runId}`);
    if (run.instance_id !== input.instanceId) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, `实例不匹配，拒绝结算 ${run.id}。`, { reason: 'stale_instance' });
    }

    const caseRow = db
      .prepare(
        `SELECT id, template, state, revision, segment, remaining_runs, return_holds_json,
                config_json, members_json, current_v, current_q
         FROM cases WHERE id = ?`,
      )
      .get(run.case_id) as
      | {
          id: string; template: CaseTemplate; state: string; revision: number; segment: number;
          remaining_runs: number; return_holds_json: string; config_json: string; members_json: string;
          current_v: number; current_q: number;
        }
      | undefined;
    if (!caseRow) throw new ContractError(ERROR_CODES.NOT_FOUND, `找不到 Case：${run.case_id}`);

    const reqCancelBefore = input.status === 'cancelled' && input.reason === 'cancelled_before_send';
    const isCancelledBeforeSend = reqCancelBefore && run.send_state === 'none';
    const isUnstartedBound =
      run.send_state === 'bound' && run.started_at === null && run.turn_id === null;
    const isPreStartBlocked =
      input.preStartBlocked === true && (run.send_state === 'none' || isUnstartedBound);
    const hasUnsettled = input.stopEvidence != null && !isStopEvidenceSettled(input.stopEvidence);

    const preReason: string | null =
      reqCancelBefore && !isCancelledBeforeSend ? 'cancelled_after_send' : (input.reason ?? null);
    let effectiveStatus: TerminalRunStatus = input.status;
    let effectiveReason: string | null = preReason;
    if (hasUnsettled) {
      effectiveStatus = 'unknown';
      effectiveReason = input.stopEvidence?.residualRisk ?? 'unsettled_process';
    }
    const isUnknown = effectiveStatus === 'unknown';

    // 先算 effectiveStatus 再做相同终态幂等校验，确保未停稳强降 unknown 后的同参重放正常幂等而非误报冲突
    if (!isActiveRunStatus(run.status)) {
      if (run.status === effectiveStatus) {
        return {
          caseId: caseRow.id, runId: run.id, runStatus: run.status as TerminalRunStatus,
          reason: run.reason,
          caseState: caseRow.state, revision: caseRow.revision, currentV: caseRow.current_v,
          currentQ: caseRow.current_q, remainingRuns: caseRow.remaining_runs,
          deliveryPostId: null, replyPostId: null, broadcastPostId: null,
          reservedRunIds: [], savepointRolledBack: false, exitFact: null, idempotentReplay: true,
        };
      }
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        `运行 ${run.id} 已处于冲突终态 ${run.status}，拒绝改为 ${effectiveStatus}。`,
        { reason: 'terminal_status_conflict' },
      );
    }

    const effBinding =
      run.send_state === 'none' || isPreStartBlocked
        ? stripDeliveredBindingKeys(input.bindingPatch)
        : input.bindingPatch;
    const mergedBinding = cleanPendingThreadOnRealBind(
      mergePatchObject(parseJsonObject(run.binding_json), effBinding),
      effBinding,
    );
    const synced = syncRunBindingColumns(db, run, mergedBinding, {
      enforceConflictCheck: isUnknown,
      skipSessionKeyDerivation: isPreStartBlocked || (!isUnknown && isCancelledBeforeSend),
    });
    const resultPatch = { ...(input.result ?? {}), ...(input.stopEvidence !== undefined ? { stopEvidence: input.stopEvidence } : {}) };
    const mergedResult = hasUnsettled && input.status !== 'unknown'
      ? mergeResultWithForcedUnknownDiagnostics(parseJsonObject(run.result_json), resultPatch, { status: input.status, reason: preReason })
      : mergePatchObject(parseJsonObject(run.result_json), resultPatch);

    db.prepare(
      `UPDATE runs SET status = ?, reason = ?, activity_text = ?, execution_json = ?, binding_json = ?,
       session_key = ?, turn_id = ?, result_json = ?, updated_at = ?, ended_at = ?, released_at = ? WHERE id = ?`,
    ).run(
      effectiveStatus, effectiveReason, formatTerminalRunActivityText(effectiveStatus, run.adapter),
      synced.executionJson, JSON.stringify(mergedBinding), synced.sessionKey, synced.turnId,
      JSON.stringify(mergedResult), now, now, isUnknown ? null : now, run.id,
    );

    if (!isUnknown && run.workspace_id) {
      db.prepare(`UPDATE workspaces SET writer_run_id = NULL, updated_at = ? WHERE id = ? AND writer_run_id = ?`)
        .run(now, run.workspace_id, run.id);
      // 在途写者于 Case 关闭后确认停稳：同步清除空闲 owner_case_id，避免已闭案永久霸占工作区写锁（unknown 占位照常保留）
      if (caseRow.state === 'closed') {
        db.prepare(
          `UPDATE workspaces SET owner_case_id = NULL, updated_at = ?
           WHERE id = ? AND owner_case_id = ? AND writer_run_id IS NULL`,
        ).run(now, run.workspace_id, caseRow.id);
      }
    }

    let holds = parseReturnHolds(caseRow.return_holds_json);
    let remainingRuns = caseRow.remaining_runs;
    const isPreSendFail = !isUnknown && (isCancelledBeforeSend || isPreStartBlocked);

    if (isPreSendFail && input.usedReturnHoldAskPostId !== undefined) {
      const restored = restoreReturnHoldOnPreSendFailure(holds, input.usedReturnHoldAskPostId);
      holds = restored.nextHolds;
    } else if (!isUnknown && (input.refundBudget === true || isPreSendFail)) {
      remainingRuns += 1;
    }

    const isCurrentRunningSegment = caseRow.state === 'running' && run.segment === caseRow.segment;
    const runStageInfo = resolveRunStageFromInput(run.input_json, caseRow.template, run.purpose);

    let replyPostId: number | null = null;
    if (input.reply) {
      const rIns = db
        .prepare(`INSERT INTO posts (case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json, created_at) VALUES (?, ?, 'reply', ?, ?, ?, ?, ?)`)
        .run(run.case_id, run.segment, run.member_id, input.reply.refPostId, run.id, JSON.stringify(input.reply.payload), now);
      replyPostId = Number(rIns.lastInsertRowid);
    }

    let deliveryPostId: number | null = null;
    let currentV = caseRow.current_v;
    const deliveryRequestedEffective = input.delivery?.effective !== false;
    if (input.delivery) {
      // 初始落库 effective: false；仅在 commitEffectiveDeliveryV 确认推进 current_v 后再标记 effective: true，防止 stoppedDuringSettlement 留下未核验交付被 close(acceptVersion) 误采纳
      const dIns = db
        .prepare(`INSERT INTO posts (case_id, segment, kind, from_member, source_run_id, payload_json, created_at) VALUES (?, ?, 'delivery', ?, ?, ?, ?)`)
        .run(run.case_id, run.segment, run.member_id, run.id, JSON.stringify({ ...input.delivery.payload, effective: false }), now);
      deliveryPostId = Number(dIns.lastInsertRowid);
    }

    db.prepare(`UPDATE cases SET remaining_runs = ?, return_holds_json = ?, updated_at = ? WHERE id = ?`)
      .run(remainingRuns, serializeReturnHolds(holds), now, caseRow.id);

    const isInlinePeerChild = parseJsonObject(run.input_json)['inlinePeerAsk'] === true;
    // 轮内 peer-ask 子 Run 结算绝不独立推进或改写 Case 状态（含 stoppedDuringSettlement 隔离）
    if (isInlinePeerChild || !isCurrentRunningSegment) {
      return {
        caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: caseRow.state,
        revision: caseRow.revision, currentV, currentQ: caseRow.current_q, remainingRuns,
        deliveryPostId, replyPostId, broadcastPostId: null, reservedRunIds: [],
        savepointRolledBack: false, exitFact: null, idempotentReplay: false,
      };
    }

    // 结算中已停止（含强降 unknown 情形）：严禁继续进入 planAdvance 广播或派发；
    // 若同段仍有其他未停止（非 stopping）的非轮内兄弟 Run 在途，暂不提前翻 waiting，让其余在途兄弟正常收尾
    if (input.stoppedDuringSettlement === true) {
      const otherUnstoppedSiblings = (
        db
          .prepare(
            `SELECT input_json FROM runs
             WHERE case_id = ? AND segment = ? AND id != ? AND status IN ('starting', 'running')`,
          )
          .all(caseRow.id, caseRow.segment, run.id) as Array<{ input_json: string }>
      ).some((r) => parseJsonObject(r.input_json)['inlinePeerAsk'] !== true);
      if (otherUnstoppedSiblings) {
        return {
          caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: caseRow.state,
          revision: caseRow.revision, currentV, currentQ: caseRow.current_q, remainingRuns,
          deliveryPostId, replyPostId, broadcastPostId: null, reservedRunIds: [],
          savepointRolledBack: false, exitFact: null, idempotentReplay: false,
        };
      }
      const nextRev = caseRow.revision + 1;
      const stopFact = buildProtocolExitFact({
        class: isUnknown ? 'fault' : 'interrupted',
        reason: isUnknown ? 'run_unknown' : 'stopped_during_settlement',
        anchor: {
          stage: runStageInfo.stage,
          ...(runStageInfo.cycle !== undefined ? { cycle: runStageInfo.cycle } : {}),
          sourceRunId: run.id,
          ...(deliveryPostId ? { deliveryPostId } : {}),
        },
      });
      db.prepare(`UPDATE cases SET state = 'waiting', reason = ?, revision = ?, updated_at = ? WHERE id = ?`)
        .run(stopFact.reason, nextRev, now, caseRow.id);
      insertSystemControlPost(
        db, caseRow.id, run.segment, `sys:settle:${run.id}:r${nextRev}`,
        { action: 'pause', source: 'settlement', stoppedDuringSettlement: true, exit: stopFact },
        { caseId: caseRow.id, state: 'waiting', revision: nextRev, exit: stopFact }, now,
      );
      return {
        caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: 'waiting',
        revision: nextRev, currentV, currentQ: caseRow.current_q, remainingRuns,
        deliveryPostId, replyPostId, broadcastPostId: null, reservedRunIds: [],
        savepointRolledBack: false, exitFact: stopFact, idempotentReplay: false,
      };
    }

    // 2. 规划期（外层事务内、SAVEPOINT 外）：可恢复错误保留结算与交付事实，不标记 savepointRolledBack
    const commitEffectiveDeliveryV = (planOutcome: AdvancePlanOutcome | null | undefined): void => {
      if (!deliveryPostId) return;
      const waitReason = planOutcome?.transitionToWaiting?.exitFact.reason;
      const isIntermediatePeerAction =
        planOutcome?.isIntermediatePeerAction === true ||
        planOutcome?.reserve?.kind === 'ask_peer' ||
        planOutcome?.reserve?.kind === 'handover';
      const invalidated =
        isIntermediatePeerAction ||
        (waitReason !== undefined && INVALID_DELIVERY_WAIT_REASONS.has(waitReason));
      const isValid = effectiveStatus === 'completed' && deliveryRequestedEffective && !invalidated;
      if (isValid && input.delivery) {
        currentV = deliveryPostId;
        db.prepare(`UPDATE posts SET payload_json = ? WHERE id = ?`).run(
          JSON.stringify({ ...input.delivery.payload, effective: true }),
          deliveryPostId,
        );
        db.prepare(`UPDATE cases SET current_v = ?, updated_at = ? WHERE id = ?`).run(currentV, now, caseRow.id);
      }
    };

    let plan: AdvancePlanOutcome | null | undefined;
    try {
      plan = input.planAdvance?.({
        caseId: caseRow.id, segment: caseRow.segment, currentV, currentQ: caseRow.current_q,
        remainingRuns, deliveryPostId, replyPostId, effectiveStatus,
      });
    } catch (err) {
      const check = isRecoverableReservationError(err);
      if (!check.recoverable) throw err;
      commitEffectiveDeliveryV(null);
      if (hasActiveSiblingsInNonBlindConsult(db, caseRow, run.id)) {
        recordDeferredPeerFailure(db, caseRow.id, caseRow.config_json, check.reason, now, {
          segment: caseRow.segment,
          solicitPostId: caseRow.current_q,
        });
        return {
          caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: 'running',
          revision: caseRow.revision, currentV, currentQ: caseRow.current_q, remainingRuns,
          deliveryPostId, replyPostId, broadcastPostId: null, reservedRunIds: [],
          savepointRolledBack: false, exitFact: null, idempotentReplay: false,
        };
      }
      const nextRev = caseRow.revision + 1;
      const planErrFact = buildProtocolExitFact({
        class: check.isBudget ? 'needs_ruling' : 'fault',
        reason: check.reason,
        anchor: {
          stage: runStageInfo.stage,
          ...(runStageInfo.cycle !== undefined ? { cycle: runStageInfo.cycle } : {}),
          sourceRunId: run.id,
          ...(deliveryPostId ? { deliveryPostId } : {}),
        },
      });
      db.prepare(`UPDATE cases SET state = 'waiting', reason = ?, revision = ?, updated_at = ? WHERE id = ?`)
        .run(planErrFact.reason, nextRev, now, caseRow.id);
      insertSystemControlPost(
        db, caseRow.id, caseRow.segment, `sys:plan-err:${run.id}:r${nextRev}`,
        { action: 'pause', source: 'plan_advance_recoverable', exit: planErrFact },
        { caseId: caseRow.id, state: 'waiting', revision: nextRev, exit: planErrFact }, now,
      );
      return {
        caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: 'waiting',
        revision: nextRev, currentV, currentQ: caseRow.current_q, remainingRuns,
        deliveryPostId, replyPostId, broadcastPostId: null, reservedRunIds: [],
        savepointRolledBack: false, exitFact: planErrFact, idempotentReplay: false,
      };
    }

    commitEffectiveDeliveryV(plan);

    if (!plan) {
      return {
        caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: caseRow.state,
        revision: caseRow.revision, currentV, currentQ: caseRow.current_q, remainingRuns,
        deliveryPostId, replyPostId, broadcastPostId: null, reservedRunIds: [],
        savepointRolledBack: false, exitFact: null, idempotentReplay: false,
      };
    }

    if (plan.refundAskPostIds && plan.refundAskPostIds.length > 0) {
      let refundedTotal = 0;
      for (const askId of plan.refundAskPostIds) {
        const res = refundReturnHold(holds, askId);
        holds = res.nextHolds;
        refundedTotal += res.refunded;
      }
      if (refundedTotal > 0) {
        remainingRuns += refundedTotal;
        db.prepare(`UPDATE cases SET remaining_runs = ?, return_holds_json = ?, updated_at = ? WHERE id = ?`)
          .run(remainingRuns, serializeReturnHolds(holds), now, caseRow.id);
      }
    }

    let broadcastPostId: number | null = null;
    if (plan.broadcast) {
      const bIns = db
        .prepare(`INSERT INTO posts (case_id, segment, kind, to_members_json, ref_post_id, payload_json, created_at) VALUES (?, ?, 'gather', ?, ?, ?, ?)`)
        .run(caseRow.id, caseRow.segment, plan.broadcast.toMembers ? JSON.stringify(plan.broadcast.toMembers) : null, plan.broadcast.refPostId, JSON.stringify({ ...plan.broadcast.payload, kind: plan.broadcast.kind }), now);
      broadcastPostId = Number(bIns.lastInsertRowid);
    }

    const askHumanSpecs: readonly AskHumanPostSpec[] =
      plan.askHumanPosts && plan.askHumanPosts.length > 0 ? plan.askHumanPosts : plan.askHumanPost ? [plan.askHumanPost] : [];
    const createdAskHumanPostIds: number[] = [];
    for (const qSpec of askHumanSpecs) {
      const qIns = db
        .prepare(`INSERT INTO posts (case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json, created_at) VALUES (?, ?, 'question', ?, ?, ?, ?, ?)`)
        .run(caseRow.id, caseRow.segment, qSpec.fromMember, qSpec.refPostId ?? null, qSpec.sourceRunId, JSON.stringify({ ...qSpec.payload, kind: 'ask_human' }), now);
      createdAskHumanPostIds.push(Number(qIns.lastInsertRowid));
    }

    if (plan.recordDeferredPeerFailureReason) {
      recordDeferredPeerFailure(db, caseRow.id, caseRow.config_json, plan.recordDeferredPeerFailureReason, now, {
        segment: caseRow.segment, solicitPostId: caseRow.current_q,
        ...(plan.recordDeferredPeerFailureMeta?.askerMemberIds ? { askerMemberIds: plan.recordDeferredPeerFailureMeta.askerMemberIds } : {}),
        ...(createdAskHumanPostIds.length > 0 ? { questionPostIds: createdAskHumanPostIds } : {}),
        ...(plan.recordDeferredPeerFailureMeta?.sourceRunId ? { sourceRunId: plan.recordDeferredPeerFailureMeta.sourceRunId } : {}),
      });
    }

    if (!plan.reserve) {
      if (plan.transitionToWaiting || plan.transitionToClosed) {
        const targetState = plan.transitionToClosed ? 'closed' : 'waiting';
        const rawFact = (plan.transitionToClosed ?? plan.transitionToWaiting)!.exitFact;
        const mergedQIds = [
          ...(rawFact.anchor.questionPostIds ?? []),
          ...createdAskHumanPostIds,
        ].filter((id, idx, arr) => arr.indexOf(id) === idx);
        const anchorBroadcastId =
          broadcastPostId !== null && plan.broadcast?.kind !== 'ask_gather' ? broadcastPostId : null;
        const fact = buildProtocolExitFact({
          class: rawFact.class,
          reason: rawFact.reason,
          anchor: {
            ...rawFact.anchor,
            ...(deliveryPostId && !rawFact.anchor.deliveryPostId ? { deliveryPostId } : {}),
            ...(anchorBroadcastId && !rawFact.anchor.broadcastPostId ? { broadcastPostId: anchorBroadcastId } : {}),
            ...(mergedQIds.length > 0 ? { questionPostIds: mergedQIds } : {}),
          },
        });
        const nextRev = caseRow.revision + 1;
        db.prepare(
          `UPDATE cases SET state = ?, reason = ?, revision = ?, updated_at = ?, closed_at = ? WHERE id = ?`,
        ).run(targetState, fact.reason, nextRev, now, targetState === 'closed' ? now : null, caseRow.id);
        if (targetState === 'closed') {
          db.prepare(`UPDATE workspaces SET owner_case_id = NULL, updated_at = ? WHERE owner_case_id = ? AND writer_run_id IS NULL`)
            .run(now, caseRow.id);
        }
        insertSystemControlPost(
          db, caseRow.id, caseRow.segment, `sys:settle:${run.id}:r${nextRev}`,
          { action: targetState === 'closed' ? 'close' : 'pause', source: 'settlement', exit: fact },
          { caseId: caseRow.id, state: targetState, revision: nextRev, exit: fact }, now,
        );
        return {
          caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: targetState,
          revision: nextRev, currentV, currentQ: caseRow.current_q, remainingRuns,
          deliveryPostId, replyPostId, broadcastPostId, reservedRunIds: [],
          savepointRolledBack: false, exitFact: fact, idempotentReplay: false,
        };
      }
      return {
        caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: caseRow.state,
        revision: caseRow.revision, currentV, currentQ: caseRow.current_q, remainingRuns,
        deliveryPostId, replyPostId, broadcastPostId, reservedRunIds: [],
        savepointRolledBack: false, exitFact: null, idempotentReplay: false,
      };
    }

    // 3. 仅用 SAVEPOINT ovsr_advance_sp 包围后继预留
    const resPlan = plan.reserve;
    let currentQ = caseRow.current_q;
    const reservedRunIds: string[] = [];

    db.exec('SAVEPOINT ovsr_advance_sp;');
    try {
      const recheck = db.prepare(`SELECT state, segment, remaining_runs, return_holds_json, current_q FROM cases WHERE id = ?`)
        .get(caseRow.id) as { state: string; segment: number; remaining_runs: number; return_holds_json: string; current_q: number };
      if (recheck.state !== 'running' || recheck.segment !== caseRow.segment) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '推进期间 Case 状态或 segment 已变化。', { reason: 'stale_advance' });
      }

      // 在 INSERT 新 triggerPost 之前读取盲审上下文，防止把刚插入且无 Run 的新 Q 误判为 failed_incomplete
      const visBefore = buildBlindVisibilityContext(db, caseRow.id);
      const bbBefore = visBefore.blockingBlind;

      let spRemaining = recheck.remaining_runs;
      let spHolds = parseReturnHolds(recheck.return_holds_json);
      let triggerPostId = resPlan.existingTriggerPostId ?? null;

      if (resPlan.triggerPost) {
        const tp = resPlan.triggerPost;
        const tpPayload = { ...tp.payload, ...(broadcastPostId ? { broadcastPostId } : {}) };
        const tIns = db
          .prepare(
            `INSERT INTO posts (
               case_id, segment, kind, from_member, to_members_json,
               ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)`,
          )
          .run(
            caseRow.id, caseRow.segment, tp.kind, tp.fromMember ?? null,
            tp.toMembers ? JSON.stringify(tp.toMembers) : null,
            tp.refPostId ?? null, tp.sourceRunId ?? null, JSON.stringify(tpPayload), now,
          );
        triggerPostId = Number(tIns.lastInsertRowid);
      }

      // 生产期直连与返工（review_loop 的 implement/rework）必须保留完整评审名册后续额度
      let reservedForFutureReview = 0;
      if (caseRow.template === 'review_loop' && (resPlan.stage === 'implement' || resPlan.stage === 'rework')) {
        const members = parseJsonArray<{ role?: string; access?: string }>(caseRow.members_json);
        reservedForFutureReview = members.filter((m) => m.role === 'reviewer' && m.access === 'read').length;
      }

      if (resPlan.kind === 'ask_peer') {
        const directNeed = resPlan.runs.length + 1;
        const totalRequired = directNeed + reservedForFutureReview;
        if (spRemaining < totalRequired) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `ask_peer 需预扣 ${directNeed} 并保留评审额度 ${reservedForFutureReview}，剩余 ${spRemaining}。`, {
            reason: 'budget_exhausted', details: { reason: 'budget_exhausted', needed: totalRequired, available: spRemaining },
          });
        }
        if (!triggerPostId) throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_peer 缺少 askPostId。');
        spRemaining -= directNeed;
        spHolds = reserveReturnHold(spHolds, triggerPostId, 1);
      } else if (resPlan.kind === 'ask_return') {
        if (!resPlan.askReturnPostId) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, 'ask_return 缺少 askReturnPostId。', {
            reason: 'return_hold_insufficient', details: { reason: 'return_hold_insufficient' },
          });
        }
        spHolds = consumeReturnHold(spHolds, resPlan.askReturnPostId);
      } else {
        const directNeed = resPlan.runs.length;
        const extraReserve = resPlan.kind === 'handover' || resPlan.kind === 'rework' ? reservedForFutureReview : 0;
        const totalRequired = directNeed + extraReserve;
        if (spRemaining < totalRequired) {
          throw new ContractError(ERROR_CODES.INVALID_INPUT, `后继预留需 ${directNeed} 并保留评审额度 ${extraReserve}，剩余 ${spRemaining}。`, {
            reason: 'budget_exhausted', details: { reason: 'budget_exhausted', needed: totalRequired, available: spRemaining },
          });
        }
        spRemaining -= directNeed;
      }

      // 保护 current_q：仅当无阻断盲审（且遇失败旧卷时须为新独立评审）且非 ask_return 才更新 current_q
      let nextQ = recheck.current_q;
      if (resPlan.setCurrentQ && triggerPostId) {
        const currentQFailed = bbBefore.state === 'failed_incomplete' && bbBefore.solicitPostId === recheck.current_q;
        if (!bbBefore.blocked && (!currentQFailed || resPlan.independentReview === true) && resPlan.kind !== 'ask_return') {
          nextQ = triggerPostId;
        }
      }

      const normalizedAdvBatch = resPlan.runs.map((spec) => ({
        adapter: spec.adapter,
        memberId: spec.memberId,
        sessionKey: normalizeSessionResourceKey(spec.sessionKey, spec.adapter),
        pendingThreadId: spec.pendingThreadId ?? null,
        memoryKey: normalizeMemoryResourceKey(spec.memoryKey),
      }));
      checkSessionAndMemoryConflicts(db, normalizedAdvBatch, { currentCaseId: caseRow.id });

      const caseConfigObj = parseJsonObject(caseRow.config_json);
      const memberSnapshotsObj =
        caseConfigObj['memberExecutionSnapshots'] &&
        typeof caseConfigObj['memberExecutionSnapshots'] === 'object' &&
        !Array.isArray(caseConfigObj['memberExecutionSnapshots'])
          ? (caseConfigObj['memberExecutionSnapshots'] as Record<string, Record<string, unknown>>)
          : undefined;

      for (let i = 0; i < resPlan.runs.length; i += 1) {
        const spec = resPlan.runs[i]!;
        const newRunId = spec.runId ?? `run-${crypto.randomUUID()}`;
        const sessionKey = normalizedAdvBatch[i]!.sessionKey;
        const memoryKey = normalizedAdvBatch[i]!.memoryKey;
        const wsId = spec.workspaceId ?? run.workspace_id;
        if (spec.access === 'write' && wsId) {
          acquireWorkspaceWriteLock(db, {
            workspaceId: wsId,
            caseId: caseRow.id,
            runId: newRunId,
            now,
          });
        }

        const resolvedTurnContext = spec.turnContext
          ? {
              ...spec.turnContext,
              ...(resPlan.setCurrentQ && triggerPostId && !spec.turnContext.solicitPostId
                ? { solicitPostId: triggerPostId }
                : {}),
              ...(broadcastPostId && plan.broadcast?.kind === 'gather' && !spec.turnContext.broadcastPostId
                ? { broadcastPostId }
                : {}),
            }
          : undefined;
        const runInput = {
          ...(spec.inputPayload ?? {}),
          ...(resolvedTurnContext ? { turnContext: resolvedTurnContext } : {}),
          ...(resPlan.kind === 'ask_peer' && triggerPostId ? { askPostId: triggerPostId } : {}),
          ...(broadcastPostId ? { broadcastPostId } : {}),
        };
        const initBinding: Record<string, unknown> = {
          ...(spec.initialBinding ?? {}),
          ...(spec.pendingThreadId ? { pendingThreadId: spec.pendingThreadId } : {}),
        };
        const effectiveSnapshot = spec.executionSnapshot ?? memberSnapshotsObj?.[spec.memberId];
        const execJson = effectiveSnapshot ? JSON.stringify(effectiveSnapshot) : '{}';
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

      if (input.injectSavepointError) input.injectSavepointError();

      db.prepare(`UPDATE cases SET remaining_runs = ?, return_holds_json = ?, current_q = ?, updated_at = ? WHERE id = ?`)
        .run(spRemaining, serializeReturnHolds(spHolds), nextQ, now, caseRow.id);

      db.exec('RELEASE SAVEPOINT ovsr_advance_sp;');
      remainingRuns = spRemaining;
      currentQ = nextQ;
    } catch (err) {
      const check = isRecoverableReservationError(err);
      if (!check.recoverable) throw err;
      db.exec('ROLLBACK TO SAVEPOINT ovsr_advance_sp;');
      db.exec('RELEASE SAVEPOINT ovsr_advance_sp;');
      reservedRunIds.length = 0;

      // 非盲 consult 仍有活跃兄弟 Run 时延迟退出，避免提前切为 waiting 丢弃后续齐卷
      if (hasActiveSiblingsInNonBlindConsult(db, caseRow, run.id)) {
        recordDeferredPeerFailure(db, caseRow.id, caseRow.config_json, check.reason, now, {
          segment: caseRow.segment,
          solicitPostId: caseRow.current_q,
        });
        return {
          caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: 'running',
          revision: caseRow.revision, currentV, currentQ: caseRow.current_q, remainingRuns,
          deliveryPostId, replyPostId, broadcastPostId, reservedRunIds: [],
          savepointRolledBack: true, exitFact: null, idempotentReplay: false,
        };
      }

      const waitFact = buildProtocolExitFact({
        class: check.isBudget ? 'needs_ruling' : 'fault',
        reason: check.reason,
        anchor: {
          stage: resPlan.stage,
          ...(resPlan.cycle !== undefined ? { cycle: resPlan.cycle } : {}),
          sourceRunId: run.id,
          ...(deliveryPostId ?? resPlan.deliveryPostId ? { deliveryPostId: deliveryPostId ?? resPlan.deliveryPostId } : {}),
          ...(resPlan.solicitPostId ? { solicitPostId: resPlan.solicitPostId } : {}),
          ...(broadcastPostId ? { broadcastPostId } : {}),
        },
      });
      const nextRev = caseRow.revision + 1;
      db.prepare(`UPDATE cases SET state = 'waiting', reason = ?, revision = ?, updated_at = ? WHERE id = ?`)
        .run(waitFact.reason, nextRev, now, caseRow.id);
      insertSystemControlPost(
        db, caseRow.id, caseRow.segment, `sys:settle-sp:${run.id}:r${nextRev}`,
        { action: 'pause', source: 'savepoint_rollback', reserveKind: resPlan.kind, exit: waitFact },
        { caseId: caseRow.id, state: 'waiting', revision: nextRev, reserveKind: resPlan.kind, exit: waitFact, savepointRolledBack: true }, now,
      );

      return {
        caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: 'waiting',
        revision: nextRev, currentV, currentQ: caseRow.current_q, remainingRuns,
        deliveryPostId, replyPostId, broadcastPostId, reservedRunIds: [],
        savepointRolledBack: true, exitFact: waitFact, idempotentReplay: false,
      };
    }

    return {
      caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason, caseState: 'running',
      revision: caseRow.revision, currentV, currentQ, remainingRuns,
      deliveryPostId, replyPostId, broadcastPostId, reservedRunIds,
      savepointRolledBack: false, exitFact: null, idempotentReplay: false,
    };
  });
}
