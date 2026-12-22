// v4 Case 共享契约模块：零 node:* 依赖，定义模板默认额度、成员名册归一化、五动作校验与统一业务意图规范化。
import {
  CASE_ACCESS_LEVELS,
  CASE_ACTIONS,
  CASE_MEMBER_ROLES,
  CASE_PEER_MODES,
  CASE_PURPOSES,
  CASE_RESUME_NEXT,
  CASE_START_MODES,
  CASE_TEMPLATES,
  CASE_WORKSPACE_MODES,
  MEMORY_SCOPES,
  SALON_END_MODES,
  isPlainObject,
} from './primitives.mjs';
import {
  CONTROL_CHAR_RE,
  ContractError,
  ERROR_CODES,
  SOURCE_MODES,
  assertClosedObject,
  assignWorkspaceTarget,
  canonicalJson,
  deriveTitleFromPrompt,
  fail,
  normalizeRelPath,
  parseArray,
  parseBoundedText,
  parseDispatchInput,
  parseEnum,
  parseExternalRequestId,
  parseImagePath,
  parseIntRange,
  parseNonEmptyId,
} from './validation.mjs';
import {
  isSalonPeerSelector,
  isValidRegisteredDriver,
} from './workers.mjs';

export {
  CASE_ACCESS_LEVELS,
  CASE_ACTIONS,
  CASE_MEMBER_ROLES,
  CASE_PEER_MODES,
  CASE_PURPOSES,
  CASE_RESUME_NEXT,
  CASE_START_MODES,
  CASE_WORKSPACE_MODES,
};

