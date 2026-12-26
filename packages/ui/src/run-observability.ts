// packages/ui/src/run-observability.ts — Run 可观测性纯逻辑（toolEvents 归类折叠轨迹与 agy-acp usageSummary 只读摘要；零 DOM、零 React）

import type { BoardRunProjection } from '@ovsr/protocol/ui';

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
 * 归类并汇总单次 Run 的 toolEvents（盲审隐藏时强制返回空；>5 条默认折叠）。
 */
export function deriveToolEventsSummary(
  run: Pick<BoardRunProjection, 'result'>,
  blindHidden: boolean,
): ToolEventsSummary {
  if (blindHidden) return emptyToolEventsSummary();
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
 * - 严格仅当 !blindHidden && run.adapter === 'agy-acp' 且 source 为 acp_wire / acp_wire_partial 时生效；
 * - 严格保留 acp_wire_partial 披露，仅渲染实有的有限非负数值字段，缺失一律省略，绝不伪造 0 或美元费用。
 */
export function deriveAgyUsageSummaryDisplay(
  run: Pick<BoardRunProjection, 'adapter' | 'result'>,
  blindHidden: boolean,
): AgyUsageSummaryDisplay | null {
  if (blindHidden || run.adapter !== 'agy-acp') return null;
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
 * 提取 Run 降级前的原始状态、原始原因与诊断说明（盲审隐藏时强制短路返回 null）。
 */
export function deriveRunDiagnostics(
  run: Pick<BoardRunProjection, 'result'>,
  blindHidden: boolean,
): RunDiagnosticsDisplay | null {
  if (blindHidden || !run.result) return null;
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
