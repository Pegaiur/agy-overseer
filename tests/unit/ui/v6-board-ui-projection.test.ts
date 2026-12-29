// tests/unit/ui/v6-board-ui-projection.test.ts — V6 Wave 4 看板纯逻辑单测（activeWorkers、持久 Worker 泳道、策略徽章、salon 清票与 host-context 零工具名；零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import { HOST_ONLY_TOOL_NAMES } from '@ovsr/protocol/tools';
import {
  isMessageClearingControlPost,
  type BoardActiveWorkerSummary,
  type BoardCompactCaseProjection,
  type BoardRunProjection,
  type BoardSuggestedAction,
} from '@ovsr/protocol/ui';
import {
  buildCaseActionContextDraft,
  containsInternalToolToken,
  createBoardController,
  createInitialBoardState,
  deriveSalonConsensusMatrix,
} from '@ovsr/ui';
import {
  extractSuggestedActions,
  formatCasePolicyBadge,
  formatWorkerRuntimeStateLabel,
  formatWorkerUnleasedLabel,
  isPersistentWorkerActive,
  isPersistentWorkerCase,
} from '../../../packages/ui/src/formatters.ts';
import {
  createBoardViewSnapshot,
  deriveBoardLanes,
  mergeBoardSnapshot,
  resetBoardSessionState,
  shouldRefreshSelectedDetail,
} from '../../../packages/ui/src/state-store.ts';
import {
  makeCase as baseMakeCase,
  makeCaseDetail as baseMakeCaseDetail,
  makePost as baseMakePost,
  makeRun as baseMakeRun,
} from '../../support/ui-fixtures.ts';

function makeCase(
  overrides: Partial<BoardCompactCaseProjection> & Pick<BoardCompactCaseProjection, 'caseId'>,
): BoardCompactCaseProjection {
  return baseMakeCase({
    projectId: 'proj-v6',
    projectRoot: '/demo/v6-repo',
    state: 'waiting',
    reason: null,
    revision: 2,
    segment: 1,
    waitId: `${overrides.caseId}.s1`,
    remainingRuns: 3,
    conversationId: 'conv-v6',
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:05:00.000Z',
    ...overrides,
  });
}

function makeRun(
  overrides: Partial<BoardRunProjection> & Pick<BoardRunProjection, 'runId' | 'caseId'>,
): BoardRunProjection {
  return baseMakeRun({
    memberId: 'm1',
    adapter: 'agy-acp',
    status: 'completed',
    createdAt: '2026-12-30T00:00:00.000Z',
    startedAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:05:00.000Z',
    endedAt: '2026-12-30T00:05:00.000Z',
    releasedAt: '2026-12-30T00:05:00.000Z',
    projectId: 'proj-v6',
    conversationId: 'conv-v6',
    ...overrides,
  });
}

function makeActiveWorker(
  overrides: Partial<BoardActiveWorkerSummary> & Pick<BoardActiveWorkerSummary, 'workerId'>,
): BoardActiveWorkerSummary {
  return {
    title: '持久探索顾问',
    profile: 'agy-expert',
    adapter: 'agy-acp',
    purpose: 'consult',
    access: 'read',
    keep: true,
    runtimeState: 'idle',
    leasedCaseId: null,
    leasedMemberId: null,
    projectId: 'proj-v6',
    projectRoot: '/demo/v6-repo',
    conversationId: 'conv-v6',
    updatedAt: '2026-12-30T00:05:00.000Z',
    latestRunId: 'run-prev-1',
    latestRunStatus: 'completed',
    ...overrides,
  };
}

