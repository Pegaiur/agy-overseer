// tests/unit/ui/board-polling-wave3.test.ts — Wave 3 实证轮询减负单测：includeCatalog、3s↔9s 空闲退避与盲审安全 afterPostId 增量续拉（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import {
  attachBoardLifecycle,
  createBoardController,
  createInitialBoardState,
  hasActiveBoardWork,
  type McpAppLike,
  type McpToolResultLike,
} from '@ovsr/ui';
import { MemDocument, MemElement, MemWindow } from '../../support/mem-dom.ts';

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function waitUntil(pred: () => boolean, label: string, timeoutMs = 1500): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() <= deadline) {
    if (pred()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (!pred()) {
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
  }
}

function makeRun(overrides: Partial<BoardRunProjection> & { runId: string }): BoardRunProjection {
  const ts = overrides.updatedAt ?? '2026-12-25T00:00:00.000Z';
  return {
    id: overrides.runId,
    caseId: overrides.caseId ?? 'case-1',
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
    conversationId: 'conv-1',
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

function makeCase(overrides: Partial<BoardCompactCaseProjection> & { caseId: string }): BoardCompactCaseProjection {
  const ts = overrides.updatedAt ?? '2026-12-25T00:00:00.000Z';
  return {
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: '/demo/repo',
    title: overrides.caseId,
    state: 'closed',
    reason: null,
    revision: 2,
    segment: 1,
    waitId: `${overrides.caseId}.s1`,
    remainingRuns: 2,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: ts,
    updatedAt: ts,
    closedAt: ts,
    ...overrides,
  };
}

function makePost(
  id: number,
  caseId: string,
  kind: string,
  payload: Record<string, unknown>,
  extra: Partial<BoardPostProjection> = {},
): BoardPostProjection {
  return {
    id,
    caseId,
    segment: 1,
    kind,
    fromMember: 'author',
    toMembers: null,
    refPostId: null,
    sourceRunId: null,
    requestId: null,
    payload,
    receipt: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    ...extra,
  };
}

function makeWs(id: string): BoardWorkspaceProjection {
  return {
    id,
    checkoutKey: `k-${id}`,
    checkoutRoot: `/demo/${id}`,
    repoKey: `r-${id}`,
    kind: 'direct',
    baseCommit: 'abc',
    ownerCaseId: null,
    writerRunId: null,
    lifecycle: {},
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
  };
}

test('抽屉关闭时静默轮询传 includeCatalog: false 并保留目录缓存，第 5 次/打开抽屉/手动刷新同步目录且正确清空 workerWarnings: []', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  const listCalls: Array<Record<string, unknown>> = [];
  let warningsRepaired = false;

  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      assert.equal(name, 'overseer_board_list');
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      listCalls.push(args);
      const includeCatalog = args['includeCatalog'] !== false;
      return {
        structuredContent: {
          ok: true,
          data: {
            asOf: '2026-12-25T00:00:00.000Z',
            runs: [],
            cases: [],
            nextCursor: null,
            casesNextCursor: null,
            activeRunCount: 0,
            activeCaseCount: 0,
            waitingCaseCount: 0,
            unresolvedUnknownCount: 0,
            hasConversationContext: true,
            ...(includeCatalog
              ? {
                  workspaces: [makeWs('ws-cached')],
                  workers: [{ id: 'worker', available: true }],
                  workersStatus: warningsRepaired ? 'ok' : 'fallback',
                  workerWarnings: warningsRepaired ? [] : ['workers_config_invalid_json'],
                }
              : {}),
          },
        },
      };
    },
  };

  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });

  // 1. 首屏手动拉取：省略 includeCatalog（默认 true），获取完整目录与旧告警
  await controller.refreshList();
  assert.equal(listCalls[0]!['includeCatalog'], undefined);
  assert.equal(controller.getSnapshot().workers.length, 1);
  assert.equal(controller.getSnapshot().workspaces.length, 1);
  assert.deepEqual(controller.getSnapshot().workerWarnings, ['workers_config_invalid_json']);

  // 2. 修复服务端配置，但接下来 4 次抽屉关闭时的静默轮询均传 includeCatalog: false，保留现有目录与缓存告警
  warningsRepaired = true;
  for (let i = 1; i <= 4; i += 1) {
    await controller.refreshList({ silent: true });
    assert.equal(listCalls[i]!['includeCatalog'], false, `第 ${i} 次静默轮询应传 includeCatalog: false`);
    assert.equal(controller.getSnapshot().workers.length, 1);
    assert.equal(controller.getSnapshot().workspaces.length, 1);
    assert.deepEqual(controller.getSnapshot().workerWarnings, ['workers_config_invalid_json']);
  }

  // 3. 第 5 次静默轮询自动同步完整目录，显式下发 workerWarnings: [] 必须彻底清空旧告警！
  await controller.refreshList({ silent: true });
  assert.equal(listCalls[5]!['includeCatalog'], undefined, '第 5 次静默轮询应同步完整目录');
  assert.deepEqual(controller.getSnapshot().workerWarnings, []);
  assert.equal(controller.getSnapshot().workersStatus, 'ok');

  // 4. 打开 Workers 抽屉时，静默轮询立即传完整目录（不跳过）
  controller.setActiveDrawer('workers');
  await controller.refreshList({ silent: true });
  assert.equal(listCalls[6]!['includeCatalog'], undefined, '抽屉打开态静默轮询应同步目录');
});

