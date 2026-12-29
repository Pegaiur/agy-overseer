// tests/integration/ui-react-grid-popover.test.ts — Wave 2 统一多列网格与全宽锚定 Popover 集成回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import {
  createBoardController,
  createInitialBoardState,
  type McpAppLike,
  type McpToolResultLike,
} from '@ovsr/ui';
import {
  attachScrollContainer,
  createFakeResizeObserverController,
  createRectRegistry,
} from '../support/popover-dom-fixture.ts';
import {
  createReactDomTestEnv,
  flushReactDom,
  MiniEvent,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import {
  loadReactUiRenderers,
  makeCase,
  makeCaseDetail,
  makePost,
  makeRun,
  makeWs,
} from '../support/ui-react-test-helpers.ts';

function makeGridApp(opts: {
  readonly instanceId: string;
  readonly conversationId?: string | null;
  readonly canUpdateContext?: boolean;
  readonly theme?: 'light' | 'dark';
  readonly width?: number;
  readonly getList: () => {
    readonly runs: readonly BoardRunProjection[];
    readonly cases: readonly BoardCompactCaseProjection[];
    readonly workspaces?: readonly BoardWorkspaceProjection[];
  };
  readonly getDetail?: (args: Record<string, unknown>) => McpToolResultLike | null;
}): McpAppLike {
  return {
    async connect() { return {}; },
    getHostCapabilities() {
      return opts.canUpdateContext ? { serverTools: {}, updateModelContext: {} } : { serverTools: {} };
    },
    getHostContext() {
      return {
        theme: opts.theme ?? 'dark',
        ...(opts.width ? { containerDimensions: { width: opts.width } } : {}),
      };
    },
    async updateModelContext() { return { ok: true }; },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        const list = opts.getList();
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: opts.instanceId,
              conversationId: opts.conversationId ?? null,
              hasConversationContext: opts.conversationId !== null,
              runs: list.runs,
              cases: list.cases,
              ...(list.workspaces ? { workspaces: list.workspaces } : {}),
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail' && opts.getDetail) {
        const custom = opts.getDetail(args);
        if (custom) return custom;
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };
}

test('1. 活跃按根会话聚类为单列宽卡片且本会话在 mixed/cases/runs 下始终严格置顶', async () => {
  const env = createReactDomTestEnv(1200);
  const currConv = 'conv-curr-top-1111';
  const sibConv = 'conv-sib-urgent-2222';

  const currCase = makeCase({
    caseId: 'case-curr-quiet', title: '本会话静默收敛', state: 'waiting', activeRunCount: 0,
    exit: { class: 'converged', reason: 'consult_gathered', suggestedActions: ['close'] },
    conversationId: currConv, updatedAt: '2026-12-26T08:00:00.000Z',
  });
  const sibCase = makeCase({
    caseId: 'case-sib-fault', title: '兄弟会话高优阻断', state: 'waiting', activeRunCount: 0,
    exit: { class: 'fault', reason: 'run_blocked', suggestedActions: ['retry'] },
    conversationId: sibConv, updatedAt: '2026-12-26T12:00:00.000Z',
  });
  const nullCase = makeCase({
    caseId: 'case-null-running', title: '无会话活跃协作', state: 'running', activeRunCount: 1,
    conversationId: null, updatedAt: '2026-12-26T12:30:00.000Z',
  });
  const runs = [
    makeRun({ runId: 'run-curr-live', caseId: currCase.caseId, status: 'running', endedAt: null, conversationId: currConv, updatedAt: '2026-12-26T08:01:00.000Z' }),
    makeRun({ runId: 'run-sib-live', caseId: sibCase.caseId, status: 'running', endedAt: null, conversationId: sibConv, updatedAt: '2026-12-26T12:10:00.000Z' }),
    makeRun({ runId: 'run-null-live', caseId: nullCase.caseId, status: 'running', endedAt: null, conversationId: null, updatedAt: '2026-12-26T12:35:00.000Z' }),
  ];

  const app = makeGridApp({
    instanceId: 'sc-top',
    conversationId: currConv,
    getList: () => ({ runs, cases: [currCase, sibCase, nullCase] }),
  });

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await waitForDomCondition(() => Boolean(env.root.querySelector('button[data-view-mode="mixed"]')), '首屏挂载');

    for (const viewMode of ['mixed', 'cases', 'runs'] as const) {
      env.root.querySelector(`button[data-view-mode="${viewMode}"]`)!.click();
      await waitForDomCondition(
        () =>
          env.root.querySelector('[data-renderer="react19"]')?.getAttribute('data-view-mode') === viewMode &&
          env.root.querySelectorAll('[data-active-grid="true"] [data-active-lane]').length === 3,
        `${viewMode} 渲染 3 张活跃单列宽会话卡`,
      );
      const laneCards = env.root.querySelectorAll('[data-active-grid="true"] [data-active-lane]');
      assert.deepEqual(
        laneCards.map((el) => el.getAttribute('data-active-lane')),
        [`conv:${currConv}`, `conv:${sibConv}`, 'unknown'],
        `${viewMode} 必须严格本会话置顶 → 其他 OVSR → 其他记录`,
      );
      assert.equal(laneCards[0]!.getAttribute('data-current-conv'), 'true');
      assert.ok(laneCards[0]!.collectText().includes('本会话'));
      assert.ok(laneCards[1]!.collectText().includes('OVSR') && laneCards[1]!.collectText().includes('#conv-sib'));
    }
  } finally {
    cleanup?.();
    await flushReactDom(1);
    env.restoreGlobals();
  }
});

