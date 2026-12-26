// tests/unit/ui/board-layout-regressions.test.ts — 双形态响应式（窄栏 <920px 推入式 Drill-down / 宽屏 >=920px 双栏主从）、originCaseTab 返回恢复、视口宽度回退与 ResizeObserver 回归（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import {
  attachBoardLifecycle,
  createBoardController,
  createInitialBoardState,
  type HostContextLike,
  type McpAppLike,
  type McpToolResultLike,
  type UiElementLike,
  type UiResizeObserverLike,
} from '@ovsr/ui';
import { isRunBlindHiddenWithDetail } from '../../../packages/ui/src/blind-visibility.ts';
import { collectRunWarnings } from '../../../packages/ui/src/formatters.ts';
import { MemDocument, MemElement, MemWindow } from '../../support/mem-dom.ts';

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

function makeApp(runs: readonly BoardRunProjection[], hostCtx?: HostContextLike): McpAppLike {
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
        const hit =
          runs.find((r) => r.runId === runId) ??
          makeRun(runId, 'case-embed', '2026-12-24T05:00:00.000Z');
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

async function mountLifecycle(
  app: McpAppLike,
  doc: MemDocument,
  win: MemWindow,
  root: MemElement,
) {
  const state = createInitialBoardState();
  let disposed = false;
  const controller = createBoardController({
    app,
    state,
    onRender: () => {},
    isDisposed: () => disposed,
  });
  const cleanup = await attachBoardLifecycle({
    env: { app, doc, win, root },
    state,
    controller,
    isDisposed: () => disposed,
    markDisposed: () => {
      disposed = true;
    },
  });
  return { state, controller, cleanup };
}

test('窄栏 <920px 推入式 Drill-down 详情，切宽屏 >=920px 自动切双栏主从并保持选中态', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(760);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

  const r1 = makeRun('run-1', 'case-1', '2026-12-24T05:02:00.000Z');
  const r2 = makeRun('run-2', 'case-2', '2026-12-24T05:01:00.000Z');
  const { controller, cleanup } = await mountLifecycle(makeApp([r1, r2]), doc, win, root);

  try {
    assert.equal(controller.getSnapshot().isWideLayout, false);
    assert.equal(controller.getSnapshot().narrowDetailOpen, false);
    assert.equal(controller.getSnapshot().selected, null);

    // 窄栏选中第 1 张卡片 -> 推入 Drill-down 详情视图
    await controller.selectRun('run-1');
    assert.deepEqual(controller.getSnapshot().selected, { kind: 'run', id: 'run-1' });
    assert.equal(controller.getSnapshot().narrowDetailOpen, true);
    assert.equal(controller.getSnapshot().activeRunTab, 'overview');
    assert.equal(controller.getSnapshot().runDetails['run-1']?.runId, 'run-1');

    // 切换第 2 张卡片 -> 更新选中目标并保持 Drill-down 展开
    controller.setRunTab('diff');
    await controller.selectRun('run-2');
    assert.deepEqual(controller.getSnapshot().selected, { kind: 'run', id: 'run-2' });
    assert.equal(controller.getSnapshot().narrowDetailOpen, true);
    assert.equal(controller.getSnapshot().activeRunTab, 'overview', '切换不同 Run 应重置 Tab 为 overview');

    // 切宽屏 >= 920px -> 自动切双栏主从，选中项完整保留
    win.dispatchResize(1100);
    assert.equal(controller.getSnapshot().isWideLayout, true);
    assert.deepEqual(controller.getSnapshot().selected, { kind: 'run', id: 'run-2' });

    // 再切回窄屏 -> 回到窄栏态，且 goBackNarrow 可退回列表
    win.dispatchResize(700);
    assert.equal(controller.getSnapshot().isWideLayout, false);
    assert.equal(controller.getSnapshot().narrowDetailOpen, true);
    controller.goBackNarrow();
    assert.equal(controller.getSnapshot().narrowDetailOpen, false);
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

    const { controller, cleanup } = await mountLifecycle(makeApp([]), doc, win, root);
    try {
      assert.equal(controller.getSnapshot().isWideLayout, true);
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

    const { controller, cleanup } = await mountLifecycle(makeApp([]), doc, win, root);
    try {
      assert.equal(controller.getSnapshot().isWideLayout, true);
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

    const { controller, cleanup } = await mountLifecycle(
      makeApp([], { containerDimensions: { width: 1200 } }),
      doc,
      win,
      root,
    );

    assert.equal(controller.getSnapshot().isWideLayout, true);
    assert.equal(observedTarget, root);

    // 容器缩小至 640px，不触发 window.resize，仅触发 ResizeObserver
    root.clientWidth = 640;
    observerRef.cb?.();
    assert.equal(controller.getSnapshot().isWideLayout, false);

    // 容器放大至 960px，重新切回宽屏
    root.clientWidth = 960;
    observerRef.cb?.();
    assert.equal(controller.getSnapshot().isWideLayout, true);

    cleanup();
    assert.equal(disconnected, true);

    // cleanup 后即使触发 ResizeObserver 也不再切换
    root.clientWidth = 500;
    observerRef.cb?.();
    assert.equal(controller.getSnapshot().isWideLayout, true);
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
    const { controller, cleanup } = await mountLifecycle(app, doc, win, root);
    try {
      assert.equal(controller.getSnapshot().isWideLayout, false);

      root.clientWidth = 1100;
      observerRef.cb?.();
      assert.equal(controller.getSnapshot().isWideLayout, true);

      // 仅切换宿主主题时，仍按容器实际宽度保持双栏，不得闪回单列
      app.onhostcontextchanged?.({ theme: 'dark' });
      assert.equal(controller.getSnapshot().isWideLayout, true);

      root.clientWidth = 700;
      observerRef.cb?.();
      assert.equal(controller.getSnapshot().isWideLayout, false);
    } finally {
      cleanup();
    }
    assert.equal(disconnected, true);
  }
});

test('窄栏委托视图从 Case 钻入关联 Run 时保留 originCaseId 与 originCaseTab，返回所属协作精准恢复原 Tab', async () => {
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
            data: { asOf: ts1, runs: [], cases: [c1, c2], nextCursor: null, casesNextCursor: null },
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
  const { controller, cleanup } = await mountLifecycle(app, doc, win, root);
  try {
    await controller.updateFilters({ viewMode: 'cases' });
    await controller.selectCase('case-anchor-1');
    controller.setCaseTab('runs');
    assert.equal(controller.getSnapshot().activeCaseTab, 'runs');

    // 从 Case 的 runs Tab 钻入关联 Run
    await controller.selectRun('run-embed-1', { fromCaseId: 'case-anchor-1' });
    const drilled = controller.getSnapshot();
    assert.deepEqual(drilled.selected, { kind: 'run', id: 'run-embed-1' });
    assert.equal(drilled.narrowDetailOpen, true);
    assert.equal(drilled.originCaseId, 'case-anchor-1');
    assert.equal(drilled.originCaseTab, 'runs');

    // 点击「← 返回所属协作」回到 Case 详情，且精准恢复 activeCaseTab='runs'
    controller.goBackNarrow();
    await new Promise((r) => setTimeout(r, 15));
    const backToCase = controller.getSnapshot();
    assert.deepEqual(backToCase.selected, { kind: 'case', id: 'case-anchor-1' });
    assert.equal(backToCase.narrowDetailOpen, true);
    assert.equal(backToCase.activeCaseTab, 'runs');
    assert.equal(backToCase.originCaseId, null);
    assert.equal(backToCase.originCaseTab, null);

    // 再次返回 -> 退出详情回到列表
    controller.goBackNarrow();
    assert.equal(controller.getSnapshot().narrowDetailOpen, false);
  } finally {
    cleanup();
  }
});

test('窄栏混合视图从活跃 Case 钻入历史 Run 保留来源 Case，直接选中 Run 则清空 originCaseId 返回列表', async () => {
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
            data: { asOf: ts1, runs: [historyRun], cases: [c1], nextCursor: null, casesNextCursor: null },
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
              data: {
                ...historyRun,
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
  const { controller, cleanup } = await mountLifecycle(app, doc, win, root);
  try {
    await controller.selectCase('case-mixed-1');
    controller.setCaseTab('timeline');
    await controller.selectRun('run-hist-1', { fromCaseId: 'case-mixed-1' });
    assert.equal(controller.getSnapshot().originCaseId, 'case-mixed-1');
    assert.equal(controller.getSnapshot().originCaseTab, 'timeline');
    assert.equal(controller.getSnapshot().narrowDetailOpen, true);

    // 直接选中历史泳道的 Run（无 fromCaseId）-> 清除 originCaseId，goBackNarrow 直接回列表
    await controller.selectRun('run-hist-1');
    assert.equal(controller.getSnapshot().originCaseId, null);
    assert.equal(controller.getSnapshot().originCaseTab, null);
    controller.goBackNarrow();
    assert.equal(controller.getSnapshot().narrowDetailOpen, false);
  } finally {
    cleanup();
  }
});

test('Run 嵌套 result.warnings/execution.warnings 去重聚合与盲审隐藏态判定', () => {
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

  assert.deepEqual(collectRunWarnings(visibleRun), [
    'result_warn_1',
    'exec_warn_dup',
    'exec_warn_only',
  ]);
  assert.equal(isRunBlindHiddenWithDetail(visibleRun, null, null), false);
  assert.equal(isRunBlindHiddenWithDetail(blindRun, null, null), true);
});
