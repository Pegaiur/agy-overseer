// tests/integration/ui-react-history-pager.test.ts — 历史时间印记跨午夜刷新、四重守卫滚动保位与恢复失败重试 React 19 集成测试

import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardCompactCaseProjection } from '@ovsr/protocol/ui';
import type { McpAppLike, McpToolResultLike } from '@ovsr/ui';
import {
  createFakeResizeObserverController,
  createRectRegistry,
} from '../support/popover-dom-fixture.ts';
import { createReactDomTestEnv, flushReactDom, waitForDomCondition } from '../support/react-dom-env.ts';
import { makeCase, makeCaseDetail, makeRun } from '../support/ui-fixtures.ts';
import { loadReactUiRenderers } from '../support/ui-react-test-helpers.ts';

function localIso(year: number, month: number, day: number, hour: number, minute: number): string {
  return new Date(year, month - 1, day, hour, minute, 0, 0).toISOString();
}

test('历史卡头时间印记跨本地午夜自动由「今天」切换为「昨天」，且 unknownLoadedOnly 与恢复失败态诚实呈现', async () => {
  const env = createReactDomTestEnv(1200);
  const origDateNow = Date.now;
  let mockNow = new Date(2026, 11, 27, 23, 59, 59, 0).getTime();
  Date.now = () => mockNow;

  const sameDayIso = localIso(2026, 12, 27, 18, 30);
  const c1 = makeCase({
    caseId: 'case-mid-1',
    title: '跨午夜测试历史会话',
    state: 'closed',
    conversationId: 'conv-mid-1',
    updatedAt: sameDayIso,
    closedAt: sameDayIso,
  });
  const rUnk = makeRun({
    runId: 'run-unk-1',
    caseId: 'case-unk-active',
    status: 'unknown',
    releasedAt: null,
    updatedAt: sameDayIso,
  });

  let staleNext = true;
  let failRefresh = false;

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'dark', containerDimensions: { width: 1200 } };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name !== 'overseer_board_list') return { structuredContent: { ok: true, data: {} } };
      if (args['casesCursor'] === 'cur-stale') {
        staleNext = false;
        failRefresh = true;
        return {
          isError: true,
          structuredContent: {
            ok: false,
            error: { code: 'STALE_CONTROL', message: 'stale', reason: 'stale_cursor', next: 'query_status' },
          },
        };
      }
      if (failRefresh) {
        return {
          isError: true,
          structuredContent: {
            ok: false,
            error: { code: 'IPC_TIMEOUT', message: 'recovery refresh failed' },
          },
        };
      }
      return {
        structuredContent: {
          ok: true,
          data: {
            instanceId: 'sc-pager',
            runs: [rUnk],
            cases: [c1],
            nextCursor: null,
            casesNextCursor: staleNext ? 'cur-stale' : 'cur-ok',
            unresolvedUnknownCount: 1,
          },
        },
      };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });

    await waitForDomCondition(
      () => env.root.querySelector('[data-session-time]')?.collectText() === '今天 18:30',
      '初始在 23:59:59 渲染为「今天 18:30」',
    );
    assert.ok(env.root.querySelector('[data-pager-earliest]')?.collectText().includes('今天 18:30'));

    // 跨过本地 00:00 午夜触发 1s tick -> 卡头与底部节点同步刷新为「昨天 18:30」
    mockNow += 2_000;
    env.win.fireIntervals(1_000);
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-session-time]')?.collectText() === '昨天 18:30' &&
        Boolean(env.root.querySelector('[data-pager-earliest]')?.collectText().includes('昨天 18:30')),
      '跨午夜后卡头时间印记与底部节点同步刷新为「昨天 18:30」',
    );

    // 打开 unknownLoadedOnly（存在远端续页）-> 隐藏加载按钮并提示清除筛选后可加载更早历史
    env.root.querySelector('button[data-kpi="unresolved-unknown"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('.ov-list-pager')?.getAttribute('data-pager-state') === 'unknown-only' &&
        env.root.querySelector('button[data-action="load-more-history"]') === null,
      'unknownLoadedOnly 态隐藏加载按钮并切至 unknown-only',
    );
    assert.ok(
      env.root.querySelector('.ov-list-pager')?.collectText().includes('清除筛选后可加载更早历史'),
    );

    // 清除 unknownLoadedOnly 并点击加载（携带 cur-stale -> 恢复刷新失败）-> 不得误报「没有更早的记录了」
    env.root.querySelector('button[data-action="clear-unknown-loaded"]')!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('button[data-action="load-more-history"]')),
      '清除筛选后恢复加载按钮',
    );
    env.root.querySelector('button[data-action="load-more-history"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('.ov-list-pager')?.getAttribute('data-pager-state') ===
          'recovery-failed' &&
        Boolean(env.root.querySelector('button[data-action="retry-refresh-history"]')),
      'stale_cursor 恢复失败进入 recovery-failed 重试态',
    );
    assert.equal(env.root.querySelector('.ov-list-pager')?.collectText().includes('没有更早的记录了'), false);

    // 点击重试按钮恢复成功 -> 回到正常 more 态
    failRefresh = false;
    env.root.querySelector('button[data-action="retry-refresh-history"]')!.click();
    await waitForDomCondition(
      () => env.root.querySelector('.ov-list-pager')?.getAttribute('data-pager-state') === 'more',
      '点击重试刷新后恢复正常翻页态',
    );
  } finally {
    cleanup?.();
    await flushReactDom(1);
    Date.now = origDateNow;
    env.restoreGlobals();
  }
});