test('3s ↔ ~9s 空闲退避：无活跃任务跳过前 2 个 tick、第 3 个 tick 轮询；visibilitychange/筛选/手动刷新立即复位', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1200);
  const root = doc.createElement('main') as MemElement & { clientWidth?: number };
  root.setAttribute('id', 'overseer-root');
  root.clientWidth = 1200;

  let activeMode = false;
  const listCalls: Array<Record<string, unknown>> = [];

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {}, updateModelContext: {} };
    },
    getHostContext() {
      return { theme: 'dark' };
    },
    async updateModelContext() {
      return { ok: true };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      assert.equal(name, 'overseer_board_list');
      listCalls.push((rawArgs ?? {}) as Record<string, unknown>);
      return {
        structuredContent: {
          ok: true,
          data: {
            asOf: '2026-12-25T00:00:00.000Z',
            runs: activeMode ? [makeRun({ runId: 'r-active', status: 'running' })] : [makeRun({ runId: 'r-done', status: 'completed' })],
            cases: [],
            activeRunCount: activeMode ? 1 : 0,
            activeCaseCount: 0,
            waitingCaseCount: 0,
            unresolvedUnknownCount: 0,
            nextCursor: null,
            casesNextCursor: null,
          },
        },
      };
    },
  };

  let disposed = false;
  const state = createInitialBoardState();
  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => disposed });
  const cleanup = await attachBoardLifecycle({
    env: { doc, win, root, app },
    state,
    controller,
    isDisposed: () => disposed,
    markDisposed: () => {
      disposed = true;
    },
  });

  try {
    // 初始连接完成：同步 canUpdateModelContext=true 且完成首屏拉取
    assert.equal(controller.getSnapshot().canUpdateModelContext, true);
    assert.equal(listCalls.length, 1);
    assert.equal(hasActiveBoardWork(state), false);

    // 确认保留 [1000, 3000] 双基础定时器
    assert.deepEqual([...win.intervals.values()].map((t) => t.ms).sort((a, b) => a - b), [1_000, 3_000]);

    // 空闲态：前 2 个 3s tick 跳过，第 3 个 tick（9s）发起轮询
    win.fireIntervals(3_000);
    await flushMicrotasks();
    assert.equal(listCalls.length, 1, '空闲第 1 个 3s tick 应跳过');

    win.fireIntervals(3_000);
    await flushMicrotasks();
    assert.equal(listCalls.length, 1, '空闲第 2 个 3s tick 应跳过');

    win.fireIntervals(3_000);
    await waitUntil(() => listCalls.length === 2, '空闲第 3 个 3s tick（9s）触发静默轮询');

    // 跳过 1 个 tick 后，visibilitychange 恢复可见 -> 立即复位并即时刷新
    win.fireIntervals(3_000);
    await flushMicrotasks();
    assert.equal(listCalls.length, 2);

    doc.visibilityState = 'visible';
    doc.dispatch('visibilitychange');
    await waitUntil(() => listCalls.length === 3, 'visibilitychange 恢复可见立即刷新');

    // 复位后再次从第 1 个空闲 tick 起算（跳过前 2 个）
    win.fireIntervals(3_000);
    await flushMicrotasks();
    assert.equal(listCalls.length, 3);

    // 人工筛选切换：立即刷新并复位退避计数
    await controller.updateFilters({ adapter: 'agy-acp' });
    assert.equal(listCalls.length, 4);
    win.fireIntervals(3_000);
    await flushMicrotasks();
    assert.equal(listCalls.length, 4, '筛选交互复位后重新从第 1 个空闲 tick 起算');

    // 切换为活跃任务态后，每个 3s tick 均立即轮询
    activeMode = true;
    await controller.refreshList();
    assert.equal(listCalls.length, 5);
    assert.equal(hasActiveBoardWork(state), true);

    win.fireIntervals(3_000);
    await waitUntil(() => listCalls.length === 6, '有活跃任务时 3s tick 立即轮询');
  } finally {
    cleanup();
  }
});

