// packages/store/src/queries-row-mappers.ts — SQLite runs/workspaces 行到查询视图的纯行映射器

import {
  MAX_STATUS_OBSERVABILITY_WARNINGS,
  clipAllowedValuesForDisplay,
  clipDisplayConfigValue,
  isConfigVerificationStatus,
  isHermesGatewayState,
  sanitizeRunLiveness,
  type ActiveRunSummary,
  type ConfigDiagnosticEntry,
  type ConfigDiagnosticsSnapshot,
  type HermesGatewayState,
  type RunAccess,
  type RunLiveness,
  type RunStatus,
  type SendState,
  type StopEvidence,
} from '@ovsr/protocol';
import { parseJsonObject } from './db-types.ts';
import type { RunStatusView, WorkspaceView } from './queries-types.ts';

const MAX_STATUS_WARNING_CHARS = 160;
const DIAGNOSTIC_SLOT_KEYS = ['model', 'effort', 'mode', 'sandbox'] as const;

export interface RunObservabilitySummary {
  readonly configDiagnostics?: ConfigDiagnosticsSnapshot;
  readonly sandbox?: string;
  readonly gatewayState?: HermesGatewayState;
  readonly liveness?: RunLiveness;
  readonly warnings?: readonly string[];
}

const MAX_DISPLAY_DIAG_VALUE_CHARS = 128;

function readTrimmedString(value: unknown, maxChars?: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (maxChars !== undefined && trimmed.length > maxChars) {
    return trimmed.slice(0, maxChars);
  }
  return trimmed;
}

function sanitizeConfigDiagnosticEntry(raw: unknown): ConfigDiagnosticEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Readonly<Record<string, unknown>>;
  if (!isConfigVerificationStatus(rec['status'])) return undefined;
  const requested = readTrimmedString(rec['requested'], MAX_DISPLAY_DIAG_VALUE_CHARS);
  const observed = readTrimmedString(rec['observed'], MAX_DISPLAY_DIAG_VALUE_CHARS);
  const rawAllowed = Array.isArray(rec['allowedValues'])
    ? rec['allowedValues'].filter((item): item is string => typeof item === 'string')
    : undefined;
  const clipped = rawAllowed ? clipAllowedValuesForDisplay(rawAllowed) : null;
  const truncated =
    rec['allowedValuesTruncated'] === true || (clipped !== null && clipped.truncated);
  const rawTotal = rec['allowedValuesTotal'];
  const total =
    typeof rawTotal === 'number' && Number.isSafeInteger(rawTotal) && rawTotal >= 0
      ? rawTotal
      : clipped?.total;

  return {
    requested,
    observed,
    status: rec['status'],
    ...(clipped && clipped.values.length > 0 ? { allowedValues: clipped.values } : {}),
    ...(truncated && total !== undefined
      ? { allowedValuesTruncated: true, allowedValuesTotal: total }
      : {}),
  };
}

function sanitizeConfigDiagnosticsSnapshot(raw: unknown): ConfigDiagnosticsSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Readonly<Record<string, unknown>>;
  const out: Record<string, ConfigDiagnosticEntry> = {};
  for (const key of DIAGNOSTIC_SLOT_KEYS) {
    const entry = sanitizeConfigDiagnosticEntry(rec[key]);
    if (entry) out[key] = entry;
  }
  return Object.keys(out).length > 0 ? (out as ConfigDiagnosticsSnapshot) : undefined;
}

function extractObservedSandboxString(binding: Readonly<Record<string, unknown>>): string | undefined {
  const observed = binding['observed'];
  if (!observed || typeof observed !== 'object' || Array.isArray(observed)) return undefined;
  const rawSandbox = (observed as Readonly<Record<string, unknown>>)['sandbox'];
  const direct = readTrimmedString(rawSandbox, MAX_DISPLAY_DIAG_VALUE_CHARS);
  if (direct) return direct;
  if (rawSandbox && typeof rawSandbox === 'object' && !Array.isArray(rawSandbox)) {
    const sRec = rawSandbox as Readonly<Record<string, unknown>>;
    return (
      readTrimmedString(sRec['type'], MAX_DISPLAY_DIAG_VALUE_CHARS) ??
      readTrimmedString(sRec['mode'], MAX_DISPLAY_DIAG_VALUE_CHARS) ??
      readTrimmedString(sRec['kind'], MAX_DISPLAY_DIAG_VALUE_CHARS) ??
      undefined
    );
  }
  return undefined;
}

