// tests/unit/ui/board-rework-regressions.test.ts — Wave 5B 盲审返工全量纯逻辑与控制器回归测试（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunDetailProjection,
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
import {
  computeBlindHiddenSets,
  extractLatestVisibleAskHumanQuestion,
  isPostBlindHidden,
  isRunBlindHidden,
} from '../../../packages/ui/src/blind-visibility.ts';
import {
  resolveCaseOccupancySummary,
  resolveRunExecutionSpecs,
} from '../../../packages/ui/src/formatters.ts';
import { MemDocument, MemWindow } from '../../support/mem-dom.ts';

function makeRun(
  overrides: Partial<BoardRunProjection> & { runId: string; caseId?: string },
): BoardRunProjection {
  const ts = overrides.updatedAt ?? '2026-01-02T00:00:00.000Z';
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
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: 'done',
    result: null,
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    endedAt: ts,
    releasedAt: ts,
    projectId: 'proj-1',
    conversationId: 'conv-1',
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
  overrides: Partial<BoardCompactCaseProjection> & { caseId: string },
): BoardCompactCaseProjection {
  const ts = overrides.updatedAt ?? '2026-01-02T00:00:00.000Z';
  return {
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: 'W:/repo',
    title: overrides.caseId,
    state: 'waiting',
    reason: 'review_approved',
    revision: 1,
    segment: 1,
    waitId: `${overrides.caseId}.s1`,
    remainingRuns: 3,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: ts,
    updatedAt: ts,
    closedAt: null,
    ...overrides,
  };
}

async function createAttachedHarness(app: McpAppLike, width = 1024) {
  const doc = new MemDocument();
  const win = new MemWindow(width);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');
  const state = createInitialBoardState();
  let disposed = false;
  let commitCount = 0;
  const controller = createBoardController({
    app,
    state,
    onRender: () => {
      commitCount += 1;
    },
    isDisposed: () => disposed,
  });
  const cleanup = await attachBoardLifecycle({
    env: { doc, win, root, app },
    state,
    controller,
    isDisposed: () => disposed,
    markDisposed: () => {
      disposed = true;
    },
  });
  return { doc, win, root, state, controller, cleanup, getCommitCount: () => commitCount };
}

test('回归 1：Run requested/observed 模型与 thought_level 严格分离不伪造', () => {
  // 1a. workerId 槽位派发：input.model 缺省、execution.model 为请求快照、无 observed -> 严禁伪造 observed
  const reqOnlyRun: BoardRunDetailProjection = {
    ...makeRun({
      runId: 'run-req-only',
      input: { workerId: 'agy-expert', thought_level: 'high' },
      execution: { model: 'gemini-3-pro' },
      binding: {},
    }),
    projectRoot: 'W:/repo',
    caseState: 'waiting',
    workspace: null,
  };
  const spec1 = resolveRunExecutionSpecs(reqOnlyRun);
  assert.equal(spec1.requestedModel, 'gemini-3-pro');
  assert.equal(spec1.observedModel, '—', '缺 observed 时绝不得以 requested 冒充 observed');
  assert.equal(spec1.requestedEffort, 'high');
  assert.equal(spec1.observedEffort, null);

  // 1b. 具备真实 execution.observed / binding.config.observed 时精确展示 observed 与 thought_level
  const obsRun = makeRun({
    runId: 'run-obs-1',
    execution: { model: 'req-slot-model', observed: { model: 'actual-served-model', thought_level: 'medium' } },
    binding: {
      config: {
        requested: { model: 'req-acp', thought_level: 'high' },
        observed: { model: 'obs-acp', thought_level: 'low' },
      },
    },
  });
  const spec2 = resolveRunExecutionSpecs(obsRun);
  assert.equal(spec2.requestedModel, 'req-acp');
  assert.equal(spec2.observedModel, 'actual-served-model');
  assert.equal(spec2.requestedEffort, 'high');
  assert.equal(spec2.observedEffort, 'medium');
});

