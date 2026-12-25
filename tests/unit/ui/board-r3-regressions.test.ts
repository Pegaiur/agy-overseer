// tests/unit/ui/board-r3-regressions.test.ts — Wave 5B R3 双盲审 4 项阻塞 + epoch 时间戳纯内存回归测试

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
} from '@ovsr/protocol/ui';
import {
  attachBoardLifecycle,
  createBoardController,
  createInitialBoardState,
  type McpAppLike,
} from '@ovsr/ui';
import {
  computeBlindHiddenSets,
  extractLatestVisibleAskHumanQuestion,
  isPostBlindHidden,
  isRunBlindHidden,
} from '../../../packages/ui/src/blind-visibility.ts';
import { MemDocument, MemWindow } from '../../support/mem-dom.ts';

function makeCase(overrides: Partial<BoardCompactCaseProjection> = {}): BoardCompactCaseProjection {
  return {
    caseId: 'case-r3-1',
    template: 'review_loop',
    projectId: 'p1',
    projectRoot: 'W:/repo',
    title: 'R3 回归委托',
    state: 'waiting',
    reason: 'ask_human',
    revision: 2,
    segment: 1,
    waitId: 'case-r3-1.s1',
    remainingRuns: 4,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
    unresolvedRunIds: [],
    exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume', 'close'] },
    activeRunCount: 0,
    conversationId: 'conv-other',
    createdAt: '2026-12-23T10:00:00.000Z',
    updatedAt: '2026-12-23T10:01:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

function makeCaseDetail(
  base: BoardCompactCaseProjection,
  posts: readonly BoardPostProjection[],
  runs: BoardCaseDetailProjection['runs'] = [],
): BoardCaseDetailProjection {
  return {
    ...base,
    id: base.caseId,
    brief: 'brief',
    actorSubject: null,
    config: {},
    members: [],
    returnHolds: {},
    currentV: 1,
    currentQ: 10,
    posts,
    runs,
    workspaces: [],
  };
}

function makePost(
  id: number,
  kind: string,
  payload: Record<string, unknown>,
  extra: Partial<BoardPostProjection> = {},
): BoardPostProjection {
  return {
    id,
    caseId: 'case-r3-1',
    segment: 1,
    kind,
    fromMember: 'rev1',
    toMembers: null,
    refPostId: null,
    sourceRunId: null,
    requestId: null,
    payload,
    receipt: null,
    createdAt: '2026-12-23T10:00:00.000Z',
    ...extra,
  };
}

function createHarness(app: McpAppLike, width = 1200) {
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
  const attach = () =>
    attachBoardLifecycle({
      env: { doc, win, root, app },
      state,
      controller,
      isDisposed: () => disposed,
      markDisposed: () => {
        disposed = true;
      },
    });
  return { doc, win, root, state, controller, attach };
}

test('W5B-R3-1：未公开盲审 Q -> 隐藏 ask -> 子 Run -> 子回复缺显式 hidden 时，UI 传递屏蔽时间线、等待面板与关联 Run', () => {
  const c = makeCase();
  const posts: BoardPostProjection[] = [
    makePost(10, 'question', { kind: 'solicit', independentReview: true }),
    // post 11: 直接关联未公开 Q=10 的 ask（刻意不带 hidden/blindPending）
    makePost(11, 'question', { kind: 'ask', text: '绝密问询正文11' }, { refPostId: 10, sourceRunId: 'run-rev-parent' }),
    // post 12: 子回复仅通过 refPostId=11 与子 Run 间接关联（同样不带 hidden/blindPending）
    makePost(
      12,
      'reply',
      {
        text: '绝密子答卷正文12',
        parsedAction: { ok: true, action: { action: 'ask_human', question: '绝密子提问12' } },
      },
      { refPostId: 11, sourceRunId: 'run-child-ask' },
    ),
  ];
  const runs: BoardCaseDetailProjection['runs'] = [
    { runId: 'run-rev-parent', memberId: 'rev1', adapter: 'agy-acp', status: 'completed', triggerPostId: 10 },
    { runId: 'run-child-ask', memberId: 'advisor', adapter: 'agy-acp', status: 'completed', triggerPostId: 11 },
  ];

  // 1. 等待面板提问提取必须过滤 post 12
  assert.equal(extractLatestVisibleAskHumanQuestion(posts, c, runs), null);

  // 2. 传递隐藏闭包：post 11/12 与 run-child-ask 均须标盲审屏蔽
  const blindSets = computeBlindHiddenSets(posts, runs, c);
  assert.equal(
    isPostBlindHidden(posts[1]!, c, blindSets.unpublishedSolicitIds, blindSets.hiddenRunIds, blindSets.hiddenPostIds),
    true,
  );
  assert.equal(
    isPostBlindHidden(posts[2]!, c, blindSets.unpublishedSolicitIds, blindSets.hiddenRunIds, blindSets.hiddenPostIds),
    true,
  );
  assert.equal(blindSets.hiddenRunIds.has('run-child-ask'), true);
  assert.equal(
    blindSets.hiddenRunIds.has('run-child-ask') || isRunBlindHidden(runs[1]!, c, blindSets.unpublishedSolicitIds),
    true,
  );
});

test('W5B-R3-2：筛选切换后旧详情绝不跨会话回流，且留存选中 Case 版本升级时自动重拉最新详情', async () => {
  const otherCase = makeCase({ caseId: 'case-other-conv', conversationId: 'conv-other', revision: 2 });
  let releaseOldDetail!: () => void;
  const oldDetailGate = new Promise<void>((r) => {
    releaseOldDetail = r;
  });

  let phase: 'all' | 'conv_empty' | 'rev3' = 'all';
  let detailCalls = 0;

  const app: McpAppLike = {
    async connect() {},
    getHostCapabilities: () => ({ serverTools: {} }),
    getHostContext: () => ({ theme: 'light' }),
    async callServerTool({ name }) {
      if (name === 'overseer_board_list') {
        if (phase === 'conv_empty') {
          return { structuredContent: { ok: true, data: { runs: [], cases: [], nextCursor: null, casesNextCursor: null } } };
        }
        const rev = phase === 'rev3' ? 3 : 2;
        return {
          structuredContent: {
            ok: true,
            data: {
              runs: [],
              cases: [
                makeCase({
                  caseId: 'case-other-conv',
                  conversationId: 'conv-other',
                  revision: rev,
                  blindReviewPending: false,
                  blockingBlind: { blocked: false, state: null, solicitPostId: null },
                }),
              ],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        detailCalls += 1;
        if (detailCalls === 1) {
          await oldDetailGate;
          return {
            structuredContent: {
              ok: true,
              data: makeCaseDetail(
                { ...otherCase, blindReviewPending: false, blockingBlind: { blocked: false, state: null, solicitPostId: null } },
                [makePost(1, 'question', { kind: 'ask_human', question: '旧会话旧提问rev2' })],
              ),
            },
          };
        }
        if (detailCalls === 2) {
          return {
            structuredContent: {
              ok: true,
              data: makeCaseDetail(
                { ...otherCase, revision: 2, blindReviewPending: false, blockingBlind: { blocked: false, state: null, solicitPostId: null } },
                [makePost(1, 'question', { kind: 'ask_human', question: '旧版本提问rev2' })],
              ),
            },
          };
        }
        return {
          structuredContent: {
            ok: true,
            data: makeCaseDetail(
              { ...otherCase, revision: 3, blindReviewPending: false, blockingBlind: { blocked: false, state: null, solicitPostId: null } },
              [makePost(2, 'question', { kind: 'ask_human', question: '最新版本新提问rev3' })],
            ),
          },
        };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const { controller, attach } = createHarness(app, 1200);
  const cleanup = await attach();
  try {
    // 1. 选中 case-other-conv（其详情挂起在 oldDetailGate）
    const slowSelect = controller.selectCase('case-other-conv');
    await new Promise((r) => setTimeout(r, 10));

    // 2. 切换 scope=conversation 返回空列表
    phase = 'conv_empty';
    await controller.updateFilters({ scope: 'conversation' });

    // 3. 放行旧详情响应 -> 绝不允许旧 Case 回流选中或写入 caseDetails
    releaseOldDetail();
    await slowSelect;
    assert.equal(controller.getSnapshot().selected, null);
    assert.equal(controller.getSnapshot().caseDetails['case-other-conv'], undefined);

    // 4. 切回 all 加载 rev2，再切换状态筛选返回同一 Case 但版本升至 rev3 -> 自动重拉详情展现 rev3 新问题
    phase = 'all';
    await controller.updateFilters({ scope: 'all' });
    await controller.selectCase('case-other-conv');
    const rev2Detail = controller.getSnapshot().caseDetails['case-other-conv']!;
    assert.equal(
      extractLatestVisibleAskHumanQuestion(rev2Detail.posts, rev2Detail, rev2Detail.runs),
      '旧版本提问rev2',
    );

    phase = 'rev3';
    await controller.updateFilters({ status: 'waiting' });
    await new Promise((r) => setTimeout(r, 20));
    const rev3Detail = controller.getSnapshot().caseDetails['case-other-conv']!;
    assert.equal(rev3Detail.revision, 3);
    assert.equal(
      extractLatestVisibleAskHumanQuestion(rev3Detail.posts, rev3Detail, rev3Detail.runs),
      '最新版本新提问rev3',
      '筛选命中 rev3 升级后应自动刷新详情展示最新问题',
    );
  } finally {
    cleanup();
  }
});

test('W5B-R3-3：Case 详情续页遇 TOO_LARGE 自适应缩页读到末页，且不可恢复失败时标记 incompleteCaseDetailIds 并保留错误条', async () => {
  const baseCase = makeCase({
    caseId: 'case-paged',
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
  });
  const allPosts: BoardPostProjection[] = [];
  for (let i = 1; i <= 60; i += 1) {
    if (i === 1) {
      allPosts.push(makePost(i, 'question', { kind: 'ask_human', question: '过期旧问题P1' }));
    } else if (i === 60) {
      allPosts.push(makePost(i, 'question', { kind: 'ask_human', question: '最新末页问题P60' }));
    } else {
      allPosts.push(makePost(i, 'control', { message: `m-${i}` }));
    }
  }

  let failContinuationEvenAt1 = false;
  const app: McpAppLike = {
    async connect() {},
    getHostCapabilities: () => ({ serverTools: {} }),
    getHostContext: () => ({ theme: 'light' }),
    async callServerTool({ name, arguments: args }) {
      if (name === 'overseer_board_list') {
        return { structuredContent: { ok: true, data: { runs: [], cases: [baseCase], nextCursor: null, casesNextCursor: null } } };
      }
      if (name === 'overseer_board_detail') {
        const a = args ?? {};
        const afterPostId = typeof a['afterPostId'] === 'number' ? a['afterPostId'] : 0;
        const limit = typeof a['limit'] === 'number' ? a['limit'] : 100;
        if (afterPostId === 0 && limit > 30) {
          return { isError: true, structuredContent: { ok: false, error: { code: 'TOO_LARGE', message: 'too large' } } };
        }
        if (afterPostId > 0) {
          if (failContinuationEvenAt1 || limit > 15) {
            return { isError: true, structuredContent: { ok: false, error: { code: 'TOO_LARGE', message: 'page too large' } } };
          }
        }
        const slice = allPosts.filter((p) => p.id > afterPostId).slice(0, limit);
        return { structuredContent: { ok: true, data: makeCaseDetail(baseCase, slice) } };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const { controller, attach } = createHarness(app, 1200);
  const cleanup = await attach();
  try {
    // 1. 续页遇 TOO_LARGE 自适应缩页 30 -> 15，最终读到第 60 帖最新问题
    await controller.selectCase('case-paged');
    const snapOk = controller.getSnapshot();
    assert.equal(snapOk.incompleteCaseDetailIds.includes('case-paged'), false);
    const fullDetail = snapOk.caseDetails['case-paged']!;
    assert.equal(
      extractLatestVisibleAskHumanQuestion(fullDetail.posts, fullDetail, fullDetail.runs),
      '最新末页问题P60',
      '自适应缩页后必须读到第 60 帖最新问题',
    );

    // 2. 续页即使缩至 1 仍失败 -> 标记 incompleteCaseDetailIds 并保留错误提示条
    failContinuationEvenAt1 = true;
    await controller.selectCase('case-paged');
    const snapFail = controller.getSnapshot();
    assert.equal(
      snapFail.incompleteCaseDetailIds.includes('case-paged'),
      true,
      '续页未达末页时必须标记 incompleteCaseDetailIds 禁止把部分旧提问当最新提问',
    );
    assert.ok(snapFail.errorBanner && snapFail.errorBanner.length > 0);
  } finally {
    cleanup();
  }
});

test('W5B-R3-4 & 5：慢列表响应不被 3s 静默轮询持续淘汰，且 STALE_CONTROL 刷新后保留错误提示不自动重发', async () => {
  let listCallCount = 0;
  let releaseFirstList!: () => void;
  const firstListGate = new Promise<void>((r) => {
    releaseFirstList = r;
  });
  let stopCallCount = 0;
  const slowCase = makeCase({
    caseId: 'case-slow',
    title: '慢响应成功渲染',
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
  });

  const app: McpAppLike = {
    async connect() {},
    getHostCapabilities: () => ({ serverTools: {} }),
    getHostContext: () => ({ theme: 'light' }),
    async callServerTool({ name }) {
      if (name === 'overseer_board_list') {
        listCallCount += 1;
        if (listCallCount === 1) {
          await firstListGate;
        }
        return { structuredContent: { ok: true, data: { runs: [], cases: [slowCase], nextCursor: null, casesNextCursor: null } } };
      }
      if (name === 'overseer_board_detail') {
        return { structuredContent: { ok: true, data: makeCaseDetail(slowCase, []) } };
      }
      if (name === 'overseer_stop') {
        stopCallCount += 1;
        return {
          isError: true,
          structuredContent: { ok: false, error: { code: 'STALE_CONTROL', message: 'revision changed' } },
        };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const { win, controller, attach } = createHarness(app, 1200);
  // attachBoardLifecycle 内部 await refreshList()，在其挂起期间连续触发 5 轮 3s 轮询
  const attachPromise = attach();
  await new Promise((r) => setTimeout(r, 15));
  for (let i = 0; i < 5; i += 1) {
    win.fireIntervals(3_000);
  }
  assert.equal(listCallCount, 1, '同代慢列表请求在途时，3s 静默轮询必须礼让而非抢占淘汰');

  releaseFirstList();
  const cleanup = await attachPromise;
  try {
    assert.equal(controller.getSnapshot().cases[0]?.title, '慢响应成功渲染');

    // 触发 stopCase -> STALE_CONTROL 仅刷新不自动重发，且保留错误提示条
    await controller.stopCase('case-slow');
    assert.equal(stopCallCount, 1, 'STALE_CONTROL 严禁自动重发 stop');
    assert.ok(
      controller.getSnapshot().errorBanner?.includes('STALE_CONTROL'),
      'STALE_CONTROL 刷新后应保留错误提示条',
    );
  } finally {
    cleanup();
  }
});

test('L2 实机回归：纯数字 epoch 毫秒时间戳在耗时/时钟格式化与状态防倒退比较中正确解析', async () => {
  const { formatClockOrDate, formatElapsed, parseTimestampMs } = await import(
    '../../../packages/ui/src/primitives.ts'
  );
  const { compareCaseAuthority, isRunDetailStale } = await import(
    '../../../packages/ui/src/state-store.ts'
  );

  const t1 = Date.UTC(2026, 11, 24, 2, 0, 0);
  const t2 = t1 + 95_000;
  assert.equal(parseTimestampMs(String(t1)), t1);
  assert.equal(formatElapsed(String(t1), String(t2)), '1m 35s');
  const formatted = formatClockOrDate(String(t2), t2);
  assert.match(formatted, /^\d{2}:\d{2}:\d{2}$/, `当日纯数字时间戳应格式化为 HH:mm:ss，实得 ${formatted}`);

  assert.ok(
    compareCaseAuthority(
      { revision: 2, segment: 1, updatedAt: String(t2) },
      { revision: 2, segment: 1, updatedAt: String(t1) },
    ) > 0,
  );
  assert.equal(
    isRunDetailStale(
      { status: 'running', updatedAt: String(t1) },
      { status: 'running', updatedAt: String(t2) },
    ),
    true,
  );
});
