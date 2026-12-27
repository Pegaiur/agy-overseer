// packages/ui/src/components/HistoryPagerNode.tsx — 底部统一历史时间节点（客观边界、单一加载入口、终态与追加反馈）

import type { BoardController } from '../controller.ts';
import { deriveHistoryPagerDisplay } from '../history-pager.ts';
import type { BoardViewSnapshot } from '../state-store.ts';
import { useLocalDayNowMs } from './live-clock.tsx';
import { LoadMoreIcon, SpinnerIcon } from './MasterListIcons.tsx';

export interface HistoryPagerNodeProps {
  readonly snapshot: BoardViewSnapshot;
  readonly controller: BoardController;
  readonly onBeforeLoadMore?: () => void;
}

/**
 * 看板底部居中轻量历史时间节点：
 * - 统一收口 runs/cases 游标为单按钮，避免用户替系统选游标；
 * - 仅陈述客观已加载边界与真实终态，严禁承诺下一页覆盖日期；
 * - 仅按本地自然日键订阅时钟，跨午夜自动刷新「今天/昨天/周X」。
 */
export function HistoryPagerNode({
  snapshot,
  controller,
  onBeforeLoadMore,
}: HistoryPagerNodeProps) {
  const nowMs = useLocalDayNowMs(Boolean(snapshot.lanes.earliestHistoryUpdatedAt));
  const model = deriveHistoryPagerDisplay(snapshot, nowMs);
  if (!model.visible) return null;

  const handleActionClick = (): void => {
    if (model.disabled) return;
    if (model.buttonAction === 'retry-refresh-history') {
      void controller.refreshList();
      return;
    }
    onBeforeLoadMore?.();
    void controller.loadMoreHistory();
  };

  return (
    <div
      className="ov-pager ov-list-pager"
      data-pager-state={model.state}
      data-has-more={String(model.hasMore)}
    >
      <div className="ov-pager-divider">
        <span className="ov-pager-boundary" data-pager-boundary="true">
          <span className="ov-pager-dot" aria-hidden="true" />
          {model.state === 'more' ? (
            <>
              {model.boundaryPrefix ? <span>{model.boundaryPrefix}</span> : null}
              {model.earliestLabel ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    className="ov-pager-time"
                    data-pager-earliest={model.earliestIso ?? ''}
                    title={model.earliestTooltip}
                  >
                    最早 {model.earliestLabel}
                  </span>
                </>
              ) : null}
            </>
          ) : (
            <span>{model.terminalText}</span>
          )}
        </span>
      </div>

      {model.buttonAction && model.buttonLabel ? (
        <button
          type="button"
          className={`ov-btn ov-pager-btn${model.loading ? ' is-loading' : ''}`}
          data-action={model.buttonAction}
          data-loading={model.loading ? 'true' : undefined}
          aria-busy={model.loading ? 'true' : undefined}
          disabled={model.disabled}
          onClick={handleActionClick}
        >
          {model.loading ? <SpinnerIcon size={12} /> : <LoadMoreIcon size={12} />}
          <span>{model.buttonLabel}</span>
        </button>
      ) : null}

      {model.feedbackText ? (
        <div
          className="ov-pager-feedback"
          role="status"
          aria-live="polite"
          data-pager-feedback-batch={
            model.feedbackBatchId !== null ? String(model.feedbackBatchId) : undefined
          }
        >
          {model.feedbackText}
        </div>
      ) : null}
    </div>
  );
}