test('回归 2：盲审屏蔽真实 question 派生帖与无 refPostId delivery、R2 不误伤已公开 R1、且提取真实 parsedAction.action.question', () => {
  const detail: BoardCaseDetailProjection = {
    ...makeCase({
      caseId: 'case-r2-blind',
      state: 'waiting',
      blindReviewPending: true,
      blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 20 },
      exit: { class: 'needs_ruling', reason: 'ask_human' },
    }),
    id: 'case-r2-blind',
    brief: 'brief',
    actorSubject: null,
    config: {},
    members: [],
    returnHolds: {},
    currentV: 1,
    currentQ: 20,
    runs: [
      {
        runId: 'run-r1-public',
        memberId: 'rev1',
        adapter: 'agy-acp',
        purpose: 'review',
        triggerPostId: 10,
        status: 'completed',
      },
      {
        runId: 'run-r2-blind',
        memberId: 'rev1',
        adapter: 'agy-acp',
        purpose: 'review',
        triggerPostId: 20,
        status: 'completed',
      },
    ],
    posts: [
      {
        id: 10,
        caseId: 'case-r2-blind',
        segment: 1,
        kind: 'question',
        fromMember: 'host',
        toMembers: ['rev1'],
        refPostId: null,
        sourceRunId: null,
        requestId: null,
        payload: { independentReview: true, question: 'R1 征询' },
        receipt: null,
        createdAt: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 11,
        caseId: 'case-r2-blind',
        segment: 1,
        kind: 'reply',
        fromMember: 'rev1',
        toMembers: null,
        refPostId: 10,
        sourceRunId: 'run-r1-public',
        requestId: null,
        payload: {
          summary: 'R1_PUBLIC_SUMMARY',
          parsedAction: {
            ok: true,
            implicit: false,
            action: { action: 'ask_human', question: 'REAL_PARSED_ACTION_QUESTION_R1' },
          },
        },
        receipt: null,
        createdAt: '2026-01-02T00:01:00.000Z',
      },
      {
        id: 12,
        caseId: 'case-r2-blind',
        segment: 1,
        kind: 'gather',
        fromMember: 'host',
        toMembers: null,
        refPostId: 10,
        sourceRunId: null,
        requestId: null,
        payload: { kind: 'review_gather' },
        receipt: null,
        createdAt: '2026-01-02T00:02:00.000Z',
      },
      {
        id: 20,
        caseId: 'case-r2-blind',
        segment: 1,
        kind: 'question',
        fromMember: 'host',
        toMembers: ['rev1'],
        refPostId: null,
        sourceRunId: null,
        requestId: null,
        payload: { independentReview: true, question: 'R2 征询' },
        receipt: null,
        createdAt: '2026-01-02T00:03:00.000Z',
      },
      {
        id: 21,
        caseId: 'case-r2-blind',
        segment: 1,
        kind: 'question',
        fromMember: 'rev1',
        toMembers: null,
        refPostId: 20,
        sourceRunId: 'run-r2-blind',
        requestId: null,
        payload: { kind: 'ask_human', question: 'SECRET_R2_ASK_HUMAN_LEAK' },
        receipt: null,
        createdAt: '2026-01-02T00:04:00.000Z',
      },
      {
        id: 22,
        caseId: 'case-r2-blind',
        segment: 1,
        kind: 'delivery',
        fromMember: 'rev1',
        toMembers: null,
        refPostId: null,
        sourceRunId: 'run-r2-blind',
        requestId: null,
        payload: { summary: 'SECRET_R2_DELIVERY_LEAK' },
        receipt: null,
        createdAt: '2026-01-02T00:05:00.000Z',
      },
    ],
    workspaces: [],
  };

  assert.equal(
    extractLatestVisibleAskHumanQuestion(detail.posts, detail, detail.runs),
    'REAL_PARSED_ACTION_QUESTION_R1',
  );

  const blindSets = computeBlindHiddenSets(detail.posts, detail.runs, detail);
  assert.equal(blindSets.unpublishedSolicitIds.has(10), false, 'R1 已 gather 公开，绝不可误伤');
  assert.equal(blindSets.unpublishedSolicitIds.has(20), true);

  const p11 = detail.posts.find((p) => p.id === 11)!;
  const p21 = detail.posts.find((p) => p.id === 21)!;
  const p22 = detail.posts.find((p) => p.id === 22)!;
  assert.equal(
    isPostBlindHidden(p11, detail, blindSets.unpublishedSolicitIds, blindSets.hiddenRunIds, blindSets.hiddenPostIds),
    false,
  );
  assert.equal(
    isPostBlindHidden(p21, detail, blindSets.unpublishedSolicitIds, blindSets.hiddenRunIds, blindSets.hiddenPostIds),
    true,
  );
  assert.equal(
    isPostBlindHidden(p22, detail, blindSets.unpublishedSolicitIds, blindSets.hiddenRunIds, blindSets.hiddenPostIds),
    true,
  );

  assert.equal(
    isRunBlindHidden(detail.runs[0]!, detail, blindSets.unpublishedSolicitIds),
    false,
    'R2 盲审严禁误伤已公开 R1 评审 Run',
  );
  assert.equal(isRunBlindHidden(detail.runs[1]!, detail, blindSets.unpublishedSolicitIds), true);
});

