// 协作状态协议判定子模块：评审齐卷仲裁、返工结算判定与广播合法性校验（零 node:*、零 process.env）。
import {
  isPlainObject,
  isReviewOutcome,
  isReworkOutcome,
} from './primitives.mjs';
import { CONTROL_CHAR_RE } from './validation.mjs';
import {
  buildSanitizedAnchor,
  extractActionError,
  extractReplyAction,
  mapActionErrorCodeToReason,
  parseNonNegInt,
} from './protocol-plan.mjs';
import {
  createExitFact,
  normalizeReviewBasis,
} from './protocol-boundary.mjs';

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
