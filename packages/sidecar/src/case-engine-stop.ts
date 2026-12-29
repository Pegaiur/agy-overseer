// packages/sidecar/src/case-engine-stop.ts — CaseEngine 两事务 stop 与父停级联编排辅助

import {
  ContractError,
  ERROR_CODES,
  canonicalIntent,
  isActiveRunStatus,
  type DriverRegistryPort,
  type DriverRunHandlePort,
} from '@ovsr/protocol';
import type { StoreHandle } from '@ovsr/store';
import type { RunActivityTracker } from './activity-throttle.ts';
import { buildFinalStopReceipt, raceWithTimeout } from './engine-helpers.ts';
import type { PeerInlineHub } from './peer-inline.ts';
import type { RunRuntimeState } from './run-runtime-state.ts';

export interface StopOrchestrationInput {
  readonly requestId: string;
  readonly runId?: string;
  readonly caseId?: string;
  readonly workerId?: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
}

export interface StopOrchestrationEnv {
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly peerInline: PeerInlineHub | null;
  readonly stopSettlementWaitMs: number;
  readonly runtime: RunRuntimeState;
  readonly activeStopExternalTrackers: Map<Set<string>, ReadonlySet<string>>;
  readonly isAdapterExternal: (adapterId: string) => boolean;
}

/** 两事务 stop 编排（含父停同步撤销轮内凭据、唤醒 PARENT_STOPPED 并级联中断在途子 Run）。 */
export async function executeStopOrchestration(
  input: StopOrchestrationInput,
  env: StopOrchestrationEnv,
): Promise<Readonly<Record<string, unknown>>> {
  const reserved = env.store.reserveStopControl(input);
  if (reserved.replayed && !reserved.pending) return reserved.receipt;

  const stopCause = 'user_stop';
  const externalBlockedRuns = new Set<string>();
  const targetRunSet = new Set(reserved.targetRunIds);
  env.activeStopExternalTrackers.set(externalBlockedRuns, targetRunSet);
  const { runtime } = env;

  try {
    // 阶段 1（零 await 同步全量冻结）：先撤销全部目标轮内凭据、登记 frozenRuns/stoppedDuringSettlement 并 markStopping，
    // 彻底消除等待第 1 席停稳期间由同案其他席或已收 end_turn 的席位继续派发新 Run 的竞态窗口！
    const cascadedChildIds: string[] = [];
    const handlesToStop: Array<{ readonly runId: string; readonly handle: DriverRunHandlePort }> = [];

    for (const targetRunId of reserved.targetRunIds) {
      const children = env.peerInline?.revokeAndCancelForParent(targetRunId) ?? [];
      cascadedChildIds.push(...children);

      const snap = env.store.queryRunStatus(targetRunId);
      if (!snap) continue;
      if (runtime.externalStopRuns.has(targetRunId) || env.isAdapterExternal(snap.adapter)) {
        externalBlockedRuns.add(targetRunId);
      }
      if (snap.isUnresolvedUnknown || !isActiveRunStatus(snap.status)) continue;

      runtime.frozenRuns.add(targetRunId);
      runtime.frozenReasons.set(targetRunId, input.reason ?? 'stop_requested');
      if (runtime.settlingRuns.has(targetRunId)) {
        runtime.stoppedDuringSettlement.add(targetRunId);
      }

      try {
        env.store.markStopping({
          runId: targetRunId,
          instanceId: env.instanceId,
          reason: input.reason ?? 'stop_requested',
        });
      } catch {
        // 忽略竞态下已终态
      }

      const handle = runtime.activeHandles.get(targetRunId);
      if (!handle) continue;
      if (handle.capabilities.stop === 'external') {
        externalBlockedRuns.add(targetRunId);
        if (typeof handle.requestReadback === 'function') {
          void Promise.resolve(handle.requestReadback()).catch(() => {});
        }
        continue;
      }
      handlesToStop.push({ runId: targetRunId, handle });
    }

    // 阶段 2（并发派发停止）：不再逐席串行等待
    if (handlesToStop.length > 0) {
      await Promise.all(
        handlesToStop.map(({ runId, handle }) =>
          runtime.dispatchHandleStop(runId, handle, stopCause),
        ),
      );
    }

    const waitTasks: Array<Promise<void>> = [];
    for (const runId of [...reserved.targetRunIds, ...cascadedChildIds]) {
      const task = runtime.runTasks.get(runId);
      if (task) waitTasks.push(task);
    }
    if (waitTasks.length > 0) {
      await raceWithTimeout(waitTasks, env.stopSettlementWaitMs);
    }

    const finalReceipt = buildFinalStopReceipt({
      store: env.store,
      requestId: input.requestId,
      caseId: reserved.caseId,
      targetRunIds: reserved.targetRunIds,
      fallbackRevision: reserved.revision,
      externalBlockedRuns,
      isAdapterExternal: env.isAdapterExternal,
      getRecordedStopEvidence: (runId) => runtime.stopEvidenceByRun.get(runId),
    });
    if (reserved.workerId) {
      finalReceipt['workerId'] = reserved.workerId;
    }
    if (reserved.targetCaseIdsByRunId) {
      finalReceipt['targetCaseIdsByRunId'] = reserved.targetCaseIdsByRunId;
    }

    return env.store.finalizeStopControl({
      postId: reserved.postId,
      requestId: input.requestId,
      receipt: finalReceipt,
    });
  } finally {
    env.activeStopExternalTrackers.delete(externalBlockedRuns);
  }
}

