// 协作状态协议边界子模块：ReviewBasis / ExitFact / ExitEnvelope 构造与外部白名单投影（零 node:*、零 process.env）。
import {
  CASE_TEMPLATES,
  EXIT_CLASSES,
  PROTOCOL_STAGES,
  isExitClass,
  isPlainObject,
  isProtocolStage,
} from './primitives.mjs';
import {
  CONTROL_CHAR_RE,
  ERROR_CODES,
  assertClosedObject,
  fail,
  parseBoundedText,
  parseEnum,
  parseIntRange,
  parseNonEmptyId,
  sanitizeSuggestedActions,
  sanitizeUniqueIdList,
} from './validation.mjs';
import {
  EXIT_FACT_ANCHOR_ALLOWED_KEYS,
  MAX_EXIT_REASON_LEN,
  MAX_SUGGESTED_ACTIONS,
  REVIEW_BASIS_KINDS,
  buildSanitizedAnchor,
  extractActionError,
  extractReplyAction,
  finalizeSuggestedActions,
  inferExitClass,
  inferStageForExit,
  isBlindGatherAskHuman,
  parseNonNegInt,
  parseOptionalNonEmptyId,
  parseOptionalPostId,
  parseReasonToken,
  parseUniqueMemberIdList,
  parseUniquePostIdList,
} from './protocol-plan.mjs';

const EXIT_FACT_ALLOWED_KEYS = Object.freeze([
  'class',
  'reason',
  'anchor',
]);

const REVIEW_BASIS_FROZEN_KEYS = Object.freeze([
  'kind',
  'filesPath',
  'diffPath',
  'hasChanges',
  'changedCount',
  'addedCount',
  'deletedCount',
  'truncated',
]);

const REVIEW_BASIS_LIVE_KEYS = Object.freeze([
  'kind',
  'workspaceId',
  'scope',
]);

const REVIEW_BASIS_UNAVAILABLE_KEYS = Object.freeze([
  'kind',
  'reason',
]);

const REWORK_DIAGNOSTIC_REASONS = Object.freeze(new Set([
  'rework_disputed',
  'rework_no_change',
  'rework_outcome_missing',
]));

function normalizeNullableArtifactPath(value, label) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.includes('\0') || CONTROL_CHAR_RE.test(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为合法路径字符串或 null。`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 长度必须在 1..4096 字符之间。`);
  }
  return trimmed;
}

/**
 * 构造并严格校验三态 ReviewBasis（frozen / live / unavailable）。
 */
export function createReviewBasis(raw) {
  if (!isPlainObject(raw)) {
    fail(ERROR_CODES.INVALID_INPUT, 'reviewBasis 必须是对象。');
  }
  const kind = parseEnum(raw.kind, REVIEW_BASIS_KINDS, 'reviewBasis.kind');

  if (kind === 'frozen') {
    assertClosedObject(raw, REVIEW_BASIS_FROZEN_KEYS, 'reviewBasis(frozen)');
    if (typeof raw.hasChanges !== 'boolean') {
      fail(ERROR_CODES.INVALID_INPUT, 'reviewBasis(frozen).hasChanges 必须为布尔值。');
    }
    const filesPath = normalizeNullableArtifactPath(raw.filesPath, 'reviewBasis(frozen).filesPath');
    const diffPath = normalizeNullableArtifactPath(raw.diffPath, 'reviewBasis(frozen).diffPath');
    const changedCount = raw.changedCount === undefined ? 0 : parseNonNegInt(raw.changedCount, 'reviewBasis(frozen).changedCount');
    const addedCount = raw.addedCount === undefined ? 0 : parseNonNegInt(raw.addedCount, 'reviewBasis(frozen).addedCount');
    const deletedCount = raw.deletedCount === undefined ? 0 : parseNonNegInt(raw.deletedCount, 'reviewBasis(frozen).deletedCount');
    const out = {
      kind: 'frozen',
      filesPath,
      diffPath,
      hasChanges: raw.hasChanges,
      changedCount,
      addedCount,
      deletedCount,
    };
    if (raw.truncated !== undefined) {
      if (typeof raw.truncated !== 'boolean') {
        fail(ERROR_CODES.INVALID_INPUT, 'reviewBasis(frozen).truncated 必须为布尔值。');
      }
      out.truncated = raw.truncated;
    }
    return out;
  }

  if (kind === 'live') {
    assertClosedObject(raw, REVIEW_BASIS_LIVE_KEYS, 'reviewBasis(live)');
    const workspaceId = raw.workspaceId === undefined || raw.workspaceId === null
      ? null
      : parseNonEmptyId(raw.workspaceId, 'reviewBasis(live).workspaceId');
    let scope = null;
    if (raw.scope !== undefined && raw.scope !== null) {
      if (!Array.isArray(raw.scope)) {
        fail(ERROR_CODES.INVALID_INPUT, 'reviewBasis(live).scope 必须为字符串数组或 null。');
      }
      scope = raw.scope.map((item, idx) => parseBoundedText(item, `reviewBasis(live).scope[${idx}]`, 1, 512));
    }
    return {
      kind: 'live',
      workspaceId,
      scope,
    };
  }

  assertClosedObject(raw, REVIEW_BASIS_UNAVAILABLE_KEYS, 'reviewBasis(unavailable)');
  const reason = parseReasonToken(raw.reason, 'reviewBasis(unavailable).reason');
  return {
    kind: 'unavailable',
    reason,
  };
}

