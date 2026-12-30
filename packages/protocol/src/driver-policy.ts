// packages/protocol/src/driver-policy.ts — 跨驱动观测事实、三态 Gateway、活性与交付评估单源契约（零 node:*、零 DOM）

export const CONFIG_DIAGNOSTICS_MAX_ALLOWED_VALUES = 32 as const;
export const CONFIG_DIAGNOSTICS_MAX_VALUE_CHARS = 64 as const;
export const MAX_STATUS_OBSERVABILITY_WARNINGS = 8 as const;

export const CONFIG_VERIFICATION_STATUSES = Object.freeze([
  'confirmed',
  'mismatch',
  'unsupported',
  'unverified',
] as const);

export type ConfigVerificationStatus = (typeof CONFIG_VERIFICATION_STATUSES)[number];

export const CONFIG_MODE_DECISIONS = Object.freeze([
  'applied',
  'readonly_skipped',
  'readonly_option_unsupported',
  'option_missing',
  'rpc_failed',
  'observed_mismatch',
  'host_default_preserved',
] as const);

/** 模式协商期结构化决策（独立于最终 observed 诊断；暂限内部 binding_json，不扩对外投影白名单）。 */
export type ConfigModeDecision = (typeof CONFIG_MODE_DECISIONS)[number];

/** 单项配置（model / effort / mode / sandbox）的请求、实测、核验状态与展示用有界可选值。 */
export interface ConfigDiagnosticEntry {
  readonly requested: string | null;
  readonly observed: string | null;
  readonly status: ConfigVerificationStatus;
  readonly allowedValues?: readonly string[];
  readonly allowedValuesTruncated?: boolean;
  readonly allowedValuesTotal?: number;
  /** 模式协商期真实决策（仅限内部 binding_json 供复用规划与调试详情消费，绝不与 result_json 双写）。 */
  readonly decision?: ConfigModeDecision;
  /** 协商落定后运行期 config_option_update 是否将实测模式改离基线（仅限内部 binding_json）。 */
  readonly runtimeDrifted?: boolean;
}

/** 唯一权威配置诊断快照（单源落盘于 binding_json.configDiagnostics，绝不与 result_json 双写）。 */
export interface ConfigDiagnosticsSnapshot {
  readonly model?: ConfigDiagnosticEntry;
  readonly effort?: ConfigDiagnosticEntry;
  readonly mode?: ConfigDiagnosticEntry;
  readonly sandbox?: ConfigDiagnosticEntry;
}

/** Codex 脱敏沙箱明细（严禁存储本机绝对根路径数组 writableRoots）。 */
export interface CodexSandboxDetail {
  readonly mode: string;
  readonly rawType: string;
  readonly networkAccess?: boolean;
  readonly writableRootsCount?: number;
}

export interface DecodedCodexSandbox {
  readonly sandbox: string | null;
  readonly sandboxDetail: CodexSandboxDetail | null;
}

/** 将 Codex 沙箱原始类型名归一为规范短模式标识（兼容 camelCase / kebab-case / snake_case）。 */
export function normalizeCodexSandboxMode(rawType: string): string {
  const trimmed = rawType.trim();
  const compact = trimmed.toLowerCase().replace(/[-_\s]/g, '');
  if (compact === 'workspacewrite') return 'workspace-write';
  if (compact === 'readonly') return 'read-only';
  if (compact === 'dangerfullaccess') return 'danger-full-access';
  if (compact === 'externalsandbox') return 'external-sandbox';
  return trimmed;
}

function nonEmptySandboxString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 脱敏归一化 Codex 沙箱明细对象（兼容服务端对象态与已存储的 CodexSandboxDetail）：
 * 严禁透传或落盘 `writableRoots` / `writable_roots` 本机绝对路径数组，仅保留非负整数计数。
 */
export function sanitizeCodexSandboxDetail(raw: unknown): CodexSandboxDetail | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Readonly<Record<string, unknown>>;
  const rawType =
    nonEmptySandboxString(rec['rawType']) ??
    nonEmptySandboxString(rec['type']) ??
    nonEmptySandboxString(rec['mode']) ??
    nonEmptySandboxString(rec['kind']);
  if (!rawType) return null;
  const mode = nonEmptySandboxString(rec['mode']) ?? normalizeCodexSandboxMode(rawType);
  const networkAccess =
    typeof rec['networkAccess'] === 'boolean'
      ? rec['networkAccess']
      : typeof rec['network_access'] === 'boolean'
        ? rec['network_access']
        : undefined;
  let writableRootsCount: number | undefined;
  if (Array.isArray(rec['writableRoots'])) {
    writableRootsCount = rec['writableRoots'].length;
  } else if (Array.isArray(rec['writable_roots'])) {
    writableRootsCount = rec['writable_roots'].length;
  } else if (
    typeof rec['writableRootsCount'] === 'number' &&
    Number.isSafeInteger(rec['writableRootsCount']) &&
    rec['writableRootsCount'] >= 0
  ) {
    writableRootsCount = rec['writableRootsCount'];
  }
  return {
    mode,
    rawType,
    ...(networkAccess !== undefined ? { networkAccess } : {}),
    ...(writableRootsCount !== undefined ? { writableRootsCount } : {}),
  };
}

