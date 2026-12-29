// packages/protocol/src/settlement.ts — 纯 single 结算推进决策函数（供 @ovsr/store 事务内同步调用）

import type { CaseState, ExitClass, TerminalRunStatus } from './domain.ts';
import type { DeliveryAssessment } from './driver-policy.ts';
import { buildProtocolExitFact, type ProtocolExitFact } from './exit-boundary.ts';

const VALID_SINGLE_ACTIONS: ReadonlySet<string> = new Set([
  'complete',
  'ask_human',
  'approve',
  'changes_requested',
  'ask_peer',
  'continue',
]);

const VALID_SINGLE_OUTCOMES: ReadonlySet<string> = new Set(['changed', 'no_change']);

export interface ParsedOvsrAction {
  readonly action?: string;
  readonly outcome?: string;
  readonly valid?: boolean;
  readonly question?: string;
  readonly options?: readonly string[];
}

export interface SingleSettlementDecisionInput {
  readonly runId?: string;
  readonly memberId?: string;
  readonly runStatus: TerminalRunStatus;
  readonly runReason?: string | null;
  /** 为 true 时，干净终态落 waiting（保留持久 Worker 实例不自动退役），否则自动关闭。 */
  readonly keepWaitingOnClean?: boolean;
  readonly ovsrAction?: ParsedOvsrAction | null;
  readonly deliveryAssessment?: DeliveryAssessment | null;
  readonly stoppedDuringSettlement?: boolean;
  readonly deliveryPostId?: number;
  readonly questionPostId?: number;
}

export interface SingleSettlementDecision {
  readonly nextCaseState: CaseState;
  readonly controlAction: 'close' | 'pause';
  readonly exitClass: ExitClass;
  readonly reason: string;
  /** 单源有效交付标志：解耦交付有效性/推进 current_v 与闭案（支持持久 Worker 留席有效完成）。 */
  readonly effectiveDelivery: boolean;
  readonly exit: ProtocolExitFact;
  readonly stoppedDuringSettlement?: boolean;
}

/**
 * 纯 single 结算推进决策（零副作用、无 I/O，供 @ovsr/store 事务内同步执行）：
 * - completed 无动作或合法 complete -> closed / converged / single_completed（即使结算期间收到停止仍可关闭）
 * - unknown 优先于 stoppedDuringSettlement -> 恒落 waiting / fault / run_unknown（保留 stoppedDuringSettlement 标记）
 * - 结算期间收到停止（非合法完成且非 unknown）-> 保留真实终态，Case 落 waiting / interrupted / stopped_during_settlement
 * - cancelled + cancelled_before_send -> keepWaitingOnClean 为 true 保持 waiting / interrupted / cancelled_before_send，普通单发落 closed / interrupted / cancelled_before_send
 * - completed + ask_human -> waiting / needs_ruling / ask_human（关联真实 questionPostIds 与 askerMemberIds）
 * - completed + 动作无效 -> waiting / needs_ruling / invalid_action
 * - blocked / failed -> waiting / fault / run_<status>
 * - 普通 cancelled -> waiting / interrupted / run_cancelled
 */
export function decideSingleSettlement(
  input: SingleSettlementDecisionInput,
): SingleSettlementDecision {
  const {
    runId,
    memberId,
    runStatus,
    runReason,
    keepWaitingOnClean,
    ovsrAction,
    deliveryAssessment,
    stoppedDuringSettlement,
    deliveryPostId,
    questionPostId,
  } = input;

  const hasValidStructuredAction =
    ovsrAction == null ||
    (ovsrAction.valid !== false &&
      (ovsrAction.action === undefined || VALID_SINGLE_ACTIONS.has(ovsrAction.action)) &&
      (ovsrAction.outcome === undefined || VALID_SINGLE_OUTCOMES.has(ovsrAction.outcome)));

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

  const isWriteDeliveryUnverified =
    isLegalComplete &&
    deliveryAssessment?.effective === false &&
    (deliveryAssessment.reason === 'write_delivery_unverified' ||
      deliveryAssessment.reason === 'stopped_during_settlement');

  let nextCaseState: CaseState;
  let exitClass: ExitClass;
  let reason: string;

  if (isWriteDeliveryUnverified) {
    if (
      stoppedDuringSettlement === true ||
      deliveryAssessment?.reason === 'stopped_during_settlement'
    ) {
      nextCaseState = 'waiting';
      exitClass = 'interrupted';
      reason = 'stopped_during_settlement';
    } else {
      nextCaseState = 'waiting';
      exitClass = 'needs_ruling';
      reason = 'write_delivery_unverified';
    }
  } else if (isLegalComplete) {
    if (keepWaitingOnClean === true) {
      nextCaseState = 'waiting';
      exitClass = 'converged';
      reason = 'standby_ready';
    } else {
      nextCaseState = 'closed';
      exitClass = 'converged';
      reason = 'single_completed';
    }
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
    nextCaseState = keepWaitingOnClean === true ? 'waiting' : 'closed';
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

  const controlAction: 'close' | 'pause' = nextCaseState === 'closed' ? 'close' : 'pause';
  const effectiveDelivery = isLegalComplete && !isWriteDeliveryUnverified;
  const isAskHumanExit = reason === 'ask_human';

  const exit = buildProtocolExitFact({
    class: exitClass,
    reason,
    anchor: {
      stage: 'single',
      ...(runId ? { sourceRunId: runId } : {}),
      ...(effectiveDelivery && deliveryPostId !== undefined ? { deliveryPostId } : {}),
      ...(isAskHumanExit && questionPostId !== undefined ? { questionPostIds: [questionPostId] } : {}),
      ...(isAskHumanExit && memberId ? { askerMemberIds: [memberId] } : {}),
    },
  });

  return {
    nextCaseState,
    controlAction,
    exitClass,
    reason,
    effectiveDelivery,
    exit,
    ...(stoppedDuringSettlement === true ? { stoppedDuringSettlement: true } : {}),
  };
}
