// packages/sidecar/src/settlement-diagnostics.ts — 统一终态降级裁决、未启动绑定判定与脱敏限长诊断落盘

import {
  mergeRunLiveness,
  resolveUnsettledStopReason,
  sanitizeRunLiveness,
  stripTopLevelOvsrActionFences,
  type DriverRunOutcomePort,
  type ReviewBasis,
  type RunLiveness,
  type RunStatusSnapshotPort,
  type StopEvidence,
  type StoreSettlementPortInput,
  type TerminalRunStatus,
  type WorktreeFreezeResult,
} from '@ovsr/protocol';
import { isStopEvidenceSettled } from '@ovsr/platform';
import { sanitizeEngineLogText } from './agy-session-cleanup.ts';

export const DIAGNOSTIC_MESSAGE_MAX_CHARS = 512;
export const SETTLEMENT_SUMMARY_PREVIEW_LIMIT = 180;
export const SETTLEMENT_REPORT_PREVIEW_LIMIT = 400;

export function truncateSettlementText(text: string | undefined, maxChars: number): string | undefined {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
}

/**
 * 单源计算结算摘要（<= 180 字）与预览（<= 400 字）：
 * 回落 rawReport 时复用权威剥离函数剔除顶层 ovsr-action 围栏（纯动作围栏回落为空），
 * 避免驱动省略 summary/preview 或纯围栏报告经 Sidecar 透出到账本与看板投影。
 */
export function resolveSettlementPreviews(input: {
  readonly summary?: string;
  readonly preview?: string;
  readonly rawReport?: string;
}): { readonly summary: string | undefined; readonly preview: string | undefined } {
  const needRawFallback = input.summary === undefined || input.preview === undefined;
  const strippedRaw =
    needRawFallback && typeof input.rawReport === 'string'
      ? stripTopLevelOvsrActionFences(input.rawReport)
      : undefined;
  const fallbackRaw =
    strippedRaw !== undefined && strippedRaw.length > 0 ? strippedRaw : undefined;
  const summary = truncateSettlementText(
    input.summary ?? fallbackRaw,
    SETTLEMENT_SUMMARY_PREVIEW_LIMIT,
  );
  const preview = truncateSettlementText(
    input.preview ?? fallbackRaw ?? input.summary,
    SETTLEMENT_REPORT_PREVIEW_LIMIT,
  );
  return { summary, preview };
}

/** 合并来自 handle.stop() 与 handle.wait() 的停稳证据：任何未停稳证据绝对优先，绝不丢弃。 */
export function mergeStopEvidence(
  fromStop: StopEvidence | null | undefined,
  fromOutcome: StopEvidence | null | undefined,
): StopEvidence | null {
  if (fromStop && !isStopEvidenceSettled(fromStop)) return fromStop;
  if (fromOutcome && !isStopEvidenceSettled(fromOutcome)) return fromOutcome;
  return fromStop ?? fromOutcome ?? null;
}

/**
 * 共享未启动绑定判定（同时覆盖交付产物归档与单发/多成员终态结算）：
 * 仅当 sendState === 'bound' 且 startedAt === null 且 turnId === null/undefined 时，才视为尚未投递的绑定态。
 */
export function isUnstartedBoundRun(
  current: Pick<RunStatusSnapshotPort, 'sendState' | 'startedAt' | 'turnId'> | null | undefined,
): boolean {
  return (
    current !== null &&
    current !== undefined &&
    current.sendState === 'bound' &&
    current.startedAt === null &&
    (current.turnId === null || current.turnId === undefined)
  );
}