function extractBoundedWarnings(
  resultObj: Readonly<Record<string, unknown>> | null,
): readonly string[] | undefined {
  const raw = resultObj?.['warnings'];
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clipped = clipDisplayConfigValue(item, MAX_STATUS_WARNING_CHARS).text;
    if (clipped.length === 0 || seen.has(clipped)) continue;
    seen.add(clipped);
    out.push(clipped);
    if (out.length >= MAX_STATUS_OBSERVABILITY_WARNINGS) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * 专供 view='status' 提取轻量观测摘要（严禁注入 list(compact) / case_list）：
 * - configDiagnostics（来自 binding_json）；
 * - sandbox（来自 binding.observed）；
 * - gatewayState（来自 binding_json，如有）；
 * - liveness（来自 result_json，仅白名单时间戳/阶段/类别/远端状态）；
 * - warnings（来自 result_json，有界 <= 8 条）。
 */
export function extractRunObservabilitySummary(
  row: Record<string, unknown>,
  resolvedBinding?: Readonly<Record<string, unknown>>,
): RunObservabilitySummary {
  const binding =
    resolvedBinding ??
    (typeof row['binding_json'] === 'string' ? parseJsonObject(row['binding_json']) : {});
  const resultObj =
    typeof row['result_json'] === 'string' ? parseJsonObject(row['result_json']) : null;

  const configDiagnostics = sanitizeConfigDiagnosticsSnapshot(binding['configDiagnostics']);
  const sandbox = extractObservedSandboxString(binding);
  const gatewayState = isHermesGatewayState(binding['gatewayState'])
    ? binding['gatewayState']
    : undefined;
  const liveness = sanitizeRunLiveness(resultObj?.['liveness']);
  const warnings = extractBoundedWarnings(resultObj);

  return {
    ...(configDiagnostics ? { configDiagnostics } : {}),
    ...(sandbox ? { sandbox } : {}),
    ...(gatewayState ? { gatewayState } : {}),
    ...(liveness ? { liveness } : {}),
    ...(warnings ? { warnings } : {}),
  };
}

/** 专供 view='case_status' 将当前段在途 runs 行映射为轻量 ActiveRunSummary（不依赖 selectedReports）。 */
export function mapActiveRunRowToSummary(row: Record<string, unknown>): ActiveRunSummary {
  const resultObj =
    typeof row['result_json'] === 'string' ? parseJsonObject(row['result_json']) : null;
  const liveness = sanitizeRunLiveness(resultObj?.['liveness']);
  return {
    runId: String(row['id']),
    memberId: String(row['member_id']),
    status: String(row['status']),
    activityText: (row['activity_text'] as string | null) ?? null,
    updatedAt: String(row['updated_at']),
    ...(liveness ? { liveness } : {}),
  };
}

export function mapRunRowToStatus(row: Record<string, unknown>): RunStatusView {
  const resultObj =
    typeof row['result_json'] === 'string' ? parseJsonObject(row['result_json']) : null;
  const rawEvidence = resultObj?.['stopEvidence'];
  const stopEvidence =
    rawEvidence && typeof rawEvidence === 'object' ? (rawEvidence as StopEvidence) : null;
  const status = row['status'] as RunStatus;
  const releasedAt = (row['released_at'] as string | null) ?? null;
  const rawOrigStatus = resultObj?.['originalStatus'];
  const rawOrigReason = resultObj?.['originalReason'];
  const originalStatus =
    typeof rawOrigStatus === 'string' && rawOrigStatus.trim().length > 0
      ? rawOrigStatus.trim()
      : null;
  const originalReason =
    typeof rawOrigReason === 'string' && rawOrigReason.trim().length > 0
      ? rawOrigReason.trim()
      : null;

  return {
    runId: String(row['id']),
    caseId: String(row['case_id']),
    segment: Number(row['segment']),
    memberId: String(row['member_id']),
    adapter: String(row['adapter']),
    purpose: String(row['purpose']),
    access: row['access'] as RunAccess,
    instanceId: String(row['instance_id']),
    status,
    reason: (row['reason'] as string | null) ?? null,
    sendState: row['send_state'] as SendState,
    turnId: (row['turn_id'] as string | null) ?? null,
    activityText: (row['activity_text'] as string | null) ?? null,
    isUnresolvedUnknown: status === 'unknown' && releasedAt === null,
    stopEvidence,
    ...(originalStatus ? { originalStatus } : {}),
    ...(originalReason ? { originalReason } : {}),
    createdAt: String(row['created_at']),
    startedAt: (row['started_at'] as string | null) ?? null,
    updatedAt: String(row['updated_at']),
    endedAt: (row['ended_at'] as string | null) ?? null,
    releasedAt,
  };
}

export function mapWorkspaceRow(row: Record<string, unknown>): WorkspaceView {
  return {
    id: String(row['id']),
    checkoutKey: String(row['checkout_key']),
    checkoutRoot: String(row['checkout_root']),
    repoKey: String(row['repo_key']),
    kind: String(row['kind']),
    baseCommit: (row['base_commit'] as string | null) ?? null,
    ownerCaseId: (row['owner_case_id'] as string | null) ?? null,
    writerRunId: (row['writer_run_id'] as string | null) ?? null,
    lifecycle: parseJsonObject(row['lifecycle_json'] as string),
  };
}
