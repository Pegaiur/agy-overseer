// tests/unit/ui/rpc-queue.test.ts — <=4 并发 RPC 调度器、overseer_stop 高优通道、fileView 盲审拦截与 Workspaces projectPath 过滤单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOARD_TOOL_NAMES,
  type BoardCaseDetailProjection,
  type BoardCompactCaseProjection,
  type BoardRunProjection,
  type BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import { isRunBlindHiddenWithDetail } from '../../../packages/ui/src/blind-visibility.ts';
import { createBoardController } from '../../../packages/ui/src/controller.ts';
import {
  resolveRunExecutionSpecs,
  workspaceMatchesProjectPath,
} from '../../../packages/ui/src/formatters.ts';
import {
  openAuxFileView,
  type McpAppLike,
  type McpToolResultLike,
} from '../../../packages/ui/src/host-bridge.ts';
import {
  MAX_BOARD_RPC_CONCURRENCY,
  createBoardRpcQueue,
} from '../../../packages/ui/src/rpc-queue.ts';
import { createInitialBoardState } from '../../../packages/ui/src/state-store.ts';

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
}

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('createBoardRpcQueue 严格限制并发峰值 <=4，且 overseer_stop 高优通道绝不被普通请求饿死', async () => {
  let active = 0;
  let peak = 0;
  const startOrder: string[] = [];
  const gates = new Map<string, Deferred<McpToolResultLike>>();

  const app: McpAppLike = {
    callServerTool({ name, arguments: args }) {
      const tag = String(args?.['tag'] ?? name);
      active += 1;
      peak = Math.max(peak, active);
      startOrder.push(tag);
      const gate = makeDeferred<McpToolResultLike>();
      gates.set(tag, gate);
      return gate.promise.finally(() => {
        active -= 1;
      });
    },
  };

  const queue = createBoardRpcQueue(app);

  // 同时派发 8 个普通请求：普通并发上限为 3，为高优 stop 预留第 4 条槽位
  const normalPromises = Array.from({ length: 8 }, (_, idx) =>
    queue.callServerTool(BOARD_TOOL_NAMES.detail, { tag: `normal-${idx}` }),
  );
  assert.equal(queue.getStats().inFlight, 3);
  assert.equal(queue.getStats().queuedNormal, 5);
  assert.deepEqual(startOrder, ['normal-0', 'normal-1', 'normal-2']);

  // 在普通队列严重积压时发起 2 个 overseer_stop：首个立刻占用预留第 4 槽位，第二个优先于全部积压普通请求
  const stop1 = queue.callServerTool(BOARD_TOOL_NAMES.stop, { tag: 'stop-1' });
  const stop2 = queue.callServerTool(BOARD_TOOL_NAMES.stop, { tag: 'stop-2' });
  assert.equal(queue.getStats().inFlight, 4);
  assert.equal(peak, MAX_BOARD_RPC_CONCURRENCY);
  assert.equal(startOrder[3], 'stop-1', '首个 overseer_stop 必须立即进入预留通道');

  // stop-1 完成后，stop-2 必须立即插队在 normal-3..7 之前启动
  gates.get('stop-1')!.resolve({ structuredContent: { ok: true, data: { stopped: true } } });
  await stop1;
  assert.equal(startOrder[4], 'stop-2', '排队中的 overseer_stop 必须优先于普通请求出队');
  assert.ok(peak <= MAX_BOARD_RPC_CONCURRENCY);

  // stop-2 拒绝抛错后也不得泄漏槽位
  gates.get('stop-2')!.reject(new Error('network_blip'));
  await assert.rejects(() => stop2, /network_blip/);

  // 放行全部普通请求并验证全量完成且峰值 <= 4
  for (let i = 0; i < 8; i += 1) {
    const tag = `normal-${i}`;
    while (!gates.has(tag)) {
      await Promise.resolve();
    }
    gates.get(tag)!.resolve({ structuredContent: { ok: true, data: { idx: i } } });
  }
  await Promise.all(normalPromises);
  assert.ok(peak <= MAX_BOARD_RPC_CONCURRENCY, `并发峰值 ${peak} 不得超过 4`);
  assert.equal(queue.getStats().inFlight, 0);
});

