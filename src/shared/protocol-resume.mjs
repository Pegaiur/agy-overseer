// 协作状态协议恢复规划子模块：单向依赖 primitives / validation / protocol-plan / protocol-boundary（零 node:*、零 process.env）。
import {
  CASE_RESUME_NEXT,
  CASE_STATES,
  isPlainObject,
} from './primitives.mjs';
import {
  ERROR_CODES,
  fail,
  parseIntRange,
} from './validation.mjs';
import {
  computeNextSalonRoundAfterBlind,
  isBlindGatherAskHuman,
  isWritableMember,
  parseUniqueMemberIdList,
} from './protocol-plan.mjs';
import { deriveSuggestedActions } from './protocol-boundary.mjs';

const AMBIGUOUS_REASONS = Object.freeze(new Set([
  'rework_disputed',
  'rework_no_change',
  'rework_outcome_missing',
  'review_approved',
  'consult_gathered',
]));

function collectPlanMembers(plan) {
  if (Array.isArray(plan?.members) && plan.members.length > 0) {
    return plan.members;
  }
  if (plan?.kind === 'single') {
    return plan.member ? [plan.member] : [];
  }
  if (plan?.kind === 'consult') {
    return Array.isArray(plan.participants) ? plan.participants : [];
  }
  if (plan?.kind === 'salon') {
    return [
      ...(Array.isArray(plan.participants) ? plan.participants : []),
      ...(Array.isArray(plan.advisors) ? plan.advisors : []),
    ];
  }
  if (plan?.kind === 'review_loop') {
    return [
      ...(Array.isArray(plan.producers) ? plan.producers : []),
      ...(Array.isArray(plan.reviewers) ? plan.reviewers : []),
      ...(Array.isArray(plan.advisors) ? plan.advisors : []),
    ];
  }
  return [];
}

function isWritableProducer(plan, memberId) {
  return Boolean(
    plan?.kind === 'review_loop' &&
    typeof memberId === 'string' &&
    Array.isArray(plan.producers) &&
    plan.producers.some((m) => m?.id === memberId && isWritableMember(m)),
  );
}

function areTargetsAllReviewers(plan, safeTargets) {
  if (safeTargets === undefined || plan?.kind !== 'review_loop') return true;
  const reviewerIds = new Set((plan.reviewers || []).map((m) => m.id));
  return safeTargets.every((id) => reviewerIds.has(id));
}

function isWritableSingleMember(plan, memberId = undefined) {
  return Boolean(
    plan?.kind === 'single' &&
    isWritableMember(plan.member) &&
    (memberId === undefined || plan.member.id === memberId),
  );
}

/**
 * 恢复写权限资格单一真相源（覆盖 review_loop 生产期与 single 写委托；多目标或只读来源一律只读）。
 */
function canResumeWriteWorkspace(
  plan,
  stage,
  { resolvedTargets = undefined, sourceRunAccess = undefined, sourceMemberId = undefined } = {},
) {
  const targetList = Array.isArray(resolvedTargets) ? resolvedTargets : null;
  if (targetList !== null) {
    if (targetList.length !== 1) return false;
    const onlyTarget = targetList[0];
    if (plan?.kind === 'review_loop') {
      if (stage !== 'implement' && stage !== 'rework') return false;
      if (!isWritableProducer(plan, onlyTarget)) return false;
      if (sourceRunAccess === 'read') {
        return false;
      }
      return true;
    }
    if (plan?.kind === 'single') {
      return stage === 'single' && isWritableSingleMember(plan, onlyTarget) && sourceRunAccess !== 'read';
    }
    return false;
  }

  if (plan?.kind === 'review_loop') {
    if (stage !== 'implement' && stage !== 'rework') return false;
    return (
      sourceRunAccess !== 'read' &&
      (sourceMemberId === undefined || isWritableProducer(plan, sourceMemberId))
    );
  }
  if (plan?.kind === 'single') {
    return stage === 'single' && isWritableSingleMember(plan, sourceMemberId) && sourceRunAccess !== 'read';
  }
  return false;
}

function findWritableAuthor(plan) {
  if (plan.kind === 'review_loop') {
    return plan.lead ?? null;
  }
  if (plan.kind === 'single') {
    return isWritableMember(plan.member) ? plan.member : null;
  }
  const pool = Array.isArray(plan.participants) ? plan.participants : [];
  return (
    pool.find((m) => m?.role === 'author' && isWritableMember(m)) ??
    pool.find((m) => isWritableMember(m)) ??
    null
  );
}

function buildBlindGatherRuntimeState(plan, { blindBlocked = false, currentBlind = undefined } = {}) {
  return {
    template: plan.kind,
    ...(plan.kind === 'consult'
      ? { blind: typeof currentBlind === 'boolean' ? currentBlind : plan.blind === true }
      : {}),
    ...(blindBlocked ? { blindReviewPending: true } : {}),
  };
}

function assertNotBlindBlocked(blindBlocked) {
  if (blindBlocked) {
    fail(ERROR_CODES.STALE_CONTROL, '存在尚未结清的独立盲审，禁止重开新 review 覆盖。', {
      reason: 'blind_review_pending',
    });
  }
}

function assertSalonSingleTarget(safeTargets) {
  if (Array.isArray(safeTargets) && safeTargets.length > 1) {
    fail(
      ERROR_CODES.INVALID_INPUT,
      '顺序公开圆桌（salon_turn）为单席顺序轮转模型，禁止在 targetMembers 中同时指定多个成员。',
      { reason: 'salon_single_target_only', targetMembers: [...safeTargets] },
    );
  }
}