test('回归 3：onhostcontextchanged 增量切主题与同侧容器尺寸变更不触发无谓重排，仅跨 920px 断点提交状态', async () => {
  let storedHostCtx: HostContextLike = {
    theme: 'light',
    containerDimensions: { width: 800 },
  };
  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return {};
    },
    getHostContext() {
      return storedHostCtx;
    },
  };

  const { doc, win, controller, cleanup, getCommitCount } = await createAttachedHarness(app, 800);
  try {
    const commitsAfterMount = getCommitCount();
    const snapBefore = controller.getSnapshot();

    // 宿主仅发增量 { theme: 'dark' }
    storedHostCtx = { ...storedHostCtx, theme: 'dark' };
    app.onhostcontextchanged?.({ theme: 'dark' });
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
    assert.equal(getCommitCount(), commitsAfterMount, '纯主题变更原地更新，无需触发控制器状态提交');
    assert.equal(Object.is(controller.getSnapshot(), snapBefore), true);

    // 同侧宽度缩放（800 -> 860，未跨 920px 断点）不重排
    storedHostCtx = { ...storedHostCtx, containerDimensions: { width: 860 } };
    app.onhostcontextchanged?.({ containerDimensions: { width: 860 } });
    assert.equal(getCommitCount(), commitsAfterMount, '同侧宽度变化不得触发重排');

    // 跨越 920px 断点时才提交并切宽屏
    win.innerWidth = 980;
    storedHostCtx = { ...storedHostCtx, containerDimensions: { width: 980 } };
    app.onhostcontextchanged?.({ containerDimensions: { width: 980 } });
    assert.equal(getCommitCount(), commitsAfterMount + 1, '跨越 >=920px 断点才触发布局重排');
    assert.equal(controller.getSnapshot().isWideLayout, true);
  } finally {
    cleanup();
  }
});

