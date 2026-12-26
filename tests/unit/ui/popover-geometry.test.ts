// tests/unit/ui/popover-geometry.test.ts — 包内私有 Popover 几何引擎便携单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  POPOVER_ARROW_GAP,
  POPOVER_EDGE_PAD,
  computeBackdropCutoutPolygon,
  computePopoverLayout,
  type PopoverRect,
  type PopoverStageRect,
} from '../../../packages/ui/src/popover-geometry.ts';

function makeRect(left: number, top: number, width: number, height: number): PopoverRect {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
  };
}

function makeStage(width: number, height: number, left = 0, top = 0): PopoverStageRect {
  return { left, top, width, height };
}

test('多宽度全宽边距与安全宽度钳制（1440 / 1200 / 760 / 520 / 519 / 420 / 340 / 260 / 超窄）', () => {
  const cases: ReadonlyArray<{ w: number; margin: number; expectedW: number }> = [
    { w: 1440, margin: 12, expectedW: 1416 },
    { w: 1200, margin: 12, expectedW: 1176 },
    { w: 760, margin: 12, expectedW: 736 },
    { w: 520, margin: 12, expectedW: 496 },
    { w: 519, margin: 6, expectedW: 507 },
    { w: 420, margin: 6, expectedW: 408 },
    { w: 340, margin: 6, expectedW: 328 },
    { w: 260, margin: 6, expectedW: 248 },
  ];

  for (const c of cases) {
    const stage = makeStage(c.w, 800);
    const anchor = makeRect(20, 40, Math.min(200, c.w - 40), 100);
    const layout = computePopoverLayout({ stage, anchor });
    assert.equal(layout.sideMargin, c.margin, `stage.width=${c.w}`);
    assert.equal(layout.width, c.expectedW, `stage.width=${c.w}`);
    assert.equal(layout.left, c.margin, `stage.width=${c.w}`);
    assert.ok(layout.width <= c.w, `stage.width=${c.w} 绝不超出画布`);
    assert.ok(layout.left + layout.width <= c.w, `stage.width=${c.w} 右界不溢出`);
    if (c.w >= 260) {
      assert.ok(layout.width >= 240, `stage.width=${c.w} 宽度不小于 240`);
    }
    assert.equal(Object.isFrozen(layout), true);
  }

  // 超窄 < 260px 场景：绝不超过 stage.width
  const narrow = computePopoverLayout({
    stage: makeStage(200, 600),
    anchor: makeRect(10, 20, 180, 60),
  });
  assert.equal(narrow.width, 188);
  assert.equal(narrow.left, 6);
  assert.ok(narrow.width <= 200);

  // 极端 < 12px 画布不产生负宽，且左/右边界安全留在画布内
  const tiny = computePopoverLayout({
    stage: makeStage(8, 600),
    anchor: makeRect(0, 20, 8, 60),
  });
  assert.equal(tiny.width, 0);
  assert.equal(tiny.left, 4);
  assert.ok(tiny.left + tiny.width <= 8);
});

