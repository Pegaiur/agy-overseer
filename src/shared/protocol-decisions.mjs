// 协作状态协议判定子模块：评审齐卷仲裁、返工结算判定、恢复计划解析与广播合法性校验（零 node:*、零 process.env）。
import {
  CASE_RESUME_NEXT,
  CASE_STATES,
  isPlainObject,
  isReviewOutcome,
  isReworkOutcome,
} from './primitives.mjs';
import {
  CONTROL_CHAR_RE,
  ERROR_CODES,
  fail,
  parseIntRange,
} from './validation.mjs';
import {
  buildSanitizedAnchor,
  extractActionError,
  extractReplyAction,
  isBlindGatherAskHuman,
  mapActionErrorCodeToReason,
  parseNonNegInt,
  parseUniqueMemberIdList,
} from './protocol-plan.mjs';
import {
  createExitFact,
  deriveSuggestedActions,
  normalizeReviewBasis,
} from './protocol-boundary.mjs';

const AMBIGUOUS_REASONS = Object.freeze(new Set([
  'rework_disputed',
  'rework_no_change',
  'rework_outcome_missing',
  'review_approved',
  'consult_gathered',
]));

/**
 * 计算 review_loop 返工所需配对预算（1 次写返工 + 全部只读复审席）。
 */
export function computeRequiredReworkRuns(plan, writerCount = 1) {
  if (plan?.kind === 'review_loop' && !plan.legacyPauseAfterRework) {
    return writerCount + (Array.isArray(plan.reviewers) ? plan.reviewers.length : 0);
  }
  return writerCount;
}

/**
 * 校验齐卷广播是否与当前有效交付版本对齐（供 Store 与 Sidecar 共同复用单一实现）。
 */
export function isValidGatherBroadcastForDelivery(
  gatherPost,
  caseId,
  { currentV = null, planDeliveryPostId = null, getPostById = null } = {},
) {
  if (!gatherPost || gatherPost.caseId !== caseId || gatherPost.kind !== 'broadcast') {
    return false;
  }
  if (gatherPost.payload?.kind === 'ask_gather') {
    return false;
  }
  const hasCurrentV = Number.isSafeInteger(currentV) && currentV >= 1;
  if (!hasCurrentV) {
    return false;
  }
  const hasPlanDeliv = Number.isSafeInteger(planDeliveryPostId) && planDeliveryPostId >= 1;
  if (hasPlanDeliv && planDeliveryPostId !== currentV) {
    return false;
  }
  if (gatherPost.payload?.deliveryPostId !== currentV) {
    return false;
  }
  if (typeof getPostById === 'function') {
    const solicitId = gatherPost.refPostId ?? gatherPost.payload?.solicitPostId ?? null;
    if (!Number.isSafeInteger(solicitId) || solicitId < 1) {
      return false;
    }
    const solicitPost = getPostById(solicitId);
    if (
      !solicitPost ||
      solicitPost.caseId !== caseId ||
      solicitPost.kind !== 'solicit' ||
      solicitPost.payload?.phase !== 'review' ||
      solicitPost.payload?.deliveryPostId !== currentV
    ) {
      return false;
    }
  }
  return true;
}

function extractReplyMemberId(reply) {
  if (!isPlainObject(reply)) return null;
  const raw = reply.fromMember ?? reply.memberId ?? reply.payload?.fromMember ?? null;
  return typeof raw === 'string' && raw.trim() && !CONTROL_CHAR_RE.test(raw) && !/\s/.test(raw)
    ? raw.trim()
    : null;
}

function extractReplyPostId(reply) {
  if (!isPlainObject(reply)) return null;
  const raw = reply.postId ?? reply.id ?? null;
  if (Number.isSafeInteger(raw) && raw >= 1) return raw;
  return null;
}

function extractStructuredReviewOutcome(reply) {
  const action = extractReplyAction(reply);
  if (action) {
    if (action.action !== 'complete' || action.implicit === true) {
      return undefined;
    }
    return action.outcome;
  }
  if (!isPlainObject(reply)) return undefined;
  if (Object.hasOwn(reply, 'outcome')) return reply.outcome;
  if (isPlainObject(reply.payload) && Object.hasOwn(reply.payload, 'outcome')) {
    return reply.payload.outcome;
  }
  return undefined;
}

