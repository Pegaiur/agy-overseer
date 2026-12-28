// packages/ui/src/run-observability.ts — Run 可观测性纯逻辑（toolEvents 归类折叠轨迹与 agy-acp usageSummary 只读摘要；零 DOM、零 React）

import {
  lookupDeliveryReasonLabel,
  lookupRunReasonLabel,
  type BoardRunProjection,
} from '@ovsr/protocol/ui';

export const TOOL_EVENTS_COLLAPSE_THRESHOLD = 5;

export type ToolEventCategoryId = 'file' | 'command' | 'search' | 'mcp' | 'other';
export type ToolEventStatusBucket = 'completed' | 'running' | 'failed' | 'other';

export interface NormalizedToolEvent {
  readonly index: number;
  readonly title: string;
  readonly status: string | null;
  readonly statusBucket: ToolEventStatusBucket;
  readonly category: ToolEventCategoryId;
}

export interface ToolEventCategoryGroup {
  readonly category: ToolEventCategoryId;
  readonly label: string;
  readonly count: number;
  readonly events: readonly NormalizedToolEvent[];
}

export interface ToolEventsSummary {
  readonly totalCount: number;
  readonly completedCount: number;
  readonly runningCount: number;
  readonly failedCount: number;
  readonly defaultCollapsed: boolean;
  readonly groups: readonly ToolEventCategoryGroup[];
}

export type AgyUsageSource = 'acp_wire' | 'acp_wire_partial';

export type AgyUsageMetricKey =
  | 'inputTokens'
  | 'cachedReadTokens'
  | 'cachedWriteTokens'
  | 'outputTokens'
  | 'thoughtTokens'
  | 'totalTokens'
  | 'maxContextTokens'
  | 'steps'
  | 'cacheHitRate'
  | 'firstStepCacheHitRate'
  | 'cacheDropCount';

export interface AgyUsageMetricItem {
  readonly key: AgyUsageMetricKey;
  readonly label: string;
  readonly valueText: string;
}

export interface AgyUsageSummaryDisplay {
  readonly source: AgyUsageSource;
  readonly isPartial: boolean;
  readonly badgeLabel: string;
  readonly metrics: readonly AgyUsageMetricItem[];
}

export interface RunDiagnosticsDisplay {
  readonly originalStatus: string | null;
  readonly originalReason: string | null;
  readonly diagnosticMessage: string | null;
}

export interface RunLivenessDisplay {
  readonly phase: string | null;
  readonly lastFrameAt: string | null;
  readonly lastProgressAt: string | null;
  readonly lastKind: string | null;
  readonly remoteState: string | null;
  readonly lastProbeAt: string | null;
  readonly silenceExtensionsUsed: number | null;
}

export type RunConfigDiagnosticSlotKey = 'model' | 'effort' | 'mode' | 'sandbox';
export type RunConfigDiagnosticTone = 'green' | 'amber' | 'red' | 'neutral';

export interface RunConfigDiagnosticItemDisplay {
  readonly key: RunConfigDiagnosticSlotKey;
  readonly label: string;
  readonly requested: string | null;
  readonly observed: string | null;
  readonly status: 'confirmed' | 'mismatch' | 'unsupported' | 'unverified';
  readonly statusLabel: string;
  readonly tone: RunConfigDiagnosticTone;
  readonly allowedValues?: readonly string[];
  readonly allowedValuesTruncated?: boolean;
  readonly allowedValuesTotal?: number;
}

export interface RunSandboxDetailDisplay {
  readonly mode: string;
  readonly rawType: string;
  readonly networkAccess?: boolean;
  readonly writableRootsCount?: number;
}

export interface RunConfigDiagnosticsDisplay {
  readonly entries: readonly RunConfigDiagnosticItemDisplay[];
  readonly sandbox: string | null;
  readonly sandboxDetail: RunSandboxDetailDisplay | null;
  readonly gatewayState: 'capabilityDeclared' | 'confirmedActive' | 'activityUnknown' | null;
  readonly gatewayStateLabel: string | null;
  readonly gatewayTone: 'info' | 'red' | 'amber' | null;
}

