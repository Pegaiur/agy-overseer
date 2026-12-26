// packages/sidecar/src/activity-throttle.ts — 运行期活动节流器（leading + trailing、指纹去重与终态竞态防护）

import type { StorePort } from '@ovsr/protocol';

export const DEFAULT_ACTIVITY_THROTTLE_MS = 1_500;
export const MAX_ACTIVITY_TEXT_CHARS = 256;

export interface ActivitySnapshot {
  readonly activityText?: string;
  readonly toolEvents?: readonly Readonly<Record<string, unknown>>[];
}

export interface RecordActivityEventInput {
  readonly text?: string;
  readonly message?: string;
  readonly kind?: string;
  readonly toolEvents?: readonly Readonly<Record<string, unknown>>[];
}

export interface RunActivityTrackerOptions {
  readonly instanceId: string;
  readonly store: Pick<StorePort, 'recordRunActivity'>;
  readonly intervalMs?: number;
  readonly now?: () => number;
}

interface RunActivityState {
  lastAttemptAt: number | null;
  lastFlushedFingerprint: string | null;
  latest: ActivitySnapshot | null;
  pending: ActivitySnapshot | null;
  timer: ReturnType<typeof setTimeout> | null;
  disposed: boolean;
}

export function normalizeThrottleActivityText(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/[\x00-\x1f\x7f\r\n]+/g, ' ').trim();
  if (cleaned.length === 0) return undefined;
  if (cleaned.length <= MAX_ACTIVITY_TEXT_CHARS) return cleaned;
  return `${cleaned.slice(0, MAX_ACTIVITY_TEXT_CHARS - 1)}…`;
}

function cloneToolEvents(
  events: readonly Readonly<Record<string, unknown>>[] | undefined,
): readonly Readonly<Record<string, unknown>>[] | undefined {
  if (!events) return undefined;
  return events.map((item) => ({ ...item }));
}

function computeActivityFingerprint(snapshot: ActivitySnapshot | null): string {
  if (!snapshot) return '';
  return JSON.stringify({
    t: snapshot.activityText ?? '',
    e: snapshot.toolEvents ?? null,
  });
}

/**
 * 按 runId 维护 leading + trailing 节流与负载指纹去重：
 * - 脱离 #runQueues 直接调用 store.recordRunActivity，并吞掉 STALE_CONTROL 等非致命异常绝不污染主 Run；
 * - onStarted 完成后立即冲刷内存更新快照并对齐去重基线；
 * - 进入结算/早退前同步调用 takeAndDispose(runId) 取消挂起定时器并回收最后活动快照，杜绝迟到定时器倒覆盖终态。
 */
export class RunActivityTracker {
  readonly #instanceId: string;
  readonly #store: Pick<StorePort, 'recordRunActivity'>;
  readonly #intervalMs: number;
  readonly #now: () => number;
  readonly #runs = new Map<string, RunActivityState>();

  constructor(options: RunActivityTrackerOptions) {
    this.#instanceId = options.instanceId;
    this.#store = options.store;
    this.#intervalMs = Math.max(0, Math.floor(options.intervalMs ?? DEFAULT_ACTIVITY_THROTTLE_MS));
    this.#now = options.now ?? (() => Date.now());
  }

