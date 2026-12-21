// 共享契约与纯校验模块：零 Node 内置依赖，供服务端、Store 与 MCP 共用（看板常量已下沉至 primitives.mjs）。
import {
  ACTIVE_RUN_STATUSES,
  CASE_ACCESS_LEVELS,
  CASE_ACTIONS,
  CASE_MEMBER_ROLES,
  CASE_PEER_MODES,
  CASE_PURPOSES,
  CASE_RESUME_NEXT,
  CASE_START_MODES,
  CASE_STATES,
  CASE_TEMPLATES,
  CASE_WORKSPACE_MODES,
  MEMORY_SCOPES,
  OVERSEER_VERSION,
  SALON_END_MODES,
  TERMINAL_RUN_STATUSES,
  isPlainObject,
} from './primitives.mjs';
import {
  CONTROL_CHAR_RE,
  ContractError,
  ERROR_CODES,
  INTERNAL_SALON_REQUEST_PREFIX_RE,
  ISOLATIONS,
  MAX_PROMPT_LEN,
  SOURCE_MODES,
  assertClosedObject,
  assignWorkspaceTarget,
  canonicalJson,
  deriveTitleFromPrompt,
  extractContractErrorDetails,
  fail,
  normalizeRelPath,
  parseBoundedText,
  parseDispatchInput,
  parseEnum,
  parseExternalRequestId,
  parseIntRange,
  parseNonEmptyId,
  parseProjectPathInput,
  resolveRoutingSyntax,
} from './validation.mjs';
import {
  MAX_CASE_BRIEF_LEN,
  MAX_CASE_MESSAGE_LEN,
  MAX_CASE_NOTE_LEN,
  buildCanonicalIntentForIdempotency,
  normalizeDispatchToCaseStart,
  parseCaseInput,
} from './case.mjs';
import {
  ACP_WORKER_SELECTOR_RE,
  DEFAULT_WORKERS_BY_ID,
  REGISTERED_DRIVERS,
  SALON_PEER_PROFILE_RE,
} from './workers.mjs';
import {
  ADVISORY_CODES,
  buildWaitInputSchema,
  buildWaitResultSchemaForTool,
  buildWaitToolDefs,
} from './wait-schema.mjs';
import { buildBaseToolDefs } from './tool-defs.mjs';
import {
  DEFAULT_WORKTREE_CAPACITY,
  WORKTREE_COVERAGE,
  WORKTREE_OTHER_KINDS,
  WORKTREE_PROTECTION_REASONS,
  WORKTREE_RETENTION_ITEM_GROUPS,
  WORKTREE_STATES,
} from './worktree-retention.mjs';

export {
  ACTIVE_RUN_STATUSES,
  ADVISORY_CODES,
  CASE_ACTIONS,
  CASE_PEER_MODES,
  CASE_RESUME_NEXT,
  CASE_START_MODES,
  CASE_STATES,
  CASE_TEMPLATES,
  CASE_WORKSPACE_MODES,
  ContractError,
  DEFAULT_WORKTREE_CAPACITY,
  ERROR_CODES,
  INTERNAL_SALON_REQUEST_PREFIX_RE,
  ISOLATIONS,
  OVERSEER_VERSION,
  SOURCE_MODES,
  WORKTREE_COVERAGE,
  WORKTREE_OTHER_KINDS,
  WORKTREE_PROTECTION_REASONS,
  WORKTREE_RETENTION_ITEM_GROUPS,
  WORKTREE_STATES,
  buildCanonicalIntentForIdempotency,
  canonicalJson,
  deriveTitleFromPrompt,
  extractContractErrorDetails,
  normalizeDispatchToCaseStart,
  normalizeRelPath,
  parseCaseInput,
};

export const ACTIVE_CASE_STATES = Object.freeze(['running']);
export const TERMINAL_CASE_STATES = Object.freeze(['closed']);

export const BOARD_URI = 'ui://agy-overseer/board.html';

export const IPC_MAJOR = 4;

export const IPC_FEATURES = Object.freeze([
  'workspace_v4',
  'cases_v1',
  'case_expected_revision',
  'workers_hot_reload',
  'atomic_drain',
]);

export const RUN_STATUSES = Object.freeze([
  ...ACTIVE_RUN_STATUSES,
  ...TERMINAL_RUN_STATUSES,
]);