test('小尖角水平坐标 arrowX 居中追踪与边缘/超窄钳制', () => {
  const stage = makeStage(340, 800); // left=6, popWidth=328, clamp=[24, 304]

  // 正常居中锚点：center = 170 -> relative to left(6) = 164
  const mid = computePopoverLayout({ stage, anchor: makeRect(110, 40, 120, 80) });
  assert.equal(mid.arrowX, 164);

  // 左边缘与左侧部分溢出（仍与画布相交，中心在界外）：尖角钳制在 24
  const leftEdge = computePopoverLayout({ stage, anchor: makeRect(0, 40, 30, 80) });
  assert.equal(leftEdge.arrowX, 24);
  const partialLeft = computePopoverLayout({ stage, anchor: makeRect(-50, 40, 60, 80) });
  assert.equal(partialLeft.placement, 'bottom');
  assert.equal(partialLeft.arrowX, 24);

  // 右边缘与右侧部分溢出（仍与画布相交，中心在界外）：尖角钳制在 328 - 24 = 304
  const rightEdge = computePopoverLayout({ stage, anchor: makeRect(320, 40, 20, 80) });
  assert.equal(rightEdge.arrowX, 304);
  const partialRight = computePopoverLayout({ stage, anchor: makeRect(330, 40, 80, 80) });
  assert.equal(partialRight.placement, 'bottom');
  assert.equal(partialRight.arrowX, 304);

  // 完全位于画布左右外侧：回落 floating 且尖角居中（popWidth / 2 = 164）
  const offLeft = computePopoverLayout({ stage, anchor: makeRect(-120, 40, 60, 80) });
  assert.equal(offLeft.placement, 'floating');
  assert.equal(offLeft.arrowX, 164);
  const offRight = computePopoverLayout({ stage, anchor: makeRect(400, 40, 80, 80) });
  assert.equal(offRight.placement, 'floating');
  assert.equal(offRight.arrowX, 164);

  // popWidth < 48 时居中 popWidth / 2
  const ultraNarrow = computePopoverLayout({
    stage: makeStage(52, 600), // sideMargin=6, popWidth=40 < 48
    anchor: makeRect(0, 40, 5, 60),
  });
  assert.equal(ultraNarrow.width, 40);
  assert.equal(ultraNarrow.arrowX, 20);
});

test('顶部卡片向下展开（bottom 定位、top/maxHeight 精确计算、无滚动）', () => {
  const stage = makeStage(1200, 800, 100, 50);
  // 画布内 relTop=40, relBottom=140 -> spaceBelow=640, maxPopH=round(800*0.82)=656
  const anchor = makeRect(140, 90, 300, 100);
  const layout = computePopoverLayout({ stage, anchor, allowAutoScroll: true, scroll: { scrollTop: 0, maxScrollTop: 1000 } });
  assert.equal(layout.placement, 'bottom');
  assert.equal(layout.top, 140 + POPOVER_ARROW_GAP);
  assert.equal(layout.bottom, null);
  assert.equal(layout.maxHeight, 640);
  assert.equal(layout.autoScrollTop, null);
  // arrowX = (140 + 150 - 100) - 12 = 178
  assert.equal(layout.arrowX, 178);
});

test('中部卡片自动微滚扩高与不可滚动/小位移/关闭开关回落', () => {
  const stage = makeStage(1200, 700); // minComfortH=360, maxPopH=574
  // 中部锚点 relTop=290, relBottom=410 -> spaceBelow=270, spaceAbove=270（均 < 360）
  const anchor = makeRect(40, 290, 300, 120);

  // 可滚动且扩高满足舒适阈值：目标 scrollTop = 100 + 290 - 12 = 378
  const scrolled = computePopoverLayout({
    stage,
    anchor,
    scroll: { scrollTop: 100, maxScrollTop: 600 },
    allowAutoScroll: true,
  });
  assert.equal(scrolled.autoScrollTop, 378);
  assert.equal(scrolled.placement, 'bottom');
  // 预测 relBottom = 410 - (378 - 100) = 132 -> top=142, predSpaceBelow=548
  assert.equal(scrolled.top, 142);
  assert.equal(scrolled.bottom, null);
  assert.equal(scrolled.maxHeight, 548);

  // 底部被裁剪（relBottom > stage.height - 8）：同样微滚扩高
  const clippedBottom = computePopoverLayout({
    stage,
    anchor: makeRect(40, 620, 300, 120),
    scroll: { scrollTop: 0, maxScrollTop: 800 },
    allowAutoScroll: true,
  });
  assert.equal(clippedBottom.autoScrollTop, 608);
  assert.equal(clippedBottom.placement, 'bottom');
  assert.equal(clippedBottom.top, 142);

  // 不可滚动（maxScrollTop === scrollTop）：不触发微滚，平稳回落
  const locked = computePopoverLayout({
    stage,
    anchor,
    scroll: { scrollTop: 100, maxScrollTop: 100 },
    allowAutoScroll: true,
  });
  assert.equal(locked.autoScrollTop, null);
  assert.equal(locked.placement, 'bottom');
  assert.equal(locked.maxHeight, 270);

  // 可滚动位移不足以达到舒适阈值：不触发微滚
  const tinyHeadroom = computePopoverLayout({
    stage,
    anchor,
    scroll: { scrollTop: 100, maxScrollTop: 120 }, // 仅 20px -> predSpaceBelow=290 < 360
    allowAutoScroll: true,
  });
  assert.equal(tinyHeadroom.autoScrollTop, null);

  // 关闭 allowAutoScroll：不触发微滚
  const disabled = computePopoverLayout({
    stage,
    anchor,
    scroll: { scrollTop: 100, maxScrollTop: 600 },
    allowAutoScroll: false,
  });
  assert.equal(disabled.autoScrollTop, null);
});