export interface InFlightStopEntry {
  readonly intent: string;
  readonly promise: Promise<Readonly<Record<string, unknown>>>;
}

/** 按 requestId 单飞去重并校验规范意图，防止同号并发 stop 相互踩踏。 */
export function runDeduplicatedStop(
  input: StopOrchestrationInput,
  inFlightStops: Map<string, InFlightStopEntry>,
  execute: () => Promise<Readonly<Record<string, unknown>>>,
): Promise<Readonly<Record<string, unknown>>> {
  const intent = canonicalIntent({
    action: 'stop',
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.caseId ? { caseId: input.caseId } : {}),
    ...(input.workerId ? { workerId: input.workerId } : {}),
  });
  const existing = inFlightStops.get(input.requestId);
  if (existing) {
    if (existing.intent !== intent) {
      return Promise.reject(
        new ContractError(
          ERROR_CODES.REQUEST_CONFLICT,
          `request_id=${input.requestId} 已在途但 stop 意图不一致。`,
          { reason: 'idempotency_mismatch', details: { requestId: input.requestId } },
        ),
      );
    }
    return existing.promise;
  }
  const task = execute().finally(() => {
    if (inFlightStops.get(input.requestId)?.promise === task) {
      inFlightStops.delete(input.requestId);
    }
  });
  inFlightStops.set(input.requestId, { intent, promise: task });
  return task;
}

export interface DisposeEngineResourcesEnv {
  readonly runtime: RunRuntimeState;
  readonly shutdownCancelledRunIds: Set<string>;
  readonly lateDisposePromises: Set<Promise<unknown>>;
  readonly activityTracker: RunActivityTracker;
  readonly drivers: DriverRegistryPort;
  readonly disposeInlinePeerAsks: () => readonly string[];
}

/** 停机资源清理编排：排空轮内问询、冻结启动中与在途运行、停稳本地句柄与迟到句柄，并联动驱动 dispose()。 */
export async function disposeEngineResources(env: DisposeEngineResourcesEnv): Promise<void> {
  env.disposeInlinePeerAsks();
  const localSettlingTasks: Promise<unknown>[] = [];
  for (const runId of env.runtime.runTasks.keys()) {
    env.runtime.frozenRuns.add(runId);
    env.runtime.frozenReasons.set(runId, 'shutdown');
  }
  for (const [runId, handle] of env.runtime.activeHandles.entries()) {
    if (handle.capabilities.stop !== 'external') {
      localSettlingTasks.push(env.runtime.dispatchHandleStop(runId, handle, 'shutdown'));
    }
  }
  // 在同步派发完本地 shutdown 停机（已锁存 'shutdown' 首因）后立即启动驱动 dispose，
  // 防止等待本地运行停稳的 5s 窗口内外部驱动（如 Codex）断线新建补读连接或遗漏在途补读连接
  const driverDisposeTask = env.drivers.disposeAll();
  for (const runId of new Set([...env.shutdownCancelledRunIds, ...env.runtime.runTasks.keys()])) {
    const handle = env.runtime.activeHandles.get(runId);
    if (handle && handle.capabilities.stop === 'external') continue;
    const task = env.runtime.runTasks.get(runId);
    if (task) localSettlingTasks.push(task);
  }
  env.shutdownCancelledRunIds.clear();
  if (localSettlingTasks.length > 0) await raceWithTimeout(localSettlingTasks, 5_000);
  if (env.lateDisposePromises.size > 0) await raceWithTimeout([...env.lateDisposePromises], 2_000);
  env.activityTracker.disposeAll();
  await driverDisposeTask;
  if (env.lateDisposePromises.size > 0) await raceWithTimeout([...env.lateDisposePromises], 1_000);
}
