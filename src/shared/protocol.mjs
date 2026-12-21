// 多 Worker 纯状态协议模块：零 node:* 依赖、零 process.env、零上层导入、零工具名。
// 由 template + members + config 编译判别联合 CasePlan，统一 TurnContext / ReviewBasis / ExitFact / ExitEnvelope / ResumePlan 与评审返工聚合判定。
import {
  CASE_RESUME_NEXT,
  CASE_STATES,
  CASE_TEMPLATES,
  EXIT_CLASSES,
  PROTOCOL_STAGES,
  REVIEW_OUTCOMES,
  SALON_END_MODES,
  SUGGESTED_ACTIONS,
  isExitClass,
  isPlainObject,
  isProtocolStage,
  isReviewOutcome,
  isReworkOutcome,
  isSalonEndMode,
  isSuggestedAction,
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
} from './validation.mjs';

export const PROTOCOL_VERSION = 1;

export { SUGGESTED_ACTIONS };

export const TURN_CONTEXT_VIAS = Object.freeze([
  'ask_reply',
  'ask_return',
  'handover',
]);

export const REVIEW_BASIS_KINDS = Object.freeze([
  'frozen',
  'live',
  'unavailable',
]);

const MAX_SUGGESTED_ACTIONS = 3;
const MAX_EXIT_REASON_LEN = 128;

const TURN_CONTEXT_ALLOWED_KEYS = Object.freeze([
  'stage',
  'via',
  'originRunId',
  'deliveryPostId',
  'solicitPostId',
  'broadcastPostId',
  'cycle',
  'round',
]);

const EXIT_FACT_ALLOWED_KEYS = Object.freeze([
  'class',
  'reason',
  'anchor',
]);

const EXIT_FACT_ANCHOR_ALLOWED_KEYS = Object.freeze([
  'stage',
  'cycle',
  'sourceRunId',
  'deliveryPostId',
  'solicitPostId',
  'broadcastPostId',
  'questionPostIds',
  'askerMemberIds',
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

const AMBIGUOUS_REASONS = Object.freeze(new Set([
  'rework_disputed',
  'rework_no_change',
  'rework_outcome_missing',
  'review_approved',
  'consult_gathered',
]));

const BLIND_GATHER_ASK_STAGES = Object.freeze(new Set([
  'review',
  'salon_blind',
]));

const REWORK_DIAGNOSTIC_REASONS = Object.freeze(new Set([
  'rework_disputed',
  'rework_no_change',
  'rework_outcome_missing',
]));

const LEGACY_INTERRUPTED_REASONS = Object.freeze(new Set([
  'paused',
  'stopped_during_settlement',
  'cancelled',
  'rework_cancelled',
  'implement_cancelled',
  'run_cancelled',
]));

const LEGACY_FAULT_REASONS = Object.freeze(new Set([
  'rework_failed',
  'rework_blocked',
  'rework_unknown',
  'implement_failed',
  'implement_blocked',
  'implement_unknown',
  'run_failed',
  'run_blocked',
  'run_unknown',
]));

const LEGACY_CONVERGED_REASONS = Object.freeze(new Set([
  'consult_gathered',
  'consult_completed',
  'salon_converged',
  'salon_completed',
  'single_completed',
  'review_approved',
]));

function parsePostRefOrId(value, label) {
  if (Number.isSafeInteger(value) && value >= 1) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = parseNonEmptyId(value, label, 256);
    if (/^[1-9][0-9]*$/.test(trimmed)) {
      const asNum = Number(trimmed);
      if (Number.isSafeInteger(asNum) && asNum >= 1) {
        return asNum;
      }
    }
    return trimmed;
  }
  fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为正整数 postId 或非空 ID 字符串。`);
}

function parseOptionalPostRefOrId(value, label) {
  if (value === undefined || value === null) return undefined;
  return parsePostRefOrId(value, label);
}

function parseOptionalNonEmptyId(value, label, maxLen = 256) {
  if (value === undefined || value === null) return undefined;
  return parseNonEmptyId(value, label, maxLen);
}

function parseNonNegInt(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须是 >= 0 的安全整数。`);
  }
  return value;
}

function parseReasonToken(value, label) {
  const text = parseBoundedText(value, label, 1, MAX_EXIT_REASON_LEN);
  if (CONTROL_CHAR_RE.test(text) || /\s/.test(text)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 不能包含空白或控制字符。`);
  }
  return text;
}

function parseUniquePostIdList(value, label) {
  if (!Array.isArray(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为正整数数组。`);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const id = parsePostRefOrId(value[i], `${label}[${i}]`);
    const key = typeof id === 'number' ? `n:${id}` : `s:${id}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(id);
    }
  }
  return Object.freeze(out);
}

function parseUniqueMemberIdList(value, label) {
  if (!Array.isArray(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为成员 ID 字符串数组。`);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const id = parseNonEmptyId(value[i], `${label}[${i}]`, 64);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return Object.freeze(out);
}

function readConfigField(caseLike, config, key) {
  if (isPlainObject(config) && Object.hasOwn(config, key) && config[key] !== undefined) {
    return config[key];
  }
  if (isPlainObject(caseLike) && Object.hasOwn(caseLike, key) && caseLike[key] !== undefined) {
    return caseLike[key];
  }
  return undefined;
}

function resolveProtocolVersion(caseLike, config) {
  const raw = readConfigField(caseLike, config, 'protocolVersion');
  if (raw === undefined || raw === null) return 0;
  if (!Number.isSafeInteger(raw) || raw < 0) {
    fail(ERROR_CODES.INVALID_INPUT, `case.protocolVersion 非法：${String(raw)}`);
  }
  return raw;
}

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

function extractActionError(reply) {
  if (!isPlainObject(reply)) return null;
  if (isPlainObject(reply.actionError)) return reply.actionError;
  if (isPlainObject(reply.payload?.actionError)) return reply.payload.actionError;
  return null;
}