/**
 * 归一化可选 ReviewBasis（null/undefined 返回 null，非空对象经 createReviewBasis 严格校验）。
 */
export function normalizeReviewBasis(raw) {
  if (raw === undefined || raw === null) return null;
  return createReviewBasis(raw);
}

/**
 * 构造最小 ExitFact（anchor 采用封闭白名单，严禁携带未公开正文、路径、摘要或 ask_human.question）。
 */
export function createExitFact(raw) {
  assertClosedObject(raw, EXIT_FACT_ALLOWED_KEYS, 'exitFact');
  const exitClass = parseEnum(raw.class, EXIT_CLASSES, 'exitFact.class');
  const reason = parseReasonToken(raw.reason, 'exitFact.reason');

  assertClosedObject(raw.anchor, EXIT_FACT_ANCHOR_ALLOWED_KEYS, 'exitFact.anchor');
  const stage = parseEnum(raw.anchor.stage, PROTOCOL_STAGES, 'exitFact.anchor.stage');
  const anchor = { stage };

  if (raw.anchor.cycle !== undefined) {
    anchor.cycle = parseNonNegInt(raw.anchor.cycle, 'exitFact.anchor.cycle');
  }
  const sourceRunId = parseOptionalNonEmptyId(raw.anchor.sourceRunId, 'exitFact.anchor.sourceRunId');
  if (sourceRunId !== undefined) anchor.sourceRunId = sourceRunId;

  const deliveryPostId = parseOptionalPostId(raw.anchor.deliveryPostId, 'exitFact.anchor.deliveryPostId');
  if (deliveryPostId !== undefined) anchor.deliveryPostId = deliveryPostId;

  const solicitPostId = parseOptionalPostId(raw.anchor.solicitPostId, 'exitFact.anchor.solicitPostId');
  if (solicitPostId !== undefined) anchor.solicitPostId = solicitPostId;

  const broadcastPostId = parseOptionalPostId(raw.anchor.broadcastPostId, 'exitFact.anchor.broadcastPostId');
  if (broadcastPostId !== undefined) anchor.broadcastPostId = broadcastPostId;

  if (raw.anchor.questionPostIds !== undefined) {
    anchor.questionPostIds = parseUniquePostIdList(raw.anchor.questionPostIds, 'exitFact.anchor.questionPostIds');
  }
  if (raw.anchor.askerMemberIds !== undefined) {
    anchor.askerMemberIds = parseUniqueMemberIdList(raw.anchor.askerMemberIds, 'exitFact.anchor.askerMemberIds');
  }

  return {
    class: exitClass,
    reason,
    anchor,
  };
}

