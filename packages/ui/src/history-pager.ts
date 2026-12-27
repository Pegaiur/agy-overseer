// packages/ui/src/history-pager.ts — 会话卡头时间印记、历史追加差值与统一底部时间节点纯推导（包内私有，零 DOM）

import type { DerivedBoardLanes } from './conversation-lanes.ts';
import { formatLocalDateTime, parseTimestampMs } from './formatters.ts';
import type { BoardViewMode, HistoryLoadFeedback } from './state-model.ts';
import type { BoardViewSnapshot } from './state-snapshot.ts';

const WEEKDAY_LABELS = ['日', '一', '二', '三', '四', '五', '六'] as const;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * 格式化历史会话卡头与底部节点的本地日历时间印记：
 * - 当日：今天 HH:mm
 * - 昨日：昨天 HH:mm
 * - 本周（本地周一 00:00 起且早于昨日）：周X HH:mm
 * - 同年更早：MM-DD；跨年：YYYY-MM-DD
 * - 未来时钟漂移：MM-DD HH:mm / YYYY-MM-DD（不误归「今天」或「本周」）
 */
export function formatSessionDateBadge(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (!iso) return '';
  const ts = parseTimestampMs(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date(nowMs);
  const y = now.getFullYear();
  const m = now.getMonth();
  const day = now.getDate();

  const todayStartMs = new Date(y, m, day).getTime();
  const tomorrowStartMs = new Date(y, m, day + 1).getTime();
  const yesterdayStartMs = new Date(y, m, day - 1).getTime();
  const mondayOffset = (now.getDay() + 6) % 7;
  const weekStartMs = new Date(y, m, day - mondayOffset).getTime();

  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (ts >= todayStartMs && ts < tomorrowStartMs) {
    return `今天 ${hm}`;
  }
  if (ts >= yesterdayStartMs && ts < todayStartMs) {
    return `昨天 ${hm}`;
  }
  if (ts >= weekStartMs && ts < yesterdayStartMs) {
    return `周${WEEKDAY_LABELS[d.getDay()]} ${hm}`;
  }
  if (ts >= tomorrowStartMs) {
    return d.getFullYear() === y
      ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${hm}`
      : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  if (d.getFullYear() === y) {
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 按视图模式判定是否仍存在可拉取的远端续页游标。 */
export function hasMoreHistoryForView(
  viewMode: BoardViewMode,
  nextCursor: string | null,
  casesNextCursor: string | null,
): boolean {
  if (viewMode === 'runs') return Boolean(nextCursor);
  if (viewMode === 'cases') return Boolean(casesNextCursor);
  return Boolean(nextCursor || casesNextCursor);
}

/** 在 mergeBoardSnapshot 同步紧邻前后比对历史泳道，计算单次统一加载的客观增量反馈。 */
export function computeHistoryLoadDelta(
  beforeLanes: DerivedBoardLanes,
  afterLanes: DerivedBoardLanes,
  addedRawRecordCount: number,
  batchId: number,
  exhausted: boolean,
): HistoryLoadFeedback {
  const beforeKeys = new Set(beforeLanes.historyLanes.map((lane) => lane.domKey));
  let newLaneCount = 0;
  for (const lane of afterLanes.historyLanes) {
    if (!beforeKeys.has(lane.domKey)) {
      newLaneCount += 1;
    }
  }
  const addedEntryCount = Math.max(0, afterLanes.totalHistoryCount - beforeLanes.totalHistoryCount);
  const addedHiddenCount = Math.max(
    0,
    afterLanes.hiddenHistoryCount - beforeLanes.hiddenHistoryCount,
  );
  const addedNestedRunCount = Math.max(
    0,
    afterLanes.totalHistoryNestedRunCount - beforeLanes.totalHistoryNestedRunCount,
  );
  return Object.freeze({
    batchId,
    newLaneCount,
    addedEntryCount,
    addedHiddenCount,
    addedNestedRunCount,
    addedRawRecordCount: Math.max(0, addedRawRecordCount),
    exhausted,
  });
}

/** 将历史加载增量反馈格式化为单行轻量中文提示；已进入 complete 终态且无新增时不重复输出终态噪音。 */
export function formatHistoryLoadFeedbackText(
  feedback: HistoryLoadFeedback | null,
  isCompleteState: boolean,
): string | null {
  if (!feedback) return null;
  if (feedback.newLaneCount > 0) {
    if (feedback.addedEntryCount > feedback.newLaneCount) {
      return `已新增 ${feedback.newLaneCount} 个历史会话（共 ${feedback.addedEntryCount} 条记录）`;
    }
    return `已新增 ${feedback.newLaneCount} 个历史会话`;
  }
  if (feedback.addedEntryCount > 0) {
    if (feedback.addedHiddenCount > 0) {
      return `已补入 ${feedback.addedEntryCount} 条历史记录（含折叠项，可展开查看）`;
    }
    return `已补入 ${feedback.addedEntryCount} 条历史记录`;
  }
  if (feedback.addedNestedRunCount > 0) {
    return `已补入 ${feedback.addedNestedRunCount} 条协作子运行（可在对应卡片展开查看）`;
  }
  if (feedback.addedRawRecordCount > 0) {
    return `已补入 ${feedback.addedRawRecordCount} 条记录`;
  }
  return isCompleteState ? null : '本次未新增可见记录';
}

export type HistoryPagerState =
  | 'more'
  | 'complete'
  | 'unknown-only'
  | 'recovering'
  | 'recovery-failed';

export interface HistoryPagerDisplayModel {
  readonly visible: boolean;
  readonly state: HistoryPagerState;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly historyLaneCount: number;
  readonly earliestIso: string | null;
  readonly earliestLabel: string | null;
  readonly earliestTooltip: string | undefined;
  readonly boundaryPrefix: string | null;
  readonly terminalText: string | null;
  readonly buttonLabel: string | null;
  readonly buttonAction: 'load-more-history' | 'retry-refresh-history' | null;
  readonly feedbackText: string | null;
  readonly feedbackBatchId: number | null;
}

/** 派生底部统一历史时间节点展示模型（零 DOM、全纯函数，覆盖引导态/空态/未停稳/游标恢复失败/常规/耗尽）。 */
export function deriveHistoryPagerDisplay(
  snapshot: BoardViewSnapshot,
  nowMs: number = Date.now(),
): HistoryPagerDisplayModel {
  const hasMore = hasMoreHistoryForView(
    snapshot.filters.viewMode,
    snapshot.nextCursor,
    snapshot.casesNextCursor,
  );
  const loading = snapshot.loadingMoreRuns || snapshot.loadingMoreCases;
  const historyLaneCount = snapshot.lanes.historyLanes.length;
  const earliestIso = snapshot.lanes.earliestHistoryUpdatedAt;
  const formattedEarliest = formatSessionDateBadge(earliestIso, nowMs);
  const earliestLabel = formattedEarliest.length > 0 ? formattedEarliest : null;
  const earliestTooltip = earliestIso ? formatLocalDateTime(earliestIso) : undefined;

  const hiddenBase: HistoryPagerDisplayModel = {
    visible: false,
    state: 'complete',
    hasMore,
    loading,
    disabled: loading || snapshot.loading,
    historyLaneCount,
    earliestIso,
    earliestLabel,
    earliestTooltip,
    boundaryPrefix: null,
    terminalText: null,
    buttonLabel: null,
    buttonAction: null,
    feedbackText: null,
    feedbackBatchId: null,
  };

  // bootstrapOnly 3 条预览态尚未收到完整列表，严禁提前展示翻页或耗尽态
  if (!snapshot.fullListReceived) {
    return hiddenBase;
  }

  if (snapshot.unknownLoadedOnly) {
    if (!hasMore && historyLaneCount === 0) {
      return hiddenBase;
    }
    return {
      ...hiddenBase,
      visible: true,
      state: 'unknown-only',
      terminalText: hasMore
        ? '仅筛选已加载范围 · 清除筛选后可加载更早历史'
        : '仅筛选当前已加载范围',
    };
  }

  if (snapshot.tailRecoveryState === 'recovering' && !hasMore) {
    return {
      ...hiddenBase,
      visible: true,
      state: 'recovering',
      disabled: true,
      terminalText: '分页游标已失效，正在刷新首屏…',
    };
  }

  if (snapshot.tailRecoveryState === 'failed' && !hasMore) {
    return {
      ...hiddenBase,
      visible: true,
      state: 'recovery-failed',
      disabled: snapshot.loading || loading,
      terminalText: '分页游标刷新失败，请重试刷新列表',
      buttonLabel: snapshot.loading ? '正在刷新列表…' : '重试刷新列表',
      buttonAction: 'retry-refresh-history',
    };
  }

  if (hasMore) {
    const boundaryPrefix =
      historyLaneCount > 0 ? `已加载 ${historyLaneCount} 个历史会话` : '还有更多未加载记录';
    const feedbackText = formatHistoryLoadFeedbackText(snapshot.lastHistoryLoadFeedback, false);
    return {
      ...hiddenBase,
      visible: true,
      state: 'more',
      boundaryPrefix,
      buttonLabel: loading ? '正在加载更多记录…' : '加载更多记录',
      buttonAction: 'load-more-history',
      feedbackText,
      feedbackBatchId: feedbackText ? (snapshot.lastHistoryLoadFeedback?.batchId ?? null) : null,
    };
  }

  // 无续页且历史区为空时，上方已有「暂无历史记录。」占位，不再重复渲染终态分隔线
  if (historyLaneCount === 0) {
    return hiddenBase;
  }

  const feedbackText = formatHistoryLoadFeedbackText(snapshot.lastHistoryLoadFeedback, true);
  return {
    ...hiddenBase,
    visible: true,
    state: 'complete',
    terminalText: '没有更早的记录了',
    feedbackText,
    feedbackBatchId: feedbackText ? (snapshot.lastHistoryLoadFeedback?.batchId ?? null) : null,
  };
}
