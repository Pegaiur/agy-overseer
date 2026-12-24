// tests/unit/ui/board-rework-regressions.test.ts — Wave 5B 盲审返工全量回归测试（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import { mountBoard, type HostContextLike, type McpAppLike, type McpToolResultLike } from '@ovsr/ui';
import { renderRunDetailPanel } from '../../../packages/ui/src/run-card.ts';
import {
  extractLatestVisibleAskHumanQuestion,
  renderCaseDetailPanel,
} from '../../../packages/ui/src/case-card.ts';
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

test('回归 1：Run 详情 requested/observed 模型严格分离不伪造 + 规范 6 键 stopEvidence 全量渲染', () => {
  const doc = new MemDocument();
  const callbacks = {
    onSelectRun: () => {},
    onStopRun: () => {},
    onOpenScene: () => {},
    onLoadArtifact: () => {},
  };

  // 1a. workerId 槽位派发：input.model 缺省、execution.model 为请求快照、无 observed -> 严禁伪造 observed
  const reqOnlyRun: BoardRunDetailProjection = {
    ...makeRun({
      runId: 'run-req-only',
      input: { workerId: 'agy-expert' },
      execution: { model: 'gemini-3-pro' },
      binding: {},
      result: {
        endTurnReceived: false,
        stopEvidence: {
          protocolStop: 'sent',
          forced: true,
          killExit: 0,
          exitSeen: true,
          closeSeen: false,
          residualRisk: 'close_not_seen',
        },
      },
    }),
    projectRoot: 'W:/repo',
    caseState: 'waiting',
    workspace: null,
  };

  const p1 = renderRunDetailPanel(doc, reqOnlyRun, undefined, new Map(), Date.now(), callbacks) as MemElement;
  const text1 = p1.collectText();
  assert.ok(text1.includes('requested: gemini-3-pro / observed: —'), `不应伪造 observed，实得：${text1}`);
  for (const key of ['protocolStop', 'forced', 'killExit', 'exitSeen', 'closeSeen', 'residualRisk', 'endTurnReceived']) {
    assert.ok(text1.includes(key), `stopEvidence 必须展示规范键 ${key}`);
  }
  assert.ok(text1.includes('close_not_seen'));

  // 1b. 具备真实 execution.observed / binding.config.observed 时精确展示 observed
  const obsRun = makeRun({
    runId: 'run-obs-1',
    execution: { model: 'req-slot-model', observed: { model: 'actual-served-model' } },
    binding: { config: { requested: { model: 'req-acp' }, observed: { model: 'obs-acp' } } },
  });
  const p2 = renderRunDetailPanel(doc, obsRun, undefined, new Map(), Date.now(), callbacks) as MemElement;
  assert.ok(p2.collectText().includes('requested: req-acp / observed: actual-served-model'));
});

test('回归 2：盲审屏蔽真实 question 派生帖与无 refPostId delivery、R2 不误伤已公开 R1、且提取真实 parsedAction.action.question', () => {
  const doc = new MemDocument();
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
      // R1 历史评审 Run（triggerPostId=10 已广播公开）-> 绝不可被 R2 盲审误伤！
      {
        runId: 'run-r1-public',
        memberId: 'rev1',
        adapter: 'agy-acp',
        purpose: 'review',
        triggerPostId: 10,
        status: 'completed',
      },
      // R2 当前盲审 Run（triggerPostId=20 未广播）-> 即使缺 hidden 标记也必须屏蔽！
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
      // R1 真实后端 buildReplyPayload 落账的 parsedAction.action 提问帖（随后经 gather 广播公开）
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
      // R2 未公开盲审征询（id=20，无对应 gather）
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
      // R2 盲审派生 question(kind:'ask_human') 缺 hidden 标记 -> 必须屏蔽！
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
      // R2 盲审无 refPostId 的 delivery 帖（仅靠 sourceRunId=run-r2-blind 关联）-> 必须屏蔽！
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

  const panel = renderCaseDetailPanel(doc, detail, Date.now(), {
    onSelectCase: () => {},
    onSelectRun: () => {},
    onStopCase: () => {},
    onOpenSceneCase: () => {},
  }) as MemElement;

  const txt = panel.collectText();
  assert.ok(txt.includes('REAL_PARSED_ACTION_QUESTION_R1'));
  assert.ok(txt.includes('R1_PUBLIC_SUMMARY'));
  assert.equal(txt.includes('SECRET_R2_ASK_HUMAN_LEAK'), false);
  assert.equal(txt.includes('SECRET_R2_DELIVERY_LEAK'), false);

  const r1Li = findAll(panel, (el) => el.getAttribute('data-embedded-run-id') === 'run-r1-public')[0]!;
  const r2Li = findAll(panel, (el) => el.getAttribute('data-embedded-run-id') === 'run-r2-blind')[0]!;
  assert.equal(r1Li.getAttribute('data-blind-hidden'), 'false', 'R2 盲审严禁误伤已公开 R1 评审 Run');
  assert.equal(r2Li.getAttribute('data-blind-hidden'), 'true');
});

