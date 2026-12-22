// 看板状态模型单元测试（纯浏览器模块，跨平台洁净，v4 cases / caseOnly / workspaces 计数）。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applySnapshotToState,
  buildListArgs,
  compareCaseVersion,
  createBoardState,
  hasCaseSummaryChanged,
  needsCaseDetailRefresh,
  needsRunDetailRefresh,
  pickAuthoritativeCase,
  resetDetailFields,
  sortWorkspaces,
  worktreeObservationKey,
  worktreeRetentionItemKey,
} from '../../../src/ui/state-store.mjs';

test('1. 看板默认对话过滤为「全部对话」（all），手动切换至「当前对话」及切回全链路一致', () => {
  const state = createBoardState();
  assert.equal(state.scopeFilter, 'all', '初始 scopeFilter 必须为 all');
  assert.equal(state.caseOnly, false, '初始 caseOnly 必须为 false');

  // 尚未拿到完整列表与 conversationId 时，首轮拉取也应请求 scope: 'all'
  assert.deepEqual(buildListArgs(state), { scope: 'all' });

  // 拿到带 conversationId 的完整快照后，默认仍保持 scope: 'all'
  state.hasFullList = true;
  state.snapshot = { conversationId: 'conv-12345678', projects: ['proj-1'], runs: [], cases: [] };
  assert.deepEqual(buildListArgs(state), { scope: 'all' });

  // 用户手动切到「当前对话」-> 拉取 scope: 'conversation'
  state.scopeFilter = 'conversation';
  assert.deepEqual(buildListArgs(state), { scope: 'conversation' });

  // 当完整列表确认无 conversationId 时，即使选 conversation 也会安全回落 all
  state.snapshot = { conversationId: null, projects: ['proj-1'], runs: [], cases: [] };
  assert.deepEqual(buildListArgs(state), { scope: 'all' });

  // 用户切回「全部对话」-> 恢复 scope: 'all' 并正确透传其余筛选条件与游标
  state.snapshot = { conversationId: 'conv-12345678', projects: ['proj-1'], runs: [], cases: [] };
  state.scopeFilter = 'all';
  state.projectFilter = 'proj-1';
  state.adapterFilter = 'codex-gpt';
  state.threadFilter = 'thr-1';
  assert.deepEqual(buildListArgs(state, 'cur-2'), {
    scope: 'all',
    projectId: 'proj-1',
    adapter: 'codex-gpt',
    threadId: 'thr-1',
    cursor: 'cur-2',
  });
});

test('2a. applySnapshotToState 在 isFullReplace=true（筛选切换）时严禁跨筛选保活已选中的 Run 并清除旧选中态', () => {
  const state = createBoardState();
  const baseSnap = {
    instanceId: 'inst-1',
    conversationId: 'conv-cur',
    projects: ['proj-1'],
    runs: [
      { runId: 'r-cur', conversationId: 'conv-cur', status: 'completed', updatedAt: 2000 },
      { runId: 'r-other', conversationId: 'conv-other', status: 'completed', updatedAt: 3000 },
    ],
    cases: [],
    nextCursor: 'cur-old',
  };
  applySnapshotToState(state, baseSnap, 1, { isFullReplace: true, markFullList: true });
  state.selectedRunId = 'r-other';
  state.loadedExtraPages = true;
  state.extraTailCursor = 'cur-extra';

  const filteredSnap = {
    instanceId: 'inst-1',
    conversationId: 'conv-cur',
    projects: ['proj-1'],
    runs: [{ runId: 'r-cur', conversationId: 'conv-cur', status: 'completed', updatedAt: 2000 }],
    cases: [],
    nextCursor: 'cur-conv-2',
  };
  const res = applySnapshotToState(state, filteredSnap, 2, { isFullReplace: true, markFullList: true });
  assert.equal(res.applied, true);
  assert.equal(res.verifyRunId, null, '筛选切换完整替换不得触发滑出核实');
  assert.deepEqual(state.snapshot.runs.map((r) => r.runId), ['r-cur']);
  assert.equal(state.selectedRunId, null);
  assert.equal(state.loadedExtraPages, false);
  assert.equal(state.extraTailCursor, null);
});

