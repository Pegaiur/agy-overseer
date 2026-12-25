// tests/unit/ui/board-snapshot.test.ts — 不可变视图快照（BoardViewSnapshot）引用稳定性、防污染隔离与 subscribe/退订契约单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import type { BoardViewSnapshot, McpAppLike, McpToolResultLike } from '@ovsr/ui';
import { createBoardController } from '../../../packages/ui/src/controller.ts';
import {
  applyArtifactSliceToBuffer,
  bumpBoardStateVersion,
  createInitialBoardState,
  getBoardViewSnapshot,
  mergeBoardSnapshot,
} from '../../../packages/ui/src/state-store.ts';

function makeRun(
  overrides: Partial<BoardRunProjection> & { runId: string; caseId?: string },
): BoardRunProjection {
  const ts = overrides.updatedAt ?? '2026-12-25T00:00:00.000Z';
  return {
    id: overrides.runId,
    caseId: overrides.caseId ?? 'case-1',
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
    status: 'running',
    reason: null,
    sendState: 'bound',
    activityText: 'working',
    result: null,
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    endedAt: null,
    releasedAt: null,
    projectId: 'proj-1',
    conversationId: 'conv-1',
    canStop: true,
    hasScene: true,
    canOpenScene: true,
    preview: 'preview',
    reportPreview: 'report preview',
    reportTruncated: false,
    hasReport: true,
    hasDiff: true,
    reportBytes: 120,
    diffBytes: 40,
    reportPath: 'report.md',
    diffPath: 'diff.patch',
    beforeCount: 0,
    afterCount: 0,
    ...overrides,
  };
}

function makeCase(
  overrides: Partial<BoardCompactCaseProjection> & { caseId: string },
): BoardCompactCaseProjection {
  const ts = overrides.updatedAt ?? '2026-12-25T00:00:00.000Z';
  return {
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: 'W:/repo',
    title: overrides.caseId,
    state: 'waiting',
    reason: 'ask_human',
    revision: 2,
    segment: 1,
    waitId: `${overrides.caseId}.s1`,
    remainingRuns: 3,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume', 'close'] },
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: ts,
    updatedAt: ts,
    closedAt: null,
    ...overrides,
  };
}