test('回归 3：onhostcontextchanged 增量切主题保留 canAuxPane，且同侧容器尺寸变更不触发无谓重排', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(800);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

  let storedHostCtx: HostContextLike = {
    theme: 'light',
    availableDisplayModes: ['inline', 'fullscreen'],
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

  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    const auxBtn = findAll(root, (el) => el.getAttribute('data-action') === 'aux-pane')[0]!;
    assert.equal(auxBtn.getAttribute('data-available'), 'true');

    // 拦截 listPane.replaceChildren 观察是否触发了不必要的全树重绘
    const listPane = findAll(root, (el) => el.getAttribute('class') === 'ov-list-pane')[0]!;
    let listRepaints = 0;
    const origReplace = listPane.replaceChildren.bind(listPane);
    listPane.replaceChildren = (...nodes) => {
      listRepaints += 1;
      origReplace(...nodes);
    };

    // 宿主仅发增量 { theme: 'dark' }（不含 availableDisplayModes）
    storedHostCtx = { ...storedHostCtx, theme: 'dark' };
    app.onhostcontextchanged?.({ theme: 'dark' });
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
    assert.equal(auxBtn.getAttribute('data-available'), 'true', '增量切主题严禁覆写 canAuxPane 为 false');
    assert.equal(listRepaints, 0, '纯主题变更原地更新，无需全树重排');

    // 同侧宽度缩放（800 -> 860，未跨 920px 断点）不重排
    storedHostCtx = { ...storedHostCtx, containerDimensions: { width: 860 } };
    app.onhostcontextchanged?.({ containerDimensions: { width: 860 } });
    assert.equal(listRepaints, 0, '同侧宽度变化不得触发重排');

    // 跨越 920px 断点时才重排
    win.innerWidth = 980;
    storedHostCtx = { ...storedHostCtx, containerDimensions: { width: 980 } };
    app.onhostcontextchanged?.({ containerDimensions: { width: 980 } });
    assert.equal(listRepaints, 1, '跨越 >=920px 断点才触发布局重排');
  } finally {
    cleanup();
  }
});

test('回归 4：.ov-case-occupancy 排除活跃运行中的正常 writerRunId，绝不误报遗留写锁', () => {
  const doc = new MemDocument();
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

  const panel = renderCaseDetailPanel(doc, activeDetail, Date.now(), {
    onSelectCase: () => {},
    onSelectRun: () => {},
    onStopCase: () => {},
    onOpenSceneCase: () => {},
  }) as MemElement;

  assert.equal(
    findAll(panel, (el) => el.getAttribute('data-occupancy-section') === 'true').length,
    0,
    '活跃写 Run 正常持锁绝不可误报为遗留写锁',
  );
});