test('openAuxFileView 调用 toggle-aux-pane(fileView) 并在 { isError: true } 或 -32601 时优雅降级', async () => {
  const requests: Array<{ method: string; params?: Readonly<Record<string, unknown>> }> = [];

  // 1. 正常打开
  const okApp: McpAppLike = {
    async request(req) {
      requests.push(req);
      return { opened: true };
    },
  };
  const okRes = await openAuxFileView(okApp, 'C:\\work\\repo\\report.md');
  assert.equal(okRes.opened, true);
  assert.equal(okRes.uri, 'file:///C:/work/repo/report.md');
  assert.equal(requests[0]?.method, 'com.google.antigravity/toggle-aux-pane');
  assert.deepEqual(requests[0]?.params, {
    tabType: 'fileView',
    uri: 'file:///C:/work/repo/report.md',
  });

  // 2. 宿主返回 { isError: true }
  const errPayloadApp: McpAppLike = {
    async request() {
      return { isError: true };
    },
  };
  const errPayloadRes = await openAuxFileView(errPayloadApp, '/tmp/report.md');
  assert.equal(errPayloadRes.opened, false);
  assert.ok(errPayloadRes.reason && errPayloadRes.reason.length > 0);

  // 3. 宿主抛出 -32601 Method not found
  const unsupportedApp: McpAppLike = {
    async request() {
      const err = new Error('Method not found') as Error & { code: number };
      err.code = -32601;
      throw err;
    },
  };
  const unsupportedRes = await openAuxFileView(unsupportedApp, '/tmp/diff.patch');
  assert.equal(unsupportedRes.opened, false);
  assert.match(unsupportedRes.reason ?? '', /-32601/);

  // 4. 非法相对路径拒绝调用 request
  const relRes = await openAuxFileView(okApp, 'relative/report.md');
  assert.equal(relRes.opened, false);
  assert.equal(requests.length, 1);
});

