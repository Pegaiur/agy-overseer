// tests/unit/ui/board-rework2-regressions.test.ts — Wave 5B 第二轮盲审返工精准回归测试（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import { mountBoard, type McpAppLike, type McpToolResultLike } from '@ovsr/ui';
import { renderCaseDetailPanel } from '../../../packages/ui/src/case-card.ts';
import { MemDocument, MemElement, MemWindow, findAll } from '../../support/mem-dom.ts';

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

test('R2-1：列表触发 512 KiB TOO_LARGE 后自动折半降 limit 恢复展示并保留分页入口', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1024);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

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

  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    assert.deepEqual(seenLimits, [undefined, 15], '首屏遇 TOO_LARGE 必须折半降为 limit=15 重试恢复');
    assert.equal(
      findAll(root, (el) => el.tagName === 'article' && el.getAttribute('data-run-id') === 'run-page-1').length,
      1,
    );
    const loadMoreBtn = findAll(root, (el) => el.getAttribute('data-action') === 'load-more-runs')[0];
    assert.ok(loadMoreBtn, '降档恢复后必须保留加载更多分页按钮');

    // 后续翻页直接复用已收敛的安全 limit=15，不再重复撞墙 TOO_LARGE
    loadMoreBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(seenLimits, [undefined, 15, 15]);
    assert.equal(
      findAll(root, (el) => el.tagName === 'article' && el.getAttribute('data-run-id') === 'run-page-2').length,
      1,
    );
  } finally {
    cleanup();
  }
});

test('R2-2：迟到的旧 starting Run 详情绝不覆盖已完成 Run 详情，也不重新显示停止按钮', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1024);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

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
          // 第 1 次详情请求挂起，模拟慢响应 starting
          return await new Promise<McpToolResultLike>((r) => {
            slowStartingHolder.resolve = r;
          });
        }
        // 第 2 次详情请求立刻返回 completed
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

  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    // 1. 选中 run-race-1（发起第 1 次慢请求）
    findAll(root, (el) => el.getAttribute('data-action') === 'select-run')[0]!.click();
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
    await new Promise((r) => setTimeout(r, 20));

    const detailPanel = findAll(root, (el) => el.getAttribute('data-detail-run-id') === 'run-race-1')[0]!;
    assert.ok(detailPanel.collectText().includes('已完成'));
    assert.equal(detailPanel.collectText().includes('启动中'), false, '迟到 starting 详情绝不可倒退覆盖已完成状态');
    assert.equal(
      findAll(detailPanel, (el) => el.getAttribute('data-action') === 'detail-stop-run').length,
      0,
      '已完成 Run 详情绝不可重新出现停止按钮',
    );
  } finally {
    cleanup();
  }
});

test('R2-3：首屏确认无续页后迟到第二页被丢弃；切换筛选期间手动刷新双失败仍回滚已确认筛选', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1024);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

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

  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    // 路径 A：挂起第 2 页加载 -> 轮询确认无续页（nextCursor: null）-> 迟到第 2 页返回必须被丢弃
    findAll(root, (el) => el.getAttribute('data-action') === 'load-more-runs')[0]!.click();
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
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      findAll(root, (el) => el.tagName === 'article' && el.getAttribute('data-run-id') === 'run-stale-page2').length,
      0,
      '首屏确认 nextCursor=null 后，迟到第 2 页绝不得重新追加',
    );

    // 路径 B：切换 conversation 期间点击手动刷新，两者均失败 -> scope 必须回滚为已确认的 all！
    failConversationAndRefresh = true;
    findAll(root, (el) => el.getAttribute('data-filter-scope') === 'conversation')[0]!.click();
    await Promise.resolve();
    assert.ok(slowConvHolder.resolve);

    findAll(root, (el) => el.getAttribute('data-action') === 'refresh')[0]!.click();
    await new Promise((r) => setTimeout(r, 15));
    slowConvHolder.resolve!({
      isError: true,
      structuredContent: { ok: false, error: { code: 'INTERNAL_ERROR', message: 'conv fail' } },
    });
    await new Promise((r) => setTimeout(r, 15));

    const boardEl = findAll(root, (el) => el.getAttribute('class') === 'ov-board')[0]!;
    assert.equal(boardEl.getAttribute('data-scope'), 'all', '筛选与手动刷新双失败后必须回滚到已确认筛选 all');
  } finally {
    cleanup();
  }
});

test('R2-4：跨 Case 共享工作区上其他 Case 的正常写锁绝不在当前只读 Case 误报为遗留写锁', () => {
  const doc = new MemDocument();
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

  const panel = renderCaseDetailPanel(doc, caseBDetail, Date.now(), {
    onSelectCase: () => {},
    onSelectRun: () => {},
    onStopCase: () => {},
    onOpenSceneCase: () => {},
  }) as MemElement;

  assert.equal(
    findAll(panel, (el) => el.getAttribute('data-occupancy-section') === 'true').length,
    0,
    '属于其他 Case 的共享工作区写锁绝不得在只读 Case B 误报为遗留占位',
  );
});

test('R2-5：超过 100/500 帖时自动沿 afterPostId 续拉末尾帖子，等待面板展示最新可见 ask_human.question', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1024);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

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

  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    findAll(root, (el) => el.getAttribute('data-action') === 'select-case')[0]!.click();
    await new Promise((r) => setTimeout(r, 30));

    assert.deepEqual(detailCalls, [
      { afterPostId: 0, limit: 500 },
      { afterPostId: 500, limit: 500 },
    ]);
    const qBox = findAll(root, (el) => el.getAttribute('data-ask-human-question') === 'true')[0]!;
    assert.ok(qBox, '等待面板必须渲染最新提问框');
    assert.ok(qBox.collectText().includes('LATEST_QUESTION_AT_POST_505'));
    assert.equal(qBox.collectText().includes('OLD_QUESTION_AT_POST_1'), false);
  } finally {
    cleanup();
  }
});
