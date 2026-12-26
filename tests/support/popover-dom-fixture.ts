// tests/support/popover-dom-fixture.ts — 轻量独立 Popover 几何 DOM 夹具（DOMRect 映射、可控 ResizeObserver 与滚动容器辅助）

import type { PopoverRect } from '../../packages/ui/src/popover-geometry.ts';

export interface ScrollCallRecord {
  readonly top: number;
  readonly behavior: string | undefined;
}

export interface RectPatchHandle {
  setRect(el: object, rect: Partial<PopoverRect>): PopoverRect;
  deleteRect(el: object): void;
  getRect(el: object): PopoverRect;
  restore(): void;
}

const ZERO_RECT: PopoverRect = Object.freeze({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 });

function normalizeRect(input: Partial<PopoverRect>): PopoverRect {
  const left = input.left ?? 0;
  const top = input.top ?? 0;
  const width = input.width ?? (input.right !== undefined ? input.right - left : 0);
  const height = input.height ?? (input.bottom !== undefined ? input.bottom - top : 0);
  return Object.freeze({ left, top, right: input.right ?? left + width, bottom: input.bottom ?? top + height, width, height });
}

function savePropertyDescriptors(target: object, keys: readonly string[]): Map<string, PropertyDescriptor | undefined> {
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) saved.set(key, Object.getOwnPropertyDescriptor(target, key));
  return saved;
}

function restorePropertyDescriptors(target: object, saved: ReadonlyMap<string, PropertyDescriptor | undefined>): void {
  for (const [key, desc] of saved.entries()) {
    if (desc) Object.defineProperty(target, key, desc);
    else delete (target as Record<string, unknown>)[key];
  }
}

/** 为测试 DOM 元素提供按实例映射的可配置 getBoundingClientRect()，并支持无痕还原。 */
export function createRectRegistry(): RectPatchHandle {
  const rects = new WeakMap<object, PopoverRect>();
  const savedDescriptors = new Map<object, PropertyDescriptor | undefined>();

  const ensurePatched = (el: object): void => {
    if (savedDescriptors.has(el)) return;
    savedDescriptors.set(el, Object.getOwnPropertyDescriptor(el, 'getBoundingClientRect'));
    Object.defineProperty(el, 'getBoundingClientRect', {
      configurable: true,
      writable: true,
      value: () => rects.get(el) ?? ZERO_RECT,
    });
  };

  return {
    setRect(el, rawRect) {
      ensurePatched(el);
      const rect = normalizeRect(rawRect);
      rects.set(el, rect);
      return rect;
    },
    deleteRect: (el) => {
      rects.delete(el);
    },
    getRect: (el) => rects.get(el) ?? ZERO_RECT,
    restore() {
      for (const [el, desc] of savedDescriptors.entries()) {
        if (desc) Object.defineProperty(el, 'getBoundingClientRect', desc);
        else delete (el as Record<string, unknown>)['getBoundingClientRect'];
      }
      savedDescriptors.clear();
    },
  };
}

export interface FakeResizeObserverEntry {
  readonly target: object;
}

export interface FakeResizeObserverInstance {
  observe(target: object): void;
  unobserve(target: object): void;
  disconnect(): void;
}

export interface FakeResizeObserverController {
  readonly ObserverClass: new (
    callback: (entries: readonly FakeResizeObserverEntry[]) => void,
  ) => FakeResizeObserverInstance;
  readonly activeObserverCount: () => number;
  readonly observedTargets: () => readonly object[];
  readonly isObserving: (target: object) => boolean;
  trigger(targets?: readonly object[]): void;
  installOnWindow(win: Record<string, unknown>): () => void;
}

