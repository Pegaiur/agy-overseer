// packages/protocol/src/settlement.ts — 纯 single 结算推进决策函数（供 @ovsr/store 事务内同步调用）

import {
  buildExitEnvelope,
  buildExitFact,
  isExitFactAction,
  isExitFactOutcome,
  type CaseState,
  type ExitClass,
  type ExitEnvelope,
  type ExitFact,
  type TerminalRunStatus,
} from './domain.ts';

export interface ParsedOvsrAction {
  readonly action?: string;
  readonly outcome?: string;
  readonly valid?: boolean;
  readonly question?: string;
  readonly options?: readonly string[];
}

export interface SingleSettlementDecisionInput {
  readonly runId?: string;
  readonly runStatus: TerminalRunStatus;
  readonly runReason?: string | null;
  readonly ovsrAction?: ParsedOvsrAction | null;
  readonly stoppedDuringSettlement?: boolean;
  readonly unresolvedRunIds?: readonly string[];
}

export interface SingleSettlementDecision {
  readonly nextCaseState: CaseState;
  readonly controlAction: 'close' | 'pause';
  readonly exitClass: ExitClass;
  readonly reason: string;
  readonly exitFact: ExitFact;
  readonly exitEnvelope: ExitEnvelope;
}

/**
 * 纯 single 结算推进决策（零副作用、无 I/O，供 @ovsr/store 事务内同步执行）：
 * - completed 无动作或合法 complete -> closed / converged / single_completed（即使结算期间收到停止仍可关闭）
 * - unknown 优先于 stoppedDuringSettlement -> 恒落 waiting / fault / run_unknown（保留 stoppedDuringSettlement 标记与 unresolvedRunIds）
 * - 结算期间收到停止（非合法完成且非 unknown）-> 保留真实终态，Case 落 waiting / interrupted / stopped_during_settlement
 * - cancelled + cancelled_before_send -> closed / interrupted / cancelled_before_send
 * - completed + ask_human -> waiting / needs_ruling / ask_human
 * - completed + 动作无效 -> waiting / needs_ruling / invalid_action（剥离原始 action/outcome）
 * - blocked / failed -> waiting / fault / run_<status>
 * - 普通 cancelled -> waiting / interrupted / run_cancelled
 */
export function decideSingleSettlement(
  input: SingleSettlementDecisionInput,
): SingleSettlementDecision {
  const { runId, runStatus, runReason, ovsrAction, stoppedDuringSettlement, unresolvedRunIds } =
    input;

  const hasValidStructuredAction =
    ovsrAction == null ||
    (ovsrAction.valid !== false &&
      (ovsrAction.action === undefined || isExitFactAction(ovsrAction.action)) &&
      (ovsrAction.outcome === undefined || isExitFactOutcome(ovsrAction.outcome)));

  const isLegalComplete =
    runStatus === 'completed' &&
    hasValidStructuredAction &&
    (ovsrAction == null ||
      ovsrAction.action === undefined ||
      ovsrAction.action === 'complete');

  const isLegalAskHuman =
    runStatus === 'completed' &&
    hasValidStructuredAction &&
    ovsrAction?.action === 'ask_human';

  let nextCaseState: CaseState;
  let exitClass: ExitClass;
  let reason: string;

  if (isLegalComplete) {
    nextCaseState = 'closed';
    exitClass = 'converged';
    reason = 'single_completed';
  } else if (runStatus === 'unknown') {
    // 任何 unknown 运行恒落 waiting / fault / run_unknown，禁止被 stoppedDuringSettlement 抢占
    nextCaseState = 'waiting';
    exitClass = 'fault';
    reason = 'run_unknown';
  } else if (stoppedDuringSettlement === true) {
    nextCaseState = 'waiting';
    exitClass = 'interrupted';
    reason = 'stopped_during_settlement';
  } else if (runStatus === 'completed') {
    nextCaseState = 'waiting';
    exitClass = 'needs_ruling';
    reason = isLegalAskHuman ? 'ask_human' : 'invalid_action';
  } else if (runStatus === 'cancelled' && runReason === 'cancelled_before_send') {
    nextCaseState = 'closed';
    exitClass = 'interrupted';
    reason = 'cancelled_before_send';
  } else if (runStatus === 'cancelled') {
    nextCaseState = 'waiting';
    exitClass = 'interrupted';
    reason = 'run_cancelled';
  } else {
    nextCaseState = 'waiting';
    exitClass = 'fault';
    reason = `run_${runStatus}`;
  }

  // 仅对已确认合法的结构化动作投影 action/outcome；凡 invalid_action 或未验证原始动作严格剥离
  const canProjectOvsrAction =
    runStatus === 'completed' &&
    reason !== 'invalid_action' &&
    hasValidStructuredAction &&
    ovsrAction != null;

  const controlAction: 'close' | 'pause' = nextCaseState === 'closed' ? 'close' : 'pause';
  const exitFact = buildExitFact({
    exitClass,
    reason,
    triggerRunId: runId,
    unresolvedRunIds,
    action: canProjectOvsrAction ? ovsrAction.action : undefined,
    outcome: canProjectOvsrAction ? ovsrAction.outcome : undefined,
    stoppedDuringSettlement: stoppedDuringSettlement === true,
  });

  return {
    nextCaseState,
    controlAction,
    exitClass,
    reason,
    exitFact,
    exitEnvelope: buildExitEnvelope(exitFact),
  };
}
