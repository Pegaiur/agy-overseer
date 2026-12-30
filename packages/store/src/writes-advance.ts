// packages/store/src/writes-advance.ts — 多成员结算推进、规划期容错与 SAVEPOINT ovsr_advance_sp 精确局部回滚

import {
  ContractError, ERROR_CODES, buildProtocolExitFact, isActiveRunStatus,
  type CaseTemplate, type ProtocolExitFact, type ProtocolTurnContext,
  type RunAccess, type SendState, type StopEvidence, type TerminalRunStatus,
} from '@ovsr/protocol';
import type { RealpathResolver } from '@ovsr/platform';
import {
  parseJsonObject, runImmediateTransaction, type SqliteDatabaseLike,
} from './db-types.ts';
import { releaseIdleWorkspaceOwnershipForCaseInTx } from './workspace-locks.ts';
import { preResolveWorkspaceAliasesRead } from './workspace-lookup.ts';
import {
  parseReturnHolds, refundReturnHold,
  restoreReturnHoldOnPreSendFailure, serializeReturnHolds,
} from './return-holds.ts';
import {
  hasActiveSiblingsInNonBlindConsult, isRecoverableReservationError,
  reserveCaseRunsInCurrentTx, resolveRunStageFromInput,
} from './writes-case-reserve.ts';
import {
  commitEffectiveDeliveryInTx,
  findSegmentFaultSettlementInTx,
  hasActiveNonInlineSiblingsInSegment,
  insertSystemControlPost,
  resolveSegmentFaultBlockInTx,
} from './writes-advance-helpers.ts';
import {
  applySettledRunRowInTx,
  recordDeferredPeerFailure,
  resolveEffectiveRunSettlement,
} from './writes-primitives.ts';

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
  readonly workerInstanceId?: string | null;
  readonly sessionKey?: string | null;
  readonly pendingThreadId?: string | null;
  readonly memoryKey?: string | null;
  readonly inputPayload?: Readonly<Record<string, unknown>>;
  readonly executionSnapshot?: Readonly<Record<string, unknown>>;
  readonly initialBinding?: Readonly<Record<string, unknown>>;
  readonly turnContext?: ProtocolTurnContext;
}

export interface AdvanceReservationPlan {
  readonly kind: 'solicit' | 'ask_peer' | 'ask_return' | 'rework' | 'turn';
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
  readonly resolveReal?: RealpathResolver;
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
  const preResolved = preResolveWorkspaceAliasesRead(db, {
    resolveReal: input.resolveReal,
  });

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