export function deriveSuggestedActions(fact, { unresolvedRunIds, runtimeState }) {
  const base = [];
  if (unresolvedRunIds.length > 0) {
    base.push('release');
  }

  if (fact.class === 'converged') {
    if (fact.reason === 'review_approved') {
      base.push('close', 'resume:rework');
    } else {
      base.push('close', 'resume');
    }
    return finalizeSuggestedActions(base);
  }

  if (fact.class === 'fault' || fact.class === 'interrupted') {
    base.push('resume', 'close');
    return finalizeSuggestedActions(base);
  }

  // needs_ruling
  if (fact.reason === 'blind_review_pending') {
    if (runtimeState.readyToPublish === false) {
      base.push('resume', 'close');
    } else {
      base.push('resume:publish', 'close');
    }
    return finalizeSuggestedActions(base);
  }

  if (REWORK_DIAGNOSTIC_REASONS.has(fact.reason)) {
    base.push('resume:rework', 'resume:review', 'close');
    return finalizeSuggestedActions(base);
  }

  if (fact.reason === 'ask_human') {
    if (isBlindGatherAskHuman(fact, runtimeState)) {
      base.push('resume:rework', 'resume:review', 'close');
    } else if (runtimeState.blindReviewPending === true && runtimeState.readyToPublish === true) {
      base.push('resume:publish', 'close');
    } else {
      base.push('resume', 'close');
    }
    return finalizeSuggestedActions(base);
  }

  if (fact.reason === 'review_incomplete' || fact.reason === 'review_unverified') {
    base.push('resume:review', 'close');
    return finalizeSuggestedActions(base);
  }

  if (fact.reason === 'invalid_action' || fact.reason === 'action_parse_incomplete' || fact.reason === 'duplicate_action') {
    if (fact.anchor.stage === 'rework') {
      base.push('resume:rework', 'resume:review', 'close');
    } else if (fact.anchor.stage === 'review') {
      base.push('resume:review', 'close');
    } else {
      base.push('resume', 'close');
    }
    return finalizeSuggestedActions(base);
  }

  base.push('resume', 'close');
  return finalizeSuggestedActions(base);
}

/**
 * 合并已构造的 ExitFact 与运行时状态，生成带有限枚举 suggestedActions（<=3 项）的 ExitEnvelope。
 * 内部信任由 createExitFact 产出的合法结构，仅在边界做最小形状守卫，避免重复全量校验。
 */
export function projectExitEnvelope(exitFact, runtimeState = {}) {
  if (
    !isPlainObject(exitFact) ||
    !isExitClass(exitFact.class) ||
    typeof exitFact.reason !== 'string' ||
    !isPlainObject(exitFact.anchor) ||
    !isProtocolStage(exitFact.anchor.stage)
  ) {
    fail(ERROR_CODES.INVALID_INPUT, 'projectExitEnvelope.exitFact 非法。');
  }
  if (!isPlainObject(runtimeState)) {
    fail(ERROR_CODES.INVALID_INPUT, 'projectExitEnvelope.runtimeState 必须是对象。');
  }
  const segment = runtimeState.segment === undefined
    ? 1
    : parseIntRange(runtimeState.segment, 'runtimeState.segment', 1, Number.MAX_SAFE_INTEGER);
  const revision = runtimeState.revision === undefined
    ? 1
    : parseIntRange(runtimeState.revision, 'runtimeState.revision', 1, Number.MAX_SAFE_INTEGER);
  const activeRunCount = runtimeState.activeRunCount === undefined
    ? 0
    : parseNonNegInt(runtimeState.activeRunCount, 'runtimeState.activeRunCount');
  const unresolvedRunIds = runtimeState.unresolvedRunIds === undefined
    ? []
    : sanitizeUniqueIdList(runtimeState.unresolvedRunIds, { maxLen: 256 });

  const suggestedActions = deriveSuggestedActions(exitFact, { unresolvedRunIds, runtimeState });

  return {
    class: exitFact.class,
    reason: exitFact.reason,
    anchor: exitFact.anchor,
    segment,
    revision,
    activeRunCount,
    unresolvedRunIds,
    suggestedActions,
  };
}

function hasExplicitAllApproveEvidence(caseLike) {
  const replies = Array.isArray(caseLike?.broadcastReplies)
    ? caseLike.broadcastReplies
    : (Array.isArray(caseLike?.lastBroadcast?.payload?.replies) ? caseLike.lastBroadcast.payload.replies : null);

  if (!Array.isArray(replies) || replies.length === 0) {
    return false;
  }
  for (const r of replies) {
    if (extractActionError(r)) return false;
    const action = extractReplyAction(r);
    if (action?.action !== 'complete' || action.implicit === true || action.outcome !== 'approve') {
      return false;
    }
  }
  return true;
}

