// packages/ui/src/components/WaterfallGrid.tsx — 单列宽等宽瀑布流容器（SSR/无测量环境退化标准 CSS Grid，浏览器同步实测密铺并防轮询跳列）

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from 'react';
import {
  WATERFALL_COL_GAP,
  WATERFALL_MIN_COL_WIDTH,
  WATERFALL_ROW_GAP,
  computeWaterfallColumns,
  computeWaterfallLayout,
  getPinnedFirstKey,
  resolveWaterfallPreferredCols,
  type WaterfallItemInput,
  type WaterfallStabilityCache,
} from '../waterfall-layout.ts';

export interface WaterfallGridItem {
  readonly key: string;
  readonly pinFirstColumn?: boolean;
  readonly node: ReactNode;
}

export interface WaterfallGridProps {
  readonly items: readonly WaterfallGridItem[];
  readonly layoutVersion: number;
  readonly className?: string;
  readonly dataAttrName?: 'data-active-grid' | 'data-history-waterfall';
  readonly onLayoutReflow?: () => void;
}

interface ResizeObserverEntryLike {
  readonly target?: Element;
  readonly contentRect?: { readonly width: number; readonly height?: number };
}

interface ResizeObserverLike {
  observe(target: Element): void;
  unobserve?(target: Element): void;
  disconnect(): void;
}

const EMPTY_CACHE: WaterfallStabilityCache = {
  cols: 0,
  pinnedFirstKey: null,
  colByKey: new Map(),
  heightByKey: new Map(),
};

function hasBrowserLayoutMetrics(el: HTMLElement | null): el is HTMLElement {
  if (!el) return false;
  return typeof el.clientWidth === 'number' && typeof el.offsetHeight === 'number';
}

function getWaterfallItemElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.children).filter(
    (node): node is HTMLElement =>
      typeof node.getAttribute === 'function' && node.getAttribute('data-wf-item') === 'true',
  );
}