test('2. 列表同锚点击/键盘收起，而详情重试、返回、抽屉跳转、RunOverviewTab 所属协作与交付摘要钻取绝不误关', async () => {
  const env = createReactDomTestEnv(1200);
  const c1 = makeCase({
    caseId: 'case-toggle-1', title: '同锚防误关', state: 'waiting', activeRunCount: 0,
    conversationId: 'conv-toggle',
    exit: { class: 'converged', reason: 'review_approved', suggestedActions: ['close'] },
  });
  const rDeliv = makeRun({
    runId: 'run-delivered-1', caseId: c1.caseId, memberId: 'author', purpose: 'implement', access: 'write',
    status: 'completed', conversationId: 'conv-toggle',
  });
  const ws = makeWs('ws-jump', c1.caseId, rDeliv.runId, '/demo/repo');
  const c1Detail: BoardCaseDetailProjection = makeCaseDetail(c1, {
    currentV: 10,
    runs: [rDeliv],
    posts: [
      makePost(10, c1.caseId, 'delivery', {
        stage: 'implement',
        summary: '已交付冻结补丁',
        reviewBasis: { kind: 'frozen', filesPath: '/demo/files.json', diffPath: '/demo/diff.patch', hasChanges: true, changedCount: 1, addedCount: 0, deletedCount: 0 },
      }, { fromMember: 'author', sourceRunId: rDeliv.runId }),
    ],
    workspaces: [ws],
  });
  const rDelivDetail: BoardRunDetailProjection = { ...rDeliv, projectRoot: '/demo/repo', caseState: 'waiting', workspace: null };

  let failOnce = false;
  const app = makeGridApp({
    instanceId: 'sc-toggle',
    conversationId: 'conv-toggle',
    getList: () => ({ runs: [rDeliv], cases: [c1], workspaces: [ws] }),
    getDetail: (args) => {
      if (args['caseId'] === c1.caseId) {
        if (failOnce) {
          failOnce = false;
          return { isError: true, structuredContent: { ok: false, error: { code: 'ERR', message: 'boom' } } };
        }
        return { structuredContent: { ok: true, data: c1Detail } };
      }
      if (args['runId'] === rDeliv.runId) return { structuredContent: { ok: true, data: rDelivDetail } };
      return null;
    },
  });

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await waitForDomCondition(() => Boolean(env.root.querySelector(`article[data-anchor-key="case:${c1.caseId}"]`)), '渲染锚点卡');
    const card = env.root.querySelector(`article[data-anchor-key="case:${c1.caseId}"]`)!;

    // 点击开/收起 + 键盘 Enter/Space 开/收起
    card.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-case-id="${c1.caseId}"]`)), '点击打开');
    assert.ok(card.className.includes('is-popover-anchor'));
    card.click();
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]') === null, '同锚点击收起');

    card.dispatchEvent(new MiniEvent('keydown', { key: 'Enter', bubbles: true }));
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-case-id="${c1.caseId}"]`)), 'Enter 打开');
    card.dispatchEvent(new MiniEvent('keydown', { key: ' ', bubbles: true }));
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]') === null, 'Space 同锚收起');

    // 交付摘要钻取子 Run（保原 Case 锚点）-> RunOverviewTab 所属协作跳转 -> 抽屉同锚跳转 -> 详情重试，均绝不误关
    card.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`button[data-action="select-delivery-run"][data-run-id="${rDeliv.runId}"]`)), '渲染交付摘要钻取');
    env.root.querySelector(`button[data-action="select-delivery-run"][data-run-id="${rDeliv.runId}"]`)!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-run-id="${rDeliv.runId}"]`)), '交付摘要钻入子 Run');
    assert.equal(env.root.querySelector('[data-popover-shell="true"]')?.getAttribute('data-popover-anchor'), `case:${c1.caseId}`);

    const parentLink = env.root.querySelectorAll('[data-detail-run-id] button.ov-link-btn').find((b) => b.collectText().trim() === c1.caseId)!;
    parentLink.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-case-id="${c1.caseId}"]`)), 'RunOverviewTab 跳回 Case');

    env.root.querySelector('button[data-action="toggle-drawer-workspaces"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('button[data-action="jump-workspace-case"]')), '打开 Workspaces 抽屉');
    env.root.querySelector('button[data-action="jump-workspace-case"]')!.click();
    await flushReactDom();
    assert.ok(env.root.querySelector(`[data-detail-case-id="${c1.caseId}"]`), '抽屉跳转同锚 Case 不得误关');

    // 详情重试加载同目标绝不误关
    const state = createInitialBoardState();
    state.hasServerTools = true;
    failOnce = true;
    const ctrl = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });
    await ctrl.selectCase(c1.caseId);
    assert.ok(ctrl.getSnapshot().detailError);
    await ctrl.selectCase(c1.caseId);
    assert.deepEqual(ctrl.getSnapshot().selected, { kind: 'case', id: c1.caseId });
    assert.equal(ctrl.getSnapshot().detailError, null);
  } finally {
    cleanup?.();
    await flushReactDom(1);
    env.restoreGlobals();
  }
});