export function truncateCompactText(text, maxChars) {
  const s = String(text ?? '').replace(/\0/g, '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function projectCompactRun(run) {
  return {
    runId: run.runId ?? run.id,
    caseId: run.caseId,
    segment: run.segment,
    memberId: run.memberId,
    adapter: run.adapter,
    purpose: run.purpose,
    access: run.access,
    status: run.status,
    reason: run.reason ?? null,
    activityText: run.activityText ? truncateCompactText(run.activityText, 120) : null,
    preview: run.preview ? truncateCompactText(run.preview, 180) : null,
    blindPending: run.blindPending === true,
    hidden: run.hidden === true,
    updatedAt: run.updatedAt,
    endedAt: run.endedAt ?? null,
  };
}

export function projectCompactCase(caseRecord) {
  return {
    caseId: caseRecord.id ?? caseRecord.caseId,
    template: caseRecord.template,
    projectId: caseRecord.projectId,
    projectRoot: caseRecord.projectRoot,
    title: caseRecord.title,
    state: caseRecord.state,
    reason: caseRecord.reason ?? null,
    revision: caseRecord.revision,
    segment: caseRecord.segment,
    waitId: caseRecord.waitId ?? `${caseRecord.id}.s${caseRecord.segment}`,
    remainingRuns: caseRecord.remainingRuns,
    blindReviewPending: caseRecord.blindReviewPending === true,
    blockingBlind: isPlainObject(caseRecord.blockingBlind)
      ? {
          blocked: caseRecord.blockingBlind.blocked === true,
          state: caseRecord.blockingBlind.state ?? null,
          solicitPostId: caseRecord.blockingBlind.solicitPostId ?? null,
        }
      : null,
    unresolvedRunIds: Array.isArray(caseRecord.unresolvedRunIds) ? [...caseRecord.unresolvedRunIds] : [],
    exit: isPlainObject(caseRecord.exit) ? caseRecord.exit : null,
    activeRunCount: Number.isSafeInteger(caseRecord.activeRunCount) ? caseRecord.activeRunCount : 0,
    conversationId: caseRecord.conversationId ?? null,
    createdAt: caseRecord.createdAt,
    updatedAt: caseRecord.updatedAt,
    closedAt: caseRecord.closedAt ?? null,
  };
}

export const CASE_TEMPLATE_DEFAULTS = Object.freeze({
  single: Object.freeze({
    template: 'single',
    maxRuns: 1,
    maxReworks: 0,
    startMode: 'sequential',
    independentReview: false,
    peerMode: 'end_turn',
    minMembers: 1,
    maxMembers: 1,
  }),
  consult: Object.freeze({
    template: 'consult',
    maxRuns: 8,
    maxReworks: 0,
    startMode: 'blind_parallel',
    independentReview: false,
    peerMode: 'inline',
    minMembers: 1,
    maxMembers: 8,
  }),
  review_loop: Object.freeze({
    template: 'review_loop',
    maxRuns: 12,
    maxReworks: 0,
    startMode: 'sequential',
    independentReview: true,
    peerMode: 'inline',
    minMembers: 2,
    maxMembers: 8,
  }),
  salon: Object.freeze({
    template: 'salon',
    maxRuns: 12,
    maxReworks: 0,
    startMode: 'blind_parallel',
    independentReview: false,
    peerMode: 'inline',
    minMembers: 2,
    maxMembers: 8,
  }),
});

export const MAX_CASE_BRIEF_LEN = 32_768;
export const MAX_CASE_MESSAGE_LEN = 16_384;
export const MAX_CASE_NOTE_LEN = 2_048;

const MEMBER_ALLOWED_KEYS = Object.freeze([
  'id',
  'alias',
  'profile',
  'workerId',
  'role',
  'purpose',
  'access',
  'adapter',
  'memoryScope',
  'inlinePeer',
  'canAsk',
  'canHandover',
  'sessionKey',
  'memoryKey',
]);

const parseRelPathArray = (value, label, opts) =>
  parseArray(value, label, (item, itemLabel) => normalizeRelPath(item, itemLabel), opts);

function parseRefIdOrPostId(value, label) {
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

/**
 * 返回 Case 模板默认额度与运行策略（未知模板抛出 INVALID_INPUT）。
 */
export function getCaseTemplateDefaults(template) {
  if (typeof template !== 'string' || !Object.hasOwn(CASE_TEMPLATE_DEFAULTS, template)) {
    fail(ERROR_CODES.INVALID_INPUT, `未知 Case 模板：${String(template)}`);
  }
  return CASE_TEMPLATE_DEFAULTS[template];
}

function defaultRoleForMember(template, index) {
  if (template === 'single') return 'worker';
  if (template === 'review_loop') return index === 0 ? 'author' : 'reviewer';
  if (template === 'salon') return 'peer';
  return 'advisor';
}

function defaultPurposeForMember(role, profile) {
  if (role === 'reviewer') return 'review';
  if (role === 'author') return 'implement';
  if (role === 'advisor' || role === 'peer' || role === 'expert') return 'research';
  return profile === 'gpt-expert' ? 'research' : 'implement';
}

function normalizePermissionList(rawPerm, { selfId, allMemberIds, defaultList, label }) {
  if (rawPerm === undefined) {
    return Object.freeze([...defaultList]);
  }
  if (rawPerm === false) {
    return Object.freeze([]);
  }
  if (rawPerm === true) {
    return Object.freeze(allMemberIds.filter((id) => id !== selfId));
  }
  if (!Array.isArray(rawPerm)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为布尔值或成员 ID 字符串数组。`);
  }
  const known = new Set(allMemberIds);
  const seen = new Set();
  const out = [];
  for (let i = 0; i < rawPerm.length; i += 1) {
    const targetId = parseNonEmptyId(rawPerm[i], `${label}[${i}]`, 64);
    if (targetId === selfId) {
      fail(ERROR_CODES.INVALID_INPUT, `${label} 不允许指向成员自身（${selfId}）。`);
    }
    if (!known.has(targetId)) {
      fail(ERROR_CODES.INVALID_INPUT, `${label} 引用了名册外成员：${targetId}`);
    }
    if (!seen.has(targetId)) {
      seen.add(targetId);
      out.push(targetId);
    }
  }
  return Object.freeze(out);
}

/**
 * 归一化 Case 成员名册（校验模板成员数区间、ID 唯一性、选择器及 canAsk/canHandover 授权白名单）。
 */
export function normalizeCaseMembers(rawMembers, { template = 'consult', independentReview = null } = {}) {
  const defaults = getCaseTemplateDefaults(template);
  if (!Array.isArray(rawMembers)) {
    fail(ERROR_CODES.INVALID_INPUT, 'case.members 必须为数组。');
  }
  if (rawMembers.length < defaults.minMembers || rawMembers.length > defaults.maxMembers) {
    fail(
      ERROR_CODES.INVALID_INPUT,
      `模板 ${template} 要求 members 数量在 ${defaults.minMembers}..${defaults.maxMembers} 之间（当前 ${rawMembers.length}）。`,
    );
  }

  const effectiveIndependentReview =
    typeof independentReview === 'boolean' ? independentReview : defaults.independentReview;

  const staged = [];
  const seenIdsLower = new Set();
  for (let i = 0; i < rawMembers.length; i += 1) {
    const item = rawMembers[i];
    const label = `case.members[${i}]`;
    assertClosedObject(item, MEMBER_ALLOWED_KEYS, label);

    const hasProfile = item.profile !== undefined;
    const hasWorkerId = item.workerId !== undefined;
    if (!hasProfile && !hasWorkerId) {
      fail(ERROR_CODES.INVALID_INPUT, `${label} 必须指定 profile 或 workerId。`);
    }
    const profileVal = hasProfile ? item.profile : item.workerId;
    const workerIdVal = hasWorkerId ? item.workerId : item.profile;
    if (typeof profileVal !== 'string' || !isSalonPeerSelector(profileVal)) {
      fail(ERROR_CODES.INVALID_INPUT, `${label}.profile 取值非法：${String(profileVal)}`);
    }
    if (typeof workerIdVal !== 'string' || !isSalonPeerSelector(workerIdVal)) {
      fail(ERROR_CODES.INVALID_INPUT, `${label}.workerId 取值非法：${String(workerIdVal)}`);
    }
    if (profileVal !== workerIdVal) {
      fail(ERROR_CODES.INVALID_INPUT, `${label}.profile（${profileVal}）与 workerId（${workerIdVal}）不一致。`);
    }

    let id;
    if (item.id !== undefined) {
      id = parseNonEmptyId(item.id, `${label}.id`, 64);
    } else if (template === 'single') {
      id = 'm1';
    } else {
      id = `m${i + 1}`;
    }
    const lowerId = id.toLowerCase();
    if (seenIdsLower.has(lowerId)) {
      fail(ERROR_CODES.INVALID_INPUT, `case.members 存在重复成员 ID（忽略大小写）：${id}`);
    }
    seenIdsLower.add(lowerId);

    const alias = item.alias !== undefined
      ? parseBoundedText(item.alias, `${label}.alias`, 1, 32)
      : id;
    if (CONTROL_CHAR_RE.test(alias)) {
      fail(ERROR_CODES.INVALID_INPUT, `${label}.alias 不能包含控制字符。`);
    }

    const role = item.role !== undefined
      ? parseEnum(item.role, CASE_MEMBER_ROLES, `${label}.role`)
      : defaultRoleForMember(template, i);
    const purpose = item.purpose !== undefined
      ? parseEnum(item.purpose, CASE_PURPOSES, `${label}.purpose`)
      : defaultPurposeForMember(role, profileVal);
    const access = item.access !== undefined
      ? parseEnum(item.access, CASE_ACCESS_LEVELS, `${label}.access`)
      : (purpose === 'implement' ? 'write' : 'read');

    let adapter = null;
    if (item.adapter !== undefined && item.adapter !== null) {
      if (!isValidRegisteredDriver(item.adapter)) {
        fail(ERROR_CODES.INVALID_INPUT, `${label}.adapter 非法：${String(item.adapter)}`);
      }
      adapter = item.adapter;
    }

    let memoryScope = null;
    if (item.memoryScope !== undefined && item.memoryScope !== null) {
      if (typeof item.memoryScope !== 'string' || !MEMORY_SCOPES.includes(item.memoryScope)) {
        fail(ERROR_CODES.INVALID_INPUT, `${label}.memoryScope 非法：${String(item.memoryScope)}`);
      }
      memoryScope = item.memoryScope;
    }

    let inlinePeer = template === 'single' ? false : null;
    if (item.inlinePeer !== undefined && item.inlinePeer !== null) {
      if (typeof item.inlinePeer !== 'boolean') {
        fail(ERROR_CODES.INVALID_INPUT, `${label}.inlinePeer 必须为布尔值。`);
      }
      inlinePeer = item.inlinePeer;
    }

    const sessionKey = item.sessionKey !== undefined && item.sessionKey !== null
      ? parseNonEmptyId(item.sessionKey, `${label}.sessionKey`, 256)
      : null;
    const memoryKey = item.memoryKey !== undefined && item.memoryKey !== null
      ? parseNonEmptyId(item.memoryKey, `${label}.memoryKey`, 256)
      : null;

    staged.push({
      id,
      alias,
      profile: profileVal,
      workerId: workerIdVal,
      role,
      purpose,
      access,
      adapter,
      memoryScope,
      inlinePeer,
      sessionKey,
      memoryKey,
      rawCanAsk: item.canAsk,
      rawCanHandover: item.canHandover,
      label,
    });
  }

  const allMemberIds = staged.map((m) => m.id);
  const members = staged.map((m) => {
    const defaultCanAsk =
      template === 'salon' && !effectiveIndependentReview
        ? allMemberIds.filter((id) => id !== m.id)
        : [];
    const canAsk = normalizePermissionList(m.rawCanAsk, {
      selfId: m.id,
      allMemberIds,
      defaultList: defaultCanAsk,
      label: `${m.label}.canAsk`,
    });
    const canHandover = normalizePermissionList(m.rawCanHandover, {
      selfId: m.id,
      allMemberIds,
      defaultList: [],
      label: `${m.label}.canHandover`,
    });
    return Object.freeze({
      id: m.id,
      alias: m.alias,
      profile: m.profile,
      workerId: m.workerId,
      role: m.role,
      purpose: m.purpose,
      access: m.access,
      adapter: m.adapter,
      memoryScope: m.memoryScope,
      inlinePeer: m.inlinePeer,
      canAsk,
      canHandover,
      ...(m.sessionKey ? { sessionKey: m.sessionKey } : {}),
      ...(m.memoryKey ? { memoryKey: m.memoryKey } : {}),
    });
  });

  return Object.freeze(members);
}

function parseCaseWorkspaceOption(rawWorkspace, topLevelScope = undefined) {
  let mode = 'direct';
  let workspaceId = undefined;
  let scope = undefined;

  if (rawWorkspace !== undefined) {
    assertClosedObject(rawWorkspace, ['mode', 'workspaceId', 'scope'], 'case.workspace');
    if (rawWorkspace.mode !== undefined) {
      mode = parseEnum(rawWorkspace.mode, CASE_WORKSPACE_MODES, 'case.workspace.mode');
    }
    if (rawWorkspace.workspaceId !== undefined) {
      workspaceId = parseNonEmptyId(rawWorkspace.workspaceId, 'case.workspace.workspaceId', 256);
    }
    if (rawWorkspace.scope !== undefined) {
      scope = parseRelPathArray(rawWorkspace.scope, 'case.workspace.scope', { min: 1, max: 32 });
    }
  }

  if (topLevelScope !== undefined) {
    const parsedTopScope = parseRelPathArray(topLevelScope, 'case.scope', { min: 1, max: 32 });
    if (scope !== undefined && canonicalJson(scope) !== canonicalJson(parsedTopScope)) {
      fail(ERROR_CODES.INVALID_INPUT, 'case.scope 与 case.workspace.scope 冲突。');
    }
    scope = parsedTopScope;
  }

  if (mode === 'reuse' && !workspaceId) {
    fail(ERROR_CODES.INVALID_INPUT, 'case.workspace.mode="reuse" 必须提供 workspaceId。');
  }
  if (mode !== 'reuse' && workspaceId !== undefined) {
    fail(ERROR_CODES.INVALID_INPUT, `case.workspace.mode="${mode}" 不能传入 workspaceId。`);
  }

  return Object.freeze({
    mode,
    ...(workspaceId ? { workspaceId } : {}),
    ...(scope ? { scope: Object.freeze(scope) } : {}),
  });
}

/**
 * 校验并规范化 case 五动作（start / pause / resume / close / release）输入。
 */
export function parseCaseInput(raw) {
  if (!isPlainObject(raw)) {
    fail(ERROR_CODES.INVALID_INPUT, 'case 入参必须是对象。');
  }
  const action = parseEnum(raw.action, CASE_ACTIONS, 'case.action');

  if (action === 'start') {
    assertClosedObject(
      raw,
      [
        'action',
        'requestId',
        'template',
        'brief',
        'members',
        'projectPath',
        'projectId',
        'title',
        'workspace',
        'maxRuns',
        'maxReworks',
        'startMode',
        'independentReview',
        'peerMode',
        'salonEnd',
        'maxRounds',
        'scope',
        'entryPaths',
        'sourceRunId',
        'sourceMode',
        'threadId',
        'ephemeral',
        'imagePaths',
      ],
      'case',
    );
    const template = parseEnum(raw.template, CASE_TEMPLATES, 'case.template');
    const defaults = getCaseTemplateDefaults(template);
    const brief = parseBoundedText(raw.brief, 'case.brief', 1, MAX_CASE_BRIEF_LEN);
    const independentReview = raw.independentReview === undefined
      ? defaults.independentReview
      : raw.independentReview;
    if (typeof independentReview !== 'boolean') {
      fail(ERROR_CODES.INVALID_INPUT, 'case.independentReview 必须为布尔值。');
    }
    const members = normalizeCaseMembers(raw.members, { template, independentReview });
    const workspace = parseCaseWorkspaceOption(raw.workspace, raw.scope);
    const maxRuns = raw.maxRuns === undefined
      ? defaults.maxRuns
      : parseIntRange(raw.maxRuns, 'case.maxRuns', 1, 64);
    const maxReworks = raw.maxReworks === undefined
      ? defaults.maxReworks
      : parseIntRange(raw.maxReworks, 'case.maxReworks', 0, 16);
    const startMode = raw.startMode === undefined
      ? defaults.startMode
      : parseEnum(raw.startMode, CASE_START_MODES, 'case.startMode');
    const peerMode = raw.peerMode === undefined
      ? defaults.peerMode
      : parseEnum(raw.peerMode, CASE_PEER_MODES, 'case.peerMode');

    const out = {
      action: 'start',
      requestId: parseExternalRequestId(raw.requestId, 'case.requestId'),
      template,
      brief,
      members,
      title: raw.title !== undefined
        ? parseBoundedText(raw.title, 'case.title', 1, 120)
        : deriveTitleFromPrompt(brief),
      workspace,
      maxRuns,
      maxReworks,
      startMode,
      independentReview,
      peerMode,
    };
    assignWorkspaceTarget(raw, out, 'case');

    if (raw.entryPaths !== undefined) {
      out.entryPaths = parseRelPathArray(raw.entryPaths, 'case.entryPaths', { min: 0, max: 16 });
    }
    if (raw.sourceRunId !== undefined) {
      out.sourceRunId = parseNonEmptyId(raw.sourceRunId, 'case.sourceRunId');
    }
    if (raw.sourceMode !== undefined) {
      if (raw.sourceRunId === undefined) {
        fail(ERROR_CODES.INVALID_INPUT, 'case.sourceMode 必须与 sourceRunId 同时传入。');
      }
      out.sourceMode = parseEnum(raw.sourceMode, SOURCE_MODES, 'case.sourceMode');
    }
    if (raw.threadId !== undefined) {
      out.threadId = parseNonEmptyId(raw.threadId, 'case.threadId', 128);
    }
    if (raw.ephemeral !== undefined) {
      if (typeof raw.ephemeral !== 'boolean') {
        fail(ERROR_CODES.INVALID_INPUT, 'case.ephemeral 必须为布尔值。');
      }
      if (raw.ephemeral === true && raw.threadId !== undefined) {
        fail(ERROR_CODES.INVALID_INPUT, 'case.ephemeral 与 threadId 互斥，不能同时指定。');
      }
      if (raw.ephemeral === true) {
        out.ephemeral = true;
      }
    }
    if (raw.imagePaths !== undefined) {
      if (!Array.isArray(raw.imagePaths) || raw.imagePaths.length > 4) {
        fail(ERROR_CODES.INVALID_INPUT, 'case.imagePaths 必须为 0..4 项数组。');
      }
      out.imagePaths = raw.imagePaths.map((p, idx) => parseImagePath(p, `case.imagePaths[${idx}]`));
    }
    if (raw.salonEnd !== undefined) {
      if (template !== 'salon') {
        fail(ERROR_CODES.INVALID_INPUT, 'case.salonEnd 仅适用于 template="salon"。');
      }
      out.salonEnd = parseEnum(raw.salonEnd, SALON_END_MODES, 'case.salonEnd');
    }
    if (raw.maxRounds !== undefined) {
      if (template !== 'salon') {
        fail(ERROR_CODES.INVALID_INPUT, 'case.maxRounds 仅适用于 template="salon"。');
      }
      out.maxRounds = parseIntRange(raw.maxRounds, 'case.maxRounds', 1, 32);
    }
    return out;
  }

  if (action === 'pause') {
    assertClosedObject(raw, ['action', 'requestId', 'caseId', 'expectedRevision', 'reason'], 'case');
    const out = {
      action: 'pause',
      requestId: parseExternalRequestId(raw.requestId, 'case.requestId'),
      caseId: parseNonEmptyId(raw.caseId, 'case.caseId'),
      expectedRevision: parseIntRange(raw.expectedRevision, 'case.expectedRevision', 1, Number.MAX_SAFE_INTEGER),
    };
    if (raw.reason !== undefined) {
      out.reason = parseBoundedText(raw.reason, 'case.reason', 0, MAX_CASE_NOTE_LEN);
    }
    return out;
  }

  if (action === 'resume') {
    assertClosedObject(
      raw,
      ['action', 'requestId', 'caseId', 'expectedRevision', 'message', 'next', 'extraRuns', 'targetMembers'],
      'case',
    );
    const out = {
      action: 'resume',
      requestId: parseExternalRequestId(raw.requestId, 'case.requestId'),
      caseId: parseNonEmptyId(raw.caseId, 'case.caseId'),
      expectedRevision: parseIntRange(raw.expectedRevision, 'case.expectedRevision', 1, Number.MAX_SAFE_INTEGER),
      extraRuns: raw.extraRuns === undefined ? 0 : parseIntRange(raw.extraRuns, 'case.extraRuns', 0, 32),
    };
    if (raw.next !== undefined) {
      out.next = parseEnum(raw.next, CASE_RESUME_NEXT, 'case.next');
    }
    if (raw.message !== undefined) {
      out.message = parseBoundedText(raw.message, 'case.message', 1, MAX_CASE_MESSAGE_LEN);
    }
    if (raw.targetMembers !== undefined) {
      if (!Array.isArray(raw.targetMembers) || raw.targetMembers.length === 0 || raw.targetMembers.length > 8) {
        fail(ERROR_CODES.INVALID_INPUT, 'case.targetMembers 必须为 1..8 项成员 ID 数组。');
      }
      const seen = new Set();
      const targets = [];
      for (let i = 0; i < raw.targetMembers.length; i += 1) {
        const id = parseNonEmptyId(raw.targetMembers[i], `case.targetMembers[${i}]`, 64);
        if (!seen.has(id)) {
          seen.add(id);
          targets.push(id);
        }
      }
      out.targetMembers = targets;
    }
    return out;
  }

  if (action === 'close') {
    assertClosedObject(
      raw,
      ['action', 'requestId', 'caseId', 'expectedRevision', 'summary', 'acceptVersion', 'reviewId'],
      'case',
    );
    const out = {
      action: 'close',
      requestId: parseExternalRequestId(raw.requestId, 'case.requestId'),
      caseId: parseNonEmptyId(raw.caseId, 'case.caseId'),
      expectedRevision: parseIntRange(raw.expectedRevision, 'case.expectedRevision', 1, Number.MAX_SAFE_INTEGER),
    };
    if (raw.summary !== undefined) {
      out.summary = parseBoundedText(raw.summary, 'case.summary', 0, MAX_CASE_NOTE_LEN);
    }
    if (raw.acceptVersion !== undefined) {
      out.acceptVersion = parseRefIdOrPostId(raw.acceptVersion, 'case.acceptVersion');
    }
    if (raw.reviewId !== undefined) {
      out.reviewId = parseRefIdOrPostId(raw.reviewId, 'case.reviewId');
    }
    return out;
  }

  if (action === 'release') {
    assertClosedObject(
      raw,
      ['action', 'requestId', 'caseId', 'expectedRevision', 'runId', 'workspaceId', 'confirmedStopped', 'note'],
      'case',
    );
    const out = {
      action: 'release',
      requestId: parseExternalRequestId(raw.requestId, 'case.requestId'),
      caseId: parseNonEmptyId(raw.caseId, 'case.caseId'),
      expectedRevision: parseIntRange(raw.expectedRevision, 'case.expectedRevision', 1, Number.MAX_SAFE_INTEGER),
      runId: parseNonEmptyId(raw.runId, 'case.runId'),
    };
    if (raw.workspaceId !== undefined) {
      out.workspaceId = parseNonEmptyId(raw.workspaceId, 'case.workspaceId');
    }
    if (raw.confirmedStopped !== undefined) {
      if (typeof raw.confirmedStopped !== 'boolean') {
        fail(ERROR_CODES.INVALID_INPUT, 'case.confirmedStopped 必须为布尔值。');
      }
      out.confirmedStopped = raw.confirmedStopped;
    }
    if (raw.note !== undefined) {
      out.note = parseBoundedText(raw.note, 'case.note', 0, MAX_CASE_NOTE_LEN);
    }
    return out;
  }

  fail(ERROR_CODES.UNSUPPORTED, `不支持的 Case 动作：${String(action)}`);
}

/**
 * 将 dispatch 入参归一化为等价的 case.start(template='single', maxRuns=1) 业务对象。
 * 复用 validation.mjs:parseDispatchInput 避免重复校验，供 Store 统一建案与跨入口幂等比对。
 */
export function normalizeDispatchToCaseStart(rawDispatch, options = undefined) {
  const parsed = parseDispatchInput(rawDispatch, {
    strictRouting: false,
    ...(options?.registry ? { registry: options.registry } : {}),
  });
  const profile = parsed.profile ?? 'gpt-expert';
  const out = {
    action: 'start',
    requestId: parsed.requestId,
    template: 'single',
    brief: parsed.prompt,
    members: normalizeCaseMembers(
      [
        {
          id: 'm1',
          alias: 'm1',
          profile,
          role: 'worker',
          purpose: parsed.purpose,
          access: parsed.purpose === 'implement' ? 'write' : 'read',
          inlinePeer: false,
        },
      ],
      { template: 'single', independentReview: false },
    ),
    title: parsed.title,
    workspace: Object.freeze({
      mode: parsed.isolation ?? 'direct',
      ...(parsed.scope ? { scope: Object.freeze(parsed.scope) } : {}),
    }),
    maxRuns: 1,
    maxReworks: 0,
    startMode: 'sequential',
    independentReview: false,
    peerMode: 'end_turn',
  };
  if (parsed.projectId !== undefined) out.projectId = parsed.projectId;
  if (parsed.projectPath !== undefined) out.projectPath = parsed.projectPath;
  if (parsed.sourceRunId !== undefined) out.sourceRunId = parsed.sourceRunId;
  if (parsed.sourceMode !== undefined) out.sourceMode = parsed.sourceMode;
  if (parsed.threadId !== undefined) out.threadId = parsed.threadId;
  if (parsed.ephemeral === true) out.ephemeral = true;
  if (parsed.imagePaths !== undefined) out.imagePaths = parsed.imagePaths;
  return out;
}

const STRIP_DISPLAY_AND_ACTOR_KEYS = Object.freeze([
  'actor',
  'actorSubject',
  'conversationId',
  'wait',
  'waitMs',
  'waitTimeoutMs',
  'timeoutMs',
  'maxWaitMs',
  'waitSeconds',
  'pollIntervalMs',
  'projection',
  'display',
  'displayOptions',
  'ui',
  'openBoard',
  'includeWorkers',
  'includeActivity',
]);

function stripTransientKeys(obj) {
  const copy = { ...obj };
  for (const key of STRIP_DISPLAY_AND_ACTOR_KEYS) {
    delete copy[key];
  }
  return copy;
}

function normalizeMemberForIntent(member, template) {
  return {
    ...(template === 'single' ? {} : { id: member.id }),
    workerId: member.workerId,
    role: member.role,
    purpose: member.purpose,
    access: member.access,
    adapter: member.adapter ?? null,
    memoryScope: member.memoryScope ?? null,
    inlinePeer:
      template === 'single'
        ? member.inlinePeer === true
        : (typeof member.inlinePeer === 'boolean' ? member.inlinePeer : null),
    canAsk: [...(member.canAsk ?? [])].sort(),
    canHandover: [...(member.canHandover ?? [])].sort(),
    ...(member.sessionKey ? { sessionKey: member.sessionKey } : {}),
    ...(member.memoryKey ? { memoryKey: member.memoryKey } : {}),
  };
}

/**
 * 构建用于幂等重放比对的规范化业务意图对象与确定性 canonicalJson 字符串。
 * 统一 dispatch 与 case.start(single)，并彻底剥离 actor / conversationId / 等待时长 / 展示选项 / 原始目标路径。
 */
export function buildCanonicalIntentForIdempotency(rawInput, { kind = null, registry = null } = {}) {
  if (!isPlainObject(rawInput)) {
    fail(ERROR_CODES.INVALID_INPUT, '幂等意图输入必须是对象。');
  }
  const cleaned = stripTransientKeys(rawInput);

  let normalized;
  const inferredKind =
    kind ??
    (cleaned.action !== undefined
      ? 'case'
      : cleaned.prompt !== undefined
        ? 'dispatch'
        : 'case');

  if (inferredKind === 'dispatch') {
    normalized = normalizeDispatchToCaseStart(cleaned, registry ? { registry } : undefined);
  } else {
    normalized = parseCaseInput(cleaned);
  }

  let intent;
  if (normalized.action === 'start') {
    const ws = normalized.workspace ?? { mode: 'direct' };
    intent = {
      action: 'start',
      requestId: normalized.requestId,
      template: normalized.template,
      brief: normalized.brief,
      members: normalized.members.map((m) => normalizeMemberForIntent(m, normalized.template)),
      workspace: {
        mode: ws.mode,
        ...(ws.workspaceId ? { workspaceId: ws.workspaceId } : {}),
        ...(ws.scope ? { scope: [...ws.scope] } : {}),
      },
      maxRuns: normalized.maxRuns,
      maxReworks: normalized.maxReworks,
      startMode: normalized.startMode,
      independentReview: normalized.independentReview,
      peerMode: normalized.peerMode,
      ...(normalized.salonEnd !== undefined ? { salonEnd: normalized.salonEnd } : {}),
      ...(normalized.maxRounds !== undefined ? { maxRounds: normalized.maxRounds } : {}),
      ...(normalized.entryPaths ? { entryPaths: [...normalized.entryPaths] } : {}),
      ...(normalized.sourceRunId ? { sourceRunId: normalized.sourceRunId } : {}),
      ...(normalized.sourceMode ? { sourceMode: normalized.sourceMode } : {}),
      ...(normalized.threadId ? { threadId: normalized.threadId } : {}),
      ...(normalized.ephemeral === true ? { ephemeral: true } : {}),
      ...(normalized.imagePaths ? { imagePaths: [...normalized.imagePaths] } : {}),
    };
  } else if (normalized.action === 'pause') {
    intent = {
      action: 'pause',
      requestId: normalized.requestId,
      caseId: normalized.caseId,
      expectedRevision: normalized.expectedRevision,
      ...(normalized.reason !== undefined ? { reason: normalized.reason } : {}),
    };
  } else if (normalized.action === 'resume') {
    intent = {
      action: 'resume',
      requestId: normalized.requestId,
      caseId: normalized.caseId,
      expectedRevision: normalized.expectedRevision,
      ...(normalized.next !== undefined ? { next: normalized.next } : {}),
      extraRuns: normalized.extraRuns,
      ...(normalized.message !== undefined ? { message: normalized.message } : {}),
      ...(normalized.targetMembers ? { targetMembers: [...normalized.targetMembers] } : {}),
    };
  } else if (normalized.action === 'close') {
    intent = {
      action: 'close',
      requestId: normalized.requestId,
      caseId: normalized.caseId,
      expectedRevision: normalized.expectedRevision,
      ...(normalized.summary !== undefined ? { summary: normalized.summary } : {}),
      ...(normalized.acceptVersion !== undefined ? { acceptVersion: normalized.acceptVersion } : {}),
      ...(normalized.reviewId !== undefined ? { reviewId: normalized.reviewId } : {}),
    };
  } else {
    intent = {
      action: 'release',
      requestId: normalized.requestId,
      caseId: normalized.caseId,
      expectedRevision: normalized.expectedRevision,
      runId: normalized.runId,
      ...(normalized.workspaceId !== undefined ? { workspaceId: normalized.workspaceId } : {}),
      ...(normalized.confirmedStopped !== undefined ? { confirmedStopped: normalized.confirmedStopped } : {}),
      ...(normalized.note !== undefined ? { note: normalized.note } : {}),
    };
  }

  return {
    normalized,
    intent,
    canonical: canonicalJson(intent),
  };
}
