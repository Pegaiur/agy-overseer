// 零 Node 依赖共享原语叶模块：纯词法/值判定、常量、展示正则与敏感信息脱敏（供 shared/ui/platform 及上层共同安全导入）。

export const OVERSEER_VERSION = '4.4.0';

export const ACTIVE_RUN_STATUSES = Object.freeze([
  'starting',
  'running',
  'stopping',
]);

export const TERMINAL_RUN_STATUSES = Object.freeze([
  'completed',
  'blocked',
  'failed',
  'cancelled',
  'unknown',
]);

const ACTIVE_RUN_STATUS_SET = new Set(ACTIVE_RUN_STATUSES);
const TERMINAL_RUN_STATUS_SET = new Set(TERMINAL_RUN_STATUSES);

/**
 * 判断运行状态是否处于活跃（非终态）集合。
 */
export function isActiveRunStatus(status) {
  return typeof status === 'string' && ACTIVE_RUN_STATUS_SET.has(status);
}

/**
 * 判断运行状态是否处于终态集合。
 */
export function isTerminalRunStatus(status) {
  return typeof status === 'string' && TERMINAL_RUN_STATUS_SET.has(status);
}

/**
 * 判断运行对象是否为尚未显式释放（release）的 unknown 占位。
 * 同时兼容 hydrated 对象（releasedAt）与原始 SQLite 行（released_at）。
 */
export function isUnresolvedUnknownRun(run) {
  if (!run || run.status !== 'unknown') return false;
  const releasedAt = Object.hasOwn(run, 'releasedAt') ? run.releasedAt : run.released_at;
  return releasedAt === null || releasedAt === undefined;
}

/**
 * 判断运行对象是否为临时模式（ephemeral）Codex GPT 运行（仅绑定显式 false 时覆盖入参 true 与 sessionMode）。
 */
export function isEphemeralRun(run, parsedInput = undefined, parsedBinding = undefined) {
  if (!run || typeof run !== 'object') return false;
  const isCodex =
    run.adapter === 'codex-gpt' ||
    (run.adapter === undefined &&
      (run.role === 'gpt' || run.profile === 'gpt' || run.profile === 'gpt-expert' || run.workerId === 'gpt-expert'));
  if (!isCodex) return false;
  const binding = parsedBinding !== undefined ? parsedBinding : run.binding;
  if (binding?.ephemeral === false) return false;
  if (binding?.ephemeral === true || binding?.sessionMode === 'ephemeral') return true;
  const input = parsedInput !== undefined ? parsedInput : run.input;
  if (input?.ephemeral === true) return true;
  return run.ephemeral === true;
}

/**
 * 支持的 MCP 协议版本列表（供 server.mjs 与 peer-server.mjs 共用）。
 */
export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

export const CASE_STATES = Object.freeze([
  'running',
  'waiting',
  'closed',
]);

export const CASE_TEMPLATES = Object.freeze([
  'single',
  'consult',
  'review_loop',
  'salon',
]);

export const CASE_ACTIONS = Object.freeze(['start', 'pause', 'resume', 'close', 'release']);
export const CASE_START_MODES = Object.freeze(['blind_parallel', 'sequential']);
export const CASE_WORKSPACE_MODES = Object.freeze(['direct', 'worktree', 'reuse']);
export const CASE_RESUME_NEXT = Object.freeze(['continue', 'review', 'rework', 'publish']);
export const CASE_PEER_MODES = Object.freeze(['end_turn', 'inline']);
export const CASE_MEMBER_ROLES = Object.freeze(['worker', 'author', 'reviewer', 'peer', 'advisor', 'expert']);
export const CASE_PURPOSES = Object.freeze(['research', 'implement', 'review']);
export const CASE_ACCESS_LEVELS = Object.freeze(['read', 'write']);

export const EXIT_CLASSES = Object.freeze([
  'converged',
  'needs_ruling',
  'fault',
  'interrupted',
]);

export const SUGGESTED_ACTIONS = Object.freeze([
  'close',
  'resume',
  'resume:rework',
  'resume:review',
  'resume:publish',
  'release',
]);

export const SALON_END_MODES = Object.freeze([
  'unanimous',
  'explicit',
]);