test('3. 双向钻取保锚：single 母 Case 钻入子 Run 母卡不消失 + 历史第 7 条钻入未加载子 Run 泳道与母卡保活 + 多 Run 入口精准归还焦点', async () => {
  const env = createReactDomTestEnv(1200);
  const currConv = 'conv-pin-curr';
  const olderConv = 'conv-pin-older';

  const singleCase = makeCase({ caseId: 'case-single-live', template: 'single', title: '单任务母案', state: 'running', activeRunCount: 1, conversationId: currConv, updatedAt: '2026-12-26T10:00:00.000Z' });
  const singleRun = makeRun({ runId: 'run-single-live', caseId: singleCase.caseId, caseTemplate: 'single', caseTitle: singleCase.title, status: 'running', endedAt: null, conversationId: currConv, updatedAt: '2026-12-26T10:00:00.000Z' });
  const closedMultiSingleCase = makeCase({ caseId: 'case-single-multi', template: 'single', title: '多次运行单任务', state: 'closed', activeRunCount: 0, conversationId: currConv, updatedAt: '2026-12-26T09:55:00.000Z' });
  const multiRunRecent = makeRun({ runId: 'run-single-recent', caseId: closedMultiSingleCase.caseId, caseTemplate: 'single', caseTitle: closedMultiSingleCase.title, status: 'completed', conversationId: currConv, updatedAt: '2026-12-26T09:55:00.000Z' });
  const multiRunOld = makeRun({ runId: 'run-single-old', caseId: closedMultiSingleCase.caseId, caseTemplate: 'single', caseTitle: closedMultiSingleCase.title, status: 'completed', conversationId: currConv, updatedAt: '2026-12-26T09:52:00.000Z' });
  const histMid = makeCase({ caseId: 'c-h-mid', state: 'closed', conversationId: 'conv-pin-mid', updatedAt: '2026-12-26T09:40:00.000Z' });
  const olderCases = Array.from({ length: 7 }, (_, i) =>
    makeCase({ caseId: `c-older-${i + 1}`, template: 'review_loop', title: `更早历史 ${i + 1}`, state: 'closed', conversationId: olderConv, updatedAt: `2026-12-26T08:0${7 - i}:00.000Z` }),
  );
  const target7 = olderCases[6]!;
  const unloadedRun = makeRun({ runId: 'run-unloaded-child', caseId: target7.caseId, conversationId: olderConv, status: 'completed', updatedAt: '2026-12-26T08:00:30.000Z' });

  const app = makeGridApp({
    instanceId: 'sc-pin',
    conversationId: currConv,
    getList: () => ({ runs: [singleRun, multiRunRecent, multiRunOld], cases: [singleCase, closedMultiSingleCase, histMid, ...olderCases] }),
    getDetail: (args) => {
      if (args['caseId'] === singleCase.caseId) return { structuredContent: { ok: true, data: makeCaseDetail(singleCase, { runs: [singleRun] }) } };
      if (args['caseId'] === closedMultiSingleCase.caseId) return { structuredContent: { ok: true, data: makeCaseDetail(closedMultiSingleCase, { runs: [multiRunRecent, multiRunOld] }) } };
      if (args['caseId'] === target7.caseId) return { structuredContent: { ok: true, data: makeCaseDetail(target7, { runs: [unloadedRun] }) } };
      if (args['runId'] === singleRun.runId) return { structuredContent: { ok: true, data: { ...singleRun, projectRoot: '/demo', caseState: 'running', workspace: null } } };
      if (args['runId'] === multiRunRecent.runId) return { structuredContent: { ok: true, data: { ...multiRunRecent, projectRoot: '/demo', caseState: 'closed', workspace: null } } };
      if (args['runId'] === unloadedRun.runId) return { structuredContent: { ok: true, data: { ...unloadedRun, projectRoot: '/demo', caseState: 'closed', workspace: null } } };
      return null;
    },
  });

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });

    // 3a. single Run -> 点所属协作 -> 母案钻入子 Run，母卡锚点不消失；关闭后母卡退出，焦点精准回到重新显现的独立 Run 卡
    await waitForDomCondition(() => Boolean(env.root.querySelector(`button[data-action="open-parent-case"][data-case-id="${singleCase.caseId}"]`)), '渲染 single 所属协作按钮');
    const openParentBtn = env.root.querySelector(`button[data-action="open-parent-case"][data-case-id="${singleCase.caseId}"]`)!;
    openParentBtn.focus();
    openParentBtn.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-case-id="${singleCase.caseId}"]`)), '打开 single 母案');
    env.root.querySelector('button[data-case-tab="runs"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`button[data-embedded-run-id="${singleRun.runId}"]`)), '母案运行 Tab');
    env.root.querySelector(`button[data-embedded-run-id="${singleRun.runId}"]`)!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-run-id="${singleRun.runId}"]`)), '钻入子 Run');
    assert.equal(env.root.querySelector('[data-popover-shell="true"]')?.getAttribute('data-popover-anchor'), `case:${singleCase.caseId}`);
    assert.ok(env.root.querySelector(`[data-anchor-key="case:${singleCase.caseId}"]`), '非 waiting single 母卡锚点必须保活');

    // 关闭详情 -> 临时母案退出列表，焦点必须精准归还至重新出现的独立 single Run 卡
    env.root.querySelector('button[data-action="close-detail"]')!.click();
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]') === null, '关闭 single 钻取 Popover');
    assert.equal(env.root.querySelector(`[data-anchor-key="case:${singleCase.caseId}"]`), null, '关闭后临时 single 母卡应退出列表');
    const restoredRunCard = env.root.querySelector(`article[data-anchor-key="run:${singleRun.runId}"]`);
    assert.ok(restoredRunCard, '独立 single Run 卡应重新出现');
    assert.equal(env.doc.activeElement, restoredRunCard, '关闭 single 双向钻取后焦点必须归还至重新出现的独立 Run 卡');

    // 3b. 多 Run single 协作：从较旧 run-single-old 点击「所属协作」进入，模拟浏览器卸载原节点清除 activeElement 后，无论直接 Esc 或钻入 run-single-recent 后 Esc，焦点均精准回到 run-single-old
    const oldRunCard = env.root.querySelector(`article[data-anchor-key="run:${multiRunOld.runId}"]`)!;
    const oldOpenParentBtn = oldRunCard.querySelector(`button[data-action="open-parent-case"][data-case-id="${closedMultiSingleCase.caseId}"]`)!;
    oldOpenParentBtn.focus();
    oldOpenParentBtn.click();
    env.doc.activeElement = env.doc.body; // 模拟真实浏览器卸载原节点导致 activeElement 重置为 body
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-case-id="${closedMultiSingleCase.caseId}"]`)), '打开多 Run single 母案');
    env.doc.dispatchEvent(new MiniEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]') === null, '直接 Esc 关闭多 Run single 母案');
    assert.equal(
      env.doc.activeElement,
      env.root.querySelector(`article[data-anchor-key="run:${multiRunOld.runId}"]`),
      '多 Run single 直接关闭必须精准归还至原入口 run-single-old',
    );

    const oldRunCard2 = env.root.querySelector(`article[data-anchor-key="run:${multiRunOld.runId}"]`)!;
    oldRunCard2.querySelector(`button[data-action="open-parent-case"][data-case-id="${closedMultiSingleCase.caseId}"]`)!.click();
    env.doc.activeElement = env.doc.body;
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-case-id="${closedMultiSingleCase.caseId}"]`)), '再次打开多 Run single 母案');
    env.root.querySelector('button[data-case-tab="runs"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`button[data-embedded-run-id="${multiRunRecent.runId}"]`)), '渲染较新子 Run');
    env.root.querySelector(`button[data-embedded-run-id="${multiRunRecent.runId}"]`)!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-run-id="${multiRunRecent.runId}"]`)), '钻入较新子 Run');
    env.doc.dispatchEvent(new MiniEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]') === null, '钻入较新 Run 后 Esc 关闭');
    assert.equal(
      env.doc.activeElement,
      env.root.querySelector(`article[data-anchor-key="run:${multiRunOld.runId}"]`),
      '多 Run single 钻入较新子 Run 后关闭仍须精准归还至原入口 run-single-old',
    );

    // 3c. 默认 recent(2) 历史卡片展开全部选中第 7 条 -> 收回 recent -> 钻入未加载子 Run，第 7 条母卡在 recent 窗口持续保活
    await waitForDomCondition(() => Boolean(env.root.querySelector(`button[data-action="expand-history-lane"][data-lane-key="conv:${olderConv}"]`)), '渲染历史展开其余按钮');
    env.root.querySelector(`button[data-action="expand-history-lane"][data-lane-key="conv:${olderConv}"]`)!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-anchor-key="case:${target7.caseId}"]`)), '渲染第 7 条');
    env.root.querySelector(`[data-anchor-key="case:${target7.caseId}"]`)!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-case-id="${target7.caseId}"]`)), '打开第 7 条详情');
    env.root.querySelector(`button[data-action="collapse-history-lane-recent"][data-lane-key="conv:${olderConv}"]`)!.click();
    env.root.querySelector('button[data-case-tab="runs"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`button[data-embedded-run-id="${unloadedRun.runId}"]`)), '渲染未加载子 Run');
    env.root.querySelector(`button[data-embedded-run-id="${unloadedRun.runId}"]`)!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-detail-run-id="${unloadedRun.runId}"]`)), '钻入未加载子 Run');
    assert.equal(env.root.querySelector(`[data-history-lane="conv:${olderConv}"]`)?.getAttribute('data-lane-mode'), 'recent');
    assert.ok(env.root.querySelector(`[data-anchor-key="case:${target7.caseId}"]`), '历史第 7 条母卡必须在 recent 窗口保活');
  } finally {
    cleanup?.();
    await flushReactDom(1);
    env.restoreGlobals();
  }
});

