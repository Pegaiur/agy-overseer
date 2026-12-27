// packages/ui/src/components/MasterList.tsx — 单列宽 OVSR 瀑布流主列表（全宽冷色活跃底带 + 同 OVSR 一体单壳纵排 + 同锚收起与键盘导航）

import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import type { BoardController } from '../controller.ts';
import {
  HISTORY_RECENT_WINDOW,
  type ActiveConversationLane,
  type BoardLaneItem,
  type BoardViewSnapshot,
  type ConversationLaneEntry,
  type HistoryConversationLane,
} from '../state-store.ts';
import { HistoryPagerNode } from './HistoryPagerNode.tsx';
import { SessionDateBadge } from './live-clock.tsx';
import { CaseCardItem, RunCardItem } from './MasterListCards.tsx';
import { CaseGroupCard } from './MasterListCaseGroup.tsx';
import { ChevronIcon } from './MasterListIcons.tsx';
import { WaterfallGrid, type WaterfallGridItem } from './WaterfallGrid.tsx';

export interface MasterListProps {
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly onRecordEntryAnchor?: (anchorKey: string | null) => void;
  readonly onLayoutReflow?: () => void;
}

interface PendingHistoryScrollAnchor {
  readonly targetMinBatchId: number;
  readonly capturedFilterKey: string;
  readonly laneKey: string;
  readonly topOffset: number;
  readonly capturedScrollTop: number;
}

function ConversationLaneTitle({
  lane,
}: {
  readonly lane: Pick<
    ActiveConversationLane | HistoryConversationLane,
    'conversationId' | 'isCurrentConv' | 'tagLabel' | 'derivedTitle' | 'displayTitle' | 'shortId' | 'tooltip'
  >;
}) {
  const isFallbackShortId =
    lane.conversationId !== null && lane.derivedTitle === null && lane.shortId !== null;
  return (
    <span className="ov-conv-lane-ident" title={lane.tooltip}>
      {lane.tagLabel ? (
        <span
          className={`ov-badge ${lane.isCurrentConv ? 'ov-conv-tag-current' : 'ov-conv-tag-ovsr'}`}
          data-conv-tag={lane.tagLabel}
        >
          {lane.tagLabel}
        </span>
      ) : null}
      {isFallbackShortId ? (
        <span className="ov-unit-title ov-conv-fallback-id" title={lane.conversationId!}>
          {' · '}
          {lane.shortId}
        </span>
      ) : (
        <span className="ov-unit-title">{lane.displayTitle}</span>
      )}
      {lane.conversationId !== null && lane.derivedTitle !== null && lane.shortId ? (
        <span className="ov-chip ov-conv-short-id" title={lane.conversationId}>
          #{lane.shortId}
        </span>
      ) : null}
    </span>
  );
}

