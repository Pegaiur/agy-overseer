// packages/protocol/src/resume-plan.ts — 唯一恢复规划 resolveResumePlan 主入口（Fail-Closed、防写权升级与配对预算守门）

import { ContractError, ERROR_CODES } from './errors.ts';
import { isVerifiedStandbyReadyExit } from './standby-policy.ts';
import type { TurnStage } from './turn-context.ts';
import { computeTurnBudgetRequirement } from './turn-spec.ts';
import {
  RESUME_MESSAGE_MAX_CHARS,
  isResumeMessageScope,
  resolveResumeMessageScope,
  type ResumeMessageScope,
} from './resume-message-scope.ts';
import {
  isResumeHistoryScope,
  validateSelfOnlyResumePlan,
} from './resume-self-only.ts';
import {
  canContinueWrite,
  isBlindOrMultiAskHuman,
  normalizeTargetMembers,
  resolveSalonPublicTurn,
  throwRulingDirectionRequired,
  validateReuseSolicitPlan,
  validateReviewPlan,
  validateReworkPlan,
  validateWriteDeliveryRetryPlan,
  type ResolveResumePlanInput,
  type ResolvedResumePlan,
  type ResumeNextAction,
} from './resume-plan-helpers.ts';

export {
  RESUME_MESSAGE_MAX_CHARS,
  RESUME_MESSAGE_SCOPES,
  isBlindResumePlan,
  isResumeMessageScope,
  resolveResumeMessageScope,
  type ResumeMessageScope,
} from './resume-message-scope.ts';

export {
  RESUME_HISTORY_SCOPES,
  isResumeHistoryScope,
  validateSelfOnlyResumePlan,
  type ResumeHistoryScope,
  type SelfOnlyIneligibleReason,
  type SelfOnlyMemberEligibility,
  type SelfOnlyResumeContext,
} from './resume-self-only.ts';

export type {
  BlockingBlindProjection,
  BlockingBlindStateKind,
  IncompleteBlindSolicitHint,
  LastRunResumeHint,
  PendingReturnHoldHint,
  ResolveResumePlanInput,
  ResolvedResumePlan,
  ResumeNextAction,
  ResumePlanKind,
  SalonResumeHint,
  ValidGatherBroadcastRef,
} from './resume-plan-helpers.ts';

const VALID_RESUME_NEXT: ReadonlySet<string> = new Set([
  'continue',
  'retry',
  'review',
  'rework',
  'publish',
]);

const AMBIGUOUS_REASONS: ReadonlySet<string> = new Set([
  'rework_disputed',
  'rework_no_change',
  'rework_outcome_missing',
  'review_approved',
  'consult_gathered',
  'review_completed',
]);

function pickCompatibleReturnHold(
  input: ResolveResumePlanInput,
  targets: readonly string[],
  writesWorkspace: boolean,
  stage: TurnStage,
  currentCycle: number | undefined,
): number | undefined {
  const hold = input.pendingReturnHold;
  if (!hold || targets.length !== 1) return undefined;
  if (hold.askerMemberId !== targets[0]) return undefined;
  if (hold.stage !== stage) return undefined;
  if (writesWorkspace && hold.access !== 'write') return undefined;
  // 严格核对 cycle 与 round，禁止旧周期/旧轮次 hold 被新周期或人类答复错误消费绕过配对预算
  if (hold.cycle !== undefined || currentCycle !== undefined) {
    if (hold.cycle !== currentCycle) return undefined;
  }
  if (input.salon?.currentRound !== undefined && hold.round !== undefined && hold.round !== input.salon.currentRound) {
    return undefined;
  }
  return hold.askPostId;
}

/** 构造同周期写返工恢复（retry / answer_human / budget_exhausted 统一受同当前 V 广播与 1+reviewers 配对预算门禁）。 */
function hasValidGatherForCurrentV(input: ResolveResumePlanInput): boolean {
  const g = input.validGatherForCurrentV;
  return Boolean(
    g &&
      g.kind === 'gather' &&
      input.lastDelivery &&
      g.deliveryPostId === input.lastDelivery.postId,
  );
}

