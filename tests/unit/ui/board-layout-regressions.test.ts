// tests/unit/ui/board-layout-regressions.test.ts — 看板响应式双栏、窄屏原地内联详情与视口宽度探测回归（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardCaseDetailProjection, BoardCompactCaseProjection, BoardRunProjection } from '@ovsr/protocol/ui';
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
              projectRoot: 'C:/work/sample-repo',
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

  // 4. 窗口 innerWidth 非零且保持不变（700px），根容器跨 920px 断点仍由 ResizeObserver 驱动切换
  {
    const observerRef: { cb: (() => void) | null } = { cb: null };
    let disconnected = false;

    class FakeResizeObserver implements UiResizeObserverLike {
      constructor(cb: () => void) {
        observerRef.cb = cb;
      }
      observe(): void {}
      disconnect(): void {
        disconnected = true;
      }
    }

    const doc = new MemDocument();
    const win = new MemWindow(700) as MemWindow & {
      ResizeObserver?: new (cb: () => void) => UiResizeObserverLike;
    };
    win.ResizeObserver = FakeResizeObserver;
    const root = doc.createElement('main') as MemElement & { clientWidth?: number };
    root.setAttribute('id', 'overseer-root');
    root.clientWidth = 700;

    const app = makeApp([]);
    const cleanup = await mountBoard({ app, root, doc, win });
    try {
      const boardEl = findAll(root, (el) => el.getAttribute('class') === 'ov-board')[0]!;
      assert.equal(boardEl.getAttribute('data-layout'), 'narrow');

      root.clientWidth = 1100;
      observerRef.cb?.();
      assert.equal(boardEl.getAttribute('data-layout'), 'wide');

      // 仅切换宿主主题时，仍按容器实际宽度保持双栏，不得闪回单列
      app.onhostcontextchanged?.({ theme: 'dark' });
      assert.equal(boardEl.getAttribute('data-layout'), 'wide');

      root.clientWidth = 700;
      observerRef.cb?.();
      assert.equal(boardEl.getAttribute('data-layout'), 'narrow');
    } finally {
      cleanup();
    }
    assert.equal(disconnected, true);
  }
});

test('窄屏委托视图点击关联 Run 时详情继续锚定在来源 Case 卡片正下方，不回落整页底部', async () => {
  const ts1 = '2026-12-24T05:02:00.000Z';
  const ts2 = '2026-12-24T05:01:00.000Z';
  const makeCase = (caseId: string, updatedAt: string): BoardCompactCaseProjection => ({
    caseId,
    template: 'review_loop',
    projectId: 'agy-overseer-next',
    projectRoot: 'C:/work/sample-repo',
    title: caseId,
    state: 'waiting',
    reason: 'ask_human',
    revision: 1,
    segment: 1,
    waitId: `${caseId}.s1`,
    remainingRuns: 2,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: { class: 'needs_ruling', reason: 'ask_human' },
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: updatedAt,
    updatedAt,
    closedAt: null,
  });

  const c1 = makeCase('case-anchor-1', ts1);
  const c2 = makeCase('case-anchor-2', ts2);
  const embeddedRun = makeRun('run-embed-1', 'case-anchor-1', ts1);
  const c1Detail: BoardCaseDetailProjection = {
    id: c1.caseId,
    ...c1,
    brief: 'anchor test',
    actorSubject: null,
    config: {},
    members: [],
    returnHolds: {},
    currentV: 1,
    currentQ: 0,
    posts: [],
    runs: [
      {
        id: 'run-embed-1',
        runId: 'run-embed-1',
        caseId: 'case-anchor-1',
        segment: 1,
        triggerPostId: null,
        memberId: 'm1',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        status: 'completed',
        reason: null,
        sendState: 'bound',
        activityText: '执行完成',
        isUnresolvedUnknown: false,
        canStop: false,
        createdAt: ts1,
        startedAt: ts1,
        updatedAt: ts1,
        endedAt: ts1,
        releasedAt: ts1,
      },
    ],
    workspaces: [],
  };

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              asOf: ts1,
              runs: [],
              cases: [c1, c2],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        if (args['caseId'] === 'case-anchor-1') {
          return { structuredContent: { ok: true, data: c1Detail } };
        }
        if (args['runId'] === 'run-embed-1') {
          return {
            structuredContent: {
              ok: true,
              data: {
                ...embeddedRun,
                projectRoot: 'C:/work/sample-repo',
                caseState: 'waiting',
                workspace: null,
              },
            },
          };
        }
      }
      throw new Error(`unexpected tool: ${name}`);
    },
  };

  const doc = new MemDocument();
  const win = new MemWindow(700);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');
  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    // 切到委托视图（仅展示 Case 卡片）
    findAll(root, (el) => el.getAttribute('data-view-mode') === 'cases')[0]!.click();
    await new Promise((r) => setTimeout(r, 10));

    // 展开第一张 Case 卡片
    findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-case' && el.getAttribute('data-case-id') === 'case-anchor-1',
    )[0]!.click();
    await new Promise((r) => setTimeout(r, 10));

    // 点击卡片内的关联 Run
    findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-embedded-run' && el.getAttribute('data-run-id') === 'run-embed-1',
    )[0]!.click();
    await new Promise((r) => setTimeout(r, 10));

    const detailPane = findAll(root, (el) => el.getAttribute('class') === 'ov-detail-pane')[0]!;
    assert.equal(detailPane.childNodes.length, 0);
    assert.equal(detailPane.getAttribute('data-fallback'), null);

    const activeList = findAll(root, (el) => el.getAttribute('class') === 'ov-card-list')[0]!;
    const children = activeList.childNodes as MemElement[];
    assert.equal(children[0]!.getAttribute('data-case-id'), 'case-anchor-1');
    assert.equal(children[1]!.getAttribute('class'), 'ov-inline-detail');
    assert.equal(children[1]!.getAttribute('data-inline-for'), 'run:run-embed-1');
    assert.equal(children[1]!.getAttribute('data-inline-anchor'), 'case:case-anchor-1');
    assert.equal(children[2]!.getAttribute('data-case-id'), 'case-anchor-2');
    assert.equal(
      findAll(children[1]!, (el) => el.getAttribute('data-detail-run-id') === 'run-embed-1').length,
      1,
    );

    // 点击「返回所属协作」回到 Case 详情，仍原地锚定在 case-anchor-1 正下方
    findAll(children[1]!, (el) => el.getAttribute('data-action') === 'back-to-case')[0]!.click();
    await new Promise((r) => setTimeout(r, 10));
    const backInline = findAll(root, (el) => el.getAttribute('data-inline-for') === 'case:case-anchor-1');
    assert.equal(backInline.length, 1);
  } finally {
    cleanup();
  }
});