test('controller.openFileView 盲审硬拦截、unknownLoadedOnly 仅过滤已加载范围不改 status 且 Workspaces 按 projectPath 过滤', async () => {
  const requestCalls: unknown[] = [];
  const listCalls: Array<Readonly<Record<string, unknown>>> = [];
  const ts = '2026-12-25T10:00:00.000Z';

  const blindRun: BoardRunProjection = {
    id: 'run-blind-1',
    runId: 'run-blind-1',
    caseId: 'case-blind-1',
    segment: 1,
    triggerPostId: 202,
    memberId: 'reviewer',
    workspaceId: 'ws-1',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    instanceId: 'inst-1',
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
    projectId: 'proj-alpha',
    conversationId: 'conv-1',
    canStop: false,
    hasScene: false,
    canOpenScene: false,
    preview: null,
    reportPreview: null,
    reportTruncated: false,
    hasReport: true,
    hasDiff: true,
    reportBytes: 100,
    diffBytes: 100,
    reportPath: '/secret/blind-report.md',
    diffPath: '/secret/blind.diff',
    beforeCount: 0,
    afterCount: 0,
    hidden: true,
    blindPending: true,
  };

  const unknownRun: BoardRunProjection = {
    ...blindRun,
    id: 'run-unk-1',
    runId: 'run-unk-1',
    caseId: 'case-unk-1',
    triggerPostId: null,
    status: 'unknown',
    releasedAt: null,
    hidden: false,
    blindPending: false,
    reportPath: '/work/proj-alpha/report.md',
    diffPath: '/work/proj-alpha/changes.diff',
  };

  const unkCase: BoardCompactCaseProjection = {
    caseId: 'case-unk-1',
    template: 'review_loop',
    projectId: 'proj-alpha',
    projectRoot: 'C:/work/proj-alpha',
    title: '未停稳案例',
    state: 'waiting',
    reason: 'stop_unverified',
    revision: 2,
    segment: 1,
    waitId: 'w-1',
    remainingRuns: 1,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: ['run-unk-1'],
    exit: { class: 'fault', reason: 'stop_unverified', suggestedActions: ['release'] },
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: ts,
    updatedAt: ts,
    closedAt: null,
  };

  const app: McpAppLike = {
    async request(req) {
      requestCalls.push(req);
      return { opened: true };
    },
    async callServerTool({ name, arguments: args }) {
      if (name === 'overseer_board_list') {
        listCalls.push(args ?? {});
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'inst-1',
              conversationId: 'conv-1',
              runs: [blindRun, unknownRun],
              cases: [unkCase],
              nextCursor: 'page-2',
              casesNextCursor: 'cases-page-2',
              unresolvedUnknownCount: 1,
            },
          },
        };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  const controller = createBoardController({
    app,
    state,
    onRender: () => {},
    isDisposed: () => false,
  });

  await controller.refreshList();
  assert.equal(listCalls.length, 1);

  // 1. 盲审隐藏 Run 严禁触发 openFileView
  await controller.openFileView('run-blind-1', 'report');
  assert.equal(requestCalls.length, 0, '盲审隐藏 Run 绝不得触发 toggle-aux-pane');

  // 2. 非盲审授权路径正常触发 openFileView
  await controller.openFileView('run-unk-1', 'report');
  assert.equal(requestCalls.length, 1);

  // 3. unknownLoadedOnly 仅过滤当前已加载范围，绝不改 filters.status 且绝不触发翻页请求
  controller.toggleUnknownLoadedOnly(true);
  const snap = controller.getSnapshot();
  assert.equal(snap.unknownLoadedOnly, true);
  assert.equal(snap.filters.status, '', '严禁将 filters.status 设为 unknown');
  assert.equal(listCalls.length, 1, '严禁触发额外分页或列表请求');
  assert.deepEqual(
    snap.lanes.active.map((i) => `${i.kind}:${i.id}`).sort(),
    ['case:case-unk-1', 'run:run-unk-1'],
  );

  // 4. Workspaces 严格按 projectPath（checkoutRoot / repoKey）匹配，严禁误用 ws.id 匹配 projectId
  const wsMatchingRepo: BoardWorkspaceProjection = {
    id: 'ws-other-id',
    checkoutKey: 'ck-1',
    checkoutRoot: 'C:\\temp\\worktrees\\wt-alpha',
    repoKey: 'git-common:C:\\work\\proj-alpha\\.git',
    kind: 'worktree',
    baseCommit: 'abc',
    ownerCaseId: null,
    writerRunId: null,
    lifecycle: {},
    createdAt: ts,
    updatedAt: ts,
  };
  const wsIdCollisionOnly: BoardWorkspaceProjection = {
    ...wsMatchingRepo,
    id: 'proj-alpha',
    checkoutRoot: 'C:/work/proj-beta',
    repoKey: 'git:C:/work/proj-beta/.git',
  };
  assert.equal(workspaceMatchesProjectPath(wsMatchingRepo, 'C:/work/proj-alpha'), true);
  assert.equal(workspaceMatchesProjectPath(wsIdCollisionOnly, 'C:/work/proj-alpha'), false);
});