function buildControlledWriteContinuation(params: {
  readonly input: ResolveResumePlanInput;
  readonly kind: 'retry' | 'answer_human' | 'continue';
  readonly stage: TurnStage;
  readonly targets: readonly string[];
  readonly autoDerived: boolean;
  readonly extraRuns: number;
}): ResolvedResumePlan {
  const { input, kind, stage, targets, autoDerived, extraRuns } = params;
  const writesWorkspace = canContinueWrite(input.plan, stage, targets, input.lastRun);
  const currentCycle = input.exitFact?.anchor.cycle ?? input.lastRun?.cycle;
  // 人类答复（answer_human）绝不消费旧 returnHold，防止旧额度干扰人类答复或绕过配对预算
  const holdAskId =
    kind === 'answer_human'
      ? undefined
      : pickCompatibleReturnHold(input, targets, writesWorkspace, stage, currentCycle);

  if (input.plan.template === 'review_loop' && stage === 'rework' && writesWorkspace) {
    const existingCycle = currentCycle ?? 1;
    return validateReworkPlan(input, targets, autoDerived, extraRuns, {
      preserveCycle: existingCycle,
      planKind: kind,
      planNext: 'continue',
      sourceRunId: input.lastRun?.runId,
      consumeReturnHoldAskPostId: holdAskId,
    });
  }

  const salonRound =
    stage === 'salon_turn' ? (input.lastRun?.round ?? input.salon?.currentRound) : undefined;
  return {
    kind,
    next: 'continue',
    stage,
    writesWorkspace,
    autoDerived,
    targetMembers: Object.freeze([...targets]),
    ...(currentCycle !== undefined ? { cycle: currentCycle } : {}),
    ...(salonRound !== undefined ? { round: salonRound } : {}),
    ...(input.lastRun?.runId ? { sourceRunId: input.lastRun.runId } : {}),
    ...(holdAskId !== undefined ? { consumeReturnHoldAskPostId: holdAskId } : {}),
    extraRuns,
  };
}

function assertResumePlanBudget(
  input: ResolveResumePlanInput,
  resolved: ResolvedResumePlan,
): ResolvedResumePlan {
  if (resolved.kind === 'publish') return resolved;
  const { reviewReserve, requiredBudget: totalNeed } = computeTurnBudgetRequirement({
    template: input.plan.template,
    stage: resolved.stage,
    writesWorkspace: resolved.writesWorkspace,
    targetCount: resolved.targetMembers.length,
    reviewerCount: input.plan.reviewers.length,
    consumesReturnHold: resolved.consumeReturnHoldAskPostId !== undefined,
  });
  const available = input.remainingRuns + resolved.extraRuns;
  if (available < totalNeed) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `恢复计划（${resolved.kind}）需可用预算 ${totalNeed}（含配对保留 ${reviewReserve}），当前可用 ${available}，请补充 extraRuns 后重试。`,
      {
        reason: 'budget_exhausted',
        details: {
          reason: 'budget_exhausted',
          remainingRuns: input.remainingRuns,
          extraRuns: resolved.extraRuns,
          requiredRuns: totalNeed,
        },
      },
    );
  }
  return resolved;
}

/** 唯一恢复规划函数：Store 控制事务内调用并落盘确认计划，Sidecar 消费已确认计划。 */
export function resolveResumePlan(input: ResolveResumePlanInput): ResolvedResumePlan {
  const core = resolveResumePlanCore(input);
  const messageScope = resolveResumeMessageScope(input, core);
  const withScope: ResolvedResumePlan =
    messageScope !== undefined ? { ...core, messageScope } : core;
  return assertResumePlanBudget(input, withScope);
}