test('BoardViewSnapshot 引用稳定性（Object.is）、零 Map/Set/可变数组泄漏与旧快照防污染', () => {
  const state = createInitialBoardState();
  const s0: BoardViewSnapshot = getBoardViewSnapshot(state);
  const s0Again = getBoardViewSnapshot(state);

  assert.equal(Object.is(s0, s0Again), true, '状态未变更时重复 getSnapshot 必须返回严格同一引用');
  assert.equal(s0.version, 0);

  // 严禁暴露内部可变 Map / Set 或共享数组引用
  assert.equal(s0.runDetails instanceof Map, false);
  assert.equal(s0.caseDetails instanceof Map, false);
  assert.equal(s0.artifactBuffers instanceof Map, false);
  assert.equal(s0.staleCaseDetailIds instanceof Set, false);
  assert.equal(s0.incompleteCaseDetailIds instanceof Set, false);
  assert.notEqual(s0.runs, state.runs);
  assert.notEqual(s0.cases, state.cases);
  assert.notEqual(s0.workspaces, state.workspaces);
  assert.notEqual(s0.workers, state.workers);
  assert.notEqual(s0.workerWarnings, state.workerWarnings);

  // 合并初始列表快照与产物切片
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'sc-1',
      conversationId: 'conv-1',
      runs: [makeRun({ runId: 'r1', caseId: 'c1' })],
      cases: [makeCase({ caseId: 'c1', unresolvedRunIds: ['run-u1'] })],
      workerWarnings: ['warn-1'],
      workers: [{ id: 'w1', available: true }],
      workspaces: [
        {
          id: 'ws-1',
          checkoutKey: 'k1',
          checkoutRoot: 'W:/repo',
          repoKey: 'repo',
          kind: 'direct',
          baseCommit: null,
          ownerCaseId: 'c1',
          writerRunId: null,
          lifecycle: {},
          createdAt: '2026-12-25T00:00:00.000Z',
          updatedAt: '2026-12-25T00:00:00.000Z',
        },
      ],
      nextCursor: 'cur-1',
      casesNextCursor: null,
    },
    'refresh',
  );
  applyArtifactSliceToBuffer(
    state,
    {
      kind: 'report',
      runId: 'r1',
      hidden: false,
      blindPending: false,
      offset: 0,
      nextOffset: 10,
      totalBytes: 20,
      hasMore: true,
      content: 'CHUNK_1',
    },
    true,
  );
  state.staleCaseDetailIds.add('c1');
  state.incompleteCaseDetailIds.add('c1');
  bumpBoardStateVersion(state);

  const s1 = getBoardViewSnapshot(state);
  assert.equal(Object.is(s0, s1), false);
  assert.equal(Object.is(s1, getBoardViewSnapshot(state)), true);
  assert.ok(s1.version > s0.version);
  assert.equal(s1.runs.length, 1);
  assert.equal(s1.cases.length, 1);
  assert.deepEqual(s1.cases[0]!.unresolvedRunIds, ['run-u1']);
  assert.deepEqual(s1.workerWarnings, ['warn-1']);
  assert.deepEqual(s1.staleCaseDetailIds, ['c1']);
  assert.deepEqual(s1.incompleteCaseDetailIds, ['c1']);
  assert.equal(s1.artifactBuffers['r1:report']?.content, 'CHUNK_1');
  assert.equal(s1.lanes.active.length, 2);

  // 对旧快照执行写入必须被 Object.freeze 拦截
  assert.throws(() => {
    (s1.runs as unknown as BoardRunProjection[]).push(makeRun({ runId: 'mut' }));
  }, TypeError);
  assert.throws(() => {
    (s1.artifactBuffers as Record<string, unknown>)['r1:diff'] = {};
  }, TypeError);

  // 后续对内部 BoardState 进行原地变更，绝不得回写污染已捕获的 s1
  state.runs.push(makeRun({ runId: 'r2', caseId: 'c2' }));
  (state.runs[0] as { activityText: string | null }).activityText = 'MUTATED_IN_PLACE';
  state.workerWarnings.push('warn-2');
  state.staleCaseDetailIds.delete('c1');
  state.incompleteCaseDetailIds.clear();
  applyArtifactSliceToBuffer(
    state,
    {
      kind: 'report',
      runId: 'r1',
      hidden: false,
      blindPending: false,
      offset: 10,
      nextOffset: null,
      totalBytes: 20,
      hasMore: false,
      content: '_CHUNK_2',
    },
    false,
  );

  // 旧快照 s1 必须保持原样
  assert.equal(s1.runs.length, 1);
  assert.equal(s1.runs[0]!.activityText, 'working');
  assert.deepEqual(s1.workerWarnings, ['warn-1']);
  assert.deepEqual(s1.staleCaseDetailIds, ['c1']);
  assert.deepEqual(s1.incompleteCaseDetailIds, ['c1']);
  assert.equal(s1.artifactBuffers['r1:report']?.content, 'CHUNK_1');

  // 新快照 s2 反映最新状态
  const s2 = getBoardViewSnapshot(state);
  assert.equal(Object.is(s1, s2), false);
  assert.equal(s2.runs.length, 2);
  assert.equal(s2.runs[0]!.activityText, 'MUTATED_IN_PLACE');
  assert.deepEqual(s2.workerWarnings, ['warn-1', 'warn-2']);
  assert.deepEqual(s2.staleCaseDetailIds, []);
  assert.equal(s2.artifactBuffers['r1:report']?.content, 'CHUNK_1_CHUNK_2');
});

