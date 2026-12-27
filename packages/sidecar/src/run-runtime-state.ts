// packages/sidecar/src/run-runtime-state.ts — 仅归组 launchRun().finally() 同生命周期清理的 per-run 运行态集合

import {
  resolveUnsettledStopReason,
  type DriverRunHandlePort,
  type StopEvidence,
} from '@ovsr/protocol';
import { mergeStopEvidence, sanitizeDiagnosticMessage } from './settlement-diagnostics.ts';

/**
 * 集中管理随单次 `launchRun()` 生命周期创建并在 `.finally()` 统一释放的 10 个 per-run 集合；
 * 不收纳跨 Run / 按 requestId / 按 Case / 关停排空等异生命周期状态（如 runQueues、inFlightStops、pendingHandoverByCase）。
 */
export class RunRuntimeState {
  readonly runTasks = new Map<string, Promise<void>>();
  readonly activeHandles = new Map<string, DriverRunHandlePort>();
  readonly settlingRuns = new Set<string>();
  readonly frozenRuns = new Set<string>();
  readonly frozenReasons = new Map<string, string>();
  readonly activeStopPromises = new Map<string, Promise<StopEvidence | null>>();
  readonly stopErrorsByRun = new Map<string, string>();
  readonly stopEvidenceByRun = new Map<string, StopEvidence>();
  readonly externalStopRuns = new Set<string>();
  readonly stoppedDuringSettlement = new Set<string>();

  /** 记录并合并同 Run 的停稳证据。 */
  recordStopEvidence(runId: string, evidence: StopEvidence | null): void {
    if (!evidence) return;
    const merged = mergeStopEvidence(this.stopEvidenceByRun.get(runId), evidence);
    if (merged) this.stopEvidenceByRun.set(runId, merged);
  }

  /** 对支持本地停止的句柄去重派发 handle.stop 并缓存停稳 Promise。 */
  dispatchHandleStop(
    runId: string,
    handle: DriverRunHandlePort,
    cause: string,
  ): Promise<StopEvidence | null> {
    if (handle.capabilities.stop === 'external') return Promise.resolve(null);
    const existing = this.activeStopPromises.get(runId);
    if (existing) return existing;

    const p = (async (): Promise<StopEvidence | null> => {
      try {
        const evidence = await handle.stop(cause);
        this.recordStopEvidence(runId, evidence);
        return evidence;
      } catch (err) {
        this.stopErrorsByRun.set(
          runId,
          sanitizeDiagnosticMessage(err) ?? resolveUnsettledStopReason({ stopErrored: true }),
        );
        return null;
      }
    })();
    this.activeStopPromises.set(runId, p);
    return p;
  }

  /** 摘除活跃句柄并排空在途 stop Promise（确保句柄与停稳证据一致收敛）。 */
  async detachHandleAndDrainActiveStop(runId: string): Promise<void> {
    this.activeHandles.delete(runId);
    while (true) {
      const pending = this.activeStopPromises.get(runId);
      if (!pending) break;
      await pending;
      if (this.activeStopPromises.get(runId) === pending) break;
    }
  }

  /** 单点清理 launchRun().finally() 同生命周期的 10 个 per-run 集合，杜绝遗漏泄漏。 */
  cleanup(runId: string): void {
    this.runTasks.delete(runId);
    this.activeHandles.delete(runId);
    this.settlingRuns.delete(runId);
    this.frozenRuns.delete(runId);
    this.frozenReasons.delete(runId);
    this.activeStopPromises.delete(runId);
    this.stopErrorsByRun.delete(runId);
    this.stopEvidenceByRun.delete(runId);
    this.externalStopRuns.delete(runId);
    this.stoppedDuringSettlement.delete(runId);
  }
}
