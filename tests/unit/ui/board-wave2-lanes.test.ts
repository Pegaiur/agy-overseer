// tests/unit/ui/board-wave2-lanes.test.ts — Wave 2 根会话泳道分组、OVSR 内部标题（盲审零泄漏）、历史折叠保活与分页总数纯单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardCompactCaseProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import { createBoardController, createInitialBoardState } from '@ovsr/ui';
import {
  deriveBoardLanes,
  getBoardViewSnapshot,
  mergeBoardSnapshot,
  normalizeConversationId,
  toConversationDomKey,
} from '../../../packages/ui/src/state-store.ts';

function makeRun(
  overrides: Partial<BoardRunProjection> & { runId: string; caseId?: string },
): BoardRunProjection {
  const ts = overrides.updatedAt ?? '2026-12-25T10:00:00.000Z';
  return {
    id: overrides.runId,
    caseId: overrides.caseId ?? 'case-1',
    caseTemplate: 'review_loop',
    caseTitle: null,
    segment: 1,
    triggerPostId: null,
    memberId: 'author',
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
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    endedAt: ts,
    releasedAt: ts,
    projectId: 'proj-1',
    conversationId: 'conv-current-1234',
    canStop: false,
    hasScene: true,
    canOpenScene: true,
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
    ...overrides,
  };
}

function makeCase(
  overrides: Partial<BoardCompactCaseProjection> & { caseId: string },
): BoardCompactCaseProjection {
  const ts = overrides.updatedAt ?? '2026-12-25T10:00:00.000Z';
  return {
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: '/demo/repo',
    title: overrides.caseId,
    state: 'closed',
    reason: 'done',
    revision: 2,
    segment: 1,
    waitId: `${overrides.caseId}.s1`,
    remainingRuns: 3,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: { class: 'converged', reason: 'done', suggestedActions: [] },
    activeRunCount: 0,
    conversationId: 'conv-current-1234',
    createdAt: ts,
    updatedAt: ts,
    closedAt: ts,
    ...overrides,
  };
}

test('无碰撞泳道键、活跃全展置顶排序与实时状态统计去重', () => {
  assert.equal(normalizeConversationId(null), null);
  assert.equal(normalizeConversationId('   '), null);
  assert.equal(normalizeConversationId('  conv-1  '), 'conv-1');
  assert.equal(toConversationDomKey(null), 'unknown');
  assert.equal(toConversationDomKey('unknown'), 'conv:unknown');
  assert.notEqual(toConversationDomKey(null), toConversationDomKey('unknown'));

  const state = createInitialBoardState();
  state.conversationId = 'conv-curr-abcdef01';
  state.cases = [
    makeCase({
      caseId: 'c-other-act',
      title: '其他会话运行中协作',
      state: 'running',
      conversationId: 'conv-other-99999999',
      updatedAt: '2026-12-25T12:00:00.000Z',
    }),
    makeCase({
      caseId: 'c-curr-wait',
      title: '本会话待裁决协作',
      state: 'waiting',
      conversationId: 'conv-curr-abcdef01',
      unresolvedRunIds: ['r-unk-1'],
      updatedAt: '2026-12-25T11:00:00.000Z',
    }),
    makeCase({
      caseId: 'c-null-act',
      title: '无会话 ID 活跃协作',
      state: 'running',
      conversationId: null,
      updatedAt: '2026-12-25T13:00:00.000Z',
    }),
  ];
  state.runs = [
    makeRun({
      runId: 'r-curr-run',
      caseId: 'c-curr-wait',
      status: 'running',
      conversationId: 'conv-curr-abcdef01',
      updatedAt: '2026-12-25T11:05:00.000Z',
    }),
    makeRun({
      runId: 'r-unk-1',
      caseId: 'c-curr-wait',
      status: 'unknown',
      releasedAt: null,
      conversationId: 'conv-curr-abcdef01',
      updatedAt: '2026-12-25T11:02:00.000Z',
    }),
  ];

  const lanes = deriveBoardLanes(state);
  assert.deepEqual(
    lanes.activeLanes.map((l) => l.domKey),
    ['conv:conv-curr-abcdef01', 'conv:conv-other-99999999', 'unknown'],
    '活跃区必须本会话置顶、其余非空会话按时间倒序、无会话置底',
  );
  const currLane = lanes.activeLanes[0]!;
  assert.equal(currLane.isCurrentConv, true);
  assert.equal(currLane.tagLabel, '本会话');
  assert.equal(currLane.derivedTitle, '本会话待裁决协作');
  assert.equal(currLane.shortId, 'conv-cur');
  assert.equal(currLane.runningCount, 1);
  assert.equal(currLane.waitingCount, 1);
  assert.equal(currLane.unknownCount, 1, '同未释放 unknown ID 在 Case 与 Run 间去重为 1');

  const otherLane = lanes.activeLanes[1]!;
  assert.equal(otherLane.isCurrentConv, false);
  assert.equal(otherLane.tagLabel, 'OVSR');
  assert.equal(otherLane.derivedTitle, '其他会话运行中协作');

  const unknownLane = lanes.activeLanes[2]!;
  assert.equal(unknownLane.conversationId, null);
  assert.equal(unknownLane.displayTitle, '其他记录');
  assert.equal(unknownLane.tooltip, '其他记录（缺少会话标识）');
});