test('底部卡片向上翻转采用 bottom 锚定定位（top: null），短内容紧贴源卡上方无底部空白', () => {
  const stage = makeStage(760, 800);
  // relTop=620, relBottom=720 -> spaceBelow=60, spaceAbove=600
  const anchor = makeRect(40, 620, 300, 100);
  const layout = computePopoverLayout({ stage, anchor, allowAutoScroll: false });
  assert.equal(layout.placement, 'top');
  assert.equal(layout.top, null);
  assert.equal(layout.bottom, Math.round(800 - 620 + POPOVER_ARROW_GAP));
  assert.equal(layout.maxHeight, 600);
  assert.equal(layout.autoScrollTop, null);

  // 顶部边缘校验：stage.height - bottom - maxHeight === EDGE_PAD
  assert.equal(stage.height - layout.bottom! - layout.maxHeight, POPOVER_EDGE_PAD);
});

test('极端超高卡与缺失锚点降级为 floating，且矮视口高度安全钳制', () => {
  const stage = makeStage(1000, 700);
  // 超高卡：relTop=40, relBottom=660 -> spaceBelow=20, spaceAbove=20
  const tall = computePopoverLayout({
    stage,
    anchor: makeRect(50, 40, 300, 620),
    allowAutoScroll: false,
  });
  assert.equal(tall.placement, 'floating');
  assert.equal(tall.bottom, null);
  assert.equal(tall.maxHeight, Math.round(700 * 0.82));
  assert.equal(tall.top, Math.round((700 - tall.maxHeight) / 2));
  assert.equal(tall.autoScrollTop, null);

  // 缺失锚点
  const missing = computePopoverLayout({ stage, anchor: null });
  assert.equal(missing.placement, 'floating');
  assert.equal(missing.top, POPOVER_EDGE_PAD);
  assert.equal(missing.bottom, null);
  assert.equal(missing.arrowX, missing.width / 2);
  assert.equal(missing.maxHeight, Math.round(700 * 0.82));
  assert.equal(missing.autoScrollTop, null);

  // 矮视口 < 240px：maxHeight 钳制在 Math.max(120, stage.height - EDGE_PAD * 2)
  const short220 = computePopoverLayout({ stage: makeStage(420, 220), anchor: null });
  assert.equal(short220.maxHeight, 200);
  const short250 = computePopoverLayout({ stage: makeStage(420, 250), anchor: null });
  assert.equal(short250.maxHeight, 230);
  const short100 = computePopoverLayout({ stage: makeStage(420, 100), anchor: null });
  assert.equal(short100.maxHeight, 120);
});

