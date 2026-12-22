// 零 Node 依赖共享校验原语叶模块：彻底解除 contract.mjs ↔ case.mjs 循环导入。
import {
  CASE_PURPOSES,
  RESERVED_WIN_NAMES,
  isPlainObject,
  isSuggestedAction,
} from './primitives.mjs';
import {
  DEFAULT_WORKERS_BY_ID,
  LEGACY_PROFILE_SPECS,
  isAcpWorkerSelector,
  isValidRegisteredDriver,
} from './workers.mjs';
import { decodeWorkspaceInputPath } from './workspace.mjs';

export const INTERNAL_SALON_REQUEST_PREFIX_RE = /^salon\./i;
export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const MAX_PROMPT_LEN = 32_768;
export const MAX_REASON_TOKEN_LEN = 128;

/**
 * 去重并清洗有限枚举 suggestedActions 数组（最多保留 max 项）。
 */
export function sanitizeSuggestedActions(raw, max = 3) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (isSuggestedAction(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
      if (out.length >= max) break;
    }
  }
  return out;
}

/**
 * 去重并清洗安全 ID 字符串数组（排除空白、控制字符与超长串）。
 */
export function sanitizeUniqueIdList(raw, { maxLen = 256 } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (
      typeof item === 'string' &&
      item.length >= 1 &&
      item.length <= maxLen &&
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

/**
 * 清洗单 token 原因码（非空、<= maxLen、无空白或控制字符）；不合法时回落 fallback。
 */
export function sanitizeReasonToken(raw, fallback = null, maxLen = MAX_REASON_TOKEN_LEN) {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHAR_RE.test(trimmed) || /\s/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

export { CASE_PURPOSES as PURPOSES };

export const ISOLATIONS = Object.freeze([
  'direct',
  'worktree',
]);

export const SOURCE_MODES = Object.freeze([
  'changes',
]);

export const ERROR_CODES = Object.freeze({
  WORKSPACE_REQUIRED: 'WORKSPACE_REQUIRED',
  WORKSPACE_AMBIGUOUS: 'WORKSPACE_AMBIGUOUS',
  NOT_FOUND: 'NOT_FOUND',
  REQUEST_CONFLICT: 'REQUEST_CONFLICT',
  STALE_CONTROL: 'STALE_CONTROL',
  BUSY: 'BUSY',
  SIDECAR_OFFLINE: 'SIDECAR_OFFLINE',
  UNSUPPORTED: 'UNSUPPORTED',
  TOO_LARGE: 'TOO_LARGE',
  INVALID_INPUT: 'INVALID_INPUT',
});

export class ContractError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'ContractError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export function fail(code, message, details = undefined) {
  throw new ContractError(code, message, details);
}

/**
 * 提取对外安全暴露的 ContractError 结构化详情字段（供 Sidecar/IPC/MCP 共用）。
 */
export function extractContractErrorDetails(details) {
  if (!isPlainObject(details)) return {};
  const out = {
    ...(typeof details.reason === 'string' ? { reason: details.reason } : {}),
    ...(typeof details.projectId === 'string' ? { projectId: details.projectId } : {}),
    ...(typeof details.checkoutRoot === 'string' ? { checkoutRoot: details.checkoutRoot } : {}),
    ...(typeof details.accepted === 'boolean' ? { accepted: details.accepted } : {}),
    ...(Array.isArray(details.candidates) ? { candidates: details.candidates } : {}),
    ...(Array.isArray(details.conflictingRunIds) ? { conflictingRunIds: details.conflictingRunIds } : {}),
    ...(Array.isArray(details.alternatives) ? { alternatives: details.alternatives } : {}),
  };
  const actions = sanitizeSuggestedActions(details.suggestedActions, 3);
  if (actions.length > 0) {
    out.suggestedActions = actions;
  }
  const runIds = sanitizeUniqueIdList(details.unresolvedRunIds, { maxLen: 256 });
  if (runIds.length > 0) {
    out.unresolvedRunIds = runIds;
  }
  return out;
}

export function assertClosedObject(value, allowedKeys, label) {
  if (!isPlainObject(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须是 JSON 对象。`);
  }
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      fail(ERROR_CODES.INVALID_INPUT, `${label} 包含未授权字段：${key}`);
    }
  }
  return value;
}

export function parseNonEmptyId(value, label, maxLen = 256) {
  if (typeof value !== 'string') {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为非空字符串。`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 长度必须在 1..${maxLen} 字符之间。`);
  }
  if (trimmed !== value || CONTROL_CHAR_RE.test(value) || /\s/.test(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 不能包含空白或控制字符。`);
  }
  return trimmed;
}

export function parseExternalRequestId(value, label) {
  const id = parseNonEmptyId(value, label);
  if (INTERNAL_SALON_REQUEST_PREFIX_RE.test(id)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 禁止使用内部保留前缀 salon.。`);
  }
  return id;
}

export function parseBoundedText(value, label, minLen = 1, maxLen = 4096) {
  if (typeof value !== 'string') {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为字符串。`);
  }
  if (value.includes('\0')) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 不能包含空字节。`);
  }
  const trimmed = value.trim();
  if (trimmed.length < minLen || trimmed.length > maxLen) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 去空白后长度必须在 ${minLen}..${maxLen} 字符之间。`);
  }
  return trimmed;
}