test('createBoardController 的 subscribe / 退订 / getSnapshot 覆盖全量提交路径与 disposed 隔离', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  let disposed = false;
  let renderCount = 0;

  const run1 = makeRun({ runId: 'run-1', caseId: 'case-1', status: 'running', canStop: true });
  const case1 = makeCase({ caseId: 'case-1', state: 'waiting', revision: 3 });

  const run1Detail: BoardRunDetailProjection = {
    ...run1,
    projectRoot: 'W:/repo',
    caseState: 'waiting',
    workspace: null,
  };
  const case1Detail: BoardCaseDetailProjection = {
    ...case1,
    id: 'case-1',
    brief: 'brief',
    actorSubject: null,
    config: {},
    members: [],
    returnHolds: {},
    currentV: 1,
    currentQ: 1,
    posts: [],
    runs: [],
    workspaces: [],
  };

  let sliceCount = 0;
  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-1',
              conversationId: 'conv-1',
              runs: [run1],
              cases: [case1],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        if (args['artifactKind'] === 'report') {
          sliceCount += 1;
          return {
            structuredContent: {
              ok: true,
              data: {
                kind: 'report',
                runId: 'run-1',
                hidden: false,
                blindPending: false,
                offset: sliceCount === 1 ? 0 : 6,
                nextOffset: sliceCount === 1 ? 6 : null,
                totalBytes: 12,
                hasMore: sliceCount === 1,
                content: sliceCount === 1 ? 'PART_A' : 'PART_B',
              },
            },
          };
        }
        if (args['runId'] === 'run-1') {
          return { structuredContent: { ok: true, data: run1Detail } };
        }
        if (args['caseId'] === 'case-1') {
          return { structuredContent: { ok: true, data: case1Detail } };
        }
      }
      if (name === 'overseer_stop') {
        return {
          isError: true,
          structuredContent: {
            ok: false,
            error: { code: 'STALE_CONTROL', message: 'rev changed' },
          },
        };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const controller = createBoardController({
    app,
    state,
    onRender: () => {
      renderCount += 1;
    },
    isDisposed: () => disposed,
  });

  const snapInit = controller.getSnapshot();
  assert.equal(Object.is(snapInit, controller.getSnapshot()), true);

  let listenerACalls = 0;
  let listenerBCalls = 0;
  const seenSnapshots: BoardViewSnapshot[] = [];

  const unsubA = controller.subscribe(() => {
    listenerACalls += 1;
    seenSnapshots.push(controller.getSnapshot());
  });
  const unsubB = controller.subscribe(() => {
    listenerBCalls += 1;
  });

  // 1. 列表刷新推进版本并通知全部订阅者
  await controller.refreshList();
  assert.ok(listenerACalls >= 2, 'refreshList(loading -> done) 至少通知两次');
  assert.equal(listenerBCalls, listenerACalls);
  assert.equal(renderCount, listenerACalls);
  const snapAfterList = controller.getSnapshot();
  assert.equal(Object.is(snapInit, snapAfterList), false);
  assert.equal(snapAfterList.runs.length, 1);

  // 2. 退订 listenerB 后不再收到通知
  const bBeforeUnsub = listenerBCalls;
  unsubB();

  // 3. 本地视图模式切换 + 历史展开 + 选中切换 + 详情加载 + 产物切片追加 + 停止告警
  await controller.updateFilters({ viewMode: 'cases' });
  const snapCasesView = controller.getSnapshot();
  assert.equal(snapCasesView.filters.viewMode, 'cases');
  assert.equal(listenerBCalls, bBeforeUnsub);

  controller.toggleShowAllHistory();
  assert.equal(controller.getSnapshot().showAllHistory, true);

  await controller.selectRun('run-1');
  const snapRunSelected = controller.getSnapshot();
  assert.deepEqual(snapRunSelected.selected, { kind: 'run', id: 'run-1' });
  assert.equal(snapRunSelected.runDetails['run-1']?.runId, 'run-1');

  await controller.loadArtifactSlice('run-1', 'report');
  const snapSlice1 = controller.getSnapshot();
  assert.equal(snapSlice1.artifactBuffers['run-1:report']?.content, 'PART_A');

  await controller.loadArtifactSlice('run-1', 'report');
  const snapSlice2 = controller.getSnapshot();
  assert.equal(snapSlice2.artifactBuffers['run-1:report']?.content, 'PART_APART_B');
  // 确认旧切片快照未被二次切片追加污染
  assert.equal(snapSlice1.artifactBuffers['run-1:report']?.content, 'PART_A');

  await controller.selectCase('case-1');
  assert.equal(controller.getSnapshot().caseDetails['case-1']?.caseId, 'case-1');

  await controller.stopCase('case-1');
  assert.ok(controller.getSnapshot().errorBanner?.includes('STALE_CONTROL'));

  // 4. clearSelection 幂等性：首次清空触发变更，重复清空保持同一引用且不重复通知
  controller.clearSelection();
  const snapCleared = controller.getSnapshot();
  assert.equal(snapCleared.selected, null);
  const callsAfterClear = listenerACalls;
  controller.clearSelection();
  assert.equal(listenerACalls, callsAfterClear);
  assert.equal(Object.is(controller.getSnapshot(), snapCleared), true);

  // 5. syncHostState：无变化不通知、有变化通知并推进快照
  assert.equal(controller.syncHostState({ isWideLayout: snapCleared.isWideLayout }), false);
  assert.equal(listenerACalls, callsAfterClear);
  assert.equal(controller.syncHostState({ isWideLayout: !snapCleared.isWideLayout }), true);
  assert.equal(listenerACalls, callsAfterClear + 1);
  assert.equal(controller.getSnapshot().isWideLayout, !snapCleared.isWideLayout);

  // 6. 回调内退订另一个订阅者：当轮不再调用已被退订的监听函数
  let secondCalled = false;
  let unsubSecond: (() => void) | null = null;
  const unsubFirst = controller.subscribe(() => {
    unsubSecond?.();
  });
  unsubSecond = controller.subscribe(() => {
    secondCalled = true;
  });
  controller.toggleShowAllHistory();
  assert.equal(secondCalled, false, '同轮通知中被前序监听退订的后续监听不得被调用');
  unsubFirst();

  // 7. disposed 后彻底停止通知且 subscribe 返回安全空函数
  const callsBeforeDispose = listenerACalls;
  disposed = true;
  controller.toggleShowAllHistory();
  assert.equal(listenerACalls, callsBeforeDispose);
  const noopUnsub = controller.subscribe(() => {
    throw new Error('disposed 后不应注册或触发订阅');
  });
  noopUnsub();
  unsubA();

  // 验证每次回调捕获到的快照版本严格单调递增
  for (let i = 1; i < seenSnapshots.length; i += 1) {
    assert.ok(seenSnapshots[i]!.version > seenSnapshots[i - 1]!.version);
  }
});