function normalizeSalonTurnMeta(raw) {
  if (!isPlainObject(raw)) return null;
  const memberId = typeof raw.memberId === 'string' && raw.memberId.trim() ? raw.memberId.trim() : null;
  if (!memberId) return null;
  const turnSettled = typeof raw.turnSettled === 'boolean' ? raw.turnSettled : undefined;
  return {
    runId: typeof raw.runId === 'string' && raw.runId.trim() ? raw.runId.trim() : null,
    memberId,
    status: typeof raw.status === 'string' ? raw.status : null,
    stage: typeof raw.stage === 'string' ? raw.stage : null,
    round: Number.isSafeInteger(raw.round) && raw.round >= 1 ? raw.round : null,
    seatIndex: Number.isSafeInteger(raw.seatIndex) && raw.seatIndex >= 0 ? raw.seatIndex : null,
    ...(turnSettled !== undefined ? { turnSettled } : {}),
  };
}

/**
 * 顺序圆桌恢复目标、轮次与席位游标单一真相源（仅在真正进入 salon_turn 时校验单席约束）。
 * - 盲写已广播（anchor.stage === 'salon_blind' && anchor.broadcastPostId !== undefined）：
 *   以 computeNextSalonRoundAfterBlind(maxSalonTurnRound) 作有效首轮且重置席位游标（refTurn = null），不沿用盲写前旧席位与旧轮合议票；
 * - 同席重试由回复事实 turnSettled（true/false/undefined）与 hasPendingReturnHold 决定，undefined 兼容旧案回落 status !== 'completed'。
 */
function resolveSalonTurnContinuity(
  plan,
  {
    kind,
    anchor,
    safeTargets,
    refTurn,
    rosterById,
    maxSalonTurnRound = null,
    hasPendingReturnHold = false,
    pendingBlindBroadcastPostId = null,
  },
) {
  assertSalonSingleTarget(safeTargets);
  const participants = Array.isArray(plan.participants) ? plan.participants : [];
  const effectiveBlindBcId =
    Number.isSafeInteger(pendingBlindBroadcastPostId) && pendingBlindBroadcastPostId >= 1
      ? pendingBlindBroadcastPostId
      : (anchor.stage === 'salon_blind' && anchor.broadcastPostId !== undefined
          ? anchor.broadcastPostId
          : null);
  const afterBlindBroadcast = effectiveBlindBcId !== null;
  const initialRound = afterBlindBroadcast
    ? computeNextSalonRoundAfterBlind(maxSalonTurnRound)
    : (plan.blindFirst ? 2 : 1);
  const effectiveRefTurn = afterBlindBroadcast ? null : refTurn;
  const seatIndexOf = (memberId, fallbackSeat = 0) => {
    const idx = participants.findIndex((m) => m.id === memberId);
    if (idx >= 0) return idx;
    return Number.isSafeInteger(fallbackSeat) && fallbackSeat >= 0 ? fallbackSeat : 0;
  };
  const refSeatIdx = effectiveRefTurn
    ? (effectiveRefTurn.seatIndex !== null
        ? effectiveRefTurn.seatIndex
        : participants.findIndex((m) => m.id === effectiveRefTurn.memberId))
    : -1;
  const refRound = effectiveRefTurn?.round ?? null;
  const sourceRunId = anchor.sourceRunId ?? effectiveRefTurn?.runId ?? null;
  const refIncomplete = Boolean(
    effectiveRefTurn && (
      hasPendingReturnHold === true ||
      (effectiveRefTurn.turnSettled !== undefined
        ? effectiveRefTurn.turnSettled === false
        : effectiveRefTurn.status !== 'completed')
    ),
  );

  const assertWithinMaxRounds = (round) => {
    if (plan.maxRounds !== null && Number.isSafeInteger(round) && round > plan.maxRounds) {
      fail(
        ERROR_CODES.INVALID_INPUT,
        `顺序圆桌恢复后的轮次（第 ${round} 轮）超出 maxRounds 上限（${plan.maxRounds}），拒绝继续派发。`,
        { reason: 'max_rounds_reached', round, maxRounds: plan.maxRounds },
      );
    }
    return round;
  };

  if (kind === 'answer_human') {
    const resolvedTarget =
      safeTargets?.[0] ??
      anchor.askerMemberIds?.[0] ??
      effectiveRefTurn?.memberId ??
      participants[0]?.id ??
      null;
    const matchedIdx = resolvedTarget !== null ? participants.findIndex((m) => m.id === resolvedTarget) : -1;
    const seatIndex = resolvedTarget !== null
      ? seatIndexOf(resolvedTarget, refSeatIdx >= 0 ? refSeatIdx : 0)
      : (refSeatIdx >= 0 ? refSeatIdx : 0);
    const wrapsBack = Boolean(
      Array.isArray(safeTargets) &&
      safeTargets.length === 1 &&
      effectiveRefTurn &&
      matchedIdx >= 0 &&
      refSeatIdx >= 0 &&
      matchedIdx < refSeatIdx,
    );
    const round = assertWithinMaxRounds(
      wrapsBack ? (refRound ?? initialRound) + 1 : (refRound ?? initialRound),
    );
    return {
      ...(resolvedTarget !== null ? { targetMembers: [resolvedTarget] } : {}),
      round,
      seatIndex,
      ...(sourceRunId !== null ? { sourceRunId } : {}),
    };
  }

  if (Array.isArray(safeTargets) && safeTargets.length === 1) {
    const targetId = safeTargets[0];
    const matchedIdx = participants.findIndex((m) => m.id === targetId);
    const seatIndex = matchedIdx >= 0 ? matchedIdx : (refSeatIdx >= 0 ? refSeatIdx : 0);
    // 区分原失败席重试/向后推进与向已完成前席回绕：回绕必推进到下一轮并受 maxRounds 约束
    const wrapsToNextRound =
      matchedIdx >= 0 &&
      refSeatIdx >= 0 &&
      (refIncomplete ? matchedIdx < refSeatIdx : matchedIdx <= refSeatIdx);
    const round = !effectiveRefTurn
      ? initialRound
      : (wrapsToNextRound ? (refRound ?? initialRound) + 1 : (refRound ?? initialRound));
    assertWithinMaxRounds(round);
    return {
      targetMembers: [targetId],
      round,
      seatIndex,
      ...(sourceRunId !== null ? { sourceRunId } : {}),
    };
  }

  if (!effectiveRefTurn) {
    const firstId = participants[0]?.id ?? null;
    const round = assertWithinMaxRounds(initialRound);
    return {
      ...(firstId !== null ? { targetMembers: [firstId] } : {}),
      round,
      seatIndex: 0,
      ...(sourceRunId !== null ? { sourceRunId } : {}),
    };
  }

  if (refIncomplete) {
    const retryTarget = rosterById.has(effectiveRefTurn.memberId)
      ? effectiveRefTurn.memberId
      : (participants[Math.max(0, refSeatIdx)]?.id ?? participants[0]?.id ?? null);
    const seatIndex = retryTarget !== null
      ? seatIndexOf(retryTarget, refSeatIdx >= 0 ? refSeatIdx : 0)
      : (refSeatIdx >= 0 ? refSeatIdx : 0);
    const round = assertWithinMaxRounds(refRound ?? initialRound);
    return {
      ...(retryTarget !== null ? { targetMembers: [retryTarget] } : {}),
      round,
      seatIndex,
      ...(sourceRunId !== null ? { sourceRunId } : {}),
    };
  }

  const nextIdx = participants.length > 0 ? (refSeatIdx + 1) % participants.length : 0;
  const isWrap = participants.length > 0 && refSeatIdx >= 0 && refSeatIdx + 1 >= participants.length;
  const nextId = participants[nextIdx]?.id ?? null;
  const round = assertWithinMaxRounds(isWrap ? (refRound ?? 1) + 1 : Math.max(refRound ?? 1, 1));
  return {
    ...(nextId !== null ? { targetMembers: [nextId] } : {}),
    round,
    seatIndex: nextIdx,
    ...(sourceRunId !== null ? { sourceRunId } : {}),
  };
}

