// tests/unit/ui/board-layout-regressions.test.ts — 看板响应式双栏、窄屏原地内联详情与视口宽度探测回归（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardRunProjection } from '@ovsr/protocol/ui';
import {
  mountBoard,
  type HostContextLike,
  type McpAppLike,
  type McpToolResultLike,
  type UiElementLike,
  type UiResizeObserverLike,
} from '@ovsr/ui';
import { MemDocument, MemElement, MemWindow, findAll } from '../../support/mem-dom.ts';

function makeRun(runId: string, caseId: string, updatedAt: string): BoardRunProjection {
  return {
    id: runId,
    runId,
    caseId,
    segment: 1,
    triggerPostId: null,
    memberId: 'm1',
    workspaceId: 'ws-1',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    instanceId: 'sc-1',
    input: {},
    execution: {},
    binding: {},
    sessionKey: null,
    memoryKey: null,
    turnId: null,
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: '执行完成',
    result: null,
    createdAt: updatedAt,
    startedAt: updatedAt,
    updatedAt,
    endedAt: updatedAt,
    releasedAt: updatedAt,
    projectId: 'agy-overseer-next',
    conversationId: 'conv-1',
    canStop: false,
    hasScene: false,
    canOpenScene: false,
    preview: 'done',
    reportPreview: null,
    reportTruncated: false,
    hasReport: false,
    hasDiff: false,
    reportBytes: 0,
    diffBytes: 0,
    reportPath: null,
    diffPath: null,
    beforeCount: 0,
    afterCount: 0,
  };
}

function makeApp(
  runs: readonly BoardRunProjection[],
  hostCtx?: HostContextLike,
): McpAppLike {
  return {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return hostCtx;
    },
    async callServerTool({ name, arguments: args }): Promise<McpToolResultLike> {
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              asOf: '2026-12-24T05:00:00.000Z',
              runs,
              cases: [],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        const runId = (args as Record<string, unknown>)['runId'] as string;
        const hit = runs.find((r) => r.runId === runId) ?? makeRun(runId, 'case-embed', '2026-12-24T05:00:00.000Z');
        return {
          structuredContent: {
            ok: true,
            data: {
              ...hit,
              projectRoot: 'W:/dev/repos/agy-overseer-next',
              caseState: 'closed',
              workspace: null,
            },
          },
        };
      }
      throw new Error(`unexpected tool: ${name}`);
    },
  };
}

test('窄屏下选中卡片原地内联详情，切宽屏自动回到右侧固定详情栏', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(760);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

  const r1 = makeRun('run-1', 'case-1', '2026-12-24T05:02:00.000Z');
  const r2 = makeRun('run-2', 'case-2', '2026-12-24T05:01:00.000Z');
  const cleanup = await mountBoard({ app: makeApp([r1, r2]), root, doc, win });

  try {
    const boardEl = findAll(root, (el) => el.getAttribute('class') === 'ov-board')[0]!;
    const detailPane = findAll(root, (el) => el.getAttribute('class') === 'ov-detail-pane')[0]!;
    assert.equal(boardEl.getAttribute('data-layout'), 'narrow');
    assert.equal(detailPane.childNodes.length, 0);

    // 点击第 1 张卡片 -> .ov-inline-detail 紧邻在 run-1 卡片正下方
    const btn1 = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-run' && el.getAttribute('data-run-id') === 'run-1',
    )[0]!;
    btn1.click();
    await new Promise((r) => setTimeout(r, 10));

    let cardList = findAll(root, (el) => el.getAttribute('class') === 'ov-card-list')[1]!;
    let children = cardList.childNodes as MemElement[];
    assert.equal(children[0]!.getAttribute('data-run-id'), 'run-1');
    assert.equal(children[1]!.getAttribute('class'), 'ov-inline-detail');
    assert.equal(children[1]!.getAttribute('data-inline-for'), 'run:run-1');
    assert.equal(children[2]!.getAttribute('data-run-id'), 'run-2');
    assert.equal(detailPane.childNodes.length, 0);
    assert.equal(detailPane.getAttribute('data-fallback'), null);

    // 点击第 2 张卡片 -> 原地内联详情移动到 run-2 正下方
    const btn2 = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-run' && el.getAttribute('data-run-id') === 'run-2',
    )[0]!;
    btn2.click();
    await new Promise((r) => setTimeout(r, 10));

    cardList = findAll(root, (el) => el.getAttribute('class') === 'ov-card-list')[1]!;
    children = cardList.childNodes as MemElement[];
    assert.equal(children[0]!.getAttribute('data-run-id'), 'run-1');
    assert.equal(children[1]!.getAttribute('data-run-id'), 'run-2');
    assert.equal(children[2]!.getAttribute('class'), 'ov-inline-detail');
    assert.equal(children[2]!.getAttribute('data-inline-for'), 'run:run-2');

    // 切宽屏 -> 详情回到右侧固定 .ov-detail-pane，列表移除 .ov-inline-detail
    win.dispatchResize(1100);
    assert.equal(boardEl.getAttribute('data-layout'), 'wide');
    assert.equal(findAll(root, (el) => el.getAttribute('class') === 'ov-inline-detail').length, 0);
    assert.equal(
      findAll(detailPane, (el) => el.getAttribute('data-detail-run-id') === 'run-2').length,
      1,
    );

    // 再切回窄屏 -> 详情重新回到 run-2 卡片正下方
    win.dispatchResize(700);
    assert.equal(boardEl.getAttribute('data-layout'), 'narrow');
    assert.equal(detailPane.childNodes.length, 0);
    assert.equal(
      findAll(root, (el) => el.getAttribute('data-inline-for') === 'run:run-2').length,
      1,
    );
  } finally {
    cleanup();
  }
});