test('@ovsr/ui 导出纯 .ts 逻辑面并保持零运行期副作用（精确 29 个运行时导出）', async () => {
  const uiMod = await import('@ovsr/ui');
  assert.deepEqual(Object.keys(uiMod).sort(), [
    'TOOL_EVENTS_COLLAPSE_THRESHOLD',
    'applyHostThemeAndStyles',
    'attachBoardLifecycle',
    'attachHostModelContext',
    'buildAskHumanContextDraft',
    'buildCaseActionContextDraft',
    'buildRunSummaryContextDraft',
    'clearHostModelContext',
    'containsInternalToolToken',
    'createBoardController',
    'createInitialBoardState',
    'deriveAgyUsageSummaryDisplay',
    'deriveBlockingBlindVisual',
    'deriveCaseDeliverySummary',
    'deriveReviewLoopRail',
    'deriveRunDiffTabMode',
    'deriveRunReviewBasis',
    'deriveSalonConsensusMatrix',
    'deriveToolEventsSummary',
    'formatDeliveryAttemptReason',
    'formatReviewBasisDisplay',
    'formatUnavailableReviewBasisReason',
    'hasActiveBoardWork',
    'hasUpdateModelContextCapability',
    'openAuxFileView',
    'parseMarkdownAst',
    'parseReviewBasis',
    'toFileUri',
    'validateHostContextDraft',
  ]);
});

