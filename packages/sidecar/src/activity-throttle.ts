// packages/sidecar/src/activity-throttle.ts — 运行期活动节流器（leading + trailing、语义指纹去重、15s 有效活动保活与终态竞态防护）

import { mergeRunLiveness, sanitizeRunLiveness, type RunLiveness } from '@ovsr/protocol';
import type { StoreHandle } from '@ovsr/store';

export const DEFAULT_ACTIVITY_THROTTLE_MS = 1_500;
export const DEFAULT_ACTIVITY_KEEPALIVE_MS = 15_000;
export const MAX_ACTIVITY_TEXT_CHARS = 256;

export interface ActivitySnapshot {
  readonly activityText?: string;
  readonly toolEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly liveness?: RunLiveness;
}

export interface RecordActivityEventInput {
  readonly text?: string;
  readonly message?: string;
  readonly kind?: string;
  readonly toolEvents?: readonly Readonly<Record<string, unknown>>[];
  readonly liveness?: RunLiveness;
}

export interface RunActivityTrackerOptions {
  readonly instanceId: string;
  readonly store: Pick<StoreHandle, 'recordRunActivity'>;
  readonly intervalMs?: number;
  /** 同类有效活动持续流入时最长保活落库间隔（默认 15s；无新事件绝不启动合成心跳）。 */
  readonly keepaliveMs?: number;
  readonly now?: () => number;
}

interface RunActivityState {
  lastAttemptAt: number | null;
  lastFlushedAt: number | null;
  lastFlushedFingerprint: string | null;
  latest: ActivitySnapshot | null;
  pending: ActivitySnapshot | null;
  timer: ReturnType<typeof setTimeout> | null;
  timerIsKeepalive: boolean;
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

function mergeSnapshots(
  base: ActivitySnapshot | null | undefined,
  delta: ActivitySnapshot,
): ActivitySnapshot {
  const activityText =
    delta.activityText !== undefined ? delta.activityText : base?.activityText;
  const toolEvents =
    delta.toolEvents !== undefined ? delta.toolEvents : base?.toolEvents;
  const liveness = mergeRunLiveness(base?.liveness, delta.liveness);
  return {
    ...(activityText !== undefined ? { activityText } : {}),
    ...(toolEvents !== undefined ? { toolEvents } : {}),
    ...(liveness !== undefined ? { liveness } : {}),
  };
}

/**
 * 语义指纹仅关注活动文本、工具事件与活性阶段/类别/远端状态等结构性字段，
 * 刻意排除高频变动的毫秒级时间戳（lastFrameAt/lastProgressAt/lastProbeAt），
 * 使连续同类流式帧按 keepaliveMs（15s）低频保活落库，而阶段/状态切换按 intervalMs（1.5s）快速落库。
 */
function computeActivityFingerprint(snapshot: ActivitySnapshot | null): string {
  if (!snapshot) return '';
  const lv = snapshot.liveness;
  return JSON.stringify({
    t: snapshot.activityText ?? '',
    e: snapshot.toolEvents ?? null,
    l: lv
      ? {
          p: lv.phase ?? '',
          k: lv.lastKind ?? '',
          r: lv.remoteState ?? '',
          s: lv.silenceExtensionsUsed ?? null,
        }
      : null,
  });
}

/**
 * 按 runId 维护 leading + trailing 节流、语义指纹去重与 15s 有效活动保活：
 * - 脱离 #runQueues 直接调用 store.recordRunActivity，并吞掉 STALE_CONTROL 等非致命异常绝不污染主 Run；
 * - 同类有效活动持续流入时，超过 keepaliveMs（默认 15s）强制保活落库一次刷新 updated_at 与 liveness；
 * - 无新事件时绝不启动合成心跳定时器；
 * - onStarted 完成后立即冲刷内存更新快照并对齐去重基线；
 * - 进入结算/早退前同步调用 takeAndDispose(runId) 取消挂起定时器并回收最后活动与 liveness 快照，杜绝迟到定时器倒覆盖终态。
 */
export class RunActivityTracker {
  readonly #instanceId: string;
  readonly #store: Pick<StoreHandle, 'recordRunActivity'>;
  readonly #intervalMs: number;
  readonly #keepaliveMs: number;
  readonly #now: () => number;
  readonly #runs = new Map<string, RunActivityState>();