export { ACP_WORKER_SELECTOR_RE, SALON_PEER_PROFILE_RE, TERMINAL_RUN_STATUSES };

export const ADAPTERS = REGISTERED_DRIVERS;

export const OPS = Object.freeze([
  'open_board',
  'dispatch',
  'case',
  'query',
  'board_list',
  'board_detail',
  'stop',
  'open_scene',
]);

export const READ_OPS = Object.freeze([
  'open_board',
  'query',
  'board_list',
  'board_detail',
]);

export const WRITE_OPS = Object.freeze([
  'dispatch',
  'case',
  'stop',
  'open_scene',
]);

const BOARD_STATUSES = Object.freeze([...new Set([...RUN_STATUSES, ...CASE_STATES])]);

const ARTIFACT_KINDS = Object.freeze([
  'report',
  'diff',
]);

export const PROJECTIONS = Object.freeze([
  'compact',
  'full',
]);

export const NEXT_HINTS = Object.freeze([
  'refresh',
  'lookup',
  'open_scene',
  'none',
]);

const KNOWN_PUBLIC_ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
  'AbortError',
  'DOMException',
  'AssertionError',
  'SystemError',
  'ContractError',
]);

const KNOWN_PUBLIC_ERROR_CODES = new Set([
  ...Object.values(ERROR_CODES),
  'INTERNAL_ERROR',
  'UNAUTHORIZED',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EEXIST',
  'EBUSY',
  'EISDIR',
  'ENOTDIR',
  'EINVAL',
  'EPIPE',
  'ECONNRESET',
  'ECONNREFUSED',
  'EADDRINUSE',
  'ETIMEDOUT',
  'EMFILE',
  'ENOSPC',
  'EROFS',
  'ESRCH',
  'EIO',
  'EOF',
  'ERR_SQLITE_ERROR',
  'SQLITE_ERROR',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_CORRUPT',
  'SQLITE_READONLY',
  'SQLITE_FULL',
  'SQLITE_CANTOPEN',
  'SQLITE_CONSTRAINT',
  'SQLITE_IOERR',
  'SQLITE_MISMATCH',
  'ERR_STREAM_DESTROYED',
  'ERR_INVALID_ARG_TYPE',
  'ERR_INVALID_STATE',
  'ERR_IPC_CHANNEL_CLOSED',
  'ERR_ABORTED',
]);

/**
 * 脱敏日志错误类型：仅输出已知公开标准错误类型，未知值统一用固定占位 UnknownError。
 */
export function sanitizePublicErrorType(name) {
  if (typeof name !== 'string' || name.length === 0) return 'Error';
  return KNOWN_PUBLIC_ERROR_TYPES.has(name) ? name : 'UnknownError';
}

/**
 * 脱敏日志错误码：仅输出已知公开契约/系统/SQLite 错误码枚举，缺省输出 NONE，未知值统一用固定占位 UNKNOWN。
 */
export function sanitizePublicErrorCode(code) {
  if (code === undefined || code === null || code === '') return 'NONE';
  if (typeof code !== 'string') return 'UNKNOWN';
  return KNOWN_PUBLIC_ERROR_CODES.has(code) ? code : 'UNKNOWN';
}

const MAX_ARTIFACT_SLICE_BYTES = 64 * 1024;
const MODEL_DEFAULT_ARTIFACT_SLICE_BYTES = 4 * 1024;
const BOARD_DEFAULT_ARTIFACT_SLICE_BYTES = 24 * 1024;
const MODEL_DEFAULT_LIST_LIMIT_COMPACT = 12;
const DEFAULT_LIST_LIMIT_FULL = 30;

/**
 * 判断运行对象是否为临时模式（ephemeral）Codex GPT 运行（仅绑定显式 false 时覆盖入参 true）。
 */
export function isEphemeralRun(run, parsedInput = undefined, parsedBinding = undefined) {
  if (!run || run.adapter !== 'codex-gpt') return false;
  const binding = parsedBinding !== undefined ? parsedBinding : run.binding;
  if (binding?.ephemeral === false) return false;
  if (binding?.ephemeral === true) return true;
  const input = parsedInput !== undefined ? parsedInput : run.input;
  return input?.ephemeral === true;
}