function extractReplyAction(reply) {
  if (!isPlainObject(reply)) return null;
  if (isPlainObject(reply.action)) return reply.action;
  if (isPlainObject(reply.payload?.action)) return reply.payload.action;
  return null;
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
  if (typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isSafeInteger(n) && n >= 1) return n;
  }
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

function mapActionErrorCodeToReason(code) {
  if (code === 'action_parse_incomplete') return 'action_parse_incomplete';
  return 'invalid_action';
}

function buildSanitizedAnchor(baseAnchor, overrides = {}) {
  const src = isPlainObject(baseAnchor) ? baseAnchor : {};
  const merged = {};
  for (const key of EXIT_FACT_ANCHOR_ALLOWED_KEYS) {
    if (Object.hasOwn(overrides, key) && overrides[key] !== undefined) {
      merged[key] = overrides[key];
    } else if (Object.hasOwn(src, key) && src[key] !== undefined) {
      merged[key] = src[key];
    }
  }
  return merged;
}

function finalizeSuggestedActions(candidates) {
  const out = [];
  const seen = new Set();
  for (const action of candidates) {
    if (!isSuggestedAction(action) || seen.has(action)) {
      continue;
    }
    seen.add(action);
    out.push(action);
    if (out.length >= MAX_SUGGESTED_ACTIONS) break;
  }
  if (out.length === 0) {
    out.push('close');
  }
  return Object.freeze(out);
}

/**
 * 确定性编译 4 变体判别联合 CasePlan（不暴露通用 protocol DSL）。
 * - strict: true 时严格校验成员数、角色与访问级别互斥性；
 * - strict: false 时对历史旧 Case 安全投影或显式标出 legacyUnresolved / diagnostics。
 */
export function compileCasePlan(caseLike, { strict = false } = {}) {
  if (!isPlainObject(caseLike)) {
    fail(ERROR_CODES.INVALID_INPUT, 'compileCasePlan 入参必须是对象。');
  }
  const template = parseEnum(caseLike.template, CASE_TEMPLATES, 'case.template');
  const members = caseLike.members;
  if (!Array.isArray(members) || members.length === 0) {
    fail(ERROR_CODES.INVALID_INPUT, 'case.members 必须为非空数组。');
  }
  for (let i = 0; i < members.length; i += 1) {
    if (!isPlainObject(members[i]) || typeof members[i].id !== 'string' || !members[i].id.trim()) {
      fail(ERROR_CODES.INVALID_INPUT, `case.members[${i}] 缺少合法成员 id。`);
    }
  }
  if (strict) {
    const seenIds = new Set();
    for (const m of members) {
      const lower = m.id.trim().toLowerCase();
      if (seenIds.has(lower)) {
        fail(ERROR_CODES.INVALID_INPUT, `case.members 存在重复成员 ID：${m.id}`, {
          reason: 'duplicate_member_id',
        });
      }
      seenIds.add(lower);
    }
  }

  const config = isPlainObject(caseLike.config) ? caseLike.config : {};
  const protocolVersion = resolveProtocolVersion(caseLike, config);
  const isNewProtocol = protocolVersion >= 1;

  if (template === 'single') {
    if (strict && members.length !== 1) {
      fail(ERROR_CODES.INVALID_INPUT, `模板 single 仅允许 1 名成员（当前 ${members.length}）。`, {
        reason: 'invalid_member_count',
      });
    }
    return Object.freeze({
      kind: 'single',
      protocolVersion,
      member: members[0],
    });
  }

  if (template === 'consult') {
    const rawBlind = readConfigField(caseLike, config, 'independentReview');
    if (rawBlind !== undefined && typeof rawBlind !== 'boolean') {
      fail(ERROR_CODES.INVALID_INPUT, 'consult.independentReview 必须为布尔值。');
    }
    return Object.freeze({
      kind: 'consult',
      protocolVersion,
      participants: Object.freeze([...members]),
      blind: rawBlind === true,
    });
  }

  if (template === 'salon') {
    if (strict && members.length < 2) {
      fail(ERROR_CODES.INVALID_INPUT, `模板 salon 至少需要 2 名成员（当前 ${members.length}）。`, {
        reason: 'invalid_member_count',
      });
    }
    const rawStartMode = readConfigField(caseLike, config, 'startMode');
    if (rawStartMode !== undefined && rawStartMode !== 'blind_parallel' && rawStartMode !== 'sequential') {
      fail(ERROR_CODES.INVALID_INPUT, `salon.startMode 非法：${String(rawStartMode)}`);
    }
    const blindFirst = rawStartMode === undefined ? true : rawStartMode === 'blind_parallel';

    const rawSalonEnd = readConfigField(caseLike, config, 'salonEnd');
    if (rawSalonEnd !== undefined && !isSalonEndMode(rawSalonEnd)) {
      fail(ERROR_CODES.INVALID_INPUT, `salon.salonEnd 非法：${String(rawSalonEnd)}`);
    }
    const end = rawSalonEnd !== undefined
      ? rawSalonEnd
      : (isNewProtocol ? 'unanimous' : 'explicit');

    const rawMaxRounds = readConfigField(caseLike, config, 'maxRounds');
    const maxRounds = rawMaxRounds === undefined || rawMaxRounds === null
      ? null
      : parseIntRange(rawMaxRounds, 'salon.maxRounds', 1, 32);

    const rawAdvisors = [];
    const rawParticipants = [];
    for (const m of members) {
      if (m.role === 'advisor' && m.access === 'read') {
        rawAdvisors.push(m);
      } else {
        rawParticipants.push(m);
      }
    }
    // 全员都是 advisor(read) 时不令参与席为空
    const participants = rawParticipants.length > 0 ? rawParticipants : [...members];
    const advisors = rawParticipants.length > 0 ? rawAdvisors : [];

    return Object.freeze({
      kind: 'salon',
      protocolVersion,
      participants: Object.freeze(participants),
      advisors: Object.freeze(advisors),
      blindFirst,
      end,
      maxRounds,
    });
  }

  // review_loop
  if (strict && members.length < 2) {
    fail(ERROR_CODES.INVALID_INPUT, `模板 review_loop 至少需要 2 名成员（当前 ${members.length}）。`, {
      reason: 'invalid_member_count',
    });
  }
  const rawMaxReworks = readConfigField(caseLike, config, 'maxReworks');
  const maxReworks = rawMaxReworks === undefined || rawMaxReworks === null
    ? 0
    : parseIntRange(rawMaxReworks, 'review_loop.maxReworks', 0, 16);
  const legacyPauseAfterRework = !isNewProtocol;

  const producers = [];
  const reviewers = [];
  const advisors = [];
  const conflicted = [];

  for (const m of members) {
    if (m.role === 'author' && m.access === 'write') {
      producers.push(m);
    } else if (m.role === 'reviewer' && m.access === 'read') {
      reviewers.push(m);
    } else if (m.role === 'advisor' && m.access === 'read') {
      advisors.push(m);
    } else {
      conflicted.push(m);
    }
  }

  if (strict) {
    if (conflicted.length > 0) {
      fail(
        ERROR_CODES.INVALID_INPUT,
        `review_loop 存在职责冲突成员：${conflicted.map((m) => `${m.id}(role=${String(m.role)},access=${String(m.access)})`).join(', ')}`,
        { reason: 'role_conflict' },
      );
    }
    if (producers.length === 0) {
      fail(ERROR_CODES.INVALID_INPUT, 'review_loop 至少需要 1 名 author(write) 产出者。', {
        reason: 'producers_missing',
      });
    }
    if (reviewers.length === 0) {
      fail(ERROR_CODES.INVALID_INPUT, 'review_loop 至少需要 1 名 reviewer(read) 评审者。', {
        reason: 'reviewers_missing',
      });
    }
    return Object.freeze({
      kind: 'review_loop',
      protocolVersion,
      lead: producers[0],
      producers: Object.freeze(producers),
      reviewers: Object.freeze(reviewers),
      advisors: Object.freeze(advisors),
      maxReworks,
      legacyPauseAfterRework,
      legacyProjected: false,
      legacyUnresolved: false,
      unmappedMemberIds: Object.freeze([]),
      diagnostics: Object.freeze([]),
    });
  }

  // 兼容模式：不把只读成员静默升格为写者；仅安全投影明确可识别的历史成员，其余如实标记
  const diagnostics = [];
  const stillUnmapped = [];
  let legacyProjected = false;

  for (const m of conflicted) {
    if (producers.length === 0 && m.access === 'write' && m.role !== 'reviewer' && m.role !== 'advisor') {
      producers.push(m);
      legacyProjected = true;
      diagnostics.push(Object.freeze({ code: 'legacy_member_projected', memberId: m.id, toGroup: 'producers' }));
      continue;
    }
    if (reviewers.length === 0 && m.access === 'read' && m.purpose === 'review' && m.role !== 'author' && m.role !== 'advisor') {
      reviewers.push(m);
      legacyProjected = true;
      diagnostics.push(Object.freeze({ code: 'legacy_member_projected', memberId: m.id, toGroup: 'reviewers' }));
      continue;
    }
    stillUnmapped.push(m.id);
    diagnostics.push(Object.freeze({ code: 'role_conflict', memberId: m.id }));
  }

  if (producers.length === 0) {
    diagnostics.push(Object.freeze({ code: 'producers_missing' }));
  }
  if (reviewers.length === 0) {
    diagnostics.push(Object.freeze({ code: 'reviewers_missing' }));
  }
  const legacyUnresolved = stillUnmapped.length > 0 || producers.length === 0 || reviewers.length === 0;

  return Object.freeze({
    kind: 'review_loop',
    protocolVersion,
    lead: producers[0] ?? null,
    producers: Object.freeze(producers),
    reviewers: Object.freeze(reviewers),
    advisors: Object.freeze(advisors),
    maxReworks,
    legacyPauseAfterRework,
    legacyProjected,
    legacyUnresolved,
    unmappedMemberIds: Object.freeze(stillUnmapped),
    diagnostics: Object.freeze(diagnostics),
  });
}