export const PROTOCOL_STAGES = Object.freeze([
  'single',
  'consult',
  'implement',
  'review',
  'rework',
  'salon_blind',
  'salon_turn',
]);

export const REVIEW_OUTCOMES = Object.freeze([
  'approve',
  'changes_requested',
  'unverified',
]);

export const REWORK_OUTCOMES = Object.freeze([
  'changed',
  'disputed',
  'no_change',
]);

export const COMPLETE_OUTCOMES = Object.freeze([
  ...REVIEW_OUTCOMES,
  ...REWORK_OUTCOMES,
]);

const EXIT_CLASS_SET = new Set(EXIT_CLASSES);
const SUGGESTED_ACTION_SET = new Set(SUGGESTED_ACTIONS);
const SALON_END_MODE_SET = new Set(SALON_END_MODES);
const PROTOCOL_STAGE_SET = new Set(PROTOCOL_STAGES);
const REVIEW_OUTCOME_SET = new Set(REVIEW_OUTCOMES);
const REWORK_OUTCOME_SET = new Set(REWORK_OUTCOMES);
const COMPLETE_OUTCOME_SET = new Set(COMPLETE_OUTCOMES);

/**
 * 判断退出分类是否属于协议合法枚举。
 */
export function isExitClass(value) {
  return typeof value === 'string' && EXIT_CLASS_SET.has(value);
}

/**
 * 判断退出建议动作是否属于协议有限枚举。
 */
export function isSuggestedAction(value) {
  return typeof value === 'string' && SUGGESTED_ACTION_SET.has(value);
}

/**
 * 判断圆桌结束模式是否属于协议合法枚举。
 */
export function isSalonEndMode(value) {
  return typeof value === 'string' && SALON_END_MODE_SET.has(value);
}

/**
 * 判断协作阶段名是否属于协议合法枚举。
 */
export function isProtocolStage(value) {
  return typeof value === 'string' && PROTOCOL_STAGE_SET.has(value);
}

/**
 * 判断完成结论是否属于评审阶段合法枚举。
 */
export function isReviewOutcome(value) {
  return typeof value === 'string' && REVIEW_OUTCOME_SET.has(value);
}

/**
 * 判断完成结论是否属于返工阶段合法枚举。
 */
export function isReworkOutcome(value) {
  return typeof value === 'string' && REWORK_OUTCOME_SET.has(value);
}

/**
 * 判断完成结论是否属于评审或返工完整 6 枚举合集。
 */
export function isCompleteOutcome(value) {
  return typeof value === 'string' && COMPLETE_OUTCOME_SET.has(value);
}

export const POST_KINDS = Object.freeze([
  'control',
  'delivery',
  'solicit',
  'reply',
  'ask',
  'handover',
  'broadcast',
]);

export const MEMORY_SCOPES = Object.freeze([
  'run',
  'case',
  'project',
  'worker',
]);

export const DRIVER_STOP_MODES = Object.freeze([
  'process',
  'protocol',
  'external',
]);

export const EXTENDED_UNC_RE = /^[/\\]{2}\?[/\\]UNC[/\\]/i;
export const EXTENDED_DRIVE_RE = /^[/\\]{2}\?[/\\]([a-zA-Z]:[/\\].*)$/;
const DEVICE_NS_RE = /^[/\\]{2}\.[/\\]/;
const UNC_PREFIX_RE = /^[/\\]{2}/;

/**
 * Windows 保留设备名集合（大写比对，不含扩展名）。
 */
export const RESERVED_WIN_NAMES = Object.freeze(new Set([
  'CON', 'PRN', 'AUX', 'NUL',
  'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9',
]));

/**
 * 冻结新增文件的最大字节数（1 MiB），供 worktrees.mjs 与 source-context.mjs 共享。
 */
export const MAX_FROZEN_ADDED_FILE_BYTES = 1024 * 1024;

/**
 * 模型展示名宽松安全清洗正则（与 codex-gpt.mjs / store/runs.mjs 口径一致，不可收紧）。
 */
export const SAFE_MODEL_DISPLAY_RE = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;