function resolveResumePlanCore(input: ResolveResumePlanInput): ResolvedResumePlan {
  if (input.caseState !== 'waiting') {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, `仅 waiting 状态的 Case 允许恢复，当前为 ${input.caseState}。`, {
      reason: 'case_not_waiting',
    });
  }
  if (input.unresolvedRunIds.length > 0) {
    throw new ContractError(ERROR_CODES.STALE_CONTROL, '存在未显式释放的 unknown 运行占位，请先执行 release。', {
      reason: 'unresolved_runs',
      details: { unresolvedRunIds: input.unresolvedRunIds },
    });
  }
  if (input.next !== undefined && !VALID_RESUME_NEXT.has(input.next as string)) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `无效的 resume.next：${String(input.next)}`, {
      reason: 'invalid_resume_next',
    });
  }

  const extraRuns = input.extraRuns ?? 0;
  if (!Number.isInteger(extraRuns) || extraRuns < 0 || extraRuns > 32) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'extraRuns 必须为 0–32 之间的整数。', {
      reason: 'invalid_extra_runs',
    });
  }
  if (
    input.message !== undefined &&
    (typeof input.message !== 'string' ||
      input.message.length < 1 ||
      input.message.length > RESUME_MESSAGE_MAX_CHARS ||
      input.message.trim().length === 0)
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `resume.message 长度必须为 1–${RESUME_MESSAGE_MAX_CHARS} 字符且不能为空白。`,
      { reason: 'invalid_message' },
    );
  }
  if (input.messageScope !== undefined && !isResumeMessageScope(input.messageScope)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '无效的 resume.messageScope（仅允许 turn / public / brief）。',
      { reason: 'invalid_message_scope' },
    );
  }
  if (input.message === undefined && input.messageScope !== undefined) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '未提供 resume.message 时禁止传入 messageScope。',
      { reason: 'message_scope_requires_message' },
    );
  }
  if (input.next === 'publish' && (input.message !== undefined || input.messageScope !== undefined)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      'next="publish" 仅用于公开广播既有盲审答卷，禁止传入 message 或 messageScope。',
      { reason: 'publish_forbids_message' },
    );
  }
  if (input.historyScope !== undefined && !isResumeHistoryScope(input.historyScope)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `无效的 resume.historyScope：${String(input.historyScope)}（仅允许 self_only）。`,
      { reason: 'invalid_history_scope' },
    );
  }

  const targets = normalizeTargetMembers(input.targetMembers, input.plan);
  if (input.historyScope === 'self_only') {
    return validateSelfOnlyResumePlan(input, targets, extraRuns);
  }
  const exit = input.exitFact;
  const reason = exit?.reason ?? '';
  const stage: TurnStage =
    exit?.anchor.stage ??
    (input.plan.template === 'salon'
      ? 'salon_turn'
      : input.plan.template === 'consult'
        ? 'consult'
        : 'single');

  const bb = input.blockingBlind;
  const isCurrentConsultBlind =
    input.plan.template === 'consult' &&
    stage === 'consult' &&
    (typeof input.currentSolicitBlind === 'boolean'
      ? input.currentSolicitBlind
      : input.isBlindConsult === true);
  const isCurrentSolicitPublished =
    typeof input.currentSolicitPublished === 'boolean'
      ? input.currentSolicitPublished
      : exit?.anchor.broadcastPostId !== undefined;
  // 补跑与局部 publish 共用严格资格判定：绑定当前 Q、当前盲审阶段、无已广播锚点且有效交付 V 兼容
  const failedIncompleteMatchesCurrent = (() => {
    if (bb?.state !== 'failed_incomplete' || bb.solicitPostId === null) return false;
    if (input.currentQ > 0 && input.currentQ !== bb.solicitPostId) return false;
    if (isCurrentSolicitPublished) return false;
    if (input.currentSolicitBlind === false) return false;
    if (exit?.anchor.broadcastPostId !== undefined) return false;
    if (
      exit?.anchor.stage !== undefined &&
      exit.anchor.stage !== 'consult' &&
      exit.anchor.stage !== 'review' &&
      exit.anchor.stage !== 'salon_blind'
    ) {
      return false;
    }
    if (exit?.anchor.solicitPostId !== undefined) {
      return exit.anchor.solicitPostId === bb.solicitPostId;
    }
    return true;
  })();

  // 正交只读待命查询席（真实 converged + standby_ready）：唯一自动推导只读 continue，要求非空 message，严禁 rework/review/retry/publish，防 pause(reason:'standby_ready') 冒充
  if (input.plan.template === 'single' && isVerifiedStandbyReadyExit(exit)) {
    if (input.next !== undefined && input.next !== 'continue') {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `只读待命查询席（standby_ready）仅支持省略 next 或传入 next="continue" 发起续问，禁止传入 next="${input.next}"。`,
        { reason: 'standby_forbids_next_action', details: { next: input.next } },
      );
    }
    if (input.message === undefined || input.message.trim().length === 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        '只读待命查询席（standby_ready）续问必须提供非空 message。',
        { reason: 'standby_requires_message' },
      );
    }
    const standbyTargets = targets ?? [input.plan.memberIds[0]!];
    return {
      kind: 'continue',
      next: 'continue',
      stage: 'single',
      writesWorkspace: false,
      autoDerived: input.next === undefined,
      targetMembers: Object.freeze([...standbyTargets]),
      ...(input.lastRun?.runId ? { sourceRunId: input.lastRun.runId } : {}),
      extraRuns,
    };
  }

  if (input.next === 'publish') {
    if (bb?.state === 'in_flight') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审仍在途，无法公开广播。', { reason: 'blind_review_pending' });
    }
    if (bb?.state === 'failed_incomplete') {
      const hint = input.incompleteBlindSolicit;
      if (!failedIncompleteMatchesCurrent || !hint || hint.solicitPostId !== bb.solicitPostId) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '当前阶段无对应待公开的缺卷盲审。', {
          reason: 'no_ready_blind_review',
          details: { solicitPostId: bb.solicitPostId },
        });
      }
      if (!hint.hasValidReply) {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, '盲审征询尚无有效回复，无法局部公开。', {
          reason: 'blind_review_empty',
          details: { solicitPostId: bb.solicitPostId },
        });
      }
      return {
        kind: 'publish',
        next: 'publish',
        stage: hint.stage,
        writesWorkspace: false,
        autoDerived: false,
        targetMembers: Object.freeze([]),
        ...(hint.deliveryPostId !== undefined ? { deliveryPostId: hint.deliveryPostId } : {}),
        ...(hint.cycle !== undefined ? { cycle: hint.cycle } : {}),
        ...(hint.round !== undefined ? { round: hint.round } : {}),
        solicitPostId: bb.solicitPostId,
        extraRuns,
      };
    }
    if (!bb || bb.state !== 'ready_to_publish' || !bb.solicitPostId) {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '当前无待公开的齐卷盲审。', { reason: 'no_ready_blind_review' });
    }
    return {
      kind: 'publish',
      next: 'publish',
      stage,
      writesWorkspace: false,
      autoDerived: false,
      targetMembers: Object.freeze([]),
      solicitPostId: bb.solicitPostId,
      extraRuns,
    };
  }

  if (input.next === 'retry') return validateWriteDeliveryRetryPlan(input, targets, extraRuns);
  if (input.next === 'review') return validateReviewPlan(input, targets, false, extraRuns);
  if (input.next === 'rework') return validateReworkPlan(input, targets, false, extraRuns);

  const blindOrMultiAsk = isBlindOrMultiAskHuman(input);
  const isInterrupted = exit?.class === 'interrupted';
  const isFault = exit?.class === 'fault';
  // write_delivery_unverified 下省略 next 或传 next='continue' 一律拒收并引导显式 resume:retry / close，严禁普通 continue 获写权
  if (!isInterrupted && !isFault && reason === 'write_delivery_unverified') {
    throwRulingDirectionRequired(
      input,
      '写交付未核实（write_delivery_unverified），请显式指定 next="retry"（resume:retry）重试当前写阶段或执行 close。',
    );
  }
  // 人工 pause（interrupted）或故障（fault）绝非齐卷裁决出点，严禁自定义 pause reason（如 review_approved / ask_human / no_gather_broadcast）遮蔽恢复路由
  const isAmbiguous =
    !isInterrupted &&
    !isFault &&
    (AMBIGUOUS_REASONS.has(reason) ||
      (reason === 'rework_completed' && stage === 'review') ||
      blindOrMultiAsk);
  const isRealAskHuman = reason === 'ask_human' && !isInterrupted && !isFault;

  const resolveIncompleteBlindReuse = (autoDerived: boolean): ResolvedResumePlan | null => {
    const hint = input.incompleteBlindSolicit;
    if (!hint || !failedIncompleteMatchesCurrent) return null;
    if (bb?.state !== 'failed_incomplete' || bb.solicitPostId !== hint.solicitPostId) return null;
    if (
      hint.stage !== 'consult' &&
      hint.stage !== 'review' &&
      hint.stage !== 'salon_blind'
    ) {
      return null;
    }
    return validateReuseSolicitPlan(input, targets, autoDerived, extraRuns, hint);
  };

  const resolveBlindConsultRecovery = (autoDerived: boolean): ResolvedResumePlan | null => {
    if (input.plan.template !== 'consult' || stage !== 'consult') return null;
    const hasUnpublished = Boolean(
      bb?.blocked ||
        bb?.state === 'in_flight' ||
        bb?.state === 'ready_to_publish' ||
        failedIncompleteMatchesCurrent,
    );
    if (!hasUnpublished || (!isCurrentConsultBlind && !bb?.blocked)) return null;
    const isRecoveryExit =
      isFault || isInterrupted || reason === 'budget_exhausted' || reason === 'blind_review_pending';
    if (!isRecoveryExit) return null;
    if (bb?.state === 'in_flight' || bb?.state === 'ready_to_publish' || bb?.blocked) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        bb?.state === 'ready_to_publish'
          ? '盲审 consult 已齐卷待公开，请先执行 publish 后再继续。'
          : '存在在途未公开盲审 consult，禁止并发重开。',
        { reason: 'blind_review_pending', details: { solicitPostId: bb?.solicitPostId ?? null } },
      );
    }
    if (failedIncompleteMatchesCurrent) {
      return {
        kind: 'review',
        next: 'review',
        stage: 'consult',
        writesWorkspace: false,
        autoDerived,
        targetMembers: Object.freeze([...(targets ?? input.plan.memberIds)]),
        extraRuns,
      };
    }
    return null;
  };

  const resolveBlindSalonRecovery = (autoDerived: boolean): ResolvedResumePlan | null => {
    if (input.plan.template !== 'salon') return null;
    const isSalonBlindContext =
      stage === 'salon_blind' || input.salon?.blindPendingUnpublished === true;
    if (!isSalonBlindContext) return null;
    const isRecoveryExit =
      isFault ||
      isInterrupted ||
      reason === 'budget_exhausted' ||
      reason === 'blind_review_pending' ||
      reason === 'partial_failure';
    if (!isRecoveryExit) return null;
    if (bb?.state === 'in_flight' || bb?.state === 'ready_to_publish' || bb?.blocked) {
      throw new ContractError(
        ERROR_CODES.STALE_CONTROL,
        bb?.state === 'ready_to_publish'
          ? '圆桌盲写已齐卷待公开，请先执行 publish 后再继续。'
          : '存在在途未公开圆桌盲写，禁止并发重开。',
        { reason: 'blind_review_pending', details: { solicitPostId: bb?.solicitPostId ?? null } },
      );
    }
    if (failedIncompleteMatchesCurrent || input.salon?.blindPendingUnpublished === true) {
      return validateReviewPlan(input, targets, autoDerived, extraRuns);
    }
    return null;
  };

  // 若存在待返航 hold 且未指定目标、非人类答复，默认回到原提问者；ask_reply 失败回溯原提问者而非答疑席
  const defaultHoldTarget =
    !targets && input.pendingReturnHold && !isRealAskHuman
      ? [input.pendingReturnHold.askerMemberId]
      : undefined;
  const defaultLastMember =
    input.lastRun?.via === 'ask_reply' && input.lastRun.originMemberId
      ? input.lastRun.originMemberId
      : input.lastRun?.memberId;

  if (input.next === undefined) {
    const reuseBlindAuto = resolveIncompleteBlindReuse(true);
    if (reuseBlindAuto) return reuseBlindAuto;
    const blindConsultAuto = resolveBlindConsultRecovery(true);
    if (blindConsultAuto) return blindConsultAuto;
    const blindSalonAuto = resolveBlindSalonRecovery(true);
    if (blindSalonAuto) return blindSalonAuto;

    if (!isInterrupted && reason === 'no_gather_broadcast') {
      throw new ContractError(ERROR_CODES.STALE_CONTROL, '缺少有效评审 gather 广播，禁止自动重试无广播返工。', {
        reason: 'no_gather_broadcast',
      });
    }
    if (isAmbiguous) {
      throwRulingDirectionRequired(input, `退出原因 ${reason} 存在多个合法方向，必须显式指定 next。`);
    }
    if (isRealAskHuman) {
      if (input.plan.template === 'salon') {
        return resolveSalonPublicTurn(input, targets, true, extraRuns, stage, {
          planKind: 'answer_human',
          defaultAskerId: exit?.anchor.askerMemberIds?.[0] ?? defaultLastMember ?? input.plan.memberIds[0],
        });
      }
      const asker = targets ?? (exit?.anchor.askerMemberIds?.length ? [exit.anchor.askerMemberIds[0]!] : [defaultLastMember ?? input.plan.memberIds[0]!]);
      return buildControlledWriteContinuation({ input, kind: 'answer_human', stage, targets: asker, autoDerived: true, extraRuns });
    }
    if (!isInterrupted && stage === 'review' && (reason === 'budget_exhausted' || reason === 'max_reworks_reached')) {
      const hasValidGather = hasValidGatherForCurrentV(input);
      if (hasValidGather) {
        if (!targets || (targets.length === 1 && input.plan.producers.includes(targets[0]!))) {
          return validateReworkPlan(input, targets, true, extraRuns);
        }
        return { kind: 'continue', next: 'continue', stage, writesWorkspace: false, autoDerived: true, targetMembers: Object.freeze([...targets]), extraRuns };
      }
      if (!targets || targets.every((id) => input.plan.reviewers.includes(id))) {
        return validateReviewPlan(input, targets, true, extraRuns);
      }
      return { kind: 'continue', next: 'continue', stage, writesWorkspace: false, autoDerived: true, targetMembers: Object.freeze([...targets]), extraRuns };
    }
    if (
      (!isInterrupted && (reason === 'review_incomplete' || reason === 'review_unverified')) ||
      (input.plan.template === 'review_loop' && stage === 'review' && (isFault || isInterrupted))
    ) {
      if (!targets || targets.every((id) => input.plan.reviewers.includes(id))) {
        return validateReviewPlan(input, targets, true, extraRuns);
      }
      return { kind: 'continue', next: 'continue', stage, writesWorkspace: false, autoDerived: true, targetMembers: Object.freeze([...targets]), extraRuns };
    }
    if (reason === 'salon_turn_ready' || reason === 'salon_continue' || reason === 'salon_round_incomplete') {
      return resolveSalonPublicTurn(input, targets, true, extraRuns, stage);
    }
    if (isFault || isInterrupted) {
      if (input.plan.template === 'salon' && (stage === 'salon_turn' || stage === 'salon_blind')) {
        return resolveSalonPublicTurn(input, targets, true, extraRuns, stage);
      }
      // review_loop 评审请求修改后预留 rework 在 SAVEPOINT 回滚（lastRun 仍为非 producer 评审员）：恢复应路由生产席 rework，绝不把评审员派入 rework
      if (
        input.plan.template === 'review_loop' &&
        stage === 'rework' &&
        hasValidGatherForCurrentV(input) &&
        (!input.lastRun || !input.plan.producers.includes(input.lastRun.memberId))
      ) {
        if (!targets || (targets.length === 1 && input.plan.producers.includes(targets[0]!))) {
          return validateReworkPlan(input, targets, true, extraRuns, {
            ...(exit.anchor.cycle !== undefined ? { preserveCycle: exit.anchor.cycle } : {}),
          });
        }
        return { kind: 'continue', next: 'continue', stage, writesWorkspace: false, autoDerived: true, targetMembers: Object.freeze([...targets]), extraRuns };
      }
      const retryTargets = targets ?? defaultHoldTarget ?? (defaultLastMember ? [defaultLastMember] : [input.plan.memberIds[0]!]);
      return buildControlledWriteContinuation({ input, kind: 'retry', stage, targets: retryTargets, autoDerived: true, extraRuns });
    }
    if (reason === 'budget_exhausted') {
      if (input.plan.template === 'salon' && (stage === 'salon_turn' || stage === 'salon_blind')) {
        return resolveSalonPublicTurn(input, targets, true, extraRuns, stage);
      }
      if (
        input.plan.template === 'review_loop' &&
        stage === 'rework' &&
        hasValidGatherForCurrentV(input) &&
        (!input.lastRun || !input.plan.producers.includes(input.lastRun.memberId))
      ) {
        if (!targets || (targets.length === 1 && input.plan.producers.includes(targets[0]!))) {
          return validateReworkPlan(input, targets, true, extraRuns, {
            ...(exit?.anchor.cycle !== undefined ? { preserveCycle: exit.anchor.cycle } : {}),
          });
        }
        return { kind: 'continue', next: 'continue', stage, writesWorkspace: false, autoDerived: true, targetMembers: Object.freeze([...targets]), extraRuns };
      }
      const contTargets = targets ?? defaultHoldTarget ?? (defaultLastMember ? [defaultLastMember] : [input.plan.memberIds[0]!]);
      return buildControlledWriteContinuation({ input, kind: 'continue', stage, targets: contTargets, autoDerived: true, extraRuns });
    }
    throwRulingDirectionRequired(input, `无法为当前退出状态（reason=${reason || 'unknown'}）自动推导唯一后继，请显式指定 next。`);
  }

  // 显式 next === 'continue'：依次映射原 Q 补缺卷、盲咨三态、受控答复、圆桌、待评审、重试、预算恢复，兜底分支严格只读！
  const nextAction: ResumeNextAction = 'continue';
  const reuseBlindExplicit = resolveIncompleteBlindReuse(false);
  if (reuseBlindExplicit) return reuseBlindExplicit;
  const blindConsultExplicit = resolveBlindConsultRecovery(false);
  if (blindConsultExplicit) return blindConsultExplicit;
  const blindSalonExplicit = resolveBlindSalonRecovery(false);
  if (blindSalonExplicit) return blindSalonExplicit;

  if (isRealAskHuman && !blindOrMultiAsk) {
    if (input.plan.template === 'salon') {
      return resolveSalonPublicTurn(input, targets, false, extraRuns, stage, {
        planKind: 'answer_human',
        defaultAskerId: exit?.anchor.askerMemberIds?.[0] ?? defaultLastMember ?? input.plan.memberIds[0],
      });
    }
    const asker = targets ?? (exit?.anchor.askerMemberIds?.length ? [exit.anchor.askerMemberIds[0]!] : [defaultLastMember ?? input.plan.memberIds[0]!]);
    return buildControlledWriteContinuation({ input, kind: 'answer_human', stage, targets: asker, autoDerived: false, extraRuns });
  }
  // salon 覆盖 salon_turn 与 salon_blind（统一守住未公开盲审拦截，已公开后正常切入公开下一轮）
  if (input.plan.template === 'salon' && (stage === 'salon_turn' || stage === 'salon_blind')) {
    return resolveSalonPublicTurn(input, targets, false, extraRuns, stage);
  }
  // 待评审路由（与省略 next 对齐，避免把 author 错派进 review 且强制检 blockingBlind.blocked）
  if (
    (!isInterrupted && (reason === 'review_incomplete' || reason === 'review_unverified')) ||
    (input.plan.template === 'review_loop' && stage === 'review' && (isFault || isInterrupted))
  ) {
    if (!targets || targets.every((id) => input.plan.reviewers.includes(id))) {
      return validateReviewPlan(input, targets, false, extraRuns);
    }
    return {
      kind: 'continue',
      next: nextAction,
      stage,
      writesWorkspace: false,
      autoDerived: false,
      targetMembers: Object.freeze([...targets]),
      extraRuns,
    };
  }
  if (!isInterrupted && stage === 'review' && (reason === 'budget_exhausted' || reason === 'max_reworks_reached')) {
    const hasValidGather = hasValidGatherForCurrentV(input);
    if (!hasValidGather && (!targets || targets.every((id) => input.plan.reviewers.includes(id)))) {
      return validateReviewPlan(input, targets, false, extraRuns);
    }
    // 已有 gather 广播或目标非评审员时，next='continue' 绝不隐式升写权，一律只读续谈
    const contTargets = targets ?? [...input.plan.reviewers];
    return {
      kind: 'continue',
      next: nextAction,
      stage,
      writesWorkspace: false,
      autoDerived: false,
      targetMembers: Object.freeze(contTargets),
      extraRuns,
    };
  }
  if ((isFault || isInterrupted) && !isAmbiguous) {
    const retryTargets = targets ?? defaultHoldTarget ?? (defaultLastMember ? [defaultLastMember] : [input.plan.memberIds[0]!]);
    return buildControlledWriteContinuation({ input, kind: 'retry', stage, targets: retryTargets, autoDerived: false, extraRuns });
  }
  if (reason === 'budget_exhausted' && !isAmbiguous && stage !== 'review') {
    const contTargets = targets ?? defaultHoldTarget ?? (defaultLastMember ? [defaultLastMember] : [input.plan.memberIds[0]!]);
    return buildControlledWriteContinuation({ input, kind: 'continue', stage, targets: contTargets, autoDerived: false, extraRuns });
  }

  // 兜底续谈：严格只读（writesWorkspace: false），绝不允许借 continue 绕过裁决获写权！
  const fallbackTargets = targets ?? defaultHoldTarget ?? (defaultLastMember ? [defaultLastMember] : [...input.plan.memberIds]);
  const currentCycle = input.exitFact?.anchor.cycle ?? input.lastRun?.cycle;
  const holdAskId = pickCompatibleReturnHold(input, fallbackTargets, false, stage, currentCycle);
  return {
    kind: 'continue',
    next: nextAction,
    stage,
    writesWorkspace: false,
    autoDerived: false,
    targetMembers: Object.freeze([...fallbackTargets]),
    ...(input.lastRun?.runId ? { sourceRunId: input.lastRun.runId } : {}),
    ...(holdAskId !== undefined ? { consumeReturnHoldAskPostId: holdAskId } : {}),
    extraRuns,
  };
}