    const resultPatch = { ...(input.result ?? {}), ...(input.stopEvidence !== undefined ? { stopEvidence: input.stopEvidence } : {}) };
    applySettledRunRowInTx(db, {
      run,
      settlement,
      bindingPatch: input.bindingPatch,
      resultPatch,
      caseState: caseRow.state,
      now,
    });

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
      // 零 DDL 约束 posts_reply_uq(ref_post_id, from_member) WHERE kind='reply'：
      // 主动重跑产出新有效答卷时，将同席同 Q 的旧 reply 归档为 note（保留原 id/source_run_id/正文供审计追溯），再写入新 reply 获得更大 id
      const prevReply = db
        .prepare(
          `SELECT id, payload_json FROM posts
           WHERE ref_post_id = ? AND from_member = ? AND kind = 'reply'
           LIMIT 1`,
        )
        .get(input.reply.refPostId, run.member_id) as { id: number; payload_json: string } | undefined;
      if (prevReply) {
        const prevPayload = parseJsonObject(prevReply.payload_json);
        db.prepare(`UPDATE posts SET kind = 'note', payload_json = ? WHERE id = ?`).run(
          JSON.stringify({
            ...prevPayload,
            supersededReply: true,
            supersededByRunId: run.id,
          }),
          prevReply.id,
        );
      }
      const rIns = db
        .prepare(`INSERT INTO posts (case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json, created_at) VALUES (?, ?, 'reply', ?, ?, ?, ?, ?)`)
        .run(run.case_id, run.segment, run.member_id, input.reply.refPostId, run.id, JSON.stringify(input.reply.payload), now);
      replyPostId = Number(rIns.lastInsertRowid);
    }

    let deliveryPostId: number | null = null;
    let currentV = caseRow.current_v;
    const deliveryRequestedEffective = input.delivery?.effective !== false;
    if (input.delivery) {
      // 初始落库 effective: false；仅在 commitEffectiveDeliveryV 确认推进 current_v 后再标记 effective: true，防止 stoppedDuringSettlement 留下未核验交付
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

    // 跨成员本段故障推进阻断：优先于普通 stoppedDuringSettlement 切案执行，在 planAdvance 及副作用前检查当前 running 段是否已出现故障结算（settlement_failed / unknown）
    // 保留本兄弟自身结算/回复事实，阻断广播、内嵌续派与误退 hold，最后一个非轮内兄弟统一收口切案至 waiting/fault
    const segmentFault = findSegmentFaultSettlementInTx(db, caseRow.id, caseRow.segment);
    if (segmentFault) {
      const blocked = resolveSegmentFaultBlockInTx(db, {
        caseId: caseRow.id,
        segment: caseRow.segment,
        revision: caseRow.revision,
        runId: run.id,
        stage: runStageInfo.stage,
        cycle: runStageInfo.cycle,
        fault: segmentFault,
        now,
      });
      return {
        caseId: caseRow.id, runId: run.id, runStatus: effectiveStatus, reason: effectiveReason,
        caseState: blocked.caseState, revision: blocked.revision, currentV, currentQ: caseRow.current_q,
        remainingRuns, deliveryPostId, replyPostId, broadcastPostId: null, reservedRunIds: [],
        savepointRolledBack: false, exitFact: blocked.exitFact, idempotentReplay: false,
      };
    }

    // 结算中已停止（含强降 unknown 情形）：严禁继续进入 planAdvance 广播或派发；
    // 若同段仍有其他未停止（非 stopping）的非轮内兄弟 Run 在途，暂不提前翻 waiting，让其余在途兄弟正常收尾
    if (input.stoppedDuringSettlement === true) {
      if (hasActiveNonInlineSiblingsInSegment(db, caseRow.id, caseRow.segment, run.id, ['starting', 'running'])) {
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
    let effectiveDeliveryCommitted = false;
    const commitEffectiveDeliveryV = (planOutcome: AdvancePlanOutcome | null | undefined): void => {
      const committedRes = commitEffectiveDeliveryInTx(db, {
        caseId: caseRow.id,
        currentV,
        deliveryPostId,
        deliveryPayload: input.delivery?.payload ?? null,
        deliveryRequestedEffective,
        effectiveStatus,
        planOutcome,
        now,
      });
      currentV = committedRes.currentV;
      if (committedRes.committed) effectiveDeliveryCommitted = true;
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
          ...(effectiveDeliveryCommitted && deliveryPostId ? { deliveryPostId } : {}),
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
        const { deliveryPostId: rawDeliveryPostId, ...restAnchor } = rawFact.anchor;
        const resolvedAnchorDeliveryId =
          rawDeliveryPostId && !(deliveryPostId && !effectiveDeliveryCommitted && rawDeliveryPostId === deliveryPostId)
            ? rawDeliveryPostId
            : effectiveDeliveryCommitted && deliveryPostId
              ? deliveryPostId
              : undefined;
        const fact = buildProtocolExitFact({
          class: rawFact.class,
          reason: rawFact.reason,
          anchor: {
            ...restAnchor,
            ...(deliveryPostId && !rawFact.anchor.sourceRunId ? { sourceRunId: run.id } : {}),
            ...(resolvedAnchorDeliveryId ? { deliveryPostId: resolvedAnchorDeliveryId } : {}),
            ...(anchorBroadcastId && !rawFact.anchor.broadcastPostId ? { broadcastPostId: anchorBroadcastId } : {}),
            ...(mergedQIds.length > 0 ? { questionPostIds: mergedQIds } : {}),
          },
        });
        const nextRev = caseRow.revision + 1;
        db.prepare(
          `UPDATE cases SET state = ?, reason = ?, revision = ?, updated_at = ?, closed_at = ? WHERE id = ?`,
        ).run(targetState, fact.reason, nextRev, now, targetState === 'closed' ? now : null, caseRow.id);
        if (targetState === 'closed') {
          releaseIdleWorkspaceOwnershipForCaseInTx(db, caseRow.id, now);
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

    // 3. 仅用 SAVEPOINT ovsr_advance_sp 包围后继预留（复核事务内最新状态并委托共享 reserveCaseRunsInCurrentTx）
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

      const reserved = reserveCaseRunsInCurrentTx(
        db,
        {
          ...caseRow,
          state: recheck.state,
          segment: recheck.segment,
          remaining_runs: recheck.remaining_runs,
          return_holds_json: recheck.return_holds_json,
          current_q: recheck.current_q,
        },
        {
          caseId: caseRow.id,
          segment: recheck.segment,
          instanceId: input.instanceId,
          kind: resPlan.kind,
          stage: resPlan.stage,
          cycle: resPlan.cycle,
          triggerPost: resPlan.triggerPost,
          existingTriggerPostId: resPlan.existingTriggerPostId,
          setCurrentQ: resPlan.setCurrentQ,
          independentReview: resPlan.independentReview,
          consumeReturnHoldAskPostId: resPlan.askReturnPostId,
          runs: resPlan.runs,
          triggerBroadcastPostId: broadcastPostId,
          runBroadcastPostId: broadcastPostId,
          runTurnBroadcastKind: plan.broadcast?.kind ?? null,
          defaultWorkspaceId: run.workspace_id,
          excludeBusyRunId: run.id,
          preResolved,
          injectSavepointError: input.injectSavepointError,
        },
        now,
      );
      reservedRunIds.push(...reserved.reservedRunIds);

      db.exec('RELEASE SAVEPOINT ovsr_advance_sp;');
      remainingRuns = reserved.nextRemaining;
      currentQ = reserved.nextQ;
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
          ...(effectiveDeliveryCommitted && deliveryPostId
            ? { deliveryPostId }
            : resPlan.deliveryPostId
              ? { deliveryPostId: resPlan.deliveryPostId }
              : {}),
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