test('BoardViewSnapshot 承接全局计数、hasConversationContext 与 workerWarnings 清除/旧后端 null 回退', () => {
  const state = createInitialBoardState();
  const sInit = getBoardViewSnapshot(state);
  assert.equal(sInit.activeRunCount, null);
  assert.equal(sInit.activeCaseCount, null);
  assert.equal(sInit.waitingCaseCount, null);
  assert.equal(sInit.unresolvedUnknownCount, null);
  assert.equal(sInit.hasConversationContext, null);

  mergeBoardSnapshot(
    state,
    {
      instanceId: 'sc-1',
      runs: [],
      cases: [],
      activeRunCount: 2,
      activeCaseCount: 1,
      waitingCaseCount: 3,
      unresolvedUnknownCount: 4,
      hasConversationContext: false,
      workersStatus: 'fallback',
      workerWarnings: ['corrupt'],
    },
    'refresh',
  );
  const s1 = getBoardViewSnapshot(state);
  assert.equal(s1.activeRunCount, 2);
  assert.equal(s1.activeCaseCount, 1);
  assert.equal(s1.waitingCaseCount, 3);
  assert.equal(s1.unresolvedUnknownCount, 4);
  assert.equal(s1.hasConversationContext, false);
  assert.deepEqual(s1.workerWarnings, ['corrupt']);

  // 分页尾页省略计数时保留当前首屏计数，不误覆盖为 null
  mergeBoardSnapshot(state, { runs: [], nextCursor: null }, 'more_runs');
  const sMore = getBoardViewSnapshot(state);
  assert.equal(sMore.unresolvedUnknownCount, 4);
  assert.equal(sMore.hasConversationContext, false);

  // 新后端显式返回 0 与 [] 清空旧告警
  mergeBoardSnapshot(
    state,
    {
      runs: [],
      cases: [],
      activeRunCount: 0,
      activeCaseCount: 0,
      waitingCaseCount: 0,
      unresolvedUnknownCount: 0,
      hasConversationContext: true,
      workersStatus: 'ok',
      workerWarnings: [],
    },
    'refresh',
  );
  const sZero = getBoardViewSnapshot(state);
  assert.equal(sZero.activeRunCount, 0);
  assert.equal(sZero.unresolvedUnknownCount, 0);
  assert.equal(sZero.hasConversationContext, true);
  assert.deepEqual(sZero.workerWarnings, []);

  // 旧后端省略 workerWarnings 且 workersStatus === 'ok' 时仍清空告警，省略计数/hasConversationContext 回退 null
  mergeBoardSnapshot(
    state,
    { runs: [], cases: [], workersStatus: 'degraded', workerWarnings: ['stale_warn'] },
    'refresh',
  );
  assert.deepEqual(getBoardViewSnapshot(state).workerWarnings, ['stale_warn']);

  mergeBoardSnapshot(state, { runs: [], cases: [], workersStatus: 'ok' }, 'refresh');
  const sOldBackend = getBoardViewSnapshot(state);
  assert.deepEqual(sOldBackend.workerWarnings, []);
  assert.equal(sOldBackend.activeRunCount, null);
  assert.equal(sOldBackend.activeCaseCount, null);
  assert.equal(sOldBackend.waitingCaseCount, null);
  assert.equal(sOldBackend.unresolvedUnknownCount, null);
  assert.equal(sOldBackend.hasConversationContext, null);
});

