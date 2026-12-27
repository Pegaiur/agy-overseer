// packages/ui/src/components/live-clock.tsx — 1s 轻量级叶子时间订阅与安全剪贴板复制辅助

import { createContext, useContext, useSyncExternalStore } from 'react';
import {
  formatClockOrDate,
  formatElapsed,
  formatLocalDateTime,
} from '../formatters.ts';
import { formatSessionDateBadge } from '../history-pager.ts';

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

function toLocalDayKey(ms: number): number {
  const d = new Date(ms);
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
}

/** 仅按本地自然日键订阅 LiveClockContext：同日内零 1s 重渲染，跨 00:00 午夜自动刷新一次。 */
export function useLocalDayNowMs(active: boolean): number {
  const clock = useContext(LiveClockContext);
  useSyncExternalStore(
    (listener) => (active ? clock.subscribe(listener) : () => {}),
    () => (active ? toLocalDayKey(clock.getNow()) : 0),
    () => (active ? toLocalDayKey(clock.getNow()) : 0),
  );
  return clock.getNow();
}

export interface SessionDateBadgeProps {
  readonly iso: string | null | undefined;
  readonly className?: string;
}

/** 历史会话卡头轻量时间印记（今天/昨天/周X/MM-DD），仅在跨午夜时局部重渲染。 */
export function SessionDateBadge({ iso, className = 'ov-unit-time' }: SessionDateBadgeProps) {
  const nowMs = useLocalDayNowMs(Boolean(iso));
  const label = formatSessionDateBadge(iso, nowMs);
  if (!label) return null;
  const fullLocal = formatLocalDateTime(iso);
  return (
    <span className={className} data-session-time={iso ?? ''} title={fullLocal}>
      {label}
    </span>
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
