// packages/mcp/src/wait-projection.ts — overseer_wait 与 overseer_submit_wait 共用的纯 5 态 WaitItem 投影

import {
  ERROR_CODES,
  MAX_STATUS_OBSERVABILITY_WARNINGS,
  clipAllowedValuesForDisplay,
  clipDisplayConfigValue,
  isActiveRunStatus,
  isTerminalRunStatus,
  sanitizeRunLiveness,
  type ActiveRunSummary,
  type CaseStatusSnapshotPort,
  type ConfigDiagnosticEntry,
  type ConfigDiagnosticsSnapshot,
  type PublicErrorCode,
  type RunStatusSnapshotPort,
  type WaitItem,
} from '@ovsr/protocol';
import { buildCompactExit, dedupeStrings } from './wait-validate.ts';

const WAIT_MAX_ACTIVE_RUNS = 8;
const WAIT_MAX_ACTIVITY_CHARS = 160;
const WAIT_MAX_WARNING_CHARS = 160;
const WAIT_MAX_DIAGNOSTIC_ALLOWED_VALUES = 16;

function projectCompactWarnings(warnings: readonly string[] | undefined): readonly string[] | undefined {
  if (!Array.isArray(warnings) || warnings.length === 0) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const w of warnings) {
    if (typeof w !== 'string') continue;
    const clipped = clipDisplayConfigValue(w, WAIT_MAX_WARNING_CHARS).text;
    if (clipped.length === 0 || seen.has(clipped)) continue;
    seen.add(clipped);
    out.push(clipped);
    if (out.length >= MAX_STATUS_OBSERVABILITY_WARNINGS) break;
  }
  return out.length > 0 ? out : undefined;
}

function projectCompactConfigDiagnostics(
  diag: ConfigDiagnosticsSnapshot | undefined,
): ConfigDiagnosticsSnapshot | undefined {
  if (!diag || typeof diag !== 'object') return undefined;
  const out: Record<string, ConfigDiagnosticEntry> = {};
  for (const key of ['model', 'effort', 'mode', 'sandbox'] as const) {
    const entry = diag[key];
    if (!entry) continue;
    const includeAllowed = entry.status !== 'confirmed' && Array.isArray(entry.allowedValues);
    const clippedAllowed = includeAllowed
      ? clipAllowedValuesForDisplay(entry.allowedValues, {
          maxItems: WAIT_MAX_DIAGNOSTIC_ALLOWED_VALUES,
        })
      : null;
    const truncated =
      entry.allowedValuesTruncated === true || (clippedAllowed !== null && clippedAllowed.truncated);
    out[key] = {
      requested: entry.requested,
      observed: entry.observed,
      status: entry.status,
      ...(clippedAllowed && clippedAllowed.values.length > 0
        ? { allowedValues: clippedAllowed.values }
        : {}),
      ...(includeAllowed && truncated
        ? {
            allowedValuesTruncated: true,
            allowedValuesTotal: entry.allowedValuesTotal ?? clippedAllowed?.total,
          }
        : {}),
    };
  }
  return Object.keys(out).length > 0 ? (out as ConfigDiagnosticsSnapshot) : undefined;
}

function projectCompactActiveRuns(
  activeRuns: readonly ActiveRunSummary[] | undefined,
): readonly ActiveRunSummary[] | undefined {
  if (!Array.isArray(activeRuns) || activeRuns.length === 0) return undefined;
  const out: ActiveRunSummary[] = [];
  for (const item of activeRuns) {
    if (!item || typeof item.runId !== 'string' || item.runId.length === 0) continue;
    const activityText =
      typeof item.activityText === 'string'
        ? clipDisplayConfigValue(item.activityText, WAIT_MAX_ACTIVITY_CHARS).text || null
        : null;
    const liveness = sanitizeRunLiveness(item.liveness);
    out.push({
      runId: item.runId,
      memberId: item.memberId,
      status: item.status,
      activityText,
      updatedAt: item.updatedAt,
      ...(liveness ? { liveness } : {}),
    });
    if (out.length >= WAIT_MAX_ACTIVE_RUNS) break;
  }
  return out.length > 0 ? out : undefined;
}

type RunStatusWithOriginal = RunStatusSnapshotPort & {
  readonly originalStatus?: string | null;
  readonly originalReason?: string | null;
};

const SYMBOLIC_REASON_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

export type WaitStatusQueryOutcome<T> =
  | { readonly ok: true; readonly data: T | null }
  | {
      readonly ok: false;
      readonly code: PublicErrorCode;
      readonly timedOut: boolean;
      readonly transient?: boolean;
    };