test('OVSR 内部标题派生严禁从盲审隐藏 Run 提取，无非盲审标题时回退短 ID 格式', () => {
  const state = createInitialBoardState();
  state.conversationId = 'aaaaaaaa-1111-2222-3333-444444444444';
  state.cases = [
    makeCase({
      caseId: 'c-blind-only',
      title: 'BLIND_CASE_SHOULD_NOT_DERIVE',
      state: 'waiting',
      blindReviewPending: true,
      blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 50 },
      conversationId: 'aaaaaaaa-1111-2222-3333-444444444444',
    }),
  ];
  state.runs = [
    makeRun({
      runId: 'r-blind-explicit',
      caseId: 'c-blind-only',
      status: 'running',
      hidden: true,
      blindPending: true,
      caseTitle: 'SECRET_BLIND_EXPLICIT_TITLE',
      conversationId: 'aaaaaaaa-1111-2222-3333-444444444444',
    }),
    makeRun({
      runId: 'r-blind-linked',
      caseId: 'c-blind-only',
      triggerPostId: 50,
      status: 'completed',
      caseTitle: 'SECRET_BLIND_LINKED_TITLE',
      conversationId: 'bbbbbbbb-9999-8888-7777-666666666666',
    }),
    makeRun({
      runId: 'r-public-run-title',
      caseId: 'c-external-not-in-page',
      status: 'completed',
      caseTitle: '非盲审 Run 派生标题',
      conversationId: 'cccccccc-0000-0000-0000-000000000000',
    }),
  ];

  const lanes = deriveBoardLanes(state);
  const currActive = lanes.activeLanes.find((l) => l.domKey === 'conv:aaaaaaaa-1111-2222-3333-444444444444')!;
  assert.equal(currActive.derivedTitle, null);
  assert.equal(currActive.displayTitle, '本会话 · aaaaaaaa');

  const linkedHist = lanes.historyLanes.find((l) => l.domKey === 'conv:bbbbbbbb-9999-8888-7777-666666666666')!;
  assert.equal(linkedHist.derivedTitle, null, '关联 triggerPostId 盲审隐藏 Run 严禁泄漏 caseTitle');
  assert.equal(linkedHist.displayTitle, 'OVSR · bbbbbbbb');

  const pubHist = lanes.historyLanes.find((l) => l.domKey === 'conv:cccccccc-0000-0000-0000-000000000000')!;
  assert.equal(pubHist.derivedTitle, '非盲审 Run 派生标题');
  assert.equal(pubHist.displayTitle, '非盲审 Run 派生标题');
});