export interface RunInteractionDisplay {
  readonly consecutiveDenied: number;
  readonly totalDenied: number;
  readonly writeDenied: number | null;
  readonly lastDeniedTool: string | null;
  readonly lastDeniedAt: string | null;
  readonly tripped: boolean;
}

export interface RunDeliveryAssessmentDisplay {
  readonly effective: boolean;
  readonly statusLabel: string;
  readonly tone: 'green' | 'amber';
  readonly reason: string | null;
  readonly reasonLabel: string | null;
  readonly reviewBasisKind: 'live' | 'frozen' | 'unavailable' | null;
  readonly hasChanges: boolean | null;
  readonly hasReport: boolean | null;
}

const CATEGORY_META: ReadonlyArray<{ readonly id: ToolEventCategoryId; readonly label: string }> = [
  { id: 'file', label: '文件读写' },
  { id: 'command', label: '命令执行' },
  { id: 'search', label: '检索搜索' },
  { id: 'mcp', label: 'MCP / 外部' },
  { id: 'other', label: '其他工具' },
];

const MCP_PATTERN = /(?:^|[\s:_-])(?:mcp|ovsr|ask_peer|overseer|http|https|fetch|webhook|browser|external)(?:$|[\s:_/-])|mcp__/i;
const SEARCH_PATTERN = /(?:^|[\s:_-])(?:grep|rg|ripgrep|search|find|glob|list_dir|ls|lookup|search_files|find_by_name|grep_search|codebase_search)(?:$|[\s:_-])/i;
const COMMAND_PATTERN = /(?:^|[\s:_-])(?:run_command|command|exec|execute|shell|bash|zsh|powershell|pwsh|cmd|terminal|spawn)(?:$|[\s:_-])/i;
const FILE_PATTERN = /(?:^|[\s:_-])(?:read_file|write_file|edit_file|view_file|replace_file|multi_replace|write_to_file|apply_patch|patch|create_file|delete_file|remove_file|read|write|edit|file)(?:$|[\s:_-])/i;

function matchCategoryText(text: string): ToolEventCategoryId | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  if (MCP_PATTERN.test(trimmed)) return 'mcp';
  if (SEARCH_PATTERN.test(trimmed)) return 'search';
  if (COMMAND_PATTERN.test(trimmed)) return 'command';
  if (FILE_PATTERN.test(trimmed)) return 'file';
  return null;
}

function classifyToolEventCategory(
  ev: Readonly<Record<string, unknown>>,
  title: string,
): ToolEventCategoryId {
  // 优先匹配显式工具名与 kind，避免路径参数（如 packages/mcp/...）误命中外部类别
  const primaryParts: string[] = [];
  for (const key of ['toolName', 'name', 'kind'] as const) {
    const val = ev[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      primaryParts.push(val.trim());
    }
  }
  const firstTitleToken = title.trim().split(/\s+/)[0] ?? '';
  if (firstTitleToken.length > 0) {
    primaryParts.push(firstTitleToken);
  }
  for (const candidate of primaryParts) {
    const matched = matchCategoryText(candidate);
    if (matched) return matched;
  }
  // 兜底匹配不含路径段的标题词元
  const nonPathTokens = title
    .trim()
    .split(/\s+/)
    .filter((tok) => !tok.includes('/') && !tok.includes('\\'))
    .join(' ');
  return matchCategoryText(nonPathTokens) ?? 'other';
}

function classifyToolStatus(status: string | null): ToolEventStatusBucket {
  if (!status) return 'other';
  const norm = status.trim().toLowerCase();
  if (norm === 'completed' || norm === 'ok' || norm === 'success' || norm === 'succeeded' || norm === 'done') {
    return 'completed';
  }
  if (norm === 'running' || norm === 'in_progress' || norm === 'pending' || norm === 'starting' || norm === 'started') {
    return 'running';
  }
  if (
    norm === 'failed' ||
    norm === 'error' ||
    norm === 'cancelled' ||
    norm === 'canceled' ||
    norm === 'timeout' ||
    norm === 'aborted' ||
    norm === 'blocked'
  ) {
    return 'failed';
  }
  return 'other';
}