test('首帧 innerWidth=0 回退 root/documentElement/containerDimensions，ResizeObserver 跨断点重排并在 cleanup 断开', async () => {
  // 1. win.innerWidth === 0 时回退 root.clientWidth
  {
    const doc = new MemDocument();
    const win = new MemWindow(0);
    const root = doc.createElement('main') as MemElement & { clientWidth?: number };
    root.setAttribute('id', 'overseer-root');
    root.clientWidth = 1080;

    const cleanup = await mountBoard({ app: makeApp([]), root, doc, win });
    try {
      const boardEl = findAll(root, (el) => el.getAttribute('class') === 'ov-board')[0]!;
      assert.equal(boardEl.getAttribute('data-layout'), 'wide');
    } finally {
      cleanup();
    }
  }

  // 2. win.innerWidth === 0 且 root.clientWidth === 0 时回退 documentElement.clientWidth
  {
    const doc = new MemDocument();
    (doc.documentElement as MemElement & { clientWidth?: number }).clientWidth = 1024;
    const win = new MemWindow(0);
    const root = doc.createElement('main') as MemElement & { clientWidth?: number };
    root.setAttribute('id', 'overseer-root');
    root.clientWidth = 0;

    const cleanup = await mountBoard({ app: makeApp([]), root, doc, win });
    try {
      const boardEl = findAll(root, (el) => el.getAttribute('class') === 'ov-board')[0]!;
      assert.equal(boardEl.getAttribute('data-layout'), 'wide');
    } finally {
      cleanup();
    }
  }

  // 3. 三者均为 0 时回退 hostCtx.containerDimensions.width；ResizeObserver 跨断点触发且 cleanup 断开
  {
    const observerRef: { cb: (() => void) | null } = { cb: null };
    let observedTarget: UiElementLike | null = null;
    let disconnected = false;

    class FakeResizeObserver implements UiResizeObserverLike {
      constructor(cb: () => void) {
        observerRef.cb = cb;
      }
      observe(target: UiElementLike): void {
        observedTarget = target;
      }
      disconnect(): void {
        disconnected = true;
      }
    }

    const doc = new MemDocument();
    const win = new MemWindow(0) as MemWindow & {
      ResizeObserver?: new (cb: () => void) => UiResizeObserverLike;
    };
    win.ResizeObserver = FakeResizeObserver;
    const root = doc.createElement('main') as MemElement & { clientWidth?: number };
    root.setAttribute('id', 'overseer-root');
    root.clientWidth = 0;

    const cleanup = await mountBoard({
      app: makeApp([], { containerDimensions: { width: 1200 } }),
      root,
      doc,
      win,
    });

    const boardEl = findAll(root, (el) => el.getAttribute('class') === 'ov-board')[0]!;
    assert.equal(boardEl.getAttribute('data-layout'), 'wide');
    assert.equal(observedTarget, root);

    // 容器缩小至 640px，不触发 window.resize，仅触发 ResizeObserver
    root.clientWidth = 640;
    observerRef.cb?.();
    assert.equal(boardEl.getAttribute('data-layout'), 'narrow');

    // 容器放大至 960px，重新切回宽屏
    root.clientWidth = 960;
    observerRef.cb?.();
    assert.equal(boardEl.getAttribute('data-layout'), 'wide');

    cleanup();
    assert.equal(disconnected, true);

    // cleanup 后即使触发 ResizeObserver 也不再切换
    root.clientWidth = 500;
    observerRef.cb?.();
    assert.equal(boardEl.getAttribute('data-layout'), 'wide');
  }
});
