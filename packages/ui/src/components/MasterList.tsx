// packages/ui/src/components/MasterList.tsx — 活跃/历史双泳道列表（整卡选中、键盘导航、盲审遮罩、双游标分页与局部 1s 耗时）

import { useMemo, type KeyboardEvent, type RefObject } from 'react';
import type { BoardCompactCaseProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import {
  BLIND_MASK_NOTICE,
  computeBlindHiddenSets,
  isRunBlindHiddenWithDetail,
  type UiBlindHiddenSets,
} from '../blind-visibility.ts';
import type { BoardController } from '../controller.ts';
import {
  extractSuggestedActions,
  formatCaseTemplateLabel,
  formatRunStatusLabel,
  isEphemeralBoardRun,
  resolveCaseExitDisplay,
  resolveUnresolvedRunIds,
} from '../formatters.ts';
import type { BoardLaneItem, BoardViewSnapshot } from '../state-store.ts';
import { LiveElapsed, LiveTime } from './live-clock.tsx';

export interface MasterListProps {
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
  readonly listRef: RefObject<HTMLDivElement | null>;
}

function CaseCardItem({
  caseItem,
  selected,
  isHistory,
  onSelect,
  onStop,
  onKeyDown,
}: {
  readonly caseItem: BoardCompactCaseProjection;
  readonly selected: boolean;
  readonly isHistory: boolean;
  readonly onSelect: () => void;
  readonly onStop: () => void;
  readonly onKeyDown: (ev: KeyboardEvent<HTMLElement>) => void;
}) {
  const exitDisplay = resolveCaseExitDisplay(caseItem);
  const unresolved = resolveUnresolvedRunIds(caseItem);
  const suggested = extractSuggestedActions(caseItem);
  const timePrefix =
    caseItem.state === 'closed' ? '结案' : exitDisplay ? exitDisplay.timePrefix : '更新';
  const timeIso = caseItem.closedAt ?? caseItem.updatedAt;

  return (
    <article
      className={`ov-card ov-case-card ov-case-state-${caseItem.state}${selected ? ' is-selected' : ''}${isHistory ? ' is-history' : ''}`}
      data-card-key={`case:${caseItem.caseId}`}
      data-case-id={caseItem.caseId}
      data-case-state={caseItem.state}
      data-revision={String(caseItem.revision)}
      data-exit-class={exitDisplay?.exitClass}
      tabIndex={0}
      aria-selected={selected}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      <div className="ov-card-header">
        <div className="ov-card-title-wrap">
          <span className="ov-card-title">{caseItem.title || caseItem.caseId}</span>
          <span className="ov-badge ov-badge-template">
            {formatCaseTemplateLabel(caseItem.template)}
          </span>
          {caseItem.state === 'running' ? (
            <span className="ov-badge ov-tone-info">
              <span className="ov-pulse-dot" aria-hidden="true" />
              运行中
            </span>
          ) : exitDisplay ? (
            <span
              className={`ov-badge ov-exit-badge ov-tone-${exitDisplay.meta.tone}`}
              data-exit-class={exitDisplay.exitClass}
            >
              {exitDisplay.meta.badge}
            </span>
          ) : caseItem.state === 'closed' ? (
            <span className="ov-badge ov-tone-neutral">已结案</span>
          ) : null}
          {caseItem.blindReviewPending ? (
            <span className="ov-badge ov-badge-blind">🔒 盲审保护</span>
          ) : null}
        </div>
        <div className="ov-card-meta">
          <LiveTime iso={timeIso} prefix={timePrefix} />
        </div>
      </div>

      <p className="ov-card-summary">
        {exitDisplay
          ? `出点原因：${exitDisplay.reason}`
          : caseItem.reason
            ? `状态说明：${caseItem.reason}`
            : `项目 ${caseItem.projectId} · rev=${caseItem.revision} · segment=${caseItem.segment}`}
      </p>

      <div className="ov-card-footer">
        <div className="ov-chips">
          <span className="ov-chip">{caseItem.projectId}</span>
          <span className="ov-chip">
            rev={caseItem.revision} · 剩余 {caseItem.remainingRuns}
          </span>
          {unresolved.length > 0 ? (
            <span className="ov-badge ov-tone-red" data-unresolved-count={String(unresolved.length)}>
              ⚠ 未停稳占位 {unresolved.length}
            </span>
          ) : null}
          {suggested.slice(0, 2).map((act) => (
            <span
              key={act.action}
              className="ov-badge ov-suggested-badge"
              data-suggested-action={act.action}
            >
              {act.label}
            </span>
          ))}
        </div>

        {caseItem.state !== 'closed' ? (
          <button
            type="button"
            className="ov-btn ov-btn-danger"
            data-action="stop-case"
            data-case-id={caseItem.caseId}
            onClick={(ev) => {
              ev.stopPropagation();
              onStop();
            }}
          >
            停止协作
          </button>
        ) : null}
      </div>
    </article>
  );
}

function RunCardItem({
  run,
  blindHidden,
  selected,
  isHistory,
  onSelect,
  onStop,
  onKeyDown,
}: {
  readonly run: BoardRunProjection;
  readonly blindHidden: boolean;
  readonly selected: boolean;
  readonly isHistory: boolean;
  readonly onSelect: () => void;
  readonly onStop: () => void;
  readonly onKeyDown: (ev: KeyboardEvent<HTMLElement>) => void;
}) {
  const ephemeral = isEphemeralBoardRun(run);
  const statusTone =
    run.status === 'running' || run.status === 'starting' || run.status === 'stopping'
      ? 'ov-tone-info'
      : run.status === 'completed'
        ? 'ov-tone-green'
        : run.status === 'unknown' || run.status === 'failed'
          ? 'ov-tone-red'
          : 'ov-tone-amber';

  return (
    <article
      className={`ov-card ov-run-card${selected ? ' is-selected' : ''}${blindHidden ? ' is-blind-hidden' : ''}${isHistory ? ' is-history' : ''}`}
      data-card-key={`run:${run.runId}`}
      data-run-id={run.runId}
      data-status={run.status}
      data-ephemeral={String(ephemeral)}
      data-blind-hidden={String(blindHidden)}
      tabIndex={0}
      aria-selected={selected}
      onClick={onSelect}
      onKeyDown={onKeyDown}
    >
      <div className="ov-card-header">
        <div className="ov-card-title-wrap">
          <span className="ov-card-title">
            {run.memberId} · {run.adapter}
          </span>
          <span className={`ov-badge ${statusTone}`} data-status-badge={run.status}>
            {formatRunStatusLabel(run.status)}
          </span>
          {ephemeral ? <span className="ov-badge ov-tone-neutral">临时轮</span> : null}
          {blindHidden ? <span className="ov-badge ov-badge-blind">🔒 盲审屏蔽</span> : null}
        </div>
        <div className="ov-card-meta">
          <LiveElapsed startedAt={run.startedAt} endedAt={run.endedAt} />
          <span aria-hidden="true">·</span>
          <LiveTime iso={run.updatedAt} />
        </div>
      </div>

      {blindHidden ? (
        <p className="ov-blind-notice">{BLIND_MASK_NOTICE}</p>
      ) : (
        <>
          <p className="ov-card-summary">
            {run.activityText ?? run.preview ?? `${run.purpose} (${run.access})`}
          </p>
          <div className="ov-card-footer">
            <div className="ov-chips">
              <span className="ov-chip">
                {run.purpose}/{run.access}
              </span>
              {typeof run.changedCount === 'number' ? (
                <span className="ov-chip">
                  变更 {run.changedCount} 文件 (+{run.addedCount ?? 0}/-{run.deletedCount ?? 0})
                </span>
              ) : null}
              {run.worktreeState ? (
                <span className="ov-chip">worktree:{run.worktreeState}</span>
              ) : null}
            </div>
            {run.canStop ? (
              <button
                type="button"
                className="ov-btn ov-btn-danger"
                data-action="stop-run"
                data-run-id={run.runId}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onStop();
                }}
              >
                停止
              </button>
            ) : null}
          </div>
        </>
      )}
    </article>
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

  const handleCardKeyDown = (index: number, item: BoardLaneItem) => (ev: KeyboardEvent<HTMLElement>): void => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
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

  const renderLaneItems = (
    items: readonly BoardLaneItem[],
    offset: number,
    isHistory: boolean,
  ) => {
    if (items.length === 0) {
      return (
        <div className="ov-empty-box">
          {snapshot.unknownLoadedOnly
            ? '当前已加载范围内暂无未停稳占位条目。'
            : isHistory
              ? '暂无历史记录。'
              : '当前筛选条件下暂无活跃任务或待决策项。'}
        </div>
      );
    }
    return (
      <div className="ov-card-list">
        {items.map((item, idx) => {
          const flatIdx = offset + idx;
          if (item.kind === 'case') {
            const selected =
              snapshot.selected?.kind === 'case' && snapshot.selected.id === item.caseItem.caseId;
            return (
              <CaseCardItem
                key={`case:${item.caseItem.caseId}`}
                caseItem={item.caseItem}
                selected={selected}
                isHistory={isHistory}
                onSelect={() => void controller.selectCase(item.caseItem.caseId)}
                onStop={() => void controller.stopCase(item.caseItem.caseId)}
                onKeyDown={handleCardKeyDown(flatIdx, item)}
              />
            );
          }
          const selected =
            snapshot.selected?.kind === 'run' && snapshot.selected.id === item.run.runId;
          const parentCase = caseById.get(item.run.caseId);
          const parentDetail = snapshot.caseDetails[item.run.caseId] ?? null;
          const blindHidden = isRunBlindHiddenWithDetail(
            item.run,
            parentCase,
            parentDetail,
            blindSetsByCaseId.get(item.run.caseId) ?? null,
          );
          return (
            <RunCardItem
              key={`run:${item.run.runId}`}
              run={item.run}
              blindHidden={blindHidden}
              selected={selected}
              isHistory={isHistory}
              onSelect={() => void controller.selectRun(item.run.runId)}
              onStop={() => void controller.stopRun(item.run.runId)}
              onKeyDown={handleCardKeyDown(flatIdx, item)}
            />
          );
        })}
      </div>
    );
  };

  const showLoadMoreRuns = snapshot.filters.viewMode !== 'cases' && Boolean(snapshot.nextCursor);
  const showLoadMoreCases = snapshot.filters.viewMode !== 'runs' && Boolean(snapshot.casesNextCursor);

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
          <h2>活跃任务与待决策（{snapshot.lanes.active.length}）</h2>
        </div>
        {renderLaneItems(snapshot.lanes.active, 0, false)}
      </section>

      <section className="ov-lane" data-lane="history">
        <div className="ov-lane-head">
          <h2>历史记录（{snapshot.lanes.history.length}）</h2>
          {snapshot.lanes.hiddenHistoryCount > 0 ||
          (snapshot.showAllHistory && snapshot.lanes.totalHistoryCount > 5) ? (
            <button
              type="button"
              className="ov-link-btn"
              data-action="toggle-history"
              onClick={() => controller.toggleShowAllHistory()}
            >
              {snapshot.showAllHistory
                ? '仅显示最近 5 条'
                : `展开其余 ${snapshot.lanes.hiddenHistoryCount} 条`}
            </button>
          ) : null}
        </div>
        {renderLaneItems(snapshot.lanes.history, snapshot.lanes.active.length, true)}
      </section>

      {showLoadMoreRuns || showLoadMoreCases ? (
        <div className="ov-pager">
          {showLoadMoreRuns ? (
            <button
              type="button"
              className="ov-btn"
              data-action="load-more-runs"
              disabled={snapshot.loadingMoreRuns}
              onClick={() => void controller.loadMoreRuns()}
            >
              {snapshot.loadingMoreRuns ? '加载中…' : '加载更多运行'}
            </button>
          ) : null}
          {showLoadMoreCases ? (
            <button
              type="button"
              className="ov-btn"
              data-action="load-more-cases"
              disabled={snapshot.loadingMoreCases}
              onClick={() => void controller.loadMoreCases()}
            >
              {snapshot.loadingMoreCases ? '加载中…' : '加载更多协作'}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