test('4 & 5. SSR floating、动态 bottom/top/镂空/微滚/ResizeObserver与version重算、筛选隐藏回落 floating、Esc 优先级与焦点归还', async () => {
  const ui = await loadReactUiRenderers();

  // 4a. SSR 初始输出 floating 且零 DOM 依赖报错
  const ssrState = createInitialBoardState();
  const cSsr = makeCase({ caseId: 'case-ssr-pop', state: 'waiting', exit: { class: 'needs_ruling', reason: 'ask_human' } });
  ssrState.cases = [cSsr];
  ssrState.caseDetails.set(cSsr.caseId, makeCaseDetail(cSsr));
  ssrState.selected = { kind: 'case', id: cSsr.caseId };
  ssrState.detailAnchorKey = `case:${cSsr.caseId}`;
  ssrState.stateVersion += 1;
  const ssrHtml = ui.renderBoardApp(createBoardController({ app: {}, state: ssrState, onRender: () => {}, isDisposed: () => false }));
  assert.ok(ssrHtml.includes('data-popover-shell="true"') && ssrHtml.includes('data-placement="floating"') && ssrHtml.includes(`data-detail-case-id="${cSsr.caseId}"`));

  // 4b. 浏览器动态几何 + 观察器 + Esc 优先级 + 焦点归还
  const env = createReactDomTestEnv(1200);
  const rects = createRectRegistry();
  const roCtrl = createFakeResizeObserverController();
  const restoreRo = roCtrl.installOnWindow(env.win as unknown as Record<string, unknown>);

  const cTop = makeCase({ caseId: 'case-geo-1', title: '几何锚点 1', state: 'waiting', revision: 1, exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume'] } });
  const cTopDetail = makeCaseDetail(cTop, {
    posts: [makePost(1, cTop.caseId, 'question', { kind: 'ask_human', question: '请确认', options: ['确认方案'] })],
  });
  let refreshTick = 0;
  const app = makeGridApp({
    instanceId: 'sc-geo',
    conversationId: 'conv-geo',
    canUpdateContext: true,
    getList: () => ({ runs: [], cases: [{ ...cTop, updatedAt: `2026-12-26T10:00:0${refreshTick}.000Z` }] }),
    getDetail: () => ({ structuredContent: { ok: true, data: { ...cTopDetail, updatedAt: `2026-12-26T10:00:0${refreshTick}.000Z` } } }),
  });

  let cleanup: (() => void) | undefined;
  let scrollHandle: ReturnType<typeof attachScrollContainer> | null = null;
  try {
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-anchor-key="case:${cTop.caseId}"]`)), '渲染几何锚点卡');

    const stageEl = env.root.querySelector('[data-canvas-stage="true"]')!;
    const listEl = env.root.querySelector('[data-pane="master-list"]')!;
    const anchorEl = env.root.querySelector(`[data-anchor-key="case:${cTop.caseId}"]`)!;
    rects.setRect(stageEl, { left: 0, top: 80, width: 1200, height: 700 });
    scrollHandle = attachScrollContainer(listEl as unknown as Record<string, unknown>, { scrollTop: 0, scrollHeight: 1600, clientHeight: 700 });

    let anchorDocTop = 440;
    let anchorHeight = 120;
    Object.defineProperty(anchorEl, 'getBoundingClientRect', {
      configurable: true, writable: true,
      value: () => {
        const top = anchorDocTop - listEl.scrollTop;
        return { left: 16, top, right: 336, bottom: top + anchorHeight, width: 320, height: anchorHeight };
      },
    });

    anchorEl.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-popover-shell="true"]')?.getAttribute('data-placement') ===
          'bottom' && roCtrl.isObserving(stageEl),
      '首次微滚落位 bottom',
    );
    assert.ok(scrollHandle.scrollCalls.length >= 1, '中部锚点首次打开触发微滚');
    assert.ok(String(env.root.querySelector('[data-popover-backdrop="true"]')?.style.clipPath ?? '').startsWith('polygon(evenodd,'));
    assert.equal(roCtrl.activeObserverCount(), 1);

    const scrollsBeforeRo = scrollHandle.scrollCalls.length;
    anchorDocTop = 640 + listEl.scrollTop;
    anchorHeight = 110;
    roCtrl.trigger([stageEl]);
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]')?.getAttribute('data-placement') === 'top', 'ResizeObserver 翻转 top');
    assert.equal(scrollHandle.scrollCalls.length, scrollsBeforeRo, '重算不得触发微滚');

    // 列表 snapshot.version 推进重算回 bottom
    anchorDocTop = 96 + listEl.scrollTop;
    refreshTick += 1;
    env.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]')?.getAttribute('data-placement') === 'bottom', 'version 变化重算回 bottom');

    // 切至 runs 视图导致源 Case 锚点消失 -> 平稳回落 floating 不残留尖角
    env.root.querySelector('button[data-view-mode="runs"]')!.click();
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]')?.getAttribute('data-placement') === 'floating', '锚点隐藏平稳回落 floating');
    assert.equal(env.root.querySelector('[data-popover-arrow="true"]'), null);
    env.root.querySelector('button[data-view-mode="mixed"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-anchor-key="case:${cTop.caseId}"]`)), '切回 mixed 视图恢复源锚点');

    // 5. Esc 优先级：ContextPreviewModal > Popover，关闭 Popover 后断开观察器并归还焦点
    await waitForDomCondition(() => Boolean(env.root.querySelector('button[data-waiting-ask-option="确认方案"]')), '渲染 ask_human 选项');
    env.root.querySelector('button[data-waiting-ask-option="确认方案"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('[data-context-preview-modal="true"]')), '打开预览弹窗');

    env.doc.dispatchEvent(new MiniEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitForDomCondition(() => env.root.querySelector('[data-context-preview-modal="true"]') === null, '首次 Esc 仅关弹窗');
    assert.ok(env.root.querySelector('[data-popover-shell="true"]'), '首次 Esc 不得误关 Popover');

    const latestAnchor = env.root.querySelector(`[data-anchor-key="case:${cTop.caseId}"]`)!;
    env.doc.dispatchEvent(new MiniEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]') === null, '二次 Esc 关 Popover');
    assert.equal(roCtrl.activeObserverCount(), 0, '关闭后彻底断开 ResizeObserver');
    assert.equal(env.doc.activeElement, latestAnchor, '关闭后归还焦点至源 [data-anchor-key]');
  } finally {
    cleanup?.();
    await flushReactDom(1);
    scrollHandle?.restore();
    rects.restore();
    restoreRo();
    env.restoreGlobals();
  }
});