/**
 * 解码 Codex 服务端返回的 sandbox 字段（支持对象态 / 字符串 / 显式 null）：
 * - 对象态输出兼容字符串 `sandbox` 与脱敏 `sandboxDetail`（零本机路径泄漏）；
 * - 字符串态保留原串并派生 `{ mode, rawType }`；显式 `null` 返回双 `null` 清除旧值。
 */
export function decodeCodexSandboxValue(raw: unknown): DecodedCodexSandbox | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) {
    return { sandbox: null, sandboxDetail: null };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    return {
      sandbox: trimmed,
      sandboxDetail: {
        mode: normalizeCodexSandboxMode(trimmed),
        rawType: trimmed,
      },
    };
  }
  const detail = sanitizeCodexSandboxDetail(raw);
  if (!detail) return undefined;
  return {
    sandbox: detail.rawType,
    sandboxDetail: detail,
  };
}

export const HERMES_GATEWAY_STATES = Object.freeze([
  'capabilityDeclared',
  'confirmedActive',
  'activityUnknown',
] as const);

/** Hermes Gateway 三态证据（仅 confirmedActive 触发 gateway_quiescence_unverified 留锁/阻断）。 */
export type HermesGatewayState = (typeof HERMES_GATEWAY_STATES)[number];

/** 协议活性快照（仅允许时间戳/阶段/类别/远端状态，严禁正文、思考内容或原始载荷）。 */
export interface RunLiveness {
  readonly phase?: string;
  readonly lastFrameAt?: string;
  readonly lastProgressAt?: string;
  readonly lastKind?: string;
  readonly remoteState?: string;
  readonly lastProbeAt?: string;
  readonly silenceExtensionsUsed?: number;
}

export const INTERACTION_DIAGNOSTIC_REASONS = Object.freeze([
  'pre_start',
  'missing_reject_once',
  'consecutive_limit',
  'total_limit',
  'late_after_end_turn',
  'stop_in_progress',
] as const);

/** 脱敏交互权限拒绝/拦截细分诊断原因（仅适用于未获窄放行的权限请求）。 */
export type InteractionDiagnosticReason = (typeof INTERACTION_DIAGNOSTIC_REASONS)[number];

/** 单次脱敏交互权限诊断快照（绝不含原始命令参数或自由文本 title）。 */
export interface InteractionDiagnostic {
  readonly reason: InteractionDiagnosticReason;
  readonly tool: string;
  readonly offeredOptionKinds: readonly string[];
  readonly stopCause?: string;
}

/** 交互审批/拒收统计摘要（严禁写入敏感原始参数）。 */
export interface InteractionSummary {
  readonly consecutiveDenied: number;
  readonly totalDenied: number;
  readonly writeDenied?: number;
  readonly lastDeniedTool?: string;
  readonly lastDeniedAt?: string;
  readonly tripped?: boolean;
  readonly lastDiagnostic?: InteractionDiagnostic;
  readonly lateAfterEndTurnCount?: number;
  readonly stopInProgressCount?: number;
}

/** 写任务交付成立性评估结果。 */
export interface DeliveryAssessment {
  readonly effective: boolean;
  readonly reason?: string;
  readonly reviewBasisKind?: 'live' | 'frozen' | 'unavailable' | null;
  readonly hasChanges?: boolean;
  readonly hasReport?: boolean;
}

/** 轻量在途 Run 摘要（供 case_status 与 wait pending Case 投影共享）。 */
export interface ActiveRunSummary {
  readonly runId: string;
  readonly memberId: string;
  readonly status: string;
  readonly activityText: string | null;
  readonly updatedAt: string;
  readonly liveness?: RunLiveness;
}

export interface ClippedAllowedValuesResult {
  readonly values: readonly string[];
  readonly truncated: boolean;
  readonly total: number;
}

export function isConfigVerificationStatus(value: unknown): value is ConfigVerificationStatus {
  return (
    typeof value === 'string' &&
    (CONFIG_VERIFICATION_STATUSES as readonly string[]).includes(value)
  );
}

export function isConfigModeDecision(value: unknown): value is ConfigModeDecision {
  return (
    typeof value === 'string' &&
    (CONFIG_MODE_DECISIONS as readonly string[]).includes(value)
  );
}

export function isHermesGatewayState(value: unknown): value is HermesGatewayState {
  return (
    typeof value === 'string' &&
    (HERMES_GATEWAY_STATES as readonly string[]).includes(value)
  );
}

