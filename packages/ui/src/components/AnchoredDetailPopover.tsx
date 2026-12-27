// packages/ui/src/components/AnchoredDetailPopover.tsx — 全宽锚定浮动详情 Popover（半透 evenodd 镂空遮罩、动态落位、防失明顶栏与焦点归还）

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from 'react';
import type { BoardController } from '../controller.ts';
import { resolveUnresolvedRunIds } from '../formatters.ts';
import {
  computeBackdropCutoutPolygon,
  computePopoverLayout,
  type PopoverLayout,
  type PopoverRect,
  type PopoverStageRect,
} from '../popover-geometry.ts';
import type { BoardViewSnapshot } from '../state-store.ts';
import { CaseDetailView } from './CaseDetailView.tsx';
import { RunDetailView } from './RunDetailView.tsx';

export interface AnchoredDetailPopoverProps {
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
  readonly stageRef: RefObject<HTMLDivElement | null>;
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly entryAnchorHintRef?: RefObject<string | null>;
  readonly relayoutRef?: RefObject<(() => void) | null>;
}

interface PopoverGeometryState {
  readonly measured: boolean;
  readonly layout: PopoverLayout;
  readonly cutoutPolygon: string | null;
}

const INITIAL_SSR_LAYOUT: PopoverLayout = Object.freeze({
  placement: 'floating',
  left: 12,
  top: 10,
  bottom: null,
  width: 0,
  maxHeight: 560,
  arrowX: 0,
  autoScrollTop: null,
  sideMargin: 12,
});

const INITIAL_GEOMETRY_STATE: PopoverGeometryState = Object.freeze({
  measured: false,
  layout: INITIAL_SSR_LAYOUT,
  cutoutPolygon: null,
});

function isSameLayout(a: PopoverLayout, b: PopoverLayout): boolean {
  return (
    a.placement === b.placement &&
    a.left === b.left &&
    a.top === b.top &&
    a.bottom === b.bottom &&
    a.width === b.width &&
    a.maxHeight === b.maxHeight &&
    a.arrowX === b.arrowX &&
    a.sideMargin === b.sideMargin
  );
}

function readElementRect(el: Element | null | undefined): PopoverRect | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null;
  const r = el.getBoundingClientRect();
  if (
    !r ||
    !Number.isFinite(r.left) ||
    !Number.isFinite(r.top) ||
    !Number.isFinite(r.width) ||
    !Number.isFinite(r.height)
  ) {
    return null;
  }
  return {
    left: r.left,
    top: r.top,
    right: Number.isFinite(r.right) ? r.right : r.left + r.width,
    bottom: Number.isFinite(r.bottom) ? r.bottom : r.top + r.height,
    width: r.width,
    height: r.height,
  };
}

function findClosestAttr(node: unknown, attrName: string): string | null {
  let cur = node as {
    getAttribute?(name: string): string | null;
    parentNode?: unknown;
    parentElement?: unknown;
  } | null;
  while (cur) {
    const val = typeof cur.getAttribute === 'function' ? cur.getAttribute(attrName) : null;
    if (typeof val === 'string' && val.length > 0) {
      return val;
    }
    cur = (cur.parentElement ?? cur.parentNode ?? null) as typeof cur;
  }
  return null;
}

function readActiveDocumentAnchorKey(): string | null {
  const doc = (
    globalThis as unknown as {
      readonly document?: { readonly activeElement?: unknown };
    }
  ).document;
  return findClosestAttr(doc?.activeElement ?? null, 'data-anchor-key');
}

function findHistoryLaneToggle(
  container: Element | null | undefined,
  laneKey: string | null,
): HTMLElement | null {
  if (!container || !laneKey) return null;
  const escaped = laneKey.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const direct = container.querySelector?.(
    `[data-action="toggle-history-lane"][data-lane-key="${escaped}"]`,
  );
  if (direct) return direct as HTMLElement;
  const all = container.querySelectorAll?.('[data-action="toggle-history-lane"]');
  if (!all) return null;
  for (let i = 0; i < all.length; i += 1) {
    const node = all[i];
    if (node?.getAttribute?.('data-lane-key') === laneKey) {
      return node as HTMLElement;
    }
  }
  return null;
}