test('activeWorkers 状态切片：bootstrap 与 refresh 合并、冻结快照隔离、尾页不覆写与会话重置清理', () => {
  const state = createInitialBoardState();
  const w1 = makeActiveWorker({ workerId: 'wrk-001', runtimeState: 'idle' });
  const w2 = makeActiveWorker({
    workerId: 'wrk-002',
    adapter: 'codex-gpt',
    profile: 'gpt-expert',
    runtimeState: 'busy',
    leasedCaseId: 'case-room-1',
    leasedMemberId: 'advisor-ext',
  });

  // 1. open_board bootstrap 注入 activeWorkers
  const boot = mergeBoardSnapshot(
    state,
    {
      instanceId: 'inst-1',
      conversationId: 'conv-v6',
      asOf: '2026-12-30T00:05:00.000Z',
      runs: [],
      cases: [],
      activeWorkers: [w1],
      bootstrapOnly: true,
    },
    'bootstrap',
  );
  assert.equal(boot.applied, true);
  const snap1 = createBoardViewSnapshot(state);
  assert.equal(snap1.activeWorkers.length, 1);
  assert.equal(snap1.activeWorkers[0]!.workerId, 'wrk-001');
  assert.equal(Object.isFrozen(snap1.activeWorkers), true);

  // 2. board_list refresh 同步更新 activeWorkers
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'inst-1',
      conversationId: 'conv-v6',
      asOf: '2026-12-30T00:06:00.000Z',
      runs: [],
      cases: [],
      activeWorkers: [w1, w2],
      nextCursor: 'cur-r2',
      casesNextCursor: 'cur-c2',
    },
    'refresh',
  );
  assert.equal(createBoardViewSnapshot(state).activeWorkers.length, 2);

  // 3. 分页尾页请求（more_runs / more_cases）严禁覆盖已同步的 activeWorkers
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'inst-1',
      conversationId: 'conv-v6',
      runs: [],
      cases: [],
      activeWorkers: [],
      nextCursor: null,
    },
    'more_runs',
  );
  assert.equal(state.activeWorkers.length, 2);

  // 4. controller handleBootstrapResult 放行含 activeWorkers 的快照并拒绝非法类型
  const ctrlState = createInitialBoardState();
  const controller = createBoardController({
    app: {},
    state: ctrlState,
    onRender: () => {},
    isDisposed: () => false,
  });
  controller.handleBootstrapResult({
    structuredContent: {
      ok: true,
      data: {
        instanceId: 'inst-2',
        bootstrapOnly: true,
        runs: [],
        cases: [],
        activeWorkers: [w2],
      },
    },
  });
  assert.equal(controller.getSnapshot().activeWorkers.length, 1);
  assert.equal(controller.getSnapshot().activeWorkers[0]!.leasedCaseId, 'case-room-1');

  // 5. 会话重置清空 activeWorkers
  resetBoardSessionState(state);
  assert.deepEqual(state.activeWorkers, []);
});