function emptyToolEventsSummary(): ToolEventsSummary {
  return {
    totalCount: 0,
    completedCount: 0,
    runningCount: 0,
    failedCount: 0,
    defaultCollapsed: false,
    groups: [],
  };
}

/**
 * 归类并汇总单次 Run 的 toolEvents（>5 条默认折叠）。
 */
export function deriveToolEventsSummary(
  run: Pick<BoardRunProjection, 'result'>,
): ToolEventsSummary {
  const rawList = run.result?.['toolEvents'];
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return emptyToolEventsSummary();
  }

  const buckets = new Map<ToolEventCategoryId, NormalizedToolEvent[]>();
  let totalCount = 0;
  let completedCount = 0;
  let runningCount = 0;
  let failedCount = 0;

  for (let idx = 0; idx < rawList.length; idx += 1) {
    const rawEv = rawList[idx];
    if (!rawEv || typeof rawEv !== 'object' || Array.isArray(rawEv)) continue;
    const ev = rawEv as Record<string, unknown>;
    const title =
      typeof ev['title'] === 'string' && ev['title'].trim().length > 0
        ? ev['title'].trim()
        : typeof ev['toolName'] === 'string' && ev['toolName'].trim().length > 0
          ? ev['toolName'].trim()
          : typeof ev['kind'] === 'string' && ev['kind'].trim().length > 0
            ? ev['kind'].trim()
            : 'tool';
    const status =
      typeof ev['status'] === 'string' && ev['status'].trim().length > 0
        ? ev['status'].trim()
        : null;
    const statusBucket = classifyToolStatus(status);
    const category = classifyToolEventCategory(ev, title);

    totalCount += 1;
    if (statusBucket === 'completed') completedCount += 1;
    else if (statusBucket === 'running') runningCount += 1;
    else if (statusBucket === 'failed') failedCount += 1;

    const normalized: NormalizedToolEvent = {
      index: idx,
      title,
      status,
      statusBucket,
      category,
    };
    const list = buckets.get(category);
    if (list) list.push(normalized);
    else buckets.set(category, [normalized]);
  }

  if (totalCount === 0) return emptyToolEventsSummary();

  const groups: ToolEventCategoryGroup[] = [];
  for (const meta of CATEGORY_META) {
    const events = buckets.get(meta.id);
    if (!events || events.length === 0) continue;
    groups.push({
      category: meta.id,
      label: meta.label,
      count: events.length,
      events,
    });
  }

  return {
    totalCount,
    completedCount,
    runningCount,
    failedCount,
    defaultCollapsed: totalCount > TOOL_EVENTS_COLLAPSE_THRESHOLD,
    groups,
  };
}

function formatGroupedInt(value: number): string {
  return Math.floor(value)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatProportionPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function readFiniteNonNegativeNumber(
  obj: Readonly<Record<string, unknown>>,
  key: AgyUsageMetricKey,
): number | null {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    return null;
  }
  return val;
}

const INTEGER_METRIC_SPECS: ReadonlyArray<{
  readonly key: Exclude<AgyUsageMetricKey, 'cacheHitRate' | 'firstStepCacheHitRate'>;
  readonly label: string;
}> = [
  { key: 'inputTokens', label: '输入' },
  { key: 'cachedReadTokens', label: '缓存读' },
  { key: 'cachedWriteTokens', label: '缓存写' },
  { key: 'outputTokens', label: '输出' },
  { key: 'thoughtTokens', label: '思考' },
  { key: 'totalTokens', label: '总计' },
  { key: 'maxContextTokens', label: '峰值上下文' },
  { key: 'steps', label: '步数' },
];

const RATE_METRIC_SPECS: ReadonlyArray<{
  readonly key: 'cacheHitRate' | 'firstStepCacheHitRate';
  readonly label: string;
}> = [
  { key: 'cacheHitRate', label: '缓存命中率' },
  { key: 'firstStepCacheHitRate', label: '首步命中率' },
];

