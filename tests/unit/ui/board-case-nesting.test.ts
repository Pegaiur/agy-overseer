// tests/unit/ui/board-case-nesting.test.ts — 方案 B（紧凑附庸清单）纯状态与泳道派生单测

import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardCompactCaseProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import { createBoardController, createInitialBoardState, type McpAppLike } from '@ovsr/ui';
import { deriveBoardLanes, mergeBoardSnapshot } from '../../../packages/ui/src/state-store.ts';

function makeRun(
  overrides: Partial<BoardRunProjection> & Pick<BoardRunProjection, 'runId' | 'caseId'>,
): BoardRunProjection {
  return {
    id: overrides.runId,
    segment: 1,
    triggerPostId: null,
    memberId: 'worker',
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
    activityText: null,
    result: null,
    createdAt: '2026-12-26T00:00:00.000Z',
    startedAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:01:00.000Z',
    endedAt: '2026-12-26T00:01:00.000Z',
    releasedAt: null,
    projectId: 'proj-a',
    conversationId: 'conv-a',
    isolation: 'worktree',
    canStop: false,
    hasScene: false,
    canOpenScene: false,
    preview: null,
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
    ...overrides,
  };
}

function makeCase(
  overrides: Partial<BoardCompactCaseProjection> & Pick<BoardCompactCaseProjection, 'caseId'>,
): BoardCompactCaseProjection {
  return {
    template: 'review_loop',
    projectId: 'proj-a',
    projectRoot: '/demo/proj-a',
    title: overrides.caseId,
    state: 'running',
    reason: null,
    revision: 1,
    segment: 1,
    waitId: 'wait-1',
    remainingRuns: 5,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 0,
    conversationId: 'conv-a',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:01:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

const DEFAULT_FILTERS = createInitialBoardState().filters;

test('方案 B 混合视图：母 Case 聚合活跃/历史下属 Worker、历史运行去重不坠底、single 不双层嵌套、孤儿/跨状态 Run 安全降级', () => {
  const activeReview = makeCase({
    caseId: 'case-rev-1',
    template: 'review_loop',
    title: '活跃评审闭环',
    state: 'running',
    activeRunCount: 1,
    updatedAt: '2026-12-26T00:10:00.000Z',
  });
  const runChildActive = makeRun({
    runId: 'run-child-act',
    caseId: activeReview.caseId,
    memberId: 'author',
    status: 'running',
    canStop: true,
    endedAt: null,
    updatedAt: '2026-12-26T00:11:00.000Z',
  });
  const runChildDone = makeRun({
    runId: 'run-child-done',
    caseId: activeReview.caseId,
    memberId: 'reviewer',
    status: 'completed',
    updatedAt: '2026-12-26T00:05:00.000Z',
  });

  // single 模板（运行中且未选中 Case 本身）保持独立 Run 卡，不套壳双层嵌套
  const singleCase = makeCase({
    caseId: 'case-single-1',
    template: 'single',
    title: '单任务',
    state: 'running',
    activeRunCount: 1,
    updatedAt: '2026-12-26T00:09:00.000Z',
  });
  const runSingle = makeRun({
    runId: 'run-single-1',
    caseId: singleCase.caseId,
    caseTemplate: 'single',
    status: 'running',
    canStop: true,
    endedAt: null,
    updatedAt: '2026-12-26T00:09:00.000Z',
  });

  // 孤儿 Run（母 Case 未加载）独立降级
  const runOrphan = makeRun({
    runId: 'run-orphan-1',
    caseId: 'case-unloaded-999',
    status: 'running',
    endedAt: null,
    updatedAt: '2026-12-26T00:08:00.000Z',
  });

  // closed Case 不吞并意外仍活跃的 Run，仅聚合其已结束 Run
  const closedSalon = makeCase({
    caseId: 'case-salon-closed',
    template: 'salon',
    title: '已结案沙龙',
    state: 'closed',
    closedAt: '2026-12-26T00:04:00.000Z',
    updatedAt: '2026-12-26T00:04:00.000Z',
  });
  const runClosedHist = makeRun({
    runId: 'run-salon-done',
    caseId: closedSalon.caseId,
    memberId: 'architect',
    status: 'completed',
    updatedAt: '2026-12-26T00:03:00.000Z',
  });
  const runClosedStrayActive = makeRun({
    runId: 'run-salon-stray-active',
    caseId: closedSalon.caseId,
    memberId: 'ops',
    status: 'stopping',
    canStop: false,
    endedAt: null,
    updatedAt: '2026-12-26T00:12:00.000Z',
  });

  const lanes = deriveBoardLanes({
    runs: [runChildActive, runChildDone, runSingle, runOrphan, runClosedHist, runClosedStrayActive],
    cases: [activeReview, singleCase, closedSalon],
    filters: DEFAULT_FILTERS,
    selected: null,
    conversationId: 'conv-a',
    showAllHistory: false,
  });

  // 活跃泳道应含 4 条顶层条目：case-rev-1（聚合 runChildActive + 折叠 runChildDone）、runSingle、runOrphan、runClosedStrayActive
  assert.equal(lanes.activeLanes.length, 1);
  // 在途运行计数按实际在途下属 Worker 计（不把 running 母 Case 与其 activeRuns 叠加翻倍）：stray(1) + childAct(1) + single(1) + orphan(1) = 4
  assert.equal(lanes.activeLanes[0]!.runningCount, 4);
  const actEntries = lanes.activeLanes[0]!.entries;
  assert.deepEqual(
    actEntries.map((e) => `${e.kind}:${e.id}`),
    [
      'run:run-salon-stray-active',
      'case_group:case-rev-1',
      'run:run-single-1',
      'run:run-orphan-1',
    ],
  );
  const revGroup = actEntries[1]!;
  assert.equal(revGroup.kind, 'case_group');
  assert.deepEqual(revGroup.activeRuns.map((r) => r.runId), ['run-child-act']);
  assert.deepEqual(revGroup.historicalRuns.map((r) => r.runId), ['run-child-done']);
  assert.equal(revGroup.historicalExpanded, false);
  // 键盘平铺顺序：先 stray run，再 case head -> active child（未展开的历史 child 暂不计入），再 single、orphan
  assert.deepEqual(
    lanes.active.map((i) => `${i.kind}:${i.id}`),
    [
      'run:run-salon-stray-active',
      'case:case-rev-1',
      'run:run-child-act',
      'run:run-single-1',
      'run:run-orphan-1',
    ],
  );

  // 历史泳道：runChildDone 已归属活跃 Case 绝不坠底重复；仅 closedSalon 1 条顶层记录，且内部折叠 runClosedHist
  assert.equal(lanes.totalHistoryCount, 1);
  assert.equal(lanes.historyLanes.length, 1);
  const histEntry = lanes.historyLanes[0]!.entries[0]!;
  assert.equal(histEntry.kind, 'case_group');
  assert.equal(histEntry.id, closedSalon.caseId);
  assert.deepEqual(histEntry.activeRuns, []);
  assert.deepEqual(histEntry.historicalRuns.map((r) => r.runId), ['run-salon-done']);
  assert.equal(histEntry.historicalExpanded, false);

  // 纯「运行」视图下所有 Run 恢复扁平列表，绝不输出 case_group
  const runsOnly = deriveBoardLanes({
    runs: [runChildActive, runChildDone, runSingle, runClosedHist],
    cases: [activeReview, singleCase, closedSalon],
    filters: { ...DEFAULT_FILTERS, viewMode: 'runs' },
    selected: null,
    conversationId: 'conv-a',
    showAllHistory: false,
  });
  assert.ok(runsOnly.activeLanes.every((l) => l.entries.every((e) => e.kind === 'run')));
  assert.ok(runsOnly.historyLanes.every((l) => l.entries.every((e) => e.kind === 'run')));
  assert.equal(runsOnly.totalHistoryCount, 2);
});

test('选中折叠历史泳道内的折叠嵌套子 Run 自动双层保活，且 toggleCaseRuns 正确展开并在切会话时重置', async () => {
  const cCurr = makeCase({ caseId: 'c-curr', state: 'closed', conversationId: 'conv-curr', updatedAt: '2026-12-26T00:10:00.000Z' });
  const cOther = makeCase({ caseId: 'c-other', state: 'closed', conversationId: 'conv-other', updatedAt: '2026-12-26T00:09:00.000Z' });
  const cOlder = makeCase({ caseId: 'c-older', template: 'salon', state: 'closed', conversationId: 'conv-older', updatedAt: '2026-12-26T00:08:00.000Z' });
  const rOlderChild = makeRun({
    runId: 'r-older-child',
    caseId: cOlder.caseId,
    conversationId: 'conv-older',
    status: 'completed',
    updatedAt: '2026-12-26T00:07:00.000Z',
  });

  // 默认未选中：conv-older 泳道折叠，rOlderChild 也折叠
  const l0 = deriveBoardLanes({
    runs: [rOlderChild],
    cases: [cCurr, cOther, cOlder],
    filters: DEFAULT_FILTERS,
    selected: null,
    conversationId: 'conv-curr',
    showAllHistory: false,
  });
  assert.equal(l0.historyLanes.find((l) => l.domKey === 'conv:conv-older')?.mode, 'collapsed');

  // 选中 r-older-child：历史泳道自动由 collapsed -> recent，且 cOlder 的 historicalExpanded 自动为 true
  const lSel = deriveBoardLanes({
    runs: [rOlderChild],
    cases: [cCurr, cOther, cOlder],
    filters: DEFAULT_FILTERS,
    selected: { kind: 'run', id: 'r-older-child' },
    conversationId: 'conv-curr',
    showAllHistory: false,
  });
  const olderLane = lSel.historyLanes.find((l) => l.domKey === 'conv:conv-older')!;
  assert.equal(olderLane.mode, 'recent');
  assert.equal(olderLane.hasSelected, true);
  assert.equal(olderLane.entries[0]?.kind, 'case_group');
  if (olderLane.entries[0]?.kind === 'case_group') {
    assert.equal(olderLane.entries[0].historicalExpanded, true);
    assert.equal(olderLane.entries[0].hasSelectedChild, true);
  }
  assert.ok(olderLane.items.some((i) => i.kind === 'run' && i.id === 'r-older-child'));

  // 控制器 toggleCaseRuns 与会话切换重置
  const state = createInitialBoardState();
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'sc-nest',
      conversationId: 'conv-curr',
      hasConversationContext: true,
      runs: [rOlderChild],
      cases: [cCurr, cOther, cOlder],
      nextCursor: null,
      casesNextCursor: null,
    },
    'refresh',
  );
  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'light' };
    },
    async callServerTool() {
      return { structuredContent: { ok: true, data: {} } };
    },
  };
  const controller = createBoardController({
    app,
    state,
    onRender: () => {},
    isDisposed: () => false,
  });
  assert.deepEqual(controller.getSnapshot().expandedCaseRunIds, []);
  controller.toggleCaseRuns('c-older');
  assert.deepEqual(controller.getSnapshot().expandedCaseRunIds, ['c-older']);
  controller.toggleCaseRuns('c-older');
  assert.deepEqual(controller.getSnapshot().expandedCaseRunIds, []);

  controller.toggleCaseRuns('c-older');
  assert.deepEqual(controller.getSnapshot().expandedCaseRunIds, ['c-older']);
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'sc-nest',
      conversationId: 'conv-next',
      hasConversationContext: true,
      runs: [],
      cases: [],
      nextCursor: null,
      casesNextCursor: null,
    },
    'refresh',
  );
  assert.deepEqual(controller.getSnapshot().expandedCaseRunIds, [], '切换会话上下文时必须清空展开态');
});
