// tests/unit/ui/board-rework2-regressions.test.ts — Wave 5B 第二轮盲审返工精准纯逻辑与控制器回归测试（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import {
  attachBoardLifecycle,
  createBoardController,
  createInitialBoardState,
  type McpAppLike,
  type McpToolResultLike,
} from '@ovsr/ui';
import { extractLatestVisibleAskHumanQuestion } from '../../../packages/ui/src/blind-visibility.ts';
import { resolveCaseOccupancySummary } from '../../../packages/ui/src/formatters.ts';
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
    reason: 'ask_human',
    revision: 1,
    segment: 1,
    waitId: `${overrides.caseId}.s1`,
    remainingRuns: 3,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: { class: 'needs_ruling', reason: 'ask_human' },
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
  const controller = createBoardController({
    app,
    state,
    onRender: () => {},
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
  return { doc, win, root, state, controller, cleanup };
}

test('R2-1：列表触发 512 KiB TOO_LARGE 后自动折半降 limit 恢复展示并保留分页入口', async () => {
  const seenLimits: Array<number | undefined> = [];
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
      const limit = typeof args['limit'] === 'number' ? args['limit'] : 30;
      seenLimits.push(args['limit'] as number | undefined);
      if (limit > 15) {
        return {
          isError: true,
          structuredContent: {
            ok: false,
            error: { code: 'TOO_LARGE', message: 'payload > 512KiB', next: 'refresh' },
          },
        };
      }
      return {
        structuredContent: {
          ok: true,
          data: {
            runs: [makeRun({ runId: args['cursor'] ? 'run-page-2' : 'run-page-1' })],
            cases: [],
            nextCursor: args['cursor'] ? null : 'cur-15',
            casesNextCursor: null,
          },
        },
      };
    },
  };

  const { controller, cleanup } = await createAttachedHarness(app, 1024);
  try {
    assert.deepEqual(seenLimits, [undefined, 15], '首屏遇 TOO_LARGE 必须折半降为 limit=15 重试恢复');
    assert.deepEqual(
      controller.getSnapshot().runs.map((r) => r.runId),
      ['run-page-1'],
    );
    assert.equal(controller.getSnapshot().nextCursor, 'cur-15', '降档恢复后必须保留加载更多游标');

    // 后续翻页直接复用已收敛的安全 limit=15，不再重复撞墙 TOO_LARGE
    await controller.loadMoreRuns();
    assert.deepEqual(seenLimits, [undefined, 15, 15]);
    assert.deepEqual(
      controller.getSnapshot().runs.map((r) => r.runId),
      ['run-page-1', 'run-page-2'],
    );
  } finally {
    cleanup();
  }
});

