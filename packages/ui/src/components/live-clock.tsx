// packages/ui/src/components/live-clock.tsx — 1s 轻量级叶子时间订阅、窄栏防失明返回条与安全剪贴板复制辅助

import { createContext, useContext, useSyncExternalStore } from 'react';
import {
  formatClockOrDate,
  formatElapsed,
  formatLocalDateTime,
  resolveUnresolvedRunIds,
} from '../formatters.ts';
import type { BoardViewSnapshot } from '../state-store.ts';

export interface LiveClockStore {
  subscribe(listener: () => void): () => void;
  getNow(): number;
  tick(nowMs?: number): void;
}

export function createLiveClock(initialNowMs: number = Date.now()): LiveClockStore {
  let nowMs = initialNowMs;
  const listeners = new Set<() => void>();

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getNow(): number {
      return nowMs;
    },
    tick(nextNowMs: number = Date.now()): void {
      nowMs = nextNowMs;
      for (const listener of [...listeners]) {
        if (listeners.has(listener)) {
          listener();
        }
      }
    },
  };
}

const STATIC_CLOCK: LiveClockStore = createLiveClock();

export const LiveClockContext = createContext<LiveClockStore>(STATIC_CLOCK);

function useLiveNow(active: boolean): number {
  const clock = useContext(LiveClockContext);
  return useSyncExternalStore(
    (listener) => (active ? clock.subscribe(listener) : () => {}),
    () => clock.getNow(),
    () => clock.getNow(),
  );
}

export interface LiveElapsedProps {
  readonly startedAt: string | null | undefined;
  readonly endedAt: string | null | undefined;
  readonly className?: string;
}

/** 仅在未结束的运行项上订阅 1s tick，实现局部纯文本耗时刷新。 */
export function LiveElapsed({ startedAt, endedAt, className = 'ov-elapsed' }: LiveElapsedProps) {
  const isLive = Boolean(startedAt) && !endedAt;
  const nowMs = useLiveNow(isLive);
  return (
    <span className={className} data-live-elapsed={startedAt ?? ''} data-live-ended={endedAt ?? ''}>
      {formatElapsed(startedAt, endedAt, nowMs)}
    </span>
  );
}

export interface LiveTimeProps {
  readonly iso: string | null | undefined;
  readonly prefix?: string;
  readonly className?: string;
}

/** 支持跨午夜自然日期切换的轻量级时间节点（非空前缀统一渲染为「${prefix}于 」并附完整本地日期时间 title）。 */
export function LiveTime({ iso, prefix = '', className = 'ov-time' }: LiveTimeProps) {
  const nowMs = useLiveNow(Boolean(iso));
  const formatted = formatClockOrDate(iso, nowMs);
  const fullLocal = formatLocalDateTime(iso);
  const displayPrefix = prefix.length > 0 ? (prefix.endsWith('于') ? prefix : `${prefix}于`) : '';
  const text = displayPrefix.length > 0 ? `${displayPrefix} ${formatted}` : formatted;
  const titleText =
    fullLocal !== undefined
      ? displayPrefix.length > 0
        ? `${displayPrefix} ${fullLocal}`
        : fullLocal
      : undefined;
  return (
    <span
      className={className}
      data-live-time={iso ?? ''}
      data-time-prefix={prefix}
      title={titleText}
    >
      {text}
    </span>
  );
}

/** 窄栏推入式详情顶部粘性返回条 + 防失明全局告警徽章（待决 N / ⚠ 占位 M）。 */
export function NarrowDrillBar({
  kind,
  backLabel,
  crumb,
  snapshot,
  onBack,
}: {
  readonly kind: 'case' | 'run';
  readonly backLabel: string;
  readonly crumb: string;
  readonly snapshot: BoardViewSnapshot;
  readonly onBack: () => void;
}) {
  if (snapshot.isWideLayout) return null;
  const waiting =
    snapshot.waitingCaseCount ?? snapshot.cases.filter((c) => c.state === 'waiting').length;
  let unknown = snapshot.unresolvedUnknownCount;
  if (unknown === null) {
    const ids = new Set<string>();
    for (const r of snapshot.runs) {
      if (r.status === 'unknown' && !r.releasedAt) ids.add(r.runId);
    }
    for (const c of snapshot.cases) {
      for (const id of resolveUnresolvedRunIds(c)) ids.add(id);
    }
    unknown = ids.size;
  }

  return (
    <div className="ov-drill-bar" data-drill-bar={kind}>
      <div className="ov-drill-left">
        <button
          type="button"
          className="ov-btn ov-btn-ghost ov-back-btn"
          data-action="narrow-back"
          onClick={onBack}
        >
          {backLabel}
        </button>
        <span className="ov-crumb">{crumb}</span>
      </div>
      <div className="ov-drill-alerts" title="全局待处理与未停稳占位防失明提示">
        {waiting > 0 ? <span className="ov-badge ov-tone-amber">待决 {waiting}</span> : null}
        {unknown > 0 ? <span className="ov-badge ov-tone-red">⚠ 占位 {unknown}</span> : null}
      </div>
    </div>
  );
}

/** 安全复制纯文本到剪贴板（零 DOM HTML 操作，不支持剪贴板时静默返回 false）。 */
export async function copyPlainText(text: string): Promise<boolean> {
  if (typeof text !== 'string' || text.length === 0) return false;
  const nav = (
    globalThis as unknown as {
      readonly navigator?: { readonly clipboard?: { writeText?(value: string): Promise<void> } };
    }
  ).navigator;
  if (typeof nav?.clipboard?.writeText === 'function') {
    try {
      await nav.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}
