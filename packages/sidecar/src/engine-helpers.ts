// packages/sidecar/src/engine-helpers.ts — CaseEngine 辅助模块（产物落盘、证据合并、.done 信号与 pendingWakes 补发）

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DoneSignalPayload,
  DriverRunHandlePort,
  DriverRunOutcomePort,
  PendingWake,
  ReviewBasis,
  RunLiveness,
  RunStatusSnapshotPort,
  SignalsPort,
  StopEvidence,
  StoreSettlementPortInput,
  WorktreeFreezeResult,
} from '@ovsr/protocol';
import {
  evaluateWriteDelivery,
  isActiveRunStatus,
  parseOvsrAction,
  sanitizeInteractionSummary,
} from '@ovsr/protocol';
import { foldPathKey, isStopEvidenceSettled, isWithinRootWin, realpathSafe } from '@ovsr/platform';
import type { StoreHandle } from '@ovsr/store';
import type { SidecarDiagnosticRecorder } from './diagnostics-ring.ts';
import {
  DIAGNOSTIC_MESSAGE_MAX_CHARS,
  SETTLEMENT_REPORT_PREVIEW_LIMIT,
  SETTLEMENT_SUMMARY_PREVIEW_LIMIT,
  buildEarlyExitSettlementInput,
  isUnstartedBoundRun,
  mergeStopEvidence,
  resolveOutcomeSettlement,
  sanitizeDiagnosticMessage,
  truncateSettlementText,
} from './settlement-diagnostics.ts';

export const SUMMARY_PREVIEW_LIMIT = SETTLEMENT_SUMMARY_PREVIEW_LIMIT;
export const REPORT_PREVIEW_LIMIT = SETTLEMENT_REPORT_PREVIEW_LIMIT;
export const STOP_SETTLEMENT_WAIT_MS = 500;
export const SHUTDOWN_SIGNAL_WAIT_MS = 200;

export {
  DIAGNOSTIC_MESSAGE_MAX_CHARS,
  buildEarlyExitSettlementInput,
  isUnstartedBoundRun,
  mergeStopEvidence,
  resolveOutcomeSettlement,
  sanitizeDiagnosticMessage,
};

export class CancelledBeforeSendAbort extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CancelledBeforeSendAbort';
  }
}

export interface RunArtifactWriter {
  writeReport(runId: string, content: string): Promise<string | null> | string | null;
}

export interface EngineActivityCounts {
  readonly activeRuns: number;
  readonly activeCases: number;
  readonly waitingCases: number;
  readonly inFlightTasks: number;
}

export interface EngineRuntimeCounts {
  readonly activeHandles: number;
  readonly runTasks: number;
  readonly runQueues: number;
  readonly pendingHandovers: number;
  readonly peerGrants: number;
  readonly peerChildWaiters: number;
  readonly peerChildToParent: number;
}

export interface MultiSettlementExtras {
  readonly artifactPath: string | null;
  readonly artifactWriteFailed: boolean;
  readonly artifactErrorMsg: string | undefined;
  readonly freezeResult: WorktreeFreezeResult | null;
  readonly reviewBasis: ReviewBasis | null;
  readonly rawReport: string | undefined;
  readonly fallbackToolEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly fallbackLiveness?: RunLiveness;
}

export function truncateText(text: string | undefined, maxChars: number): string | undefined {
  return truncateSettlementText(text, maxChars);
}

export function isValidDriverHandle(value: unknown): value is DriverRunHandlePort {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj['runId'] === 'string' &&
    typeof obj['stop'] === 'function' &&
    typeof obj['wait'] === 'function' &&
    obj['capabilities'] !== null &&
    typeof obj['capabilities'] === 'object'
  );
}

export function raceWithTimeout(
  tasks: readonly Promise<unknown>[],
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve();
    }, timeoutMs);
    void Promise.allSettled(tasks).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export function createFsArtifactWriter(runsDir: string): RunArtifactWriter {
  const realRunsRoot = realpathSafe(runsDir);
  return {
    writeReport(runId: string, content: string): string {
      if (
        typeof runId !== 'string' ||
        runId.length === 0 ||
        runId === '.' ||
        runId === '..' ||
        /[\\/\x00-\x1f\x7f]/.test(runId)
      ) {
        throw new Error(`非法 runId，拒绝越界写入报告：${JSON.stringify(runId)}`);
      }
      const expectedDir = path.join(realRunsRoot, runId);
      if (
        !isWithinRootWin(expectedDir, realRunsRoot) ||
        foldPathKey(expectedDir) === foldPathKey(realRunsRoot)
      ) {
        throw new Error('报告目录超出 runsDir 边界，已拒绝写入。');
      }
      if (fs.existsSync(expectedDir) && fs.lstatSync(expectedDir).isSymbolicLink()) {
        throw new Error('报告目录不得为符号链接或 Junction。');
      }
      fs.mkdirSync(expectedDir, { recursive: true });
      const dir = realpathSafe(expectedDir);
      if (foldPathKey(dir) !== foldPathKey(expectedDir)) {
        throw new Error('报告目录真实路径偏离预期 runsDir 边界，已拒绝写入。');
      }
      const filePath = path.join(dir, 'report.md');
      if (fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()) {
        throw new Error('report.md 不得为符号链接。');
      }
      const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpPath, content, 'utf8');
      fs.renameSync(tmpPath, filePath);
      return filePath;
    },
  };
}