function buildReviewResume(anchor, { stage = 'review', autoDerived, baseFields }) {
  return {
    kind: 'review',
    next: 'review',
    stage,
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    ...(anchor.solicitPostId !== undefined ? { solicitPostId: anchor.solicitPostId } : {}),
    writesWorkspace: false,
    autoDerived,
    deliveryPostId: anchor.deliveryPostId ?? null,
    ...baseFields,
  };
}

function buildReadOnlyContinueResume(anchor, { autoDerived, baseFields }) {
  return {
    kind: 'continue',
    next: 'continue',
    stage: anchor.stage,
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    ...(anchor.deliveryPostId !== undefined ? { deliveryPostId: anchor.deliveryPostId } : {}),
    ...(anchor.broadcastPostId !== undefined ? { broadcastPostId: anchor.broadcastPostId } : {}),
    writesWorkspace: false,
    autoDerived,
    ...baseFields,
  };
}

function buildAnswerHumanResume(
  plan,
  anchor,
  {
    safeTargets,
    safeExtraRuns,
    safeMessage,
    sourceRunAccess,
    sourceMemberId,
    refTurn,
    rosterById,
    maxSalonTurnRound,
    pendingBlindBroadcastPostId = null,
    autoDerived,
  },
) {
  if (plan.kind === 'salon') {
    const salonCont = resolveSalonTurnContinuity(plan, {
      kind: 'answer_human',
      anchor,
      safeTargets,
      refTurn,
      rosterById,
      maxSalonTurnRound,
      pendingBlindBroadcastPostId,
    });
    const resolvedBcId =
      anchor.broadcastPostId ??
      (Number.isSafeInteger(pendingBlindBroadcastPostId) && pendingBlindBroadcastPostId >= 1
        ? pendingBlindBroadcastPostId
        : undefined);
    return {
      kind: 'answer_human',
      next: 'continue',
      stage: 'salon_turn',
      ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
      ...(resolvedBcId !== undefined ? { broadcastPostId: resolvedBcId } : {}),
      writesWorkspace: false,
      autoDerived,
      extraRuns: safeExtraRuns,
      ...(safeMessage !== undefined ? { message: safeMessage } : {}),
      ...salonCont,
    };
  }
  const resolvedTargets = safeTargets ?? anchor.askerMemberIds;
  const writableAnswer = canResumeWriteWorkspace(plan, anchor.stage, {
    resolvedTargets,
    sourceRunAccess,
    sourceMemberId,
  });
  return {
    kind: 'answer_human',
    next: 'continue',
    stage: anchor.stage,
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    ...(anchor.sourceRunId !== undefined ? { sourceRunId: anchor.sourceRunId } : {}),
    ...(anchor.deliveryPostId !== undefined ? { deliveryPostId: anchor.deliveryPostId } : {}),
    ...(anchor.broadcastPostId !== undefined ? { broadcastPostId: anchor.broadcastPostId } : {}),
    writesWorkspace: writableAnswer,
    autoDerived,
    extraRuns: safeExtraRuns,
    ...(safeMessage !== undefined ? { message: safeMessage } : {}),
    ...(resolvedTargets !== undefined ? { targetMembers: resolvedTargets } : {}),
  };
}