function defaultSpecForBuiltinWorker(workerId) {
  const def = Object.hasOwn(DEFAULT_WORKERS_BY_ID, workerId) ? DEFAULT_WORKERS_BY_ID[workerId] : null;
  if (!def) return null;
  return {
    adapter: def.adapter,
    profile: def.id,
    workerId: def.id,
    label: def.label,
    role: def.role,
    access: def.access,
    model: def.model,
    thoughtLevel: def.effort,
    mode: def.mode,
  };
}

/**
 * 解析执行档位（仅在历史 allowLegacy=true 或内置默认/显式传入 registry 时返回具体模型/强度）。
 * 若新派发涉及 custom-* 且未提供 registry，则拒绝静默猜测，抛出 INVALID_INPUT。
 */
export function resolveExecutionProfile(input, options = undefined) {
  const allowLegacy = Boolean(options?.allowLegacy);
  const registry = options?.registry ?? null;
  const routing = resolveRoutingSyntax(input, { allowLegacy, registry });

  if (routing.execution) {
    return { ...routing.execution };
  }

  if (registry?.byId && Object.hasOwn(registry.byId, routing.profile)) {
    const worker = registry.byId[routing.profile];
    return {
      adapter: worker.adapter,
      profile: worker.id,
      workerId: worker.id,
      label: worker.label,
      role: worker.role,
      access: worker.access,
      model: worker.model ?? null,
      thoughtLevel: worker.effort ?? null,
      mode: worker.mode ?? null,
    };
  }

  const builtin = defaultSpecForBuiltinWorker(routing.profile);
  if (builtin) {
    return builtin;
  }

  fail(ERROR_CODES.INVALID_INPUT, `无法解析自定义 Worker（未提供生效注册表或未定义）：${routing.profile}`);
}

/**
 * 解析规范化存储输入对应的隔离模式：
 * - GPT 返回 null；
 * - ACP 若显式包含 isolation 字段则严格校验枚举（非法值直接抛 INVALID_INPUT，绝不静默降级）；
 * - 仅真正缺失 isolation 的历史记录按 purpose === 'implement' ? 'worktree' : 'direct' 推导。
 */
export function resolveStoredIsolation(input) {
  const { purpose, adapter } = resolveRoutingSyntax(input, { allowLegacy: true });
  if (adapter === 'codex-gpt') {
    return null;
  }
  if (input.isolation !== undefined) {
    return parseEnum(input.isolation, ISOLATIONS, 'isolation');
  }
  return purpose === 'implement' ? 'worktree' : 'direct';
}

/**
 * 从运行对象解析隔离模式（供现场打开与兜底逻辑使用）：
 * - codex-gpt 返回 null；
 * - 优先使用显式含 isolation 或合法 purpose 的 run.input；
 * - 仅当 run.input 不可用且顶层显式含 isolation 或合法历史 purpose 时构造路由；
 * - 缺少可信路由信息（含仅有 profile 的顶层对象）的 ACP 调用一律保守返回 'worktree'。
 */
export function resolveRunIsolation(run) {
  if (run?.adapter === 'codex-gpt') {
    return null;
  }
  const wsIso = run?.binding?.workspace?.effectiveIsolation;
  if (wsIso === 'direct' || wsIso === 'worktree') {
    return wsIso;
  }
  const hasReliableRouting = (obj) =>
    isPlainObject(obj) &&
    (obj.isolation !== undefined || (typeof obj.purpose === 'string' && CASE_PURPOSES.includes(obj.purpose)));

  const fallbackForAgyNull = (obj) => {
    if (run?.adapter !== 'agy-acp') return null;
    if (obj?.isolation === 'worktree') return 'worktree';
    if (obj?.isolation === 'direct') return 'direct';
    if (obj?.purpose === 'research') return 'direct';
    return 'worktree';
  };

  if (hasReliableRouting(run?.input)) {
    try {
      const iso = resolveStoredIsolation(run.input);
      if (iso !== null) return iso;
      return fallbackForAgyNull(run.input);
    } catch {
      return 'worktree';
    }
  }

  if (hasReliableRouting(run)) {
    const topInput = {};
    if (run.purpose !== undefined) topInput.purpose = run.purpose;
    if (run.profile !== undefined) topInput.profile = run.profile;
    if (run.isolation !== undefined) topInput.isolation = run.isolation;
    if (topInput.purpose === undefined && topInput.profile === undefined) {
      topInput.purpose = 'implement';
    }
    try {
      const iso = resolveStoredIsolation(topInput);
      if (iso !== null) return iso;
      return fallbackForAgyNull(topInput);
    } catch {
      return 'worktree';
    }
  }

  return 'worktree';
}

