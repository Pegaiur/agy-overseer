// tests/unit/ui/waterfall-layout.test.ts — 单列宽等宽瀑布流纯几何引擎单测（零 DOM / 零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  WATERFALL_COL_GAP,
  WATERFALL_ROW_GAP,
  canReuseWaterfallColumns,
  computeWaterfallColumns,
  computeWaterfallLayout,
  getPinnedFirstKey,
  resolveWaterfallPreferredCols,
} from '../../../packages/ui/src/waterfall-layout.ts';

test('computeWaterfallColumns 按 300px 最小列宽与 9px 列缝在典型断点输出 1/2/3/4 列', () => {
  assert.equal(computeWaterfallColumns(383).cols, 1);
  assert.equal(computeWaterfallColumns(383).colWidth, 383);

  const c2 = computeWaterfallColumns(743);
  assert.equal(c2.cols, 2);
  assert.equal(c2.colWidth, (743 - WATERFALL_COL_GAP) / 2);

  const c3 = computeWaterfallColumns(1163);
  assert.equal(c3.cols, 3);
  assert.equal(c3.colWidth, (1163 - WATERFALL_COL_GAP * 2) / 3);

  const c4 = computeWaterfallColumns(1400);
  assert.equal(c4.cols, 4);
  assert.equal(c4.colWidth, (1400 - WATERFALL_COL_GAP * 3) / 4);
});

test('computeWaterfallLayout 强锚定本会话 Col 0，其余单列宽卡片按最矮列与 8px 偏左容差无重叠密铺', () => {
  const layout = computeWaterfallLayout(1163, [
    { key: 'conv:curr', height: 260, pinFirstColumn: true },
    { key: 'conv:ovsr-a', height: 140 },
    { key: 'conv:ovsr-b', height: 145 },
    { key: 'conv:ovsr-c', height: 120 },
    { key: 'unknown', height: 110 },
  ]);

  assert.equal(layout.cols, 3);
  assert.equal(layout.placements.length, 5);

  const byKey = new Map(layout.placements.map((p) => [p.key, p]));
  const curr = byKey.get('conv:curr')!;
  const a = byKey.get('conv:ovsr-a')!;
  const b = byKey.get('conv:ovsr-b')!;
  const c = byKey.get('conv:ovsr-c')!;
  const unk = byKey.get('unknown')!;

  assert.equal(curr.col, 0);
  assert.equal(curr.x, 0);
  assert.equal(curr.y, 0);

  // 首排三列从左到右占满 Col 0 / 1 / 2
  assert.equal(a.col, 1);
  assert.equal(a.y, 0);
  assert.equal(b.col, 2);
  assert.equal(b.y, 0);

  // 第 4 张卡落入最矮的 Col 1（140 < 145 且在 8px 容差内仍偏左选 Col 1），第 5 张落入 Col 2
  assert.equal(c.col, 1);
  assert.equal(c.y, 140 + WATERFALL_ROW_GAP);
  assert.equal(unk.col, 2);
  assert.equal(unk.y, 145 + WATERFALL_ROW_GAP);

  // 总高度等于最高列底边且扣除末尾 rowGap
  const expectedTotal = Math.max(
    260,
    140 + WATERFALL_ROW_GAP + 120,
    145 + WATERFALL_ROW_GAP + 110,
  );
  assert.equal(layout.totalHeight, expectedTotal);

  // 验证同列任意两卡严格无重叠
  for (let i = 0; i < layout.placements.length; i += 1) {
    for (let j = i + 1; j < layout.placements.length; j += 1) {
      const p1 = layout.placements[i]!;
      const p2 = layout.placements[j]!;
      if (p1.col !== p2.col) continue;
      assert.ok(p1.y + p1.height <= p2.y || p2.y + p2.height <= p1.y, '同列卡片绝不可重叠');
    }
  }
});

test('轮询微调保稳：高度变化 <= 48px 保持原列归属不跳列；展开大增高 > 48px 或切列数触发重排', () => {
  const initialItems = [
    { key: 'conv:curr', height: 220, pinFirstColumn: true },
    { key: 'conv:a', height: 150 },
    { key: 'conv:b', height: 150 },
    { key: 'conv:c', height: 120 },
  ];
  const l0 = computeWaterfallLayout(1163, initialItems);
  const prevCols = new Map(l0.placements.map((p) => [p.key, p.col]));
  const prevHeights = new Map(l0.placements.map((p) => [p.key, p.height]));

  // 模拟 3s 轮询文本小幅增高（+24px <= 48px）：保持原列不跨列跳动
  const polledItems = [
    { key: 'conv:curr', height: 220, pinFirstColumn: true },
    { key: 'conv:a', height: 174 },
    { key: 'conv:b', height: 150 },
    { key: 'conv:c', height: 120 },
  ];
  assert.equal(canReuseWaterfallColumns(3, 3, prevHeights, polledItems), true);
  const l1 = computeWaterfallLayout(1163, polledItems, { preferredCols: prevCols });
  assert.deepEqual(
    l1.placements.map((p) => [p.key, p.col]),
    l0.placements.map((p) => [p.key, p.col]),
  );

  // 模拟用户展开 11 条历史卡（+320px > 48px）：允许重排至更矮列以消除长列空洞
  const expandedItems = [
    { key: 'conv:curr', height: 220, pinFirstColumn: true },
    { key: 'conv:a', height: 470 },
    { key: 'conv:b', height: 150 },
    { key: 'conv:c', height: 120 },
  ];
  assert.equal(canReuseWaterfallColumns(3, 3, prevHeights, expandedItems), false);
  const l2 = computeWaterfallLayout(1163, expandedItems);
  assert.equal(l2.placements.find((p) => p.key === 'conv:c')?.col, 2);

  // 列数变化或新增条目时也不可复用旧列
  assert.equal(canReuseWaterfallColumns(3, 2, prevHeights, polledItems), false);
  assert.equal(
    canReuseWaterfallColumns(3, 3, prevHeights, [...polledItems, { key: 'conv:d', height: 100 }]),
    false,
  );
});