  #getOrCreate(runId: string): RunActivityState {
    let state = this.#runs.get(runId);
    if (!state) {
      state = {
        lastAttemptAt: null,
        lastFlushedFingerprint: null,
        latest: null,
        pending: null,
        timer: null,
        disposed: false,
      };
      this.#runs.set(runId, state);
    }
    return state;
  }

  #scheduleTrailing(runId: string, state: RunActivityState, currentNow: number): void {
    if (state.disposed || state.timer !== null || !state.pending) return;
    const elapsed = state.lastAttemptAt === null ? this.#intervalMs : currentNow - state.lastAttemptAt;
    const delayMs = Math.max(1, this.#intervalMs - elapsed);
    state.timer = setTimeout(() => {
      state.timer = null;
      if (state.disposed || !state.pending) return;
      const pendingSnap = state.pending;
      state.pending = null;
      const fp = computeActivityFingerprint(state.latest);
      if (fp !== state.lastFlushedFingerprint) {
        this.#flush(runId, state, pendingSnap, fp);
      }
    }, delayMs);
    state.timer.unref?.();
  }

  #flush(
    runId: string,
    state: RunActivityState,
    snapshot: ActivitySnapshot,
    fingerprint: string,
  ): void {
    if (state.disposed) return;
    const attemptNow = this.#now();
    // 无论成功或失败均推进节流尝试时间，避免 SQLite 锁竞争期间每条 delta 重复冲入同步 BEGIN IMMEDIATE
    state.lastAttemptAt = attemptNow;
    try {
      this.#store.recordRunActivity({
        runId,
        instanceId: this.#instanceId,
        ...(snapshot.activityText !== undefined ? { activityText: snapshot.activityText } : {}),
        ...(snapshot.toolEvents !== undefined ? { toolEvents: snapshot.toolEvents } : {}),
      });
      state.lastFlushedFingerprint = fingerprint;
    } catch {
      // 吞掉 STALE_CONTROL（已终态/旧实例）与锁竞争等非致命落盘异常，保留待写快照待下一窗口重试
      if (!state.disposed && state.latest) {
        state.pending = state.latest;
        if (this.#intervalMs > 0) {
          this.#scheduleTrailing(runId, state, attemptNow);
        }
      }
    }
  }

  record(runId: string, input: RecordActivityEventInput): void {
    const state = this.#getOrCreate(runId);
    if (state.disposed) return;

    const activityText =
      normalizeThrottleActivityText(input.text) ??
      normalizeThrottleActivityText(input.message) ??
      normalizeThrottleActivityText(input.kind);
    const toolEvents = cloneToolEvents(input.toolEvents);
    if (activityText === undefined && toolEvents === undefined) return;

    const nextLatest: ActivitySnapshot = {
      ...(activityText !== undefined
        ? { activityText }
        : state.latest?.activityText !== undefined
          ? { activityText: state.latest.activityText }
          : {}),
      ...(toolEvents !== undefined
        ? { toolEvents }
        : state.latest?.toolEvents !== undefined
          ? { toolEvents: state.latest.toolEvents }
          : {}),
    };
    const nextFingerprint = computeActivityFingerprint(nextLatest);
    if (nextFingerprint === state.lastFlushedFingerprint && state.pending === null) {
      return;
    }
    state.latest = nextLatest;

    const deltaSnapshot: ActivitySnapshot = {
      ...(activityText !== undefined ? { activityText } : {}),
      ...(toolEvents !== undefined ? { toolEvents } : {}),
    };

    const currentNow = this.#now();
    const canFlushLeading =
      state.lastAttemptAt === null ||
      this.#intervalMs === 0 ||
      currentNow - state.lastAttemptAt >= this.#intervalMs;

    if (canFlushLeading) {
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      const flushPayload: ActivitySnapshot = state.pending
        ? {
            ...(deltaSnapshot.activityText !== undefined
              ? { activityText: deltaSnapshot.activityText }
              : state.pending.activityText !== undefined
                ? { activityText: state.pending.activityText }
                : {}),
            ...(deltaSnapshot.toolEvents !== undefined
              ? { toolEvents: deltaSnapshot.toolEvents }
              : state.pending.toolEvents !== undefined
                ? { toolEvents: state.pending.toolEvents }
                : {}),
          }
        : deltaSnapshot;
      state.pending = null;
      this.#flush(runId, state, flushPayload, nextFingerprint);
      return;
    }

    state.pending = state.pending
      ? {
          ...(deltaSnapshot.activityText !== undefined
            ? { activityText: deltaSnapshot.activityText }
            : state.pending.activityText !== undefined
              ? { activityText: state.pending.activityText }
              : {}),
          ...(deltaSnapshot.toolEvents !== undefined
            ? { toolEvents: deltaSnapshot.toolEvents }
            : state.pending.toolEvents !== undefined
              ? { toolEvents: state.pending.toolEvents }
              : {}),
        }
      : deltaSnapshot;

    this.#scheduleTrailing(runId, state, currentNow);
  }

  /** onStarted 完成后调用：若内存存在更新活动快照则立即冲刷并对齐去重基线。 */
  reconcileAfterStarted(runId: string, startedActivityText?: string): void {
    const state = this.#runs.get(runId);
    if (state?.disposed) return;

    if (state && state.latest) {
      const latestFp = computeActivityFingerprint(state.latest);
      if (state.pending !== null || latestFp !== state.lastFlushedFingerprint) {
        if (state.timer !== null) {
          clearTimeout(state.timer);
          state.timer = null;
        }
        const snap = state.pending ?? state.latest;
        state.pending = null;
        this.#flush(runId, state, snap, latestFp);
        return;
      }
      return;
    }

    const normalizedStarted = normalizeThrottleActivityText(startedActivityText);
    if (normalizedStarted !== undefined) {
      const baselineState = this.#getOrCreate(runId);
      if (!baselineState.disposed && baselineState.lastFlushedFingerprint === null) {
        baselineState.lastFlushedFingerprint = computeActivityFingerprint({
          activityText: normalizedStarted,
        });
      }
    }
  }

  /** 进入终态结算或异常早退前同步调用：取消挂起定时器、阻断迟到写入并回收最后活动快照。 */
  takeAndDispose(runId: string): ActivitySnapshot | null {
    const state = this.#getOrCreate(runId);
    state.disposed = true;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.pending = null;
    return state.latest;
  }

  /** 运行任务彻底结束后回收内存条目。 */
  cleanup(runId: string): void {
    const state = this.#runs.get(runId);
    if (!state) return;
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    this.#runs.delete(runId);
  }

  disposeAll(): void {
    for (const state of this.#runs.values()) {
      state.disposed = true;
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.pending = null;
    }
    this.#runs.clear();
  }
}