test('回归 4：占位判定排除活跃运行中的正常 writerRunId，绝不误报遗留写锁', () => {
  const activeDetail: BoardCaseDetailProjection = {
    ...makeCase({ caseId: 'case-active-write', state: 'running', activeRunCount: 1 }),
    id: 'case-active-write',
    brief: 'brief',
    actorSubject: null,
    config: {},
    members: [],
    returnHolds: {},
    currentV: 0,
    currentQ: 0,
    posts: [],
    runs: [
      {
        runId: 'run-live-writer',
        memberId: 'author',
        adapter: 'agy-acp',
        status: 'running',
        releasedAt: null,
      },
    ],
    workspaces: [
      {
        id: 'ws-direct-1',
        checkoutKey: 'k',
        checkoutRoot: 'W:/repo',
        repoKey: 'r',
        kind: 'direct',
        baseCommit: null,
        ownerCaseId: 'case-active-write',
        writerRunId: 'run-live-writer',
        lifecycle: {},
        createdAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
  };

  const occupancy = resolveCaseOccupancySummary({
    caseId: activeDetail.caseId,
    unresolvedRunIds: activeDetail.unresolvedRunIds,
    caseRuns: activeDetail.runs,
    caseWorkspaces: activeDetail.workspaces,
  });
  assert.equal(occupancy.legacyWriterWorkspaces.length, 0, '活跃写 Run 正常持锁绝不可误报为遗留写锁');
  assert.equal(occupancy.hasOccupancy, false, '正常活跃写锁绝不可触发占位红框');
});

test('回归 5：筛选在途时轮询不抢占尾页重置 + 迟到旧实例尾页绝不切回旧实例', async () => {
  let resolveConvFilter!: (v: McpToolResultLike) => void;
  let resolveStaleMoreRuns!: (v: McpToolResultLike) => void;
  let listCallIdx = 0;

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      assert.equal(name, 'overseer_board_list');
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      listCallIdx += 1;

      if (listCallIdx === 1) {
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-1',
              conversationId: 'conv-1',
              runs: [makeRun({ runId: 'run-all-p1' })],
              cases: [],
              nextCursor: 'cur-all-1',
              casesNextCursor: null,
            },
          },
        };
      }
      if (args['cursor'] === 'cur-all-1') {
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-1',
              runs: [makeRun({ runId: 'run-all-p2' })],
              cases: [],
              nextCursor: 'cur-all-2',
              casesNextCursor: null,
            },
          },
        };
      }
      if (listCallIdx === 3 && args['scope'] === 'conversation' && !args['cursor']) {
        return await new Promise<McpToolResultLike>((r) => {
          resolveConvFilter = r;
        });
      }
      if (args['cursor'] === 'cur-conv-1') {
        return await new Promise<McpToolResultLike>((r) => {
          resolveStaleMoreRuns = r;
        });
      }
      return {
        structuredContent: {
          ok: true,
          data: {
            instanceId: 'sc-2',
            runs: [makeRun({ runId: 'run-sc2-fresh', instanceId: 'sc-2' })],
            cases: [],
            nextCursor: null,
            casesNextCursor: null,
          },
        },
      };
    },
  };

  const { win, controller, cleanup } = await createAttachedHarness(app, 1024);
  const hasRun = (id: string): boolean =>
    controller.getSnapshot().runs.some((r) => r.runId === id);

  try {
    // 1. 先加载 all 尾页 -> [run-all-p1, run-all-p2]
    await controller.loadMoreRuns();
    assert.equal(hasRun('run-all-p2'), true);

    // 2. 切换「当前对话」，在筛选返回前触发 3s 静默轮询（必须礼让）
    const filterPromise = controller.updateFilters({ scope: 'conversation' });
    const callsBeforePoll = listCallIdx;
    win.fireIntervals(3_000);
    await Promise.resolve();
    assert.equal(listCallIdx, callsBeforePoll, '筛选在途时静默轮询绝不得抢占 latestListSeq');

    // 3. 筛选响应返回（含新游标 cur-conv-1）：必须彻底重置旧 all 尾页，不保留 run-all-p2
    resolveConvFilter({
      structuredContent: {
        ok: true,
        data: {
          instanceId: 'sc-1',
          runs: [makeRun({ runId: 'run-conv-p1', conversationId: 'conv-1' })],
          cases: [],
          nextCursor: 'cur-conv-1',
          casesNextCursor: null,
        },
      },
    });
    await filterPromise;
    assert.equal(hasRun('run-conv-p1'), true);
    assert.equal(hasRun('run-all-p2'), false, '切换筛选后绝不可残留旧会话尾页');

    // 4. 发起旧实例 sc-1 尾页加载，期间刷新切到新实例 sc-2，再让旧实例尾页迟到返回 -> 必须丢弃
    const staleMorePromise = controller.loadMoreRuns();
    await Promise.resolve();
    await controller.refreshList();
    assert.equal(hasRun('run-sc2-fresh'), true);

    resolveStaleMoreRuns({
      structuredContent: {
        ok: true,
        data: {
          instanceId: 'sc-1',
          runs: [makeRun({ runId: 'run-old-instance-tail', instanceId: 'sc-1' })],
          cases: [],
          nextCursor: null,
          casesNextCursor: null,
        },
      },
    });
    await staleMorePromise;
    assert.equal(hasRun('run-sc2-fresh'), true);
    assert.equal(hasRun('run-old-instance-tail'), false, '旧实例迟到分页绝不得切回或混入新实例');
    assert.equal(controller.getSnapshot().instanceId, 'sc-2');
  } finally {
    cleanup();
  }
});

