// packages/ui/src/components/MasterList.tsx — 活跃全展置顶泳道、历史根会话可折叠泳道、键盘导航与分页剩余计数

import { useMemo, type KeyboardEvent, type RefObject } from 'react';
import {
  computeBlindHiddenSets,
  isRunBlindHiddenWithDetail,
  type UiBlindHiddenSets,
} from '../blind-visibility.ts';
import type { BoardController } from '../controller.ts';
import {
  HISTORY_RECENT_WINDOW,
  type ActiveConversationLane,
  type BoardLaneItem,
  type BoardViewSnapshot,
  type ConversationLaneEntry,
  type HistoryConversationLane,
} from '../state-store.ts';
import { CaseCardItem, RunCardItem } from './MasterListCards.tsx';
import { CaseGroupCard } from './MasterListCaseGroup.tsx';
import { ChevronIcon } from './MasterListIcons.tsx';

export interface MasterListProps {
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
  readonly listRef: RefObject<HTMLDivElement | null>;
}

function formatPagerLabel(
  noun: '运行' | '协作',
  loading: boolean,
  loadedCount: number,
  totalCount: number | null,
): string {
  if (loading) return '加载中…';
  if (totalCount !== null && totalCount > loadedCount) {
    const remaining = totalCount - loadedCount;
    return `加载更多${noun}（剩余 ${remaining} 条 · 已加载 ${loadedCount}/${totalCount}）`;
  }
  return `加载更多${noun}（已加载 ${loadedCount} 条）`;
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
        <span className="ov-conv-lane-title ov-conv-fallback-id" title={lane.conversationId!}>
          {' · '}
          {lane.shortId}
        </span>
      ) : (
        <span className="ov-conv-lane-title">{lane.displayTitle}</span>
      )}
      {lane.conversationId !== null && lane.derivedTitle !== null && lane.shortId ? (
        <span className="ov-chip ov-conv-short-id" title={lane.conversationId}>
          #{lane.shortId}
        </span>
      ) : null}
    </span>
  );
}

