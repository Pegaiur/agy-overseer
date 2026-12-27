// packages/ui/src/BoardApp.tsx — React 19 统一多列画布与全宽锚定 Popover 协作看板根组件

import { useEffect, useRef, useSyncExternalStore } from 'react';
import { AnchoredDetailPopover } from './components/AnchoredDetailPopover.tsx';
import { CatalogDrawers } from './components/CatalogDrawers.tsx';
import { ContextPreviewModal } from './components/ContextPreviewModal.tsx';
import { LiveClockContext, createLiveClock, type LiveClockStore } from './components/live-clock.tsx';
import { MasterList } from './components/MasterList.tsx';
import { TopBar } from './components/TopBar.tsx';
import type { BoardController } from './controller.ts';

export interface BoardAppProps {
  readonly controller: BoardController;
  readonly liveClock?: LiveClockStore;
}

const DEFAULT_SSR_CLOCK = createLiveClock();

/**
 * React 19 统一多列协作看板根组件：
 * - 通过 useSyncExternalStore 订阅缓存不可变 BoardViewSnapshot（支持浏览器与 renderToStaticMarkup）；
 * - 统一自适应多列 CSS Grid 画布 + 全宽锚定浮动 Popover 详情载体；
 * - 统一托管 Escape 层级关闭：优先关闭 ContextPreviewModal，其次关闭已打开的详情 Popover。
 */
export function BoardApp({ controller, liveClock }: BoardAppProps) {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const stageRef = useRef<HTMLDivElement | null>(null);
  const listPaneRef = useRef<HTMLDivElement | null>(null);
  const entryAnchorHintRef = useRef<string | null>(null);
  const popoverRelayoutRef = useRef<(() => void) | null>(null);

  const hasPreviewModal = snapshot.canUpdateModelContext && snapshot.pendingContextDraft !== null;
  const hasDetailPopover = snapshot.selected !== null;

  // 统一由根组件调度 Escape：ContextPreviewModal 打开时优先关闭弹窗，否则关闭 Popover
  useEffect(() => {
    if (!hasPreviewModal && !hasDetailPopover) return;
    const doc = (
      globalThis as unknown as {
        readonly document?: {
          addEventListener?(type: string, listener: (ev: KeyboardEvent) => void): void;
          removeEventListener?(type: string, listener: (ev: KeyboardEvent) => void): void;
        };
      }
    ).document;
    if (!doc?.addEventListener) return;
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape') return;
      if (hasPreviewModal) {
        controller.closeContextPreview();
      } else if (hasDetailPopover) {
        controller.closeDetail();
      }
    };
    doc.addEventListener('keydown', onKeyDown);
    return () => {
      doc.removeEventListener?.('keydown', onKeyDown);
    };
  }, [controller, hasPreviewModal, hasDetailPopover]);

  const clock = liveClock ?? DEFAULT_SSR_CLOCK;

  return (
    <LiveClockContext.Provider value={clock}>
      <section
        className="ov-react-root ov-board"
        data-renderer="react19"
        data-snapshot-version={String(snapshot.version)}
        data-context-capable={String(snapshot.canUpdateModelContext)}
        data-scope={snapshot.filters.scope}
        data-view-mode={snapshot.filters.viewMode}
        data-active-count={String(snapshot.lanes.active.length)}
        data-history-count={String(snapshot.lanes.history.length)}
      >
        <TopBar snapshot={snapshot} controller={controller} />
        <CatalogDrawers snapshot={snapshot} controller={controller} />

        <div ref={stageRef} className="ov-canvas-stage" data-canvas-stage="true">
          <MasterList
            snapshot={snapshot}
            controller={controller}
            listRef={listPaneRef}
            onRecordEntryAnchor={(key) => {
              entryAnchorHintRef.current = key;
            }}
            onLayoutReflow={() => {
              popoverRelayoutRef.current?.();
            }}
          />
          <AnchoredDetailPopover
            snapshot={snapshot}
            controller={controller}
            stageRef={stageRef}
            listRef={listPaneRef}
            entryAnchorHintRef={entryAnchorHintRef}
            relayoutRef={popoverRelayoutRef}
          />
        </div>

        <ContextPreviewModal snapshot={snapshot} controller={controller} />
      </section>
    </LiveClockContext.Provider>
  );
}