export interface ArtifactWriteOutcome {
  readonly artifactPath: string | null;
  readonly failed: boolean;
  readonly errorMessage?: string;
}

/** 事务外写冻结产物报告；失败返回显式错误，严禁静默降级为成功。 */
export async function writeFrozenReportArtifact(
  writer: RunArtifactWriter | undefined,
  runId: string,
  rawReport: string | undefined,
): Promise<ArtifactWriteOutcome> {
  if (!rawReport || !writer) {
    return { artifactPath: null, failed: false };
  }
  try {
    const written = await writer.writeReport(runId, rawReport);
    if (typeof written === 'string' && written.length > 0) {
      return { artifactPath: written, failed: false };
    }
    return { artifactPath: null, failed: true, errorMessage: '冻结产物写入器未返回有效路径。' };
  } catch (err) {
    return {
      artifactPath: null,
      failed: true,
      errorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

async function emitSingleWake(signals: SignalsPort, wake: PendingWake): Promise<void> {
  if (wake.scope === 'run') {
    await signals.writeDone(wake.runId, {
      v: 1,
      runId: wake.runId,
      status: wake.status,
      endedAt: wake.createdAt,
    });
    return;
  }
  await signals.writeDone(wake.waitId, {
    v: 1,
    runId: wake.caseId,
    status: wake.status,
    endedAt: wake.createdAt,
  });
}

/** 安全发射单条 .done 信号：写入失败时记录诊断环且不阻断上层流程。 */
export function writeDoneSignalSafe(
  signals: SignalsPort,
  id: string,
  payload: DoneSignalPayload,
  onDiagnostic?: SidecarDiagnosticRecorder,
): Promise<void> {
  return signals.writeDone(id, payload).then(
    () => undefined,
    () => {
      onDiagnostic?.('signals', 'done_signal_write_failed');
    },
  );
}

/** 补发全部未清除 pendingWakes，仅对发射成功的条目按 caseId 清除。 */
export async function flushStorePendingWakes(
  store: StoreHandle,
  signals: SignalsPort,
  onDiagnostic?: SidecarDiagnosticRecorder,
): Promise<{ readonly emitted: number; readonly failed: number }> {
  const entries = store.listPendingWakes();
  if (entries.length === 0) return { emitted: 0, failed: 0 };

  const clearedByCase = new Map<string, string[]>();
  const seenKeys = new Set<string>();
  let emitted = 0;
  let failed = 0;

  for (const entry of entries) {
    if (seenKeys.has(entry.wake.key)) continue;
    seenKeys.add(entry.wake.key);
    try {
      await emitSingleWake(signals, entry.wake);
      const list = clearedByCase.get(entry.caseId) ?? [];
      list.push(entry.wake.key);
      clearedByCase.set(entry.caseId, list);
      emitted += 1;
    } catch {
      failed += 1;
      onDiagnostic?.('pending_wakes', 'wake_signal_write_failed');
    }
  }

  for (const [caseId, wakeKeys] of clearedByCase.entries()) {
    try {
      store.clearPendingWakes({ caseId, wakeKeys });
    } catch {
      onDiagnostic?.('pending_wakes', 'clear_pending_wakes_failed');
    }
  }

  return { emitted, failed };
}

export interface SettlementSignalTarget {
  readonly runId: string;
  readonly runStatus: string;
  readonly caseId: string;
  readonly caseState: string;
}

/** 统一发射单发与多成员结算后的 Run 级与 Case 段级 .done 信号。 */
export function buildSettlementSignalTasks(
  signals: SignalsPort,
  settled: SettlementSignalTarget,
  segment: number,
  onDiagnostic?: SidecarDiagnosticRecorder,
): Promise<unknown> {
  const endedAt = new Date().toISOString();
  const tasks: Array<Promise<unknown>> = [
    writeDoneSignalSafe(
      signals,
      settled.runId,
      {
        v: 1,
        runId: settled.runId,
        status: settled.runStatus,
        endedAt,
      },
      onDiagnostic,
    ),
  ];

  const caseSignalStatus =
    settled.caseState === 'closed'
      ? 'completed'
      : settled.caseState === 'waiting'
        ? 'awaiting_human'
        : null;
  if (caseSignalStatus) {
    tasks.push(
      writeDoneSignalSafe(
        signals,
        `${settled.caseId}.s${segment}`,
        {
          v: 1,
          runId: settled.runId,
          status: caseSignalStatus,
          endedAt,
        },
        onDiagnostic,
      ),
    );
  }
  return Promise.all(tasks);
}

/** 构造 single Run 终态结算事务载荷（复用 settlement-diagnostics.ts，保留单发显式 ovsrAction 与 deliveryPayload）。 */
export function buildOutcomeSettlementInput(params: {
  readonly runId: string;
  readonly instanceId: string;
  readonly current: RunStatusSnapshotPort;
  readonly outcome: DriverRunOutcomePort;
  readonly recordedStopEvidence: StopEvidence | undefined;
  readonly stopErrored?: boolean;
  readonly stopError?: string | null;
  readonly artifactPath: string | null;
  readonly artifactWriteFailed: boolean;
  readonly artifactErrorMsg: string | undefined;
  readonly freezeResult?: WorktreeFreezeResult | null;
  readonly reviewBasis?: ReviewBasis | null;
  readonly summary: string | undefined;
  readonly preview: string | undefined;
  readonly rawReport?: string;
  readonly stoppedDuringSettlement: boolean;
  readonly fallbackToolEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly fallbackLiveness?: RunLiveness;
}): StoreSettlementPortInput {
  const {
    runId,
    instanceId,
    current,
    outcome,
    recordedStopEvidence,
    stopErrored,
    stopError,
    artifactPath,
    artifactWriteFailed,
    artifactErrorMsg,
    freezeResult,
    reviewBasis,
    summary,
    preview,
    rawReport,
    stoppedDuringSettlement,
    fallbackToolEvents,
    fallbackLiveness,
  } = params;

  const resolved = resolveOutcomeSettlement({
    current,
    outcome,
    recordedStopEvidence,
    stopErrored,
    stopError,
    artifactPath,
    artifactWriteFailed,
    artifactErrorMsg,
    freezeResult,
    reviewBasis,
    summary,
    preview,
    includeReportPathAlias: false,
    fallbackToolEvents,
    fallbackLiveness,
  });

  // single 模板统一基于完整报告解析 ovsr-action（保留显式 outcome.ovsrAction 以兼容单测注入；endTurnReceived=false 严禁按完整报告裁决）
  let resolvedOvsrAction: StoreSettlementPortInput['ovsrAction'] = null;
  if (!artifactWriteFailed && !resolved.hasUnsettledEvidence && resolved.effectiveStatus === 'completed') {
    if (outcome.endTurnReceived === false) {
      resolvedOvsrAction = { valid: false };
    } else if (outcome.ovsrAction !== undefined) {
      resolvedOvsrAction = outcome.ovsrAction;
    } else if (rawReport !== undefined) {
      const parsed = parseOvsrAction(rawReport, {
        completeConfirmed: true,
        turnContext: { stage: 'single' },
      });
      if (!parsed.ok) {
        resolvedOvsrAction = { valid: false };
      } else if (parsed.action) {
        resolvedOvsrAction = {
          action: parsed.action.action,
          ...(parsed.action.action === 'complete' && parsed.action.outcome
            ? { outcome: parsed.action.outcome }
            : {}),
          ...(parsed.action.action === 'ask_human'
            ? {
                question: parsed.action.question,
                ...(parsed.action.options ? { options: parsed.action.options } : {}),
              }
            : {}),
          valid: true,
        };
      }
    }
  }

  const deliveryAssessment =
    current.access === 'write' && !resolved.isCancelledBeforeSend && !resolved.isPreStartBlocked
      ? evaluateWriteDelivery({
          access: current.access,
          runStatus: resolved.effectiveStatus,
          runReason: resolved.effectiveReason,
          reviewBasis: reviewBasis ?? null,
          interaction: sanitizeInteractionSummary(resolved.resultPayload['interaction']) ?? null,
          hasReport: typeof rawReport === 'string' && rawReport.trim().length > 0,
          ovsrAction: resolvedOvsrAction,
          stoppedDuringSettlement,
        })
      : undefined;
  const finalResultPayload = deliveryAssessment
    ? { ...resolved.resultPayload, deliveryAssessment }
    : resolved.resultPayload;

  return {
    runId,
    instanceId,
    status: resolved.effectiveStatus,
    reason: resolved.effectiveReason,
    bindingPatch: outcome.bindingPatch,
    result: finalResultPayload,
    stopEvidence: resolved.mergedEvidence,
    ovsrAction: resolvedOvsrAction,
    ...(deliveryAssessment ? { deliveryAssessment } : {}),
    stoppedDuringSettlement,
    preStartBlocked: resolved.isPreStartBlocked,
    refundBudget: resolved.refundBudget,
    deliveryPayload:
      resolved.isCancelledBeforeSend || resolved.isPreStartBlocked
        ? null
        : {
            runId,
            status: resolved.effectiveStatus,
            ...(resolved.effectiveReason !== null ? { reason: resolved.effectiveReason } : {}),
            ...(summary !== undefined ? { summary } : {}),
            ...(preview !== undefined ? { preview } : {}),
            ...(artifactPath !== null ? { artifactPath } : {}),
            ...(reviewBasis ? { reviewBasis } : {}),
            ...(deliveryAssessment ? { deliveryAssessment } : {}),
            ...(freezeResult
              ? {
                  filesPath: freezeResult.filesPath,
                  diffPath: freezeResult.diffPath,
                  outOfScope: freezeResult.manifest.outOfScope,
                  ...(freezeResult.manifest.scopeGaps && freezeResult.manifest.scopeGaps.length > 0
                    ? { scopeGaps: freezeResult.manifest.scopeGaps }
                    : {}),
                }
              : {}),
          },
  };
}

/**
 * 重读账本并严格按最终真实状态划分 stoppedRunIds / unresolvedRunIds：
 * - 未具备本地停止能力（external）且未由本地执行停稳的 Run 严禁列入 stoppedRunIds；
 * - 仍在途、unknown 未释放、未停稳证据或未核实外部停稳的 Run 归入 unresolvedRunIds；
 * - external 驱动在等待窗口内自然完成时如实披露 runStates，绝不伪造本地停止成功。
 */
export function buildFinalStopReceipt(params: {
  readonly store: StoreHandle;
  readonly requestId: string;
  readonly caseId: string;
  readonly targetRunIds: readonly string[];
  readonly fallbackRevision: number;
  readonly externalBlockedRuns: ReadonlySet<string>;
  readonly isAdapterExternal?: (adapterId: string) => boolean;
  readonly getRecordedStopEvidence: (runId: string) => StopEvidence | undefined;
}): Record<string, unknown> {
  const {
    store,
    requestId,
    caseId,
    targetRunIds,
    fallbackRevision,
    externalBlockedRuns,
    isAdapterExternal,
    getRecordedStopEvidence,
  } = params;

  const stoppedRunIds: string[] = [];
  const unresolvedRunIds: string[] = [];
  const runStates: Record<string, string> = {};

  for (const targetRunId of targetRunIds) {
    // 内部视角读取真实停稳证据参与本地停稳判定，严禁向最终回执透出原始 stopEvidence 或盲审敏感字段
    const latest = store.queryRunStatus(targetRunId, 'internal_gather');
    if (!latest) continue;
    runStates[targetRunId] = latest.status;

    const recordedEv = getRecordedStopEvidence(targetRunId) ?? latest.stopEvidence;
    const isCancelledBeforeSend =
      latest.status === 'cancelled' && latest.reason === 'cancelled_before_send';
    const hasUnsettled = recordedEv != null && !isStopEvidenceSettled(recordedEv);
    const isExternalOnly =
      !isCancelledBeforeSend &&
      (externalBlockedRuns.has(targetRunId) ||
        (isAdapterExternal ? isAdapterExternal(latest.adapter) : false));
    const isUnresolved =
      isActiveRunStatus(latest.status) ||
      latest.isUnresolvedUnknown ||
      hasUnsettled ||
      (!isCancelledBeforeSend && latest.status === 'cancelled' && recordedEv == null);

    if (isUnresolved) {
      unresolvedRunIds.push(targetRunId);
    } else if (!isExternalOnly) {
      stoppedRunIds.push(targetRunId);
    }
  }

  const latestCase = store.queryCaseStatus(caseId);
  return {
    accepted: true,
    requestId,
    caseId,
    targetRunIds: [...targetRunIds],
    stoppedRunIds,
    unresolvedRunIds,
    runStates,
    revision: latestCase?.revision ?? fallbackRevision,
    ...(latestCase ? { state: latestCase.state, segment: latestCase.segment } : {}),
  };
}
