// packages/ui/src/popover-geometry.ts — 包内私有纯函数 Popover 几何引擎（零 DOM / 零 window / 不从 index.ts 导出）

export interface PopoverRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

export interface PopoverStageRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface PopoverScrollBounds {
  readonly scrollTop: number;
  readonly maxScrollTop: number;
}

export type PopoverPlacement = 'bottom' | 'top' | 'floating';

export interface PopoverLayoutInput {
  readonly stage: PopoverStageRect;
  readonly anchor: PopoverRect | null | undefined;
  readonly scroll?: PopoverScrollBounds | null;
  readonly allowAutoScroll?: boolean;
}

export interface PopoverLayout {
  readonly placement: PopoverPlacement;
  readonly left: number;
  readonly top: number | null;
  readonly bottom: number | null;
  readonly width: number;
  readonly maxHeight: number;
  readonly arrowX: number;
  readonly autoScrollTop: number | null;
  readonly sideMargin: number;
}

export const POPOVER_ARROW_GAP = 10;
export const POPOVER_EDGE_PAD = 10;
export const POPOVER_ARROW_INSET = 24;
export const POPOVER_NARROW_BREAKPOINT = 520;
export const POPOVER_ANCHOR_CLIP_PAD = 8;
export const POPOVER_AUTO_SCROLL_TOP_OFFSET = 12;
export const POPOVER_MIN_AUTO_SCROLL_DELTA = 6;
export const POPOVER_DEFAULT_CUTOUT_PAD = 3;

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function isFiniteStage(stage: PopoverStageRect): boolean {
  return (
    Number.isFinite(stage.left) &&
    Number.isFinite(stage.top) &&
    Number.isFinite(stage.width) &&
    Number.isFinite(stage.height)
  );
}

function isFiniteRect(rect: PopoverRect | null | undefined): rect is PopoverRect {
  if (!rect) return false;
  return (
    Number.isFinite(rect.left) &&
    Number.isFinite(rect.top) &&
    Number.isFinite(rect.right) &&
    Number.isFinite(rect.bottom) &&
    Number.isFinite(rect.width) &&
    Number.isFinite(rect.height)
  );
}

function isAnchorVisibleInStage(stage: PopoverStageRect, anchor: PopoverRect): boolean {
  if (stage.width <= 0 || stage.height <= 0) return false;
  if (anchor.width <= 0 || anchor.height <= 0) return false;
  return (
    anchor.right > stage.left &&
    anchor.left < stage.left + stage.width &&
    anchor.bottom > stage.top &&
    anchor.top < stage.top + stage.height
  );
}

function computeHorizontalMetrics(stageWidth: number): {
  readonly sideMargin: number;
  readonly popWidth: number;
  readonly left: number;
} {
  const safeW = Number.isFinite(stageWidth) && stageWidth > 0 ? stageWidth : 0;
  const sideMargin = safeW < POPOVER_NARROW_BREAKPOINT ? 6 : 12;
  const minWidth = safeW >= 260 ? 240 : 0;
  const rawWidth = safeW - sideMargin * 2;
  const popWidth = Math.min(safeW, Math.max(minWidth, rawWidth));
  const left = Math.max(0, Math.min(sideMargin, (safeW - popWidth) / 2));
  return { sideMargin, popWidth, left };
}

function computeArrowX(
  stage: PopoverStageRect,
  anchor: PopoverRect,
  popLeft: number,
  popWidth: number,
): number {
  if (popWidth < POPOVER_ARROW_INSET * 2) {
    return popWidth / 2;
  }
  const anchorCenterRel = anchor.left + anchor.width / 2 - stage.left;
  const rawArrowX = anchorCenterRel - popLeft;
  return clamp(Math.round(rawArrowX), POPOVER_ARROW_INSET, popWidth - POPOVER_ARROW_INSET);
}

function computeHeightThresholds(stageHeight: number): {
  readonly minComfortH: number;
  readonly maxPopH: number;
  readonly minTopFlipH: number;
  readonly minFallbackBottomH: number;
} {
  const safeH = Number.isFinite(stageHeight) && stageHeight > 0 ? stageHeight : 0;
  const minComfortH = Math.min(360, Math.round(safeH * 0.56));
  const viewportCap = Math.max(120, Math.floor(safeH - POPOVER_EDGE_PAD * 2));
  const maxPopH = Math.min(viewportCap, Math.max(240, Math.round(safeH * 0.82)));
  const minTopFlipH = Math.min(240, minComfortH);
  // 矮/窄画布（如 340×400）下避免落入 <220px 的局促窄缝，不足阈值直接降级 floating 获得 ~82% 阅读高度
  const minFallbackBottomH = Math.min(220, Math.round(safeH * 0.55));
  return { minComfortH, maxPopH, minTopFlipH, minFallbackBottomH };
}