export function MasterList({ snapshot, controller, listRef }: MasterListProps) {
  const caseById = useMemo(
    () => new Map(snapshot.cases.map((c) => [c.caseId, c])),
    [snapshot.cases],
  );

  // 为已缓存完整 Case 详情预计算传递盲审隐藏闭包，与详情/产物出口完全统一
  const blindSetsByCaseId = useMemo(() => {
    const out = new Map<string, UiBlindHiddenSets>();
    for (const [caseId, detail] of Object.entries(snapshot.caseDetails)) {
      const authoritativeCase = caseById.get(caseId) ?? detail;
      out.set(caseId, computeBlindHiddenSets(detail.posts, detail.runs, authoritativeCase));
    }
    return out;
  }, [snapshot.caseDetails, caseById]);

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
        void controller.selectRun(item.run.runId);
      } else {
        void controller.selectCase(item.caseItem.caseId);
      }
      return;
    }
    if (ev.key === 'Escape') {
      ev.preventDefault();
      controller.clearSelection();
    }
  };

  const selectedRunId = snapshot.selected?.kind === 'run' ? snapshot.selected.id : null;

  const isRunBlindHidden = (run: (typeof snapshot.runs)[number]): boolean => {
    const parentCase = caseById.get(run.caseId);
    const parentDetail = snapshot.caseDetails[run.caseId] ?? null;
    return isRunBlindHiddenWithDetail(
      run,
      parentCase,
      parentDetail,
      blindSetsByCaseId.get(run.caseId) ?? null,
    );
  };

  const renderEntryList = (entries: readonly ConversationLaneEntry[], isHistory: boolean) => (
    <div className="ov-card-list">
      {entries.map((entry) => {
        if (entry.kind === 'case_group') {
          const caseSelected =
            snapshot.selected?.kind === 'case' && snapshot.selected.id === entry.caseItem.caseId;
          return (
            <CaseGroupCard
              key={`case_group:${entry.caseItem.caseId}`}
              entry={entry}
              caseSelected={caseSelected}
              selectedRunId={selectedRunId}
              isHistory={isHistory}
              isRunBlindHidden={isRunBlindHidden}
              onSelectCase={() => void controller.selectCase(entry.caseItem.caseId)}
              onStopCase={() => void controller.stopCase(entry.caseItem.caseId)}
              onCaseKeyDown={handleCardKeyDown({
                kind: 'case',
                id: entry.caseItem.caseId,
                caseItem: entry.caseItem,
              })}
              onSelectRun={(runId) => void controller.selectRun(runId)}
              onStopRun={(runId) => void controller.stopRun(runId)}
              onRunKeyDown={(run) => handleCardKeyDown({ kind: 'run', id: run.runId, run })}
              onToggleHistoricalRuns={() => controller.toggleCaseRuns(entry.caseItem.caseId)}
            />
          );
        }
        if (entry.kind === 'case') {
          const selected =
            snapshot.selected?.kind === 'case' && snapshot.selected.id === entry.caseItem.caseId;
          return (
            <CaseCardItem
              key={`case:${entry.caseItem.caseId}`}
              caseItem={entry.caseItem}
              selected={selected}
              isHistory={isHistory}
              onSelect={() => void controller.selectCase(entry.caseItem.caseId)}
              onStop={() => void controller.stopCase(entry.caseItem.caseId)}
              onKeyDown={handleCardKeyDown({
                kind: 'case',
                id: entry.caseItem.caseId,
                caseItem: entry.caseItem,
              })}
            />
          );
        }
        const selected = selectedRunId === entry.run.runId;
        const parentCase = caseById.get(entry.run.caseId);
        return (
          <RunCardItem
            key={`run:${entry.run.runId}`}
            run={entry.run}
            parentCase={parentCase}
            blindHidden={isRunBlindHidden(entry.run)}
            selected={selected}
            isHistory={isHistory}
            onSelect={() => void controller.selectRun(entry.run.runId)}
            onStop={() => void controller.stopRun(entry.run.runId)}
            onOpenParentCase={() => void controller.selectCase(entry.run.caseId)}
            onKeyDown={handleCardKeyDown({ kind: 'run', id: entry.run.runId, run: entry.run })}
          />
        );
      })}
    </div>
  );

  const activeEntryCount = snapshot.lanes.activeLanes.reduce(
    (sum, lane) => sum + lane.entries.length,
    0,
  );
  const visibleHistoryEntryCount = Math.max(
    0,
    snapshot.lanes.totalHistoryCount - snapshot.lanes.hiddenHistoryCount,
  );

  const showLoadMoreRuns = snapshot.filters.viewMode !== 'cases' && Boolean(snapshot.nextCursor);
  const showLoadMoreCases = snapshot.filters.viewMode !== 'runs' && Boolean(snapshot.casesNextCursor);
  const loadedRunCount = snapshot.runs.length;
  const loadedCaseCount = snapshot.cases.length;
  const totalRunCount = snapshot.totalRunCount;
  const totalCaseCount = snapshot.totalCaseCount;
  const remainingRunCount =
    totalRunCount !== null ? Math.max(0, totalRunCount - loadedRunCount) : null;
  const remainingCaseCount =
    totalCaseCount !== null ? Math.max(0, totalCaseCount - loadedCaseCount) : null;

  return (
    <div ref={listRef} className="ov-list-pane" data-pane="master-list">
      {snapshot.unknownLoadedOnly ? (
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
      ) : null}

      <section className="ov-lane" data-lane="active">
        <div className="ov-lane-head">
          <h2>活跃任务与待决策（{activeEntryCount}）</h2>
        </div>
        {snapshot.lanes.activeLanes.length === 0 ? (
          <div className="ov-empty-box">
            {snapshot.unknownLoadedOnly
              ? '当前已加载范围内暂无未停稳占位条目。'
              : '当前筛选条件下暂无活跃任务或待决策项。'}
          </div>
        ) : (
          <div className="ov-conv-lane-stack">
            {snapshot.lanes.activeLanes.map((lane) => (
              <div
                key={lane.domKey}
                className={`ov-conv-lane ov-active-conv-lane${lane.isCurrentConv ? ' is-current-conv' : ''}`}
                data-active-lane={lane.domKey}
                data-current-conv={String(lane.isCurrentConv)}
              >
                <div className="ov-conv-lane-head">
                  <ConversationLaneTitle lane={lane} />
                  <div className="ov-conv-lane-stats">
                    {lane.runningCount > 0 ? (
                      <span className="ov-badge ov-tone-info">运行中 {lane.runningCount}</span>
                    ) : null}
                    {lane.waitingCount > 0 ? (
                      <span className="ov-badge ov-tone-amber">待决策 {lane.waitingCount}</span>
                    ) : null}
                    {lane.unknownCount > 0 ? (
                      <span className="ov-badge ov-tone-red">未停稳 {lane.unknownCount}</span>
                    ) : null}
                  </div>
                </div>
                {renderEntryList(lane.entries, false)}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="ov-lane" data-lane="history">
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
                : `展开全部历史（其余 ${snapshot.lanes.hiddenHistoryCount} 条）`}
            </button>
          ) : null}
        </div>
        {snapshot.lanes.historyLanes.length === 0 ? (
          <div className="ov-empty-box">
            {snapshot.unknownLoadedOnly
              ? '当前已加载范围内暂无历史未停稳条目。'
              : '暂无历史记录。'}
          </div>
        ) : (
          <div className="ov-conv-lane-stack">
            {snapshot.lanes.historyLanes.map((lane) => {
              const isExpanded = lane.mode !== 'collapsed';
              return (
                <div
                  key={lane.domKey}
                  className={`ov-conv-lane ov-history-conv-lane${lane.isCurrentConv ? ' is-current-conv' : ''}${isExpanded ? ' is-expanded' : ' is-collapsed'}`}
                  data-history-lane={lane.domKey}
                  data-current-conv={String(lane.isCurrentConv)}
                  data-lane-mode={lane.mode}
                >
                  <button
                    type="button"
                    className="ov-conv-lane-toggle"
                    data-action="toggle-history-lane"
                    data-lane-key={lane.domKey}
                    aria-expanded={isExpanded}
                    onClick={() => controller.toggleHistoryLane(lane.domKey)}
                  >
                    <span className="ov-conv-lane-chevron" aria-hidden="true">
                      <ChevronIcon expanded={isExpanded} size={11} />
                    </span>
                    <ConversationLaneTitle lane={lane} />
                    <span className="ov-conv-lane-stats">
                      <span className="ov-chip">{lane.totalCount} 项</span>
                      {lane.closedCount > 0 ? (
                        <span className="ov-badge ov-tone-neutral">已结案 {lane.closedCount}</span>
                      ) : null}
                      {lane.completedCount > 0 ? (
                        <span className="ov-badge ov-tone-green">完成 {lane.completedCount}</span>
                      ) : null}
                      {lane.failedOrBlockedCount > 0 ? (
                        <span className="ov-badge ov-tone-red">
                          异常 {lane.failedOrBlockedCount}
                        </span>
                      ) : null}
                    </span>
                  </button>

                  {isExpanded ? (
                    <div className="ov-conv-lane-body">
                      {renderEntryList(lane.entries, true)}
                      {lane.mode === 'recent' && lane.hiddenCount > 0 ? (
                        <div className="ov-conv-lane-foot">
                          <button
                            type="button"
                            className="ov-link-btn"
                            data-action="expand-history-lane"
                            data-lane-key={lane.domKey}
                            onClick={() => controller.setHistoryLaneMode(lane.domKey, 'all')}
                          >
                            展开其余 {lane.hiddenCount} 条
                          </button>
                        </div>
                      ) : lane.mode === 'all' && lane.totalCount > HISTORY_RECENT_WINDOW ? (
                        <div className="ov-conv-lane-foot">
                          <button
                            type="button"
                            className="ov-link-btn"
                            data-action="collapse-history-lane-recent"
                            data-lane-key={lane.domKey}
                            onClick={() => controller.setHistoryLaneMode(lane.domKey, 'recent')}
                          >
                            收起至最近 {HISTORY_RECENT_WINDOW} 条
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {showLoadMoreRuns || showLoadMoreCases ? (
        <div className="ov-pager">
          {showLoadMoreRuns ? (
            <button
              type="button"
              className="ov-btn"
              data-action="load-more-runs"
              data-loaded-count={String(loadedRunCount)}
              data-total-count={totalRunCount !== null ? String(totalRunCount) : undefined}
              data-remaining-count={
                remainingRunCount !== null ? String(remainingRunCount) : undefined
              }
              disabled={snapshot.loadingMoreRuns}
              onClick={() => void controller.loadMoreRuns()}
            >
              {formatPagerLabel('运行', snapshot.loadingMoreRuns, loadedRunCount, totalRunCount)}
            </button>
          ) : null}
          {showLoadMoreCases ? (
            <button
              type="button"
              className="ov-btn"
              data-action="load-more-cases"
              data-loaded-count={String(loadedCaseCount)}
              data-total-count={totalCaseCount !== null ? String(totalCaseCount) : undefined}
              data-remaining-count={
                remainingCaseCount !== null ? String(remainingCaseCount) : undefined
              }
              disabled={snapshot.loadingMoreCases}
              onClick={() => void controller.loadMoreCases()}
            >
              {formatPagerLabel('协作', snapshot.loadingMoreCases, loadedCaseCount, totalCaseCount)}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