test('迟到的分页尾页响应在保留新尾页追加的同时，绝不覆盖更新轮询的 KPI、告警与 asOf', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  state.filters = { ...state.filters, status: 'completed' };

  const slowPage2Slot: { resolve: ((value: McpToolResultLike) => void) | null } = { resolve: null };
  let refreshCount = 0;

  const app: McpAppLike = {
    async callServerTool({ name, arguments: args }) {
      assert.equal(name, 'overseer_board_list');
      if (typeof args?.['cursor'] === 'string') {
        return await new Promise<McpToolResultLike>((resolve) => {
          slowPage2Slot.resolve = resolve;
        });
      }
      refreshCount += 1;
      if (refreshCount === 1) {
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'inst-race',
              conversationId: 'conv-race',
              asOf: '2026-12-25T10:00:00.000Z',
              runs: [makeRun({ runId: 'run-page-1' })],
              cases: [],
              nextCursor: 'cursor-page-2',
              casesNextCursor: null,
              activeRunCount: 0,
              activeCaseCount: 0,
              waitingCaseCount: 0,
              unresolvedUnknownCount: 0,
              hasConversationContext: true,
              workersStatus: 'degraded',
              workerWarnings: ['broken'],
            },
          },
        };
      }
      return {
        structuredContent: {
          ok: true,
          data: {
            instanceId: 'inst-race',
            conversationId: 'conv-race',
            asOf: '2026-12-25T10:00:05.000Z',
            runs: [makeRun({ runId: 'run-page-1' })],
            cases: [],
            nextCursor: 'cursor-page-2',
            casesNextCursor: null,
            activeRunCount: 1,
            activeCaseCount: 1,
            waitingCaseCount: 1,
            unresolvedUnknownCount: 1,
            hasConversationContext: true,
            workersStatus: 'ok',
            workerWarnings: [],
          },
        },
      };
    },
  };

  const controller = createBoardController({
    app,
    state,
    onRender: () => {},
    isDisposed: () => false,
  });

  // 1. 首屏到达（带告警、0 waiting / 0 unknown）
  await controller.refreshList();
  assert.equal(controller.getSnapshot().waitingCaseCount, 0);
  assert.deepEqual(controller.getSnapshot().workerWarnings, ['broken']);

  // 2. 发起慢速分页尾页请求
  const morePromise = controller.loadMoreRuns();
  assert.ok(slowPage2Slot.resolve);

  // 3. 更新轮询先一步返回（waiting=1, unresolvedUnknown=1, warnings=[]）
  await controller.refreshList({ silent: true });
  assert.equal(controller.getSnapshot().waitingCaseCount, 1);
  assert.equal(controller.getSnapshot().unresolvedUnknownCount, 1);
  assert.deepEqual(controller.getSnapshot().workerWarnings, []);

  // 4. 迟到的旧分页尾页到达（携带旧的 waiting=0 / unknown=0 / ['broken'] 与旧 asOf）
  slowPage2Slot.resolve!({
    structuredContent: {
      ok: true,
      data: {
        instanceId: 'inst-race',
        conversationId: 'conv-race',
        asOf: '2026-12-25T10:00:01.000Z',
        runs: [makeRun({ runId: 'run-page-2' })],
        cases: [],
        nextCursor: null,
        casesNextCursor: null,
        activeRunCount: 0,
        activeCaseCount: 0,
        waitingCaseCount: 0,
        unresolvedUnknownCount: 0,
        hasConversationContext: false,
        workersStatus: 'degraded',
        workerWarnings: ['broken'],
      },
    },
  });
  await morePromise;

  const snap = controller.getSnapshot();
  assert.deepEqual(
    snap.runs.map((r) => r.runId),
    ['run-page-1', 'run-page-2'],
  );
  assert.equal(snap.waitingCaseCount, 1);
  assert.equal(snap.unresolvedUnknownCount, 1);
  assert.equal(snap.activeRunCount, 1);
  assert.equal(snap.hasConversationContext, true);
  assert.deepEqual(snap.workerWarnings, []);
  assert.equal(snap.asOf, '2026-12-25T10:00:05.000Z');
});