/** 可控 ResizeObserver 假实现，支持断言 observe/disconnect 清理及同步触发尺寸变更回调。 */
export function createFakeResizeObserverController(): FakeResizeObserverController {
  interface ObserverRecord {
    readonly callback: (entries: readonly FakeResizeObserverEntry[]) => void;
    readonly targets: Set<object>;
    disconnected: boolean;
  }
  const records = new Set<ObserverRecord>();

  class FakeResizeObserver implements FakeResizeObserverInstance {
    private readonly rec: ObserverRecord;
    constructor(callback: (entries: readonly FakeResizeObserverEntry[]) => void) {
      this.rec = { callback, targets: new Set<object>(), disconnected: false };
      records.add(this.rec);
    }
    observe(target: object): void {
      if (!this.rec.disconnected) this.rec.targets.add(target);
    }
    unobserve(target: object): void {
      this.rec.targets.delete(target);
    }
    disconnect(): void {
      this.rec.disconnected = true;
      this.rec.targets.clear();
      records.delete(this.rec);
    }
  }

  return {
    ObserverClass: FakeResizeObserver,
    activeObserverCount: () => records.size,
    observedTargets: () => [...new Set([...records].flatMap((r) => [...r.targets]))],
    isObserving: (target) => [...records].some((r) => r.targets.has(target)),
    trigger(targets) {
      for (const rec of [...records]) {
        if (rec.disconnected || rec.targets.size === 0) continue;
        const matched = targets ? targets.filter((t) => rec.targets.has(t)) : [...rec.targets];
        if (matched.length > 0) rec.callback(matched.map((target) => ({ target })));
      }
    },
    installOnWindow(win) {
      const saved = savePropertyDescriptors(win, ['ResizeObserver']);
      Object.defineProperty(win, 'ResizeObserver', { value: FakeResizeObserver, configurable: true, writable: true });
      return () => restorePropertyDescriptors(win, saved);
    },
  };
}

export interface ScrollContainerHandle {
  readonly scrollCalls: readonly ScrollCallRecord[];
  setMetrics(metrics: { scrollTop?: number; scrollHeight?: number; clientHeight?: number }): void;
  restore(): void;
}

/** 为测试容器注入 scrollTop / scrollHeight / clientHeight / scrollTo（自动钳制并记录调用）。 */
export function attachScrollContainer(
  el: Record<string, unknown>,
  initial: { scrollTop?: number; scrollHeight?: number; clientHeight?: number } = {},
): ScrollContainerHandle {
  const saved = savePropertyDescriptors(el, ['scrollTop', 'scrollHeight', 'clientHeight', 'scrollTo']);
  let scrollHeight = Math.max(0, initial.scrollHeight ?? 0);
  let clientHeight = Math.max(0, initial.clientHeight ?? 0);
  const clampScroll = (raw: number): number => Math.min(Math.max(0, scrollHeight - clientHeight), Math.max(0, raw));
  let scrollTop = clampScroll(initial.scrollTop ?? 0);
  const scrollCalls: ScrollCallRecord[] = [];

  Object.defineProperty(el, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
    set: (next: number) => { scrollHeight = Math.max(0, Number(next) || 0); scrollTop = clampScroll(scrollTop); },
  });
  Object.defineProperty(el, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
    set: (next: number) => { clientHeight = Math.max(0, Number(next) || 0); scrollTop = clampScroll(scrollTop); },
  });
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (next: number) => { const n = Number(next); if (Number.isFinite(n)) scrollTop = clampScroll(n); },
  });
  Object.defineProperty(el, 'scrollTo', {
    configurable: true,
    writable: true,
    value: (optionsOrX: number | { top?: number; behavior?: string }, maybeY?: number) => {
      const rawTop = typeof optionsOrX === 'number' ? (maybeY ?? optionsOrX) : (optionsOrX?.top ?? scrollTop);
      const behavior = typeof optionsOrX === 'object' && optionsOrX !== null ? optionsOrX.behavior : undefined;
      scrollTop = clampScroll(Number(rawTop) || 0);
      scrollCalls.push({ top: scrollTop, behavior });
    },
  });

  return {
    scrollCalls,
    setMetrics(metrics) {
      if (metrics.scrollHeight !== undefined) scrollHeight = Math.max(0, metrics.scrollHeight);
      if (metrics.clientHeight !== undefined) clientHeight = Math.max(0, metrics.clientHeight);
      scrollTop = clampScroll(metrics.scrollTop ?? scrollTop);
    },
    restore: () => restorePropertyDescriptors(el, saved),
  };
}