test('R2-2：迟到的旧 starting Run 详情绝不覆盖已完成 Run 详情，也不重新开放停止权限', async () => {
  let settled = false;
  let detailCalls = 0;
  const slowStartingHolder: { resolve: ((v: McpToolResultLike) => void) | null } = { resolve: null };

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    async callServerTool({ name }): Promise<McpToolResultLike> {
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              runs: [
                makeRun({
                  runId: 'run-race-1',
                  status: settled ? 'completed' : 'starting',
                  canStop: !settled,
                  updatedAt: settled ? '2026-01-02T00:05:00.000Z' : '2026-01-02T00:01:00.000Z',
                }),
              ],
              cases: [],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        detailCalls += 1;
        if (detailCalls === 1) {
          return await new Promise<McpToolResultLike>((r) => {
            slowStartingHolder.resolve = r;
          });
        }
        const completedDetail: BoardRunDetailProjection = {
          ...makeRun({
            runId: 'run-race-1',
            status: 'completed',
            canStop: false,
            updatedAt: '2026-01-02T00:05:00.000Z',
          }),
          projectRoot: 'W:/repo',
          caseState: 'closed',
          workspace: null,
        };
        return { structuredContent: { ok: true, data: completedDetail } };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const { win, controller, cleanup } = await createAttachedHarness(app, 1024);
  try {
    // 1. 选中 run-race-1（发起第 1 次慢请求）
    const slowSelect = controller.selectRun('run-race-1');
    await Promise.resolve();
    assert.ok(slowStartingHolder.resolve);

    // 2. Run 结算为 completed，触发轮询 -> 拉取第 2 次详情立刻完成
    settled = true;
    win.fireIntervals(3_000);
    await new Promise((r) => setTimeout(r, 25));

    // 3. 此时第 1 次迟到的 starting 详情返回 -> 必须被丢弃！
    slowStartingHolder.resolve!({
      structuredContent: {
        ok: true,
        data: {
          ...makeRun({
            runId: 'run-race-1',
            status: 'starting',
            canStop: true,
            updatedAt: '2026-01-02T00:01:00.000Z',
          }),
          projectRoot: 'W:/repo',
          caseState: 'running',
          workspace: null,
        },
      },
    });
    await slowSelect;

    const detail = controller.getSnapshot().runDetails['run-race-1']!;
    assert.equal(detail.status, 'completed', '迟到 starting 详情绝不可倒退覆盖已完成状态');
    assert.equal(detail.canStop, false, '已完成 Run 详情绝不可重新开放停止权限');
  } finally {
    cleanup();
  }
});

test('R2-3：首屏确认无续页后迟到第二页被丢弃；切换筛选期间手动刷新双失败仍回滚已确认筛选', async () => {
  let hasMoreRuns = true;
  let failConversationAndRefresh = false;
  const slowPage2Holder: { resolve: ((v: McpToolResultLike) => void) | null } = { resolve: null };
  const slowConvHolder: { resolve: ((v: McpToolResultLike) => void) | null } = { resolve: null };

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    async callServerTool({ arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (args['cursor'] === 'cur-run-p1') {
        return await new Promise<McpToolResultLike>((r) => {
          slowPage2Holder.resolve = r;
        });
      }
      if (failConversationAndRefresh) {
        if (!slowConvHolder.resolve) {
          return await new Promise<McpToolResultLike>((r) => {
            slowConvHolder.resolve = r;
          });
        }
        return {
          isError: true,
          structuredContent: { ok: false, error: { code: 'INTERNAL_ERROR', message: 'manual refresh fail' } },
        };
      }
      return {
        structuredContent: {
          ok: true,
          data: {
            runs: [makeRun({ runId: 'run-active-1', status: 'running', canStop: true })],
            cases: [],
            nextCursor: hasMoreRuns ? 'cur-run-p1' : null,
            casesNextCursor: null,
          },
        },
      };
    },
  };

  const { win, controller, cleanup } = await createAttachedHarness(app, 1024);
  try {
    // 路径 A：挂起第 2 页加载 -> 轮询确认无续页（nextCursor: null）-> 迟到第 2 页返回必须被丢弃
    const slowMore = controller.loadMoreRuns();
    await Promise.resolve();
    assert.ok(slowPage2Holder.resolve);

    hasMoreRuns = false;
    win.fireIntervals(3_000);
    await new Promise((r) => setTimeout(r, 15));

    slowPage2Holder.resolve!({
      structuredContent: {
        ok: true,
        data: {
          runs: [makeRun({ runId: 'run-stale-page2', status: 'running', canStop: true })],
          cases: [],
          nextCursor: null,
          casesNextCursor: null,
        },
      },
    });
    await slowMore;
    assert.equal(
      controller.getSnapshot().runs.some((r) => r.runId === 'run-stale-page2'),
      false,
      '首屏确认 nextCursor=null 后，迟到第 2 页绝不得重新追加',
    );

    // 路径 B：切换 conversation 期间点击手动刷新，两者均失败 -> scope 必须回滚为已确认的 all！
    failConversationAndRefresh = true;
    const convPromise = controller.updateFilters({ scope: 'conversation' });
    await Promise.resolve();
    assert.ok(slowConvHolder.resolve);

    await controller.refreshList();
    slowConvHolder.resolve!({
      isError: true,
      structuredContent: { ok: false, error: { code: 'INTERNAL_ERROR', message: 'conv fail' } },
    });
    await convPromise;

    assert.equal(
      controller.getSnapshot().filters.scope,
      'all',
      '筛选与手动刷新双失败后必须回滚到已确认筛选 all',
    );
  } finally {
    cleanup();
  }
});

test('R2-4：跨 Case 共享工作区上其他 Case 的正常写锁绝不在当前只读 Case 误报为遗留写锁', () => {
  const caseBDetail: BoardCaseDetailProjection = {
    ...makeCase({ caseId: 'case-B-readonly', state: 'waiting', unresolvedRunIds: [] }),
    id: 'case-B-readonly',
    brief: 'readonly consult on shared repo',
    actorSubject: null,
    config: {},
    members: [],
    returnHolds: {},
    currentV: 0,
    currentQ: 0,
    posts: [],
    runs: [
      {
        runId: 'run-B-read',
        memberId: 'advisor',
        adapter: 'agy-acp',
        status: 'completed',
        releasedAt: '2026-01-02T00:01:00.000Z',
      },
    ],
    workspaces: [
      {
        id: 'ws-shared-direct',
        checkoutKey: 'k',
        checkoutRoot: 'W:/shared-repo',
        repoKey: 'r',
        kind: 'direct',
        baseCommit: null,
        ownerCaseId: 'case-A-writer',
        writerRunId: 'run-A-writing',
        lifecycle: {},
        createdAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
  };

  const occupancy = resolveCaseOccupancySummary({
    caseId: caseBDetail.caseId,
    unresolvedRunIds: caseBDetail.unresolvedRunIds,
    caseRuns: caseBDetail.runs,
    caseWorkspaces: caseBDetail.workspaces,
  });
  assert.equal(
    occupancy.legacyWriterWorkspaces.length,
    0,
    '属于其他 Case 的共享工作区写锁绝不得在只读 Case B 误报为遗留占位',
  );
  assert.equal(occupancy.hasOccupancy, false, '跨 Case 正常写锁绝不可在只读 Case B 触发占位红框');
});

test('R2-5：超过 100/500 帖时自动沿 afterPostId 续拉末尾帖子，等待面板提取最新可见 ask_human.question', async () => {
  const allPosts: BoardPostProjection[] = [];
  for (let i = 1; i <= 505; i += 1) {
    const payload: Record<string, unknown> =
      i === 1
        ? { kind: 'ask_human', question: 'OLD_QUESTION_AT_POST_1' }
        : i === 505
          ? {
              parsedAction: {
                ok: true,
                implicit: false,
                action: { action: 'ask_human', question: 'LATEST_QUESTION_AT_POST_505' },
              },
            }
          : { summary: `post ${i}` };
    allPosts.push({
      id: i,
      caseId: 'case-many-posts',
      segment: 1,
      kind: i === 1 ? 'question' : 'reply',
      fromMember: 'm1',
      toMembers: null,
      refPostId: null,
      sourceRunId: null,
      requestId: null,
      payload,
      receipt: null,
      createdAt: '2026-01-02T00:00:00.000Z',
    });
  }

  const detailCalls: Array<{ afterPostId?: number; limit?: number }> = [];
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
            data: {
              runs: [],
              cases: [makeCase({ caseId: 'case-many-posts', state: 'waiting' })],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        const afterPostId = typeof args['afterPostId'] === 'number' ? args['afterPostId'] : 0;
        const limit = typeof args['limit'] === 'number' ? args['limit'] : 100;
        detailCalls.push({ afterPostId, limit });
        const slice = allPosts.filter((p) => p.id > afterPostId).slice(0, limit);
        const detail: BoardCaseDetailProjection = {
          ...makeCase({ caseId: 'case-many-posts', state: 'waiting' }),
          id: 'case-many-posts',
          brief: 'many posts',
          actorSubject: null,
          config: {},
          members: [],
          returnHolds: {},
          currentV: 0,
          currentQ: 0,
          posts: slice,
          runs: [],
          workspaces: [],
        };
        return { structuredContent: { ok: true, data: detail } };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const { controller, cleanup } = await createAttachedHarness(app, 1024);
  try {
    await controller.selectCase('case-many-posts');

    assert.deepEqual(detailCalls, [
      { afterPostId: 0, limit: 500 },
      { afterPostId: 500, limit: 500 },
    ]);
    const loadedDetail = controller.getSnapshot().caseDetails['case-many-posts']!;
    assert.equal(loadedDetail.posts.length, 505);
    assert.equal(
      extractLatestVisibleAskHumanQuestion(loadedDetail.posts, loadedDetail, loadedDetail.runs),
      'LATEST_QUESTION_AT_POST_505',
    );
  } finally {
    cleanup();
  }
});