/**
 * 推导 agy-acp 的 result.usageSummary 单行只读摘要：
 * - 仅当 run.adapter === 'agy-acp' 且 source 为 acp_wire / acp_wire_partial 时生效；
 * - 严格保留 acp_wire_partial 披露，仅渲染实有的有限非负数值字段，缺失一律省略，绝不伪造 0 或美元费用。
 */
export function deriveAgyUsageSummaryDisplay(
  run: Pick<BoardRunProjection, 'adapter' | 'result'>,
): AgyUsageSummaryDisplay | null {
  if (run.adapter !== 'agy-acp') return null;
  const rawUsage = run.result?.['usageSummary'];
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
    return null;
  }
  const usage = rawUsage as Record<string, unknown>;
  const rawSource = usage['source'];
  if (rawSource !== 'acp_wire' && rawSource !== 'acp_wire_partial') {
    return null;
  }

  const metrics: AgyUsageMetricItem[] = [];
  for (const spec of INTEGER_METRIC_SPECS) {
    const val = readFiniteNonNegativeNumber(usage, spec.key);
    if (val !== null) {
      metrics.push({ key: spec.key, label: spec.label, valueText: formatGroupedInt(val) });
    }
  }
  for (const spec of RATE_METRIC_SPECS) {
    const val = readFiniteNonNegativeNumber(usage, spec.key);
    if (val !== null && val <= 1) {
      metrics.push({ key: spec.key, label: spec.label, valueText: formatProportionPercent(val) });
    }
  }
  const dropCount = readFiniteNonNegativeNumber(usage, 'cacheDropCount');
  if (dropCount !== null) {
    metrics.push({
      key: 'cacheDropCount',
      label: '缓存掉线',
      valueText: formatGroupedInt(dropCount),
    });
  }

  if (metrics.length === 0) return null;

  const isPartial = rawSource === 'acp_wire_partial';
  return {
    source: rawSource,
    isPartial,
    badgeLabel: isPartial ? '部分统计 (acp_wire_partial)' : 'AGY Wire (acp_wire)',
    metrics,
  };
}

function readOptionalTrimmedString(
  obj: Readonly<Record<string, unknown>>,
  key: 'originalStatus' | 'originalReason' | 'diagnosticMessage',
): string | null {
  const val = obj[key];
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * 提取 Run 降级前的原始状态、原始原因与诊断说明。
 */
export function deriveRunDiagnostics(
  run: Pick<BoardRunProjection, 'result'>,
): RunDiagnosticsDisplay | null {
  if (!run.result) return null;
  const originalStatus = readOptionalTrimmedString(run.result, 'originalStatus');
  const originalReason = readOptionalTrimmedString(run.result, 'originalReason');
  const diagnosticMessage = readOptionalTrimmedString(run.result, 'diagnosticMessage');
  if (originalStatus === null && originalReason === null && diagnosticMessage === null) {
    return null;
  }
  return {
    originalStatus,
    originalReason,
    diagnosticMessage,
  };
}

function readRecordObj(raw: unknown): Readonly<Record<string, unknown>> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Readonly<Record<string, unknown>>;
}

function readTrimmedField(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): string | null {
  const val = obj[key];
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readNonNegativeIntField(
  obj: Readonly<Record<string, unknown>>,
  key: string,
): number | null {
  const val = obj[key];
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) return null;
  return val;
}

/**
 * 推导运行期协议活性快照（仅白名单只读字段；历史缺项 Run 返回 null 保持零渲染变化）。
 */