function isWritableMember(member) {
  return Boolean(
    isPlainObject(member) &&
    (member.access === 'write' || (member.access !== 'read' && member.purpose === 'implement')),
  );
}

function areAllTargetsWritableProducers(plan, targetIds) {
  if (plan?.kind !== 'review_loop' || !Array.isArray(targetIds) || targetIds.length === 0) {
    return false;
  }
  const producerIds = new Set((plan.producers || []).map((m) => m.id));
  return targetIds.every((id) => producerIds.has(id));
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

function buildBlindGatherRuntimeState(plan, { blindBlocked = false } = {}) {
  return {
    template: plan.kind,
    ...(plan.kind === 'consult' ? { blind: plan.blind === true } : {}),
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

function buildReviewResume(anchor, { stage = 'review', autoDerived, baseFields }) {
  return {
    kind: 'review',
    next: 'review',
    stage,
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    writesWorkspace: false,
    autoDerived,
    deliveryPostId: anchor.deliveryPostId ?? null,
    ...baseFields,
  };
}

function buildAnswerHumanResume(plan, anchor, { safeTargets, safeExtraRuns, safeMessage, autoDerived }) {
  const resolvedTargets = safeTargets ?? anchor.askerMemberIds;
  const writableAnswer =
    (anchor.stage === 'implement' || anchor.stage === 'rework') &&
    areAllTargetsWritableProducers(plan, resolvedTargets);
  return {
    kind: 'answer_human',
    next: 'continue',
    stage: anchor.stage,
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    ...(anchor.deliveryPostId !== undefined ? { deliveryPostId: anchor.deliveryPostId } : {}),
    ...(anchor.broadcastPostId !== undefined ? { broadcastPostId: anchor.broadcastPostId } : {}),
    writesWorkspace: writableAnswer,
    autoDerived,
    extraRuns: safeExtraRuns,
    ...(safeMessage !== undefined ? { message: safeMessage } : {}),
    ...(resolvedTargets !== undefined ? { targetMembers: resolvedTargets } : {}),
  };
}

function buildSalonNextTurnResume(anchor, { autoDerived, baseFields }) {
  return {
    kind: 'salon_next_turn',
    next: 'continue',
    stage: 'salon_turn',
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    writesWorkspace: false,
    autoDerived,
    ...baseFields,
  };
}

function buildRetryResume(plan, anchor, { reason, sourceRunAccess, sourceMemberId, autoDerived, baseFields }) {
  const retrySourceIsWritableProducer =
    reason === 'peer_ask_incomplete' ||
    (sourceRunAccess !== 'read' &&
      (sourceMemberId === undefined ||
        (plan.kind === 'review_loop' && Array.isArray(plan.producers) && plan.producers.some((m) => m.id === sourceMemberId))));
  return {
    kind: 'retry',
    next: 'continue',
    stage: anchor.stage,
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    sourceRunId: anchor.sourceRunId ?? null,
    writesWorkspace: (anchor.stage === 'implement' || anchor.stage === 'rework') && retrySourceIsWritableProducer,
    autoDerived,
    ...baseFields,
  };
}

function isAmbiguousWhenNextOmitted(plan, exitEnvelope) {
  const { reason, anchor } = exitEnvelope;
  if (AMBIGUOUS_REASONS.has(reason)) return true;
  if (reason === 'ask_human') {
    return isBlindGatherAskHuman(exitEnvelope, buildBlindGatherRuntimeState(plan));
  }
  if (reason === 'review_completed') return true;
  if (anchor.stage === 'review' && reason === 'rework_completed') return true;
  return false;
}

/**
 * 单一可选 next 恢复规划纯函数：
 * - 内部信任已构造好的 plan 与 exitEnvelope；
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
  sourceRunAccess = undefined,
  sourceMemberId = undefined,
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
  const unresolvedRunIds = Array.isArray(exitEnvelope.unresolvedRunIds) ? exitEnvelope.unresolvedRunIds : [];
  if (unresolvedRunIds.length > 0) {
    fail(ERROR_CODES.STALE_CONTROL, '存在未释放的 unknown 运行占位，请先执行 release。', {
      reason: 'unresolved_runs',
    });
  }
  const blindBlocked = blockingBlind === true || blockingBlind?.blocked === true;
  const blindState = isPlainObject(blockingBlind) ? (blockingBlind.state ?? null) : null;
  const suggestedActions = Array.isArray(exitEnvelope.suggestedActions)
    ? exitEnvelope.suggestedActions
    : deriveSuggestedActions(exitEnvelope, {
        unresolvedRunIds,
        runtimeState: buildBlindGatherRuntimeState(plan, { blindBlocked }),
      });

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
      stage: exitEnvelope.anchor.stage,
      writesWorkspace: false,
      autoDerived: false,
      solicitPostId: exitEnvelope.anchor.solicitPostId ?? null,
      ...baseFields,
    };
  }

  // 显式 review
  if (next === 'review') {
    assertNotBlindBlocked(blindBlocked);
    if (plan.kind === 'review_loop' && (!Array.isArray(plan.reviewers) || plan.reviewers.length === 0)) {
      fail(ERROR_CODES.INVALID_INPUT, 'review_loop 缺少只读 reviewer，无法发起评审。', {
        reason: 'reviewers_missing',
      });
    }
    const stage = plan.kind === 'salon'
      ? 'salon_blind'
      : (plan.kind === 'consult' ? 'consult' : 'review');
    return buildReviewResume(exitEnvelope.anchor, { stage, autoDerived: false, baseFields });
  }

  // 显式 rework：所有模板统一校验存在可写作者成员，且禁止 no_gather_broadcast 绕过齐卷广播直接返工
  if (next === 'rework') {
    if (exitEnvelope.reason === 'no_gather_broadcast') {
      fail(ERROR_CODES.STALE_CONTROL, '评审尚未齐卷并写入广播，禁止跳过盲审直接发起返工。', {
        reason: 'no_gather_broadcast',
      });
    }
    if (!findWritableAuthor(plan)) {
      fail(ERROR_CODES.INVALID_INPUT, `${plan.kind} 缺少可写作者成员，无法发起返工。`, {
        reason: 'writable_author_missing',
      });
    }
    return {
      kind: 'rework',
      next: 'rework',
      stage: 'rework',
      writesWorkspace: true,
      autoDerived: false,
      deliveryPostId: exitEnvelope.anchor.deliveryPostId ?? null,
      broadcastPostId: exitEnvelope.anchor.broadcastPostId ?? null,
      ...baseFields,
    };
  }

  const { reason, anchor } = exitEnvelope;
  const blindGatherRt = buildBlindGatherRuntimeState(plan);

  // 省略 next：仅在唯一合法后继上自动解析；歧义出点 Fail-Closed
  if (next === undefined) {
    if (reason === 'no_gather_broadcast') {
      fail(ERROR_CODES.STALE_CONTROL, '评审尚未齐卷并写入广播，禁止自动重试无广播绑定的返工。', {
        reason: 'no_gather_broadcast',
      });
    }
    if (isAmbiguousWhenNextOmitted(plan, exitEnvelope)) {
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

    if (reason === 'ask_human') {
      return buildAnswerHumanResume(plan, anchor, {
        safeTargets,
        safeExtraRuns,
        safeMessage,
        autoDerived: true,
      });
    }

    if (reason === 'max_reworks_reached' || reason === 'budget_exhausted') {
      if (plan.kind === 'review_loop' && anchor.stage === 'review' && anchor.broadcastPostId !== undefined) {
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
      if (plan.kind === 'review_loop' && anchor.stage === 'review' && anchor.broadcastPostId === undefined) {
        assertNotBlindBlocked(blindBlocked);
        return buildReviewResume(anchor, { stage: 'review', autoDerived: true, baseFields });
      }
      const sourceIsWritableProducer =
        sourceRunAccess !== 'read' &&
        (sourceMemberId === undefined ||
          (Array.isArray(plan.producers) && plan.producers.some((m) => m.id === sourceMemberId)));
      const isProducerBudgetResume =
        plan.kind === 'review_loop' &&
        (anchor.stage === 'implement' || anchor.stage === 'rework') &&
        sourceIsWritableProducer;
      return {
        kind: 'continue',
        next: 'continue',
        stage: anchor.stage,
        ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
        ...(anchor.sourceRunId !== undefined ? { sourceRunId: anchor.sourceRunId } : {}),
        ...(anchor.deliveryPostId !== undefined ? { deliveryPostId: anchor.deliveryPostId } : {}),
        ...(anchor.broadcastPostId !== undefined ? { broadcastPostId: anchor.broadcastPostId } : {}),
        writesWorkspace: isProducerBudgetResume,
        autoDerived: true,
        ...baseFields,
      };
    }

    if (reason === 'review_incomplete' || reason === 'review_unverified') {
      assertNotBlindBlocked(blindBlocked);
      return buildReviewResume(anchor, { stage: 'review', autoDerived: true, baseFields });
    }

    if (exitEnvelope.class === 'fault' || exitEnvelope.class === 'interrupted') {
      if (plan.kind === 'review_loop' && anchor.stage === 'review') {
        assertNotBlindBlocked(blindBlocked);
        return buildReviewResume(anchor, { stage: 'review', autoDerived: true, baseFields });
      }
      if (plan.kind === 'salon' && anchor.stage === 'salon_turn') {
        return buildSalonNextTurnResume(anchor, { autoDerived: true, baseFields });
      }
      return buildRetryResume(plan, anchor, {
        reason,
        sourceRunAccess,
        sourceMemberId,
        autoDerived: true,
        baseFields,
      });
    }

    if (plan.kind === 'salon' && (reason === 'salon_turn_ready' || reason === 'salon_continue' || reason === 'salon_round_incomplete')) {
      return buildSalonNextTurnResume(anchor, { autoDerived: true, baseFields });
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
  if (reason === 'ask_human' && !isBlindGatherAskHuman(exitEnvelope, blindGatherRt)) {
    return buildAnswerHumanResume(plan, anchor, {
      safeTargets,
      safeExtraRuns,
      safeMessage,
      autoDerived: false,
    });
  }
  if (plan.kind === 'salon' && anchor.stage === 'salon_turn') {
    return buildSalonNextTurnResume(anchor, { autoDerived: false, baseFields });
  }
  if (exitEnvelope.class === 'fault' || exitEnvelope.class === 'interrupted') {
    if (reason === 'no_gather_broadcast') {
      fail(ERROR_CODES.STALE_CONTROL, '评审尚未齐卷并写入广播，禁止重试无广播绑定的返工。', {
        reason: 'no_gather_broadcast',
      });
    }
    if (plan.kind === 'review_loop' && anchor.stage === 'review') {
      if (!blindBlocked) {
        return buildReviewResume(anchor, { stage: 'review', autoDerived: false, baseFields });
      }
      return {
        kind: 'continue',
        next: 'continue',
        stage: anchor.stage,
        ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
        writesWorkspace: false,
        autoDerived: false,
        ...baseFields,
      };
    }
    return buildRetryResume(plan, anchor, {
      reason,
      sourceRunAccess,
      sourceMemberId,
      autoDerived: false,
      baseFields,
    });
  }
  if (
    reason === 'review_incomplete' ||
    reason === 'review_unverified' ||
    (!blindBlocked && plan.kind === 'review_loop' && anchor.stage === 'review' && anchor.broadcastPostId === undefined)
  ) {
    assertNotBlindBlocked(blindBlocked);
    return buildReviewResume(anchor, { stage: 'review', autoDerived: false, baseFields });
  }
  return {
    kind: 'continue',
    next: 'continue',
    stage: anchor.stage,
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    writesWorkspace: false,
    autoDerived: false,
    ...baseFields,
  };
}

/**
 * 评审齐卷聚合决策纯函数（严格按 5 级优先级判定，零正则猜通过或返工）。
 */
export function evaluateReviewGather({
  plan = null,
  replies,
  reworksUsed = 0,
  maxReworks = undefined,
  remainingRuns = 0,
  reviewBasis = null,
  anchor = {},
} = {}) {
  const safeReplies = Array.isArray(replies) ? replies : [];
  const normBasis = normalizeReviewBasis(reviewBasis);
  const safeReworksUsed = parseNonNegInt(reworksUsed, 'reworksUsed');
  const safeRemainingRuns = parseNonNegInt(remainingRuns, 'remainingRuns');
  const effectiveMaxReworks = maxReworks !== undefined
    ? parseNonNegInt(maxReworks, 'maxReworks')
    : (Number.isSafeInteger(plan?.maxReworks) && plan.maxReworks >= 0 ? plan.maxReworks : 0);
  const reviewerCount = Array.isArray(plan?.reviewers) && plan.reviewers.length > 0
    ? plan.reviewers.length
    : safeReplies.length;
  const baseAnchor = buildSanitizedAnchor(anchor, { stage: 'review' });

  // ① 任一 actionError -> needs_ruling / action_parse_incomplete（优先）或 invalid_action
  let firstErrorCode = null;
  let hasIncompleteParse = false;
  for (const r of safeReplies) {
    const err = extractActionError(r);
    if (!err) continue;
    const code = typeof err.code === 'string' ? err.code : 'invalid_action';
    if (firstErrorCode === null) firstErrorCode = code;
    if (code === 'action_parse_incomplete') hasIncompleteParse = true;
  }
  if (firstErrorCode !== null) {
    const reason = mapActionErrorCodeToReason(hasIncompleteParse ? 'action_parse_incomplete' : firstErrorCode);
    return {
      decision: 'wait',
      exitFact: createExitFact({ class: 'needs_ruling', reason, anchor: baseAnchor }),
    };
  }

  // ② 任一有效 ask_human -> needs_ruling / ask_human（仅收集问题引用，不带 question 正文）
  const questionPostIds = [];
  const askerMemberIds = [];
  let hasAskHuman = false;
  for (const r of safeReplies) {
    const action = extractReplyAction(r);
    if (action?.action === 'ask_human') {
      hasAskHuman = true;
      const pid = extractReplyPostId(r);
      const mid = extractReplyMemberId(r);
      if (pid !== null) questionPostIds.push(pid);
      if (mid !== null) askerMemberIds.push(mid);
    }
  }
  if (hasAskHuman) {
    const askAnchor = buildSanitizedAnchor(baseAnchor, {
      stage: 'review',
      ...(questionPostIds.length > 0 ? { questionPostIds } : {}),
      ...(askerMemberIds.length > 0 ? { askerMemberIds } : {}),
    });
    return {
      decision: 'wait',
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: askAnchor }),
    };
  }

  // ③ 任一 unverified 或缺失/非法 outcome -> needs_ruling / review_unverified（零正则猜测）
  if (safeReplies.length === 0) {
    return {
      decision: 'wait',
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }),
    };
  }

  let hasChangesRequested = false;
  for (const r of safeReplies) {
    const outcome = extractStructuredReviewOutcome(r);
    if (!isReviewOutcome(outcome) || outcome === 'unverified') {
      return {
        decision: 'wait',
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }),
      };
    }
    if (outcome === 'changes_requested') {
      hasChangesRequested = true;
    }
  }

  // ④ 至少一 changes_requested -> 检查 maxReworks 与 remainingRuns >= 1 + reviewers.length
  if (hasChangesRequested) {
    const neededRuns = 1 + reviewerCount;
    if (safeReworksUsed >= effectiveMaxReworks) {
      return {
        decision: 'wait',
        neededRuns,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'max_reworks_reached', anchor: baseAnchor }),
      };
    }
    if (safeRemainingRuns < neededRuns) {
      return {
        decision: 'wait',
        neededRuns,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: baseAnchor }),
      };
    }
    return {
      decision: 'rework',
      nextStage: 'rework',
      neededRuns,
      reworkLead: plan?.lead ?? null,
      reviewerCount,
      exitFact: null,
    };
  }

  // ⑤ 全员显式 approve -> 上游 reviewBasis unavailable 则降级 review_unverified，否则 converged / review_approved
  if (normBasis?.kind === 'unavailable') {
    return {
      decision: 'wait',
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }),
    };
  }
  return {
    decision: 'wait',
    exitFact: createExitFact({ class: 'converged', reason: 'review_approved', anchor: baseAnchor }),
  };
}