test('持久 Worker 泳道分类、keep:false 单发不嵌套、借入房内 Run 归属母 Room 不重复分裂', () => {
  const wIdle = makeCase({
    caseId: 'wrk-idle',
    template: 'single',
    entityKind: 'worker',
    policy: null,
    state: 'waiting',
    reason: 'standby_ready',
    exit: { class: 'converged', reason: 'standby_ready' },
    workerMeta: {
      keep: true,
      runtimeState: 'idle',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      leasedCaseId: null,
      leasedMemberId: null,
    },
    updatedAt: '2026-12-30T00:05:00.000Z',
  });
  const wLeasedBusy = makeCase({
    caseId: 'wrk-leased',
    template: 'single',
    entityKind: 'worker',
    policy: null,
    state: 'waiting',
    workerMeta: {
      keep: true,
      runtimeState: 'busy',
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      leasedCaseId: 'case-room-1',
      leasedMemberId: 'advisor-ext',
    },
    updatedAt: '2026-12-30T00:06:00.000Z',
  });
  const wUnresolved = makeCase({
    caseId: 'wrk-unresolved',
    template: 'single',
    entityKind: 'worker',
    policy: null,
    state: 'waiting',
    unresolvedRunIds: ['run-unk-w'],
    workerMeta: {
      keep: true,
      runtimeState: 'unresolved',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      leasedCaseId: null,
      leasedMemberId: null,
    },
    updatedAt: '2026-12-30T00:04:00.000Z',
  });
  const wRetired = makeCase({
    caseId: 'wrk-retired',
    template: 'single',
    entityKind: 'worker',
    policy: null,
    state: 'closed',
    workerMeta: {
      keep: true,
      runtimeState: 'retired',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      leasedCaseId: null,
      leasedMemberId: null,
    },
    updatedAt: '2026-12-30T00:01:00.000Z',
  });
  const wOneShot = makeCase({
    caseId: 'wrk-oneshot',
    template: 'single',
    entityKind: 'worker',
    policy: null,
    state: 'closed',
    workerMeta: {
      keep: false,
      runtimeState: 'retired',
      profile: 'worker',
      adapter: 'agy-acp',
      leasedCaseId: null,
      leasedMemberId: null,
    },
    updatedAt: '2026-12-30T00:02:00.000Z',
  });
  const room = makeCase({
    caseId: 'case-room-1',
    template: 'review_loop',
    entityKind: 'room',
    policy: 'verify_loop',
    blind: true,
    state: 'running',
    activeRunCount: 1,
    updatedAt: '2026-12-30T00:06:30.000Z',
  });

  const runBorrowedInRoom = makeRun({
    runId: 'run-in-room-borrowed',
    caseId: 'case-room-1',
    memberId: 'advisor-ext',
    workerInstanceId: 'wrk-leased',
    adapter: 'codex-gpt',
    status: 'running',
    endedAt: null,
    releasedAt: null,
    updatedAt: '2026-12-30T00:06:30.000Z',
  });
  const runOneShot = makeRun({
    runId: 'run-oneshot-1',
    caseId: 'wrk-oneshot',
    memberId: 'm1',
    workerInstanceId: 'wrk-oneshot',
    status: 'completed',
    updatedAt: '2026-12-30T00:02:00.000Z',
  });

  assert.equal(isPersistentWorkerCase(wIdle), true);
  assert.equal(isPersistentWorkerActive(wIdle), true);
  assert.equal(isPersistentWorkerActive(wLeasedBusy), true);
  assert.equal(isPersistentWorkerActive(wUnresolved), true);
  assert.equal(isPersistentWorkerActive(wRetired), false);
  assert.equal(isPersistentWorkerCase(wOneShot), false);
  assert.equal(formatWorkerRuntimeStateLabel('idle'), '空闲');
  assert.equal(formatWorkerRuntimeStateLabel('busy'), '运行中');
  assert.equal(formatWorkerRuntimeStateLabel('unresolved'), '待核实');
  assert.equal(formatWorkerRuntimeStateLabel('retired'), '已退役');

  const lanes = deriveBoardLanes({
    runs: [runBorrowedInRoom, runOneShot],
    cases: [wIdle, wLeasedBusy, wUnresolved, wRetired, wOneShot, room],
    filters: createInitialBoardState().filters,
    selected: null,
    conversationId: 'conv-v6',
    showAllHistory: true,
  });

  const activeEntries = lanes.activeLanes[0]?.entries ?? [];
  const activeIds = activeEntries.map((e) => `${e.kind}:${e.id}`);
  // 优先级顺序：unresolved(rank 0) -> running/busy(rank 1: room & wrk-leased) -> idle(rank 2: wrk-idle)
  assert.equal(activeIds[0], 'case_group:wrk-unresolved');
  assert.ok(activeIds.includes('case_group:case-room-1'));
  assert.ok(activeIds.includes('case_group:wrk-leased'));
  assert.equal(activeIds[activeIds.length - 1], 'case_group:wrk-idle');

  // 借入房间的 Run 必须归属母 Room case_group，不重复挂载到持久 Worker 卡下
  const roomGroup = activeEntries.find((e) => e.kind === 'case_group' && e.id === 'case-room-1');
  assert.ok(roomGroup && roomGroup.kind === 'case_group');
  assert.deepEqual(roomGroup.activeRuns.map((r) => r.runId), ['run-in-room-borrowed']);
  const leasedGroup = activeEntries.find((e) => e.kind === 'case_group' && e.id === 'wrk-leased');
  assert.ok(leasedGroup && leasedGroup.kind === 'case_group');
  assert.equal(leasedGroup.totalRunCount, 0);

  // 历史泳道：retired 持久 Worker 保留独立 case_group，keep:false 单发走独立 Run 卡不双层嵌套
  const histEntries = lanes.historyLanes[0]?.entries ?? [];
  assert.ok(histEntries.some((e) => e.kind === 'case_group' && e.id === 'wrk-retired'));
  assert.ok(histEntries.some((e) => e.kind === 'run' && e.id === 'run-oneshot-1'));
  assert.equal(
    histEntries.some((e) => e.kind === 'case_group' && e.id === 'wrk-oneshot'),
    false,
    'keep:false 单发绝不双层嵌套为 case_group',
  );
});