test('2b. applySnapshotToState 在 isFullReplace=true（筛选切换）时清除不属于新列表的旧选中 Case', () => {
  const state = createBoardState();
  const baseSnap = {
    instanceId: 'inst-1',
    conversationId: 'conv-cur',
    projects: ['proj-1'],
    runs: [{ runId: 'r-cur', conversationId: 'conv-cur', status: 'completed', updatedAt: 2000 }],
    cases: [{ caseId: 'c-other', template: 'salon', conversationId: 'conv-other', state: 'closed', revision: 1, segment: 1, updatedAt: 2500 }],
    nextCursor: 'cur-old',
  };
  applySnapshotToState(state, baseSnap, 1, { isFullReplace: true, markFullList: true });
  state.selectedCaseId = 'c-other';

  const filteredSnap = {
    instanceId: 'inst-1',
    conversationId: 'conv-cur',
    projects: ['proj-1'],
    runs: [{ runId: 'r-cur', conversationId: 'conv-cur', status: 'completed', updatedAt: 2000 }],
    cases: [],
    nextCursor: 'cur-conv-2',
  };
  const res = applySnapshotToState(state, filteredSnap, 2, { isFullReplace: true, markFullList: true });
  assert.equal(res.applied, true);
  assert.equal(state.selectedCaseId, null, '不属于新筛选的旧 Case 选中态必须清理');
  assert.equal(state.snapshot.cases.length, 0);
});

test('3. worktreeState 与 worktreeRetentionItem / blindPending 变化触发详情刷新并清理陈旧复核标记', () => {
  assert.equal(worktreeRetentionItemKey(undefined), 'absent');
  assert.equal(worktreeRetentionItemKey(null), 'null');
  assert.equal(worktreeRetentionItemKey('bad'), 'invalid');
  assert.equal(
    worktreeRetentionItemKey({ group: 'protected', primaryProtection: 'changed' }),
    worktreeRetentionItemKey({ primaryProtection: 'changed', group: 'protected' }),
  );
  assert.notEqual(
    worktreeRetentionItemKey({ primaryProtection: 'changed' }),
    worktreeRetentionItemKey({ group: 'protected', primaryProtection: 'changed' }),
  );
  assert.notEqual(
    worktreeObservationKey({ worktreeState: 'available' }),
    worktreeObservationKey({}),
  );
  assert.notEqual(
    worktreeObservationKey({ worktreeState: 'cleaned' }),
    worktreeObservationKey({ worktreeState: 'available' }),
  );

  const state = createBoardState();
  const baseRun = {
    runId: 'r-wt-1',
    isolation: 'worktree',
    status: 'completed',
    updatedAt: 5000,
    worktreeState: 'available',
    worktreeRetentionItem: { group: 'within', primaryProtection: null },
  };
  applySnapshotToState(
    state,
    { instanceId: 'inst-1', conversationId: null, projects: ['p1'], runs: [baseRun], cases: [] },
    1,
    { isFullReplace: true, markFullList: true },
  );
  state.selectedRunId = 'r-wt-1';
  state.selectedDetail = { run: { ...baseRun } };
  state.lastDetailCheckedListVersion = {
    runId: 'r-wt-1',
    updatedAt: 5000,
    status: 'completed',
    worktreeObsKey: 'unchecked|absent',
    canStop: false,
  };

  assert.equal(needsRunDetailRefresh(state), null);

  state.snapshot = {
    ...state.snapshot,
    runs: [{ ...baseRun, worktreeState: 'missing', worktreeRetentionItem: { group: 'unknown', primaryProtection: null } }],
  };
  assert.equal(needsRunDetailRefresh(state), 'r-wt-1');

  state.snapshot = {
    ...state.snapshot,
    runs: [{ ...baseRun, worktreeRetentionItem: { group: 'protected', primaryProtection: 'changed' } }],
  };
  assert.equal(needsRunDetailRefresh(state), 'r-wt-1');

  state.snapshot = {
    ...state.snapshot,
    runs: [{ ...baseRun, blindPending: true, hidden: true }],
  };
  assert.equal(needsRunDetailRefresh(state), 'r-wt-1');

  const legacyRun = { runId: 'r-wt-legacy', isolation: 'worktree', status: 'completed', updatedAt: 6000 };
  state.snapshot = { ...state.snapshot, runs: [legacyRun] };
  state.selectedRunId = 'r-wt-legacy';
  state.selectedDetail = { run: { ...legacyRun } };
  assert.equal(needsRunDetailRefresh(state), null);

  state.lastDetailCheckedListVersion = { runId: 'r-wt-legacy', updatedAt: 6000, status: 'completed', worktreeObsKey: 'unchecked|absent', canStop: false };
  resetDetailFields(state, { clearSelection: false });
  assert.equal(state.lastDetailCheckedListVersion, null);

  state.lastDetailCheckedListVersion = { runId: 'r-wt-legacy', updatedAt: 6000, status: 'completed', worktreeObsKey: 'unchecked|absent', canStop: false };
  applySnapshotToState(
    state,
    { instanceId: 'inst-1', conversationId: null, projects: ['p1'], runs: [legacyRun], cases: [] },
    2,
    { isFullReplace: true, markFullList: true },
  );
  assert.equal(state.lastDetailCheckedListVersion, null);
});