/**
 * 校验并冻结 TurnContext 纯原语。
 */
export function normalizeTurnContext(raw) {
  assertClosedObject(raw, TURN_CONTEXT_ALLOWED_KEYS, 'turnContext');
  const stage = parseEnum(raw.stage, PROTOCOL_STAGES, 'turnContext.stage');
  const out = { stage };

  if (raw.via !== undefined) {
    out.via = parseEnum(raw.via, TURN_CONTEXT_VIAS, 'turnContext.via');
  }
  const originRunId = parseOptionalNonEmptyId(raw.originRunId, 'turnContext.originRunId');
  if (originRunId !== undefined) out.originRunId = originRunId;

  const deliveryPostId = parseOptionalPostRefOrId(raw.deliveryPostId, 'turnContext.deliveryPostId');
  if (deliveryPostId !== undefined) out.deliveryPostId = deliveryPostId;

  const solicitPostId = parseOptionalPostRefOrId(raw.solicitPostId, 'turnContext.solicitPostId');
  if (solicitPostId !== undefined) out.solicitPostId = solicitPostId;

  const broadcastPostId = parseOptionalPostRefOrId(raw.broadcastPostId, 'turnContext.broadcastPostId');
  if (broadcastPostId !== undefined) out.broadcastPostId = broadcastPostId;

  if (raw.cycle !== undefined) {
    out.cycle = parseNonNegInt(raw.cycle, 'turnContext.cycle');
  }
  if (raw.round !== undefined) {
    if (!Number.isSafeInteger(raw.round) || raw.round < 1) {
      fail(ERROR_CODES.INVALID_INPUT, 'turnContext.round 必须是 >= 1 的安全整数。');
    }
    out.round = raw.round;
  }

  return Object.freeze(out);
}

/**
 * 从父级 TurnContext 派生子级上下文。
 * ask_return 与 handover 严格继承原 stage 与 cycle（若传入冲突覆盖值直接拒收）。
 */