export function parseIntRange(value, label, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须是 ${min}..${max} 之间的安全整数。`);
  }
  return value;
}

export function parseEnum(value, allowed, label) {
  if (typeof value !== 'string' || !allowed.includes(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 取值非法：${String(value)}`);
  }
  return value;
}

export function parseArray(value, label, itemParser, { min = 0, max = 32 } = {}) {
  if (!Array.isArray(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为数组。`);
  }
  if (value.length < min || value.length > max) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 数量必须在 ${min}..${max} 之间。`);
  }
  return value.map((item, idx) => itemParser(item, `${label}[${idx}]`));
}

/**
 * 校验并规范化项目内相对路径（纯语法校验，双端共用）。
 */
export function normalizeRelPath(value, label = 'path') {
  if (typeof value !== 'string') {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为相对路径字符串。`);
  }
  if (value.length === 0 || value.length > 512) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 路径长度必须在 1..512 字符之间。`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 包含非法控制字符。`);
  }
  if (value.trim() !== value) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 不能包含首尾空白。`);
  }
  if (value.startsWith('/') || value.startsWith('\\')) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 禁止使用绝对路径或 UNC 路径。`);
  }
  if (/^[a-zA-Z]:/.test(value) || value.includes(':')) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 禁止包含盘符或 ADS 冒号。`);
  }
  const unified = value.replace(/\\/g, '/').replace(/\/+$/, '');
  if (unified.length === 0) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 不能为空路径。`);
  }
  if (unified.trim() !== unified) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 不能包含首尾空白。`);
  }
  for (const seg of unified.split('/')) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      fail(ERROR_CODES.INVALID_INPUT, `${label} 禁止包含空段、当前目录段或 .. 上跳。`);
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      fail(ERROR_CODES.INVALID_INPUT, `${label} 路径段不能以空格或句点结尾。`);
    }
    const base = seg.split('.')[0].toUpperCase();
    if (RESERVED_WIN_NAMES.has(base)) {
      fail(ERROR_CODES.INVALID_INPUT, `${label} 包含 Windows 保留设备名：${seg}`);
    }
  }
  return unified;
}

export function parseProjectPathInput(value, label) {
  const decoded = decodeWorkspaceInputPath(value);
  if (!decoded.ok) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 非法：${decoded.message}`);
  }
  return value.trim();
}

export function assignWorkspaceTarget(raw, out, label) {
  const hasProjectId = raw.projectId !== undefined;
  const hasProjectPath = raw.projectPath !== undefined;
  if (hasProjectId && hasProjectPath) {
    fail(ERROR_CODES.INVALID_INPUT, `${label}.projectPath 与 ${label}.projectId 不能同时传入。`);
  }
  if (hasProjectId) {
    out.projectId = parseNonEmptyId(raw.projectId, `${label}.projectId`, 128);
  }
  if (hasProjectPath) {
    out.projectPath = parseProjectPathInput(raw.projectPath, `${label}.projectPath`);
  }
}

export function parseImagePath(value, label) {
  if (typeof value !== 'string') {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 必须为图片路径字符串。`);
  }
  if (value.length === 0 || value.length > 4096 || CONTROL_CHAR_RE.test(value)) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 长度非法或包含控制字符。`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 不能为空路径。`);
  }
  const decoded = decodeWorkspaceInputPath(trimmed);
  if (decoded.ok) {
    return decoded.path;
  }
  if (
    decoded.reason === 'network' ||
    decoded.reason === 'ads' ||
    decoded.reason === 'traversal' ||
    decoded.reason === 'invalid_uri' ||
    decoded.reason === 'control_char'
  ) {
    fail(ERROR_CODES.INVALID_INPUT, `${label} 非法：${decoded.message}`);
  }
  return normalizeRelPath(trimmed, label);
}