/**
 * 仅为可见且未释放 unknown Run 生成精简短原因码链（如 descendants_unverified（原：blocked/interaction_unavailable））。
 * 严禁透传长 diagnosticMessage 或自由文本停止备注（仅允许有限长度符号原因码）。
 */
export function formatUnresolvedUnknownSummary(
  run: RunStatusSnapshotPort,
): string | undefined {
  if (run.status !== 'unknown' || !run.isUnresolvedUnknown) {
    return undefined;
  }
  const extra = run as RunStatusWithOriginal;
  const origStatus =
    typeof extra.originalStatus === 'string' &&
    SYMBOLIC_REASON_CODE_RE.test(extra.originalStatus.trim())
      ? extra.originalStatus.trim()
      : undefined;
  const rawReason = typeof extra.originalReason === 'string' ? extra.originalReason.trim() : '';
  const origReason = SYMBOLIC_REASON_CODE_RE.test(rawReason) ? rawReason : undefined;
  if (!origStatus && !origReason) {
    return undefined;
  }
  const originPart =
    origStatus && origReason ? `${origStatus}/${origReason}` : (origStatus ?? origReason!);
  const head =
    typeof run.reason === 'string' && run.reason.trim().length > 0 ? run.reason.trim() : 'unknown';
  return `${head}（原：${originPart}）`;
}

/** 无副作用纯投影：将单次 Run 状态查询结果投影为规范 5 态 WaitItem。 */
export function projectRunWaitItem(params: {
  readonly ref: string;
  readonly runId: string;
  readonly outcome: WaitStatusQueryOutcome<RunStatusSnapshotPort> | undefined;
  readonly isFinalVerify: boolean;
}): WaitItem {
  const { ref, runId, outcome, isFinalVerify } = params;
  if (!outcome || !outcome.ok) {
    // 轮询期（非终核）遇瞬时 IPC 读错保持 pending，绝不提前满足 any 或伪造终态
    if (!isFinalVerify && outcome && !outcome.ok && outcome.transient) {
      return {
        ref,
        kind: 'run',
        state: 'pending',
        runId,
      };
    }
    return {
      ref,
      kind: 'run',
      state: 'error',
      runId,
      errorCode: outcome && !outcome.ok ? outcome.code : ERROR_CODES.INTERNAL_ERROR,
      reason:
        outcome && !outcome.ok && outcome.timedOut
          ? isFinalVerify
            ? 'final_verify_timeout'
            : 'query_timeout'
          : 'query_failed',
    };
  }
  if (!outcome.data) {
    return {
      ref,
      kind: 'run',
      state: 'error',
      runId,
      errorCode: ERROR_CODES.NOT_FOUND,
      reason: 'run_not_found',
    };
  }

  const run = outcome.data;
  const unresolved = run.isUnresolvedUnknown ? [run.runId] : undefined;

  if (isActiveRunStatus(run.status)) {
    const liveness = sanitizeRunLiveness(run.liveness);
    return {
      ref,
      kind: 'run',
      state: 'pending',
      runId: run.runId,
      ...(run.workerId ? { workerId: run.workerId } : {}),
      caseId: run.caseId,
      segment: run.segment,
      ...(run.workerRevision !== undefined ? { revision: run.workerRevision } : {}),
      status: run.status,
      ...(run.reason ? { reason: run.reason } : {}),
      ...(run.activityText ? { summary: run.activityText } : {}),
      ...(typeof run.updatedAt === 'string' && run.updatedAt.length > 0
        ? { updatedAt: run.updatedAt }
        : {}),
      ...(liveness ? { liveness } : {}),
    };
  }
  if (isTerminalRunStatus(run.status)) {
    const unknownSummary = formatUnresolvedUnknownSummary(run);
    const warnings = projectCompactWarnings(run.warnings);
    const configDiagnostics = projectCompactConfigDiagnostics(run.configDiagnostics);
    return {
      ref,
      kind: 'run',
      state: 'settled',
      runId: run.runId,
      ...(run.workerId ? { workerId: run.workerId } : {}),
      caseId: run.caseId,
      segment: run.segment,
      ...(run.workerRevision !== undefined ? { revision: run.workerRevision } : {}),
      status: run.status,
      ...(run.reason ? { reason: run.reason } : {}),
      ...(unknownSummary ? { summary: unknownSummary } : {}),
      ...(run.executionSummary ? { executionSummary: run.executionSummary } : {}),
      ...(warnings ? { warnings } : {}),
      ...(configDiagnostics ? { configDiagnostics } : {}),
      ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
    };
  }
  return {
    ref,
    kind: 'run',
    state: 'error',
    runId: run.runId,
    errorCode: ERROR_CODES.INTERNAL_ERROR,
    reason: 'invalid_run_status',
  };
}