/**
 * 返工结算决策纯函数：
 * ① 显式 disputed/no_change 或畸形动作块 -> 不推进 current_v、不自动复审，直转 needs_ruling；
 * ② live (direct) -> 须显式 outcome: 'changed'，漏写停 needs_ruling / rework_outcome_missing；
 * ③ frozen (worktree/reuse) -> hasChanges===false 一律阻断转 rework_no_change；hasChanges===true 容忍漏写按隐式 changed 复审；
 * ④ unavailable -> 禁止自动复审，停 needs_ruling / review_unverified。
 */
export function evaluateReworkSettlement({
  runStatus = 'completed',
  actionEval = null,
  reviewBasis = null,
  anchor = {},
} = {}) {
  const normBasis = normalizeReviewBasis(reviewBasis);
  const baseAnchor = buildSanitizedAnchor(anchor, { stage: 'rework' });

  if (runStatus !== 'completed') {
    const isCancelled = runStatus === 'cancelled';
    const safeStatus = typeof runStatus === 'string' && !CONTROL_CHAR_RE.test(runStatus) && !/\s/.test(runStatus)
      ? runStatus
      : 'unknown';
    return {
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({
        class: isCancelled ? 'interrupted' : 'fault',
        reason: `rework_${safeStatus}`,
        anchor: baseAnchor,
      }),
    };
  }

  // ① 畸形动作块或非法动作（排除单纯 missing_action / missing_outcome 以便 live 报 rework_outcome_missing、frozen+hasChanges 容忍）
  if (
    actionEval &&
    actionEval.ok === false &&
    actionEval.code !== 'missing_action' &&
    actionEval.code !== 'missing_outcome'
  ) {
    const reason = mapActionErrorCodeToReason(actionEval.code);
    return {
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason, anchor: baseAnchor }),
    };
  }

  if (actionEval?.ok === true && actionEval.action?.action === 'ask_human') {
    return {
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: baseAnchor }),
    };
  }

  if (actionEval?.ok === true && actionEval.action && actionEval.action.action !== 'complete') {
    return {
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'invalid_action', anchor: baseAnchor }),
    };
  }

  const isExplicitComplete = actionEval?.ok === true &&
    actionEval.action?.action === 'complete' &&
    actionEval.action.implicit !== true;
  const declaredOutcome = isExplicitComplete ? actionEval.action.outcome : undefined;

  if (declaredOutcome !== undefined) {
    if (!isReworkOutcome(declaredOutcome)) {
      return {
        decision: 'wait',
        acceptDelivery: false,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'invalid_action', anchor: baseAnchor }),
      };
    }
    if (declaredOutcome === 'disputed' || declaredOutcome === 'no_change') {
      return {
        decision: 'wait',
        acceptDelivery: false,
        exitFact: createExitFact({ class: 'needs_ruling', reason: `rework_${declaredOutcome}`, anchor: baseAnchor }),
      };
    }
  }

  // ④ unavailable 禁止自动复审
  if (normBasis === null || normBasis.kind === 'unavailable') {
    return {
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }),
    };
  }

  // ② direct (live)：必须显式声明 outcome: 'changed'
  if (normBasis.kind === 'live') {
    if (declaredOutcome === 'changed') {
      return {
        decision: 'review',
        nextStage: 'review',
        acceptDelivery: true,
        outcome: 'changed',
        implicitOutcome: false,
        exitFact: null,
      };
    }
    return {
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'rework_outcome_missing', anchor: baseAnchor }),
    };
  }

  // ③ worktree / reuse (frozen)
  if (normBasis.hasChanges === false) {
    return {
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'rework_no_change', anchor: baseAnchor }),
    };
  }

  return {
    decision: 'review',
    nextStage: 'review',
    acceptDelivery: true,
    outcome: 'changed',
    implicitOutcome: declaredOutcome !== 'changed',
    exitFact: null,
  };
}