test('父 Case 被筛选排除时同段 publish 仍联动刷新父 Case 缓存解封 Run；详情失败重试保留来源且不被轮询清除', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  let published = false;
  let failMissingRun = true;
  let caseDetailFetches = 0;

  const blindCase = makeCase({
    caseId: 'case-filtered-pub',
    state: 'waiting',
    revision: 2,
    segment: 1,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 901 },
  });
  const blindRun = (isPublished: boolean) =>
    makeRun({
      runId: 'run-filtered-pub',
      caseId: 'case-filtered-pub',
      status: 'completed',
      triggerPostId: 901,
      hidden: !isPublished,
      blindPending: !isPublished,
      visibilityReason: isPublished ? undefined : 'blind_review_pending',
      preview: isPublished ? 'PUBLISHED_VISIBLE_TEXT' : null,
    });

  const app: McpAppLike = {
    async callServerTool({ name, arguments: args }) {
      if (name === 'overseer_board_list') {
        const statusFilter = args?.['status'];
        // 模拟筛选 status=closed 时父 waiting Case 被排除在列表之外
        const cases = statusFilter === 'closed' ? [] : [
          published
            ? { ...blindCase, revision: 3, blindReviewPending: false, blockingBlind: { blocked: false, state: null, solicitPostId: null } }
            : blindCase,
        ];
        return {
          structuredContent: {
            ok: true,
            data: { instanceId: 'inst-pub', conversationId: 'conv-pub', runs: [blindRun(published)], cases, nextCursor: null, casesNextCursor: null },
          },
        };
      }
      if (name === 'overseer_board_detail' && args?.['caseId'] === 'case-filtered-pub') {
        caseDetailFetches += 1;
        const c = published
          ? { ...blindCase, revision: 3, blindReviewPending: false, blockingBlind: { blocked: false, state: null, solicitPostId: null } }
          : blindCase;
        return {
          structuredContent: {
            ok: true,
            data: {
              ...c, id: c.caseId, brief: 'b', actorSubject: 'host', config: {}, members: [], returnHolds: {}, currentV: 1, currentQ: 901,
              posts: [
                { id: 901, caseId: c.caseId, segment: 1, kind: 'solicit', fromMember: 'host', toMembers: ['rev'], refPostId: null, sourceRunId: null, requestId: null, receipt: null, createdAt: '2026-12-25T00:00:00.000Z', payload: { independentReview: true } },
                ...(published ? [{ id: 902, caseId: c.caseId, segment: 1, kind: 'gather', fromMember: null, toMembers: null, refPostId: 901, sourceRunId: null, requestId: null, receipt: null, createdAt: '2026-12-25T00:00:01.000Z', payload: { replies: [] } }] : []),
              ],
              runs: [blindRun(published)],
              workspaces: [],
            },
          },
        };
      }
      if (name === 'overseer_board_detail' && args?.['runId'] === 'run-filtered-pub') {
        return { structuredContent: { ok: true, data: { ...blindRun(published), projectRoot: '/demo', caseState: 'waiting', workspace: null } } };
      }
      if (name === 'overseer_board_detail' && args?.['runId'] === 'run-fail-retry') {
        if (failMissingRun) {
          return { structuredContent: { ok: false, error: { code: 'NOT_FOUND', message: 'not ready' } } };
        }
        return { structuredContent: { ok: true, data: { ...makeRun({ runId: 'run-fail-retry', caseId: 'case-filtered-pub' }), projectRoot: '/demo', caseState: 'waiting', workspace: null } } };
      }
      return { structuredContent: { ok: false, error: { code: 'UNKNOWN', message: 'unknown' } } };
    },
  };

  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });
  await controller.refreshList();
  // 1. 仅查看并缓存盲审父 Case，不提前选中子 Run
  await controller.selectCase('case-filtered-pub');
  assert.equal(caseDetailFetches, 1);
  // 2. 切换 status=closed 排除父 Case，随后同段 publish 并轮询，再首次选中该 Run
  await controller.updateFilters({ status: 'closed' });
  assert.equal(controller.getSnapshot().cases.length, 0);
  published = true;
  await controller.refreshList({ silent: true });
  assert.ok(controller.getSnapshot().staleCaseDetailIds.includes('case-filtered-pub'));
  await controller.selectRun('run-filtered-pub');
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(caseDetailFetches >= 2, '父 Case 被筛选排除后首次选中已公开 Run 必须联动重拉父 Case 详情解封');
  assert.equal(controller.getSnapshot().caseDetails['case-filtered-pub']?.blockingBlind.blocked, false);
  assert.equal(controller.getSnapshot().runDetails['run-filtered-pub']?.preview, 'PUBLISHED_VISIBLE_TEXT');

  // 从 Case runs Tab 钻入失败 Run：后台轮询成功清 errorBanner 后 detailError 保留，且带来源重试保留 originCaseId/originCaseTab
  await controller.selectCase('case-filtered-pub');
  controller.setCaseTab('runs');
  await controller.selectRun('run-fail-retry', { fromCaseId: 'case-filtered-pub' });
  assert.ok(controller.getSnapshot().detailError?.includes('not ready'));
  await controller.refreshList({ silent: true });
  assert.equal(controller.getSnapshot().errorBanner, null);
  assert.ok(controller.getSnapshot().detailError?.includes('not ready'));

  failMissingRun = false;
  await controller.selectRun('run-fail-retry', {
    fromCaseId: controller.getSnapshot().originCaseId!,
    fromCaseTab: controller.getSnapshot().originCaseTab,
  });
  assert.equal(controller.getSnapshot().detailError, null);
  assert.equal(controller.getSnapshot().originCaseId, 'case-filtered-pub');
  assert.equal(controller.getSnapshot().originCaseTab, 'runs');
});