/**
 * 错误响应回显 requestId 清洗：过滤超长、空白/控制字符及外部写操作的内部保留前缀 salon.。
 */
export function sanitizeEchoRequestId(raw, op = null) {
  if (typeof raw !== 'string') return undefined;
  if (raw.length === 0 || raw.length > 256) return undefined;
  if (/[\x00-\x1f\x7f\s]/.test(raw)) return undefined;
  if ((op === 'dispatch' || op === 'case' || op === 'stop') && INTERNAL_SALON_REQUEST_PREFIX_RE.test(raw)) {
    return undefined;
  }
  return raw;
}

/**
 * 从自由 Markdown/纯文本回复中诚实截取首个有意义自然段作为预览（绝不做语义推断）。
 */
export function extractTextPreview(rawText, maxLen = 180) {
  const text = String(rawText || '').replace(/\0/g, '').trim();
  if (!text) return '';

  const lines = text.split(/\r?\n/);
  const picked = [];
  let inCodeFence = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('```') || line.startsWith('~~~')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    if (!line) {
      if (picked.length > 0) break;
      continue;
    }
    if (/^[-*_]{3,}$/.test(line)) continue;
    if (/^\|[\s:|-]+\|$/.test(line)) continue;

    const cleaned = line
      .replace(/^#+\s*/, '')
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) continue;

    picked.push(cleaned);
    if (picked.join(' ').length >= maxLen) break;
  }

  const joined = (picked.length > 0 ? picked.join(' ') : text.replace(/\s+/g, ' ')).trim();
  return joined.length > maxLen ? `${joined.slice(0, Math.max(1, maxLen - 1))}…` : joined;
}

const ADVISORY_CODE_SET = new Set(ADVISORY_CODES);

/**
 * 按固定 code 白名单重建软告警条目，仅保留 { code, projectIds }（剥离一切额外/嵌套字段）。
 */
export function sanitizeAdvisoryItem(raw, allowedProjectIds = null) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.code !== 'string' || !ADVISORY_CODE_SET.has(raw.code)) return null;
  if (!Array.isArray(raw.projectIds)) return null;
  const allowed = allowedProjectIds instanceof Set
    ? allowedProjectIds
    : Array.isArray(allowedProjectIds)
      ? new Set(allowedProjectIds)
      : null;
  const projectIds = [
    ...new Set(
      raw.projectIds.filter(
        (id) =>
          typeof id === 'string' &&
          id.trim().length > 0 &&
          id === id.trim() &&
          id.length <= 128 &&
          !CONTROL_CHAR_RE.test(id) &&
          (allowed === null || allowed.has(id)),
      ),
    ),
  ].sort();
  if (projectIds.length === 0) return null;
  return { code: raw.code, projectIds };
}