test('Room 策略徽章（收集/盲审/轮转/写审闭环）与 V5 历史兼容格式', () => {
  const gatherRoom = makeCase({ caseId: 'r1', template: 'consult', entityKind: 'room', policy: 'gather', blind: false });
  const blindRoom = makeCase({ caseId: 'r2', template: 'consult', entityKind: 'room', policy: 'gather', blind: true });
  const rrRoom = makeCase({ caseId: 'r3', template: 'salon', entityKind: 'room', policy: 'round_robin', blind: true });
  const verifyRoom = makeCase({ caseId: 'r4', template: 'review_loop', entityKind: 'room', policy: 'verify_loop', blind: true });
  const legacyV5 = makeCase({ caseId: 'r5', template: 'review_loop', entityKind: 'legacy_v5', policy: 'verify_loop' });
  const persistentWorker = makeCase({
    caseId: 'w1',
    template: 'single',
    entityKind: 'worker',
    policy: null,
    workerMeta: { keep: true, runtimeState: 'idle', adapter: 'agy-acp', leasedCaseId: null, leasedMemberId: null },
  });

  assert.equal(formatCasePolicyBadge(gatherRoom), '收集');
  assert.equal(formatCasePolicyBadge(blindRoom), '盲审');
  assert.equal(formatCasePolicyBadge(rrRoom), '轮转');
  assert.equal(formatCasePolicyBadge(verifyRoom), '写审闭环');
  assert.equal(formatCasePolicyBadge(legacyV5), '评审闭环');
  assert.equal(formatCasePolicyBadge(persistentWorker), '持久 Worker');
});

test('salon-visuals 共享 isMessageClearingControlPost：V6 control(step) 非空 message 清票、空 message 不清票且兼容历史 V5', () => {
  assert.equal(
    isMessageClearingControlPost({ kind: 'control', payload: { action: 'step', message: '新方向' } }),
    true,
  );
  assert.equal(
    isMessageClearingControlPost({ kind: 'control', payload: { action: 'step', message: '   ' } }),
    false,
  );
  assert.equal(
    isMessageClearingControlPost({ kind: 'control', payload: { action: 'resume', message: '新约束', messageScope: 'public' } }),
    true,
  );
  assert.equal(
    isMessageClearingControlPost({ kind: 'control', payload: { action: 'resume', message: '私信', messageScope: 'turn' } }),
    false,
  );

  const salonCase = makeCase({
    caseId: 'case-rr-1',
    template: 'salon',
    entityKind: 'room',
    policy: 'round_robin',
    state: 'waiting',
    segment: 2,
  });
  const detailWithStepClear = baseMakeCaseDetail(salonCase, {
    config: { salonEnd: 'unanimous' },
    members: [
      { id: 'p1', role: 'peer', access: 'read' },
      { id: 'p2', role: 'peer', access: 'read' },
    ],
    posts: [
      baseMakePost(1, salonCase.caseId, 'reply', {
        stage: 'salon_turn',
        round: 1,
        parsedAction: { ok: true, implicit: false, action: { action: 'complete' } },
      }, { segment: 1, fromMember: 'p1' }),
      // V6 control(step) 携带非空 message 构成清票屏障，清空 seg 1 中 p1 的旧 complete 票
      baseMakePost(2, salonCase.caseId, 'control', {
        action: 'step',
        message: '新增边界条件，请重新共识',
      }, { segment: 2, fromMember: 'host' }),
    ],
    runs: [],
  });
  const matrixCleared = deriveSalonConsensusMatrix(salonCase, detailWithStepClear);
  assert.ok(matrixCleared);
  assert.equal(matrixCleared.consentedCount, 0, 'V6 control(step) 非空 message 必须清空旧 complete 票');

  // 仅调席/无 message 的 control(step) 不得清票
  const detailWithoutMsg = baseMakeCaseDetail(salonCase, {
    config: { salonEnd: 'unanimous' },
    members: [
      { id: 'p1', role: 'peer', access: 'read' },
      { id: 'p2', role: 'peer', access: 'read' },
    ],
    posts: [
      baseMakePost(1, salonCase.caseId, 'reply', {
        stage: 'salon_turn',
        round: 1,
        parsedAction: { ok: true, implicit: false, action: { action: 'complete' } },
      }, { segment: 1, fromMember: 'p1' }),
      baseMakePost(2, salonCase.caseId, 'control', {
        action: 'step',
        addMembers: [{ id: 'adv', role: 'advisor', access: 'read' }],
      }, { segment: 1, fromMember: 'host' }),
    ],
    runs: [],
  });
  const matrixKept = deriveSalonConsensusMatrix(salonCase, detailWithoutMsg);
  assert.ok(matrixKept);
  assert.equal(matrixKept.consentedCount, 1, '无 message 的 control(step) 不得误清既有 complete 票');
});