export function inheritTurnContext(parentRaw, { via, ...overrides } = {}) {
  const parent = normalizeTurnContext(parentRaw);
  const nextVia = parseEnum(via, TURN_CONTEXT_VIAS, 'turnContext.via');

  const strictInherit = nextVia === 'ask_return' || nextVia === 'handover';
  if (strictInherit) {
    if (overrides.stage !== undefined && overrides.stage !== parent.stage) {
      fail(
        ERROR_CODES.INVALID_INPUT,
        `turnContext(${nextVia}) 必须严格继承原 stage（${parent.stage}），禁止改写为 ${String(overrides.stage)}。`,
      );
    }
    if (overrides.cycle !== undefined && overrides.cycle !== parent.cycle) {
      fail(
        ERROR_CODES.INVALID_INPUT,
        `turnContext(${nextVia}) 必须严格继承原 cycle（${String(parent.cycle)}），禁止改写为 ${String(overrides.cycle)}。`,
      );
    }
  }

  const next = {
    stage: strictInherit ? parent.stage : (overrides.stage !== undefined ? overrides.stage : parent.stage),
    via: nextVia,
    ...(overrides.originRunId !== undefined
      ? { originRunId: overrides.originRunId }
      : (parent.originRunId !== undefined ? { originRunId: parent.originRunId } : {})),
    ...(overrides.deliveryPostId !== undefined
      ? { deliveryPostId: overrides.deliveryPostId }
      : (parent.deliveryPostId !== undefined ? { deliveryPostId: parent.deliveryPostId } : {})),
    ...(overrides.solicitPostId !== undefined
      ? { solicitPostId: overrides.solicitPostId }
      : (parent.solicitPostId !== undefined ? { solicitPostId: parent.solicitPostId } : {})),
    ...(overrides.broadcastPostId !== undefined
      ? { broadcastPostId: overrides.broadcastPostId }
      : (parent.broadcastPostId !== undefined ? { broadcastPostId: parent.broadcastPostId } : {})),
    ...(strictInherit
      ? (parent.cycle !== undefined ? { cycle: parent.cycle } : {})
      : (overrides.cycle !== undefined
          ? { cycle: overrides.cycle }
          : (parent.cycle !== undefined ? { cycle: parent.cycle } : {}))),
    ...(overrides.round !== undefined
      ? { round: overrides.round }
      : (parent.round !== undefined ? { round: parent.round } : {})),
  };

  return normalizeTurnContext(next);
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
    return Object.freeze(out);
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
      scope = Object.freeze(
        raw.scope.map((item, idx) => parseBoundedText(item, `reviewBasis(live).scope[${idx}]`, 1, 512)),
      );
    }
    return Object.freeze({
      kind: 'live',
      workspaceId,
      scope,
    });
  }

  assertClosedObject(raw, REVIEW_BASIS_UNAVAILABLE_KEYS, 'reviewBasis(unavailable)');
  const reason = parseReasonToken(raw.reason, 'reviewBasis(unavailable).reason');
  return Object.freeze({
    kind: 'unavailable',
    reason,
  });
}

/**
 * 归一化可选 ReviewBasis（null/undefined 返回 null，非空对象经 createReviewBasis 严格校验）。
 */
export function normalizeReviewBasis(raw) {
  if (raw === undefined || raw === null) return null;
  return createReviewBasis(raw);
}

/**
 * 构造并冻结最小 ExitFact（anchor 采用封闭白名单，严禁携带未公开正文、路径、摘要或 ask_human.question）。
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

  const deliveryPostId = parseOptionalPostRefOrId(raw.anchor.deliveryPostId, 'exitFact.anchor.deliveryPostId');
  if (deliveryPostId !== undefined) anchor.deliveryPostId = deliveryPostId;

  const solicitPostId = parseOptionalPostRefOrId(raw.anchor.solicitPostId, 'exitFact.anchor.solicitPostId');
  if (solicitPostId !== undefined) anchor.solicitPostId = solicitPostId;

  const broadcastPostId = parseOptionalPostRefOrId(raw.anchor.broadcastPostId, 'exitFact.anchor.broadcastPostId');
  if (broadcastPostId !== undefined) anchor.broadcastPostId = broadcastPostId;

  if (raw.anchor.questionPostIds !== undefined) {
    anchor.questionPostIds = parseUniquePostIdList(raw.anchor.questionPostIds, 'exitFact.anchor.questionPostIds');
  }
  if (raw.anchor.askerMemberIds !== undefined) {
    anchor.askerMemberIds = parseUniqueMemberIdList(raw.anchor.askerMemberIds, 'exitFact.anchor.askerMemberIds');
  }

  return Object.freeze({
    class: exitClass,
    reason,
    anchor: Object.freeze(anchor),
  });
}

function isBlindGatherAskHuman(fact, runtimeState = {}) {
  if (fact.reason !== 'ask_human') return false;
  if (BLIND_GATHER_ASK_STAGES.has(fact.anchor.stage)) return true;
  if (fact.anchor.stage === 'consult') {
    if (runtimeState.blind === true) return true;
    if (runtimeState.blind === undefined && fact.anchor.broadcastPostId !== undefined) return true;
  }
  if ((fact.anchor.questionPostIds?.length ?? 0) > 1) return true;
  if ((fact.anchor.askerMemberIds?.length ?? 0) > 1) return true;
  if (runtimeState.blindGatherPending === true) return true;
  return false;
}

function deriveSuggestedActions(fact, { unresolvedRunIds, runtimeState }) {
  const hasUnresolved = unresolvedRunIds.length > 0;
  const base = [];

  if (hasUnresolved) {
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
 * 合并 ExitFact 与运行时状态，生成带有限枚举 suggestedActions（<=3 项）的 ExitEnvelope。
 */
export function projectExitEnvelope(exitFact, runtimeState = {}) {
  const fact = createExitFact(exitFact);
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
    ? Object.freeze([])
    : parseUniqueMemberLikeIds(runtimeState.unresolvedRunIds, 'runtimeState.unresolvedRunIds');

  const suggestedActions = deriveSuggestedActions(fact, { unresolvedRunIds, runtimeState });

  return Object.freeze({
    class: fact.class,
    reason: fact.reason,
    anchor: fact.anchor,
    segment,
    revision,
    activeRunCount,
    unresolvedRunIds,
    suggestedActions,
  });
}