export function WaterfallGrid({
  items,
  layoutVersion,
  className,
  dataAttrName,
  onLayoutReflow,
}: WaterfallGridProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cacheRef = useRef<WaterfallStabilityCache>(EMPTY_CACHE);
  const lastObservedWidthRef = useRef<number>(-1);
  const observerRef = useRef<ResizeObserverLike | null>(null);
  const observedItemsRef = useRef<Set<Element>>(new Set());
  const onLayoutReflowRef = useRef(onLayoutReflow);
  onLayoutReflowRef.current = onLayoutReflow;

  const syncObservedItems = useCallback((childNodes: readonly HTMLElement[]): void => {
    const observer = observerRef.current;
    if (!observer) return;
    const nextSet = new Set<Element>(childNodes);
    for (const prev of observedItemsRef.current) {
      if (!nextSet.has(prev)) {
        observer.unobserve?.(prev);
        observedItemsRef.current.delete(prev);
      }
    }
    for (const next of nextSet) {
      if (!observedItemsRef.current.has(next)) {
        observer.observe(next);
        observedItemsRef.current.add(next);
      }
    }
  }, []);

  const performLayout = useCallback((): void => {
    const container = containerRef.current;
    if (!hasBrowserLayoutMetrics(container)) return;

    const childNodes = getWaterfallItemElements(container);
    syncObservedItems(childNodes);

    const width = container.clientWidth;
    if (width <= 0) return;

    if (childNodes.length === 0) {
      container.style.height = '';
      container.removeAttribute('data-wf-ready');
      cacheRef.current = EMPTY_CACHE;
      return;
    }

    const { cols, colWidth } = computeWaterfallColumns(
      width,
      WATERFALL_MIN_COL_WIDTH,
      WATERFALL_COL_GAP,
    );

    // 先统一赋值单列宽，确保实测高度与最终排布宽度严格一致
    for (const el of childNodes) {
      el.style.width = `${colWidth}px`;
    }

    const measuredItems: WaterfallItemInput[] = [];
    let anyPositiveHeight = false;
    for (const el of childNodes) {
      const key = el.getAttribute('data-wf-key') ?? '';
      const h = el.offsetHeight;
      if (h > 0) anyPositiveHeight = true;
      measuredItems.push({
        key,
        height: h,
        pinFirstColumn: el.getAttribute('data-pin-first-col') === 'true',
      });
    }

    // 非真实排版引擎（所有节点 offsetHeight 均为 0）保持 CSS Grid 降级，避免叠压在 (0,0)
    if (!anyPositiveHeight) return;

    const preferredCols = resolveWaterfallPreferredCols(
      cacheRef.current,
      cols,
      measuredItems,
    );

    const layout = computeWaterfallLayout(width, measuredItems, {
      minColWidth: WATERFALL_MIN_COL_WIDTH,
      colGap: WATERFALL_COL_GAP,
      rowGap: WATERFALL_ROW_GAP,
      preferredCols,
    });

    const nextColByKey = new Map<string, number>();
    const nextHeightByKey = new Map<string, number>();
    for (let i = 0; i < layout.placements.length; i += 1) {
      const p = layout.placements[i]!;
      const el = childNodes[i]!;
      nextColByKey.set(p.key, p.col);
      nextHeightByKey.set(p.key, p.height);
      el.style.width = `${p.width}px`;
      el.style.transform = `translate3d(${p.x}px, ${p.y}px, 0)`;
    }

    container.style.height = `${layout.totalHeight}px`;
    container.setAttribute('data-wf-ready', 'true');
    container.setAttribute('data-wf-cols', String(layout.cols));
    cacheRef.current = {
      cols: layout.cols,
      pinnedFirstKey: getPinnedFirstKey(measuredItems),
      colByKey: nextColByKey,
      heightByKey: nextHeightByKey,
    };
    lastObservedWidthRef.current = Math.round(width);
    onLayoutReflowRef.current?.();
  }, [syncObservedItems]);

  const itemsSignature = items.map((it) => `${it.key}:${it.pinFirstColumn ? '1' : '0'}`).join('\0');

  useLayoutEffect(() => {
    performLayout();
  }, [layoutVersion, itemsSignature, performLayout]);

  useEffect(() => {
    const container = containerRef.current;
    if (!hasBrowserLayoutMetrics(container)) return;

    const g = globalThis as unknown as {
      readonly window?: {
        readonly ResizeObserver?: new (
          callback: (entries: readonly ResizeObserverEntryLike[]) => void,
        ) => ResizeObserverLike;
        addEventListener?(type: string, listener: () => void): void;
        removeEventListener?(type: string, listener: () => void): void;
        requestAnimationFrame?(cb: () => void): number;
        cancelAnimationFrame?(id: number): void;
      };
      readonly ResizeObserver?: new (
        callback: (entries: readonly ResizeObserverEntryLike[]) => void,
      ) => ResizeObserverLike;
      requestAnimationFrame?(cb: () => void): number;
      cancelAnimationFrame?(id: number): void;
    };
    const win = g.window;
    const raf = win?.requestAnimationFrame ?? g.requestAnimationFrame;
    const cancelRaf = win?.cancelAnimationFrame ?? g.cancelAnimationFrame;

    let rafId = 0;
    const scheduleReflow = (): void => {
      if (typeof raf === 'function') {
        if (rafId && typeof cancelRaf === 'function') cancelRaf(rafId);
        rafId = raf(() => {
          rafId = 0;
          performLayout();
        });
      } else {
        performLayout();
      }
    };

    const onWindowResize = (): void => {
      const nextW = Math.round(container.clientWidth);
      if (Math.abs(nextW - lastObservedWidthRef.current) < 1) return;
      scheduleReflow();
    };
    win?.addEventListener?.('resize', onWindowResize);

    const ResizeObserverCtor = win?.ResizeObserver ?? g.ResizeObserver;
    let observer: ResizeObserverLike | null = null;
    if (typeof ResizeObserverCtor === 'function') {
      lastObservedWidthRef.current = Math.round(container.clientWidth);
      observer = new ResizeObserverCtor((entries) => {
        let needsReflow = false;
        for (const entry of entries) {
          const target = entry.target as HTMLElement | undefined;
          if (!target || target === container) {
            const rawW =
              entry.contentRect && Number.isFinite(entry.contentRect.width)
                ? entry.contentRect.width
                : container.clientWidth;
            if (Math.abs(Math.round(rawW) - lastObservedWidthRef.current) >= 1) {
              needsReflow = true;
              break;
            }
          } else if (
            typeof target.getAttribute === 'function' &&
            target.getAttribute('data-wf-item') === 'true'
          ) {
            const key = target.getAttribute('data-wf-key') ?? '';
            const prevH = cacheRef.current.heightByKey.get(key);
            const nextH =
              typeof target.offsetHeight === 'number' && Number.isFinite(target.offsetHeight)
                ? Math.ceil(target.offsetHeight)
                : entry.contentRect &&
                    typeof entry.contentRect.height === 'number' &&
                    Number.isFinite(entry.contentRect.height)
                  ? Math.ceil(entry.contentRect.height)
                  : 0;
            if (prevH === undefined ? nextH > 0 : Math.abs(nextH - prevH) >= 1) {
              needsReflow = true;
              break;
            }
          }
        }
        if (needsReflow) scheduleReflow();
      });
      observerRef.current = observer;
      observer.observe(container);
      syncObservedItems(getWaterfallItemElements(container));
    }

    return () => {
      if (rafId && typeof cancelRaf === 'function') cancelRaf(rafId);
      win?.removeEventListener?.('resize', onWindowResize);
      observer?.disconnect();
      observerRef.current = null;
      observedItemsRef.current.clear();
    };
  }, [performLayout, syncObservedItems]);

  const containerProps: Record<string, string | undefined> = {};
  if (dataAttrName) {
    containerProps[dataAttrName] = 'true';
  }

  return (
    <div
      ref={containerRef}
      className={`ov-card-grid ov-waterfall${className ? ` ${className}` : ''}`}
      {...containerProps}
    >
      {items.map((item) => (
        <div
          key={item.key}
          className="ov-wf-item"
          data-wf-item="true"
          data-wf-key={item.key}
          data-pin-first-col={item.pinFirstColumn ? 'true' : undefined}
        >
          {item.node}
        </div>
      ))}
    </div>
  );
}