/** 脱敏并限长单条诊断消息（<= 512 字符），空输入返回 undefined。 */
export function sanitizeDiagnosticMessage(
  raw: unknown,
  maxChars: number = DIAGNOSTIC_MESSAGE_MAX_CHARS,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const cleaned = sanitizeEngineLogText(raw, maxChars);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** 汇总并去重多路诊断文本（绝不落盘原始 reportText 或私密凭据），统一限长 <= 512 字符。 */
export function composeDiagnosticMessage(
  parts: readonly unknown[],
  maxChars: number = DIAGNOSTIC_MESSAGE_MAX_CHARS,
): string | undefined {
  const unique: string[] = [];
  for (const part of parts) {
    const cleaned = sanitizeDiagnosticMessage(part, maxChars);
    if (!cleaned) continue;
    if (!unique.includes(cleaned)) {
      unique.push(cleaned);
    }
  }
  if (unique.length === 0) return undefined;
  const joined = unique.join('; ');
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(1, maxChars - 1))}…`;
}

export interface ResolveOutcomeSettlementInput {
  readonly current: Pick<RunStatusSnapshotPort, 'sendState' | 'startedAt' | 'turnId'>;
  readonly outcome: DriverRunOutcomePort;
  readonly recordedStopEvidence: StopEvidence | undefined;
  readonly stopError?: string | null;
  readonly stopErrored?: boolean;
  readonly artifactPath: string | null;
  readonly artifactWriteFailed: boolean;
  readonly artifactErrorMsg?: string | undefined;
  readonly freezeResult?: WorktreeFreezeResult | null;
  readonly reviewBasis?: ReviewBasis | null;
  readonly summary?: string | undefined;
  readonly preview?: string | undefined;
  /** 多成员保持同步写入 artifactPath 与 reportPath；单发保持既有 artifactPath 口径。 */
  readonly includeReportPathAlias?: boolean;
  /** 若驱动未返回 toolEvents 且节流器回收了最后快照，可作异常兜底。 */
  readonly fallbackToolEvents?: readonly Readonly<Record<string, unknown>>[];
  /** 节流器回收的末窗活性快照（与驱动终态 result.liveness 合并，驱动终态显式字段优先）。 */
  readonly fallbackLiveness?: RunLiveness;
}

export interface ResolvedOutcomeSettlement {
  readonly isUnstartedBound: boolean;
  readonly isPreStartBlocked: boolean;
  readonly isCancelledBeforeSend: boolean;
  readonly mergedEvidence: StopEvidence | null;
  readonly hasUnsettledEvidence: boolean;
  readonly effectiveStatus: TerminalRunStatus;
  readonly effectiveReason: string | null;
  readonly refundBudget: boolean;
  readonly resultPayload: Record<string, unknown>;
}

/**
 * 统一终态降级裁决、停稳证据合并与结构化 result 构造（由单发与多成员共同复用）：
 * - 先保留驱动已有 result.originalStatus / originalReason；
 * - 仅当 Sidecar 侧发生新降级（unknown / artifact_write_failed）且尚未记录原始状态时补录；
 * - 将非空 outcome.message / artifactError / stopError 脱敏限长（<= 512 字符）写入 result.diagnosticMessage；
 * - 严禁将 reportText 原文落库，严禁把 diagnosticMessage 塞入 ExitFact 8 键。
 */
export function resolveOutcomeSettlement(
  input: ResolveOutcomeSettlementInput,
): ResolvedOutcomeSettlement {
  const {
    current,
    outcome,
    recordedStopEvidence,
    stopError,
    stopErrored,
    artifactPath,
    artifactWriteFailed,
    artifactErrorMsg,
    freezeResult,
    reviewBasis,
    summary,
    preview,
    includeReportPathAlias,
    fallbackToolEvents,
    fallbackLiveness,
  } = input;

  const isUnstartedBound = isUnstartedBoundRun(current);
  const isPreStartBlocked =
    outcome.preStartBlocked === true && (current.sendState === 'none' || isUnstartedBound);
  const isCancelledBeforeSend =
    outcome.status === 'cancelled' &&
    outcome.reason === 'cancelled_before_send' &&
    current.sendState === 'none';

  const sanitizedStopError = sanitizeDiagnosticMessage(stopError);
  const hasStopError = Boolean(sanitizedStopError) || stopErrored === true;
  const mergedEvidence = mergeStopEvidence(recordedStopEvidence, outcome.stopEvidence);
  const hasUnsettledEvidence =
    hasStopError || (mergedEvidence !== null && !isStopEvidenceSettled(mergedEvidence));

  const preStatus: TerminalRunStatus = outcome.status;
  const preReason: string | null = isPreStartBlocked
    ? (outcome.reason ?? 'pre_start_blocked')
    : (outcome.reason ?? null);

  let effectiveStatus: TerminalRunStatus = preStatus;
  let effectiveReason: string | null = preReason;
  let sidecarDegraded = false;

  if (hasUnsettledEvidence) {
    effectiveStatus = 'unknown';
    effectiveReason = resolveSidecarUnsettledReason(
      preStatus,
      preReason,
      mergedEvidence,
      hasStopError,
    );
    sidecarDegraded = true;
  } else if (artifactWriteFailed && effectiveStatus === 'completed') {
    effectiveStatus = 'failed';
    effectiveReason = 'artifact_write_failed';
    sidecarDegraded = true;
  } else if (
    outcome.deferredEmptyOutputCheck === true &&
    effectiveStatus === 'completed' &&
    outcome.endTurnReceived === true &&
    (outcome.reportText ?? '').trim().length === 0 &&
    !(reviewBasis?.kind === 'frozen' && reviewBasis.hasChanges === true)
  ) {
    effectiveStatus = 'failed';
    effectiveReason = 'empty_output';
    sidecarDegraded = true;
  }

  const refundBudget = !hasUnsettledEvidence && (isPreStartBlocked || isCancelledBeforeSend);

  const resultPayload: Record<string, unknown> = {};
  if (outcome.result) {
    for (const [key, value] of Object.entries(outcome.result)) {
      if (
        key === 'reportText' ||
        key === 'stopEvidence' ||
        key === 'ovsrAction' ||
        key === 'reportBytes'
      ) {
        continue;
      }
      if (value !== undefined) {
        resultPayload[key] = value;
      }
    }
  }

  // 保留驱动已有 originalStatus / originalReason，仅当 Sidecar 侧发生新降级且尚未记录原始状态时补录
  const hasExistingOriginalStatus =
    typeof resultPayload['originalStatus'] === 'string' &&
    resultPayload['originalStatus'].trim().length > 0;
  const hasExistingOriginalReason =
    typeof resultPayload['originalReason'] === 'string' &&
    resultPayload['originalReason'].trim().length > 0;
  const didDegrade =
    sidecarDegraded && (effectiveStatus !== preStatus || effectiveReason !== preReason);
  if (didDegrade) {
    if (!hasExistingOriginalStatus && preStatus !== 'unknown') {
      resultPayload['originalStatus'] = preStatus;
    }
    if (!hasExistingOriginalReason && preReason !== null) {
      resultPayload['originalReason'] = preReason;
    }
  }

  const diagnosticMessage = composeDiagnosticMessage([
    typeof resultPayload['diagnosticMessage'] === 'string'
      ? resultPayload['diagnosticMessage']
      : undefined,
    outcome.message,
    sidecarDegraded && effectiveReason === 'empty_output'
      ? 'ACP 隔离写轮正常结束，但既无正文输出也无相对前版的新增冻结变更。'
      : undefined,
    artifactWriteFailed ? artifactErrorMsg : undefined,
    sanitizedStopError,
  ]);
  if (diagnosticMessage !== undefined) {
    resultPayload['diagnosticMessage'] = diagnosticMessage;
  } else {
    delete resultPayload['diagnosticMessage'];
  }

  if (outcome.usageSummary && resultPayload['usageSummary'] === undefined) {
    resultPayload['usageSummary'] = outcome.usageSummary;
  }
  if (
    resultPayload['toolEvents'] === undefined &&
    fallbackToolEvents &&
    fallbackToolEvents.length > 0
  ) {
    resultPayload['toolEvents'] = [...fallbackToolEvents];
  }
  const mergedLiveness = mergeRunLiveness(fallbackLiveness, resultPayload['liveness']);
  if (mergedLiveness !== undefined) {
    resultPayload['liveness'] = mergedLiveness;
  } else {
    delete resultPayload['liveness'];
  }
  if (summary !== undefined) resultPayload['summary'] = summary;
  if (preview !== undefined) resultPayload['preview'] = preview;
  if (artifactPath !== null) {
    resultPayload['artifactPath'] = artifactPath;
    if (includeReportPathAlias) {
      resultPayload['reportPath'] = artifactPath;
    }
    if (!artifactWriteFailed && typeof outcome.reportText === 'string') {
      resultPayload['reportBytes'] = Buffer.byteLength(outcome.reportText, 'utf8');
    }
  }
  if (outcome.endTurnReceived === true) resultPayload['endTurnReceived'] = true;
  if (reviewBasis) resultPayload['reviewBasis'] = reviewBasis;
  if (freezeResult) {
    resultPayload['filesPath'] = freezeResult.filesPath;
    resultPayload['diffPath'] = freezeResult.diffPath;
    resultPayload['manifest'] = freezeResult.manifest;
    if (freezeResult.beforeImages.length > 0) {
      resultPayload['beforeImages'] = freezeResult.beforeImages;
    }
    if (freezeResult.afterImages.length > 0) {
      resultPayload['afterImages'] = freezeResult.afterImages;
    }
  }
  if (artifactWriteFailed) {
    resultPayload['artifactError'] = sanitizeDiagnosticMessage(
      artifactErrorMsg,
      SETTLEMENT_REPORT_PREVIEW_LIMIT,
    );
  }

  return {
    isUnstartedBound,
    isPreStartBlocked,
    isCancelledBeforeSend,
    mergedEvidence,
    hasUnsettledEvidence,
    effectiveStatus,
    effectiveReason,
    refundBudget,
    resultPayload,
  };
}

function resolveSidecarUnsettledReason(
  preStatus: TerminalRunStatus,
  preReason: string | null,
  evidence: StopEvidence | null,
  hasStopError: boolean,
): string {
  const normalizedResidualRisk =
    typeof evidence?.residualRisk === 'string' && evidence.residualRisk.trim().length > 0
      ? evidence.residualRisk.trim()
      : null;
  const normalizedPreReason =
    typeof preReason === 'string' && preReason.trim().length > 0 ? preReason.trim() : null;
  const preserveUpperUnknownReason =
    preStatus === 'unknown' &&
    normalizedResidualRisk === null &&
    normalizedPreReason !== null &&
    !(hasStopError && normalizedPreReason === 'stop_proof_incomplete');
  return preserveUpperUnknownReason
    ? normalizedPreReason
    : resolveUnsettledStopReason({
        residualRisk: normalizedResidualRisk,
        stopErrored: hasStopError,
      });
}

/** 构造 single Run 早退结算事务载荷（含 stopError 降级、脱敏 diagnosticMessage 与最后活动快照补存）。 */
export function buildEarlyExitSettlementInput(params: {
  readonly runId: string;
  readonly instanceId: string;
  readonly current: Pick<RunStatusSnapshotPort, 'sendState' | 'startedAt' | 'turnId'>;
  readonly kind: 'cancelled_before_send' | 'start_failure' | 'pre_start_blocked';
  readonly reason: string;
  readonly message: string;
  readonly stopEvidence: StopEvidence | null;
  readonly stopError?: string | null;
  readonly lastToolEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly lastLiveness?: RunLiveness;
}): StoreSettlementPortInput {
  const {
    runId,
    instanceId,
    current,
    kind,
    reason,
    message,
    stopEvidence,
    stopError,
    lastToolEvents,
    lastLiveness,
  } = params;
  const isBeforeSend = current.sendState === 'none';
  const isUnstartedBound = isUnstartedBoundRun(current);
  const preStatus: TerminalRunStatus =
    kind === 'cancelled_before_send'
      ? 'cancelled'
      : kind === 'pre_start_blocked'
        ? 'blocked'
        : 'unknown';
  const preReason =
    kind === 'cancelled_before_send'
      ? isBeforeSend
        ? 'cancelled_before_send'
        : 'cancelled_after_send'
      : reason;

  const sanitizedStopError = sanitizeDiagnosticMessage(stopError);
  const hasStopError = Boolean(sanitizedStopError);
  const hasUnsettled =
    hasStopError || (stopEvidence !== null && !isStopEvidenceSettled(stopEvidence));

  let effectiveStatus: TerminalRunStatus = preStatus;
  let effectiveReason = preReason;
  if (hasUnsettled) {
    effectiveStatus = 'unknown';
    effectiveReason = resolveSidecarUnsettledReason(preStatus, preReason, stopEvidence, hasStopError);
  }

  const isPreStartBlocked =
    kind === 'pre_start_blocked' && (isBeforeSend || isUnstartedBound);
  const refundBudget =
    !hasUnsettled &&
    (kind === 'cancelled_before_send'
      ? isBeforeSend
      : kind === 'pre_start_blocked'
        ? isPreStartBlocked
        : false);

  const sanitizedMessage = sanitizeDiagnosticMessage(message, DIAGNOSTIC_MESSAGE_MAX_CHARS);
  const resultPayload: Record<string, unknown> = {
    summary: truncateSettlementText(sanitizedMessage, SETTLEMENT_SUMMARY_PREVIEW_LIMIT),
    ...(kind !== 'cancelled_before_send'
      ? { error: truncateSettlementText(sanitizedMessage, SETTLEMENT_REPORT_PREVIEW_LIMIT) }
      : {}),
  };
  if (hasUnsettled && (effectiveStatus !== preStatus || effectiveReason !== preReason)) {
    if (preStatus !== 'unknown') {
      resultPayload['originalStatus'] = preStatus;
    }
    resultPayload['originalReason'] = preReason;
  }
  const diagnosticMessage = composeDiagnosticMessage([message, sanitizedStopError]);
  if (diagnosticMessage !== undefined) {
    resultPayload['diagnosticMessage'] = diagnosticMessage;
  }
  if (lastToolEvents && lastToolEvents.length > 0) {
    resultPayload['toolEvents'] = [...lastToolEvents];
  }
  const sanitizedLiveness = sanitizeRunLiveness(lastLiveness);
  if (sanitizedLiveness !== undefined) {
    resultPayload['liveness'] = sanitizedLiveness;
  }

  return {
    runId,
    instanceId,
    status: effectiveStatus,
    reason: effectiveReason,
    ...(kind === 'pre_start_blocked' ? { preStartBlocked: isPreStartBlocked } : {}),
    refundBudget,
    stopEvidence,
    result: resultPayload,
    deliveryPayload: null,
  };
}