function parseListFilter(
  raw,
  label,
  {
    allowScope = false,
    allowConversationId = false,
    allowAdapter = true,
    allowThreadId = false,
    allowState = false,
    allowTemplate = false,
    allowStatus = true,
    allowCasesCursor = false,
    allowedStatuses = RUN_STATUSES,
    defaultLimit = DEFAULT_LIST_LIMIT_FULL,
  } = {},
) {
  const allowed = ['projectId', 'projectPath', 'cursor', 'limit'];
  if (allowCasesCursor) allowed.push('casesCursor');
  if (allowStatus) allowed.push('status');
  if (allowState) allowed.push('state');
  if (allowTemplate) allowed.push('template');
  if (allowAdapter) allowed.push('adapter');
  if (allowThreadId) allowed.push('threadId');
  if (allowScope) allowed.push('scope');
  if (allowConversationId) allowed.push('conversationId');
  assertClosedObject(raw, allowed, label);

  const out = {};
  if (allowScope && raw.scope !== undefined) {
    out.scope = parseEnum(raw.scope, ['conversation', 'all'], `${label}.scope`);
  }
  if (allowConversationId && raw.conversationId !== undefined) {
    out.conversationId = parseNonEmptyId(raw.conversationId, `${label}.conversationId`, 128);
  }
  assignWorkspaceTarget(raw, out, label);
  if (allowAdapter && raw.adapter !== undefined) {
    out.adapter = parseEnum(raw.adapter, ADAPTERS, `${label}.adapter`);
  }
  if (allowThreadId && raw.threadId !== undefined) {
    out.threadId = parseNonEmptyId(raw.threadId, `${label}.threadId`, 128);
  }
  if (allowStatus && raw.status !== undefined) {
    out.status = parseEnum(raw.status, allowedStatuses, `${label}.status`);
  }
  if (allowState && raw.state !== undefined) {
    out.state = parseEnum(raw.state, CASE_STATES, `${label}.state`);
  }
  if (allowTemplate && raw.template !== undefined) {
    out.template = parseEnum(raw.template, CASE_TEMPLATES, `${label}.template`);
  }
  if (raw.cursor !== undefined) {
    out.cursor = parseBoundedText(raw.cursor, `${label}.cursor`, 1, 512);
  }
  if (allowCasesCursor && raw.casesCursor !== undefined) {
    out.casesCursor = parseBoundedText(raw.casesCursor, `${label}.casesCursor`, 1, 512);
  }
  out.limit = raw.limit === undefined ? defaultLimit : parseIntRange(raw.limit, `${label}.limit`, 1, 50);
  return out;
}