function buildSalonNextTurnResume(
  plan,
  anchor,
  {
    safeTargets,
    refTurn,
    rosterById,
    maxSalonTurnRound = null,
    hasPendingReturnHold = false,
    pendingBlindBroadcastPostId = null,
    autoDerived,
    baseFields,
  },
) {
  const salonCont = resolveSalonTurnContinuity(plan, {
    kind: 'salon_next_turn',
    anchor,
    safeTargets,
    refTurn,
    rosterById,
    maxSalonTurnRound,
    hasPendingReturnHold,
    pendingBlindBroadcastPostId,
  });
  const resolvedBcId =
    anchor.broadcastPostId ??
    (Number.isSafeInteger(pendingBlindBroadcastPostId) && pendingBlindBroadcastPostId >= 1
      ? pendingBlindBroadcastPostId
      : undefined);
  return {
    kind: 'salon_next_turn',
    next: 'continue',
    stage: 'salon_turn',
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    ...(resolvedBcId !== undefined ? { broadcastPostId: resolvedBcId } : {}),
    writesWorkspace: false,
    autoDerived,
    ...baseFields,
    ...salonCont,
  };
}

/**
 * 构建带权限与目标绑定的恢复计划（目标绑定与写权限解耦）：
 * - 写权限始终由 canResumeWriteWorkspace 判定；
 * - 写恢复自动绑定合法可写来源成员；
 * - 非写 retry 仅在单席 fault 或明确 sourceIsAskReply === true 时绑定合法来源成员（防 pause 活跃席误跳过另一席 returnHold）。
 */
function buildBoundWriteResume(
  plan,
  anchor,
  {
    kind,
    exitClass = null,
    safeTargets,
    sourceRunAccess,
    sourceMemberId,
    sourceIsAskReply = false,
    rosterById,
    autoDerived,
    baseFields,
  },
) {
  const writesWorkspace = canResumeWriteWorkspace(plan, anchor.stage, {
    resolvedTargets: safeTargets,
    sourceRunAccess,
    sourceMemberId,
  });
  const hasValidSourceMember =
    safeTargets === undefined &&
    typeof sourceMemberId === 'string' &&
    rosterById?.has(sourceMemberId);
  let boundTargets;
  if (hasValidSourceMember) {
    if (writesWorkspace && isWritableMember(rosterById.get(sourceMemberId))) {
      boundTargets = [sourceMemberId];
    } else if (kind === 'retry' && (exitClass === 'fault' || sourceIsAskReply === true)) {
      boundTargets = [sourceMemberId];
    }
  }
  return {
    kind,
    next: 'continue',
    stage: anchor.stage,
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    ...(kind === 'retry'
      ? { sourceRunId: anchor.sourceRunId ?? null }
      : (anchor.sourceRunId !== undefined ? { sourceRunId: anchor.sourceRunId } : {})),
    ...(anchor.deliveryPostId !== undefined ? { deliveryPostId: anchor.deliveryPostId } : {}),
    ...(anchor.broadcastPostId !== undefined ? { broadcastPostId: anchor.broadcastPostId } : {}),
    writesWorkspace,
    autoDerived,
    ...baseFields,
    ...(boundTargets !== undefined ? { targetMembers: boundTargets } : {}),
  };
}

function buildRetryResume(
  plan,
  anchor,
  { exitClass = null, safeTargets, sourceRunAccess, sourceMemberId, sourceIsAskReply = false, rosterById, autoDerived, baseFields },
) {
  return buildBoundWriteResume(plan, anchor, {
    kind: 'retry',
    exitClass,
    safeTargets,
    sourceRunAccess,
    sourceMemberId,
    sourceIsAskReply,
    rosterById,
    autoDerived,
    baseFields,
  });
}

function isAmbiguousWhenNextOmitted(plan, exitEnvelope, { currentBlind = undefined } = {}) {
  // 人工 pause（interrupted）或故障（fault）绝非齐卷裁决出点，严禁自定义 pause reason（如 ask_human / review_approved）遮蔽恢复路由
  if (exitEnvelope.class === 'interrupted' || exitEnvelope.class === 'fault') {
    return false;
  }
  const { reason, anchor } = exitEnvelope;
  if (AMBIGUOUS_REASONS.has(reason)) return true;
  if (reason === 'ask_human') {
    return isBlindGatherAskHuman(exitEnvelope, buildBlindGatherRuntimeState(plan, { currentBlind }));
  }
  if (reason === 'review_completed') return true;
  if (anchor.stage === 'review' && reason === 'rework_completed') return true;
  return false;
}

/**
 * 单一可选 next 恢复规划纯函数：
 * - 内部信任已构造好的 plan 与 exitEnvelope；
 * - 显式 targetMembers 按冻结名册 Fail-Closed 校验，任一未知成员整批拒收；
 * - 写权限资格、盲写三态分流、顺序圆桌单席约束与轮次/席位连续性均在此收口为单一真相源；
 * - next 省略时仅在唯一合法后继上自动解析；歧义出点一律 Fail-Closed 抛 ContractError(INVALID_INPUT)；
 * - publish 仅公开已齐卷答卷，绝不绕过裁决启动写盘。
 */