test('4. v4 compareCaseVersion、needsCaseDetailRefresh 与 sortWorkspaces（activeCases/waitingCases）', () => {
  assert.equal(
    compareCaseVersion(
      { revision: 2, segment: 1, updatedAt: 100 },
      { revision: 1, segment: 2, updatedAt: 999 },
    ),
    1,
  );
  assert.equal(
    compareCaseVersion(
      { revision: 2, segment: 2, updatedAt: 100 },
      { revision: 2, segment: 1, updatedAt: 999 },
    ),
    1,
  );

  const state = createBoardState();
  const baseCase = {
    caseId: 'c-1',
    template: 'review_loop',
    state: 'running',
    revision: 1,
    segment: 1,
    remainingRuns: 3,
    blindReviewPending: true,
    updatedAt: 1000,
  };
  applySnapshotToState(
    state,
    { instanceId: 'inst-1', conversationId: null, projects: ['p1'], runs: [], cases: [baseCase] },
    1,
    { isFullReplace: true, markFullList: true },
  );
  state.selectedCaseId = 'c-1';
  state.selectedCaseDetail = { ...baseCase };
  assert.equal(needsCaseDetailRefresh(state), null);

  state.snapshot = {
    ...state.snapshot,
    cases: [{ ...baseCase, blindReviewPending: false }],
  };
  assert.equal(needsCaseDetailRefresh(state), 'c-1');

  const sorted = sortWorkspaces([
    { projectId: 'hist', checkoutRoot: 'C:\\hist', displayName: 'hist', activeRuns: 0, activeCases: 0, waitingCases: 0, lastActiveAt: 100 },
    { projectId: 'wait', checkoutRoot: 'C:\\wait', displayName: 'wait', activeRuns: 0, activeCases: 0, waitingCases: 1, lastActiveAt: 200 },
    { projectId: 'focus', checkoutRoot: 'C:\\focus', displayName: 'focus', isFocused: true, activeRuns: 0, activeCases: 0, waitingCases: 0, lastActiveAt: 10 },
  ]);
  assert.deepEqual(sorted.map((w) => w.projectId), ['focus', 'wait', 'hist']);
});

test('5. P2-3 双游标独立分页：buildListArgs casesCursor 与 applySnapshotToState fromLoadMoreCases/fromLoadMore 互不截断', () => {
  const state = createBoardState();
  state.caseOnly = true;
  assert.deepEqual(buildListArgs(state, undefined, { casesCursor: 'cc-2' }), {
    scope: 'all',
    casesCursor: 'cc-2',
  });

  const c1 = { caseId: 'c-1', template: 'consult', state: 'closed', revision: 1, segment: 1, updatedAt: 2000 };
  const c2 = { caseId: 'c-2', template: 'salon', state: 'closed', revision: 1, segment: 1, updatedAt: 1000 };
  const r1 = { runId: 'r-1', status: 'completed', updatedAt: 2000 };
  const r2 = { runId: 'r-2', status: 'completed', updatedAt: 1000 };

  applySnapshotToState(
    state,
    { instanceId: 'i1', conversationId: null, projects: ['p1'], runs: [r1], cases: [c1], nextCursor: 'rc-2', casesNextCursor: 'cc-2' },
    1,
    { isFullReplace: true, markFullList: true },
  );
  assert.equal(state.snapshot.casesNextCursor, 'cc-2');

  // Case 翻页不覆盖既有 Run 页与 Run nextCursor
  applySnapshotToState(
    state,
    { instanceId: 'i1', conversationId: null, projects: ['p1'], runs: [r1], cases: [c2], nextCursor: 'rc-2', casesNextCursor: null },
    null,
    { fromLoadMoreCases: true, loadMoreSeq: 2 },
  );
  assert.deepEqual(state.snapshot.cases.map((c) => c.caseId), ['c-1', 'c-2']);
  assert.equal(state.snapshot.casesNextCursor, null);
  assert.equal(state.snapshot.nextCursor, 'rc-2');
  assert.equal(state.loadedExtraCasePages, true);

  // Run 翻页不截断已加载的 Case 页
  applySnapshotToState(
    state,
    { instanceId: 'i1', conversationId: null, projects: ['p1'], runs: [r2], cases: [c1], nextCursor: null, casesNextCursor: 'cc-2' },
    null,
    { fromLoadMore: true, loadMoreSeq: 3 },
  );
  assert.deepEqual(state.snapshot.runs.map((r) => r.runId), ['r-1', 'r-2']);
  assert.deepEqual(state.snapshot.cases.map((c) => c.caseId), ['c-1', 'c-2']);
  assert.equal(state.snapshot.casesNextCursor, null);
});