test('host-context 区分 Room 全动作与 Worker 真实可达动作（release/retire），严守零 HOST_ONLY_TOOL_NAMES', () => {
  // 1. V6 Room 覆盖全部房间可达动作
  const roomCase = makeCase({
    caseId: 'case-ctx-v6-room',
    template: 'review_loop',
    entityKind: 'room',
    policy: 'verify_loop',
    title: '排查 overseer_dispatch 后的写审闭环房间',
    unresolvedRunIds: ['run-room-unk-v6'],
    state: 'waiting',
    revision: 4,
    segment: 2,
  });
  const roomDetail = baseMakeCaseDetail(roomCase, {
    runs: [{ runId: 'run-room-unk-v6', memberId: 'author', adapter: 'agy-acp', status: 'unknown', releasedAt: null }],
    workspaces: [],
  });
  const roomActions: readonly BoardSuggestedAction[] = [
    'step',
    'step:retry',
    'step:rework',
    'step:review',
    'step:publish',
    'release',
    'close',
  ];
  for (const action of roomActions) {
    const res = buildCaseActionContextDraft({ caseItem: roomCase, action, caseDetail: roomDetail });
    assert.equal(res.ok, true, `Room 动作 ${action} 应成功生成草稿`);
    if (!res.ok) continue;
    const allText = `${res.draft.label}\n${res.draft.description}\n${res.draft.text}`;
    assert.equal(containsInternalToolToken(allText), false, `Room 动作 ${action} 严禁包含内部工具令牌`);
    for (const hostTool of HOST_ONLY_TOOL_NAMES) {
      assert.equal(allText.includes(hostTool), false, `Room 动作 ${action} 严禁泄露宿主工具名 ${hostTool}`);
    }
  }

  // 2. 房外独立存在未释放 unknown 的持久 Worker：真实建议动作仅 ['release']，且 release 草稿含停稳核查与 retire 提示
  const workerCase = makeCase({
    caseId: 'wrk-ctx-v6',
    template: 'single',
    entityKind: 'worker',
    policy: null,
    title: '排查 overseer_dispatch 后的持久探索 Worker',
    state: 'waiting',
    reason: 'run_unknown',
    unresolvedRunIds: ['run-unk-v6'],
    exit: {
      class: 'fault',
      reason: 'run_unknown',
      unresolvedRunIds: ['run-unk-v6'],
      suggestedActions: ['release'],
    },
    workerMeta: {
      keep: true,
      runtimeState: 'unresolved',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      leasedCaseId: null,
      leasedMemberId: null,
    },
  });
  const workerDetail = baseMakeCaseDetail(workerCase, {
    runs: [{ runId: 'run-unk-v6', memberId: 'm1', adapter: 'agy-acp', status: 'unknown', releasedAt: null }],
    workspaces: [],
  });
  const workerSuggested = extractSuggestedActions(workerCase);
  assert.deepEqual(
    workerSuggested.map((a) => a.action),
    ['release'],
    '持久 Worker 存在未释放 unknown 时真实建议动作仅限 release',
  );
  const res = buildCaseActionContextDraft({
    caseItem: workerCase,
    action: workerSuggested[0]!.action,
    caseDetail: workerDetail,
  });
  assert.equal(res.ok, true, 'Worker 真实可达动作 release 应成功生成草稿');
  if (res.ok) {
    const allText = `${res.draft.label}\n${res.draft.description}\n${res.draft.text}`;
    assert.equal(containsInternalToolToken(allText), false);
    for (const hostTool of HOST_ONLY_TOOL_NAMES) {
      assert.equal(allText.includes(hostTool), false);
    }
    assert.ok(res.draft.text.includes('release'));
    assert.ok(res.draft.text.includes('retire'), '持久 Worker 的 release 真实草稿须附带退役 retire 提示');
    assert.ok(res.draft.text.includes('run-unk-v6'));
  }
});