test('历史泳道排序、默认折叠策略、选中项自动展开保活（含第 7 条）、单泳道切换与上下文切换重置', () => {
  const state = createInitialBoardState();
  state.conversationId = 'conv-curr';

  // 构造 4 个历史泳道：本会话（7条）、最近 OVSR（2条）、更早 OVSR（1条）、其他记录（1条）
  const currCases = Array.from({ length: 7 }, (_, i) =>
    makeCase({
      caseId: `c-curr-${i + 1}`,
      title: `本会话历史 ${i + 1}`,
      state: 'closed',
      conversationId: 'conv-curr',
      updatedAt: `2026-12-25T10:0${6 - i}:00.000Z`,
    }),
  );
  const recentOvsr = [
    makeCase({
      caseId: 'c-ovsr-recent-1',
      title: '最近 OVSR 会话',
      state: 'closed',
      conversationId: 'conv-ovsr-new',
      updatedAt: '2026-12-25T09:00:00.000Z',
    }),
  ];
  const olderOvsr = [
    makeCase({
      caseId: 'c-ovsr-old-1',
      title: '更早 OVSR 会话',
      state: 'closed',
      conversationId: 'conv-ovsr-old',
      updatedAt: '2026-12-25T08:00:00.000Z',
    }),
  ];
  const unknownConv = [
    makeCase({
      caseId: 'c-null-hist-1',
      title: '孤儿历史协作',
      state: 'closed',
      conversationId: null,
      updatedAt: '2026-12-25T11:00:00.000Z', // 即使最新，其他记录仍置底
    }),
  ];

  mergeBoardSnapshot(
    state,
    {
      instanceId: 'sc-w2',
      conversationId: 'conv-curr',
      runs: [],
      cases: [...currCases, ...recentOvsr, ...olderOvsr, ...unknownConv],
      totalRunCount: 12,
      totalCaseCount: 15,
      nextCursor: 'cur-r',
      casesNextCursor: 'cur-c',
    },
    'refresh',
  );

  const controller = createBoardController({
    app: {},
    state,
    onRender: () => {},
    isDisposed: () => false,
  });

  const snap0 = controller.getSnapshot();
  assert.equal(snap0.totalRunCount, 12);
  assert.equal(snap0.totalCaseCount, 15);
  assert.equal(snap0.historyLaneOverrides instanceof Map, false);
  assert.throws(() => {
    (snap0.lanes.historyLanes as unknown as unknown[]).push({});
  }, TypeError);

  assert.deepEqual(
    snap0.lanes.historyLanes.map((l) => [l.domKey, l.mode, l.items.length, l.hiddenCount]),
    [
      ['conv:conv-curr', 'recent', 5, 2],
      ['conv:conv-ovsr-new', 'recent', 1, 0],
      ['conv:conv-ovsr-old', 'collapsed', 0, 1],
      ['unknown', 'collapsed', 0, 1],
    ],
  );

  // 1. 选中折叠中的更早历史泳道项 -> 自动展开并保活
  state.selected = { kind: 'case', id: 'c-ovsr-old-1' };
  state.stateVersion += 1;
  const snapSelCollapsed = controller.getSnapshot();
  const oldLaneAfterSel = snapSelCollapsed.lanes.historyLanes.find((l) => l.domKey === 'conv:conv-ovsr-old')!;
  assert.equal(oldLaneAfterSel.mode, 'recent');
  assert.equal(oldLaneAfterSel.hasSelected, true);
  assert.deepEqual(oldLaneAfterSel.items.map((i) => i.id), ['c-ovsr-old-1']);

  // 2. 选中本会话第 7 条（超出近 5 条窗口）-> 保持 'recent' 但保活第 7 条卡片！
  state.selected = { kind: 'case', id: 'c-curr-7' };
  state.stateVersion += 1;
  const snapSel7 = controller.getSnapshot();
  const currLaneSel7 = snapSel7.lanes.historyLanes.find((l) => l.domKey === 'conv:conv-curr')!;
  assert.equal(currLaneSel7.mode, 'recent');
  assert.equal(currLaneSel7.items.length, 6);
  assert.equal(currLaneSel7.items.some((i) => i.id === 'c-curr-7'), true);
  assert.equal(currLaneSel7.hiddenCount, 1);

  // 3. setHistoryLaneMode('all' / 'recent') 与 toggleHistoryLane
  state.selected = null;
  state.stateVersion += 1;
  controller.setHistoryLaneMode('conv:conv-curr', 'all');
  assert.equal(
    controller.getSnapshot().lanes.historyLanes.find((l) => l.domKey === 'conv:conv-curr')?.items.length,
    7,
  );
  controller.setHistoryLaneMode('conv:conv-curr', 'recent');
  assert.equal(
    controller.getSnapshot().lanes.historyLanes.find((l) => l.domKey === 'conv:conv-curr')?.items.length,
    5,
  );

  controller.toggleHistoryLane('unknown');
  assert.equal(
    controller.getSnapshot().lanes.historyLanes.find((l) => l.domKey === 'unknown')?.mode,
    'recent',
  );
  controller.toggleHistoryLane('unknown');
  assert.equal(
    controller.getSnapshot().lanes.historyLanes.find((l) => l.domKey === 'unknown')?.mode,
    'collapsed',
  );

  // 4. showAllHistory=true 时未覆写泳道全展，单独覆写仍优先生效
  controller.toggleShowAllHistory();
  assert.equal(controller.getSnapshot().showAllHistory, true);
  assert.equal(
    controller.getSnapshot().lanes.historyLanes.every((l) => l.mode === 'all'),
    true,
  );
  controller.toggleHistoryLane('conv:conv-ovsr-old');
  assert.equal(
    controller.getSnapshot().lanes.historyLanes.find((l) => l.domKey === 'conv:conv-ovsr-old')?.mode,
    'collapsed',
  );

  // 5. 分页尾页省略 totalRunCount/totalCaseCount 时不误清空首屏总数；切换上下文清空总数与 historyLaneOverrides；旧后端省略回退 null
  mergeBoardSnapshot(state, { runs: [], nextCursor: null }, 'more_runs');
  assert.equal(controller.getSnapshot().totalRunCount, 12);
  assert.equal(controller.getSnapshot().totalCaseCount, 15);

  mergeBoardSnapshot(
    state,
    { instanceId: 'sc-w2', conversationId: 'conv-switched-new', runs: [], cases: [] },
    'refresh',
  );
  const snapSwitched = controller.getSnapshot();
  assert.equal(snapSwitched.totalRunCount, null);
  assert.equal(snapSwitched.totalCaseCount, null);
  assert.deepEqual(snapSwitched.historyLaneOverrides, {});
});