// 敏感信息脱敏正则（带 /g 标志，保持模块私有以免外部误调 .test()/.exec() 污染 lastIndex）。
const BEARER_TOKEN_RE = /Bearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SK_API_KEY_RE = /\bsk-[A-Za-z0-9_-]{12,}\b/g;
const AIZA_API_KEY_RE = /\bAIza[A-Za-z0-9_-]{16,}\b/g;
const ANTIGRAVITY_ENV_SECRET_RE = /\b(ANTIGRAVITY_[A-Z0-9_]+)\s*=\s*\S+/gi;
const ANTIGRAVITY_COLON_SECRET_RE = /\b(ANTIGRAVITY_[A-Z0-9_]+)\s*(:\s*["']?)[^\s"',;}\]]+/gi;
const SECRET_KV_RE =
  /\b(api[_-]?key|auth[_-]?token|access[_-]?token|csrf[_-]?token|secret|password|authorization)\s*([:=]\s*["']?)[^\s"',;}\]]+/gi;

/**
 * 纯对象判定（与全仓最常用口径一致：接受普通对象字面量与 Object.create(null)，排除 null、数组与内置/类实例）。
 */
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * 纯词法判断路径是否为 UNC / 网络共享或设备命名空间路径。
 */
export function isNetworkPath(p) {
  if (typeof p !== 'string' || p.length === 0) {
    return false;
  }
  if (EXTENDED_UNC_RE.test(p)) {
    return true;
  }
  if (EXTENDED_DRIVE_RE.test(p)) {
    return false;
  }
  if (DEVICE_NS_RE.test(p)) {
    return true;
  }
  return UNC_PREFIX_RE.test(p);
}

/**
 * 判断 UTF-16 码元是否为高代理项（0xD800..0xDBFF）。
 */
export function isHighSurrogate(codeUnit) {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

/**
 * 头尾保留截断：超长时保留头部上下文、省略号 `…` 与尾端关键原因词，总长度不超过 maxLen。
 */
export function truncateHeadTail(text, maxLen = 240) {
  const str = String(text ?? '');
  if (maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  if (maxLen === 1) return '…';
  const bodyBudget = maxLen - 1;
  // 约保留 60% 头部上下文 + 40%（最多 96 字符）尾部关键诊断词（如 already exists / EPERM / ENOENT）
  let tailLen = Math.max(1, Math.min(Math.floor(bodyBudget * 0.4), 96));
  let headLen = bodyBudget - tailLen;
  if (headLen < 1) {
    headLen = 1;
    tailLen = bodyBudget - 1;
  }
  if (headLen > 0 && isHighSurrogate(str.charCodeAt(headLen - 1))) {
    headLen -= 1;
    tailLen += 1;
  }
  const tailStart = str.length - tailLen;
  if (tailStart > 0 && isHighSurrogate(str.charCodeAt(tailStart - 1))) {
    tailLen -= 1;
  }
  return tailLen > 0
    ? `${str.slice(0, headLen)}…${str.slice(str.length - tailLen)}`
    : `${str.slice(0, headLen)}…`;
}

/**
 * 从候选值列表中按顺序返回首个非空（trim 后长度 > 0）字符串；否则返回 null。
 */
export function pickNonEmptyString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/**
 * 判断已规范化的 Windows 路径 parentNorm 是否等于或为 childNorm 的祖先目录（大小写不敏感，兼容盘符根）。
 */
export function isSameOrAncestorWin(parentNorm, childNorm) {
  if (typeof parentNorm !== 'string' || typeof childNorm !== 'string') {
    return false;
  }
  if (parentNorm.length === 0 || childNorm.length === 0) {
    return false;
  }
  const parent = parentNorm.toLowerCase();
  const child = childNorm.toLowerCase();
  if (child === parent) {
    return true;
  }
  const prefix = parent.endsWith('\\') ? parent : `${parent}\\`;
  return child.startsWith(prefix);
}

/**
 * 判断环境变量是否携带非空（trim 后长度 > 0）的 Worker 角色标记（空串与纯空白不误判为 Worker）。
 */
export function hasWorkerRoleEnv(env) {
  const raw = env?.AGY_OVERSEER_WORKER_ROLE;
  return typeof raw === 'string' && raw.trim().length > 0;
}

/**
 * 无法确认子进程/网关已停稳的错误/警告码集合（供 Settlement 与 Store 共用）。
 */
export const UNVERIFIED_STOP_CODES = Object.freeze(new Set([
  'kill_timeout',
  'process_still_alive',
  'gateway_quiescence_unverified',
]));

/**
 * 判断运行结果是否携带明确的未停稳证据（非 cancelled_before_send 时一律应收口为 unknown）。
 */
export function detectUnverifiedStop(rawOutcome, status, reason) {
  if (status === 'cancelled' && reason === 'cancelled_before_send') {
    return { unverified: false, reason: null };
  }
  const result = isPlainObject(rawOutcome?.result) ? rawOutcome.result : {};
  const stopEvidence = isPlainObject(rawOutcome?.stopEvidence)
    ? rawOutcome.stopEvidence
    : (isPlainObject(result.stopEvidence) ? result.stopEvidence : null);
  const stopVerified =
    rawOutcome?.stopVerified !== undefined
      ? rawOutcome.stopVerified
      : result.stopVerified;
  const warnings = [
    ...(Array.isArray(rawOutcome?.warnings) ? rawOutcome.warnings : []),
    ...(Array.isArray(result.warnings) ? result.warnings : []),
  ];
  const matchedWarning = warnings.find((w) => typeof w === 'string' && UNVERIFIED_STOP_CODES.has(w)) ?? null;
  if (stopEvidence?.residualRisk === true) {
    return { unverified: true, reason: matchedWarning || 'stop_proof_incomplete' };
  }
  if (typeof stopEvidence?.residualRisk === 'string' && stopEvidence.residualRisk.trim().length > 0) {
    return { unverified: true, reason: matchedWarning || stopEvidence.residualRisk.trim() };
  }
  if (stopVerified === false) {
    return { unverified: true, reason: matchedWarning || 'stop_proof_incomplete' };
  }
  if (matchedWarning) {
    return { unverified: true, reason: matchedWarning };
  }
  if (typeof reason === 'string' && UNVERIFIED_STOP_CODES.has(reason)) {
    return { unverified: true, reason };
  }
  return { unverified: false, reason: null };
}

/**
 * 将 Codex 线程 ID 统一规范化为 codex-thread:<id> 排他键。
 */
export function normalizeCodexThreadKey(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const trimmed = rawKey.trim();
  if (!trimmed) return null;
  return trimmed.startsWith('codex-thread:') ? trimmed : `codex-thread:${trimmed}`;
}

/**
 * 判断两个 sessionKey 是否等价（兼容历史裸 threadId 与规范前缀 codex-thread:<id>）。
 */
export function isEquivalentSessionKey(a, b) {
  if (!a || !b) return false;
  return a === b || a === `codex-thread:${b}` || b === `codex-thread:${a}`;
}

/**
 * 统一敏感信息脱敏：清除空字节并掩码 Bearer、sk-...、AIza...、ANTIGRAVITY_* 与通用凭据键值（保留原有换行结构）。
 */
export function redactSensitiveText(text) {
  return String(text ?? '')
    .replace(/\0/g, '')
    .replace(BEARER_TOKEN_RE, 'Bearer [REDACTED]')
    .replace(SK_API_KEY_RE, '[REDACTED_KEY]')
    .replace(AIZA_API_KEY_RE, '[REDACTED_KEY]')
    .replace(ANTIGRAVITY_ENV_SECRET_RE, '$1=[REDACTED]')
    .replace(ANTIGRAVITY_COLON_SECRET_RE, '$1$2[REDACTED]')
    .replace(SECRET_KV_RE, '$1$2[REDACTED]');
}

/**
 * 带超时竞争执行 Promise，并在结算或异常时确保 clearTimeout 清理定时器（零句柄泄漏）。
 */
export async function raceWithTimeout(promise, ms, onTimeout = undefined) {
  let timer = null;
  try {
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => {
        resolve(typeof onTimeout === 'function' ? onTimeout() : onTimeout);
      }, Math.max(0, ms));
    });
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}