test('窄屏混合视图从活跃 Case 点击位于历史泳道的关联 Run 时保留来源 Case 锚点，直接点 Run 卡片则展开在 Run 下方', async () => {
  const ts1 = '2026-12-24T05:02:00.000Z';
  const c1: BoardCompactCaseProjection = {
    caseId: 'case-mixed-1',
    template: 'review_loop',
    projectId: 'agy-overseer-next',
    projectRoot: 'C:/work/sample-repo',
    title: 'case-mixed-1',
    state: 'waiting',
    reason: 'ask_human',
    revision: 1,
    segment: 1,
    waitId: 'case-mixed-1.s1',
    remainingRuns: 2,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: { class: 'needs_ruling', reason: 'ask_human' },
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: ts1,
    updatedAt: ts1,
    closedAt: null,
  };
  const historyRun = makeRun('run-hist-1', 'case-mixed-1', ts1);
  const c1Detail: BoardCaseDetailProjection = {
    id: c1.caseId,
    ...c1,
    brief: 'mixed anchor test',
    actorSubject: null,
    config: {},
    members: [],
    returnHolds: {},
    currentV: 1,
    currentQ: 0,
    posts: [],
    runs: [
      {
        id: 'run-hist-1',
        runId: 'run-hist-1',
        caseId: 'case-mixed-1',
        segment: 1,
        triggerPostId: null,
        memberId: 'm1',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        status: 'completed',
        reason: null,
        sendState: 'bound',
        activityText: '执行完成',
        isUnresolvedUnknown: false,
        canStop: false,
        createdAt: ts1,
        startedAt: ts1,
        updatedAt: ts1,
        endedAt: ts1,
        releasedAt: ts1,
      },
    ],
    workspaces: [],
  };

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              asOf: ts1,
              runs: [historyRun],
              cases: [c1],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        if (args['caseId'] === 'case-mixed-1') {
          return { structuredContent: { ok: true, data: c1Detail } };
        }
        if (args['runId'] === 'run-hist-1') {
          return {
            structuredContent: {
              ok: true,
              data: { ...historyRun, projectRoot: 'C:/work/sample-repo', caseState: 'waiting', workspace: null },
            },
          };
        }
      }
      throw new Error(`unexpected tool: ${name}`);
    },
  };

  const doc = new MemDocument();
  const win = new MemWindow(700);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');
  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    // 默认混合视图：活跃泳道有 case-mixed-1，历史泳道有 run-hist-1
    findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-case' && el.getAttribute('data-case-id') === 'case-mixed-1',
    )[0]!.click();
    await new Promise((r) => setTimeout(r, 10));

    // 从活跃 Case 详情内点关联 Run，详情仍锚定在活跃 Case 卡片下方，并附返回按钮
    findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-embedded-run' && el.getAttribute('data-run-id') === 'run-hist-1',
    )[0]!.click();
    await new Promise((r) => setTimeout(r, 10));

    const lists = findAll(root, (el) => el.getAttribute('class') === 'ov-card-list');
    const activeChildren = lists[0]!.childNodes as MemElement[];
    assert.equal(activeChildren[0]!.getAttribute('data-case-id'), 'case-mixed-1');
    assert.equal(activeChildren[1]!.getAttribute('data-inline-for'), 'run:run-hist-1');
    assert.equal(activeChildren[1]!.getAttribute('data-inline-anchor'), 'case:case-mixed-1');
    assert.equal(
      findAll(activeChildren[1]!, (el) => el.getAttribute('data-action') === 'back-to-case').length,
      1,
    );

    // 直接点击历史泳道的 Run 卡片，则锚定到历史 Run 卡片自身下方（无返回协作锚点）
    findAll(
      lists[1]!,
      (el) => el.getAttribute('data-action') === 'select-run' && el.getAttribute('data-run-id') === 'run-hist-1',
    )[0]!.click();
    await new Promise((r) => setTimeout(r, 10));

    const updatedLists = findAll(root, (el) => el.getAttribute('class') === 'ov-card-list');
    const histChildren = updatedLists[1]!.childNodes as MemElement[];
    assert.equal(histChildren[0]!.getAttribute('data-run-id'), 'run-hist-1');
    assert.equal(histChildren[1]!.getAttribute('data-inline-for'), 'run:run-hist-1');
    assert.equal(histChildren[1]!.getAttribute('data-inline-anchor'), null);
  } finally {
    cleanup();
  }
});