test('6. pickAuthoritativeCase 与 hasCaseSummaryChanged（零 JSON.stringify 浅比较）', () => {
  const olderS1 = {
    caseId: 'c-auth',
    state: 'waiting',
    reason: 'review_approved',
    revision: 3,
    segment: 1,
    remainingRuns: 4,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: ['stale-r1'],
    exit: { class: 'converged', reason: 'review_approved', anchor: { stage: 'review' }, suggestedActions: ['close'] },
    updatedAt: 3000,
  };
  const newerS2 = {
    ...olderS1,
    revision: 5,
    segment: 2,
    unresolvedRunIds: [],
    exit: { class: 'fault', reason: 'handle_lost', anchor: { stage: 'implement' }, suggestedActions: ['release', 'resume'] },
    updatedAt: 5000,
  };

  const pickedListNewer = pickAuthoritativeCase(newerS2, olderS1);
  assert.equal(pickedListNewer.primary, newerS2);
  assert.equal(pickedListNewer.listIsNewer, true);
  assert.equal(pickedListNewer.allowFallback, false, '严禁从更旧/跨段记录回退');

  const pickedDetailNewer = pickAuthoritativeCase(olderS1, newerS2);
  assert.equal(pickedDetailNewer.primary, newerS2);
  assert.equal(pickedDetailNewer.detailIsNewer, true);
  assert.equal(pickedDetailNewer.allowFallback, false);

  const pickedTie = pickAuthoritativeCase({ ...newerS2 }, { ...newerS2 });
  assert.equal(pickedTie.allowFallback, true, '同版本同段允许从 secondary 回退缺失字段');

  // 相同内容不同对象/数组引用（含 exit.anchor 数组字段）不触发变更
  const withAnchorArrays = {
    ...olderS1,
    exit: {
      ...olderS1.exit,
      anchor: { stage: 'review', questionPostIds: [101, 102], askerMemberIds: ['rev-a', 'rev-b'] },
    },
  };
  assert.equal(
    hasCaseSummaryChanged(
      withAnchorArrays,
      {
        ...withAnchorArrays,
        blockingBlind: { ...withAnchorArrays.blockingBlind },
        unresolvedRunIds: [...withAnchorArrays.unresolvedRunIds],
        exit: {
          ...withAnchorArrays.exit,
          anchor: { stage: 'review', questionPostIds: [101, 102], askerMemberIds: ['rev-a', 'rev-b'] },
          suggestedActions: [...withAnchorArrays.exit.suggestedActions],
        },
      },
    ),
    false,
  );
  // exit.anchor.questionPostIds 与 askerMemberIds 元素变化必须精准触发变更
  assert.equal(
    hasCaseSummaryChanged(withAnchorArrays, {
      ...withAnchorArrays,
      exit: {
        ...withAnchorArrays.exit,
        anchor: { ...withAnchorArrays.exit.anchor, questionPostIds: [101, 103] },
      },
    }),
    true,
  );
  assert.equal(
    hasCaseSummaryChanged(withAnchorArrays, {
      ...withAnchorArrays,
      exit: {
        ...withAnchorArrays.exit,
        anchor: { ...withAnchorArrays.exit.anchor, askerMemberIds: ['rev-a', 'rev-c'] },
      },
    }),
    true,
  );

  // 同段 release 清空 unresolvedRunIds 必须精准触发变更
  assert.equal(hasCaseSummaryChanged(olderS1, { ...olderS1, unresolvedRunIds: [] }), true);
  // 跨段/exit/blockingBlind/blindReviewPending 变化必须精准触发变更
  assert.equal(hasCaseSummaryChanged(olderS1, newerS2), true);
  assert.equal(
    hasCaseSummaryChanged(olderS1, { ...olderS1, blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 12 } }),
    true,
  );
  assert.equal(hasCaseSummaryChanged(olderS1, { ...olderS1, blindReviewPending: true }), true);
  assert.equal(
    hasCaseSummaryChanged(olderS1, { ...olderS1, exit: { ...olderS1.exit, suggestedActions: ['resume:rework'] } }),
    true,
  );
});