/** 无副作用纯投影：将单次 Case 状态查询结果按锁段语义投影为规范 5 态 WaitItem（旧段 superseded 严禁串入新段 exit）。 */
export function projectCaseWaitItem(params: {
  readonly caseId: string;
  readonly targetSegment: number;
  readonly targetWaitId?: string;
  readonly outcome: WaitStatusQueryOutcome<CaseStatusSnapshotPort> | undefined;
  readonly isFinalVerify: boolean;
}): WaitItem {
  const { caseId, targetSegment, outcome, isFinalVerify } = params;
  const targetWaitId = params.targetWaitId ?? `${caseId}.s${targetSegment}`;

  if (!outcome || !outcome.ok) {
    // 轮询期（非终核）遇瞬时 IPC 读错保持 pending，绝不提前满足 any 或伪造终态
    if (!isFinalVerify && outcome && !outcome.ok && outcome.transient) {
      return {
        ref: targetWaitId,
        kind: 'case',
        state: 'pending',
        caseId,
        segment: targetSegment,
        waitId: targetWaitId,
      };
    }
    return {
      ref: targetWaitId,
      kind: 'case',
      state: 'error',
      caseId,
      segment: targetSegment,
      waitId: targetWaitId,
      errorCode: outcome && !outcome.ok ? outcome.code : ERROR_CODES.INTERNAL_ERROR,
      reason:
        outcome && !outcome.ok && outcome.timedOut
          ? isFinalVerify
            ? 'final_verify_timeout'
            : 'query_timeout'
          : 'query_failed',
    };
  }
  if (!outcome.data) {
    return {
      ref: targetWaitId,
      kind: 'case',
      state: 'error',
      caseId,
      segment: targetSegment,
      waitId: targetWaitId,
      errorCode: ERROR_CODES.NOT_FOUND,
      reason: 'case_not_found',
    };
  }

  const c = outcome.data;
  const curSeg = c.segment;
  const unresolved = dedupeStrings(c.unresolvedRunIds);

  if (curSeg < targetSegment) {
    return {
      ref: targetWaitId,
      kind: 'case',
      state: 'error',
      caseId,
      segment: targetSegment,
      currentSegment: curSeg,
      waitId: targetWaitId,
      errorCode: ERROR_CODES.INVALID_INPUT,
      reason: 'future_segment',
    };
  }

  if (curSeg > targetSegment) {
    return {
      ref: targetWaitId,
      kind: 'case',
      state: 'superseded',
      caseId,
      segment: targetSegment,
      currentSegment: curSeg,
      waitId: targetWaitId,
      status: c.state,
      reason: 'segment_superseded',
      ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
    };
  }

  const activeRunCount =
    typeof c.activeRunCount === 'number' &&
    Number.isSafeInteger(c.activeRunCount) &&
    c.activeRunCount > 0
      ? c.activeRunCount
      : undefined;

  if (c.state === 'running') {
    const activeRuns = projectCompactActiveRuns(c.activeRuns);
    return {
      ref: targetWaitId,
      kind: 'case',
      state: 'pending',
      caseId,
      segment: targetSegment,
      currentSegment: curSeg,
      waitId: targetWaitId,
      status: c.state,
      ...(c.reason ? { reason: c.reason } : {}),
      ...(activeRunCount !== undefined ? { activeRunCount } : {}),
      ...(activeRuns ? { activeRuns } : {}),
      ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
    };
  }

  const compactExit = buildCompactExit(c, targetWaitId);
  const waitState = c.state === 'closed' ? 'settled' : 'standby';
  return {
    ref: targetWaitId,
    kind: 'case',
    state: waitState,
    caseId,
    segment: targetSegment,
    currentSegment: curSeg,
    waitId: targetWaitId,
    revision: c.revision,
    status: c.state,
    ...(c.reason ? { reason: c.reason } : {}),
    ...(activeRunCount !== undefined ? { activeRunCount } : {}),
    ...(compactExit ? { exit: compactExit } : {}),
    ...(c.selectedReports !== undefined ? { selectedReports: c.selectedReports } : {}),
    ...(unresolved ? { unresolvedRunIds: unresolved } : {}),
  };
}