function findAnchorElement(
  container: Element | null | undefined,
  anchorKey: string | null,
): HTMLElement | null {
  if (!container || !anchorKey) return null;
  const escaped = anchorKey.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const direct = container.querySelector?.(`[data-anchor-key="${escaped}"]`);
  if (direct) return direct as HTMLElement;
  const all = container.querySelectorAll?.('[data-anchor-key]');
  if (!all) return null;
  for (let i = 0; i < all.length; i += 1) {
    const node = all[i];
    if (node?.getAttribute?.('data-anchor-key') === anchorKey) {
      return node as HTMLElement;
    }
  }
  return null;
}

function resolveGlobalAlerts(snapshot: BoardViewSnapshot): {
  readonly waiting: number;
  readonly unknown: number;
} {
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
  return { waiting, unknown };
}

export function AnchoredDetailPopover({
  snapshot,
  controller,
  stageRef,
  listRef,
  entryAnchorHintRef,
  relayoutRef,
}: AnchoredDetailPopoverProps) {
  const isOpen = snapshot.selected !== null;
  const selectedKey = isOpen ? `${snapshot.selected.kind}:${snapshot.selected.id}` : null;
  const activeAnchorKey = isOpen ? (snapshot.detailAnchorKey ?? selectedKey) : null;

  const [geometry, setGeometry] = useState<PopoverGeometryState>(INITIAL_GEOMETRY_STATE);
  const lastAutoScrolledAnchorRef = useRef<string | null>(null);
  const entryAnchorKeyRef = useRef<string | null>(null);
  const lastAnchorKeyRef = useRef<string | null>(null);
  const lastSelectedKeyRef = useRef<string | null>(null);
  const lastRunKeyRef = useRef<string | null>(null);
  const lastHistoryLaneKeyRef = useRef<string | null>(null);
  const wasOpenRef = useRef<boolean>(false);

  const recomputeGeometry = useCallback(
    (allowAutoScroll: boolean): void => {
      if (!isOpen) return;
      const stageEl = stageRef.current;
      const stageRectRaw = readElementRect(stageEl);
      if (!stageRectRaw || stageRectRaw.width <= 0 || stageRectRaw.height <= 0) {
        setGeometry((prev) => (prev.measured ? INITIAL_GEOMETRY_STATE : prev));
        return;
      }

      const stage: PopoverStageRect = {
        left: stageRectRaw.left,
        top: stageRectRaw.top,
        width: stageRectRaw.width,
        height: stageRectRaw.height,
      };
      const listEl = listRef.current;
      const anchorEl = findAnchorElement(listEl ?? stageEl, activeAnchorKey);
      const anchorRect = readElementRect(anchorEl);

      const scrollTop =
        listEl && Number.isFinite(listEl.scrollTop) ? Math.max(0, listEl.scrollTop) : 0;
      const scrollHeight =
        listEl && Number.isFinite(listEl.scrollHeight) ? Math.max(0, listEl.scrollHeight) : 0;
      const clientHeight =
        listEl && Number.isFinite(listEl.clientHeight) ? Math.max(0, listEl.clientHeight) : 0;
      const scrollBounds = listEl
        ? { scrollTop, maxScrollTop: Math.max(0, scrollHeight - clientHeight) }
        : null;

      const nextLayout = computePopoverLayout({
        stage,
        anchor: anchorRect,
        scroll: scrollBounds,
        allowAutoScroll,
      });

      let effectiveAnchor = anchorRect;
      if (allowAutoScroll && nextLayout.autoScrollTop !== null && listEl) {
        const delta = nextLayout.autoScrollTop - scrollTop;
        if (typeof listEl.scrollTo === 'function') {
          listEl.scrollTo({ top: nextLayout.autoScrollTop, behavior: 'auto' });
        } else {
          listEl.scrollTop = nextLayout.autoScrollTop;
        }
        if (anchorRect) {
          const postScrollRect = readElementRect(anchorEl);
          if (postScrollRect && postScrollRect.top !== anchorRect.top) {
            effectiveAnchor = postScrollRect;
          } else {
            effectiveAnchor = {
              left: anchorRect.left,
              right: anchorRect.right,
              width: anchorRect.width,
              height: anchorRect.height,
              top: anchorRect.top - delta,
              bottom: anchorRect.bottom - delta,
            };
          }
        }
      }

      const nextCutout = computeBackdropCutoutPolygon(stage, effectiveAnchor);
      setGeometry((prev) => {
        if (
          prev.measured &&
          prev.cutoutPolygon === nextCutout &&
          isSameLayout(prev.layout, nextLayout)
        ) {
          return prev;
        }
        return {
          measured: true,
          layout: nextLayout,
          cutoutPolygon: nextCutout,
        };
      });
    },
    [isOpen, activeAnchorKey, stageRef, listRef],
  );

  // 首次打开或切锚时允许自动微滚；列表版本（轮询重排）更新时原地重算定位与镂空
  useLayoutEffect(() => {
    if (!isOpen) {
      lastAutoScrolledAnchorRef.current = null;
      setGeometry((prev) => (prev.measured ? INITIAL_GEOMETRY_STATE : prev));
      return;
    }
    lastAnchorKeyRef.current = activeAnchorKey;
    lastSelectedKeyRef.current = selectedKey;
    if (selectedKey?.startsWith('run:')) {
      lastRunKeyRef.current = selectedKey;
    }
    const currentAnchorEl = findAnchorElement(listRef.current ?? stageRef.current, activeAnchorKey);
    const laneKey = findClosestAttr(currentAnchorEl, 'data-history-lane');
    if (laneKey) {
      lastHistoryLaneKeyRef.current = laneKey;
    }
    const allowAutoScroll = lastAutoScrolledAnchorRef.current !== activeAnchorKey;
    lastAutoScrolledAnchorRef.current = activeAnchorKey;
    recomputeGeometry(allowAutoScroll);
  }, [isOpen, activeAnchorKey, selectedKey, snapshot.version, recomputeGeometry]);

  // 打开时优先采纳列表同步捕获的入口锚点（防卸载节点清焦）；关闭时按「末次锚点 → 入口锚点 → 末次选中/访问 Run → 关联单任务 Run」回落归还焦点
  useLayoutEffect(() => {
    const prevOpen = wasOpenRef.current;
    wasOpenRef.current = isOpen;
    if (!prevOpen && isOpen) {
      const hint = entryAnchorHintRef?.current ?? null;
      if (entryAnchorHintRef) {
        entryAnchorHintRef.current = null;
      }
      entryAnchorKeyRef.current = hint ?? readActiveDocumentAnchorKey() ?? activeAnchorKey;
      return;
    }
    if (prevOpen && !isOpen) {
      if (entryAnchorHintRef) {
        entryAnchorHintRef.current = null;
      }
      const container = listRef.current ?? stageRef.current;
      const candidates: string[] = [];
      const pushCandidate = (key: string | null): void => {
        if (key && !candidates.includes(key)) candidates.push(key);
      };
      const lastAnchor = lastAnchorKeyRef.current;
      pushCandidate(lastAnchor);
      pushCandidate(entryAnchorKeyRef.current);
      pushCandidate(lastSelectedKeyRef.current);
      pushCandidate(lastRunKeyRef.current);
      if (lastAnchor?.startsWith('case:')) {
        const caseId = lastAnchor.slice(5);
        for (const run of snapshot.runs) {
          if (run.caseId === caseId) {
            pushCandidate(`run:${run.runId}`);
          }
        }
      }

      const lastHistoryLaneKey = lastHistoryLaneKeyRef.current;
      entryAnchorKeyRef.current = null;
      lastAnchorKeyRef.current = null;
      lastSelectedKeyRef.current = null;
      lastRunKeyRef.current = null;
      lastHistoryLaneKeyRef.current = null;

      let focused = false;
      for (const candidateKey of candidates) {
        const anchorEl = findAnchorElement(container, candidateKey);
        if (anchorEl) {
          anchorEl.focus?.();
          focused = true;
          break;
        }
      }
      if (!focused && lastHistoryLaneKey) {
        findHistoryLaneToggle(container, lastHistoryLaneKey)?.focus?.();
      }
    }
  }, [isOpen, activeAnchorKey, entryAnchorHintRef, listRef, stageRef, snapshot.runs]);

  // 监听画布 ResizeObserver、列表滚动与 window.resize，卸载/关闭时彻底清理
  useEffect(() => {
    if (!isOpen) return;
    const stageEl = stageRef.current;
    const listEl = listRef.current;
    const onRelayout = (): void => {
      recomputeGeometry(false);
    };

    listEl?.addEventListener?.('scroll', onRelayout, { passive: true });

    const g = globalThis as unknown as {
      readonly window?: {
        readonly ResizeObserver?: new (
          callback: () => void,
        ) => { observe(target: Element): void; disconnect(): void };
        addEventListener?(type: string, listener: () => void): void;
        removeEventListener?(type: string, listener: () => void): void;
      };
      readonly ResizeObserver?: new (
        callback: () => void,
      ) => { observe(target: Element): void; disconnect(): void };
    };
    const win = g.window;
    win?.addEventListener?.('resize', onRelayout);

    const ResizeObserverCtor = win?.ResizeObserver ?? g.ResizeObserver;
    let resizeObserver: { observe(target: Element): void; disconnect(): void } | null = null;
    if (typeof ResizeObserverCtor === 'function' && stageEl) {
      resizeObserver = new ResizeObserverCtor(() => {
        onRelayout();
      });
      resizeObserver.observe(stageEl);
    }

    return () => {
      listEl?.removeEventListener?.('scroll', onRelayout);
      win?.removeEventListener?.('resize', onRelayout);
      resizeObserver?.disconnect();
      resizeObserver = null;
    };
  }, [isOpen, stageRef, listRef, recomputeGeometry]);

  useEffect(() => {
    if (!relayoutRef) return;
    relayoutRef.current = isOpen ? () => recomputeGeometry(false) : null;
    return () => {
      relayoutRef.current = null;
    };
  }, [isOpen, relayoutRef, recomputeGeometry]);

  if (!isOpen || !snapshot.selected) {
    return null;
  }

  const { layout, measured, cutoutPolygon } = geometry;
  const { waiting, unknown } = resolveGlobalAlerts(snapshot);
  const canGoBackToCase =
    snapshot.selected.kind === 'run' && typeof snapshot.originCaseId === 'string' && snapshot.originCaseId.length > 0;
  const crumb = canGoBackToCase
    ? `${snapshot.originCaseId} › ${snapshot.selected.id}`
    : snapshot.selected.kind === 'run'
      ? `运行 · ${snapshot.selected.id}`
      : `协作 · ${snapshot.selected.id}`;

  const shellStyle: CSSProperties = measured
    ? ({
        left: `${layout.left}px`,
        width: `${layout.width}px`,
        maxHeight: `${layout.maxHeight}px`,
        ...(layout.top !== null ? { top: `${layout.top}px` } : {}),
        ...(layout.bottom !== null ? { bottom: `${layout.bottom}px` } : {}),
        ['--ov-arrow-x' as string]: `${layout.arrowX}px`,
      } as CSSProperties)
    : {};

  return (
    <>
      <div
        className="ov-popover-backdrop"
        data-popover-backdrop="true"
        style={cutoutPolygon ? { clipPath: cutoutPolygon } : undefined}
        onClick={() => controller.closeDetail()}
      />

      <aside
        className={`ov-popover-shell ov-popover-placement-${layout.placement}`}
        role="dialog"
        aria-modal="false"
        aria-label={snapshot.selected.kind === 'case' ? '协作详情浮层' : '运行详情浮层'}
        data-pane="detail"
        data-popover-shell="true"
        data-placement={layout.placement}
        data-popover-anchor={activeAnchorKey ?? ''}
        style={shellStyle}
      >
        {layout.placement !== 'floating' ? (
          <span className="ov-popover-arrow" data-popover-arrow="true" aria-hidden="true" />
        ) : null}

        <div className="ov-popover-bar" data-popover-bar="true">
          <div className="ov-popover-bar-left">
            {canGoBackToCase ? (
              <button
                type="button"
                className="ov-btn ov-btn-ghost ov-back-btn"
                data-action="detail-back"
                onClick={() => controller.goBackDetail()}
              >
                ← 返回所属协作
              </button>
            ) : null}
            <span className="ov-crumb">{crumb}</span>
          </div>

          <div className="ov-popover-bar-right">
            <div className="ov-popover-alerts" title="全局待处理与未停稳占位防失明提示">
              {waiting > 0 ? (
                <span className="ov-badge ov-tone-amber" data-popover-alert="waiting">
                  待决 {waiting}
                </span>
              ) : null}
              {unknown > 0 ? (
                <span className="ov-badge ov-tone-red" data-popover-alert="unknown">
                  ⚠ 占位 {unknown}
                </span>
              ) : null}
            </div>
            <button
              type="button"
              className="ov-btn ov-btn-ghost ov-popover-close-btn"
              data-action="close-detail"
              aria-label="关闭详情"
              onClick={() => controller.closeDetail()}
            >
              × 关闭
            </button>
          </div>
        </div>

        <div className="ov-popover-scroll" data-popover-scroll="true">
          {snapshot.selected.kind === 'case' ? (
            <CaseDetailView
              caseId={snapshot.selected.id}
              snapshot={snapshot}
              controller={controller}
            />
          ) : (
            <RunDetailView
              runId={snapshot.selected.id}
              snapshot={snapshot}
              controller={controller}
            />
          )}
        </div>
      </aside>
    </>
  );
}