test('6. 340px 窄栏源行定位、边距 6px 与 Diff/Markdown 表格局部横向滚动容器类名校验', async () => {
  const env = createReactDomTestEnv(340);
  const rects = createRectRegistry();
  const roCtrl = createFakeResizeObserverController();
  const restoreRo = roCtrl.installOnWindow(env.win as unknown as Record<string, unknown>);

  const longDiff = [
    'diff --git a/packages/ui/src/very-long-file-name-for-340px-scroll.ts b/packages/ui/src/very-long-file-name-for-340px-scroll.ts',
    '--- a/packages/ui/src/very-long-file-name-for-340px-scroll.ts',
    '+++ b/packages/ui/src/very-long-file-name-for-340px-scroll.ts',
    '@@ -1,1 +1,1 @@',
    '-const oldLine = "a_very_long_token_without_spaces_1234567890_abcdefghijklmnopqrstuvwxyz";',
    '+const newLine = "a_very_long_updated_token_without_spaces_1234567890_abcdefghijklmnopqrstuvwxyz";',
  ].join('\n');
  const r340 = makeRun({
    runId: 'run-340-narrow', caseId: 'case-340-narrow', status: 'completed',
    hasReport: true, hasDiff: true, diffBytes: longDiff.length,
    reportPreview: '| ColA | ColB | ColC | ColD |\n| :--- | :--- | :--- | :--- |\n| 1 | 2 | 3 | 4 |',
  });
  const app = makeGridApp({
    instanceId: 'sc-340',
    theme: 'light',
    width: 340,
    getList: () => ({ runs: [r340], cases: [] }),
    getDetail: (args) =>
      args['artifactKind'] === 'diff'
        ? { structuredContent: { ok: true, data: { runId: r340.runId, kind: 'diff', offset: 0, nextOffset: longDiff.length, totalBytes: longDiff.length, hasMore: false, content: longDiff } } }
        : { structuredContent: { ok: true, data: { ...r340, projectRoot: '/demo', caseState: 'closed', workspace: null } } },
  });

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await waitForDomCondition(() => Boolean(env.root.querySelector(`[data-anchor-key="run:${r340.runId}"]`)), '340px 渲染源卡');
    const stageEl = env.root.querySelector('[data-canvas-stage="true"]')!;
    const runAnchor = env.root.querySelector(`[data-anchor-key="run:${r340.runId}"]`)!;
    rects.setRect(stageEl, { left: 0, top: 60, width: 340, height: 640 });
    rects.setRect(runAnchor, { left: 12, top: 80, width: 316, height: 96 });

    runAnchor.click();
    await waitForDomCondition(() => env.root.querySelector('[data-popover-shell="true"]')?.getAttribute('data-placement') === 'bottom', '340px 落位 bottom');
    const popShell = env.root.querySelector('[data-popover-shell="true"]')!;
    assert.equal(popShell.style.left, '6px');
    assert.equal(popShell.style.width, '328px');
    assert.ok(env.root.querySelector('[data-popover-scroll="true"].ov-popover-scroll'));

    env.root.querySelector('button[data-run-tab="report"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('.ov-md-table-wrap .ov-md-table')), '340px Markdown 表格局部滚动容器');

    env.root.querySelector('button[data-run-tab="diff"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('button[data-action="load-diff"]')), '切换 Diff Tab');
    env.root.querySelector('button[data-action="load-diff"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('.ov-diff-file .ov-diff-code')), '340px Diff 局部滚动容器');

    // P1 回归：详情头部仅保留单行 .ov-tabbar 吸顶（无整块 .ov-detail-sticky），且 340×400 中部锚点降级 floating 获得 ~328px 充裕高度
    assert.equal(env.root.querySelector('.ov-detail-sticky'), null, '整块详情头部不得使用 .ov-detail-sticky 遮挡正文');
    const detailRoot = env.root.querySelector('.ov-run-detail');
    const detailHead = env.root.querySelector('.ov-detail-head');
    const tabbar = env.root.querySelector('.ov-tabbar');
    assert.ok(detailRoot && detailHead && tabbar, '应渲染 .ov-detail-head 与独立 .ov-tabbar');
    assert.equal(tabbar.parentNode, detailRoot, '仅轻量单行 .ov-tabbar 作为 .ov-run-detail 直接子元素吸顶');

    rects.setRect(stageEl, { left: 0, top: 60, width: 340, height: 400 });
    rects.setRect(runAnchor, { left: 12, top: 210, width: 316, height: 70 });
    roCtrl.trigger([stageEl]);
    await waitForDomCondition(
      () => env.root.querySelector('[data-popover-shell="true"]')?.getAttribute('data-placement') === 'floating',
      '340×400 中部锚点降级 floating',
    );
    assert.equal(env.root.querySelector('[data-popover-shell="true"]')?.style.maxHeight, '328px');
  } finally {
    cleanup?.();
    await flushReactDom(1);
    rects.restore();
    restoreRo();
    env.restoreGlobals();
  }
});

test('7. 单列宽 OVSR 一体卡片瀑布流、历史默认近 2 条展开/收起与活跃区全宽冷色底带 CSS 契约', async () => {
  const env = createReactDomTestEnv(1200);
  const convCur = 'conv-hist-cur-1';
  const convTwo = 'conv-hist-two-2';
  const convThree = 'conv-hist-three-3';
  const activeCases: BoardCompactCaseProjection[] = [
    makeCase({ caseId: 'a-cur-1', title: '本会话活跃 A1', state: 'running', activeRunCount: 1, conversationId: convCur, updatedAt: '2026-12-27T11:02:00.000Z' }),
    makeCase({ caseId: 'a-cur-2', title: '本会话活跃 A2', state: 'running', activeRunCount: 1, conversationId: convCur, updatedAt: '2026-12-27T11:01:00.000Z' }),
    makeCase({ caseId: 'a-two-1', title: '外部活跃 B1', state: 'waiting', activeRunCount: 0, exit: { class: 'needs_ruling', reason: 'ask_human' }, conversationId: convTwo, updatedAt: '2026-12-27T11:03:00.000Z' }),
  ];
  const histCases: BoardCompactCaseProjection[] = [
    makeCase({ caseId: 'c-cur-1', title: '本会话单卡历史', state: 'closed', activeRunCount: 0, conversationId: convCur, updatedAt: '2026-12-27T10:00:00.000Z', closedAt: '2026-12-27T10:00:00.000Z' }),
    makeCase({ caseId: 'c-two-1', title: '两卡历史 A', state: 'closed', activeRunCount: 0, conversationId: convTwo, updatedAt: '2026-12-27T09:02:00.000Z', closedAt: '2026-12-27T09:02:00.000Z' }),
    makeCase({ caseId: 'c-two-2', title: '两卡历史 B', state: 'closed', activeRunCount: 0, conversationId: convTwo, updatedAt: '2026-12-27T09:01:00.000Z', closedAt: '2026-12-27T09:01:00.000Z' }),
    makeCase({ caseId: 'c-three-1', title: '四卡历史 A', state: 'closed', activeRunCount: 0, conversationId: convThree, updatedAt: '2026-12-27T08:04:00.000Z', closedAt: '2026-12-27T08:04:00.000Z' }),
    makeCase({ caseId: 'c-three-2', title: '四卡历史 B', state: 'closed', activeRunCount: 0, conversationId: convThree, updatedAt: '2026-12-27T08:03:00.000Z', closedAt: '2026-12-27T08:03:00.000Z' }),
    makeCase({ caseId: 'c-three-3', title: '四卡历史 C', state: 'closed', activeRunCount: 0, conversationId: convThree, updatedAt: '2026-12-27T08:02:00.000Z', closedAt: '2026-12-27T08:02:00.000Z' }),
    makeCase({ caseId: 'c-three-4', title: '四卡历史 D', state: 'closed', activeRunCount: 0, conversationId: convThree, updatedAt: '2026-12-27T08:01:00.000Z', closedAt: '2026-12-27T08:01:00.000Z' }),
  ];

  const app = makeGridApp({
    instanceId: 'sc-unit-wf',
    conversationId: convCur,
    getList: () => ({ runs: [], cases: [...activeCases, ...histCases] }),
  });

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await waitForDomCondition(
      () =>
        env.root.querySelectorAll('[data-active-lane]').length === 2 &&
        env.root.querySelectorAll('[data-history-lane]').length === 3,
      '渲染 2 张活跃单列宽卡与 3 张历史单列宽卡',
    );

    // 活跃区：本会话 2 项任务在同一单列宽卡片内顺次纵排，外部会话带「待处置 1」徽章
    const activeCurCard = env.root.querySelector(`[data-active-lane="conv:${convCur}"]`)!;
    assert.equal(activeCurCard.querySelectorAll('article[data-case-id]').length, 2);
    const activeTwoCard = env.root.querySelector(`[data-active-lane="conv:${convTwo}"]`)!;
    assert.ok(activeTwoCard.collectText().includes('待处置 1'));

    // 历史区：所有会话默认 recent（最多露近 2 条），4 卡会话卡底展示「展开其余 2 条」并可原地展开/收起
    const histThree = env.root.querySelector(`[data-history-lane="conv:${convThree}"]`)!;
    assert.equal(histThree.getAttribute('data-lane-mode'), 'recent');
    assert.equal(histThree.querySelectorAll('article[data-case-id]').length, 2);
    const expandBtn = env.root.querySelector(`button[data-action="expand-history-lane"][data-lane-key="conv:${convThree}"]`)!;
    assert.ok(expandBtn.collectText().includes('展开其余 2 条'));
    expandBtn.click();
    await waitForDomCondition(
      () => env.root.querySelectorAll(`[data-history-lane="conv:${convThree}"] article[data-case-id]`).length === 4,
      '单列宽历史卡原地展开全部 4 条',
    );

    const collapseRecentBtn = env.root.querySelector(
      `button[data-action="collapse-history-lane-recent"][data-lane-key="conv:${convThree}"]`,
    )!;
    assert.ok(collapseRecentBtn.collectText().includes('收起至最近 2 条'));
    collapseRecentBtn.click();
    await waitForDomCondition(
      () => env.root.querySelectorAll(`[data-history-lane="conv:${convThree}"] article[data-case-id]`).length === 2,
      '单列宽历史卡收起回最近 2 条',
    );

    // 验证活跃区全宽通栏冷色底带、彩色标题与单列宽瀑布流 CSS 规则，且无旧跨列/套框残留
    const cssPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../packages/ui/src/board.css');
    const css = fs.readFileSync(cssPath, 'utf8');
    assert.ok(css.includes('.ov-lane-active'));
    assert.ok(css.includes('.ov-lane-title-active'));
    assert.ok(css.includes('.ov-waterfall[data-wf-ready="true"]'));
    assert.ok(css.includes('.ov-unit-card'));
    assert.equal(css.includes('ov-history-lane-stack'), false);
    assert.equal(css.includes('data-lane-span'), false);
  } finally {
    cleanup?.();
    await flushReactDom(1);
    env.restoreGlobals();
  }
});

test('8. 瀑布流可控尺寸夹具：卡片独立增高触发单 ResizeObserver+rAF 重排联动 Popover，卸载取消挂起 rAF 且 Esc 焦点回落会话头', async () => {
  const env = createReactDomTestEnv(380);
  const roCtrl = createFakeResizeObserverController();
  const restoreRo = roCtrl.installOnWindow(env.win as unknown as Record<string, unknown>);
  const rects = createRectRegistry();

  let nextRafId = 1;
  const rafQueue = new Map<number, () => void>();
  const cancelledRafIds: number[] = [];
  Object.defineProperty(env.win, 'requestAnimationFrame', {
    configurable: true,
    writable: true,
    value: (cb: () => void) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    },
  });
  Object.defineProperty(env.win, 'cancelAnimationFrame', {
    configurable: true,
    writable: true,
    value: (id: number) => {
      cancelledRafIds.push(id);
      rafQueue.delete(id);
    },
  });
  const flushRaf = (): void => {
    const callbacks = [...rafQueue.values()];
    rafQueue.clear();
    for (const cb of callbacks) cb();
  };

  const itemHeights = new Map<string, number>([
    ['conv:wf-a', 100],
    ['conv:wf-b', 90],
  ]);

  const savedOffsetH = Object.getOwnPropertyDescriptor(env.root.constructor.prototype, 'offsetHeight');
  Object.defineProperty(env.root.constructor.prototype, 'offsetHeight', {
    configurable: true,
    get(this: { getAttribute?(n: string): string | null }) {
      if (this.getAttribute?.('data-wf-item') === 'true') {
        return itemHeights.get(this.getAttribute('data-wf-key') ?? '') ?? 0;
      }
      return 0;
    },
  });

  const histCases: BoardCompactCaseProjection[] = [
    makeCase({ caseId: 'wf-a-1', title: '会话 A 新记录', state: 'closed', activeRunCount: 0, conversationId: 'wf-a', updatedAt: '2026-12-27T10:02:00.000Z', closedAt: '2026-12-27T10:02:00.000Z' }),
    makeCase({ caseId: 'wf-a-2', title: '会话 A 旧记录', state: 'closed', activeRunCount: 0, conversationId: 'wf-a', updatedAt: '2026-12-27T10:01:00.000Z', closedAt: '2026-12-27T10:01:00.000Z' }),
    makeCase({ caseId: 'wf-b-1', title: '会话 B 记录', state: 'closed', activeRunCount: 0, conversationId: 'wf-b', updatedAt: '2026-12-27T09:00:00.000Z', closedAt: '2026-12-27T09:00:00.000Z' }),
  ];

  const app = makeGridApp({
    instanceId: 'sc-wf-ro',
    conversationId: 'wf-a',
    getList: () => ({ runs: [], cases: histCases }),
    getDetail: (args) => {
      const cid = String(args['caseId'] ?? '');
      const base = histCases.find((c) => c.caseId === cid);
      return base ? { structuredContent: { ok: true, data: makeCaseDetail(base) } } : null;
    },
  });

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await waitForDomCondition(
      () => {
        const el = env.root.querySelector('[data-history-waterfall="true"]');
        return el !== null && roCtrl.isObserving(el);
      },
      '渲染历史瀑布流容器并挂接 ResizeObserver',
    );

    const wf = env.root.querySelector('[data-history-waterfall="true"]')!;
    const itemA = wf.querySelector('[data-wf-key="conv:wf-a"]')!;
    const itemB = wf.querySelector('[data-wf-key="conv:wf-b"]')!;
    assert.equal(roCtrl.isObserving(wf), true);
    assert.equal(roCtrl.isObserving(itemA), true);
    assert.equal(roCtrl.isObserving(itemB), true);

    // 赋予真实容器宽度并触发 ResizeObserver，激活瀑布流定位
    wf.clientWidth = 380;
    roCtrl.trigger([wf]);
    assert.equal(rafQueue.size, 1);
    flushRaf();
    assert.equal(wf.getAttribute('data-wf-ready'), 'true');
    assert.equal(itemB.style.transform, 'translate3d(0px, 109px, 0)');
    assert.equal(wf.style.height, '199px');

    // 打开会话 A 第 2 条历史记录，校验卡片独立增高触发重排并联动更新 Popover 几何
    const stage = env.root.querySelector('[data-canvas-stage="true"]')!;
    const cardA2 = env.root.querySelector('[data-anchor-key="case:wf-a-2"]')!;
    rects.setRect(stage, { left: 0, top: 0, width: 380, height: 600 });
    rects.setRect(cardA2, { left: 10, top: 60, width: 360, height: 60 });
    cardA2.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-popover-shell="true"]') !== null && roCtrl.isObserving(stage),
      '打开历史卡详情浮层并完成被动副作用挂接',
    );

    const shellBefore = env.root.querySelector('[data-popover-shell="true"]')!;
    assert.equal(shellBefore.style.top, '130px');

    // 无新快照：仅首卡因字体/局部时间换行增高 100 -> 124，触发单 ResizeObserver + rAF 重排
    itemHeights.set('conv:wf-a', 124);
    rects.setRect(cardA2, { left: 10, top: 84, width: 360, height: 60 });
    roCtrl.trigger([itemA]);
    assert.equal(rafQueue.size, 1, '卡片增高应合并入单一 rAF 重排');
    flushRaf();
    await flushReactDom(2);
    assert.equal(itemB.style.transform, 'translate3d(0px, 133px, 0)', '次卡应下移至 124+9=133px 零重叠');
    assert.equal(wf.style.height, '223px', '容器总高应同步更新为 124+9+90=223px');
    const shell = env.root.querySelector('[data-popover-shell="true"]')!;
    assert.equal(shell.style.top, '154px', 'Popover 应随瀑布流重排同步下移 +24px 对齐新锚点');

    // 轮询在会话 A 新增一条最新记录使 wf-a-2 退出近 2 条预览窗；按 Esc 关浮层后焦点应回落至会话 A 标题按钮
    histCases.unshift(
      makeCase({ caseId: 'wf-a-0', title: '会话 A 最新到达', state: 'closed', activeRunCount: 0, conversationId: 'wf-a', updatedAt: '2026-12-27T10:05:00.000Z', closedAt: '2026-12-27T10:05:00.000Z' }),
    );
    const refreshBtn = env.root.querySelector('button[data-action="refresh"]')!;
    refreshBtn.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-anchor-key="case:wf-a-0"]') !== null,
      '轮询刷新引入更新记录',
    );
    env.doc.dispatchEvent(new MiniEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitForDomCondition(
      () => env.root.querySelector('[data-popover-shell="true"]') === null,
      'Esc 关闭详情浮层',
    );
    assert.equal(env.root.querySelector('[data-anchor-key="case:wf-a-2"]'), null, '原锚点应已收起至其余历史');
    const laneToggleA = env.root.querySelector('button[data-action="toggle-history-lane"][data-lane-key="conv:wf-a"]')!;
    assert.equal(env.doc.activeElement, laneToggleA, '锚点退出预览窗后 Esc 焦点应回落至所属会话卡头');

    // 触发挂起 rAF 后卸载，必须取消 rAF 并断开全部 ResizeObserver
    wf.clientWidth = 760;
    roCtrl.trigger([wf]);
    assert.equal(rafQueue.size, 1);
    cleanup();
    cleanup = undefined;
    await flushReactDom(2);
    assert.equal(cancelledRafIds.length, 1, '卸载必须取消挂起 rAF');
    assert.equal(roCtrl.activeObserverCount(), 0, '卸载必须断开所有 ResizeObserver');
  } finally {
    cleanup?.();
    await flushReactDom(1);
    if (savedOffsetH) Object.defineProperty(env.root.constructor.prototype, 'offsetHeight', savedOffsetH);
    else delete (env.root.constructor.prototype as Record<string, unknown>)['offsetHeight'];
    rects.restore();
    restoreRo();
    env.restoreGlobals();
  }
});
