// packages/ui/src/waterfall-layout.ts — 包内私有零 DOM 单列宽等宽瀑布流纯几何引擎（不从 index.ts 导出）

export const WATERFALL_MIN_COL_WIDTH = 300;
export const WATERFALL_COL_GAP = 9;
export const WATERFALL_ROW_GAP = 9;
export const WATERFALL_LEFT_BIAS_PX = 8;
export const WATERFALL_REPACK_DELTA_PX = 48;

export interface WaterfallItemInput {
  readonly key: string;
  readonly height: number;
  readonly pinFirstColumn?: boolean;
}

export interface WaterfallItemPlacement {
  readonly key: string;
  readonly col: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface WaterfallLayoutOptions {
  readonly minColWidth?: number;
  readonly colGap?: number;
  readonly rowGap?: number;
  readonly leftBiasPx?: number;
  /** 轮询保稳映射：列数与条目集合不变且高度微调时沿用原列归属，防止 3s 轮询引起卡片跨列跳动。 */
  readonly preferredCols?: ReadonlyMap<string, number> | null;
}

export interface WaterfallLayoutResult {
  readonly cols: number;
  readonly colWidth: number;
  readonly totalHeight: number;
  readonly placements: readonly WaterfallItemPlacement[];
}

export function computeWaterfallColumns(
  containerWidth: number,
  minColWidth = WATERFALL_MIN_COL_WIDTH,
  colGap = WATERFALL_COL_GAP,
): { readonly cols: number; readonly colWidth: number } {
  const safeW = Number.isFinite(containerWidth) && containerWidth > 0 ? containerWidth : minColWidth;
  const safeMin = Number.isFinite(minColWidth) && minColWidth > 0 ? minColWidth : WATERFALL_MIN_COL_WIDTH;
  const safeGap = Number.isFinite(colGap) && colGap >= 0 ? colGap : WATERFALL_COL_GAP;
  const cols = Math.max(1, Math.floor((safeW + safeGap) / (safeMin + safeGap)));
  const colWidth = (safeW - safeGap * (cols - 1)) / cols;
  return Object.freeze({ cols, colWidth });
}

function pickShortestColumn(colY: readonly number[], leftBiasPx: number): number {
  let minY = colY[0]!;
  for (let c = 1; c < colY.length; c += 1) {
    if (colY[c]! < minY) minY = colY[c]!;
  }
  for (let c = 0; c < colY.length; c += 1) {
    if (colY[c]! <= minY + leftBiasPx) return c;
  }
  return 0;
}

export function getPinnedFirstKey(items: readonly WaterfallItemInput[]): string | null {
  const first = items[0];
  return first && first.pinFirstColumn ? first.key : null;
}

/**
 * 计算单列宽等宽瀑布流布局：
 * - 每张 OVSR 卡片固定占据 1 列宽度；
 * - pinFirstColumn=true 且处于首位时强锚定 Col 0 顶部（本会话永远置顶最左）；
 * - 其余卡片默认选最矮列（leftBiasPx 容差内偏左保持自然阅读流），或复用 preferredCols 保稳。
 */
export function computeWaterfallLayout(
  containerWidth: number,
  items: readonly WaterfallItemInput[],
  options: WaterfallLayoutOptions = {},
): WaterfallLayoutResult {
  const minColWidth = options.minColWidth ?? WATERFALL_MIN_COL_WIDTH;
  const colGap = options.colGap ?? WATERFALL_COL_GAP;
  const rowGap = options.rowGap ?? WATERFALL_ROW_GAP;
  const leftBiasPx = options.leftBiasPx ?? WATERFALL_LEFT_BIAS_PX;
  const preferredCols = options.preferredCols ?? null;

  const { cols, colWidth } = computeWaterfallColumns(containerWidth, minColWidth, colGap);
  if (items.length === 0) {
    return Object.freeze({
      cols,
      colWidth,
      totalHeight: 0,
      placements: Object.freeze([]),
    });
  }

  const colY = new Array<number>(cols).fill(0);
  const placements: WaterfallItemPlacement[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const height = Number.isFinite(item.height) && item.height > 0 ? Math.ceil(item.height) : 0;

    let targetCol: number;
    if (i === 0 && item.pinFirstColumn) {
      targetCol = 0;
    } else if (preferredCols !== null) {
      const prevCol = preferredCols.get(item.key);
      if (typeof prevCol === 'number' && Number.isInteger(prevCol) && prevCol >= 0 && prevCol < cols) {
        targetCol = prevCol;
      } else {
        targetCol = pickShortestColumn(colY, leftBiasPx);
      }
    } else {
      targetCol = pickShortestColumn(colY, leftBiasPx);
    }

    const x = targetCol * (colWidth + colGap);
    const y = colY[targetCol]!;
    placements.push(
      Object.freeze({
        key: item.key,
        col: targetCol,
        x,
        y,
        width: colWidth,
        height,
      }),
    );
    colY[targetCol] = y + height + rowGap;
  }

  const maxBottom = colY.reduce((acc, v) => (v > acc ? v : acc), 0);
  const totalHeight = Math.max(0, maxBottom - rowGap);
  return Object.freeze({
    cols,
    colWidth,
    totalHeight,
    placements: Object.freeze(placements),
  });
}

export interface WaterfallStabilityCache {
  readonly cols: number;
  readonly pinnedFirstKey: string | null;
  readonly colByKey: ReadonlyMap<string, number>;
  readonly heightByKey: ReadonlyMap<string, number>;
}

/** 判断高度变化是否处于轮询微调阈值内（且强锚定本会话身份未切换），允许维持全部原列归属避免跨列跳动。 */
export function canReuseWaterfallColumns(
  prevCols: number,
  nextCols: number,
  prevHeights: ReadonlyMap<string, number>,
  nextItems: readonly WaterfallItemInput[],
  repackDeltaPx = WATERFALL_REPACK_DELTA_PX,
  prevPinnedFirstKey?: string | null,
): boolean {
  if (prevCols !== nextCols || prevHeights.size !== nextItems.length) {
    return false;
  }
  if (prevPinnedFirstKey !== undefined && prevPinnedFirstKey !== getPinnedFirstKey(nextItems)) {
    return false;
  }
  for (const item of nextItems) {
    const oldH = prevHeights.get(item.key);
    if (oldH === undefined) return false;
    if (Math.abs(Math.ceil(item.height) - oldH) > repackDeltaPx) {
      return false;
    }
  }
  return true;
}

/**
 * 计算下一次重排可复用的列归属映射：
 * - 列数/条目集/强锚定本会话身份变化 → 返回 null（全量密铺）；
 * - 全部条目高度变化 <= repackDeltaPx → 复用整份原列归属（防 3s 轮询抖动）；
 * - 仅单卡大幅高度变化（如历史卡原地展开/收起）→ 锁定该卡及其之前条目原列，后续条目自由密铺消除空洞。
 */
export function resolveWaterfallPreferredCols(
  cache: WaterfallStabilityCache,
  nextCols: number,
  nextItems: readonly WaterfallItemInput[],
  repackDeltaPx = WATERFALL_REPACK_DELTA_PX,
): ReadonlyMap<string, number> | null {
  if (
    cache.cols !== nextCols ||
    cache.heightByKey.size !== nextItems.length ||
    cache.pinnedFirstKey !== getPinnedFirstKey(nextItems)
  ) {
    return null;
  }

  let largeDeltaCount = 0;
  let largeDeltaIndex = -1;
  for (let i = 0; i < nextItems.length; i += 1) {
    const item = nextItems[i]!;
    const oldH = cache.heightByKey.get(item.key);
    if (oldH === undefined) return null;
    if (Math.abs(Math.ceil(item.height) - oldH) > repackDeltaPx) {
      largeDeltaCount += 1;
      largeDeltaIndex = i;
      if (largeDeltaCount > 1) return null;
    }
  }

  if (largeDeltaCount === 0) {
    return cache.colByKey;
  }

  const prefix = new Map<string, number>();
  for (let i = 0; i <= largeDeltaIndex; i += 1) {
    const key = nextItems[i]!.key;
    const prevCol = cache.colByKey.get(key);
    if (prevCol !== undefined) prefix.set(key, prevCol);
  }
  return prefix;
}