test('偏左容差严格基于全局最矮列计算：[112, 105, 100] 在 8px 容差下命中 Col 1', () => {
  const layout = computeWaterfallLayout(1163, [
    { key: 'c0', height: 112 },
    { key: 'c1', height: 105 },
    { key: 'c2', height: 100 },
    { key: 'c3', height: 80 },
  ]);
  assert.equal(layout.cols, 3);
  assert.equal(layout.placements.find((p) => p.key === 'c3')?.col, 1);
});

test('切换本会话强锚定身份时强制重新密铺，绝不导致第 1 列空置', () => {
  const firstItems = [
    { key: 'conv:a', height: 200, pinFirstColumn: true },
    { key: 'conv:b', height: 200 },
  ];
  const l0 = computeWaterfallLayout(743, firstItems);
  assert.deepEqual(
    l0.placements.map((p) => [p.key, p.col]),
    [
      ['conv:a', 0],
      ['conv:b', 1],
    ],
  );
  const cache = {
    cols: l0.cols,
    pinnedFirstKey: getPinnedFirstKey(firstItems),
    colByKey: new Map(l0.placements.map((p) => [p.key, p.col])),
    heightByKey: new Map(l0.placements.map((p) => [p.key, p.height])),
  };

  // 本会话从 A 切换至 B，条目集与高度均不变
  const swappedItems = [
    { key: 'conv:b', height: 200, pinFirstColumn: true },
    { key: 'conv:a', height: 200 },
  ];
  assert.equal(
    canReuseWaterfallColumns(2, 2, cache.heightByKey, swappedItems, undefined, cache.pinnedFirstKey),
    false,
  );
  const preferred = resolveWaterfallPreferredCols(cache, 2, swappedItems);
  assert.equal(preferred, null);
  const l1 = computeWaterfallLayout(743, swappedItems, { preferredCols: preferred });
  assert.deepEqual(
    l1.placements.map((p) => [p.key, p.col]),
    [
      ['conv:b', 0],
      ['conv:a', 1],
    ],
  );
});

test('连续两次重排回归：轮询微调保列后原地展开单张历史卡，操作卡自身不跳列且后续卡片自由密铺', () => {
  const items0 = [
    { key: 'conv:a', height: 300 },
    { key: 'conv:b', height: 300 },
    { key: 'conv:c', height: 300 },
    { key: 'conv:d', height: 200 },
  ];
  const l0 = computeWaterfallLayout(743, items0);
  assert.deepEqual(
    l0.placements.map((p) => [p.key, p.col]),
    [
      ['conv:a', 0],
      ['conv:b', 1],
      ['conv:c', 0],
      ['conv:d', 1],
    ],
  );
  const cache0 = {
    cols: l0.cols,
    pinnedFirstKey: getPinnedFirstKey(items0),
    colByKey: new Map(l0.placements.map((p) => [p.key, p.col])),
    heightByKey: new Map(l0.placements.map((p) => [p.key, p.height])),
  };

  // 第 1 次重排：A 轮询增高 +24px（<= 48px），全部列归属保持不变
  const items1 = [
    { key: 'conv:a', height: 324 },
    { key: 'conv:b', height: 300 },
    { key: 'conv:c', height: 300 },
    { key: 'conv:d', height: 200 },
  ];
  const pref1 = resolveWaterfallPreferredCols(cache0, 2, items1);
  assert.ok(pref1 !== null);
  const l1 = computeWaterfallLayout(743, items1, { preferredCols: pref1 });
  assert.equal(l1.placements.find((p) => p.key === 'conv:c')?.col, 0);
  assert.equal(l1.placements.find((p) => p.key === 'conv:c')?.y, 324 + WATERFALL_ROW_GAP);

  const cache1 = {
    cols: l1.cols,
    pinnedFirstKey: getPinnedFirstKey(items1),
    colByKey: new Map(l1.placements.map((p) => [p.key, p.col])),
    heightByKey: new Map(l1.placements.map((p) => [p.key, p.height])),
  };

  // 第 2 次重排：用户展开 C（+120px > 48px），C 必须原地留在 Col 0 且 y 不跳动，后续 D 自由排布至 Col 1
  const items2 = [
    { key: 'conv:a', height: 324 },
    { key: 'conv:b', height: 300 },
    { key: 'conv:c', height: 420 },
    { key: 'conv:d', height: 200 },
  ];
  const pref2 = resolveWaterfallPreferredCols(cache1, 2, items2);
  assert.ok(pref2 !== null);
  assert.equal(pref2.get('conv:c'), 0);
  assert.equal(pref2.has('conv:d'), false, '操作卡之后的卡片应释放重排以消除列空洞');
  const l2 = computeWaterfallLayout(743, items2, { preferredCols: pref2 });
  const cAfter = l2.placements.find((p) => p.key === 'conv:c')!;
  const dAfter = l2.placements.find((p) => p.key === 'conv:d')!;
  assert.equal(cAfter.col, 0);
  assert.equal(cAfter.y, 324 + WATERFALL_ROW_GAP);
  assert.equal(dAfter.col, 1);
  assert.equal(dAfter.y, 300 + WATERFALL_ROW_GAP);
});