test('loadCaseDetail 盲审安全 afterPostId 增量续拉与同段 publish / 段跳强制回退全拉回归', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;

  const caseId = 'case-inc-1';
  const baseCase = makeCase({ caseId, state: 'waiting', revision: 2, segment: 1 });
  let serverSegment = 1;
  let serverRev = 2;
  let serverPosts: BoardPostProjection[] = [
    makePost(1, caseId, 'brief', { text: '初始简报' }),
    makePost(2, caseId, 'reply', { text: '第一轮答复' }),
  ];

  const detailCalls: Array<Record<string, unknown>> = [];

  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      assert.equal(name, 'overseer_board_detail');
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      detailCalls.push(args);
      const afterPostId = typeof args['afterPostId'] === 'number' ? args['afterPostId'] : undefined;
      const posts = afterPostId !== undefined ? serverPosts.filter((p) => p.id > afterPostId) : serverPosts;
      const detail: BoardCaseDetailProjection = {
        ...baseCase,
        id: caseId,
        revision: serverRev,
        segment: serverSegment,
        brief: 'brief',
        actorSubject: 'host',
        config: {},
        members: [],
        returnHolds: {},
        currentV: 1,
        currentQ: 1,
        posts,
        runs: [],
        workspaces: [],
      };
      return { structuredContent: { ok: true, data: detail } };
    },
  };

  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });

  // 1. 首次拉取：无缓存，全量拉取（无 afterPostId）
  await controller.selectCase(caseId);
  assert.equal(detailCalls.length, 1);
  assert.equal(detailCalls[0]!['afterPostId'], undefined);
  assert.deepEqual(
    controller.getSnapshot().caseDetails[caseId]!.posts.map((p) => p.id),
    [1, 2],
  );

  // 2. 同段新增普通非盲审帖：命中安全增量续拉（afterPostId=2），合并为 [1, 2, 3]
  serverPosts = [...serverPosts, makePost(3, caseId, 'reply', { text: '增量新帖 #3' })];
  serverRev = 3;
  await controller.selectCase(caseId);
  assert.equal(detailCalls.length, 2);
  assert.equal(detailCalls[1]!['afterPostId'], 2, '安全非盲审同段刷新应走 afterPostId=2 增量续拉');
  assert.deepEqual(
    controller.getSnapshot().caseDetails[caseId]!.posts.map((p) => p.id),
    [1, 2, 3],
  );

  // 3. 同段发生 publish / gather 公开事件（历史帖 #2 内容解封更新）：
  // 先发 afterPostId=3 增量 -> 二次核验识别到 gather 公开帖 -> 立即丢弃增量并强制全量重拉（afterPostId: undefined）！
  serverPosts = [
    makePost(1, caseId, 'brief', { text: '初始简报' }),
    makePost(2, caseId, 'reply', { text: 'UNMASKED_HISTORICAL_POST_2' }),
    makePost(3, caseId, 'reply', { text: '增量新帖 #3' }),
    makePost(4, caseId, 'gather', { kind: 'review_gather', text: '同段齐卷公开广播' }),
  ];
  serverRev = 4;
  await controller.selectCase(caseId);
  assert.equal(detailCalls.length, 4, '检测到同段 gather 公开帖必须立即追加一次全量重拉');
  assert.equal(detailCalls[2]!['afterPostId'], 3);
  assert.equal(detailCalls[3]!['afterPostId'], undefined, '回退全量重拉不得携带 afterPostId');
  const post2AfterPublish = controller.getSnapshot().caseDetails[caseId]!.posts.find((p) => p.id === 2);
  assert.equal(post2AfterPublish?.payload['text'], 'UNMASKED_HISTORICAL_POST_2');

  // 4. 发生段跳（segment 1 -> 2）：增量返回发现 segment 变化 -> 立即丢弃增量并强制全量重拉
  serverSegment = 2;
  serverRev = 5;
  serverPosts = [
    ...serverPosts,
    makePost(5, caseId, 'brief', { text: 'Segment #2 新简报' }, { segment: 2 }),
  ];
  await controller.selectCase(caseId);
  assert.equal(detailCalls.length, 6);
  assert.equal(detailCalls[4]!['afterPostId'], 4);
  assert.equal(detailCalls[5]!['afterPostId'], undefined, '段跳后必须强制回退全量重拉');
  assert.equal(controller.getSnapshot().caseDetails[caseId]!.segment, 2);
});