test('P1-2 回归：同版本跨房借入 Worker 运行态 busy -> unresolved -> idle 在已加载尾页列表与已打开详情均实时刷新', () => {
  const state = createInitialBoardState();
  const baseWorker = (runtimeState: 'busy' | 'unresolved' | 'idle'): BoardCompactCaseProjection =>
    makeCase({
      caseId: 'wrk-borrowed-sync',
      template: 'single',
      entityKind: 'worker',
      policy: null,
      state: 'waiting',
      revision: 2,
      segment: 1,
      updatedAt: '2026-12-30T00:05:00.000Z',
      workerMeta: {
        keep: true,
        runtimeState,
        profile: 'gpt-expert',
        adapter: 'codex-gpt',
        leasedCaseId: 'case-room-sync',
        leasedMemberId: 'advisor-1',
      },
    });
  const tailCase = makeCase({
    caseId: 'case-tail-page-2',
    template: 'consult',
    entityKind: 'room',
    policy: 'gather',
    state: 'closed',
    revision: 1,
    segment: 1,
    updatedAt: '2026-12-30T00:01:00.000Z',
  });

  // 1. 首屏 + 加载第 2 页尾页，并打开借入 Worker 详情（busy）
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'inst-sync',
      conversationId: 'conv-v6',
      runs: [],
      cases: [baseWorker('busy')],
      casesNextCursor: 'cur-p2',
    },
    'refresh',
  );
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'inst-sync',
      conversationId: 'conv-v6',
      runs: [],
      cases: [tailCase],
      casesNextCursor: null,
    },
    'more_cases',
  );
  assert.equal(state.hasLoadedCaseTail, true);
  state.selected = { kind: 'case', id: 'wrk-borrowed-sync' };
  state.caseDetails.set('wrk-borrowed-sync', baseMakeCaseDetail(baseWorker('busy')));

  // 2. 轮询刷新：同 revision/segment/updatedAt 下变为 unresolved（仍带 casesNextCursor 保留尾页）
  const prevCases1 = [...state.cases];
  const prevRuns1 = [...state.runs];
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'inst-sync',
      conversationId: 'conv-v6',
      runs: [],
      cases: [baseWorker('unresolved')],
      casesNextCursor: 'cur-p2',
    },
    'refresh',
  );
  assert.equal(
    state.cases.find((c) => c.caseId === 'wrk-borrowed-sync')?.workerMeta?.runtimeState,
    'unresolved',
    '已加载尾页后列表严禁被旧首屏覆写，必须更新为 unresolved',
  );
  assert.equal(
    state.caseDetails.get('wrk-borrowed-sync')?.workerMeta?.runtimeState,
    'unresolved',
    '已缓存详情必须同步刷新为 unresolved',
  );
  assert.equal(state.staleCaseDetailIds.has('wrk-borrowed-sync'), true);
  assert.equal(shouldRefreshSelectedDetail(state, prevRuns1, prevCases1), true);
  assert.ok(state.cases.some((c) => c.caseId === 'case-tail-page-2'), '保留已翻尾页不被截断');

  // 3. 再次轮询刷新：release 后变为 idle
  state.staleCaseDetailIds.delete('wrk-borrowed-sync');
  const prevCases2 = [...state.cases];
  const prevRuns2 = [...state.runs];
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'inst-sync',
      conversationId: 'conv-v6',
      runs: [],
      cases: [baseWorker('idle')],
      casesNextCursor: 'cur-p2',
    },
    'refresh',
  );
  assert.equal(
    state.cases.find((c) => c.caseId === 'wrk-borrowed-sync')?.workerMeta?.runtimeState,
    'idle',
  );
  assert.equal(
    state.caseDetails.get('wrk-borrowed-sync')?.workerMeta?.runtimeState,
    'idle',
  );
  assert.equal(shouldRefreshSelectedDetail(state, prevRuns2, prevCases2), true);
});

