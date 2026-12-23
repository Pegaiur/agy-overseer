// 协作状态协议计划子模块：模板计划编译、角色分区、TurnContext 规范化/继承与退出分类单真相源（零 node:*、零 process.env）。
import {
  CASE_TEMPLATES,
  PROTOCOL_STAGES,
  REVIEW_OUTCOMES,
  SUGGESTED_ACTIONS,
  isPlainObject,
  isProtocolStage,
  isSalonEndMode,
  isSuggestedAction,
} from './primitives.mjs';
import {
  CONTROL_CHAR_RE,
  ERROR_CODES,
  MAX_REASON_TOKEN_LEN,
  assertClosedObject,
  fail,
  parseBoundedText,
  parseEnum,
  parseIntRange,
  parseNonEmptyId,
  sanitizeSuggestedActions,
} from './validation.mjs';

export const PROTOCOL_VERSION = 1;
export { REVIEW_OUTCOMES, SUGGESTED_ACTIONS };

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

export const MAX_SUGGESTED_ACTIONS = 3;
export const MAX_EXIT_REASON_LEN = MAX_REASON_TOKEN_LEN;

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

export const EXIT_FACT_ANCHOR_ALLOWED_KEYS = Object.freeze([
  'stage',
  'cycle',
  'sourceRunId',
  'deliveryPostId',
  'solicitPostId',
  'broadcastPostId',
  'questionPostIds',
  'askerMemberIds',
]);

const BLIND_GATHER_ASK_STAGES = Object.freeze(new Set([
  'review',
  'salon_blind',
]));

export const EXIT_INTERRUPTED_REASONS = Object.freeze(new Set([
  'paused',
  'stopped_during_settlement',
  'cancelled',
  'rework_cancelled',
  'implement_cancelled',
  'run_cancelled',
]));