test('常规 refreshList({ silent: true }) 同段非盲审版本推进连续命中 afterPostId 增量续拉', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  const caseId = 'case-silent-inc';
  let serverRev = 1;
  let serverUpdatedAt = '2026-12-25T10:00:01.000Z';
  const allPosts: BoardPostProjection[] = [
    makePost(1, caseId, 'brief', { text: '初始简报' }),
    makePost(2, caseId, 'reply', { text: '初始答复' }),
  ];
  const detailCalls: Array<Record<string, unknown>> = [];

  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-inc',
              runs: [],
              cases: [makeCase({ caseId, state: 'running', revision: serverRev, segment: 1, updatedAt: serverUpdatedAt })],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      detailCalls.push(args);
      const after = typeof args['afterPostId'] === 'number' ? args['afterPostId'] : undefined;
      const posts = after !== undefined ? allPosts.filter((p) => p.id > after) : [...allPosts];
      const base = makeCase({ caseId, state: 'running', revision: serverRev, segment: 1, updatedAt: serverUpdatedAt });
      const detail: BoardCaseDetailProjection = {
        ...base,
        id: caseId,
        brief: 'brief',
        actorSubject: 'host',
        config: {},
        members: [],
        returnHolds: {},
        currentV: 1,
        currentQ: 1,
        posts,
        runs: [],
        workspaces: [],
      };
      return { structuredContent: { ok: true, data: detail } };
    },
  };

  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });
  await controller.refreshList();
  await controller.selectCase(caseId);
  assert.equal(detailCalls.length, 1);
  assert.equal(detailCalls[0]!['afterPostId'], undefined);

  // 连续 3 个同段非盲审版本推进：每次静默轮询都必须真实命中 afterPostId 增量续拉
  for (const step of [2, 3, 4] as const) {
    serverRev = step;
    serverUpdatedAt = `2026-12-25T10:00:0${step}.000Z`;
    const newPostId = step + 1;
    allPosts.push(makePost(newPostId, caseId, 'reply', { text: `普通进展 #${newPostId}` }));
    await controller.refreshList({ silent: true });
    await waitUntil(
      () => (controller.getSnapshot().caseDetails[caseId]?.posts.length ?? 0) === newPostId,
      `静默轮询 rev=${step} 合并增量帖 #${newPostId}`,
    );
    assert.equal(detailCalls.length, step);
    assert.equal(detailCalls[step - 1]!['afterPostId'], newPostId - 1, `rev=${step} 应命中 afterPostId=${newPostId - 1}`);
  }
  assert.deepEqual(
    controller.getSnapshot().caseDetails[caseId]!.posts.map((p) => p.id),
    [1, 2, 3, 4, 5],
  );
});

