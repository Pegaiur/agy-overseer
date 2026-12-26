// tests/integration/ui-react-case-nesting.test.ts — 方案 B（紧凑附庸清单）与纯 SVG 停止图标 React 19 端到端集成测试

import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardCaseDetailProjection, BoardRunDetailProjection } from '@ovsr/protocol/ui';
import type { McpAppLike, McpToolResultLike } from '@ovsr/ui';
import {
  createReactDomTestEnv,
  flushReactDom,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import {
  loadReactUiRenderers,
  makeCase,
  makeCaseDetail,
  makeRun,
} from '../support/ui-react-test-helpers.ts';

test('方案 B React 19 闭环：母 Case 聚合活跃/历史下属 Worker、历史折叠去重、纯 SVG 无汉字停止图标与事件不冒泡', async () => {
  const env = createReactDomTestEnv(1240);
  const convId = 'conv-nesting-01';
  const stopCalls: Array<Record<string, unknown>> = [];

  const activeCase = makeCase({
    caseId: 'case-nest-act',
    template: 'review_loop',
    title: '双席协作主案（含活跃与历史子运行）',
    state: 'running',
    segment: 2,
    revision: 3,
    activeRunCount: 1,
    conversationId: convId,
    updatedAt: '2026-12-26T00:20:00.000Z',
  });
  const runActChild = makeRun({
    runId: 'run-nest-act-1',
    caseId: activeCase.caseId,
    segment: 2,
    memberId: 'author',
    adapter: 'agy-acp',
    status: 'running',
    canStop: true,
    activityText: '正在实现方案 B 紧凑附庸清单…',
    conversationId: convId,
    updatedAt: '2026-12-26T00:20:05.000Z',
  });
  const runHistChild = makeRun({
    runId: 'run-nest-hist-1',
    caseId: activeCase.caseId,
    segment: 1,
    memberId: 'reviewer',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    status: 'completed',
    preview: '首轮评审意见已记录',
    conversationId: convId,
    updatedAt: '2026-12-26T00:15:00.000Z',
  });

  // single 独立运行卡（不得双层嵌套）
  const singleCase = makeCase({
    caseId: 'case-nest-single',
    template: 'single',
    title: '单任务快速检索',
    state: 'running',
    activeRunCount: 1,
    conversationId: convId,
    updatedAt: '2026-12-26T00:18:00.000Z',
  });
  const runSingle = makeRun({
    runId: 'run-nest-single-1',
    caseId: singleCase.caseId,
    caseTemplate: 'single',
    caseTitle: singleCase.title,
    memberId: 'worker',
    adapter: 'agy-acp',
    status: 'running',
    canStop: true,
    activityText: '单任务运行中…',
    conversationId: convId,
    updatedAt: '2026-12-26T00:18:00.000Z',
  });

  // 历史已结案沙龙及其 2 条已结束下属运行
  const closedSalon = makeCase({
    caseId: 'case-nest-salon',
    template: 'salon',
    title: '已结案多席沙龙',
    state: 'closed',
    segment: 2,
    conversationId: convId,
    exit: { class: 'converged', reason: 'salon_converged', suggestedActions: [] },
    closedAt: '2026-12-26T00:10:00.000Z',
    updatedAt: '2026-12-26T00:10:00.000Z',
  });
  const runSalonA = makeRun({
    runId: 'run-nest-salon-a',
    caseId: closedSalon.caseId,
    segment: 2,
    memberId: 'architect',
    adapter: 'agy-acp',
    status: 'completed',
    conversationId: convId,
    updatedAt: '2026-12-26T00:09:00.000Z',
  });
  const runSalonB = makeRun({
    runId: 'run-nest-salon-b',
    caseId: closedSalon.caseId,
    segment: 2,
    memberId: 'reviewer',
    adapter: 'codex-gpt',
    status: 'completed',
    conversationId: convId,
    updatedAt: '2026-12-26T00:08:00.000Z',
  });

  const caseDetails: Record<string, BoardCaseDetailProjection> = {
    [activeCase.caseId]: makeCaseDetail(activeCase, { brief: '活跃主案详情' }),
    [closedSalon.caseId]: makeCaseDetail(closedSalon, { brief: '历史沙龙详情' }),
  };
  const runDetails: Record<string, BoardRunDetailProjection> = {
    [runActChild.runId]: { ...runActChild, projectRoot: '/demo', caseState: 'running', workspace: null },
    [runHistChild.runId]: { ...runHistChild, projectRoot: '/demo', caseState: 'running', workspace: null },
    [runSingle.runId]: { ...runSingle, projectRoot: '/demo', caseState: 'running', workspace: null },
    [runSalonA.runId]: { ...runSalonA, projectRoot: '/demo', caseState: 'closed', workspace: null },
  };

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'light', containerDimensions: { width: 1240 } };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              conversationId: convId,
              hasConversationContext: true,
              runs: [runActChild, runHistChild, runSingle, runSalonA, runSalonB],
              cases: [activeCase, singleCase, closedSalon],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        if (typeof args['caseId'] === 'string' && caseDetails[args['caseId']]) {
          return { structuredContent: { ok: true, data: caseDetails[args['caseId']] } };
        }
        if (typeof args['runId'] === 'string' && runDetails[args['runId']]) {
          return { structuredContent: { ok: true, data: runDetails[args['runId']] } };
        }
      }
      if (name === 'overseer_stop') {
        stopCalls.push(args);
        return { structuredContent: { ok: true, data: { stopped: true } } };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });

    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`[data-case-group="${activeCase.caseId}"]`)),
      '渲染方案 B Case Group',
    );

    // 1. 活跃 Case Group：活跃下属 Run 立即展开，已结束下属 Run 折叠且绝不重复坠入底部历史区
    const activeGroup = env.root.querySelector(`[data-case-group="${activeCase.caseId}"]`)!;
    const activeNestedRow = activeGroup.querySelector(`article[data-run-id="${runActChild.runId}"]`)!;
    assert.ok(activeNestedRow, '活跃下属 Worker 必须立即展开显示');
    assert.equal(activeNestedRow.getAttribute('data-nested-run'), 'true');
    assert.equal(activeNestedRow.getAttribute('data-parent-case-id'), activeCase.caseId);
    assert.equal(env.root.querySelector(`article[data-run-id="${runHistChild.runId}"]`), null, '已结束下属 Run 默认折叠');

    const historyLane = env.root.querySelector('[data-lane="history"]')!;
    assert.equal(
      historyLane.querySelectorAll('[data-case-group]').length,
      1,
      '历史区仅保留已结案沙龙 1 个顶层条目，绝不重复平铺活跃案的已完成运行',
    );
    assert.ok(historyLane.collectText().includes('历史记录（1）'));

    // 2. single 模板保持独立 Run 卡（无 data-nested-run）
    const singleRunCard = env.root.querySelector(`article[data-run-id="${runSingle.runId}"]`)!;
    assert.ok(singleRunCard);
    assert.equal(singleRunCard.getAttribute('data-nested-run'), null);
    assert.equal(env.root.querySelector(`[data-case-group="${singleCase.caseId}"]`), null);

    // 3. 所有主列表紧凑停止按钮：纯内联 SVG 图标、零汉字文本、零 emoji、带无障碍 aria-label 与 title
    const listPane = env.root.querySelector('[data-pane="master-list"]')!;
    const stopButtons = [
      ...listPane.querySelectorAll('button[data-action="stop-case"]'),
      ...listPane.querySelectorAll('button[data-action="stop-run"]'),
    ];
    assert.equal(stopButtons.length, 3, '应有 1 个 stop-case + 2 个 stop-run（嵌套活跃 + single）');
    for (const btn of stopButtons) {
      assert.equal(btn.collectText().trim(), '', '主列表停止小按钮严禁包含汉字或 emoji 文本');
      assert.ok(btn.querySelector('svg.ov-icon-stop'), '停止小按钮必须渲染内联 SVG 停止图标');
      const label = btn.getAttribute('aria-label') ?? '';
      assert.ok(label === '停止协作' || label === '停止运行', `必须保留无障碍 aria-label，实际=${label}`);
      assert.equal(btn.getAttribute('title'), label);
    }

    // 点击嵌套 Run 停止图标不触发冒泡选中 Run 详情，且准确发起 overseer_stop(runId)
    const nestedStopBtn = activeNestedRow.querySelector('button[data-action="stop-run"]')!;
    nestedStopBtn.click();
    await waitForDomCondition(() => stopCalls.length === 1, '点击嵌套停止图标调用 overseer_stop');
    assert.equal(stopCalls[0]!['runId'], runActChild.runId);
    assert.equal(env.root.querySelector(`[data-detail-run-id="${runActChild.runId}"]`), null, '停止点击必须阻止冒泡');

    // 4. 展开活跃案与历史沙龙的已结束运行折叠条，并验证历史标题计数维持顶层 1 条不飙升
    const foldActBtn = activeGroup.querySelector('button[data-action="toggle-case-runs"]')!;
    assert.ok(foldActBtn.collectText().includes('已结束运行 1 条'));
    foldActBtn.click();
    await waitForDomCondition(
      () => Boolean(activeGroup.querySelector(`article[data-run-id="${runHistChild.runId}"]`)),
      '展开活跃案已结束运行',
    );
    activeGroup.querySelector(`article[data-run-id="${runHistChild.runId}"]`)!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`[data-detail-run-id="${runHistChild.runId}"]`)),
      '点击嵌套历史 Run 正常打开详情',
    );

    const foldSalonBtn = historyLane.querySelector(
      `button[data-action="toggle-case-runs"][data-case-id="${closedSalon.caseId}"]`,
    )!;
    assert.ok(foldSalonBtn.collectText().includes('已结束运行 2 条'));
    foldSalonBtn.click();
    await waitForDomCondition(
      () =>
        Boolean(historyLane.querySelector(`article[data-run-id="${runSalonA.runId}"]`)) &&
        Boolean(historyLane.querySelector(`article[data-run-id="${runSalonB.runId}"]`)),
      '展开历史沙龙全部 2 条历史运行',
    );
    assert.ok(historyLane.collectText().includes('历史记录（1）'), '展开下属历史运行后顶层历史计数稳定不越界');
  } finally {
    cleanup?.();
    await flushReactDom(1);
    env.restoreGlobals();
  }
});