test('滚动锚点四重守卫：无 Popover 且未手动滚动时翻页重排保位；用户滚离或打开 Popover 时放弃抢占', async () => {
  const env = createReactDomTestEnv(420);
  const rects = createRectRegistry();
  const roCtrl = createFakeResizeObserverController();
  const restoreRo = roCtrl.installOnWindow(env.win as unknown as Record<string, unknown>);

  const itemHeights = new Map<string, number>([
    ['conv:sa-1', 120],
    ['conv:sa-2', 120],
    ['conv:sa-3', 120],
    ['conv:sa-4', 120],
  ]);
  const proto = Object.getPrototypeOf(env.root) as Record<string, unknown>;
  const savedOffsetHeight = Object.getOwnPropertyDescriptor(proto, 'offsetHeight');
  Object.defineProperty(proto, 'offsetHeight', {
    configurable: true,
    get(this: { getAttribute?(name: string): string | null }) {
      if (this.getAttribute?.('data-wf-item') === 'true') {
        return itemHeights.get(this.getAttribute('data-wf-key') ?? '') ?? 0;
      }
      return 0;
    },
  });

  const c1: BoardCompactCaseProjection = makeCase({
    caseId: 'sa-c1',
    title: '锚点会话 1',
    state: 'closed',
    conversationId: 'sa-1',
    updatedAt: '2026-12-27T10:00:00.000Z',
    closedAt: '2026-12-27T10:00:00.000Z',
  });
  const c2: BoardCompactCaseProjection = makeCase({
    caseId: 'sa-c2',
    title: '翻页新增会话 2',
    state: 'closed',
    conversationId: 'sa-2',
    updatedAt: '2026-12-26T10:00:00.000Z',
    closedAt: '2026-12-26T10:00:00.000Z',
  });
  const c3: BoardCompactCaseProjection = makeCase({
    caseId: 'sa-c3',
    title: '翻页新增会话 3',
    state: 'closed',
    conversationId: 'sa-3',
    updatedAt: '2026-12-25T10:00:00.000Z',
    closedAt: '2026-12-25T10:00:00.000Z',
  });
  const c4: BoardCompactCaseProjection = makeCase({
    caseId: 'sa-c4',
    title: '翻页新增会话 4（Popover 打开期到达）',
    state: 'closed',
    conversationId: 'sa-4',
    updatedAt: '2026-12-24T10:00:00.000Z',
    closedAt: '2026-12-24T10:00:00.000Z',
  });

  let pendingPage2: ((value: McpToolResultLike) => void) | null = null;
  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'dark', containerDimensions: { width: 420 } };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_detail') {
        return { structuredContent: { ok: true, data: makeCaseDetail(c1) } };
      }
      if (name === 'overseer_board_list') {
        if (args['casesCursor'] === 'sa-cur-2') {
          return await new Promise<McpToolResultLike>((resolve) => {
            pendingPage2 = resolve;
          });
        }
        if (args['casesCursor'] === 'sa-cur-3' || args['casesCursor'] === 'sa-cur-4') {
          return await new Promise<McpToolResultLike>((resolve) => {
            pendingPage2 = resolve;
          });
        }
        return {
          structuredContent: {
            ok: true,
            data: { instanceId: 'sc-sa', runs: [], cases: [c1], nextCursor: null, casesNextCursor: 'sa-cur-2' },
          },
        };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });

    await waitForDomCondition(
      () => {
        const lane = env.root.querySelector('[data-history-lane="conv:sa-1"]');
        const grid = env.root.querySelector('[data-history-waterfall="true"]');
        return lane !== null && grid !== null && roCtrl.isObserving(grid);
      },
      '渲染首个历史会话卡并挂接历史瀑布流 ResizeObserver',
    );

    const listEl = env.root.querySelector('[data-pane="master-list"]')!;
    const wf = env.root.querySelector('[data-history-waterfall="true"]')!;
    const lane1 = env.root.querySelector('[data-history-lane="conv:sa-1"]')!;
    wf.clientWidth = 380;
    listEl.scrollTop = 100;
    rects.setRect(listEl, { left: 0, top: 0, width: 400, height: 500 });
    rects.setRect(lane1, { left: 10, top: 40, width: 380, height: 120 });

    // 1. 正常翻页（未打开 Popover、未手动滚动）：重排后 lane1 向下偏移 +36px -> scrollTop 自动补偿至 136
    env.root.querySelector('button[data-action="load-more-history"]')!.click();
    await waitForDomCondition(() => pendingPage2 !== null, '挂起第 2 页请求');
    rects.setRect(lane1, { left: 10, top: 76, width: 380, height: 120 });
    const resolveP2 = pendingPage2!;
    pendingPage2 = null;
    resolveP2({
      structuredContent: {
        ok: true,
        data: { instanceId: 'sc-sa', runs: [], cases: [c2], nextCursor: null, casesNextCursor: 'sa-cur-3' },
      },
    });
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-history-lane="conv:sa-2"]')),
      '渲染第 2 页历史会话卡并触发瀑布流重排',
    );
    assert.equal(listEl.scrollTop, 136, '无干扰翻页重排应单次补偿锚点垂直偏移');

    // 2. 在途期间用户主动手动向上滚离（> 8px）-> 严禁拉回旧锚点
    rects.setRect(lane1, { left: 10, top: 40, width: 380, height: 120 });
    env.root.querySelector('button[data-action="load-more-history"]')!.click();
    await waitForDomCondition(() => pendingPage2 !== null, '挂起第 3 页请求');
    listEl.scrollTop = 10; // 用户手动滚回顶部
    rects.setRect(lane1, { left: 10, top: 90, width: 380, height: 120 });
    const resolveP3 = pendingPage2!;
    pendingPage2 = null;
    resolveP3({
      structuredContent: {
        ok: true,
        data: { instanceId: 'sc-sa', runs: [], cases: [c3], nextCursor: null, casesNextCursor: 'sa-cur-4' },
      },
    });
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-history-lane="conv:sa-3"]')),
      '渲染第 3 页历史会话卡',
    );
    assert.equal(listEl.scrollTop, 10, '用户主动滚动后绝不抢占滚口拉回底部');

    // 3. 在途期间打开 AnchoredDetailPopover（selected !== null）-> 立即清除锚点并放弃滚动恢复
    listEl.scrollTop = 100;
    rects.setRect(lane1, { left: 10, top: 40, width: 380, height: 120 });
    env.root.querySelector('button[data-action="load-more-history"]')!.click();
    await waitForDomCondition(() => pendingPage2 !== null, '挂起第 4 页请求');
    env.root.querySelector('article[data-case-id="sa-c1"]')!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-popover-shell="true"]')),
      '翻页在途打开 AnchoredDetailPopover',
    );
    const scrollWhilePopoverOpen = listEl.scrollTop;
    rects.setRect(lane1, { left: 10, top: 100, width: 380, height: 120 });
    const resolveP4 = pendingPage2!;
    pendingPage2 = null;
    resolveP4({
      structuredContent: {
        ok: true,
        data: { instanceId: 'sc-sa', runs: [], cases: [c4], nextCursor: null, casesNextCursor: null },
      },
    });
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-history-lane="conv:sa-4"]')),
      '渲染第 4 页历史会话卡',
    );
    assert.equal(
      listEl.scrollTop,
      scrollWhilePopoverOpen,
      'Popover 打开期间翻页重排绝不覆盖滚口位置',
    );
  } finally {
    cleanup?.();
    await flushReactDom(1);
    if (savedOffsetHeight) Object.defineProperty(proto, 'offsetHeight', savedOffsetHeight);
    else delete proto['offsetHeight'];
    rects.restore();
    restoreRo();
    env.restoreGlobals();
  }
});