test('Run 详情正确渲染嵌套 result.warnings/toolEvents/evidence，盲审隐藏态严格零渲染', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1200);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

  const visibleRun: BoardRunProjection = {
    ...makeRun('run-nested-vis', 'case-nested-1', '2026-12-24T06:00:00.000Z'),
    execution: { warnings: ['exec_warn_dup', 'exec_warn_only'] },
    result: {
      warnings: ['result_warn_1', 'exec_warn_dup'],
      toolEvents: [{ title: 'read_file', status: 'ok' }],
      evidence: [{ kind: 'after', label: 'screenshot-after.png' }],
    },
  };
  const blindRun: BoardRunProjection = {
    ...visibleRun,
    id: 'run-nested-blind',
    runId: 'run-nested-blind',
    hidden: true,
    blindPending: true,
  };

  const app = makeApp([visibleRun, blindRun]);
  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    // 1) 公开 Run 渲染 warnings（去重）、toolEvents 与 evidence 三区块
    findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-run' && el.getAttribute('data-run-id') === 'run-nested-vis',
    )[0]!.click();
    await new Promise((r) => setTimeout(r, 15));

    const textOf = (el: MemElement): string =>
      (el.textContent ?? '') +
      el.childNodes.map((c) => (c instanceof MemElement ? textOf(c) : (c.textContent ?? ''))).join(' ');

    const warnSec = findAll(root, (el) => el.getAttribute('data-section') === 'warnings');
    const toolSec = findAll(root, (el) => el.getAttribute('data-section') === 'tool-events');
    const evSec = findAll(root, (el) => el.getAttribute('data-section') === 'evidence');
    assert.equal(warnSec.length, 1);
    assert.match(textOf(warnSec[0]!), /告警（3）/);
    assert.equal(toolSec.length, 1);
    assert.match(textOf(toolSec[0]!), /read_file \[ok\]/);
    assert.equal(evSec.length, 1);
    assert.match(textOf(evSec[0]!), /after: screenshot-after\.png/);

    // 2) 盲审隐藏 Run 绝不渲染任何 warnings / toolEvents / evidence 区块
    findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-run' && el.getAttribute('data-run-id') === 'run-nested-blind',
    )[0]!.click();
    await new Promise((r) => setTimeout(r, 15));

    assert.equal(findAll(root, (el) => el.getAttribute('data-section') === 'warnings').length, 0);
    assert.equal(findAll(root, (el) => el.getAttribute('data-section') === 'tool-events').length, 0);
    assert.equal(findAll(root, (el) => el.getAttribute('data-section') === 'evidence').length, 0);
  } finally {
    cleanup();
  }
});