export function deriveRunLivenessDisplay(
  run: Pick<BoardRunProjection, 'result'> & { readonly liveness?: unknown },
): RunLivenessDisplay | null {
  const raw = readRecordObj(run.result?.['liveness']) ?? readRecordObj(run.liveness);
  if (!raw) return null;
  const phase = readTrimmedField(raw, 'phase');
  const lastFrameAt = readTrimmedField(raw, 'lastFrameAt');
  const lastProgressAt = readTrimmedField(raw, 'lastProgressAt');
  const lastKind = readTrimmedField(raw, 'lastKind');
  const remoteState = readTrimmedField(raw, 'remoteState');
  const lastProbeAt = readTrimmedField(raw, 'lastProbeAt');
  const silenceExtensionsUsed = readNonNegativeIntField(raw, 'silenceExtensionsUsed');
  if (
    phase === null &&
    lastFrameAt === null &&
    lastProgressAt === null &&
    lastKind === null &&
    remoteState === null &&
    lastProbeAt === null &&
    silenceExtensionsUsed === null
  ) {
    return null;
  }
  return {
    phase,
    lastFrameAt,
    lastProgressAt,
    lastKind,
    remoteState,
    lastProbeAt,
    silenceExtensionsUsed,
  };
}

const CONFIG_DIAGNOSTIC_SLOTS: ReadonlyArray<{
  readonly key: RunConfigDiagnosticSlotKey;
  readonly label: string;
}> = [
  { key: 'model', label: '模型' },
  { key: 'effort', label: '思考强度' },
  { key: 'mode', label: '模式' },
  { key: 'sandbox', label: '沙箱' },
];

function mapConfigStatusMeta(
  status: string,
): {
  readonly status: 'confirmed' | 'mismatch' | 'unsupported' | 'unverified';
  readonly label: string;
  readonly tone: RunConfigDiagnosticTone;
} | null {
  switch (status) {
    case 'confirmed':
      return { status: 'confirmed', label: '已确认', tone: 'green' };
    case 'mismatch':
      return { status: 'mismatch', label: '实测偏差', tone: 'amber' };
    case 'unsupported':
      return { status: 'unsupported', label: '不支持', tone: 'red' };
    case 'unverified':
      return { status: 'unverified', label: '未核验', tone: 'neutral' };
    default:
      return null;
  }
}

function mapGatewayStateMeta(
  raw: unknown,
): {
  readonly state: 'capabilityDeclared' | 'confirmedActive' | 'activityUnknown';
  readonly label: string;
  readonly tone: 'info' | 'red' | 'amber';
} | null {
  switch (raw) {
    case 'capabilityDeclared':
      return { state: 'capabilityDeclared', label: '已声明网关能力', tone: 'info' };
    case 'confirmedActive':
      return { state: 'confirmedActive', label: '已确认网关活跃', tone: 'red' };
    case 'activityUnknown':
      return { state: 'activityUnknown', label: '网关活跃度未知', tone: 'amber' };
    default:
      return null;
  }
}

/**
 * 推导 binding.configDiagnostics、沙箱实测态与 Hermes 三态 gatewayState（历史缺项 Run 返回 null）。
 */
