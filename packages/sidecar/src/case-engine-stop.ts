// packages/sidecar/src/case-engine-stop.ts — CaseEngine 两事务 stop 与父停级联编排辅助

import {
  isActiveRunStatus,
  type DriverRunHandlePort,
  type StopEvidence,
} from '@ovsr/protocol';
import type { StoreHandle } from '@ovsr/store';
import { buildFinalStopReceipt, raceWithTimeout } from './engine-helpers.ts';
import type { PeerInlineHub } from './peer-inline.ts';

export interface StopOrchestrationInput {
  readonly requestId: string;
  readonly runId?: string;
  readonly caseId?: string;
  readonly expectedRevision?: number;
  readonly reason?: string;
}

export interface StopOrchestrationEnv {
  readonly instanceId: string;
  readonly store: StoreHandle;
  readonly peerInline: PeerInlineHub | null;
  readonly stopSettlementWaitMs: number;
  readonly externalStopRuns: ReadonlySet<string>;
  readonly activeStopExternalTrackers: Map<Set<string>, ReadonlySet<string>>;
  readonly frozenRuns: Set<string>;
  readonly frozenReasons: Map<string, string>;
  readonly settlingRuns: ReadonlySet<string>;
  readonly stoppedDuringSettlement: Set<string>;
  readonly activeHandles: ReadonlyMap<string, DriverRunHandlePort>;
  readonly runTasks: ReadonlyMap<string, Promise<void>>;
  readonly isAdapterExternal: (adapterId: string) => boolean;
  readonly dispatchHandleStop: (
    runId: string,
    handle: DriverRunHandlePort,
    cause: string,
  ) => Promise<StopEvidence | null>;
  readonly getRecordedStopEvidence: (runId: string) => StopEvidence | undefined;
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
      if (env.externalStopRuns.has(targetRunId) || env.isAdapterExternal(snap.adapter)) {
        externalBlockedRuns.add(targetRunId);
      }
      if (snap.isUnresolvedUnknown || !isActiveRunStatus(snap.status)) continue;

      env.frozenRuns.add(targetRunId);
      env.frozenReasons.set(targetRunId, input.reason ?? 'stop_requested');
      if (env.settlingRuns.has(targetRunId)) {
        env.stoppedDuringSettlement.add(targetRunId);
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

      const handle = env.activeHandles.get(targetRunId);
      if (!handle) continue;
      if (handle.capabilities.stop === 'external') {
        externalBlockedRuns.add(targetRunId);
        continue;
      }
      handlesToStop.push({ runId: targetRunId, handle });
    }

    // 阶段 2（并发派发停止）：不再逐席串行等待
    if (handlesToStop.length > 0) {
      await Promise.all(
        handlesToStop.map(({ runId, handle }) => env.dispatchHandleStop(runId, handle, stopCause)),
      );
    }

    const waitTasks: Array<Promise<void>> = [];
    for (const runId of [...reserved.targetRunIds, ...cascadedChildIds]) {
      const task = env.runTasks.get(runId);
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
      getRecordedStopEvidence: env.getRecordedStopEvidence,
    });

    return env.store.finalizeStopControl({
      postId: reserved.postId,
      requestId: input.requestId,
      receipt: finalReceipt,
    });
  } finally {
    env.activeStopExternalTrackers.delete(externalBlockedRuns);
  }
}