function buildFloatingLayout(
  sideMargin: number,
  left: number,
  popWidth: number,
  top: number,
  maxHeight: number,
  arrowX: number,
): PopoverLayout {
  return Object.freeze({
    placement: 'floating',
    left,
    top,
    bottom: null,
    width: popWidth,
    maxHeight,
    arrowX,
    autoScrollTop: null,
    sideMargin,
  });
}

/**
 * 计算锚定全宽 Popover 的几何位置、最大高度、小尖角水平坐标与可选微滚目标。
 * 约束：
 * - 宽/中屏左右边距 12px，< 520px 边距 6px；stage.width >= 260 时宽度不小于 240px 且绝不超过 stage.width。
 * - 向下展开返回 top + bottom:null；向上翻转返回 top:null + bottom 锚定，保证短内容紧贴源锚点上方无底部空白。
 * - 极端矮视口（< 240px）maxHeight 钳制在 Math.max(120, stage.height - EDGE_PAD * 2) 内。
 */
export function computePopoverLayout(input: PopoverLayoutInput): PopoverLayout {
  const { stage, anchor, scroll, allowAutoScroll = false } = input;
  const safeStageH = Number.isFinite(stage.height) && stage.height > 0 ? stage.height : 0;
  const { sideMargin, popWidth, left } = computeHorizontalMetrics(stage.width);
  const { minComfortH, maxPopH, minTopFlipH, minFallbackBottomH } =
    computeHeightThresholds(safeStageH);

  if (!isFiniteStage(stage) || !isFiniteRect(anchor)) {
    return buildFloatingLayout(
      sideMargin,
      left,
      popWidth,
      POPOVER_EDGE_PAD,
      maxPopH,
      popWidth / 2,
    );
  }

  const arrowX = computeArrowX(stage, anchor, left, popWidth);
  const relTop = anchor.top - stage.top;
  const relBottom = anchor.bottom - stage.top;
  const spaceBelow = safeStageH - relBottom - POPOVER_ARROW_GAP - POPOVER_EDGE_PAD;
  const spaceAbove = relTop - POPOVER_ARROW_GAP - POPOVER_EDGE_PAD;

  // 自动微滚扩高：中部上下均不舒适或锚点被裁剪时，尝试将锚点上沿滚至 relTop = 12 并直接按预测位置落位
  if (allowAutoScroll && scroll) {
    const needsComfort = spaceBelow < minComfortH && spaceAbove < minComfortH;
    const isClipped =
      relTop < POPOVER_ANCHOR_CLIP_PAD || relBottom > safeStageH - POPOVER_ANCHOR_CLIP_PAD;
    if (needsComfort || isClipped) {
      const scrollTop = Number.isFinite(scroll.scrollTop) ? Math.max(0, scroll.scrollTop) : 0;
      const maxScrollTop = Number.isFinite(scroll.maxScrollTop)
        ? Math.max(0, scroll.maxScrollTop)
        : 0;
      const desiredTopScroll = clamp(
        Math.round(scrollTop + relTop - POPOVER_AUTO_SCROLL_TOP_OFFSET),
        0,
        maxScrollTop,
      );
      const delta = desiredTopScroll - scrollTop;
      const predictedAnchor: PopoverRect = {
        left: anchor.left,
        right: anchor.right,
        width: anchor.width,
        height: anchor.height,
        top: anchor.top - delta,
        bottom: anchor.bottom - delta,
      };
      const predRelBottom = relBottom - delta;
      const predSpaceBelow = safeStageH - predRelBottom - POPOVER_ARROW_GAP - POPOVER_EDGE_PAD;
      if (
        Math.abs(delta) >= POPOVER_MIN_AUTO_SCROLL_DELTA &&
        isAnchorVisibleInStage(stage, predictedAnchor) &&
        predSpaceBelow > spaceBelow &&
        predSpaceBelow >= minComfortH
      ) {
        return Object.freeze({
          placement: 'bottom',
          left,
          top: Math.round(predRelBottom + POPOVER_ARROW_GAP),
          bottom: null,
          width: popWidth,
          maxHeight: Math.min(maxPopH, Math.floor(predSpaceBelow)),
          arrowX,
          autoScrollTop: desiredTopScroll,
          sideMargin,
        });
      }
    }
  }

  // 自动微滚未触发且源锚点已完全离开画布可视区时，回落居中 floating（与镂空返回 null 语义一致，避免负 top/bottom 将浮层拖出画布）
  if (!isAnchorVisibleInStage(stage, anchor)) {
    const floatingMaxH = Math.min(
      maxPopH,
      Math.max(120, Math.floor(safeStageH - POPOVER_EDGE_PAD * 2)),
    );
    const floatingTop = Math.max(POPOVER_EDGE_PAD, Math.round((safeStageH - floatingMaxH) / 2));
    return buildFloatingLayout(sideMargin, left, popWidth, floatingTop, floatingMaxH, popWidth / 2);
  }

  // 优先下方展开
  if (spaceBelow >= minComfortH) {
    return Object.freeze({
      placement: 'bottom',
      left,
      top: Math.round(relBottom + POPOVER_ARROW_GAP),
      bottom: null,
      width: popWidth,
      maxHeight: Math.min(maxPopH, Math.floor(spaceBelow)),
      arrowX,
      autoScrollTop: null,
      sideMargin,
    });
  }

  // 下方不足且上方更充裕时向上翻转，采用 bottom 锚定防止短内容底部留白
  if (spaceAbove > spaceBelow && spaceAbove >= minTopFlipH) {
    return Object.freeze({
      placement: 'top',
      left,
      top: null,
      bottom: Math.round(safeStageH - relTop + POPOVER_ARROW_GAP),
      width: popWidth,
      maxHeight: Math.min(maxPopH, Math.floor(spaceAbove)),
      arrowX,
      autoScrollTop: null,
      sideMargin,
    });
  }

  // 次优向下落位（如允许不可滚动的中部锚点保留锚定关系）
  if (spaceBelow >= minFallbackBottomH && spaceBelow > 0) {
    return Object.freeze({
      placement: 'bottom',
      left,
      top: Math.round(relBottom + POPOVER_ARROW_GAP),
      bottom: null,
      width: popWidth,
      maxHeight: Math.min(maxPopH, Math.floor(spaceBelow)),
      arrowX,
      autoScrollTop: null,
      sideMargin,
    });
  }

  // 极端超高卡或上下均极局促时居中 floating 兜底
  const floatingMaxH = Math.min(
    maxPopH,
    Math.max(120, Math.floor(safeStageH - POPOVER_EDGE_PAD * 2)),
  );
  const floatingTop = Math.max(POPOVER_EDGE_PAD, Math.round((safeStageH - floatingMaxH) / 2));
  return buildFloatingLayout(sideMargin, left, popWidth, floatingTop, floatingMaxH, arrowX);
}