function parseUniqueMemberLikeIds(value, label) {
  if (!Array.isArray(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为字符串数组。`);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const id = parseNonEmptyId(value[i], `${label}[${i}]`, 256);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return Object.freeze(out);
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

function inferLegacyStage(template, reason, caseLike = null) {
  if (isProtocolStage(caseLike?.stage)) return caseLike.stage;
  if (isProtocolStage(caseLike?.phase)) return caseLike.phase;
  if (template === 'single') return 'single';
  if (template === 'consult') return 'consult';
  if (template === 'salon') {
    return reason === 'salon_completed' || reason === 'salon_turn_ready' ? 'salon_turn' : 'salon_blind';
  }
  if (reason.startsWith('rework_')) return 'rework';
  if (reason.startsWith('implement_')) return 'implement';
  return 'review';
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
    return projectExitEnvelope(config.exitFact, runtimeState);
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
  } else if (LEGACY_CONVERGED_REASONS.has(safeReason)) {
    exitClass = 'converged';
  } else if (LEGACY_INTERRUPTED_REASONS.has(safeReason)) {
    exitClass = 'interrupted';
  } else if (LEGACY_FAULT_REASONS.has(safeReason)) {
    exitClass = 'fault';
  } else {
    exitClass = 'needs_ruling';
  }

  const stage = inferLegacyStage(template, exitReason, caseLike);
  const anchor = buildSanitizedAnchor({
    stage,
    deliveryPostId: caseLike.currentV ?? undefined,
    solicitPostId: caseLike.currentQ ?? undefined,
  });
  const fact = createExitFact({ class: exitClass, reason: exitReason, anchor });
  return projectExitEnvelope(fact, runtimeState);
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

function isAmbiguousWhenNextOmitted(plan, exitEnvelope) {
  const { reason, anchor } = exitEnvelope;
  if (AMBIGUOUS_REASONS.has(reason)) return true;
  if (reason === 'ask_human') {
    return isBlindGatherAskHuman(exitEnvelope, {
      template: plan.kind,
      ...(plan.kind === 'consult' ? { blind: plan.blind === true } : {}),
    });
  }
  if (reason === 'review_completed') return true;
  if (anchor.stage === 'review' && reason === 'rework_completed') return true;
  return false;
}

/**
 * 单一可选 next 恢复规划纯函数：
 * - next 省略时仅在唯一合法后继上自动解析；歧义出点一律 Fail-Closed 抛 ContractError(INVALID_INPUT)；
 * - 显式 next ('continue' | 'review' | 'rework' | 'publish') 兼容映射到同一组受控后继；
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
  if (!isPlainObject(plan) || !CASE_TEMPLATES.includes(plan.kind)) {
    fail(ERROR_CODES.INVALID_INPUT, 'resolveResumePlan.plan 非法。');
  }
  if (!CASE_STATES.includes(caseState) || caseState !== 'waiting') {
    fail(ERROR_CODES.STALE_CONTROL, `仅 waiting 状态委托可恢复（当前 state=${String(caseState)}）。`, {
      reason: 'case_not_waiting',
    });
  }
  if (
    !isPlainObject(exitEnvelope) ||
    !isExitClass(exitEnvelope.class) ||
    typeof exitEnvelope.reason !== 'string' ||
    !isPlainObject(exitEnvelope.anchor) ||
    !isProtocolStage(exitEnvelope.anchor.stage)
  ) {
    fail(ERROR_CODES.INVALID_INPUT, 'resolveResumePlan.exitEnvelope 非法。');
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
    : deriveSuggestedActions(
        createExitFact({
          class: exitEnvelope.class,
          reason: exitEnvelope.reason,
          anchor: exitEnvelope.anchor,
        }),
        { unresolvedRunIds, runtimeState: { template: plan.kind, blindReviewPending: blindBlocked } },
      );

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
    return Object.freeze({
      kind: 'publish',
      next: 'publish',
      stage: exitEnvelope.anchor.stage,
      writesWorkspace: false,
      autoDerived: false,
      solicitPostId: exitEnvelope.anchor.solicitPostId ?? null,
      ...baseFields,
    });
  }

  // 显式 review
  if (next === 'review') {
    if (blindBlocked) {
      fail(ERROR_CODES.STALE_CONTROL, '存在尚未结清的独立盲审，禁止重开新 review 覆盖。', {
        reason: 'blind_review_pending',
      });
    }
    if (plan.kind === 'review_loop' && (!Array.isArray(plan.reviewers) || plan.reviewers.length === 0)) {
      fail(ERROR_CODES.INVALID_INPUT, 'review_loop 缺少只读 reviewer，无法发起评审。', {
        reason: 'reviewers_missing',
      });
    }
    const stage = plan.kind === 'salon'
      ? 'salon_blind'
      : (plan.kind === 'consult' ? 'consult' : 'review');
    return Object.freeze({
      kind: 'review',
      next: 'review',
      stage,
      ...(exitEnvelope.anchor.cycle !== undefined ? { cycle: exitEnvelope.anchor.cycle } : {}),
      writesWorkspace: false,
      autoDerived: false,
      deliveryPostId: exitEnvelope.anchor.deliveryPostId ?? null,
      ...baseFields,
    });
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
    return Object.freeze({
      kind: 'rework',
      next: 'rework',
      stage: 'rework',
      writesWorkspace: true,
      autoDerived: false,
      deliveryPostId: exitEnvelope.anchor.deliveryPostId ?? null,
      broadcastPostId: exitEnvelope.anchor.broadcastPostId ?? null,
      ...baseFields,
    });
  }

  const { reason, anchor } = exitEnvelope;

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
      const resolvedTargets = safeTargets ?? anchor.askerMemberIds;
      const writableAnswer =
        (anchor.stage === 'implement' || anchor.stage === 'rework') &&
        areAllTargetsWritableProducers(plan, resolvedTargets);
      return Object.freeze({
        kind: 'answer_human',
        next: 'continue',
        stage: anchor.stage,
        ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
        ...(anchor.deliveryPostId !== undefined ? { deliveryPostId: anchor.deliveryPostId } : {}),
        ...(anchor.broadcastPostId !== undefined ? { broadcastPostId: anchor.broadcastPostId } : {}),
        writesWorkspace: writableAnswer,
        autoDerived: true,
        extraRuns: safeExtraRuns,
        ...(safeMessage !== undefined ? { message: safeMessage } : {}),
        ...(resolvedTargets !== undefined ? { targetMembers: resolvedTargets } : {}),
      });
    }

    if (reason === 'max_reworks_reached' || reason === 'budget_exhausted') {
      if (plan.kind === 'review_loop' && anchor.stage === 'review' && anchor.broadcastPostId !== undefined) {
        return Object.freeze({
          kind: 'rework',
          next: 'rework',
          stage: 'rework',
          writesWorkspace: true,
          autoDerived: true,
          deliveryPostId: anchor.deliveryPostId ?? null,
          broadcastPostId: anchor.broadcastPostId,
          ...baseFields,
        });
      }
      if (plan.kind === 'review_loop' && anchor.stage === 'review' && anchor.broadcastPostId === undefined) {
        if (blindBlocked) {
          fail(ERROR_CODES.STALE_CONTROL, '存在尚未结清的独立盲审，禁止重开新 review 覆盖。', {
            reason: 'blind_review_pending',
          });
        }
        return Object.freeze({
          kind: 'review',
          next: 'review',
          stage: 'review',
          ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
          writesWorkspace: false,
          autoDerived: true,
          deliveryPostId: anchor.deliveryPostId ?? null,
          ...baseFields,
        });
      }
      const sourceIsWritableProducer =
        sourceRunAccess !== 'read' &&
        (sourceMemberId === undefined ||
          (Array.isArray(plan.producers) && plan.producers.some((m) => m.id === sourceMemberId)));
      const isProducerBudgetResume =
        plan.kind === 'review_loop' &&
        (anchor.stage === 'implement' || anchor.stage === 'rework') &&
        sourceIsWritableProducer;
      return Object.freeze({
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
      });
    }

    if (reason === 'review_incomplete' || reason === 'review_unverified') {
      if (blindBlocked) {
        fail(ERROR_CODES.STALE_CONTROL, '存在尚未结清的独立盲审，禁止重开新 review 覆盖。', {
          reason: 'blind_review_pending',
        });
      }
      return Object.freeze({
        kind: 'review',
        next: 'review',
        stage: 'review',
        ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
        writesWorkspace: false,
        autoDerived: true,
        deliveryPostId: anchor.deliveryPostId ?? null,
        ...baseFields,
      });
    }

    if (exitEnvelope.class === 'fault' || exitEnvelope.class === 'interrupted') {
      if (plan.kind === 'review_loop' && anchor.stage === 'review') {
        if (blindBlocked) {
          fail(ERROR_CODES.STALE_CONTROL, '存在尚未结清的独立盲审，禁止重开新 review 覆盖。', {
            reason: 'blind_review_pending',
          });
        }
        return Object.freeze({
          kind: 'review',
          next: 'review',
          stage: 'review',
          ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
          writesWorkspace: false,
          autoDerived: true,
          deliveryPostId: anchor.deliveryPostId ?? null,
          ...baseFields,
        });
      }
      if (plan.kind === 'salon' && anchor.stage === 'salon_turn') {
        return Object.freeze({
          kind: 'salon_next_turn',
          next: 'continue',
          stage: 'salon_turn',
          ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
          writesWorkspace: false,
          autoDerived: true,
          ...baseFields,
        });
      }
      const retrySourceIsWritableProducer =
        reason === 'peer_ask_incomplete' ||
        (sourceRunAccess !== 'read' &&
          (sourceMemberId === undefined ||
            (plan.kind === 'review_loop' && Array.isArray(plan.producers) && plan.producers.some((m) => m.id === sourceMemberId))));
      return Object.freeze({
        kind: 'retry',
        next: 'continue',
        stage: anchor.stage,
        ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
        sourceRunId: anchor.sourceRunId ?? null,
        writesWorkspace: (anchor.stage === 'implement' || anchor.stage === 'rework') && retrySourceIsWritableProducer,
        autoDerived: true,
        ...baseFields,
      });
    }

    if (plan.kind === 'salon' && (reason === 'salon_turn_ready' || reason === 'salon_continue' || reason === 'salon_round_incomplete')) {
      return Object.freeze({
        kind: 'salon_next_turn',
        next: 'continue',
        stage: 'salon_turn',
        ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
        writesWorkspace: false,
        autoDerived: true,
        ...baseFields,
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
  if (reason === 'ask_human' && !isBlindGatherAskHuman(exitEnvelope, { template: plan.kind })) {
    const resolvedTargets = safeTargets ?? anchor.askerMemberIds;
    const writableAnswer =
      (anchor.stage === 'implement' || anchor.stage === 'rework') &&
      areAllTargetsWritableProducers(plan, resolvedTargets);
    return Object.freeze({
      kind: 'answer_human',
      next: 'continue',
      stage: anchor.stage,
      ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
      ...(anchor.deliveryPostId !== undefined ? { deliveryPostId: anchor.deliveryPostId } : {}),
      ...(anchor.broadcastPostId !== undefined ? { broadcastPostId: anchor.broadcastPostId } : {}),
      writesWorkspace: writableAnswer,
      autoDerived: false,
      extraRuns: safeExtraRuns,
      ...(safeMessage !== undefined ? { message: safeMessage } : {}),
      ...(resolvedTargets !== undefined ? { targetMembers: resolvedTargets } : {}),
    });
  }
  if (plan.kind === 'salon' && anchor.stage === 'salon_turn') {
    return Object.freeze({
      kind: 'salon_next_turn',
      next: 'continue',
      stage: 'salon_turn',
      ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
      writesWorkspace: false,
      autoDerived: false,
      ...baseFields,
    });
  }
  if (exitEnvelope.class === 'fault' || exitEnvelope.class === 'interrupted') {
    if (reason === 'no_gather_broadcast') {
      fail(ERROR_CODES.STALE_CONTROL, '评审尚未齐卷并写入广播，禁止重试无广播绑定的返工。', {
        reason: 'no_gather_broadcast',
      });
    }
    if (plan.kind === 'review_loop' && anchor.stage === 'review') {
      if (!blindBlocked) {
        return Object.freeze({
          kind: 'review',
          next: 'review',
          stage: 'review',
          ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
          writesWorkspace: false,
          autoDerived: false,
          deliveryPostId: anchor.deliveryPostId ?? null,
          ...baseFields,
        });
      }
      return Object.freeze({
        kind: 'continue',
        next: 'continue',
        stage: anchor.stage,
        ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
        writesWorkspace: false,
        autoDerived: false,
        ...baseFields,
      });
    }
    return Object.freeze({
      kind: 'retry',
      next: 'continue',
      stage: anchor.stage,
      ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
      sourceRunId: anchor.sourceRunId ?? null,
      writesWorkspace: anchor.stage === 'implement' || anchor.stage === 'rework',
      autoDerived: false,
      ...baseFields,
    });
  }
  if (
    reason === 'review_incomplete' ||
    reason === 'review_unverified' ||
    (!blindBlocked && plan.kind === 'review_loop' && anchor.stage === 'review' && anchor.broadcastPostId === undefined)
  ) {
    if (blindBlocked) {
      fail(ERROR_CODES.STALE_CONTROL, '存在尚未结清的独立盲审，禁止重开新 review 覆盖。', {
        reason: 'blind_review_pending',
      });
    }
    return Object.freeze({
      kind: 'review',
      next: 'review',
      stage: 'review',
      ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
      writesWorkspace: false,
      autoDerived: false,
      deliveryPostId: anchor.deliveryPostId ?? null,
      ...baseFields,
    });
  }
  return Object.freeze({
    kind: 'continue',
    next: 'continue',
    stage: anchor.stage,
    ...(anchor.cycle !== undefined ? { cycle: anchor.cycle } : {}),
    writesWorkspace: false,
    autoDerived: false,
    ...baseFields,
  });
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

  // ① 任一 actionError -> needs_ruling / invalid_action（或 action_parse_incomplete；原始诊断保留在 errorDetails）
  const errorEntries = [];
  for (const r of safeReplies) {
    const err = extractActionError(r);
    if (err) {
      errorEntries.push({
        memberId: extractReplyMemberId(r),
        code: typeof err.code === 'string' ? err.code : 'invalid_action',
      });
    }
  }
  if (errorEntries.length > 0) {
    const priorityErr =
      errorEntries.find((e) => e.code === 'action_parse_incomplete') ??
      errorEntries[0];
    const reason = mapActionErrorCodeToReason(priorityErr.code);
    return Object.freeze({
      decision: 'wait',
      exitFact: createExitFact({ class: 'needs_ruling', reason, anchor: baseAnchor }),
      errorMemberIds: Object.freeze(errorEntries.map((e) => e.memberId).filter(Boolean)),
      errorDetails: Object.freeze(errorEntries.map((e) => Object.freeze({ ...e }))),
    });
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
    return Object.freeze({
      decision: 'wait',
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: askAnchor }),
    });
  }

  // ③ 任一 unverified 或缺失/非法 outcome -> needs_ruling / review_unverified（零正则猜测）
  if (safeReplies.length === 0) {
    return Object.freeze({
      decision: 'wait',
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }),
    });
  }

  const outcomes = [];
  const unverifiedMemberIds = [];
  for (const r of safeReplies) {
    const outcome = extractStructuredReviewOutcome(r);
    if (!isReviewOutcome(outcome) || outcome === 'unverified') {
      const mid = extractReplyMemberId(r);
      if (mid !== null) unverifiedMemberIds.push(mid);
    }
    outcomes.push(outcome);
  }
  if (outcomes.some((o) => !isReviewOutcome(o) || o === 'unverified')) {
    return Object.freeze({
      decision: 'wait',
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }),
      unverifiedMemberIds: Object.freeze(unverifiedMemberIds),
    });
  }

  // ④ 至少一 changes_requested -> 检查 maxReworks 与 remainingRuns >= 1 + reviewers.length
  if (outcomes.some((o) => o === 'changes_requested')) {
    const neededRuns = 1 + reviewerCount;
    if (safeReworksUsed >= effectiveMaxReworks) {
      return Object.freeze({
        decision: 'wait',
        neededRuns,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'max_reworks_reached', anchor: baseAnchor }),
      });
    }
    if (safeRemainingRuns < neededRuns) {
      return Object.freeze({
        decision: 'wait',
        neededRuns,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: baseAnchor }),
      });
    }
    return Object.freeze({
      decision: 'rework',
      nextStage: 'rework',
      neededRuns,
      reworkLead: plan?.lead ?? null,
      reviewerCount,
      exitFact: null,
    });
  }

  // ⑤ 全员显式 approve -> 上游 reviewBasis unavailable 则降级 review_unverified，否则 converged / review_approved
  if (normBasis?.kind === 'unavailable') {
    return Object.freeze({
      decision: 'wait',
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }),
    });
  }
  return Object.freeze({
    decision: 'wait',
    exitFact: createExitFact({ class: 'converged', reason: 'review_approved', anchor: baseAnchor }),
  });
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
    return Object.freeze({
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({
        class: isCancelled ? 'interrupted' : 'fault',
        reason: `rework_${safeStatus}`,
        anchor: baseAnchor,
      }),
    });
  }

  // ① 畸形动作块或非法动作（排除单纯 missing_action / missing_outcome 以便 live 报 rework_outcome_missing、frozen+hasChanges 容忍）
  if (
    actionEval &&
    actionEval.ok === false &&
    actionEval.code !== 'missing_action' &&
    actionEval.code !== 'missing_outcome'
  ) {
    const reason = mapActionErrorCodeToReason(actionEval.code);
    return Object.freeze({
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason, anchor: baseAnchor }),
    });
  }

  // 显式 ask_human
  if (actionEval?.ok === true && actionEval.action?.action === 'ask_human') {
    return Object.freeze({
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: baseAnchor }),
    });
  }

  // 非 complete 的显式动作（ask_peer/handover）若仍落入结算，不推进交付
  if (actionEval?.ok === true && actionEval.action && actionEval.action.action !== 'complete') {
    return Object.freeze({
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'invalid_action', anchor: baseAnchor }),
    });
  }

  const isExplicitComplete = actionEval?.ok === true &&
    actionEval.action?.action === 'complete' &&
    actionEval.action.implicit !== true;
  const declaredOutcome = isExplicitComplete ? actionEval.action.outcome : undefined;

  if (declaredOutcome !== undefined) {
    if (!isReworkOutcome(declaredOutcome)) {
      return Object.freeze({
        decision: 'wait',
        acceptDelivery: false,
        exitFact: createExitFact({ class: 'needs_ruling', reason: 'invalid_action', anchor: baseAnchor }),
      });
    }
    if (declaredOutcome === 'disputed' || declaredOutcome === 'no_change') {
      return Object.freeze({
        decision: 'wait',
        acceptDelivery: false,
        exitFact: createExitFact({ class: 'needs_ruling', reason: `rework_${declaredOutcome}`, anchor: baseAnchor }),
      });
    }
  }

  // ④ unavailable 禁止自动复审
  if (normBasis === null || normBasis.kind === 'unavailable') {
    return Object.freeze({
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: baseAnchor }),
    });
  }

  // ② direct (live)：必须显式声明 outcome: 'changed'
  if (normBasis.kind === 'live') {
    if (declaredOutcome === 'changed') {
      return Object.freeze({
        decision: 'review',
        nextStage: 'review',
        acceptDelivery: true,
        outcome: 'changed',
        implicitOutcome: false,
        exitFact: null,
      });
    }
    return Object.freeze({
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'rework_outcome_missing', anchor: baseAnchor }),
    });
  }

  // ③ worktree / reuse (frozen)
  if (normBasis.hasChanges === false) {
    return Object.freeze({
      decision: 'wait',
      acceptDelivery: false,
      exitFact: createExitFact({ class: 'needs_ruling', reason: 'rework_no_change', anchor: baseAnchor }),
    });
  }

  return Object.freeze({
    decision: 'review',
    nextStage: 'review',
    acceptDelivery: true,
    outcome: 'changed',
    implicitOutcome: declaredOutcome !== 'changed',
    exitFact: null,
  });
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
 * 边界白名单清洗安全 ID 数组（去重，排除空白/控制字符与超长串）。
 */
export function sanitizeSafeRunIdList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (
      typeof item === 'string' &&
      item.length >= 1 &&
      item.length <= 256 &&
      !CONTROL_CHAR_RE.test(item) &&
      !/\s/.test(item) &&
      !seen.has(item)
    ) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function pickSafeAnchorForBoundary(rawAnchor) {
  if (!isPlainObject(rawAnchor) || !isProtocolStage(rawAnchor.stage)) return null;
  const anchor = { stage: rawAnchor.stage };
  if (Number.isSafeInteger(rawAnchor.cycle) && rawAnchor.cycle >= 0) {
    anchor.cycle = rawAnchor.cycle;
  }
  if (
    typeof rawAnchor.sourceRunId === 'string' &&
    rawAnchor.sourceRunId.length >= 1 &&
    rawAnchor.sourceRunId.length <= 256 &&
    !CONTROL_CHAR_RE.test(rawAnchor.sourceRunId) &&
    !/\s/.test(rawAnchor.sourceRunId)
  ) {
    anchor.sourceRunId = rawAnchor.sourceRunId;
  }
  for (const key of ['deliveryPostId', 'solicitPostId', 'broadcastPostId']) {
    const val = rawAnchor[key];
    if (Number.isSafeInteger(val) && val >= 1) {
      anchor[key] = val;
    } else if (
      typeof val === 'string' &&
      val.length >= 1 &&
      val.length <= 256 &&
      !CONTROL_CHAR_RE.test(val) &&
      !/\s/.test(val)
    ) {
      anchor[key] = val;
    }
  }
  if (Array.isArray(rawAnchor.questionPostIds)) {
    const qIds = [];
    const seen = new Set();
    for (const val of rawAnchor.questionPostIds) {
      let norm = null;
      if (Number.isSafeInteger(val) && val >= 1) norm = val;
      else if (
        typeof val === 'string' &&
        val.length >= 1 &&
        val.length <= 256 &&
        !CONTROL_CHAR_RE.test(val) &&
        !/\s/.test(val)
      ) {
        norm = val;
      }
      if (norm === null) continue;
      const key = typeof norm === 'number' ? `n:${norm}` : `s:${norm}`;
      if (!seen.has(key)) {
        seen.add(key);
        qIds.push(norm);
      }
    }
    if (qIds.length > 0) anchor.questionPostIds = qIds;
  }
  if (Array.isArray(rawAnchor.askerMemberIds)) {
    const mIds = [];
    const seen = new Set();
    for (const val of rawAnchor.askerMemberIds) {
      if (
        typeof val === 'string' &&
        val.length >= 1 &&
        val.length <= 64 &&
        !CONTROL_CHAR_RE.test(val) &&
        !/\s/.test(val) &&
        !seen.has(val)
      ) {
        seen.add(val);
        mIds.push(val);
      }
    }
    if (mIds.length > 0) anchor.askerMemberIds = mIds;
  }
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
  if (Array.isArray(rawExit.suggestedActions)) {
    const actions = [];
    const seen = new Set();
    for (const item of rawExit.suggestedActions) {
      if (isSuggestedAction(item) && !seen.has(item)) {
        seen.add(item);
        actions.push(item);
        if (actions.length >= MAX_SUGGESTED_ACTIONS) break;
      }
    }
    if (actions.length > 0) {
      out.suggestedActions = actions;
    }
  }
  return out;
}

export { REVIEW_OUTCOMES };