export const EXIT_FAULT_REASONS = Object.freeze(new Set([
  'handle_lost',
  'sidecar_crashed_mid_transition',
  'workspace_busy',
  'session_key_busy',
  'memory_key_busy',
  'reserve_failed',
  'resource_busy',
  'BUSY',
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

export const EXIT_CONVERGED_REASONS = Object.freeze(new Set([
  'consult_gathered',
  'consult_completed',
  'salon_converged',
  'salon_completed',
  'single_completed',
  'review_approved',
  'closed',
]));

/**
 * 退出阶段单一真相源推导（供 Store 与历史投影共同复用）。
 */
export function inferStageForExit(template, reason, { config = null, stage = null, phase = null } = {}) {
  if (isProtocolStage(stage)) return stage;
  if (isProtocolStage(phase)) return phase;
  if (template === 'single') return 'single';
  if (template === 'consult') return 'consult';
  if (template === 'salon') {
    if (
      reason === 'salon_completed' ||
      reason === 'salon_converged' ||
      reason === 'salon_turn_ready' ||
      reason === 'salon_continue' ||
      reason === 'salon_round_incomplete'
    ) {
      return 'salon_turn';
    }
    if (config?.startMode === 'sequential') return 'salon_turn';
    return 'salon_blind';
  }
  const safeReason = typeof reason === 'string' ? reason : '';
  if (safeReason.startsWith('rework_')) return 'rework';
  if (safeReason.startsWith('implement_')) return 'implement';
  return 'review';
}

/**
 * 退出类别单一真相源推导（供 Store 与历史投影共同复用）。
 */
export function inferExitClass(reason, { action = null } = {}) {
  if (action === 'close') return 'converged';
  const safeReason = typeof reason === 'string' ? reason : '';
  if (EXIT_INTERRUPTED_REASONS.has(safeReason) || safeReason.endsWith('_cancelled')) {
    return 'interrupted';
  }
  if (
    EXIT_FAULT_REASONS.has(safeReason) ||
    safeReason.endsWith('_failed') ||
    safeReason.endsWith('_blocked') ||
    safeReason.endsWith('_unknown')
  ) {
    return 'fault';
  }
  if (EXIT_CONVERGED_REASONS.has(safeReason)) {
    return 'converged';
  }
  return 'needs_ruling';
}

/**
 * 严格校验正整数 postId（已彻底移除字符串哨兵兼容）。
 */
export function parsePostId(value, label) {
  if (Number.isSafeInteger(value) && value >= 1) {
    return value;
  }
  fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为正整数 postId。`);
}

export function parseOptionalPostId(value, label) {
  if (value === undefined || value === null) return undefined;
  return parsePostId(value, label);
}

export function parseOptionalNonEmptyId(value, label, maxLen = 256) {
  if (value === undefined || value === null) return undefined;
  return parseNonEmptyId(value, label, maxLen);
}

export function parseNonNegInt(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须是 >= 0 的安全整数。`);
  }
  return value;
}

export function parseReasonToken(value, label) {
  const text = parseBoundedText(value, label, 1, MAX_EXIT_REASON_LEN);
  if (CONTROL_CHAR_RE.test(text) || /\s/.test(text)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 不能包含空白或控制字符。`);
  }
  return text;
}

export function parseUniquePostIdList(value, label) {
  if (!Array.isArray(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为正整数数组。`);
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length; i += 1) {
    const id = parsePostId(value[i], `${label}[${i}]`);
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function parseUniqueMemberIdList(value, label) {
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
  return out;
}

export function extractActionError(reply) {
  if (!isPlainObject(reply)) return null;
  if (isPlainObject(reply.actionError)) return reply.actionError;
  if (isPlainObject(reply.payload?.actionError)) return reply.payload.actionError;
  return null;
}

export function extractReplyAction(reply) {
  if (!isPlainObject(reply)) return null;
  if (isPlainObject(reply.action)) return reply.action;
  if (isPlainObject(reply.payload?.action)) return reply.payload.action;
  return null;
}

/**
 * 动作错误码收敛为协议退出原因（仅在多席齐卷/返工结算层收口：除 action_parse_incomplete 外统一收敛为 invalid_action；
 * 与 Sidecar 层 resolveActionErrorReason 分工不同——后者用于单回合/ask_gather 保留 duplicate_action 与规则拒绝码）。
 */
export function mapActionErrorCodeToReason(code) {
  return code === 'action_parse_incomplete' ? 'action_parse_incomplete' : 'invalid_action';
}

/**
 * 判断成员是否具备写工作区资格（shared/sidecar 单一真相源）。
 */
export function isWritableMember(member) {
  return Boolean(
    isPlainObject(member) &&
    (member.access === 'write' || (member.access !== 'read' && member.purpose === 'implement')),
  );
}

/**
 * 判断委托是否运行于新协议版本（protocolVersion >= 1，shared/sidecar 单一真相源）。
 */
export function isNewProtocolCase(caseRecord) {
  return Number(caseRecord?.config?.protocolVersion ?? 0) >= 1;
}

/**
 * 顺序圆桌在盲写齐卷后进入公开轮次的单一轮次计算真相源：
 * 盲写本身至少占第 1 轮，故下一公开轮次为 max(1, 历史最高 salon_turn 轮次) + 1。
 */
export function computeNextSalonRoundAfterBlind(maxSalonTurnRound = null) {
  const base = Number.isSafeInteger(maxSalonTurnRound) && maxSalonTurnRound >= 1
    ? maxSalonTurnRound
    : 1;
  return base + 1;
}

/**
 * 读取顺序圆桌续接携带的席位游标与同轮合议票（单一真相源，统一归一化为 seatIndex: number|null 与 unanimousMembers: string[]）。
 */
export function readSalonCarryMeta(run, triggerPost = null) {
  const seatIndex = Number.isSafeInteger(run?.input?.seatIndex) && run.input.seatIndex >= 0
    ? run.input.seatIndex
    : (Number.isSafeInteger(triggerPost?.payload?.seatIndex) && triggerPost.payload.seatIndex >= 0
        ? triggerPost.payload.seatIndex
        : null);
  const rawUnanimous = Array.isArray(run?.input?.unanimousMembers)
    ? run.input.unanimousMembers
    : (Array.isArray(triggerPost?.payload?.unanimousMembers) ? triggerPost.payload.unanimousMembers : null);
  return {
    seatIndex,
    unanimousMembers: rawUnanimous ? [...rawUnanimous] : [],
  };
}

export function buildSanitizedAnchor(baseAnchor, overrides = {}) {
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

export function finalizeSuggestedActions(candidates) {
  const out = sanitizeSuggestedActions(candidates, MAX_SUGGESTED_ACTIONS);
  if (out.length === 0) {
    out.push('close');
  }
  return out;
}

export function isBlindGatherAskHuman(fact, runtimeState = {}) {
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

/**
 * 确定性编译 4 变体判别联合 CasePlan（不暴露通用 protocol DSL）。
 * - strict: true 时严格校验成员数、角色与访问级别互斥性；
 * - strict: false 时对历史旧 Case 安全投影（不升格只读成员），冲突项记录于 diagnostics。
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
    return {
      kind: 'single',
      protocolVersion,
      member: members[0],
      members: [...members],
    };
  }

  if (template === 'consult') {
    const rawBlind = readConfigField(caseLike, config, 'independentReview');
    if (rawBlind !== undefined && typeof rawBlind !== 'boolean') {
      fail(ERROR_CODES.INVALID_INPUT, 'consult.independentReview 必须为布尔值。');
    }
    return {
      kind: 'consult',
      protocolVersion,
      participants: [...members],
      members: [...members],
      blind: rawBlind === true,
    };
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

    return {
      kind: 'salon',
      protocolVersion,
      participants,
      advisors,
      members: [...members],
      blindFirst,
      end,
      maxRounds,
    };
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
    return {
      kind: 'review_loop',
      protocolVersion,
      lead: producers[0],
      producers,
      reviewers,
      advisors,
      members: [...members],
      maxReworks,
      legacyPauseAfterRework,
      diagnostics: [],
    };
  }

  // 兼容模式：不把只读成员静默升格为写者；仅安全投影明确可识别的历史成员，其余如实记录于 diagnostics
  const diagnostics = [];
  for (const m of conflicted) {
    if (producers.length === 0 && m.access === 'write' && m.role !== 'reviewer' && m.role !== 'advisor') {
      producers.push(m);
      diagnostics.push({ code: 'legacy_member_projected', memberId: m.id, toGroup: 'producers' });
      continue;
    }
    if (reviewers.length === 0 && m.access === 'read' && m.purpose === 'review' && m.role !== 'author' && m.role !== 'advisor') {
      reviewers.push(m);
      diagnostics.push({ code: 'legacy_member_projected', memberId: m.id, toGroup: 'reviewers' });
      continue;
    }
    diagnostics.push({ code: 'role_conflict', memberId: m.id });
  }
  if (producers.length === 0) diagnostics.push({ code: 'producers_missing' });
  if (reviewers.length === 0) diagnostics.push({ code: 'reviewers_missing' });

  return {
    kind: 'review_loop',
    protocolVersion,
    lead: producers[0] ?? null,
    producers,
    reviewers,
    advisors,
    members: [...members],
    maxReworks,
    legacyPauseAfterRework,
    diagnostics,
  };
}

/**
 * 校验并规范化 TurnContext 纯原语。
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

  const deliveryPostId = parseOptionalPostId(raw.deliveryPostId, 'turnContext.deliveryPostId');
  if (deliveryPostId !== undefined) out.deliveryPostId = deliveryPostId;

  const solicitPostId = parseOptionalPostId(raw.solicitPostId, 'turnContext.solicitPostId');
  if (solicitPostId !== undefined) out.solicitPostId = solicitPostId;

  const broadcastPostId = parseOptionalPostId(raw.broadcastPostId, 'turnContext.broadcastPostId');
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

  return out;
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

// 供上层与子模块检查 suggestedActions 枚举合法性（避免额外导入 primitives）
export { isSuggestedAction };

/**
 * 推导模板首轮允许继承 Case 级 `config.threadId` 的归属成员首轮上下文映射（单一真相源）：
 * - single：唯一成员；
 * - review_loop：仅 lead 作者（其余作者、顾问、评审者绝不共享同一外部线程）；
 * - salon：仅 sequential 模式第 1 席（blind_parallel 首轮各席独立建种，sequential 后续席位各自开新线程）；
 * - consult：非盲模式全部参与者（盲审模式全员隔离；双 Codex 非盲共享同一 threadId 由建案锁检阻断）。
 */
export function resolveCaseThreadOwnerFirstTurnMap(casePlan) {
  const map = new Map();
  if (!isPlainObject(casePlan)) return map;
  if (casePlan.kind === 'single' && casePlan.member) {
    map.set(casePlan.member.id, {
      runInput: { turnContext: { stage: 'single', round: 1 } },
      triggerPost: null,
    });
  } else if (casePlan.kind === 'review_loop' && casePlan.lead) {
    map.set(casePlan.lead.id, {
      runInput: { turnContext: { stage: 'implement', cycle: 0, round: 1 } },
      triggerPost: null,
    });
  } else if (casePlan.kind === 'salon' && !casePlan.blindFirst && casePlan.participants?.[0]) {
    const tc = { stage: 'salon_turn', round: 1 };
    map.set(casePlan.participants[0].id, {
      runInput: { phase: 'salon_turn', turnContext: tc },
      triggerPost: { kind: 'solicit', payload: { independentReview: false, phase: 'salon_turn', turnContext: tc } },
    });
  } else if (casePlan.kind === 'consult' && !casePlan.blind) {
    const tc = { stage: 'consult', round: 1 };
    const tp = { kind: 'solicit', payload: { independentReview: false, phase: 'consult', turnContext: tc } };
    for (const participant of casePlan.participants || []) {
      map.set(participant.id, {
        runInput: { phase: 'consult', turnContext: tc },
        triggerPost: tp,
      });
    }
  }
  return map;
}

/**
 * 判断指定成员是否拥有继承 Case 级 `config.threadId` 的归属权（建案、预留、派发三端单一真相源）。
 */
export function canMemberConsumeCaseThreadId(caseLike, memberId) {
  if (typeof memberId !== 'string' || !memberId.trim()) return false;
  if (!Array.isArray(caseLike?.members) || caseLike.members.length === 0) {
    return true;
  }
  const casePlan = compileCasePlan(caseLike, { strict: false });
  return resolveCaseThreadOwnerFirstTurnMap(casePlan).has(memberId.trim());
}