export function resolveResumePlan({
  plan,
  caseState = 'waiting',
  exitEnvelope,
  next = undefined,
  message = undefined,
  extraRuns = 0,
  targetMembers = undefined,
  blockingBlind = null,
  currentSolicitBlind = undefined,
  currentSolicitPublished = undefined,
  sourceRunAccess = undefined,
  sourceMemberId = undefined,
  sourceIsAskReply = false,
  sourceRunMeta = null,
  salonLastTurn = null,
  maxSalonTurnRound = null,
  hasPendingReturnHold = false,
  pendingBlindBroadcastPostId = null,
} = {}) {
  if (!CASE_STATES.includes(caseState) || caseState !== 'waiting') {
    fail(ERROR_CODES.STALE_CONTROL, `仅 waiting 状态委托可恢复（当前 state=${String(caseState)}）。`, {
      reason: 'case_not_waiting',
    });
  }
  if (next !== undefined && !CASE_RESUME_NEXT.includes(next)) {
    fail(ERROR_CODES.INVALID_INPUT, `case.next 取值非法：${String(next)}`);
  }
  const safeExtraRuns = parseIntRange(extraRuns, 'case.extraRuns', 0, 32);
  const safeMessage = message === undefined ? undefined : String(message);
  const safeTargets = targetMembers === undefined ? undefined : parseUniqueMemberIdList(targetMembers, 'case.targetMembers');
  const rosterMembers = collectPlanMembers(plan);
  const rosterById = new Map(
    rosterMembers.filter((m) => isPlainObject(m) && typeof m.id === 'string').map((m) => [m.id, m]),
  );
  if (safeTargets !== undefined) {
    if (safeTargets.length === 0) {
      fail(ERROR_CODES.INVALID_INPUT, 'case.targetMembers 不能为空数组。', {
        reason: 'unknown_target_member',
      });
    }
    const unknownTargets = safeTargets.filter((id) => !rosterById.has(id));
    if (unknownTargets.length > 0) {
      fail(
        ERROR_CODES.INVALID_INPUT,
        `case.targetMembers 包含不在冻结名册中的未知成员：${unknownTargets.join(', ')}`,
        { reason: 'unknown_target_member', unknownMembers: unknownTargets },
      );
    }
  }
  const unresolvedRunIds = Array.isArray(exitEnvelope.unresolvedRunIds) ? exitEnvelope.unresolvedRunIds : [];
  if (unresolvedRunIds.length > 0) {
    fail(ERROR_CODES.STALE_CONTROL, '存在未释放的 unknown 运行占位，请先执行 release。', {
      reason: 'unresolved_runs',
    });
  }

  const { reason, anchor } = exitEnvelope;
  const blindBlocked = blockingBlind === true || blockingBlind?.blocked === true;
  const blindState = isPlainObject(blockingBlind) ? (blockingBlind.state ?? null) : null;
  const blockingSolicitId =
    isPlainObject(blockingBlind) && Number.isSafeInteger(blockingBlind.solicitPostId) && blockingBlind.solicitPostId >= 1
      ? blockingBlind.solicitPostId
      : null;

  // 分别表达“当前 Q 是否已公开广播”与“当前 Q 是否为独立盲写”，禁止混用或退回初始 plan.blind
  const isCurrentSolicitPublished =
    typeof currentSolicitPublished === 'boolean'
      ? currentSolicitPublished
      : anchor.broadcastPostId !== undefined;

  const isCurrentSolicitBlind = (() => {
    if (typeof currentSolicitBlind === 'boolean') return currentSolicitBlind;
    if (anchor.stage === 'salon_blind' || anchor.stage === 'review') return true;
    if (anchor.stage === 'consult') {
      if (blockingSolicitId !== null && anchor.solicitPostId !== undefined) {
        return anchor.solicitPostId === blockingSolicitId;
      }
      return plan.blind === true;
    }
    return false;
  })();

  // 修复历史 failed_incomplete 污染：不以 anchor.broadcastPostId 覆盖 blindBlocked===true；
  // anchor 缺 solicitPostId 且缺 broadcastPostId 时保守视 failed_incomplete 为未公开盲写。
  const failedIncompleteMatchesCurrent = (() => {
    if (blindState !== 'failed_incomplete') return false;
    if (isCurrentSolicitPublished) return false;
    if (currentSolicitBlind === false) return false;
    if (anchor.solicitPostId !== undefined && blockingSolicitId !== null) {
      return anchor.solicitPostId === blockingSolicitId;
    }
    if (anchor.solicitPostId === undefined && anchor.broadcastPostId === undefined) {
      return true;
    }
    if (currentSolicitBlind === true) return true;
    return anchor.stage === 'salon_blind' || anchor.stage === 'review' || (anchor.stage === 'consult' && plan.blind === true);
  })();

  const hasUnpublishedBlindSolicit =
    blindBlocked ||
    blindState === 'in_flight' ||
    blindState === 'ready_to_publish' ||
    failedIncompleteMatchesCurrent;

  const suggestedActions = Array.isArray(exitEnvelope.suggestedActions)
    ? exitEnvelope.suggestedActions
    : deriveSuggestedActions(exitEnvelope, {
        unresolvedRunIds,
        runtimeState: buildBlindGatherRuntimeState(plan, {
          blindBlocked,
          currentBlind: isCurrentSolicitBlind,
        }),
      });

  const normalizedSourceTurn = normalizeSalonTurnMeta(sourceRunMeta);
  const normalizedSalonLastTurn = normalizeSalonTurnMeta(salonLastTurn);
  const salonRefTurn =
    normalizedSourceTurn && normalizedSourceTurn.stage === 'salon_turn'
      ? normalizedSourceTurn
      : normalizedSalonLastTurn;

  const baseFields = {
    extraRuns: safeExtraRuns,
    ...(safeMessage !== undefined ? { message: safeMessage } : {}),
    ...(safeTargets !== undefined ? { targetMembers: safeTargets } : {}),
  };

  // 显式 publish：仅在盲审已齐卷待公开（ready_to_publish）时允许，绝不绕过裁决启动写盘
  if (next === 'publish') {
    if (blindState !== 'ready_to_publish') {
      const msg = blindState === 'in_flight'
        ? '盲审尚有在途运行，不可提前公开答卷。'
        : '仅在盲审已齐卷待公开（ready_to_publish）时允许执行 publish。';
      const detailReason = blindState === 'in_flight'
        ? 'blind_review_pending'
        : (blindState === 'failed_incomplete' ? 'blind_review_incomplete' : 'no_ready_blind_review');
      fail(ERROR_CODES.STALE_CONTROL, msg, {
        reason: detailReason,
        ...(blindState !== null ? { blindState } : {}),
      });
    }
    return {
      kind: 'publish',
      next: 'publish',
      stage: anchor.stage,
      writesWorkspace: false,
      autoDerived: false,
      solicitPostId: anchor.solicitPostId ?? null,
      ...baseFields,
    };
  }

  // 显式 review
  if (next === 'review') {
    assertNotBlindBlocked(blindBlocked);
    if (plan.kind === 'review_loop') {
      if (!Array.isArray(plan.reviewers) || plan.reviewers.length === 0) {
        fail(ERROR_CODES.INVALID_INPUT, 'review_loop 缺少只读 reviewer，无法发起评审。', {
          reason: 'reviewers_missing',
        });
      }
      if (safeTargets !== undefined) {
        const reviewerIds = new Set(plan.reviewers.map((m) => m.id));
        const nonReviewers = safeTargets.filter((id) => !reviewerIds.has(id));
        if (nonReviewers.length > 0) {
          fail(
            ERROR_CODES.INVALID_INPUT,
            `review_loop 盲审目标必须属于只读 reviewer 名册：${nonReviewers.join(', ')}`,
            { reason: 'review_target_not_reviewer', nonReviewers },
          );
        }
      }
    }
    const stage = plan.kind === 'salon'
      ? 'salon_blind'
      : (plan.kind === 'consult' ? 'consult' : 'review');
    return buildReviewResume(anchor, { stage, autoDerived: false, baseFields });
  }

  const isInterrupted = exitEnvelope.class === 'interrupted';

  // 显式 rework：所有模板统一校验存在可写作者成员，显式 targetMembers 须为单名可写作者，且禁止真实 no_gather_broadcast 绕过齐卷广播直接返工
  if (next === 'rework') {
    if (!isInterrupted && reason === 'no_gather_broadcast') {
      fail(ERROR_CODES.STALE_CONTROL, '评审尚未齐卷并写入广播，禁止跳过盲审直接发起返工。', {
        reason: 'no_gather_broadcast',
      });
    }
    if (!findWritableAuthor(plan)) {
      fail(ERROR_CODES.INVALID_INPUT, `${plan.kind} 缺少可写作者成员，无法发起返工。`, {
        reason: 'writable_author_missing',
      });
    }
    if (safeTargets !== undefined) {
      const targetOk =
        safeTargets.length === 1 &&
        (plan.kind === 'review_loop'
          ? isWritableProducer(plan, safeTargets[0])
          : isWritableMember(rosterById.get(safeTargets[0])));
      if (!targetOk) {
        fail(
          ERROR_CODES.INVALID_INPUT,
          'rework 仅允许指定单名可写作者成员，拒绝多目标或只读成员。',
          { reason: 'rework_target_not_writable', targetMembers: [...safeTargets] },
        );
      }
    }
    return {
      kind: 'rework',
      next: 'rework',
      stage: 'rework',
      writesWorkspace: true,
      autoDerived: false,
      deliveryPostId: anchor.deliveryPostId ?? null,
      broadcastPostId: anchor.broadcastPostId ?? null,
      ...baseFields,
    };
  }

  const blindGatherRt = buildBlindGatherRuntimeState(plan, { currentBlind: isCurrentSolicitBlind });
  const canEnterSalonTurn =
    plan.kind === 'salon' &&
    (anchor.stage === 'salon_turn' || (anchor.stage === 'salon_blind' && !hasUnpublishedBlindSolicit));

  // salon_blind 与盲审 consult 的未公开盲写三态恢复收口（保留 in_flight / ready_to_publish / failed_incomplete 差异）
  const resolveSalonOrConsultBlindRecovery = (autoDerived) => {
    const isTarget =
      (plan.kind === 'salon' && anchor.stage === 'salon_blind') ||
      (plan.kind === 'consult' &&
        anchor.stage === 'consult' &&
        (blindBlocked || (isCurrentSolicitBlind && !isCurrentSolicitPublished)));
    if (!isTarget || !hasUnpublishedBlindSolicit) return null;
    const isRecoveryExit =
      exitEnvelope.class === 'fault' ||
      exitEnvelope.class === 'interrupted' ||
      reason === 'budget_exhausted' ||
      reason === 'blind_review_pending';
    if (!isRecoveryExit) return null;
    if (blindState === 'ready_to_publish') {
      // salon 在 ready_to_publish 放行发广播后唯一合法后继是单席 salon_turn，控制边界须立即守住单席约束（不误伤 failed_incomplete 多目标重审）
      if (plan.kind === 'salon') {
        assertSalonSingleTarget(safeTargets);
      }
      return buildReadOnlyContinueResume(anchor, { autoDerived, baseFields });
    }
    if (blindState === 'in_flight' || blindBlocked) {
      assertNotBlindBlocked(true);
    }
    if (failedIncompleteMatchesCurrent) {
      const stage = plan.kind === 'salon' ? 'salon_blind' : 'consult';
      return buildReviewResume(anchor, { stage, autoDerived, baseFields });
    }
    return null;
  };

  // review_loop 盲审三态恢复辅助：ready_to_publish 放行发广播，in_flight 在省略 next 时 Fail-Closed（保留显式 continue 既有行为）
  const resolveReviewLoopBlindOrReopen = ({ autoDerived, allowContinueOnInFlight = false }) => {
    if (blindState === 'ready_to_publish') {
      // salon 在 ready_to_publish 放行发广播后唯一合法后继是单席 salon_turn，控制边界须立即守住单席约束（不误伤 failed_incomplete 多目标重审）
      if (plan.kind === 'salon') {
        assertSalonSingleTarget(safeTargets);
      }
      return buildReadOnlyContinueResume(anchor, { autoDerived, baseFields });
    }
    if (areTargetsAllReviewers(plan, safeTargets)) {
      if (blindBlocked) {
        if (allowContinueOnInFlight) {
          return buildReadOnlyContinueResume(anchor, { autoDerived, baseFields });
        }
        assertNotBlindBlocked(true);
      }
      return buildReviewResume(anchor, { stage: 'review', autoDerived, baseFields });
    }
    return buildReadOnlyContinueResume(anchor, { autoDerived, baseFields });
  };

  // 区分真实齐卷/回合 ask_human 裁决与人工 pause(reason='ask_human')（interrupted）
  const isRealAskHuman =
    reason === 'ask_human' &&
    !isInterrupted &&
    exitEnvelope.class !== 'fault';

  // 省略 next：仅在唯一合法后继上自动解析；歧义出点 Fail-Closed
  if (next === undefined) {
    // 优先处理当前未公开盲写恢复三态（严禁自定义 pause reason 如 no_gather_broadcast / ask_human 遮蔽盲写三态）
    const blindRecovery = resolveSalonOrConsultBlindRecovery(true);
    if (blindRecovery) return blindRecovery;

    if (!isInterrupted && reason === 'no_gather_broadcast') {
      fail(ERROR_CODES.STALE_CONTROL, '评审尚未齐卷并写入广播，禁止自动重试无广播绑定的返工。', {
        reason: 'no_gather_broadcast',
      });
    }

    if (isAmbiguousWhenNextOmitted(plan, exitEnvelope, { currentBlind: isCurrentSolicitBlind })) {
      fail(
        ERROR_CODES.INVALID_INPUT,
        `当前退出原因 ${reason} 存在多个合法后继，请显式指定 next 或 close。`,
        {
          reason: 'ruling_direction_required',
          exitReason: reason,
          suggestedActions: [...suggestedActions],
        },
      );
    }

    // 兼容已持久化的旧 needs_ruling / blind_review_pending 退出事实（不抢跑人工 pause）
    if (!isInterrupted && reason === 'blind_review_pending') {
      if (plan.kind === 'review_loop' && anchor.stage === 'review') {
        return resolveReviewLoopBlindOrReopen({ autoDerived: true, allowContinueOnInFlight: false });
      }
      if (blindState === 'ready_to_publish') {
        if (plan.kind === 'salon') {
          assertSalonSingleTarget(safeTargets);
        }
        return buildReadOnlyContinueResume(anchor, { autoDerived: true, baseFields });
      }
      if (blindState === 'in_flight' || blindBlocked) {
        assertNotBlindBlocked(true);
      }
    }

    if (isRealAskHuman) {
      return buildAnswerHumanResume(plan, anchor, {
        safeTargets,
        safeExtraRuns,
        safeMessage,
        sourceRunAccess,
        sourceMemberId,
        refTurn: salonRefTurn,
        rosterById,
        maxSalonTurnRound,
        pendingBlindBroadcastPostId,
        autoDerived: true,
      });
    }

    if (!isInterrupted && (reason === 'max_reworks_reached' || reason === 'budget_exhausted')) {
      if (plan.kind === 'review_loop' && anchor.stage === 'review' && anchor.broadcastPostId !== undefined) {
        const canAutoReworkTarget =
          safeTargets === undefined ||
          (safeTargets.length === 1 && isWritableProducer(plan, safeTargets[0]));
        if (canAutoReworkTarget) {
          return {
            kind: 'rework',
            next: 'rework',
            stage: 'rework',
            writesWorkspace: true,
            autoDerived: true,
            deliveryPostId: anchor.deliveryPostId ?? null,
            broadcastPostId: anchor.broadcastPostId,
            ...baseFields,
          };
        }
        return buildReadOnlyContinueResume(anchor, { autoDerived: true, baseFields });
      }
      if (plan.kind === 'review_loop' && anchor.stage === 'review' && anchor.broadcastPostId === undefined) {
        return resolveReviewLoopBlindOrReopen({ autoDerived: true, allowContinueOnInFlight: false });
      }
      if (canEnterSalonTurn) {
        return buildSalonNextTurnResume(plan, anchor, {
          safeTargets,
          refTurn: salonRefTurn,
          rosterById,
          maxSalonTurnRound,
          hasPendingReturnHold,
          pendingBlindBroadcastPostId,
          autoDerived: true,
          baseFields,
        });
      }
      return buildBoundWriteResume(plan, anchor, {
        kind: 'continue',
        exitClass: exitEnvelope.class,
        safeTargets,
        sourceRunAccess,
        sourceMemberId,
        sourceIsAskReply,
        rosterById,
        autoDerived: true,
        baseFields,
      });
    }

    if (!isInterrupted && (reason === 'review_incomplete' || reason === 'review_unverified')) {
      return resolveReviewLoopBlindOrReopen({ autoDerived: true, allowContinueOnInFlight: false });
    }

    if (exitEnvelope.class === 'fault' || isInterrupted) {
      if (plan.kind === 'review_loop' && anchor.stage === 'review') {
        return resolveReviewLoopBlindOrReopen({ autoDerived: true, allowContinueOnInFlight: false });
      }
      if (canEnterSalonTurn) {
        return buildSalonNextTurnResume(plan, anchor, {
          safeTargets,
          refTurn: salonRefTurn,
          rosterById,
          maxSalonTurnRound,
          hasPendingReturnHold,
          pendingBlindBroadcastPostId,
          autoDerived: true,
          baseFields,
        });
      }
      return buildRetryResume(plan, anchor, {
        exitClass: exitEnvelope.class,
        safeTargets,
        sourceRunAccess,
        sourceMemberId,
        sourceIsAskReply,
        rosterById,
        autoDerived: true,
        baseFields,
      });
    }

    if (plan.kind === 'salon' && (reason === 'salon_turn_ready' || reason === 'salon_continue' || reason === 'salon_round_incomplete')) {
      return buildSalonNextTurnResume(plan, anchor, {
        safeTargets,
        refTurn: salonRefTurn,
        rosterById,
        maxSalonTurnRound,
        hasPendingReturnHold,
        pendingBlindBroadcastPostId,
        autoDerived: true,
        baseFields,
      });
    }

    fail(
      ERROR_CODES.INVALID_INPUT,
      `当前退出原因 ${reason} 无唯一自动后继，请显式指定 next 或 close。`,
      {
        reason: 'ruling_direction_required',
        exitReason: reason,
        suggestedActions: [...suggestedActions],
      },
    );
  }

  // 显式 next === 'continue'：兼容映射到同一组受控后继，绝不绕过裁决启动未授权写盘
  const explicitBlindRecovery = resolveSalonOrConsultBlindRecovery(false);
  if (explicitBlindRecovery) return explicitBlindRecovery;

  if (!isInterrupted && reason === 'blind_review_pending') {
    if (plan.kind === 'review_loop' && anchor.stage === 'review') {
      return resolveReviewLoopBlindOrReopen({ autoDerived: false, allowContinueOnInFlight: false });
    }
    if (blindState === 'ready_to_publish') {
      if (plan.kind === 'salon') {
        assertSalonSingleTarget(safeTargets);
      }
      return buildReadOnlyContinueResume(anchor, { autoDerived: false, baseFields });
    }
    if (blindState === 'in_flight' || blindBlocked) {
      assertNotBlindBlocked(true);
    }
  }

  if (isRealAskHuman && !isBlindGatherAskHuman(exitEnvelope, blindGatherRt)) {
    return buildAnswerHumanResume(plan, anchor, {
      safeTargets,
      safeExtraRuns,
      safeMessage,
      sourceRunAccess,
      sourceMemberId,
      refTurn: salonRefTurn,
      rosterById,
      maxSalonTurnRound,
      pendingBlindBroadcastPostId,
      autoDerived: false,
    });
  }
  if (canEnterSalonTurn) {
    return buildSalonNextTurnResume(plan, anchor, {
      safeTargets,
      refTurn: salonRefTurn,
      rosterById,
      maxSalonTurnRound,
      hasPendingReturnHold,
      pendingBlindBroadcastPostId,
      autoDerived: false,
      baseFields,
    });
  }
  if (exitEnvelope.class === 'fault' || isInterrupted) {
    if (!isInterrupted && reason === 'no_gather_broadcast') {
      fail(ERROR_CODES.STALE_CONTROL, '评审尚未齐卷并写入广播，禁止重试无广播绑定的返工。', {
        reason: 'no_gather_broadcast',
      });
    }
    if (plan.kind === 'review_loop' && anchor.stage === 'review') {
      // 保留既有 blind-visibility.test.mjs 显式 continue 在 review_loop in_flight 下的只读回退行为
      return resolveReviewLoopBlindOrReopen({ autoDerived: false, allowContinueOnInFlight: true });
    }
    return buildRetryResume(plan, anchor, {
      exitClass: exitEnvelope.class,
      safeTargets,
      sourceRunAccess,
      sourceMemberId,
      sourceIsAskReply,
      rosterById,
      autoDerived: false,
      baseFields,
    });
  }
  if (
    reason === 'review_incomplete' ||
    reason === 'review_unverified' ||
    (!blindBlocked &&
      plan.kind === 'review_loop' &&
      anchor.stage === 'review' &&
      anchor.broadcastPostId === undefined)
  ) {
    if (blindState === 'ready_to_publish') {
      return buildReadOnlyContinueResume(anchor, { autoDerived: false, baseFields });
    }
    if (areTargetsAllReviewers(plan, safeTargets)) {
      assertNotBlindBlocked(blindBlocked);
      return buildReviewResume(anchor, { stage: 'review', autoDerived: false, baseFields });
    }
  }
  if (reason === 'budget_exhausted') {
    return buildBoundWriteResume(plan, anchor, {
      kind: 'continue',
      exitClass: exitEnvelope.class,
      safeTargets,
      sourceRunAccess,
      sourceMemberId,
      sourceIsAskReply,
      rosterById,
      autoDerived: false,
      baseFields,
    });
  }
  return buildReadOnlyContinueResume(anchor, { autoDerived: false, baseFields });
}