test('computeBackdropCutoutPolygon 正常、边界裁切与画布外/缺失返回 null', () => {
  const stage = makeStage(800, 600, 100, 50);

  // 正常画布内（含 stage 偏移与默认 pad=3）
  const normal = computeBackdropCutoutPolygon(stage, makeRect(120, 70, 300, 120));
  assert.equal(
    normal,
    'polygon(evenodd, 0px 0px, 800px 0px, 800px 600px, 0px 600px, 0px 0px, 17px 17px, 17px 143px, 323px 143px, 323px 17px, 17px 17px)',
  );

  // 四边部分溢出画布：钳制在 [0, 800] × [0, 600]
  const clippedTopLeft = computeBackdropCutoutPolygon(stage, makeRect(80, 30, 100, 80), 4);
  assert.equal(
    clippedTopLeft,
    'polygon(evenodd, 0px 0px, 800px 0px, 800px 600px, 0px 600px, 0px 0px, 0px 0px, 0px 64px, 84px 64px, 84px 0px, 0px 0px)',
  );
  const clippedBottomRight = computeBackdropCutoutPolygon(stage, makeRect(850, 610, 120, 100), 5);
  assert.equal(
    clippedBottomRight,
    'polygon(evenodd, 0px 0px, 800px 0px, 800px 600px, 0px 600px, 0px 0px, 745px 555px, 745px 600px, 800px 600px, 800px 555px, 745px 555px)',
  );

  // 完全在画布外（即使位于 pad 范围内）与空锚点/非法尺寸均返回 null
  assert.equal(computeBackdropCutoutPolygon(stage, null), null);
  assert.equal(computeBackdropCutoutPolygon(stage, makeRect(900 + 1, 100, 80, 60), 3), null);
  assert.equal(computeBackdropCutoutPolygon(stage, makeRect(100 - 80, 100, 80, 60), 3), null);
  assert.equal(computeBackdropCutoutPolygon(stage, makeRect(200, 50 - 60, 80, 60), 3), null);
  assert.equal(computeBackdropCutoutPolygon(stage, makeRect(200, 650, 80, 60), 3), null);
  assert.equal(computeBackdropCutoutPolygon(stage, makeRect(200, 100, 0, 60)), null);
  assert.equal(computeBackdropCutoutPolygon(stage, makeRect(200, 100, 80, 0)), null);
  assert.equal(computeBackdropCutoutPolygon(makeStage(0, 600), makeRect(10, 10, 20, 20)), null);
});

test('回归 P1：离屏锚点（顶部/底部/水平完全出画布且未微滚）回落 floating，不输出负 top/bottom', () => {
  const stage = makeStage(340, 700);

  // 顶部完全离屏：rel=[-200, -100]
  const offTop = computePopoverLayout({
    stage,
    anchor: makeRect(20, -200, 300, 100),
    allowAutoScroll: false,
  });
  assert.equal(offTop.placement, 'floating');
  assert.ok(offTop.top !== null && offTop.top >= POPOVER_EDGE_PAD);
  assert.equal(offTop.bottom, null);
  assert.equal(offTop.arrowX, offTop.width / 2);
  assert.equal(offTop.autoScrollTop, null);
  assert.equal(computeBackdropCutoutPolygon(stage, makeRect(20, -200, 300, 100)), null);

  // 底部完全离屏：rel=[850, 950]
  const offBottom = computePopoverLayout({
    stage,
    anchor: makeRect(20, 850, 300, 100),
    allowAutoScroll: false,
  });
  assert.equal(offBottom.placement, 'floating');
  assert.ok(offBottom.top !== null && offBottom.top >= POPOVER_EDGE_PAD);
  assert.equal(offBottom.bottom, null);
  assert.equal(offBottom.arrowX, offBottom.width / 2);
  assert.equal(offBottom.autoScrollTop, null);
  assert.equal(computeBackdropCutoutPolygon(stage, makeRect(20, 850, 300, 100)), null);

  // 水平完全离屏：即使开启微滚也不得触发无效纵向滚动，直接回落 floating
  const offRight = computePopoverLayout({
    stage,
    anchor: makeRect(400, 290, 200, 120),
    scroll: { scrollTop: 100, maxScrollTop: 600 },
    allowAutoScroll: true,
  });
  assert.equal(offRight.placement, 'floating');
  assert.equal(offRight.autoScrollTop, null);
  assert.equal(offRight.bottom, null);
  assert.equal(computeBackdropCutoutPolygon(stage, makeRect(400, 290, 200, 120)), null);

  // 允许微滚且底部离屏可滚回舒适区时，仍优先返回预测 bottom 落位
  const scrolledBack = computePopoverLayout({
    stage,
    anchor: makeRect(20, 850, 300, 100),
    scroll: { scrollTop: 0, maxScrollTop: 1200 },
    allowAutoScroll: true,
  });
  assert.equal(scrolledBack.placement, 'bottom');
  assert.equal(scrolledBack.autoScrollTop, 838);
  assert.equal(scrolledBack.top, 122);
});