function parseQueryInput(raw) {
  if (!isPlainObject(raw)) {
    fail(ERROR_CODES.INVALID_INPUT, 'query 入参必须是对象。');
  }
  const view = parseEnum(
    raw.view,
    ['list', 'detail', 'status', 'artifact', 'request', 'projects', 'reconcile', 'case_status', 'case_detail', 'case_list'],
    'query.view',
  );
  if (view === 'list') {
    const { view: _v, projection: rawProjection, ...rest } = raw;
    const projection =
      rawProjection === undefined ? 'compact' : parseEnum(rawProjection, PROJECTIONS, 'query.projection');
    const defaultLimit =
      projection === 'compact' ? MODEL_DEFAULT_LIST_LIMIT_COMPACT : DEFAULT_LIST_LIMIT_FULL;
    return {
      view,
      projection,
      ...parseListFilter(rest, 'query', { allowConversationId: true, allowThreadId: true, defaultLimit }),
    };
  }
  if (view === 'detail') {
    assertClosedObject(raw, ['view', 'runId', 'projection'], 'query');
    const projection =
      raw.projection === undefined ? 'compact' : parseEnum(raw.projection, PROJECTIONS, 'query.projection');
    return { view, runId: parseNonEmptyId(raw.runId, 'query.runId'), projection };
  }
  if (view === 'status') {
    assertClosedObject(raw, ['view', 'runId'], 'query');
    return { view, runId: parseNonEmptyId(raw.runId, 'query.runId') };
  }
  if (view === 'artifact') {
    const hasRunId = Object.hasOwn(raw, 'runId');
    const hasPostId = Object.hasOwn(raw, 'postId');
    if (hasRunId === hasPostId) {
      fail(ERROR_CODES.INVALID_INPUT, 'query.artifact 必须且仅能指定 runId 或 postId 其一。');
    }
    if (hasPostId) {
      assertClosedObject(raw, ['view', 'postId', 'kind', 'offset', 'limit'], 'query');
      return {
        view,
        postId: parseIntRange(raw.postId, 'query.postId', 1, Number.MAX_SAFE_INTEGER),
        kind: parseEnum(raw.kind, ARTIFACT_KINDS, 'query.kind'),
        offset: raw.offset === undefined ? 0 : parseIntRange(raw.offset, 'query.offset', 0, Number.MAX_SAFE_INTEGER),
        limit:
          raw.limit === undefined
            ? MODEL_DEFAULT_ARTIFACT_SLICE_BYTES
            : parseIntRange(raw.limit, 'query.limit', 4, MAX_ARTIFACT_SLICE_BYTES),
      };
    }
    assertClosedObject(raw, ['view', 'runId', 'kind', 'offset', 'limit'], 'query');
    return {
      view,
      runId: parseNonEmptyId(raw.runId, 'query.runId'),
      kind: parseEnum(raw.kind, ARTIFACT_KINDS, 'query.kind'),
      offset: raw.offset === undefined ? 0 : parseIntRange(raw.offset, 'query.offset', 0, Number.MAX_SAFE_INTEGER),
      limit:
        raw.limit === undefined
          ? MODEL_DEFAULT_ARTIFACT_SLICE_BYTES
          : parseIntRange(raw.limit, 'query.limit', 4, MAX_ARTIFACT_SLICE_BYTES),
    };
  }
  if (view === 'request') {
    assertClosedObject(raw, ['view', 'requestId'], 'query');
    return { view, requestId: parseNonEmptyId(raw.requestId, 'query.requestId') };
  }
  if (view === 'projects') {
    assertClosedObject(raw, ['view', 'includeActivity', 'includeWorkers', 'projectPath'], 'query');
    const out = { view };
    if (raw.projectPath !== undefined) {
      out.projectPath = parseProjectPathInput(raw.projectPath, 'query.projectPath');
    }
    if (raw.includeActivity !== undefined) {
      if (typeof raw.includeActivity !== 'boolean') {
        fail(ERROR_CODES.INVALID_INPUT, 'query.includeActivity 必须为布尔值。');
      }
      if (raw.includeActivity === true) {
        out.includeActivity = true;
      }
    }
    if (raw.includeWorkers !== undefined) {
      if (typeof raw.includeWorkers !== 'boolean') {
        fail(ERROR_CODES.INVALID_INPUT, 'query.includeWorkers 必须为布尔值。');
      }
      if (raw.includeWorkers === true) {
        out.includeWorkers = true;
      }
    }
    return out;
  }
  if (view === 'reconcile') {
    assertClosedObject(raw, ['view', 'runId'], 'query');
    return { view, runId: parseNonEmptyId(raw.runId, 'query.runId') };
  }
  if (view === 'case_status') {
    assertClosedObject(raw, ['view', 'caseId'], 'query');
    return { view, caseId: parseNonEmptyId(raw.caseId, 'query.caseId') };
  }
  if (view === 'case_detail') {
    assertClosedObject(raw, ['view', 'caseId', 'afterPostId', 'limit', 'projection'], 'query');
    const projection =
      raw.projection === undefined ? 'compact' : parseEnum(raw.projection, PROJECTIONS, 'query.projection');
    const out = {
      view,
      caseId: parseNonEmptyId(raw.caseId, 'query.caseId'),
      projection,
    };
    if (raw.afterPostId !== undefined) {
      out.afterPostId = parseIntRange(raw.afterPostId, 'query.afterPostId', 0, Number.MAX_SAFE_INTEGER);
    }
    if (raw.limit !== undefined) {
      out.limit = parseIntRange(raw.limit, 'query.limit', 1, 500);
    }
    return out;
  }
  if (view === 'case_list') {
    const { view: _v, projection: rawProjection, ...rest } = raw;
    const projection =
      rawProjection === undefined ? 'compact' : parseEnum(rawProjection, PROJECTIONS, 'query.projection');
    const defaultLimit =
      projection === 'compact' ? MODEL_DEFAULT_LIST_LIMIT_COMPACT : DEFAULT_LIST_LIMIT_FULL;
    return {
      view,
      projection,
      ...parseListFilter(rest, 'query', {
        allowConversationId: true,
        allowAdapter: false,
        allowStatus: false,
        allowState: true,
        allowTemplate: true,
        defaultLimit,
      }),
    };
  }
  fail(ERROR_CODES.UNSUPPORTED, `不支持的查询视图：${String(view)}`);
}

function parseStopInput(raw) {
  if (!isPlainObject(raw)) {
    fail(ERROR_CODES.INVALID_INPUT, 'stop 入参必须是对象。');
  }
  const hasRunId = Object.hasOwn(raw, 'runId');
  const hasCaseId = Object.hasOwn(raw, 'caseId');
  if (hasRunId === hasCaseId) {
    fail(ERROR_CODES.INVALID_INPUT, 'stop 必须且仅能指定 runId 或 caseId 其一。');
  }
  if (hasCaseId) {
    assertClosedObject(raw, ['requestId', 'caseId', 'expectedRevision'], 'stop');
    const out = {
      requestId: parseExternalRequestId(raw.requestId, 'stop.requestId'),
      caseId: parseNonEmptyId(raw.caseId, 'stop.caseId'),
    };
    if (raw.expectedRevision !== undefined) {
      out.expectedRevision = parseIntRange(raw.expectedRevision, 'stop.expectedRevision', 1, Number.MAX_SAFE_INTEGER);
    }
    return out;
  }
  assertClosedObject(raw, ['requestId', 'runId'], 'stop');
  return {
    requestId: parseExternalRequestId(raw.requestId, 'stop.requestId'),
    runId: parseNonEmptyId(raw.runId, 'stop.runId'),
  };
}

