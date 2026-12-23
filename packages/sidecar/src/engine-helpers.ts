// packages/sidecar/src/engine-helpers.ts — CaseEngine 辅助模块（产物落盘、证据合并、.done 信号与 pendingWakes 补发）

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DriverRunHandlePort,
  DriverRunOutcomePort,
  DriverStartContextPort,
  EphemeralTriState,
  PendingWake,
  RunAccess,
  RunStatusSnapshotPort,
  SignalsPort,
  StopEvidence,
  StorePort,
  StoreSettlementPortInput,
  StoreSettlementPortResult,
  TerminalRunStatus,
} from '@ovsr/protocol';
import { isActiveRunStatus } from '@ovsr/protocol';
import { isStopEvidenceSettled } from '@ovsr/platform';

export const SUMMARY_PREVIEW_LIMIT = 180;
export const REPORT_PREVIEW_LIMIT = 400;
export const STOP_SETTLEMENT_WAIT_MS = 500;
export const SHUTDOWN_SIGNAL_WAIT_MS = 200;

export class CancelledBeforeSendAbort extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CancelledBeforeSendAbort';
  }
}

export interface RunArtifactWriter {
  writeReport(runId: string, content: string): Promise<string | null> | string | null;
}

export function truncateText(text: string | undefined, maxChars: number): string | undefined {
  if (typeof text !== 'string') return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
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

/** 合并来自 handle.stop() 与 handle.wait() 的停稳证据：任何未停稳证据绝对优先，绝不丢弃。 */
export function mergeStopEvidence(
  fromStop: StopEvidence | null | undefined,
  fromOutcome: StopEvidence | null | undefined,
): StopEvidence | null {
  if (fromStop && !isStopEvidenceSettled(fromStop)) return fromStop;
  if (fromOutcome && !isStopEvidenceSettled(fromOutcome)) return fromOutcome;
  return fromStop ?? fromOutcome ?? null;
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
  return {
    writeReport(runId: string, content: string): string {
      const dir = path.join(runsDir, runId);
      fs.mkdirSync(dir, { recursive: true });
      const filePath = path.join(dir, 'report.md');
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

/** 补发全部未清除 pendingWakes，仅对发射成功的条目按 caseId 清除。 */
export async function flushStorePendingWakes(
  store: StorePort,
  signals: SignalsPort,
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
    }
  }

  for (const [caseId, wakeKeys] of clearedByCase.entries()) {
    try {
      store.clearPendingWakes({ caseId, wakeKeys });
    } catch {
      // 忽略清除失败，留待下次启动重试
    }
  }

  return { emitted, failed };
}

/** 发射结算后 Run 级与 Case 段级 .done 信号。 */
export function buildSettlementSignalTasks(
  signals: SignalsPort,
  settled: StoreSettlementPortResult,
  segment: number,
): Promise<unknown> {
  const endedAt = new Date().toISOString();
  const tasks: Array<Promise<unknown>> = [
    signals
      .writeDone(settled.runId, {
        v: 1,
        runId: settled.runId,
        status: settled.runStatus,
        endedAt,
      })
      .catch(() => {}),
  ];

  const caseSignalStatus =
    settled.caseState === 'closed'
      ? 'completed'
      : settled.caseState === 'waiting'
        ? 'awaiting_human'
        : null;
  if (caseSignalStatus) {
    tasks.push(
      signals
        .writeDone(`${settled.caseId}.s${segment}`, {
          v: 1,
          runId: settled.runId,
          status: caseSignalStatus,
          endedAt,
        })
        .catch(() => {}),
    );
  }
  return Promise.all(tasks);
}

/** 构造 single Run 终态结算事务载荷（统一合并停稳证据、产物写失败降级与预算退还判定）。 */
export function buildOutcomeSettlementInput(params: {
  readonly runId: string;
  readonly instanceId: string;
  readonly current: RunStatusSnapshotPort;
  readonly outcome: DriverRunOutcomePort;
  readonly recordedStopEvidence: StopEvidence | undefined;
  readonly stopErrored: boolean;
  readonly artifactPath: string | null;
  readonly artifactWriteFailed: boolean;
  readonly artifactErrorMsg: string | undefined;
  readonly summary: string | undefined;
  readonly preview: string | undefined;
  readonly stoppedDuringSettlement: boolean;
}): StoreSettlementPortInput {
  const {
    runId,
    instanceId,
    current,
    outcome,
    recordedStopEvidence,
    stopErrored,
    artifactPath,
    artifactWriteFailed,
    artifactErrorMsg,
    summary,
    preview,
    stoppedDuringSettlement,
  } = params;

  const isPreStartBlocked = outcome.preStartBlocked === true && current.sendState === 'none';
  const isCancelledBeforeSend =
    outcome.status === 'cancelled' &&
    outcome.reason === 'cancelled_before_send' &&
    current.sendState === 'none';

  // 合并 handle.stop() 与 outcome 停稳证据：任一方未停稳证据或停止抛错均强制降 unknown 保留占位
  const mergedEvidence = mergeStopEvidence(recordedStopEvidence, outcome.stopEvidence);
  const effectiveStopErrored = !isCancelledBeforeSend && stopErrored;
  const hasUnsettledEvidence =
    effectiveStopErrored ||
    (!isCancelledBeforeSend &&
      mergedEvidence !== null &&
      !isStopEvidenceSettled(mergedEvidence));

  let targetStatus: TerminalRunStatus = outcome.status;
  let targetReason: string | null = isPreStartBlocked
    ? (outcome.reason ?? 'pre_start_blocked')
    : (outcome.reason ?? null);

  if (hasUnsettledEvidence) {
    targetStatus = 'unknown';
    targetReason = mergedEvidence?.residualRisk ?? 'stop_failed';
  } else if (artifactWriteFailed && targetStatus === 'completed') {
    targetStatus = 'failed';
    targetReason = 'artifact_write_failed';
  }

  const refundBudget = !hasUnsettledEvidence && (isPreStartBlocked || isCancelledBeforeSend);

  const resultPayload: Record<string, unknown> = {};
  if (summary !== undefined) resultPayload['summary'] = summary;
  if (preview !== undefined) resultPayload['preview'] = preview;
  if (artifactPath !== null) resultPayload['artifactPath'] = artifactPath;
  if (outcome.endTurnReceived === true) resultPayload['endTurnReceived'] = true;
  if (artifactWriteFailed) {
    resultPayload['artifactError'] = truncateText(artifactErrorMsg, REPORT_PREVIEW_LIMIT);
  }

  return {
    runId,
    instanceId,
    status: targetStatus,
    reason: targetReason,
    bindingPatch: outcome.bindingPatch,
    result: resultPayload,
    stopEvidence: mergedEvidence,
    ovsrAction: artifactWriteFailed || hasUnsettledEvidence ? null : (outcome.ovsrAction ?? null),
    stoppedDuringSettlement,
    refundBudget,
    deliveryPayload:
      isCancelledBeforeSend || isPreStartBlocked
        ? null
        : {
            runId,
            status: targetStatus,
            ...(targetReason !== null ? { reason: targetReason } : {}),
            ...(summary !== undefined ? { summary } : {}),
            ...(preview !== undefined ? { preview } : {}),
            ...(artifactPath !== null ? { artifactPath } : {}),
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
  readonly store: StorePort;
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
    const latest = store.queryRunStatus(targetRunId);
    if (!latest) continue;
    runStates[targetRunId] = latest.status;

    const recordedEv = getRecordedStopEvidence(targetRunId) ?? latest.stopEvidence;
    const isCancelledBeforeSend =
      latest.status === 'cancelled' && latest.reason === 'cancelled_before_send';
    const hasUnsettled =
      !isCancelledBeforeSend &&
      recordedEv != null &&
      !isStopEvidenceSettled(recordedEv);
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

export interface StartContextLaunchMeta {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly memberId: string;
  readonly role: string;
  readonly adapter: string;
  readonly purpose: string;
  readonly access: RunAccess;
  readonly brief: string;
  readonly ephemeralTriState: EphemeralTriState;
  readonly cwd: string;
  readonly cwdRel: string;
}

/** 构造驱动启动上下文及 beforeSend / started 生命周期回调。 */
export function buildDriverStartContext(params: {
  readonly req: StartContextLaunchMeta;
  readonly instanceId: string;
  readonly store: StorePort;
  readonly enqueueRunOp: <T>(runId: string, op: () => Promise<T> | T) => Promise<T>;
  readonly assertEligible: (runId: string, caseId: string, segment: number) => void;
  readonly emitSettlementSignals: (settled: StoreSettlementPortResult, segment: number) => Promise<void>;
}): DriverStartContextPort {
  const { req, instanceId, store, enqueueRunOp, assertEligible, emitSettlementSignals } = params;
  const { runId, caseId, segment } = req;

  return {
    runId,
    instanceId,
    caseId,
    segment,
    memberId: req.memberId,
    role: req.role,
    adapter: req.adapter,
    purpose: req.purpose,
    access: req.access,
    brief: req.brief,
    ephemeralTriState: req.ephemeralTriState,
    cwd: req.cwd,
    cwdRel: req.cwdRel,
    hooks: {
      onBeforeSend: async (patch) => {
        let settledBeforeSend: StoreSettlementPortResult | null = null;
        try {
          await enqueueRunOp(runId, () => {
            try {
              assertEligible(runId, caseId, segment);
            } catch (err) {
              if (err instanceof CancelledBeforeSendAbort) {
                const cur = store.queryRunStatus(runId);
                if (cur && isActiveRunStatus(cur.status) && cur.sendState === 'none') {
                  settledBeforeSend = store.commitRunSettlementAndAdvance({
                    runId,
                    instanceId,
                    status: 'cancelled',
                    reason: 'cancelled_before_send',
                    refundBudget: true,
                    result: { summary: truncateText(err.message, SUMMARY_PREVIEW_LIMIT) },
                    deliveryPayload: null,
                  });
                }
              }
              throw err;
            }
            if (patch?.sessionKey || patch?.memoryKey) {
              store.reserveKeys({
                runId,
                instanceId,
                sessionKey: patch.sessionKey,
                memoryKey: patch.memoryKey,
              });
            }
            store.markBeforeSend({
              runId,
              instanceId,
              binding: patch?.binding,
              turnId: patch?.turnId,
            });
          });
        } finally {
          if (settledBeforeSend) {
            await emitSettlementSignals(settledBeforeSend, segment);
          }
        }
      },
      onStarted: async (patch) => {
        await enqueueRunOp(runId, () => {
          const current = store.queryRunStatus(runId);
          if (!current || !isActiveRunStatus(current.status)) return;
          store.markStarted({
            runId,
            instanceId,
            activityText: patch?.activityText,
            execution: patch?.execution,
          });
        });
      },
    },
  };
}