/** 清洗控制字符并按最大字符数截断单个展示值（确保总长度 <= maxChars）。 */
export function clipDisplayConfigValue(
  raw: string,
  maxChars: number = CONFIG_DIAGNOSTICS_MAX_VALUE_CHARS,
): { readonly text: string; readonly truncated: boolean } {
  const limit = Math.max(1, Math.floor(maxChars));
  const cleaned = raw.replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').trim();
  if (cleaned.length <= limit) {
    return { text: cleaned, truncated: false };
  }
  if (limit === 1) {
    return { text: cleaned.slice(0, 1), truncated: true };
  }
  return { text: `${cleaned.slice(0, limit - 1)}…`, truncated: true };
}

/**
 * 展示用 allowedValues 裁剪工具：
 * - 先在完整列表上清洗空白并保序去重（保留真实去重总数 total）；
 * - 仅用于展示与存储时裁剪至最多 maxItems（默认 32）项、每项 <= maxChars（默认 64）字符；
 * - 内存策略匹配严禁调用本函数的结果，必须使用未截断完整列表。
 */
export function clipAllowedValuesForDisplay(
  values: readonly string[] | undefined,
  options: { readonly maxItems?: number; readonly maxChars?: number } = {},
): ClippedAllowedValuesResult {
  if (!Array.isArray(values) || values.length === 0) {
    return { values: Object.freeze([]), truncated: false, total: 0 };
  }
  const maxItems = Math.max(1, Math.floor(options.maxItems ?? CONFIG_DIAGNOSTICS_MAX_ALLOWED_VALUES));
  const maxChars = Math.max(1, Math.floor(options.maxChars ?? CONFIG_DIAGNOSTICS_MAX_VALUE_CHARS));

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const cleaned = item.replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').trim();
    if (cleaned.length === 0 || seen.has(cleaned)) continue;
    seen.add(cleaned);
    deduped.push(cleaned);
  }

  const total = deduped.length;
  let truncated = total > maxItems;
  const out: string[] = [];
  const limit = Math.min(total, maxItems);
  for (let i = 0; i < limit; i += 1) {
    const clipped = clipDisplayConfigValue(deduped[i]!, maxChars);
    if (clipped.truncated) truncated = true;
    out.push(clipped.text);
  }

  return {
    values: Object.freeze(out),
    truncated,
    total,
  };
}

function readBoundedLivenessString(
  rec: Readonly<Record<string, unknown>>,
  key: string,
  maxChars: number,
): string | undefined {
  const raw = rec[key];
  if (typeof raw !== 'string') return undefined;
  const clipped = clipDisplayConfigValue(raw, maxChars);
  return clipped.text.length > 0 ? clipped.text : undefined;
}

/** 仅按白名单摘取 RunLiveness 字段，杜绝正文、思考内容或原始载荷经观测投影泄漏。 */
export function sanitizeRunLiveness(raw: unknown): RunLiveness | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Readonly<Record<string, unknown>>;
  const phase = readBoundedLivenessString(rec, 'phase', 64);
  const lastFrameAt = readBoundedLivenessString(rec, 'lastFrameAt', 64);
  const lastProgressAt = readBoundedLivenessString(rec, 'lastProgressAt', 64);
  const lastKind = readBoundedLivenessString(rec, 'lastKind', 64);
  const remoteState = readBoundedLivenessString(rec, 'remoteState', 64);
  const lastProbeAt = readBoundedLivenessString(rec, 'lastProbeAt', 64);
  const rawExt = rec['silenceExtensionsUsed'];
  const silenceExtensionsUsed =
    typeof rawExt === 'number' && Number.isSafeInteger(rawExt) && rawExt >= 0
      ? rawExt
      : undefined;

  if (
    phase === undefined &&
    lastFrameAt === undefined &&
    lastProgressAt === undefined &&
    lastKind === undefined &&
    remoteState === undefined &&
    lastProbeAt === undefined &&
    silenceExtensionsUsed === undefined
  ) {
    return undefined;
  }

  return {
    ...(phase !== undefined ? { phase } : {}),
    ...(lastFrameAt !== undefined ? { lastFrameAt } : {}),
    ...(lastProgressAt !== undefined ? { lastProgressAt } : {}),
    ...(lastKind !== undefined ? { lastKind } : {}),
    ...(remoteState !== undefined ? { remoteState } : {}),
    ...(lastProbeAt !== undefined ? { lastProbeAt } : {}),
    ...(silenceExtensionsUsed !== undefined ? { silenceExtensionsUsed } : {}),
  };
}

/**
 * 逐字段增量合并两份 RunLiveness（均先经 sanitizeRunLiveness 白名单过滤）：
 * - incoming 中显式提供的字段优先覆盖 base；
 * - incoming 未提供的字段保留 base 已有观测值，严禁相互抹除。
 */
export function mergeRunLiveness(
  base: unknown,
  incoming: unknown,
): RunLiveness | undefined {
  const safeBase = sanitizeRunLiveness(base);
  const safeIncoming = sanitizeRunLiveness(incoming);
  if (!safeBase) return safeIncoming;
  if (!safeIncoming) return safeBase;
  return {
    ...safeBase,
    ...safeIncoming,
  };
}
