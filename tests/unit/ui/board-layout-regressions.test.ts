// tests/unit/ui/board-layout-regressions.test.ts — 统一 Popover 详情状态（detailAnchorKey / closeDetail / goBackDetail / originCaseTab 保锚与恢复）与 Run 告警去重回归（零 Node I/O）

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
} from '@ovsr/ui';
import { collectRunWarnings } from '../../../packages/ui/src/formatters.ts';
import { MemDocument, MemElement, MemWindow } from '../../support/mem-dom.ts';
import { makeRun as baseMakeRun } from '../../support/ui-fixtures.ts';

function makeRun(runId: string, caseId: string, updatedAt: string): BoardRunProjection {
  return baseMakeRun({
    runId, caseId, updatedAt, activityText: '执行完成', projectId: 'agy-overseer-next',
    hasScene: false, canOpenScene: false, preview: 'done',
    hasReport: false, hasDiff: false, reportBytes: 0, diffBytes: 0, reportPath: null, diffPath: null,
  });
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

test('统一 Popover 详情状态：选中同步设置 detailAnchorKey、切换重置 Tab、closeDetail/goBackDetail 干净收起', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(760);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

  const r1 = makeRun('run-1', 'case-1', '2026-12-24T05:02:00.000Z');
  const r2 = makeRun('run-2', 'case-2', '2026-12-24T05:01:00.000Z');
  const { controller, cleanup } = await mountLifecycle(makeApp([r1, r2]), doc, win, root);

  try {
    assert.equal(controller.getSnapshot().selected, null);
    assert.equal(controller.getSnapshot().detailAnchorKey, null);

    // 选中第 1 张卡片 -> 设置 selected 与 detailAnchorKey
    await controller.selectRun('run-1');
    assert.deepEqual(controller.getSnapshot().selected, { kind: 'run', id: 'run-1' });
    assert.equal(controller.getSnapshot().detailAnchorKey, 'run:run-1');
    assert.equal(controller.getSnapshot().activeRunTab, 'overview');
    assert.equal(controller.getSnapshot().runDetails['run-1']?.runId, 'run-1');

    // 同目标再次调用 selectRun（例如重试加载）绝不自动关闭
    await controller.selectRun('run-1');
    assert.deepEqual(controller.getSnapshot().selected, { kind: 'run', id: 'run-1' });
    assert.equal(controller.getSnapshot().detailAnchorKey, 'run:run-1');

    // 切换第 2 张卡片 -> 更新选中目标与锚点并重置 Tab
    controller.setRunTab('diff');
    await controller.selectRun('run-2');
    assert.deepEqual(controller.getSnapshot().selected, { kind: 'run', id: 'run-2' });
    assert.equal(controller.getSnapshot().detailAnchorKey, 'run:run-2');
    assert.equal(controller.getSnapshot().activeRunTab, 'overview', '切换不同 Run 应重置 Tab 为 overview');

    // 视口缩放不丢失选中与锚点；无 originCaseId 时 goBackDetail 等同 closeDetail
    win.dispatchResize(1100);
    assert.deepEqual(controller.getSnapshot().selected, { kind: 'run', id: 'run-2' });
    controller.goBackDetail();
    assert.equal(controller.getSnapshot().selected, null);
    assert.equal(controller.getSnapshot().detailAnchorKey, null);
  } finally {
    cleanup();
  }
});

test('委托视图从 Case 钻入关联 Run 时保留原 Case 锚点与 originCaseTab，返回所属协作精准恢复原 Tab', async () => {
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
    assert.equal(controller.getSnapshot().detailAnchorKey, 'case:case-anchor-1');

    // 从 Case 的 runs Tab 钻入关联 Run：保持锚点在原 Case 不跳动
    await controller.selectRun('run-embed-1', { fromCaseId: 'case-anchor-1' });
    const drilled = controller.getSnapshot();
    assert.deepEqual(drilled.selected, { kind: 'run', id: 'run-embed-1' });
    assert.equal(drilled.detailAnchorKey, 'case:case-anchor-1');
    assert.equal(drilled.originCaseId, 'case-anchor-1');
    assert.equal(drilled.originCaseTab, 'runs');

    // 点击「← 返回所属协作」回到 Case 详情，精准恢复 activeCaseTab='runs' 且继续锚定原 Case
    controller.goBackDetail();
    await new Promise((r) => setTimeout(r, 15));
    const backToCase = controller.getSnapshot();
    assert.deepEqual(backToCase.selected, { kind: 'case', id: 'case-anchor-1' });
    assert.equal(backToCase.detailAnchorKey, 'case:case-anchor-1');
    assert.equal(backToCase.activeCaseTab, 'runs');
    assert.equal(backToCase.originCaseId, null);
    assert.equal(backToCase.originCaseTab, null);

    // 再次返回 -> 关闭 Popover
    controller.goBackDetail();
    assert.equal(controller.getSnapshot().selected, null);
    assert.equal(controller.getSnapshot().detailAnchorKey, null);
  } finally {
    cleanup();
  }
});

test('混合视图从活跃 Case 钻入历史 Run 保留原 Case 锚点，直接选中 Run 则切至 Run 锚点并清空 originCaseId', async () => {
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
    assert.equal(controller.getSnapshot().detailAnchorKey, 'case:case-mixed-1');
    assert.equal(controller.getSnapshot().originCaseId, 'case-mixed-1');
    assert.equal(controller.getSnapshot().originCaseTab, 'timeline');

    // 直接选中历史子 Run（无 fromCaseId）-> 锚点切为 run:run-hist-1 并清除 originCaseId，goBackDetail 直接关闭
    await controller.selectRun('run-hist-1');
    assert.equal(controller.getSnapshot().detailAnchorKey, 'run:run-hist-1');
    assert.equal(controller.getSnapshot().originCaseId, null);
    assert.equal(controller.getSnapshot().originCaseTab, null);
    controller.goBackDetail();
    assert.equal(controller.getSnapshot().selected, null);
    assert.equal(controller.getSnapshot().detailAnchorKey, null);
  } finally {
    cleanup();
  }
});

test('Run 嵌套 result.warnings/execution.warnings 去重聚合', () => {
  const visibleRun: BoardRunProjection = {
    ...makeRun('run-nested-vis', 'case-nested-1', '2026-12-24T06:00:00.000Z'),
    execution: { warnings: ['exec_warn_dup', 'exec_warn_only'] },
    result: {
      warnings: ['result_warn_1', 'exec_warn_dup'],
      toolEvents: [{ title: 'read_file', status: 'ok' }],
      evidence: [{ kind: 'after', label: 'screenshot-after.png' }],
    },
  };

  assert.deepEqual(collectRunWarnings(visibleRun), [
    'result_warn_1',
    'exec_warn_dup',
    'exec_warn_only',
  ]);
});