export function deriveRunConfigDiagnosticsDisplay(
  run: Pick<BoardRunProjection, 'binding'>,
): RunConfigDiagnosticsDisplay | null {
  const binding = readRecordObj(run.binding);
  if (!binding) return null;

  const entries: RunConfigDiagnosticItemDisplay[] = [];
  const rawDiag = readRecordObj(binding['configDiagnostics']);
  if (rawDiag) {
    for (const slot of CONFIG_DIAGNOSTIC_SLOTS) {
      const item = readRecordObj(rawDiag[slot.key]);
      if (!item) continue;
      const meta = typeof item['status'] === 'string' ? mapConfigStatusMeta(item['status']) : null;
      if (!meta) continue;
      const requested = readTrimmedField(item, 'requested');
      const observed = readTrimmedField(item, 'observed');
      const rawAllowed = Array.isArray(item['allowedValues'])
        ? item['allowedValues']
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map((v) => v.trim())
        : undefined;
      const allowedValuesTruncated = item['allowedValuesTruncated'] === true ? true : undefined;
      const allowedValuesTotal = readNonNegativeIntField(item, 'allowedValuesTotal') ?? undefined;
      entries.push({
        key: slot.key,
        label: slot.label,
        requested,
        observed,
        status: meta.status,
        statusLabel: meta.label,
        tone: meta.tone,
        ...(rawAllowed && rawAllowed.length > 0 ? { allowedValues: rawAllowed } : {}),
        ...(allowedValuesTruncated ? { allowedValuesTruncated } : {}),
        ...(allowedValuesTotal !== undefined ? { allowedValuesTotal } : {}),
      });
    }
  }

  const observedObj = readRecordObj(binding['observed']);
  const rawDetail = observedObj ? readRecordObj(observedObj['sandboxDetail']) : null;
  let sandboxDetail: RunSandboxDetailDisplay | null = null;
  if (rawDetail) {
    const mode = readTrimmedField(rawDetail, 'mode');
    const rawType = readTrimmedField(rawDetail, 'rawType') ?? mode;
    if (mode && rawType) {
      const networkAccess =
        typeof rawDetail['networkAccess'] === 'boolean' ? rawDetail['networkAccess'] : undefined;
      const writableRootsCount = readNonNegativeIntField(rawDetail, 'writableRootsCount') ?? undefined;
      sandboxDetail = {
        mode,
        rawType,
        ...(networkAccess !== undefined ? { networkAccess } : {}),
        ...(writableRootsCount !== undefined ? { writableRootsCount } : {}),
      };
    }
  }
  const sandbox =
    (observedObj ? readTrimmedField(observedObj, 'sandbox') : null) ??
    sandboxDetail?.mode ??
    null;

  const gw = mapGatewayStateMeta(binding['gatewayState']);

  if (entries.length === 0 && sandbox === null && gw === null) {
    return null;
  }

  return {
    entries,
    sandbox,
    sandboxDetail,
    gatewayState: gw?.state ?? null,
    gatewayStateLabel: gw?.label ?? null,
    gatewayTone: gw?.tone ?? null,
  };
}

/**
 * 推导运行期交互审批/拒收统计（result.interaction；历史缺项 Run 返回 null）。
 */
export function deriveRunInteractionDisplay(
  run: Pick<BoardRunProjection, 'result'>,
): RunInteractionDisplay | null {
  const raw = readRecordObj(run.result?.['interaction']);
  if (!raw) return null;
  const consecutiveDenied = readNonNegativeIntField(raw, 'consecutiveDenied');
  const totalDenied = readNonNegativeIntField(raw, 'totalDenied');
  if (consecutiveDenied === null || totalDenied === null) return null;
  const writeDenied = readNonNegativeIntField(raw, 'writeDenied');
  const lastDeniedTool = readTrimmedField(raw, 'lastDeniedTool');
  const lastDeniedAt = readTrimmedField(raw, 'lastDeniedAt');
  const tripped = raw['tripped'] === true;
  return {
    consecutiveDenied,
    totalDenied,
    writeDenied,
    lastDeniedTool,
    lastDeniedAt,
    tripped,
  };
}

/**
 * 推导写任务交付成立性评估（result.deliveryAssessment；历史缺项 Run 返回 null）。
 */
export function deriveRunDeliveryAssessmentDisplay(
  run: Pick<BoardRunProjection, 'result'>,
): RunDeliveryAssessmentDisplay | null {
  const raw = readRecordObj(run.result?.['deliveryAssessment']);
  if (!raw || typeof raw['effective'] !== 'boolean') return null;
  const effective = raw['effective'];
  const reason = readTrimmedField(raw, 'reason');
  const reasonLabel = reason
    ? (lookupDeliveryReasonLabel(reason) ?? lookupRunReasonLabel(reason) ?? reason)
    : null;
  const rawBasisKind = raw['reviewBasisKind'];
  const reviewBasisKind =
    rawBasisKind === 'live' || rawBasisKind === 'frozen' || rawBasisKind === 'unavailable'
      ? rawBasisKind
      : null;
  const hasChanges = typeof raw['hasChanges'] === 'boolean' ? raw['hasChanges'] : null;
  const hasReport = typeof raw['hasReport'] === 'boolean' ? raw['hasReport'] : null;
  return {
    effective,
    statusLabel: effective ? '交付已核实' : '交付未核实',
    tone: effective ? 'green' : 'amber',
    reason,
    reasonLabel,
    reviewBasisKind,
    hasChanges,
    hasReport,
  };
}