test('回归 P2：小数 HiDPI 画布与小数 maxScrollTop 严格钳制不越界', () => {
  const stage = makeStage(340.75, 699.75);
  const anchor = makeRect(300, 660, 80, 80);

  const layout = computePopoverLayout({ stage, anchor, allowAutoScroll: false });
  assert.equal(layout.sideMargin, 6);
  assert.equal(layout.left, 6);
  assert.equal(layout.width, 328.75);
  assert.ok(layout.left + layout.width <= stage.width);
  assert.ok(layout.arrowX <= layout.width - 24);

  // 小数 maxScrollTop 不得因取整突破上限（predSpaceBelow = 359.75 < 360，不误触微滚）
  const fractionalScroll = computePopoverLayout({
    stage: makeStage(340, 700),
    anchor: makeRect(20, 290, 300, 120),
    scroll: { scrollTop: 100, maxScrollTop: 189.75 },
    allowAutoScroll: true,
  });
  assert.equal(fractionalScroll.autoScrollTop, null);

  const cutout = computeBackdropCutoutPolygon(stage, anchor, 3);
  assert.ok(cutout !== null);
  assert.equal(
    cutout,
    'polygon(evenodd, 0px 0px, 340.75px 0px, 340.75px 699.75px, 0px 699.75px, 0px 0px, 297px 657px, 297px 699.75px, 340.75px 699.75px, 340.75px 657px, 297px 657px)',
  );

  // 逐点校验全部多边形坐标严格落在 [0, 340.75] × [0, 699.75] 内
  const coordPairs = [...cutout.matchAll(/(-?\d+(?:\.\d+)?)px (-?\d+(?:\.\d+)?)px/g)];
  assert.equal(coordPairs.length, 10);
  for (const [, xStr, yStr] of coordPairs) {
    const x = Number(xStr);
    const y = Number(yStr);
    assert.ok(x >= 0 && x <= stage.width, `x=${x} 越过 stage.width=${stage.width}`);
    assert.ok(y >= 0 && y <= stage.height, `y=${y} 越过 stage.height=${stage.height}`);
  }
});

test('回归 P1：340×400 矮窄画布中部锚点避免 160px 窄缝落位，直接降级 floating 获得 ~328px 充裕阅读高度', () => {
  const stage = makeStage(340, 400);
  // relTop=150, height=70 -> spaceBelow=160 (< minFallbackBottomH=220), spaceAbove=130 (< minTopFlipH=224)
  const cramped = computePopoverLayout({
    stage,
    anchor: makeRect(12, 150, 316, 70),
    scroll: { scrollTop: 0, maxScrollTop: 0 },
    allowAutoScroll: true,
  });
  assert.equal(cramped.placement, 'floating');
  assert.equal(cramped.maxHeight, 328);
  assert.equal(cramped.top, 36);
  assert.equal(cramped.bottom, null);
  assert.equal(cramped.autoScrollTop, null);

  // 同 340×400 画布顶部锚点（spaceBelow=300 >= 224）仍正常锚定 bottom
  const topAnchored = computePopoverLayout({
    stage,
    anchor: makeRect(12, 10, 316, 70),
    allowAutoScroll: false,
  });
  assert.equal(topAnchored.placement, 'bottom');
  assert.equal(topAnchored.maxHeight, 300);
});