test('仅有单一「其他记录」历史泳道时默认展开 recent 而非折叠', () => {
  const state = createInitialBoardState();
  state.cases = [
    makeCase({ caseId: 'c-only-null', state: 'closed', conversationId: null }),
  ];
  const lanes = deriveBoardLanes(state);
  assert.equal(lanes.historyLanes.length, 1);
  assert.equal(lanes.historyLanes[0]!.domKey, 'unknown');
  assert.equal(lanes.historyLanes[0]!.mode, 'recent');
  assert.equal(lanes.historyLanes[0]!.items.length, 1);
});

test('会话经显式 null 切换（A -> null -> B）完整重置列表/游标/详情/选中与泳道覆写，且旧后端省略 conversationId 不误重置', () => {
  const state = createInitialBoardState();

  // 1. 会话 A 首屏 + 加载第二页 + 选中 a2 + 缓存详情 + 泳道覆写
  mergeBoardSnapshot(
    state,
    {
      conversationId: 'conv-A',
      hasConversationContext: true,
      runs: [makeRun({ runId: 'a1', caseId: 'ca1', conversationId: 'conv-A' })],
      cases: [makeCase({ caseId: 'ca1', conversationId: 'conv-A' })],
      nextCursor: 'A1',
      casesNextCursor: null,
      totalRunCount: 2,
      totalCaseCount: 1,
    },
    'refresh',
  );
  mergeBoardSnapshot(
    state,
    {
      conversationId: 'conv-A',
      runs: [makeRun({ runId: 'a2', caseId: 'ca1', conversationId: 'conv-A' })],
      nextCursor: 'A2',
    },
    'more_runs',
  );
  state.selected = { kind: 'run', id: 'a2' };
  state.runDetails.set('a2', {
    ...makeRun({ runId: 'a2', caseId: 'ca1', conversationId: 'conv-A' }),
    projectRoot: '/demo',
    caseState: 'closed',
    workspace: null,
  });
  state.historyLaneOverrides.set('conv:conv-A', 'all');

  // 旧后端省略 conversationId（undefined）时不得触发上下文重置
  const legacyRes = mergeBoardSnapshot(
    state,
    {
      runs: [makeRun({ runId: 'a1', caseId: 'ca1', conversationId: 'conv-A' })],
      cases: [makeCase({ caseId: 'ca1', conversationId: 'conv-A' })],
      nextCursor: 'A1',
      casesNextCursor: null,
    },
    'refresh',
  );
  assert.equal(legacyRes.contextChanged, false);
  assert.equal(state.conversationId, 'conv-A');
  assert.deepEqual(state.runs.map((r) => r.runId), ['a1', 'a2']);
  assert.deepEqual(state.selected, { kind: 'run', id: 'a2' });

  // 迟到尾页携带显式 null 与当前 conv-A 不匹配 -> 直接丢弃
  const mismatchedTail = mergeBoardSnapshot(
    state,
    { conversationId: null, runs: [makeRun({ runId: 'c-bad', conversationId: null })], nextCursor: 'N1' },
    'more_runs',
  );
  assert.equal(mismatchedTail.applied, false);
  assert.deepEqual(state.runs.map((r) => r.runId), ['a1', 'a2']);

  // 2. Refresh 显式收到 conversationId: null -> 完整上下文重置（清空 A 的列表/尾页/游标/详情/选中/覆写）
  const toNullRes = mergeBoardSnapshot(
    state,
    {
      conversationId: null,
      hasConversationContext: false,
      runs: [makeRun({ runId: 'c1', caseId: 'cc1', conversationId: null })],
      cases: [],
      nextCursor: 'N2',
      casesNextCursor: null,
      totalRunCount: 2,
      totalCaseCount: 0,
    },
    'refresh',
  );
  assert.equal(toNullRes.contextChanged, true);
  assert.equal(state.conversationId, null);
  assert.equal(state.conversationContextEstablished, true);
  assert.deepEqual(state.runs.map((r) => r.runId), ['c1']);
  assert.equal(state.nextCursor, 'N2');
  assert.equal(state.hasLoadedRunTail, false);
  assert.equal(state.selected, null);
  assert.equal(state.runDetails.size, 0);
  assert.equal(state.historyLaneOverrides.size, 0);

  // 在 null 上下文加载尾页并选中 c1
  mergeBoardSnapshot(
    state,
    { conversationId: null, runs: [makeRun({ runId: 'c2', caseId: 'cc1', conversationId: null })], nextCursor: 'N3' },
    'more_runs',
  );
  state.selected = { kind: 'run', id: 'c1' };

  // 3. Refresh 从已建立的 null 切换到 conv-B -> 再次触发完整上下文重置，绝不混入 c1/c2 或旧游标 N3
  const toBRes = mergeBoardSnapshot(
    state,
    {
      conversationId: 'conv-B',
      hasConversationContext: true,
      runs: [makeRun({ runId: 'b1', caseId: 'cb1', conversationId: 'conv-B' })],
      cases: [],
      nextCursor: 'B2',
      casesNextCursor: null,
      totalRunCount: 2,
      totalCaseCount: 0,
    },
    'refresh',
  );
  assert.equal(toBRes.contextChanged, true);
  assert.equal(state.conversationId, 'conv-B');
  assert.deepEqual(state.runs.map((r) => r.runId), ['b1']);
  assert.equal(state.nextCursor, 'B2');
  assert.equal(state.hasLoadedRunTail, false);
  assert.equal(state.selected, null);
  assert.equal(state.totalRunCount, 2);
});