test('P2-2 / P2-3 回归：物理空闲但待裁决持久 Worker 优先于运行中且计入 pendingCount；未借入文案按实态诚实显示；waiting 单发保留处置入口', () => {
  assert.equal(formatWorkerUnleasedLabel('idle'), '房外可用');
  assert.equal(formatWorkerUnleasedLabel('busy'), '房外独立运行');
  assert.equal(formatWorkerUnleasedLabel('unresolved'), '待核实占位');
  assert.equal(formatWorkerUnleasedLabel('retired'), '已退役');

  const wAskHuman = makeCase({
    caseId: 'wrk-idle-ask-human',
    template: 'single',
    entityKind: 'worker',
    policy: null,
    state: 'waiting',
    reason: 'ask_human',
    exit: { class: 'needs_ruling', reason: 'ask_human' },
    workerMeta: {
      keep: true,
      runtimeState: 'idle',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      leasedCaseId: null,
      leasedMemberId: null,
    },
    updatedAt: '2026-12-30T00:03:00.000Z',
  });
  const runningRoom = makeCase({
    caseId: 'case-room-running',
    template: 'consult',
    entityKind: 'room',
    policy: 'gather',
    state: 'running',
    activeRunCount: 1,
    updatedAt: '2026-12-30T00:06:00.000Z',
  });
  // keep:false 单发因 ask_human 落 waiting 时保留 case_group 以暴露待裁决入口
  const wOneShotWaiting = makeCase({
    caseId: 'wrk-oneshot-ask',
    template: 'single',
    entityKind: 'worker',
    policy: null,
    state: 'waiting',
    reason: 'ask_human',
    exit: { class: 'needs_ruling', reason: 'ask_human' },
    workerMeta: {
      keep: false,
      runtimeState: 'idle',
      profile: 'worker',
      adapter: 'agy-acp',
      leasedCaseId: null,
      leasedMemberId: null,
    },
    updatedAt: '2026-12-30T00:02:00.000Z',
  });
  const rOneShotAsk = makeRun({
    runId: 'run-oneshot-ask',
    caseId: 'wrk-oneshot-ask',
    memberId: 'm1',
    workerInstanceId: 'wrk-oneshot-ask',
    status: 'completed',
    updatedAt: '2026-12-30T00:02:00.000Z',
  });

  const lanes = deriveBoardLanes({
    runs: [rOneShotAsk],
    cases: [wAskHuman, runningRoom, wOneShotWaiting],
    filters: createInitialBoardState().filters,
    selected: null,
    conversationId: 'conv-v6',
    showAllHistory: true,
  });

  const lane = lanes.activeLanes[0]!;
  assert.equal(lane.pendingCount, 2, '物理空闲但 needs_ruling 的持久 Worker 与 waiting 单发均应计入 pendingCount');
  assert.equal(
    lane.entries[0]?.id,
    'wrk-idle-ask-human',
    '待裁决的物理空闲持久 Worker 必须排在 running 房间之前',
  );
  assert.ok(
    lane.entries.some((e) => e.kind === 'case_group' && e.id === 'wrk-oneshot-ask'),
    'waiting 状态下的 keep:false 单发保留 case_group 以暴露待裁决/占位入口',
  );
});

test('P1-2 跨驱动组合筛选回归：adapter=agy-acp + status=running 下打开借入 codex-gpt 持久 Worker 时定向刷新单对象详情', () => {
  const state = createInitialBoardState();
  state.filters = { ...state.filters, adapter: 'agy-acp', status: 'running' };
  const room = makeCase({
    caseId: 'case-combo-room',
    template: 'consult',
    entityKind: 'room',
    policy: 'gather',
    state: 'running',
    activeRunCount: 1,
    updatedAt: '2026-12-30T00:10:00.000Z',
  });
  const codexWorker = (rt: 'busy' | 'unresolved' | 'idle', leased: string | null) =>
    makeCase({
      caseId: 'wrk-combo-codex',
      template: 'single',
      entityKind: 'worker',
      policy: null,
      state: 'waiting',
      reason: 'standby_ready',
      revision: 2,
      segment: 1,
      updatedAt: '2026-12-30T00:05:00.000Z',
      workerMeta: { keep: true, runtimeState: rt, profile: 'gpt-expert', adapter: 'codex-gpt', leasedCaseId: leased, leasedMemberId: leased ? 'adv-codex' : null },
    });
  const snap = { instanceId: 'inst-combo', conversationId: 'conv-v6', runs: [], cases: [room], activeWorkers: [], unresolvedUnknownCount: 0 };

  mergeBoardSnapshot(state, snap, 'refresh');
  state.selected = { kind: 'case', id: 'wrk-combo-codex' };
  state.caseDetails.set('wrk-combo-codex', baseMakeCaseDetail(codexWorker('busy', 'case-combo-room')));

  const prevRuns = [...state.runs];
  const prevCases = [...state.cases];
  mergeBoardSnapshot(state, snap, 'refresh');
  assert.equal(shouldRefreshSelectedDetail(state, prevRuns, prevCases), true);

  // 未借入且已恢复空闲（idle）后不再触发多余单对象详情刷新
  state.caseDetails.set('wrk-combo-codex', baseMakeCaseDetail(codexWorker('idle', null)));
  state.staleCaseDetailIds.delete('wrk-combo-codex');
  assert.equal(shouldRefreshSelectedDetail(state, prevRuns, prevCases), false);
});