export function MasterList({
  snapshot,
  controller,
  listRef,
  onRecordEntryAnchor,
  onLayoutReflow,
}: MasterListProps) {
  const caseById = useMemo(
    () => new Map(snapshot.cases.map((c) => [c.caseId, c])),
    [snapshot.cases],
  );

  const pendingScrollAnchorRef = useRef<PendingHistoryScrollAnchor | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const filterResetKey = [
    snapshot.filters.scope,
    snapshot.filters.viewMode,
    snapshot.filters.projectId ?? '',
    snapshot.filters.adapter ?? '',
    snapshot.filters.status ?? '',
    snapshot.filters.threadId ?? '',
    snapshot.unknownLoadedOnly ? '1' : '0',
  ].join('\0');
  const filterResetKeyRef = useRef(filterResetKey);
  const prevFilterResetKeyRef = useRef(filterResetKey);
  filterResetKeyRef.current = filterResetKey;

  // 若用户在分页在途打开了 Popover 或切换视图/筛选，同步放弃待执行的滚动锚点恢复；
  // 仅在筛选键真实变更时清理，避免挂载期被动 effect 冲掉首次点击捕获的锚点
  useLayoutEffect(() => {
    if (snapshot.selected !== null) {
      pendingScrollAnchorRef.current = null;
    }
  }, [snapshot.selected]);

  useLayoutEffect(() => {
    if (prevFilterResetKeyRef.current !== filterResetKey) {
      prevFilterResetKeyRef.current = filterResetKey;
      pendingScrollAnchorRef.current = null;
    }
  }, [filterResetKey]);

  const captureHistoryScrollAnchor = useCallback((): void => {
    const current = snapshotRef.current;
    if (current.selected !== null) {
      pendingScrollAnchorRef.current = null;
      return;
    }
    const listEl = listRef.current;
    if (!listEl || typeof listEl.getBoundingClientRect !== 'function') return;
    const listRect = listEl.getBoundingClientRect();
    if (!listRect || listRect.height <= 0) return;

    const nodes = listEl.querySelectorAll<HTMLElement>('[data-history-lane]');
    for (const node of Array.from(nodes)) {
      if (typeof node.getBoundingClientRect !== 'function') continue;
      const rect = node.getBoundingClientRect();
      if (!rect || rect.height <= 0) continue;
      if (rect.bottom > listRect.top + 1) {
        const laneKey = node.getAttribute('data-history-lane');
        if (laneKey) {
          pendingScrollAnchorRef.current = {
            targetMinBatchId: (current.lastHistoryLoadFeedback?.batchId ?? 0) + 1,
            capturedFilterKey: filterResetKeyRef.current,
            laneKey,
            topOffset: rect.top - listRect.top,
            capturedScrollTop: listEl.scrollTop,
          };
          return;
        }
      }
    }
  }, [listRef]);

  const handleHistoryLayoutReflow = useCallback((): void => {
    const anchor = pendingScrollAnchorRef.current;
    const current = snapshotRef.current;
    if (anchor !== null && anchor.capturedFilterKey !== filterResetKeyRef.current) {
      pendingScrollAnchorRef.current = null;
    } else if (
      anchor !== null &&
      current.lastHistoryLoadFeedback !== null &&
      current.lastHistoryLoadFeedback.batchId >= anchor.targetMinBatchId
    ) {
      pendingScrollAnchorRef.current = null;
      const listEl = listRef.current;
      if (
        current.selected === null &&
        listEl &&
        typeof listEl.getBoundingClientRect === 'function' &&
        Math.abs(listEl.scrollTop - anchor.capturedScrollTop) <= 8
      ) {
        const listRect = listEl.getBoundingClientRect();
        if (listRect && listRect.height > 0) {
          const lanes = listEl.querySelectorAll<HTMLElement>('[data-history-lane]');
          for (const node of Array.from(lanes)) {
            if (node.getAttribute('data-history-lane') !== anchor.laneKey) continue;
            if (typeof node.getBoundingClientRect === 'function') {
              const nextRect = node.getBoundingClientRect();
              if (nextRect && nextRect.height > 0) {
                const delta = nextRect.top - listRect.top - anchor.topOffset;
                if (Math.abs(delta) >= 1) {
                  listEl.scrollTop = Math.max(0, listEl.scrollTop + delta);
                }
              }
            }
            break;
          }
        }
      }
    }
    onLayoutReflow?.();
  }, [listRef, onLayoutReflow]);

  const flatItems = useMemo<readonly BoardLaneItem[]>(
    () => [...snapshot.lanes.active, ...snapshot.lanes.history],
    [snapshot.lanes.active, snapshot.lanes.history],
  );

  const flatIndexByKey = useMemo(() => {
    const map = new Map<string, number>();
    flatItems.forEach((it, idx) => {
      map.set(`${it.kind}:${it.id}`, idx);
    });
    return map;
  }, [flatItems]);

  const activateCaseCard = (caseId: string): void => {
    const anchorKey = `case:${caseId}`;
    if (snapshot.selected !== null && snapshot.detailAnchorKey === anchorKey) {
      controller.closeDetail();
      return;
    }
    onRecordEntryAnchor?.(anchorKey);
    void controller.selectCase(caseId);
  };

  const activateRunCard = (runId: string): void => {
    const anchorKey = `run:${runId}`;
    if (snapshot.selected !== null && snapshot.detailAnchorKey === anchorKey) {
      controller.closeDetail();
      return;
    }
    onRecordEntryAnchor?.(anchorKey);
    void controller.selectRun(runId);
  };

  const handleCardKeyDown = (item: BoardLaneItem) => (ev: KeyboardEvent<HTMLElement>): void => {
    const cardKey = `${item.kind}:${item.id}`;
    const index = flatIndexByKey.get(cardKey) ?? -1;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      if (index < 0) return;
      ev.preventDefault();
      const delta = ev.key === 'ArrowDown' ? 1 : -1;
      const nextIdx = Math.max(0, Math.min(flatItems.length - 1, index + delta));
      const nextItem = flatItems[nextIdx];
      if (!nextItem) return;
      const targetKey = `${nextItem.kind}:${nextItem.id}`;
      const node = listRef.current?.querySelector<HTMLElement>(`[data-card-key="${targetKey}"]`);
      node?.focus();
      return;
    }
    if (ev.key === 'Enter' || ev.key === ' ') {
      if (ev.target !== ev.currentTarget) return;
      ev.preventDefault();
      if (item.kind === 'run') {
        activateRunCard(item.run.runId);
      } else {
        activateCaseCard(item.caseItem.caseId);
      }
    }
  };

  const selectedRunId = snapshot.selected?.kind === 'run' ? snapshot.selected.id : null;
  const activeAnchorKey = snapshot.selected !== null ? snapshot.detailAnchorKey : null;

  const renderEntryCard = (entry: ConversationLaneEntry, isHistory: boolean) => {
    if (entry.kind === 'case_group') {
      const caseAnchorKey = `case:${entry.caseItem.caseId}`;
      const caseSelected =
        snapshot.selected?.kind === 'case' && snapshot.selected.id === entry.caseItem.caseId;
      return (
        <CaseGroupCard
          key={`case_group:${entry.caseItem.caseId}`}
          entry={entry}
          caseSelected={caseSelected}
          caseIsAnchor={activeAnchorKey === caseAnchorKey}
          activeAnchorKey={activeAnchorKey}
          selectedRunId={selectedRunId}
          isHistory={isHistory}
          onSelectCase={() => activateCaseCard(entry.caseItem.caseId)}
          onStopCase={() => void controller.stopCase(entry.caseItem.caseId)}
          onCaseKeyDown={handleCardKeyDown({
            kind: 'case',
            id: entry.caseItem.caseId,
            caseItem: entry.caseItem,
          })}
          onSelectRun={(runId) => activateRunCard(runId)}
          onStopRun={(runId) => void controller.stopRun(runId)}
          onRunKeyDown={(run) => handleCardKeyDown({ kind: 'run', id: run.runId, run })}
          onToggleHistoricalRuns={() => controller.toggleCaseRuns(entry.caseItem.caseId)}
        />
      );
    }
    if (entry.kind === 'case') {
      const caseAnchorKey = `case:${entry.caseItem.caseId}`;
      const selected =
        snapshot.selected?.kind === 'case' && snapshot.selected.id === entry.caseItem.caseId;
      return (
        <CaseCardItem
          key={`case:${entry.caseItem.caseId}`}
          caseItem={entry.caseItem}
          selected={selected}
          isAnchor={activeAnchorKey === caseAnchorKey}
          isHistory={isHistory}
          onSelect={() => activateCaseCard(entry.caseItem.caseId)}
          onStop={() => void controller.stopCase(entry.caseItem.caseId)}
          onKeyDown={handleCardKeyDown({
            kind: 'case',
            id: entry.caseItem.caseId,
            caseItem: entry.caseItem,
          })}
        />
      );
    }
    const runAnchorKey = `run:${entry.run.runId}`;
    const selected = selectedRunId === entry.run.runId;
    const parentCase = caseById.get(entry.run.caseId);
    return (
      <RunCardItem
        key={`run:${entry.run.runId}`}
        run={entry.run}
        parentCase={parentCase}
        selected={selected}
        isAnchor={activeAnchorKey === runAnchorKey}
        isHistory={isHistory}
        onSelect={() => activateRunCard(entry.run.runId)}
        onStop={() => void controller.stopRun(entry.run.runId)}
        onOpenParentCase={() => {
          onRecordEntryAnchor?.(runAnchorKey);
          void controller.selectCase(entry.run.caseId);
        }}
        onKeyDown={handleCardKeyDown({ kind: 'run', id: entry.run.runId, run: entry.run })}
      />
    );
  };

  const activeEntryCount = snapshot.lanes.activeCards.length;
  const visibleHistoryEntryCount = Math.max(
    0,
    snapshot.lanes.totalHistoryCount - snapshot.lanes.hiddenHistoryCount,
  );

  const activeWaterfallItems: WaterfallGridItem[] = snapshot.lanes.activeLanes.map((lane) => ({
    key: lane.domKey,
    pinFirstColumn: lane.isCurrentConv,
    node: (
      <section
        className={`ov-unit-card ov-active-unit-card${lane.isCurrentConv ? ' is-current-conv' : ''}`}
        data-active-lane={lane.domKey}
        data-current-conv={String(lane.isCurrentConv)}
      >
        <div className="ov-unit-head is-static">
          <div className="ov-unit-head-top">
            <ConversationLaneTitle lane={lane} />
          </div>
          <div className="ov-unit-head-sub">
            <span className="ov-unit-stats">
              <span className="ov-chip">{lane.totalCount} 项</span>
              {lane.pendingCount > 0 ? (
                <span className="ov-badge ov-tone-amber">待处置 {lane.pendingCount}</span>
              ) : null}
            </span>
          </div>
        </div>
        <div className="ov-unit-body" data-active-lane-body={lane.domKey}>
          {lane.entries.map((entry) => renderEntryCard(entry, false))}
        </div>
      </section>
    ),
  }));

  const historyWaterfallItems: WaterfallGridItem[] = snapshot.lanes.historyLanes.map((lane) => {
    const isExpanded = lane.mode !== 'collapsed';
    return {
      key: lane.domKey,
      pinFirstColumn: lane.isCurrentConv,
      node: (
        <section
          className={`ov-unit-card ov-history-unit-card${lane.isCurrentConv ? ' is-current-conv' : ''}${isExpanded ? ' is-expanded' : ' is-collapsed'}`}
          data-history-lane={lane.domKey}
          data-current-conv={String(lane.isCurrentConv)}
          data-lane-mode={lane.mode}
        >
          <button
            type="button"
            className="ov-unit-head"
            data-action="toggle-history-lane"
            data-lane-key={lane.domKey}
            aria-expanded={isExpanded}
            onClick={() => controller.toggleHistoryLane(lane.domKey)}
          >
            <div className="ov-unit-head-top">
              <span className="ov-unit-chevron" aria-hidden="true">
                <ChevronIcon expanded={isExpanded} size={11} />
              </span>
              <ConversationLaneTitle lane={lane} />
            </div>
            <div className="ov-unit-head-sub">
              <span className="ov-unit-stats">
                <span className="ov-chip">{lane.totalCount} 项</span>
                {lane.closedCount > 0 ? (
                  <span className="ov-badge ov-tone-neutral">已结案 {lane.closedCount}</span>
                ) : null}
                {lane.completedCount > 0 ? (
                  <span className="ov-badge ov-tone-green">完成 {lane.completedCount}</span>
                ) : null}
                {lane.failedOrBlockedCount > 0 ? (
                  <span className="ov-badge ov-tone-red">异常 {lane.failedOrBlockedCount}</span>
                ) : null}
              </span>
              <SessionDateBadge iso={lane.latestUpdatedAt} className="ov-unit-time" />
            </div>
          </button>

          {isExpanded ? (
            <>
              <div className="ov-unit-body" data-history-grid={lane.domKey}>
                {lane.entries.map((entry) => renderEntryCard(entry, true))}
              </div>
              {lane.mode === 'recent' && lane.hiddenCount > 0 ? (
                <button
                  type="button"
                  className="ov-unit-foot"
                  data-action="expand-history-lane"
                  data-lane-key={lane.domKey}
                  onClick={() => controller.setHistoryLaneMode(lane.domKey, 'all')}
                >
                  <span>展开其余 {lane.hiddenCount} 条</span>
                  <ChevronIcon expanded={false} size={10} />
                </button>
              ) : lane.mode === 'all' && lane.totalCount > HISTORY_RECENT_WINDOW ? (
                <button
                  type="button"
                  className="ov-unit-foot"
                  data-action="collapse-history-lane-recent"
                  data-lane-key={lane.domKey}
                  onClick={() => controller.setHistoryLaneMode(lane.domKey, 'recent')}
                >
                  <span>收起至最近 {HISTORY_RECENT_WINDOW} 条</span>
                  <ChevronIcon expanded={true} size={10} />
                </button>
              ) : null}
            </>
          ) : null}
        </section>
      ),
    };
  });

  return (
    <div ref={listRef} className="ov-list-pane" data-pane="master-list">
      {snapshot.unknownLoadedOnly ? (
        <div className="ov-list-banner-wrap">
          <div className="ov-banner ov-banner-error" data-unknown-loaded-banner="true">
            <span>
              已加载范围筛选中：仅显示当前已加载分页内未停稳 unknown 运行与含占位协作（绝不遍历历史分页）。
            </span>
            <button
              type="button"
              className="ov-btn ov-btn-ghost"
              data-action="clear-unknown-loaded"
              onClick={() => controller.toggleUnknownLoadedOnly(false)}
            >
              清除筛选
            </button>
          </div>
        </div>
      ) : null}

      <section className="ov-lane ov-lane-active" data-lane="active">
        <div className="ov-lane-head">
          <h2 className="ov-lane-title-active">
            <span className="ov-pulse-dot" aria-hidden="true" />
            <span>活跃任务与待决策（{activeEntryCount}）</span>
          </h2>
          {snapshot.lanes.activeLanes.length > 0 ? (
            <span className="ov-lane-count-active">
              {snapshot.lanes.activeLanes.length} 会话
            </span>
          ) : null}
        </div>
        {activeWaterfallItems.length === 0 ? (
          <div className="ov-empty-box">
            {snapshot.unknownLoadedOnly
              ? '当前已加载范围内暂无未停稳占位条目。'
              : '当前筛选条件下暂无活跃任务或待决策项。'}
          </div>
        ) : (
          <WaterfallGrid
            items={activeWaterfallItems}
            layoutVersion={snapshot.version}
            dataAttrName="data-active-grid"
            onLayoutReflow={onLayoutReflow}
          />
        )}
      </section>

      <section className="ov-lane ov-lane-history" data-lane="history">
        <div className="ov-lane-head">
          <h2>
            历史记录（{visibleHistoryEntryCount}
            {snapshot.lanes.totalHistoryCount > visibleHistoryEntryCount
              ? `/${snapshot.lanes.totalHistoryCount}`
              : ''}
            ）
          </h2>
          {snapshot.lanes.totalHistoryCount > 0 &&
          (snapshot.lanes.hiddenHistoryCount > 0 || snapshot.showAllHistory) ? (
            <button
              type="button"
              className="ov-link-btn"
              data-action="toggle-history"
              onClick={() => controller.toggleShowAllHistory()}
            >
              {snapshot.showAllHistory
                ? '恢复默认折叠'
                : `展开已加载记录（其余 ${snapshot.lanes.hiddenHistoryCount} 条）`}
            </button>
          ) : null}
        </div>
        {historyWaterfallItems.length === 0 ? (
          <div className="ov-empty-box">
            {snapshot.unknownLoadedOnly
              ? '当前已加载范围内暂无历史未停稳条目。'
              : '暂无历史记录。'}
          </div>
        ) : (
          <WaterfallGrid
            items={historyWaterfallItems}
            layoutVersion={snapshot.version}
            dataAttrName="data-history-waterfall"
            onLayoutReflow={handleHistoryLayoutReflow}
          />
        )}
      </section>

      <HistoryPagerNode
        snapshot={snapshot}
        controller={controller}
        onBeforeLoadMore={captureHistoryScrollAnchor}
      />
    </div>
  );
}