function isRunReleased(run) {
  return isPlainObject(run) && (run.releasedAt != null || run.released_at != null);
}

function collectUnresolvedRunIdsFromCase(caseLike) {
  const releasedIds = new Set();
  if (Array.isArray(caseLike?.runs)) {
    for (const r of caseLike.runs) {
      if (isRunReleased(r)) {
        const id = r.runId ?? r.id;
        if (typeof id === 'string' && id.trim()) releasedIds.add(id.trim());
      }
    }
  }
  if (Array.isArray(caseLike?.unresolvedRunIds)) {
    return caseLike.unresolvedRunIds.filter((id) => typeof id !== 'string' || !releasedIds.has(id.trim()));
  }
  if (!Array.isArray(caseLike?.runs)) return [];
  return caseLike.runs
    .filter((r) => {
      if (!isPlainObject(r) || r.status !== 'unknown' || isRunReleased(r)) return false;
      const id = r.runId ?? r.id;
      return typeof id === 'string' && id.trim().length > 0;
    })
    .map((r) => r.runId ?? r.id);
}

/**
 * 对历史无 ExitFact 的 Case 做确定性投影。
 * 旧 review_completed 无明确全员 approve 证据时强制投影为 needs_ruling / review_unverified，严禁追认通过。
 */
export function projectLegacyExitEnvelope(caseLike) {
  if (!isPlainObject(caseLike)) {
    fail(ERROR_CODES.INVALID_INPUT, 'projectLegacyExitEnvelope 入参必须是对象。');
  }
  const template = parseEnum(caseLike.template, CASE_TEMPLATES, 'case.template');
  const config = isPlainObject(caseLike.config) ? caseLike.config : {};
  const unresolvedRunIds = collectUnresolvedRunIdsFromCase(caseLike);
  const activeRunCount = Number.isSafeInteger(caseLike.activeRunCount) && caseLike.activeRunCount >= 0
    ? caseLike.activeRunCount
    : (Array.isArray(caseLike.runs)
        ? caseLike.runs.filter((r) => r && (r.status === 'starting' || r.status === 'running' || r.status === 'stopping')).length
        : 0);
  const runtimeState = {
    segment: Number.isSafeInteger(caseLike.segment) && caseLike.segment >= 1 ? caseLike.segment : 1,
    revision: Number.isSafeInteger(caseLike.revision) && caseLike.revision >= 1 ? caseLike.revision : 1,
    activeRunCount,
    unresolvedRunIds,
    template,
    blindReviewPending: caseLike.blindReviewPending === true,
    ...(typeof config.independentReview === 'boolean' ? { blind: config.independentReview } : {}),
  };

  if (isPlainObject(config.exitFact) && isExitClass(config.exitFact.class)) {
    return projectExitEnvelope(createExitFact(config.exitFact), runtimeState);
  }

  const rawReason = typeof caseLike.reason === 'string' && caseLike.reason.trim()
    ? caseLike.reason.trim()
    : 'legacy_waiting';
  const safeReason = !CONTROL_CHAR_RE.test(rawReason) && !/\s/.test(rawReason) && rawReason.length <= MAX_EXIT_REASON_LEN
    ? rawReason
    : 'legacy_waiting';

  let exitClass;
  let exitReason = safeReason;

  if (safeReason === 'review_completed') {
    if (hasExplicitAllApproveEvidence(caseLike)) {
      exitClass = 'converged';
      exitReason = 'review_approved';
    } else {
      exitClass = 'needs_ruling';
      exitReason = 'review_unverified';
    }
  } else if (safeReason === 'rework_completed') {
    exitClass = 'needs_ruling';
    exitReason = 'rework_outcome_missing';
  } else {
    exitClass = inferExitClass(safeReason);
  }

  const stage = inferStageForExit(template, exitReason, {
    config,
    stage: caseLike?.stage,
    phase: caseLike?.phase,
  });
  const anchor = buildSanitizedAnchor({
    stage,
    deliveryPostId: caseLike.currentV ?? undefined,
    solicitPostId: caseLike.currentQ ?? undefined,
  });
  const fact = createExitFact({ class: exitClass, reason: exitReason, anchor });
  return projectExitEnvelope(fact, runtimeState);
}