test('scope=conversation 在会话上下文丢失（hasConversationContext=false / conversationId=null）时降级回 all 并拒绝错配尾页', () => {
  const state = createInitialBoardState();
  mergeBoardSnapshot(
    state,
    {
      conversationId: 'conv-A',
      hasConversationContext: true,
      runs: [makeRun({ runId: 'a1', caseId: 'ca1', conversationId: 'conv-A' })],
      cases: [makeCase({ caseId: 'ca1', conversationId: 'conv-A', state: 'running' })],
      nextCursor: 'A1',
      casesNextCursor: 'CA1',
    },
    'refresh',
  );
  state.filters = { ...state.filters, scope: 'conversation' };
  state.committedFilters = { ...state.filters };

  // 在 scope=conversation 期间收到 hasConversationContext=false 的尾页应直接丢弃
  const badTail = mergeBoardSnapshot(
    state,
    {
      hasConversationContext: false,
      runs: [makeRun({ runId: 'b-leak', caseId: 'cb1', conversationId: 'conv-B' })],
      nextCursor: 'ALL2',
    },
    'more_runs',
  );
  assert.equal(badTail.applied, false);
  assert.equal(state.filters.scope, 'conversation');

  // 刷新收到 conversationId=null / hasConversationContext=false -> 完整重置并降级 scope 到 all
  const lost = mergeBoardSnapshot(
    state,
    {
      conversationId: null,
      hasConversationContext: false,
      runs: [
        makeRun({ runId: 'a1', caseId: 'ca1', conversationId: 'conv-A' }),
        makeRun({ runId: 'b1', caseId: 'cb1', conversationId: 'conv-B' }),
      ],
      cases: [
        makeCase({ caseId: 'ca1', conversationId: 'conv-A', state: 'running' }),
        makeCase({ caseId: 'cb1', conversationId: 'conv-B', state: 'running' }),
      ],
      nextCursor: 'ALL1',
      casesNextCursor: 'CALL1',
    },
    'refresh',
  );
  assert.equal(lost.applied, true);
  assert.equal(lost.contextChanged, true);
  assert.equal(state.filters.scope, 'all');
  assert.equal(state.committedFilters.scope, 'all');
  assert.equal(state.hasConversationContext, false);
  assert.equal(state.nextCursor, 'ALL1');
  assert.equal(state.casesNextCursor, 'CALL1');
});