/**
 * 生成确定性规范化 JSON 字符串，用于派发幂等性比对。
 */
export function canonicalJson(value) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return undefined;
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item) ?? 'null').join(',')}]`;
  }
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    const encoded = canonicalJson(value[key]);
    if (encoded !== undefined) {
      parts.push(`${JSON.stringify(key)}:${encoded}`);
    }
  }
  return `{${parts.join(',')}}`;
}

/**
 * 未显式指定 title 时，从自然语言 prompt 首行派生简短标题。
 */
export function deriveTitleFromPrompt(prompt, maxLen = 80) {
  const lines = String(prompt || '').replace(/\0/g, '').split(/\r?\n/);
  for (const raw of lines) {
    const cleaned = raw
      .trim()
      .replace(/^#+\s*/, '')
      .replace(/^[-*>]\s+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length > 0) {
      const sliced = cleaned.slice(0, maxLen).trim();
      if (sliced.length > 0) {
        return sliced;
      }
    }
  }
  return '未命名任务';
}

const ALLOWED_LEGACY_PROFILES_BY_PURPOSE = Object.freeze({
  research: Object.freeze(['gpt', 'helium-high', 'neon-xhigh', 'helium-medium', 'hydrogen-high']),
  implement: Object.freeze(['helium-high', 'neon-xhigh', 'helium-medium', 'hydrogen-high']),
  review: Object.freeze(['gpt']),
});

function resolveSlotAdapterFromRegistry(profile, registry) {
  if (!registry || !registry.byId || typeof profile !== 'string') return null;
  if (!Object.hasOwn(registry.byId, profile)) return null;
  const adapter = registry.byId[profile]?.adapter;
  return isValidRegisteredDriver(adapter) ? adapter : null;
}

/**
 * 路由判定（支持可选生效 registry）：
 * - 新入口（allowLegacy=false）：接受 gpt-expert 或 ACP 选择器（worker|heavy-worker|agy-expert|custom-*）。
 * - 传入 registry 时一律按生效槽位实际 adapter 路由与校验参数边界；
 * - deferSlotAdapterValidation=true（仅限无注册表 MCP/wait 转发边界）保留原始 purpose/profile，延后至 Sidecar 按实时 workers.json 校验。
 * - 历史只读入口（allowLegacy=true）：兼容 5 代旧名与缺失 profile 的旧行（implement→hydrogen-high，其余→gpt）。
 */
export function resolveRoutingSyntax(input, {
  purposeLabel = 'purpose',
  profileLabel = 'profile',
  allowLegacy = false,
  strictRouting = true,
  registry = null,
  deferSlotAdapterValidation = false,
} = {}) {
  if (!isPlainObject(input)) {
    fail(ERROR_CODES.INVALID_INPUT, '执行档位输入必须是 JSON 对象。');
  }
  const hasPurpose = input.purpose !== undefined;
  const hasProfile = input.profile !== undefined;
  if (!hasPurpose && !hasProfile) {
    fail(ERROR_CODES.INVALID_INPUT, `必须至少指定 ${purposeLabel} 或 ${profileLabel}。`);
  }

  const explicitPurpose = hasPurpose ? parseEnum(input.purpose, CASE_PURPOSES, purposeLabel) : null;

  if (allowLegacy) {
    const explicitProfile = hasProfile ? String(input.profile) : null;
    if (hasProfile && typeof input.profile !== 'string') {
      fail(ERROR_CODES.INVALID_INPUT, `${profileLabel} 取值非法：${String(input.profile)}`);
    }
    const isKnownLegacy = explicitProfile !== null && Object.hasOwn(LEGACY_PROFILE_SPECS, explicitProfile);
    const isKnownNew = explicitProfile !== null && (explicitProfile === 'gpt-expert' || isAcpWorkerSelector(explicitProfile));
    if (explicitProfile !== null && !isKnownLegacy && !isKnownNew) {
      fail(ERROR_CODES.INVALID_INPUT, `${profileLabel} 取值非法：${String(explicitProfile)}`);
    }

    if (explicitProfile !== null && isKnownLegacy) {
      const purpose = explicitPurpose ?? (explicitProfile === 'gpt' ? 'research' : 'implement');
      const allowed = ALLOWED_LEGACY_PROFILES_BY_PURPOSE[purpose];
      if (!allowed || !allowed.includes(explicitProfile)) {
        fail(ERROR_CODES.INVALID_INPUT, `${purposeLabel}=${purpose} 不支持 ${profileLabel}=${explicitProfile}。`);
      }
      const execution = LEGACY_PROFILE_SPECS[explicitProfile];
      return { purpose, profile: explicitProfile, adapter: execution.adapter, execution };
    }

    if (explicitProfile === null) {
      const purpose = explicitPurpose;
      const legacyProfile = purpose === 'implement' ? 'hydrogen-high' : 'gpt';
      const execution = LEGACY_PROFILE_SPECS[legacyProfile];
      return { purpose, profile: legacyProfile, adapter: execution.adapter, execution };
    }
  }

  let explicitProfile = null;
  if (hasProfile) {
    if (typeof input.profile !== 'string') {
      fail(ERROR_CODES.INVALID_INPUT, `${profileLabel} 取值非法：${String(input.profile)}`);
    }
    if (input.profile !== 'gpt-expert' && !isAcpWorkerSelector(input.profile)) {
      fail(ERROR_CODES.INVALID_INPUT, `${profileLabel} 取值非法：${input.profile}`);
    }
    explicitProfile = input.profile;
  }

  if (deferSlotAdapterValidation && !registry) {
    return {
      purpose: explicitPurpose,
      profile: explicitProfile,
      adapter: null,
      execution: null,
      deferred: true,
    };
  }

  const inferredProfile =
    explicitProfile ??
    (explicitPurpose === 'research' || explicitPurpose === 'review' ? 'gpt-expert' : 'worker');
  const registryAdapter = resolveSlotAdapterFromRegistry(inferredProfile, registry);
  const adapter = registryAdapter ?? (
    explicitProfile === 'gpt-expert' ||
    (explicitProfile === null && (explicitPurpose === 'research' || explicitPurpose === 'review'))
      ? 'codex-gpt'
      : 'agy-acp'
  );
  const defaultEntry = Object.hasOwn(DEFAULT_WORKERS_BY_ID, inferredProfile)
    ? DEFAULT_WORKERS_BY_ID[inferredProfile]
    : null;
  const isReboundSlot = Boolean(defaultEntry && registryAdapter !== null && adapter !== defaultEntry.adapter);

  if (adapter === 'codex-gpt') {
    if (strictRouting && explicitPurpose !== null && explicitPurpose !== 'research' && explicitPurpose !== 'review') {
      fail(ERROR_CODES.INVALID_INPUT, `${purposeLabel}=${explicitPurpose} 不支持驱动 codex-gpt（${profileLabel}=${inferredProfile}）。`);
    }
    const purpose = explicitPurpose ?? 'research';
    return { purpose, profile: inferredProfile, adapter: 'codex-gpt', execution: null };
  }

  if (adapter === 'hermes-acp') {
    const purpose = explicitPurpose ?? (inferredProfile === 'gpt-expert' ? 'research' : 'implement');
    return { purpose, profile: inferredProfile, adapter: 'hermes-acp', execution: null };
  }

  if (strictRouting && explicitPurpose !== null && explicitPurpose !== 'research' && explicitPurpose !== 'implement') {
    if (!(explicitPurpose === 'review' && (inferredProfile.startsWith('custom-') || isReboundSlot))) {
      fail(ERROR_CODES.INVALID_INPUT, `${purposeLabel}=${explicitPurpose} 不支持 ACP Worker ${profileLabel}=${inferredProfile}。`);
    }
  }
  const purpose = explicitPurpose ?? (inferredProfile === 'gpt-expert' ? 'research' : 'implement');
  return { purpose, profile: inferredProfile, adapter: 'agy-acp', execution: null };
}

/**
 * 解析并校验 dispatch 入参（供 contract.mjs 与 case.mjs:normalizeDispatchToCaseStart 共用）。
 * strictRouting=false 时仅放宽历史 Store/Case 内部兼容（允许未指定 profile 的 research 附 isolation 与 worker+review），
 * 外部 MCP/IPC 经 deferSlotAdapterValidation 透传至 Sidecar 后按实时 workers.json registry 严格执行 strictRouting=true。
 */
export function parseDispatchInput(raw, { strictRouting = true, registry = null, deferSlotAdapterValidation = false } = {}) {
  if (!isPlainObject(raw)) {
    fail(ERROR_CODES.INVALID_INPUT, 'dispatch 入参必须是对象。');
  }
  const routing = resolveRoutingSyntax(raw, {
    purposeLabel: 'dispatch.purpose',
    profileLabel: 'dispatch.profile',
    strictRouting,
    registry,
    deferSlotAdapterValidation,
  });
  const { purpose, profile, adapter, deferred = false } = routing;
  const baseKeys = ['requestId', 'projectId', 'projectPath', 'purpose', 'profile', 'prompt', 'title', 'sourceRunId', 'sourceMode'];
  const adapterKeys = deferred || !strictRouting
    ? ['threadId', 'ephemeral', 'isolation', 'scope', 'imagePaths']
    : (adapter === 'codex-gpt'
        ? ['threadId', 'ephemeral']
        : adapter === 'hermes-acp'
          ? ['isolation', 'scope']
          : ['isolation', 'scope', 'imagePaths']);

  if (!deferred && strictRouting && adapter !== 'codex-gpt' && raw.ephemeral !== undefined) {
    fail(
      ERROR_CODES.INVALID_INPUT,
      `dispatch 驱动 ${adapter}（profile=${profile}）不支持 ephemeral。`,
      { reason: 'driver_param_unsupported' },
    );
  }

  assertClosedObject(raw, [...baseKeys, ...adapterKeys], 'dispatch');

  const prompt = parseBoundedText(raw.prompt, 'dispatch.prompt', 1, MAX_PROMPT_LEN);
  const out = {
    requestId: parseExternalRequestId(raw.requestId, 'dispatch.requestId'),
    prompt,
    title:
      raw.title !== undefined
        ? parseBoundedText(raw.title, 'dispatch.title', 1, 120)
        : deriveTitleFromPrompt(prompt),
  };
  if (purpose !== null) {
    out.purpose = purpose;
  }
  assignWorkspaceTarget(raw, out, 'dispatch');

  // 延后校验边界仅保留调用方显式传入的 profile；具体路由下非 codex-gpt 一律显式保留 profile，codex-gpt 仅在显式传入时保留以兼容历史重放。
  if (deferred) {
    if (raw.profile !== undefined) {
      out.profile = profile;
    }
  } else if (adapter !== 'codex-gpt' || raw.profile !== undefined) {
    out.profile = profile;
  }

  if (raw.sourceRunId !== undefined) {
    out.sourceRunId = parseNonEmptyId(raw.sourceRunId, 'dispatch.sourceRunId');
  }
  if (raw.sourceMode !== undefined) {
    if (raw.sourceRunId === undefined) {
      fail(ERROR_CODES.INVALID_INPUT, 'dispatch.sourceMode 必须与 sourceRunId 同时传入。');
    }
    out.sourceMode = parseEnum(raw.sourceMode, SOURCE_MODES, 'dispatch.sourceMode');
  }

  if (deferred || !strictRouting || adapter === 'codex-gpt') {
    if (raw.threadId !== undefined) {
      out.threadId = parseNonEmptyId(raw.threadId, 'dispatch.threadId', 128);
    }
    if (raw.ephemeral !== undefined) {
      if (typeof raw.ephemeral !== 'boolean') {
        fail(ERROR_CODES.INVALID_INPUT, 'dispatch.ephemeral 必须为布尔值。');
      }
      if (raw.ephemeral === true && raw.threadId !== undefined) {
        fail(ERROR_CODES.INVALID_INPUT, 'dispatch.ephemeral 与 threadId 互斥，不能同时指定。');
      }
      out.ephemeral = raw.ephemeral;
    }
  }
  if (deferred || !strictRouting || adapter !== 'codex-gpt') {
    if (raw.isolation !== undefined) {
      out.isolation = parseEnum(raw.isolation, ISOLATIONS, 'dispatch.isolation');
    }
    if (raw.scope !== undefined) {
      out.scope = parseArray(raw.scope, 'dispatch.scope', (v, l) => normalizeRelPath(v, l), { min: 1, max: 32 });
    }
  }
  if (deferred || !strictRouting || adapter === 'agy-acp') {
    if (raw.imagePaths !== undefined) {
      out.imagePaths = parseArray(raw.imagePaths, 'dispatch.imagePaths', (v, l) => parseImagePath(v, l), { min: 0, max: 4 });
    }
  }

  return out;
}