test('传递盲审统一判定、同段 publish 自动解封 Run 详情、返回协作保留原 Tab 与 ACP thought_level 读取', async () => {
  const ts = '2026-12-25T10:10:00.000Z';
  let published = false;
  const artifactCalls: string[] = [];

  const makeCaseItem = (): BoardCompactCaseProjection => ({
    caseId: 'case-pub-1',
    template: 'review_loop',
    projectId: 'proj-alpha',
    projectRoot: 'C:/work/proj-alpha',
    title: '同段公开测试',
    state: 'waiting',
    reason: published ? 'review_published' : 'awaiting_human',
    revision: published ? 3 : 2,
    segment: 1,
    waitId: 'w-pub',
    remainingRuns: 2,
    blindReviewPending: !published,
    blockingBlind: published
      ? { blocked: false, state: null, solicitPostId: null }
      : { blocked: true, state: 'ready_to_publish', solicitPostId: 202 },
    unresolvedRunIds: [],
    exit: { class: 'needs_ruling', reason: 'awaiting_human', suggestedActions: ['resume:publish'] },
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: ts,
    updatedAt: published ? '2026-12-25T10:12:00.000Z' : ts,
    closedAt: null,
  });

  // 子 Run 缺少显式 hidden 标记，通过 triggerPostId=203（指向由未公开征询 202 派生的隐藏提问）形成传递盲审闭包
  const makeChildRun = (): BoardRunProjection => ({
    id: 'run-child-1',
    runId: 'run-child-1',
    caseId: 'case-pub-1',
    segment: 1,
    triggerPostId: 203,
    memberId: 'helper',
    workspaceId: 'ws-1',
    adapter: 'agy-acp',
    purpose: 'research',
    access: 'read',
    instanceId: 'inst-pub',
    input: {},
    execution: { model: 'gemini-neon' },
    binding: {
      config: {
        requested: { model: 'gemini-neon', thought_level: 'high' },
        observed: { model: 'gemini-neon', thought_level: 'xhigh' },
      },
    },
    sessionKey: null,
    memoryKey: null,
    turnId: null,
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: '机密子运行活动正文',
    result: null,
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    endedAt: ts,
    releasedAt: ts,
    projectId: 'proj-alpha',
    conversationId: 'conv-1',
    canStop: false,
    hasScene: false,
    canOpenScene: false,
    preview: '机密子运行预览',
    reportPreview: '机密报告预览',
    reportTruncated: false,
    hasReport: true,
    hasDiff: false,
    reportBytes: 64,
    diffBytes: 0,
    reportPath: '/work/proj-alpha/child-report.md',
    diffPath: null,
    beforeCount: 0,
    afterCount: 0,
  });

  const makeCaseDetail = (): BoardCaseDetailProjection => ({
    ...makeCaseItem(),
    id: 'case-pub-1',
    brief: 'brief',
    actorSubject: 'host',
    config: {},
    members: [],
    returnHolds: {},
    currentV: 1,
    currentQ: 202,
    posts: published
      ? [
          {
            id: 202, caseId: 'case-pub-1', segment: 1, kind: 'solicit', fromMember: 'host',
            toMembers: ['reviewer'], refPostId: null, sourceRunId: null, requestId: null,
            payload: { independentReview: true, text: '独立征询' }, receipt: null, createdAt: ts,
          },
          {
            id: 203, caseId: 'case-pub-1', segment: 1, kind: 'question', fromMember: 'reviewer',
            toMembers: ['helper'], refPostId: 202, sourceRunId: null, requestId: null,
            payload: { kind: 'ask', text: '派生提问' }, receipt: null, createdAt: ts,
          },
          {
            id: 204, caseId: 'case-pub-1', segment: 1, kind: 'broadcast', fromMember: 'host',
            toMembers: null, refPostId: 202, sourceRunId: null, requestId: null,
            payload: { text: '已公开广播' }, receipt: null, createdAt: '2026-12-25T10:12:00.000Z',
          },
        ]
      : [
          {
            id: 202, caseId: 'case-pub-1', segment: 1, kind: 'solicit', fromMember: 'host',
            toMembers: ['reviewer'], refPostId: null, sourceRunId: null, requestId: null,
            payload: { independentReview: true, text: '独立征询' }, receipt: null, createdAt: ts,
          },
          {
            id: 203, caseId: 'case-pub-1', segment: 1, kind: 'question', fromMember: 'reviewer',
            toMembers: ['helper'], refPostId: 202, sourceRunId: null, requestId: null,
            payload: { kind: 'ask', text: '隐藏派生提问' }, receipt: null, createdAt: ts,
          },
        ],
    runs: [{ runId: 'run-child-1', memberId: 'helper', adapter: 'agy-acp', status: 'completed', triggerPostId: 203 }],
    workspaces: [],
  });

  // 1. ACP binding.config.requested/observed.thought_level 解析
  const specs = resolveRunExecutionSpecs(makeChildRun());
  assert.equal(specs.requestedModel, 'gemini-neon');
  assert.equal(specs.observedModel, 'gemini-neon');
  assert.equal(specs.requestedEffort, 'high');
  assert.equal(specs.observedEffort, 'xhigh');

  const app: McpAppLike = {
    async callServerTool({ name, arguments: args }) {
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'inst-pub',
              conversationId: 'conv-1',
              runs: [makeChildRun()],
              cases: [makeCaseItem()],
              nextCursor: null,
              casesNextCursor: null,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        if (args?.['artifactKind']) {
          artifactCalls.push(String(args['runId']));
          return {
            structuredContent: {
              ok: true,
              data: {
                kind: args['artifactKind'],
                runId: args['runId'],
                hidden: false,
                blindPending: false,
                offset: 0,
                nextOffset: null,
                totalBytes: 4,
                hasMore: false,
                content: 'BODY',
              },
            },
          };
        }
        if (args?.['caseId']) {
          return { structuredContent: { ok: true, data: makeCaseDetail() } };
        }
        if (args?.['runId']) {
          return {
            structuredContent: {
              ok: true,
              data: { ...makeChildRun(), projectRoot: 'C:/work/proj-alpha', caseState: 'waiting', workspace: null },
            },
          };
        }
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  const controller = createBoardController({
    app,
    state,
    onRender: () => {},
    isDisposed: () => false,
  });

  await controller.refreshList();
  // 先查看 Case 并切到「时间线」Tab，再钻入传递隐藏子 Run
  await controller.selectCase('case-pub-1');
  controller.setCaseTab('timeline');
  await controller.selectRun('run-child-1', { fromCaseId: 'case-pub-1' });

  const snapBlind = controller.getSnapshot();
  assert.equal(
    isRunBlindHiddenWithDetail(
      snapBlind.runs[0]!,
      snapBlind.cases[0],
      snapBlind.caseDetails['case-pub-1'],
    ),
    true,
    '未公开前传递盲审子 Run 必须被统一闭包判为隐藏',
  );

  // 盲审期 loadArtifactSlice 亦必须走传递闭包硬拦截
  await controller.loadArtifactSlice('run-child-1', 'report');
  assert.equal(artifactCalls.length, 0, '传递盲审子 Run 严禁拉取产物切片');

  // 2. 同段 publish 公开后，静默刷新列表必须自动联动刷新父 Case 详情，Run 自动解封无需重新进入 Case
  published = true;
  await controller.refreshList({ silent: true });
  await new Promise((r) => setTimeout(r, 20));

  const snapPub = controller.getSnapshot();
  assert.equal(snapPub.caseDetails['case-pub-1']?.revision, 3);
  assert.equal(
    isRunBlindHiddenWithDetail(
      snapPub.runDetails['run-child-1'] ?? snapPub.runs[0]!,
      snapPub.cases[0],
      snapPub.caseDetails['case-pub-1'],
    ),
    false,
    '同段 publish 后已选中的 Run 必须自动解封',
  );

  // 3. 点击「返回所属协作」必须保留离开 Case 前的 timeline Tab，而非重置为 overview
  controller.goBackNarrow();
  await new Promise((r) => setTimeout(r, 20));
  const snapBack = controller.getSnapshot();
  assert.deepEqual(snapBack.selected, { kind: 'case', id: 'case-pub-1' });
  assert.equal(snapBack.activeCaseTab, 'timeline');
});