test('活跃泳道头未停稳 unknown 计数在混合/协作/运行视图一致去重（运行视图不漏计同会话未释放 unknown Run）', () => {
  const conv = 'conv-unk-11112222';
  const runningCase = makeCase({
    caseId: 'case-live-unk',
    title: '含未停稳占位的会话',
    state: 'running',
    conversationId: conv,
    activeRunCount: 1,
    unresolvedRunIds: ['run-unk-1'],
  });
  const runningRun = makeRun({
    runId: 'run-live-1',
    caseId: 'case-live-unk',
    status: 'running',
    conversationId: conv,
    updatedAt: '2026-12-25T10:02:00.000Z',
  });
  const unknownRun = makeRun({
    runId: 'run-unk-1',
    caseId: 'case-live-unk',
    status: 'unknown',
    releasedAt: null,
    conversationId: conv,
    updatedAt: '2026-12-25T10:01:00.000Z',
  });
  const releasedUnknownRun = makeRun({
    runId: 'run-unk-released',
    caseId: 'case-live-unk',
    status: 'unknown',
    releasedAt: '2026-12-25T10:01:30.000Z',
    conversationId: conv,
    updatedAt: '2026-12-25T10:01:30.000Z',
  });

  for (const viewMode of ['mixed', 'cases', 'runs'] as const) {
    const lanes = deriveBoardLanes({
      runs: [runningRun, unknownRun, releasedUnknownRun],
      cases: [runningCase],
      filters: { scope: 'all', viewMode, projectId: '', adapter: '', status: '', threadId: '' },
      selected: null,
      conversationId: conv,
      showAllHistory: false,
    });
    assert.equal(lanes.activeLanes.length, 1, `${viewMode} 视图应有 1 个活跃泳道`);
    assert.equal(
      lanes.activeLanes[0]!.unknownCount,
      1,
      `${viewMode} 视图活跃泳道头必须去重统计同会话未释放 unknown 为 1（不漏计且不含已释放）`,
    );
  }
});