  constructor(options: RunActivityTrackerOptions) {
    this.#instanceId = options.instanceId;
    this.#store = options.store;
    this.#intervalMs = Math.max(0, Math.floor(options.intervalMs ?? DEFAULT_ACTIVITY_THROTTLE_MS));
    this.#keepaliveMs = Math.max(0, Math.floor(options.keepaliveMs ?? DEFAULT_ACTIVITY_KEEPALIVE_MS));
    this.#now = options.now ?? (() => Date.now());
  }

  #getOrCreate(runId: string): RunActivityState {
    let state = this.#runs.get(runId);
    if (!state) {
      state = {
        lastAttemptAt: null,
        lastFlushedAt: null,
        lastFlushedFingerprint: null,
        latest: null,
        pending: null,
        timer: null,
        timerIsKeepalive: false,
        disposed: false,
      };
      this.#runs.set(runId, state);
    }
    return state;
  }

  #clearTimer(state: RunActivityState): void {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.timerIsKeepalive = false;
  }

  #isKeepaliveDue(state: RunActivityState, currentNow: number): boolean {
    if (this.#keepaliveMs === 0) return true;
    if (state.lastFlushedAt === null) return true;
    return currentNow - state.lastFlushedAt >= this.#keepaliveMs;
  }

  #scheduleTrailing(
    runId: string,
    state: RunActivityState,
    currentNow: number,
    isKeepaliveOnly: boolean,
  ): void {
    if (state.disposed || !state.pending) return;
    if (state.timer !== null) {
      // 若此前挂起的是较长保活定时器，而此刻出现了新语义变更，则立即取消重排为较短节流窗口
      if (state.timerIsKeepalive && !isKeepaliveOnly) {
        this.#clearTimer(state);
      } else {
        return;
      }
    }
    const intervalRem =
      state.lastAttemptAt === null
        ? 0
        : Math.max(0, this.#intervalMs - (currentNow - state.lastAttemptAt));
    const keepaliveRem =
      state.lastFlushedAt === null
        ? 0
        : Math.max(0, this.#keepaliveMs - (currentNow - state.lastFlushedAt));
    const delayMs = Math.max(1, isKeepaliveOnly ? Math.max(intervalRem, keepaliveRem) : intervalRem);

    state.timerIsKeepalive = isKeepaliveOnly;
    state.timer = setTimeout(() => {
      state.timer = null;
      state.timerIsKeepalive = false;
      if (state.disposed || !state.pending) return;
      const pendingSnap = state.pending;
      state.pending = null;
      const fp = computeActivityFingerprint(state.latest);
      const triggerNow = this.#now();
      const keepaliveDue = this.#isKeepaliveDue(state, triggerNow);
      if (fp !== state.lastFlushedFingerprint || keepaliveDue) {
        const snapToFlush = mergeSnapshots(pendingSnap, {
          ...(state.latest?.liveness !== undefined ? { liveness: state.latest.liveness } : {}),
        });
        this.#flush(runId, state, snapToFlush, fp);
      } else {
        // 仅当存在未落库新事件且时钟微差提前唤醒时补齐剩余保活延迟
        state.pending = pendingSnap;
        this.#scheduleTrailing(runId, state, triggerNow, true);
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
    try {
      this.#store.recordRunActivity({
        runId,
        instanceId: this.#instanceId,
        ...(snapshot.activityText !== undefined ? { activityText: snapshot.activityText } : {}),
        ...(snapshot.toolEvents !== undefined ? { toolEvents: snapshot.toolEvents } : {}),
        ...(snapshot.liveness !== undefined ? { liveness: snapshot.liveness } : {}),
      });
      const flushedNow = this.#now();
      state.lastAttemptAt = flushedNow;
      state.lastFlushedAt = flushedNow;
      state.lastFlushedFingerprint = fingerprint;
    } catch {
      // 在同步 SQLite 锁等待（如 busy_timeout=2000ms）返回后重新记录尝试时间，避免下一条积压活动立刻再次同步冲库
      const failedNow = this.#now();
      state.lastAttemptAt = failedNow;
      if (!state.disposed && state.latest) {
        state.pending = state.latest;
        if (this.#intervalMs > 0) {
          this.#scheduleTrailing(runId, state, failedNow, false);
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
    const liveness = sanitizeRunLiveness(input.liveness);
    if (activityText === undefined && toolEvents === undefined && liveness === undefined) return;

    const deltaSnapshot: ActivitySnapshot = {
      ...(activityText !== undefined ? { activityText } : {}),
      ...(toolEvents !== undefined ? { toolEvents } : {}),
      ...(liveness !== undefined ? { liveness } : {}),
    };
    const nextLatest = mergeSnapshots(state.latest, deltaSnapshot);
    state.latest = nextLatest;

    const nextFingerprint = computeActivityFingerprint(nextLatest);
    const currentNow = this.#now();
    const isSameFingerprint = nextFingerprint === state.lastFlushedFingerprint;
    const canFlushLeading =
      state.lastAttemptAt === null ||
      this.#intervalMs === 0 ||
      currentNow - state.lastAttemptAt >= this.#intervalMs;

    if (isSameFingerprint) {
      const keepaliveDue = this.#isKeepaliveDue(state, currentNow);
      const keepalivePayload = mergeSnapshots(state.pending, {
        ...(nextLatest.activityText !== undefined ? { activityText: nextLatest.activityText } : {}),
        ...(deltaSnapshot.toolEvents !== undefined ? { toolEvents: deltaSnapshot.toolEvents } : {}),
        ...(nextLatest.liveness !== undefined ? { liveness: nextLatest.liveness } : {}),
      });
      if (keepaliveDue && canFlushLeading) {
        this.#clearTimer(state);
        state.pending = null;
        this.#flush(runId, state, keepalivePayload, nextFingerprint);
        return;
      }
      state.pending = keepalivePayload;
      this.#scheduleTrailing(runId, state, currentNow, true);
      return;
    }

    if (canFlushLeading) {
      this.#clearTimer(state);
      const flushPayload = mergeSnapshots(state.pending, deltaSnapshot);
      state.pending = null;
      this.#flush(runId, state, flushPayload, nextFingerprint);
      return;
    }

    state.pending = mergeSnapshots(state.pending, deltaSnapshot);
    this.#scheduleTrailing(runId, state, currentNow, false);
  }

  /** onStarted 完成后调用：若内存存在更新活动快照则立即冲刷并对齐去重基线。 */
  reconcileAfterStarted(runId: string, startedActivityText?: string): void {
    const state = this.#runs.get(runId);
    if (state?.disposed) return;

    if (state && state.latest) {
      const latestFp = computeActivityFingerprint(state.latest);
      if (state.pending !== null || latestFp !== state.lastFlushedFingerprint) {
        this.#clearTimer(state);
        const snap = state.pending
          ? mergeSnapshots(state.pending, {
              ...(state.latest.liveness !== undefined ? { liveness: state.latest.liveness } : {}),
            })
          : state.latest;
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
        baselineState.lastFlushedAt = this.#now();
      }
    }
  }

  /** 进入终态结算或异常早退前同步调用：取消挂起定时器、阻断迟到写入并回收最后活动快照（含末窗 liveness）。 */
  takeAndDispose(runId: string): ActivitySnapshot | null {
    const state = this.#getOrCreate(runId);
    state.disposed = true;
    this.#clearTimer(state);
    state.pending = null;
    return state.latest;
  }

  /** 运行任务彻底结束后回收内存条目。 */
  cleanup(runId: string): void {
    const state = this.#runs.get(runId);
    if (!state) return;
    this.#clearTimer(state);
    this.#runs.delete(runId);
  }

  disposeAll(): void {
    for (const state of this.#runs.values()) {
      state.disposed = true;
      this.#clearTimer(state);
      state.pending = null;
    }
    this.#runs.clear();
  }
}
