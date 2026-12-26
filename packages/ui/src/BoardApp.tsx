// packages/ui/src/BoardApp.tsx — React 19 双形态协作看板根组件（宽屏 38/62 双栏 + 窄栏推入式 Drill-down）

import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { CaseDetailView } from './components/CaseDetailView.tsx';
import { CatalogDrawers } from './components/CatalogDrawers.tsx';
import { ContextPreviewModal } from './components/ContextPreviewModal.tsx';
import { LiveClockContext, createLiveClock, type LiveClockStore } from './components/live-clock.tsx';
import { MasterList } from './components/MasterList.tsx';
import { RunDetailView } from './components/RunDetailView.tsx';
import { TopBar } from './components/TopBar.tsx';
import type { BoardController } from './controller.ts';

export interface BoardAppProps {
  readonly controller: BoardController;
  readonly liveClock?: LiveClockStore;
}

const DEFAULT_SSR_CLOCK = createLiveClock();

/**
 * React 19 双形态协作看板根组件：
 * - 通过 useSyncExternalStore 订阅缓存不可变 BoardViewSnapshot（支持浏览器与 renderToStaticMarkup）；
 * - 宽屏（>= 920px）：TopBar + 互斥抽屉 + 38%/62% 双栏主从（独立滚动）；
 * - 窄栏（< 920px）：单列 MasterList ↔ 推入式 Drill-down 详情，返回列表时精准恢复 listScrollTop。
 */
export function BoardApp({ controller, liveClock }: BoardAppProps) {
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  const listPaneRef = useRef<HTMLDivElement | null>(null);
  const savedListScrollTopRef = useRef<number>(0);
  const prevNarrowViewRef = useRef<'list' | 'detail'>('list');

  const narrowView: 'list' | 'detail' =
    !snapshot.isWideLayout && snapshot.narrowDetailOpen && snapshot.selected !== null
      ? 'detail'
      : 'list';

  // 窄栏推入详情前记录列表滚动位，返回列表时立即恢复 listScrollTop
  useLayoutEffect(() => {
    const prev = prevNarrowViewRef.current;
    prevNarrowViewRef.current = narrowView;
    const listEl = listPaneRef.current;
    if (!listEl) return;
    if (prev === 'detail' && narrowView === 'list') {
      listEl.scrollTop = savedListScrollTopRef.current;
    }
  }, [narrowView]);

  // 持续捕获列表滚动位置（窄栏切入详情时 DOM 会隐藏，需提前记下 scrollTop）
  useEffect(() => {
    const listEl = listPaneRef.current;
    if (!listEl) return;
    const onScroll = (): void => {
      if (narrowView === 'list') {
        savedListScrollTopRef.current = listEl.scrollTop;
      }
    };
    listEl.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      listEl.removeEventListener('scroll', onScroll);
    };
  }, [narrowView]);

  const hasPreviewModal = snapshot.canUpdateModelContext && snapshot.pendingContextDraft !== null;

  // Esc 优先关闭上下文预览弹窗，其次在窄栏详情态退回所属协作或列表
  useEffect(() => {
    if (!hasPreviewModal && (snapshot.isWideLayout || narrowView !== 'detail')) return;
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
      if (ev.key === 'Escape') {
        if (hasPreviewModal) {
          controller.closeContextPreview();
        } else {
          controller.goBackNarrow();
        }
      }
    };
    doc.addEventListener('keydown', onKeyDown);
    return () => {
      doc.removeEventListener?.('keydown', onKeyDown);
    };
  }, [controller, hasPreviewModal, snapshot.isWideLayout, narrowView]);

  const clock = liveClock ?? DEFAULT_SSR_CLOCK;

  return (
    <LiveClockContext.Provider value={clock}>
      <section
        className="ov-react-root ov-board"
        data-renderer="react19"
        data-snapshot-version={String(snapshot.version)}
        data-layout={snapshot.isWideLayout ? 'wide' : 'narrow'}
        data-context-capable={String(snapshot.canUpdateModelContext)}
        data-narrow-view={narrowView}
        data-scope={snapshot.filters.scope}
        data-view-mode={snapshot.filters.viewMode}
        data-active-count={String(snapshot.lanes.active.length)}
        data-history-count={String(snapshot.lanes.history.length)}
      >
        <TopBar snapshot={snapshot} controller={controller} />
        <CatalogDrawers snapshot={snapshot} controller={controller} />

        <div className="ov-main">
          <MasterList snapshot={snapshot} controller={controller} listRef={listPaneRef} />

          <aside className="ov-detail-pane" data-pane="detail">
            {snapshot.selected?.kind === 'case' ? (
              <CaseDetailView
                caseId={snapshot.selected.id}
                snapshot={snapshot}
                controller={controller}
              />
            ) : snapshot.selected?.kind === 'run' ? (
              <RunDetailView
                runId={snapshot.selected.id}
                snapshot={snapshot}
                controller={controller}
              />
            ) : (
              <div className="ov-detail-body">
                <div className="ov-empty-box ov-detail-empty">
                  选择左侧任意协作或运行卡片查看详情、时间线、报告与着色 Diff。
                </div>
              </div>
            )}
          </aside>
        </div>

        <ContextPreviewModal snapshot={snapshot} controller={controller} />
      </section>
    </LiveClockContext.Provider>
  );
}