function parseTargetIdInput(raw, label) {
  if (!isPlainObject(raw)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 入参必须是对象。`);
  }
  const hasRunId = Object.hasOwn(raw, 'runId');
  const hasCaseId = Object.hasOwn(raw, 'caseId');
  if (hasRunId === hasCaseId) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须且仅能指定 runId 或 caseId 其一。`);
  }
  if (hasCaseId) {
    assertClosedObject(raw, ['caseId'], label);
    return { caseId: parseNonEmptyId(raw.caseId, `${label}.caseId`) };
  }
  assertClosedObject(raw, ['runId'], label);
  return { runId: parseNonEmptyId(raw.runId, `${label}.runId`) };
}

function parseBoardDetailInput(raw) {
  if (!isPlainObject(raw)) {
    fail(ERROR_CODES.INVALID_INPUT, 'board_detail 入参必须是对象。');
  }
  const hasRunId = Object.hasOwn(raw, 'runId');
  const hasCaseId = Object.hasOwn(raw, 'caseId');
  if (hasRunId === hasCaseId) {
    fail(ERROR_CODES.INVALID_INPUT, 'board_detail 必须且仅能指定 runId 或 caseId 其一。');
  }
  if (hasCaseId) {
    assertClosedObject(raw, ['caseId', 'afterPostId', 'limit'], 'board_detail');
    const out = { caseId: parseNonEmptyId(raw.caseId, 'board_detail.caseId') };
    if (raw.afterPostId !== undefined) {
      out.afterPostId = parseIntRange(raw.afterPostId, 'board_detail.afterPostId', 0, Number.MAX_SAFE_INTEGER);
    }
    if (raw.limit !== undefined) {
      out.limit = parseIntRange(raw.limit, 'board_detail.limit', 1, 500);
    }
    return out;
  }
  assertClosedObject(raw, ['runId', 'artifactKind', 'offset', 'limit'], 'board_detail');
  const out = {
    runId: parseNonEmptyId(raw.runId, 'board_detail.runId'),
  };
  if (raw.artifactKind !== undefined) {
    out.artifactKind = parseEnum(raw.artifactKind, ARTIFACT_KINDS, 'board_detail.artifactKind');
    out.offset =
      raw.offset === undefined ? 0 : parseIntRange(raw.offset, 'board_detail.offset', 0, Number.MAX_SAFE_INTEGER);
    out.limit =
      raw.limit === undefined
        ? BOARD_DEFAULT_ARTIFACT_SLICE_BYTES
        : parseIntRange(raw.limit, 'board_detail.limit', 4, MAX_ARTIFACT_SLICE_BYTES);
  }
  return out;
}

export function parseInput(op, raw, options = undefined) {
  if (typeof op !== 'string' || !OPS.includes(op)) {
    fail(ERROR_CODES.UNSUPPORTED, `不支持的操作名：${String(op)}`);
  }
  switch (op) {
    case 'open_board':
      assertClosedObject(raw, [], 'open_board');
      return {};
    case 'dispatch':
      return parseDispatchInput(raw, options);
    case 'case':
      return parseCaseInput(raw);
    case 'query':
      return parseQueryInput(raw);
    case 'board_list':
      return parseListFilter(raw, 'board_list', {
        allowScope: true,
        allowThreadId: true,
        allowCasesCursor: true,
        allowedStatuses: BOARD_STATUSES,
      });
    case 'board_detail':
      return parseBoardDetailInput(raw);
    case 'stop':
      return parseStopInput(raw);
    case 'open_scene':
      return parseTargetIdInput(raw, 'open_scene');
    default:
      fail(ERROR_CODES.UNSUPPORTED, `不支持的操作名：${op}`);
  }
}

/**
 * IPC 客户端响应边界校验：确认 ok/error 协议形状。
 */
