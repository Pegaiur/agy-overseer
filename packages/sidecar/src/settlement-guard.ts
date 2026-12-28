// packages/sidecar/src/settlement-guard.ts — 正式结算与早退结算三级容错守卫（瞬时锁单次重试 → 最小故障结算 → 有界健康告警）

import {
  isActiveRunStatus,
  type DriverRunOutcomePort,
  type ReviewBasis,
  type RunLiveness,
  type SidecarUnresolvedSettlementFault,
  type SignalsPort,
  type StopEvidence,
  type StoreSettlementFallbackPortResult,
  type StoreSettlementPortResult,
  type WorktreeFreezeResult,
} from '@ovsr/protocol';
import {
  isProvablyUncommittedSqliteBusy,
  isTransientSqliteBusyError,
  type StoreHandle,
} from '@ovsr/store';
import type { SidecarDiagnosticRecorder } from './diagnostics-ring.ts';
import {
  REPORT_PREVIEW_LIMIT,
  SUMMARY_PREVIEW_LIMIT,
  buildEarlyExitSettlementInput,
  buildOutcomeSettlementInput,
  buildSettlementSignalTasks,
  truncateText,
} from './engine-helpers.ts';
import { sanitizeDiagnosticMessage } from './settlement-diagnostics.ts';

export const DEFAULT_SETTLEMENT_RETRY_BACKOFF_MS = 40;
export const DEFAULT_UNRESOLVED_SETTLEMENT_FAULTS_CAPACITY = 32;

const SAFE_FAULT_REASON_RE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;

function normalizeFaultReason(raw: string): string {
  const cleaned = raw.trim().toLowerCase();
  return SAFE_FAULT_REASON_RE.test(cleaned) ? cleaned : 'settlement_fallback_failed';
}

/** 有界未结结算故障追踪器（容量固定且仅记录安全标识符，供 GET /v1/health 暴露健康异常）。 */
export class UnresolvedSettlementFaultTracker {
  readonly #capacity: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, SidecarUnresolvedSettlementFault>();