test('回归 6：迟到旧版 waiting 详情不覆盖新版 closed 且禁发 stop；release 后列表清空占位即使详情失败也不恢复旧占位', async () => {
  let phase: 'initial' | 'released_fail_detail' | 'closed' = 'initial';
  const slowDetailHolder: { resolve: ((v: McpToolResultLike) => void) | null } = { resolve: null };
  let stopCalls = 0;

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_stop') {
        stopCalls += 1;
        return { structuredContent: { ok: true, data: {} } };
      }
      if (name === 'overseer_board_list') {
        if (phase === 'initial') {
          return {
            structuredContent: {
              ok: true,
              data: {
                runs: [],
                cases: [
                  makeCase({
                    caseId: 'c-life',
                    state: 'waiting',
                    revision: 2,
                    unresolvedRunIds: ['run-unk-old'],
                    exit: { class: 'fault', reason: 'handle_lost' },
                  }),
                ],
                nextCursor: null,
                casesNextCursor: null,
              },
            },
          };
        }
        if (phase === 'released_fail_detail') {
          return {
            structuredContent: {
              ok: true,
              data: {
                runs: [],
                cases: [
                  makeCase({
                    caseId: 'c-life',
                    state: 'waiting',
                    revision: 3,
                    unresolvedRunIds: [],
                    exit: { class: 'needs_ruling', reason: 'released' },
                    updatedAt: '2026-01-03T00:00:00.000Z',
                  }),
                ],
                nextCursor: null,
                casesNextCursor: null,
              },
            },
          };
        }
        return {
          structuredContent: {
            ok: true,
            data: {
              runs: [],
              cases: [
                makeCase({
                  caseId: 'c-life',
                  state: 'closed',
                  revision: 4,
                  unresolvedRunIds: [],
                  exit: { class: 'converged', reason: 'closed_ok' },
                  updatedAt: '2026-01-04T00:00:00.000Z',
                  closedAt: '2026-01-04T00:00:00.000Z',
                }),
              ],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }

      if (name === 'overseer_board_detail' && args['caseId'] === 'c-life') {
        if (phase === 'initial') {
          return {
            structuredContent: {
              ok: true,
              data: {
                ...makeCase({
                  caseId: 'c-life',
                  state: 'waiting',
                  revision: 2,
                  unresolvedRunIds: ['run-unk-old'],
                  exit: { class: 'fault', reason: 'handle_lost' },
                }),
                id: 'c-life',
                brief: 'b',
                actorSubject: null,
                config: {},
                members: [],
                returnHolds: {},
                currentV: 0,
                currentQ: 0,
                posts: [],
                runs: [{ runId: 'run-unk-old', memberId: 'm1', adapter: 'agy-acp', status: 'unknown', releasedAt: null }],
                workspaces: [
                  {
                    id: 'ws-1',
                    checkoutKey: 'k',
                    checkoutRoot: 'W:/repo',
                    repoKey: 'r',
                    kind: 'direct',
                    baseCommit: null,
                    ownerCaseId: 'c-life',
                    writerRunId: 'run-unk-old',
                    lifecycle: {},
                    createdAt: '2026-01-02T00:00:00.000Z',
                    updatedAt: '2026-01-02T00:00:00.000Z',
                  },
                ],
              },
            },
          };
        }
        if (phase === 'released_fail_detail') {
          return {
            isError: true,
            structuredContent: { ok: false, error: { code: 'INTERNAL_ERROR', message: 'detail temp fail' } },
          };
        }
        return await new Promise<McpToolResultLike>((r) => {
          slowDetailHolder.resolve = r;
        });
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const { controller, cleanup } = await createAttachedHarness(app, 1024);
  try {
    // 1. 选中 c-life（rev=2，有未释放 unknown 占位）
    await controller.selectCase('c-life');
    assert.deepEqual(controller.getSnapshot().caseDetails['c-life']?.unresolvedRunIds, ['run-unk-old']);

    // 2. release 后列表更新 rev=3 + unresolvedRunIds: []，且自动触发的详情刷新失败 -> 占位必须立即清零！
    phase = 'released_fail_detail';
    await controller.refreshList();
    await new Promise((r) => setTimeout(r, 15));
    const afterRelease = controller.getSnapshot().caseDetails['c-life']!;
    assert.equal(afterRelease.revision, 3);
    assert.deepEqual(afterRelease.unresolvedRunIds, []);
    assert.equal(
      afterRelease.runs.some((r) => r.status === 'unknown' && !r.releasedAt),
      false,
      'release 后列表返回 unresolvedRunIds:[]，即使详情刷新失败也绝不得从旧缓存恢复 unknown 占位',
    );
    assert.equal(
      afterRelease.workspaces.some((w) => w.writerRunId === 'run-unk-old'),
      false,
    );

    // 3. 列表更新到 rev=4 closed，然后迟到的旧 rev=2 waiting 详情返回 -> 绝不倒退且禁发 stop！
    phase = 'closed';
    await controller.refreshList();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(slowDetailHolder.resolve, '应已发起 rev=4 对应的详情刷新');
    slowDetailHolder.resolve({
      structuredContent: {
        ok: true,
        data: {
          ...makeCase({ caseId: 'c-life', state: 'waiting', revision: 2, exit: { class: 'fault', reason: 'stale' } }),
          id: 'c-life',
          brief: 'b',
          actorSubject: null,
          config: {},
          members: [],
          returnHolds: {},
          currentV: 0,
          currentQ: 0,
          posts: [],
          runs: [],
          workspaces: [],
        },
      },
    });
    await new Promise((r) => setTimeout(r, 15));

    const detailAfterStale = controller.getSnapshot().caseDetails['c-life']!;
    assert.equal(detailAfterStale.state, 'closed', '迟到旧详情绝不得将已结案详情倒退回 waiting');
    assert.equal(detailAfterStale.revision, 4);
    await controller.stopCase('c-life');
    assert.equal(stopCalls, 0, '已结案 Case 严禁发出 stop 请求');
  } finally {
    cleanup();
  }
});