/**
 * 边界白名单清洗 blockingBlind 实时阻断摘要（仅保留 blocked / state / solicitPostId）。
 */
export function sanitizeBlockingBlind(raw) {
  if (!isPlainObject(raw)) return null;
  const state =
    raw.state === 'in_flight' || raw.state === 'ready_to_publish' || raw.state === 'failed_incomplete'
      ? raw.state
      : null;
  const solicitPostId = Number.isSafeInteger(raw.solicitPostId) && raw.solicitPostId >= 1
    ? raw.solicitPostId
    : null;
  return {
    blocked: raw.blocked === true,
    state,
    solicitPostId,
  };
}

/**
 * 边界白名单清洗安全 ID 数组（复用 validation.mjs 单一实现）。
 */
export function sanitizeSafeRunIdList(raw) {
  return sanitizeUniqueIdList(raw, { maxLen: 256 });
}

function pickSafeAnchorForBoundary(rawAnchor) {
  if (!isPlainObject(rawAnchor) || !isProtocolStage(rawAnchor.stage)) return null;
  const anchor = { stage: rawAnchor.stage };
  if (Number.isSafeInteger(rawAnchor.cycle) && rawAnchor.cycle >= 0) {
    anchor.cycle = rawAnchor.cycle;
  }
  const sourceIds = sanitizeUniqueIdList(
    typeof rawAnchor.sourceRunId === 'string' ? [rawAnchor.sourceRunId] : [],
    { maxLen: 256 },
  );
  if (sourceIds.length > 0) {
    anchor.sourceRunId = sourceIds[0];
  }
  for (const key of ['deliveryPostId', 'solicitPostId', 'broadcastPostId']) {
    const val = rawAnchor[key];
    if (Number.isSafeInteger(val) && val >= 1) {
      anchor[key] = val;
    }
  }
  if (Array.isArray(rawAnchor.questionPostIds)) {
    const qIds = [];
    const seen = new Set();
    for (const val of rawAnchor.questionPostIds) {
      if (Number.isSafeInteger(val) && val >= 1 && !seen.has(val)) {
        seen.add(val);
        qIds.push(val);
      }
    }
    if (qIds.length > 0) anchor.questionPostIds = qIds;
  }
  const mIds = sanitizeUniqueIdList(rawAnchor.askerMemberIds, { maxLen: 64 });
  if (mIds.length > 0) anchor.askerMemberIds = mIds;
  return anchor;
}

/**
 * 边界白名单清洗精简 Exit 对象（供 Sidecar case_status 与 MCP wait items[] 共用）。
 * - 若传入 expectedSegment 且 rawExit.segment 存在但不相等，返回 null（防新段出点串台到旧段）；
 * - 严格剥离一切正文/预览/路径/question 等非白名单字段。
 */
export function sanitizeCompactExit(rawExit, { expectedSegment = null } = {}) {
  if (!isPlainObject(rawExit) || !isExitClass(rawExit.class)) return null;
  if (expectedSegment !== null && rawExit.segment !== undefined && rawExit.segment !== null) {
    if (!Number.isSafeInteger(rawExit.segment) || rawExit.segment !== expectedSegment) {
      return null;
    }
  }
  if (
    typeof rawExit.reason !== 'string' ||
    rawExit.reason.length < 1 ||
    rawExit.reason.length > MAX_EXIT_REASON_LEN ||
    CONTROL_CHAR_RE.test(rawExit.reason) ||
    /\s/.test(rawExit.reason)
  ) {
    return null;
  }
  const anchor = pickSafeAnchorForBoundary(rawExit.anchor);
  if (!anchor) return null;

  const out = {
    class: rawExit.class,
    reason: rawExit.reason,
    anchor,
  };
  const actions = sanitizeSuggestedActions(rawExit.suggestedActions, MAX_SUGGESTED_ACTIONS);
  if (actions.length > 0) {
    out.suggestedActions = actions;
  }
  return out;
}