export function parseResult(op, raw) {
  if (typeof op !== 'string' || !OPS.includes(op)) {
    fail(ERROR_CODES.UNSUPPORTED, `不支持的操作名：${String(op)}`);
  }
  if (!isPlainObject(raw) || typeof raw.ok !== 'boolean') {
    fail(ERROR_CODES.INVALID_INPUT, 'Sidecar 响应必须是包含布尔 ok 的 JSON 对象。');
  }
  if (raw.ok === false) {
    if (!isPlainObject(raw.error) || typeof raw.error.code !== 'string' || typeof raw.error.message !== 'string') {
      fail(ERROR_CODES.INVALID_INPUT, '失败响应缺少合法 error.code / error.message。');
    }
    return {
      ok: false,
      error: {
        code: raw.error.code,
        message: raw.error.message,
        ...(typeof raw.error.requestId === 'string' ? { requestId: raw.error.requestId } : {}),
        ...extractContractErrorDetails(raw.error),
        next: NEXT_HINTS.includes(raw.error.next) ? raw.error.next : 'none',
      },
    };
  }
  if (!isPlainObject(raw.data)) {
    fail(ERROR_CODES.INVALID_INPUT, '成功响应缺少 data 对象。');
  }
  return { ok: true, data: raw.data };
}

// --- MCP Tool Definitions ---

const BASE_TOOL_DEFS = buildBaseToolDefs({
  boardUri: BOARD_URI,
  acpWorkerSelectorPattern: ACP_WORKER_SELECTOR_RE.source,
  caseMemberProfilePattern: SALON_PEER_PROFILE_RE.source,
  isolations: ISOLATIONS,
  sourceModes: SOURCE_MODES,
  adapters: ADAPTERS,
  runStatuses: RUN_STATUSES,
  caseStates: CASE_STATES,
  caseTemplates: CASE_TEMPLATES,
  caseStartModes: CASE_START_MODES,
  caseWorkspaceModes: CASE_WORKSPACE_MODES,
  caseResumeNext: CASE_RESUME_NEXT,
  casePeerModes: CASE_PEER_MODES,
  salonEndModes: SALON_END_MODES,
  caseMemberRoles: CASE_MEMBER_ROLES,
  casePurposes: CASE_PURPOSES,
  caseAccessLevels: CASE_ACCESS_LEVELS,
  memoryScopes: MEMORY_SCOPES,
  projections: PROJECTIONS,
  artifactKinds: ARTIFACT_KINDS,
  nextHints: NEXT_HINTS,
  maxPromptLen: MAX_PROMPT_LEN,
  maxCaseBriefLen: MAX_CASE_BRIEF_LEN,
  maxCaseMessageLen: MAX_CASE_MESSAGE_LEN,
  maxCaseNoteLen: MAX_CASE_NOTE_LEN,
  maxArtifactSliceBytes: MAX_ARTIFACT_SLICE_BYTES,
  modelDefaultArtifactSliceBytes: MODEL_DEFAULT_ARTIFACT_SLICE_BYTES,
  boardDefaultArtifactSliceBytes: BOARD_DEFAULT_ARTIFACT_SLICE_BYTES,
});

const dispatchToolDef = BASE_TOOL_DEFS.find((def) => def.name === 'overseer_dispatch');
const caseToolDef = BASE_TOOL_DEFS.find((def) => def.name === 'overseer_case');
export const WAIT_INPUT_SCHEMA = buildWaitInputSchema();
export const WAIT_RESULT_SCHEMA = buildWaitResultSchemaForTool('overseer_wait', NEXT_HINTS);
export const SUBMIT_WAIT_RESULT_SCHEMA = buildWaitResultSchemaForTool('overseer_submit_wait', NEXT_HINTS);
export const WAIT_TOOL_DEFS = buildWaitToolDefs({
  dispatchInputSchema: dispatchToolDef.inputSchema,
  caseInputSchema: caseToolDef.inputSchema,
  waitInputSchema: WAIT_INPUT_SCHEMA,
  waitResultSchema: WAIT_RESULT_SCHEMA,
  submitWaitResultSchema: SUBMIT_WAIT_RESULT_SCHEMA,
});

export const TOOL_DEFS = Object.freeze([...BASE_TOOL_DEFS, ...WAIT_TOOL_DEFS]);