test('跨页全拉期间发生同段 publish 边界切换时自动重头重拉，绝不永久残留旧页盲审遮罩', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  const caseId = 'case-cross-page-pub';
  let published = false;
  let page1Fetches = 0;

  const makePagePosts = (start: number, count: number, mask30: boolean): BoardPostProjection[] => {
    const out: BoardPostProjection[] = [];
    for (let id = start; id < start + count; id += 1) {
      if (id === 30 && mask30) {
        out.push(makePost(30, caseId, 'reply', {}, { hidden: true, blindPending: true }));
      } else if (id === 30) {
        out.push(makePost(30, caseId, 'reply', { text: 'UNMASKED_POST_30_AFTER_PUBLISH' }));
      } else if (id === 31) {
        out.push(makePost(31, caseId, 'gather', { kind: 'review_gather', text: '齐卷广播' }));
      } else {
        out.push(makePost(id, caseId, 'reply', { text: `post-${id}` }));
      }
    }
    return out;
  };

  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      assert.equal(name, 'overseer_board_detail');
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const limit = Number(args['limit'] ?? 500);
      if (limit > 30) {
        return {
          isError: true,
          structuredContent: { ok: false, error: { code: 'TOO_LARGE', message: 'shrink to 30' } },
        };
      }
      const after = typeof args['afterPostId'] === 'number' ? args['afterPostId'] : undefined;
      if (after === undefined) {
        page1Fetches += 1;
        const isBlindNow = !published;
        const base = makeCase({
          caseId,
          state: 'waiting',
          revision: isBlindNow ? 2 : 3,
          segment: 1,
          blindReviewPending: isBlindNow,
          blockingBlind: {
            blocked: isBlindNow,
            state: isBlindNow ? 'in_flight' : null,
            solicitPostId: isBlindNow ? 29 : null,
          },
        });
        return {
          structuredContent: {
            ok: true,
            data: {
              ...base,
              id: caseId,
              brief: 'brief',
              actorSubject: 'host',
              config: {},
              members: [],
              returnHolds: {},
              currentV: 1,
              currentQ: 29,
              posts: makePagePosts(1, 30, isBlindNow),
              runs: [],
              workspaces: [],
            },
          },
        };
      }
      published = true;
      const base = makeCase({
        caseId,
        state: 'waiting',
        revision: 3,
        segment: 1,
        blindReviewPending: false,
        blockingBlind: { blocked: false, state: null, solicitPostId: null },
      });
      return {
        structuredContent: {
          ok: true,
          data: {
            ...base,
            id: caseId,
            brief: 'brief',
            actorSubject: 'host',
            config: {},
            members: [],
            returnHolds: {},
            currentV: 1,
            currentQ: 29,
            posts: makePagePosts(31, 1, false),
            runs: [],
            workspaces: [],
          },
        },
      };
    },
  };

  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });
  await controller.selectCase(caseId);

  assert.equal(page1Fetches, 2, '跨页期间发生同段公开必须自动重头重拉完整一致快照');
  const detail = controller.getSnapshot().caseDetails[caseId]!;
  const post30 = detail.posts.find((p) => p.id === 30);
  assert.ok(post30, '必须包含 #30 帖');
  assert.equal(post30.hidden, undefined, '重拉后 #30 绝不得永久残留旧页 hidden=true 遮罩');
  assert.equal(post30.payload['text'], 'UNMASKED_POST_30_AFTER_PUBLISH');
  assert.equal(controller.getSnapshot().incompleteCaseDetailIds.includes(caseId), false);
});

test('稳定同版本分页：首页含历史 failed_incomplete 隐藏帖且次页含后续已公开 gather 帖时一次装齐不误触发无限重拉', async () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  const caseId = 'case-stable-hist-gather';
  let page1Fetches = 0;
  let totalDetailCalls = 0;

  const allPosts: BoardPostProjection[] = [];
  for (let id = 1; id <= 59; id += 1) {
    if (id === 10) {
      // 历史失败盲审残卷（稳定隐藏）
      allPosts.push(makePost(10, caseId, 'reply', {}, { hidden: true, blindPending: true }));
    } else if (id === 31) {
      // 后续轮次已公开的历史 gather
      allPosts.push(makePost(31, caseId, 'gather', { kind: 'review_gather', text: '第 2 轮已公开广播' }));
    } else if (id === 59) {
      allPosts.push(makePost(59, caseId, 'question', { kind: 'ask_human', question: '末页可见提问 #59' }));
    } else {
      allPosts.push(makePost(id, caseId, 'reply', { text: `post-${id}` }));
    }
  }

  const stableBase = makeCase({
    caseId,
    state: 'waiting',
    revision: 8,
    segment: 2,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
  });

  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      assert.equal(name, 'overseer_board_detail');
      totalDetailCalls += 1;
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      const limit = Number(args['limit'] ?? 500);
      if (limit > 30) {
        return {
          isError: true,
          structuredContent: { ok: false, error: { code: 'TOO_LARGE', message: 'shrink to 30' } },
        };
      }
      const after = typeof args['afterPostId'] === 'number' ? args['afterPostId'] : 0;
      if (after === 0) page1Fetches += 1;
      const slice = allPosts.filter((p) => p.id > after).slice(0, limit);
      return {
        structuredContent: {
          ok: true,
          data: {
            ...stableBase,
            id: caseId,
            brief: 'brief',
            actorSubject: 'host',
            config: {},
            members: [],
            returnHolds: {},
            currentV: 1,
            currentQ: 30,
            posts: slice,
            runs: [],
            workspaces: [],
          },
        },
      };
    },
  };

  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });
  await controller.selectCase(caseId);

  assert.equal(page1Fetches, 1, '稳定同版本分页绝不得因历史 gather 误判边界反复重拉');
  assert.equal(totalDetailCalls, 4, '仅 500->100->30 缩页与次页 29 条共 4 次 RPC');
  const detail = controller.getSnapshot().caseDetails[caseId]!;
  assert.equal(detail.posts.length, 59, '全部 59 条帖子必须一次装齐');
  assert.equal(controller.getSnapshot().incompleteCaseDetailIds.includes(caseId), false);
});