/**
 * 计算半透遮罩镂空多边形 CSS clip-path 值（polygon(evenodd, ...)）。
 * - 将源锚点坐标（含外扩 pad）钳制在 [0, stage.width] × [0, stage.height] 内；
 * - 若锚点缺失、自身尺寸非法或完全位于画布可视区外，返回 null。
 */
export function computeBackdropCutoutPolygon(
  stage: PopoverStageRect,
  anchor: PopoverRect | null | undefined,
  pad = POPOVER_DEFAULT_CUTOUT_PAD,
): string | null {
  if (!isFiniteStage(stage) || stage.width <= 0 || stage.height <= 0) return null;
  if (!isFiniteRect(anchor) || anchor.width <= 0 || anchor.height <= 0) return null;

  if (!isAnchorVisibleInStage(stage, anchor)) return null;

  const safePad = Number.isFinite(pad) && pad > 0 ? pad : 0;
  const w = stage.width;
  const h = stage.height;

  const x1 = clamp(Math.floor(anchor.left - stage.left - safePad), 0, w);
  const y1 = clamp(Math.floor(anchor.top - stage.top - safePad), 0, h);
  const x2 = clamp(Math.ceil(anchor.right - stage.left + safePad), 0, w);
  const y2 = clamp(Math.ceil(anchor.bottom - stage.top + safePad), 0, h);
  if (x2 - x1 <= 0 || y2 - y1 <= 0) return null;

  return `polygon(evenodd, 0px 0px, ${w}px 0px, ${w}px ${h}px, 0px ${h}px, 0px 0px, ${x1}px ${y1}px, ${x1}px ${y2}px, ${x2}px ${y2}px, ${x2}px ${y1}px, ${x1}px ${y1}px)`;
}