  constructor(options: { readonly capacity?: number; readonly now?: () => number } = {}) {
    this.#capacity = Math.max(
      1,
      Math.floor(options.capacity ?? DEFAULT_UNRESOLVED_SETTLEMENT_FAULTS_CAPACITY),
    );
    this.#now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.#entries.size;
  }

  record(input: {
    readonly runId: string;
    readonly caseId: string;
    readonly segment: number;
    readonly reason: string;
  }): SidecarUnresolvedSettlementFault {
    const safeReason = normalizeFaultReason(input.reason);
    const failedAt = new Date(this.#now()).toISOString();
    const existing = this.#entries.get(input.runId);
    let next: SidecarUnresolvedSettlementFault;
    if (existing) {
      this.#entries.delete(input.runId);
      next = {
        runId: input.runId,
        caseId: input.caseId,
        segment: input.segment,
        reason: safeReason,
        count: existing.count + 1,
        failedAt,
      };
    } else {
      if (this.#entries.size >= this.#capacity) {
        const oldest = this.#entries.keys().next().value;
        if (oldest !== undefined) this.#entries.delete(oldest);
      }
      next = {
        runId: input.runId,
        caseId: input.caseId,
        segment: input.segment,
        reason: safeReason,
        count: 1,
        failedAt,
      };
    }
    this.#entries.set(input.runId, next);
    return { ...next };
  }

  snapshot(): readonly SidecarUnresolvedSettlementFault[] {
    return [...this.#entries.values()].map((item) => ({ ...item }));
  }

  clear(): void {
    this.#entries.clear();
  }
}

export type SettlementGuardOutcome<T> =
  | { readonly kind: 'committed'; readonly value: T }
  | { readonly kind: 'fallback'; readonly fallback: StoreSettlementFallbackPortResult }
  | { readonly kind: 'unwritable'; readonly reason: string };

export interface ExecuteSettlementWithGuardParams<T> {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly signals: SignalsPort;
  readonly enqueueRunOp: <R>(runId: string, op: () => Promise<R> | R) => Promise<R>;
  /** 仅包裹同步 Store 写事务与状态重读，绝不包含归档/Git 冻结/驱动调用。 */
  readonly attempt: (attemptIndex: number) => T;
  readonly retryBackoffMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onDiagnostic?: SidecarDiagnosticRecorder;
  readonly faultTracker?: UnresolvedSettlementFaultTracker;
  readonly trackSignal?: (p: Promise<unknown>) => void;
  readonly knownInlineParentRunId?: string | null;
  readonly onInlineChildFallback?: (info: {
    readonly childRunId: string;
    readonly parentRunId: string;
    readonly status: 'unknown';
    readonly reason: string;
  }) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * 正式结算与早退结算三级容错守卫：
 * ① 仅对可证明未提交的瞬时 SQLITE_BUSY（BEGIN 失败或确认 ROLLBACK 成功）追加至多 1 次短退避重试，每次重读状态与重算决策；
 * ② 重试仍失败或非瞬时锁错（含业务异常与提交结果不明）时，执行最小故障结算并在提交后发射 .done；
 * ③ 最小故障结算亦失败（DB 持续不可写）时，写入诊断环与有界未结故障表，经 GET /v1/health 暴露。
 */
export async function executeSettlementWithGuard<T>(
  params: ExecuteSettlementWithGuardParams<T>,
): Promise<SettlementGuardOutcome<T>> {
  const {
    runId,
    caseId,
    segment,
    instanceId,
    store,
    signals,
    enqueueRunOp,
    attempt,
    onDiagnostic,
    faultTracker,
    trackSignal,
    onInlineChildFallback,
  } = params;
  const retryBackoffMs = Math.max(
    0,
    Math.floor(params.retryBackoffMs ?? DEFAULT_SETTLEMENT_RETRY_BACKOFF_MS),
  );
  const sleep = params.sleep ?? defaultSleep;

  let finalErr: unknown;
  try {
    const value = await enqueueRunOp(runId, () => attempt(0));
    return { kind: 'committed', value };
  } catch (firstErr) {
    if (isProvablyUncommittedSqliteBusy(firstErr)) {
      onDiagnostic?.('settlement', 'sqlite_busy_retry');
      if (retryBackoffMs > 0) {
        await sleep(retryBackoffMs);
      }
      try {
        const retryValue = await enqueueRunOp(runId, () => attempt(1));
        return { kind: 'committed', value: retryValue };
      } catch (retryErr) {
        finalErr = retryErr;
      }
    } else {
      finalErr = firstErr;
    }
  }

  const diagMsg = sanitizeDiagnosticMessage(finalErr);
  try {
    const fallback = await enqueueRunOp(runId, () =>
      store.commitSettlementFallback({
        runId,
        instanceId,
        reason: 'settlement_failed',
        diagnosticMessage: diagMsg ?? null,
      }),
    );

    if (fallback.applied) {
      onDiagnostic?.('settlement', 'settlement_fallback_applied');
      if (fallback.isInlinePeerChild && fallback.parentRunId) {
        onInlineChildFallback?.({
          childRunId: fallback.runId,
          parentRunId: fallback.parentRunId,
          status: 'unknown',
          reason: fallback.reason ?? 'settlement_failed',
        });
      }
      const sigTask = buildSettlementSignalTasks(
        signals,
        {
          runId: fallback.runId,
          runStatus: fallback.runStatus,
          caseId: fallback.caseId,
          caseState: fallback.transitionedCase ? fallback.caseState : 'running',
        },
        fallback.segment,
        onDiagnostic,
      );
      trackSignal?.(sigTask);
      await sigTask;
    }
    return { kind: 'fallback', fallback };
  } catch (fallbackErr) {
    const faultReason = isTransientSqliteBusyError(fallbackErr)
      ? 'sqlite_busy_unwritable'
      : 'settlement_fallback_failed';
    onDiagnostic?.('settlement', 'settlement_fallback_failed');
    faultTracker?.record({
      runId,
      caseId,
      segment,
      reason: faultReason,
    });
    const latestInlineParentRunId = params.knownInlineParentRunId;
    if (latestInlineParentRunId) {
      onInlineChildFallback?.({
        childRunId: runId,
        parentRunId: latestInlineParentRunId,
        status: 'unknown',
        reason: 'settlement_failed',
      });
    }
    return { kind: 'unwritable', reason: faultReason };
  }
}

export type EarlyExitKind = 'cancelled_before_send' | 'start_failure' | 'pre_start_blocked';

/** 将早退原因映射为多成员结算统一使用的 DriverRunOutcomePort。 */
export function buildEarlyExitMultiOutcome(
  kind: EarlyExitKind,
  reason: string,
  safeMessage: string,
): DriverRunOutcomePort {
  if (kind === 'cancelled_before_send') {
    return {
      status: 'cancelled',
      reason: 'cancelled_before_send',
      summary: safeMessage,
      message: safeMessage,
    };
  }
  if (kind === 'pre_start_blocked') {
    return {
      status: 'blocked',
      reason,
      summary: safeMessage,
      message: safeMessage,
      preStartBlocked: true,
    };
  }
  return {
    status: 'unknown',
    reason,
    summary: safeMessage,
    message: safeMessage,
  };
}

export interface SingleSettlementGuardCommon {
  readonly runId: string;
  readonly caseId: string;
  readonly segment: number;
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly signals: SignalsPort;
  readonly enqueueRunOp: <R>(runId: string, op: () => Promise<R> | R) => Promise<R>;
  readonly retryBackoffMs?: number;
  readonly onDiagnostic?: SidecarDiagnosticRecorder;
  readonly faultTracker?: UnresolvedSettlementFaultTracker;
  readonly trackSignal?: (p: Promise<unknown>) => void;
  readonly onCaseClosed?: (caseId: string) => void;
  readonly emitCommittedSignals: (settled: StoreSettlementPortResult, segment: number) => Promise<void>;
}

/** 单发 Run 早退结算（经三级容错守卫提交并按需发 .done）。 */
export async function commitSingleEarlyExitWithGuard(
  params: SingleSettlementGuardCommon & {
    readonly kind: EarlyExitKind;
    readonly reason: string;
    readonly message: string;
    readonly stopEvidence: StopEvidence | null;
    readonly stopError?: string;
    readonly lastToolEvents?: readonly Readonly<Record<string, unknown>>[];
    readonly lastLiveness?: RunLiveness;
  },
): Promise<void> {
  const res = await executeSettlementWithGuard({
    runId: params.runId,
    caseId: params.caseId,
    segment: params.segment,
    instanceId: params.instanceId,
    store: params.store,
    signals: params.signals,
    enqueueRunOp: params.enqueueRunOp,
    retryBackoffMs: params.retryBackoffMs,
    onDiagnostic: params.onDiagnostic,
    faultTracker: params.faultTracker,
    trackSignal: params.trackSignal,
    attempt: () => {
      const current = params.store.queryRunStatus(params.runId);
      if (!current || !isActiveRunStatus(current.status)) return null;
      return params.store.commitRunSettlementAndAdvance(
        buildEarlyExitSettlementInput({
          runId: params.runId,
          instanceId: params.instanceId,
          current,
          kind: params.kind,
          reason: params.reason,
          message: params.message,
          stopEvidence: params.stopEvidence,
          stopError: params.stopError,
          lastToolEvents: params.lastToolEvents,
          lastLiveness: params.lastLiveness,
        }),
      );
    },
  });
  if (res.kind === 'committed' && res.value) {
    if (res.value.caseState === 'closed') params.onCaseClosed?.(res.value.caseId);
    await params.emitCommittedSignals(res.value, params.segment);
  }
}

/** 单发 Run 正式终态结算（经三级容错守卫提交并按需发 .done）。 */
export async function commitSingleOutcomeWithGuard(
  params: SingleSettlementGuardCommon & {
    readonly outcome: DriverRunOutcomePort;
    readonly recordedStopEvidence: StopEvidence | undefined;
    readonly stopError?: string;
    readonly artifactPath: string | null;
    readonly artifactWriteFailed: boolean;
    readonly artifactErrorMsg?: string;
    readonly freezeResult: WorktreeFreezeResult | null;
    readonly reviewBasis: ReviewBasis | null;
    readonly rawReport?: string;
    readonly isStoppedDuringSettlement: () => boolean;
    readonly fallbackToolEvents?: readonly Readonly<Record<string, unknown>>[];
    readonly fallbackLiveness?: RunLiveness;
  },
): Promise<void> {
  const summary = truncateText(params.outcome.summary ?? params.rawReport, SUMMARY_PREVIEW_LIMIT);
  const preview = truncateText(
    params.outcome.preview ?? params.rawReport ?? params.outcome.summary,
    REPORT_PREVIEW_LIMIT,
  );
  const res = await executeSettlementWithGuard({
    runId: params.runId,
    caseId: params.caseId,
    segment: params.segment,
    instanceId: params.instanceId,
    store: params.store,
    signals: params.signals,
    enqueueRunOp: params.enqueueRunOp,
    retryBackoffMs: params.retryBackoffMs,
    onDiagnostic: params.onDiagnostic,
    faultTracker: params.faultTracker,
    trackSignal: params.trackSignal,
    attempt: () => {
      const current = params.store.queryRunStatus(params.runId);
      if (!current || !isActiveRunStatus(current.status)) return null;
      return params.store.commitRunSettlementAndAdvance(
        buildOutcomeSettlementInput({
          runId: params.runId,
          instanceId: params.instanceId,
          current,
          outcome: params.outcome,
          recordedStopEvidence: params.recordedStopEvidence,
          stopError: params.stopError,
          artifactPath: params.artifactPath,
          artifactWriteFailed: params.artifactWriteFailed,
          artifactErrorMsg: params.artifactErrorMsg,
          freezeResult: params.freezeResult,
          reviewBasis: params.reviewBasis,
          summary,
          preview,
          rawReport:
            typeof params.outcome.reportText === 'string' ? params.outcome.reportText : undefined,
          stoppedDuringSettlement: params.isStoppedDuringSettlement(),
          fallbackToolEvents: params.fallbackToolEvents,
          fallbackLiveness: params.fallbackLiveness,
        }),
      );
    },
  });
  if (res.kind === 'committed' && res.value) {
    if (res.value.caseState === 'closed') params.onCaseClosed?.(res.value.caseId);
    await params.emitCommittedSignals(res.value, params.segment);
  }
}