test('回归 5：筛选在途时轮询不抢占尾页重置 + 迟到旧实例尾页绝不切回旧实例', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1024);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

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

      // 第 1 次：初始首屏（all，instance sc-1）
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
      // 第 2 次：加载 all 尾页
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
      // 第 3 次：切换到 conversation（挂起等待期间触发 3s 轮询！）
      if (listCallIdx === 3 && args['scope'] === 'conversation' && !args['cursor']) {
        return await new Promise<McpToolResultLike>((r) => {
          resolveConvFilter = r;
        });
      }
      // 第 4 次：发起的旧实例尾页加载（在切到新实例 sc-2 后才迟到返回）
      if (args['cursor'] === 'cur-conv-1') {
        return await new Promise<McpToolResultLike>((r) => {
          resolveStaleMoreRuns = r;
        });
      }
      // 第 5 次：手动刷新返回新实例 sc-2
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

  const hasRunCard = (id: string): boolean =>
    findAll(root, (el) => el.tagName === 'article' && el.getAttribute('data-run-id') === id).length === 1;

  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    // 1. 先加载 all 尾页 -> [run-all-p1, run-all-p2]
    findAll(root, (el) => el.getAttribute('data-action') === 'load-more-runs')[0]!.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hasRunCard('run-all-p2'), true);

    // 2. 切换「当前对话」，在筛选返回前触发 3s 静默轮询（轮询必须被挂起筛选阻断，不抢占 latestListSeq）
    findAll(root, (el) => el.getAttribute('data-filter-scope') === 'conversation')[0]!.click();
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
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hasRunCard('run-conv-p1'), true);
    assert.equal(hasRunCard('run-all-p2'), false, '切换筛选后绝不可残留旧会话尾页');

    // 4. 发起旧实例 sc-1 尾页加载，期间刷新切到新实例 sc-2，再让旧实例尾页迟到返回 -> 必须丢弃，绝不切回 sc-1！
    findAll(root, (el) => el.getAttribute('data-action') === 'load-more-runs')[0]!.click();
    await Promise.resolve();
    findAll(root, (el) => el.getAttribute('data-action') === 'refresh')[0]!.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hasRunCard('run-sc2-fresh'), true);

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
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hasRunCard('run-sc2-fresh'), true);
    assert.equal(hasRunCard('run-old-instance-tail'), false, '旧实例迟到分页绝不得切回或混入新实例');
  } finally {
    cleanup();
  }
});

test('回归 6：迟到旧版 waiting 详情不覆盖新版 closed 且禁发 stop；release 后列表清空占位即使详情失败也不恢复旧占位', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1024);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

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

  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    // 1. 选中 c-life（rev=2，有未释放 unknown 占位）-> 展示独立占位区
    findAll(root, (el) => el.getAttribute('data-action') === 'select-case')[0]!.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(findAll(root, (el) => el.getAttribute('data-occupancy-section') === 'true').length, 1);

    // 2. release 后列表更新 rev=3 + unresolvedRunIds: []，且自动触发的详情刷新失败 -> 占位区必须立即清零！
    phase = 'released_fail_detail';
    findAll(root, (el) => el.getAttribute('data-action') === 'refresh')[0]!.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(
      findAll(root, (el) => el.getAttribute('data-occupancy-section') === 'true').length,
      0,
      'release 后列表返回 unresolvedRunIds:[]，即使详情刷新失败也绝不得从旧缓存恢复占位区',
    );

    // 3. 发起详情请求，期间列表更新到 rev=4 closed，然后迟到的旧 rev=2 waiting 详情返回 -> 绝不倒退且详情禁停！
    phase = 'closed';
    findAll(root, (el) => el.getAttribute('data-action') === 'refresh')[0]!.click();
    await new Promise((r) => setTimeout(r, 20));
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
    await new Promise((r) => setTimeout(r, 20));

    const detailPanel = findAll(root, (el) => el.getAttribute('data-detail-case-id') === 'c-life')[0]!;
    assert.equal(detailPanel.getAttribute('data-case-state'), 'closed', '迟到旧详情绝不得将已结案详情倒退回 waiting');
    assert.equal(
      findAll(detailPanel, (el) => el.getAttribute('data-action') === 'detail-stop-case').length,
      0,
      '已结案 Case 详情严禁展示停止按钮',
    );
    assert.equal(stopCalls, 0);
  } finally {
    cleanup();
  }
});
