// tests/unit/ui/host-context.test.ts — host-context.ts 纯自然语言草稿、三条铁律守卫（零工具名/release核查清单/盲审硬拒）与 updateModelContext 单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import { HOST_ONLY_TOOL_NAMES } from '@ovsr/protocol/tools';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunProjection,
  BoardSuggestedAction,
} from '@ovsr/protocol/ui';
import {
  attachHostModelContext,
  buildAskHumanContextDraft,
  buildCaseActionContextDraft,
  buildRunSummaryContextDraft,
  clearHostModelContext,
  containsInternalToolToken,
  hasUpdateModelContextCapability,
  validateHostContextDraft,
  type HostUpdateModelContextParams,
  type McpAppLike,
} from '@ovsr/ui';

const EXTRA_FORBIDDEN_TOOLS = [
  'overseer_query',
  'overseer_open_board',
  'overseer_stop',
  'overseer_board_list',
  'overseer_board_detail',
  'overseer_open_scene',
] as const;

const ALL_INTERNAL_TOOLS = [...HOST_ONLY_TOOL_NAMES, ...EXTRA_FORBIDDEN_TOOLS] as const;

function makeCase(overrides: Partial<BoardCompactCaseProjection> = {}): BoardCompactCaseProjection {
  return {
    caseId: 'case-ctx-1',
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: '/demo/repo',
    title: '协作标题测试',
    state: 'waiting',
    reason: 'ask_human',
    revision: 4,
    segment: 2,
    waitId: 'case-ctx-1.s2',
    remainingRuns: 3,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume', 'close'] },
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:05:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

function makeDetail(
  base: BoardCompactCaseProjection,
  extra: Partial<Pick<BoardCaseDetailProjection, 'posts' | 'runs' | 'workspaces'>> = {},
): BoardCaseDetailProjection {
  return {
    ...base,
    id: base.caseId,
    brief: 'brief',
    actorSubject: 'host',
    config: {},
    members: [],
    returnHolds: {},
    currentV: 1,
    currentQ: 10,
    posts: extra.posts ?? [],
    runs: extra.runs ?? [],
    workspaces: extra.workspaces ?? [],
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
    caseId: 'case-ctx-1',
    segment: 2,
    kind,
    fromMember: 'author',
    toMembers: ['host'],
    refPostId: null,
    sourceRunId: null,
    requestId: null,
    payload,
    receipt: null,
    createdAt: '2026-12-25T00:05:00.000Z',
    ...extra,
  };
}

function makeRun(overrides: Partial<BoardRunProjection> = {}): BoardRunProjection {
  return {
    id: 'run-ctx-1',
    runId: 'run-ctx-1',
    caseId: 'case-ctx-1',
    segment: 2,
    triggerPostId: null,
    memberId: 'author',
    workspaceId: 'ws-1',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    instanceId: 'sc-1',
    input: { model: 'gemini-pro', thought_level: 'high' },
    execution: { model: 'gemini-pro', observed: { model: 'gemini-pro-actual', thought_level: 'high' } },
    binding: { config: { requested: { model: 'gemini-pro', thought_level: 'high' } } },
    sessionKey: null,
    memoryKey: null,
    turnId: null,
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: 'done',
    result: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    startedAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:05:00.000Z',
    endedAt: '2026-12-25T00:05:00.000Z',
    releasedAt: '2026-12-25T00:05:00.000Z',
    projectId: 'proj-1',
    conversationId: 'conv-1',
    canStop: false,
    hasScene: true,
    canOpenScene: true,
    preview: '已完成核心功能实现与自测',
    reportPreview: null,
    reportTruncated: false,
    hasReport: true,
    hasDiff: true,
    reportBytes: 120,
    diffBytes: 40,
    reportPath: '/demo/report.md',
    diffPath: '/demo/changes.diff',
    beforeCount: 0,
    afterCount: 0,
    ...overrides,
  };
}

test('buildCaseActionContextDraft 覆盖全部 6 种动作，零内部工具名且 release 强制生成停稳核查清单', () => {
  const dirtyCase = makeCase({
    title: '排查 overseer_dispatch 与 overseer_case 的协作问题',
    unresolvedRunIds: ['run-unk-1', 'run-unk-extra'],
  });
  const detail = makeDetail(dirtyCase, {
    runs: [{ runId: 'run-unk-1', memberId: 'author', adapter: 'agy-acp', status: 'unknown', releasedAt: null }],
    workspaces: [
      {
        id: 'ws-legacy',
        checkoutKey: 'k1',
        checkoutRoot: '/demo/wt',
        repoKey: 'repo',
        kind: 'worktree',
        baseCommit: 'abc',
        ownerCaseId: dirtyCase.caseId,
        writerRunId: 'run-writer-legacy',
        lifecycle: {},
        createdAt: '2026-12-25T00:00:00.000Z',
        updatedAt: '2026-12-25T00:00:00.000Z',
      },
    ],
  });

  const allActions: readonly BoardSuggestedAction[] = [
    'close',
    'resume',
    'resume:rework',
    'resume:review',
    'resume:publish',
    'release',
  ];

  for (const action of allActions) {
    const res = buildCaseActionContextDraft({ caseItem: dirtyCase, action, caseDetail: detail });
    assert.equal(res.ok, true, `动作 ${action} 必须生成合法草稿`);
    if (!res.ok) continue;
    const combined = `${res.draft.label}\n${res.draft.description}\n${res.draft.text}`;
    assert.equal(containsInternalToolToken(combined), false, `动作 ${action} 严禁包含内部工具名`);
    for (const tool of ALL_INTERNAL_TOOLS) {
      assert.equal(combined.includes(tool), false, `动作 ${action} 严禁泄露 ${tool}`);
    }
    assert.ok(res.draft.text.includes(dirtyCase.caseId));
    assert.ok(res.draft.text.includes(`revision=${dirtyCase.revision}`));

    if (action === 'release') {
      assert.ok(res.draft.label.includes('停稳核查清单'));
      assert.ok(res.draft.text.includes('请先确认对应进程已彻底停稳'));
      assert.ok(res.draft.text.includes('run-unk-1'));
      assert.ok(res.draft.text.includes('run-unk-extra'));
      assert.ok(res.draft.text.includes('run-writer-legacy'));
    }
  }
});

test('buildAskHumanContextDraft 与 buildRunSummaryContextDraft 盲审零泄露硬拦截与可见草稿构造', () => {
  const blindCase = makeCase({
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
  });
  const detail = makeDetail(blindCase, {
    posts: [
      makePost(5, 'question', {
        kind: 'ask_human',
        question: '是否采用方案 A？',
        options: [{ label: '采用方案 A', description: '改动更小' }, '保持现状'],
      }),
      makePost(10, 'solicit', { independentReview: true, text: 'blind solicit' }),
      makePost(
        11,
        'reply',
        {
          parsedAction: {
            ok: true,
            action: { action: 'ask_human', question: 'SECRET_BLIND_QUESTION', options: ['SECRET_OPT'] },
          },
        },
        { refPostId: 10, sourceRunId: 'run-blind-rev' },
      ),
    ],
    runs: [{ runId: 'run-blind-rev', memberId: 'rev1', adapter: 'codex-gpt', status: 'completed', triggerPostId: 10 }],
  });

  // 1. postsIncomplete=true 严格拒绝
  const incompleteRes = buildAskHumanContextDraft({
    caseItem: blindCase,
    caseDetail: detail,
    postsIncomplete: true,
  });
  assert.equal(incompleteRes.ok, false);

  // 2. 指定盲审隐藏帖 #11 严格拒绝，绝不泄露问题或选项
  const blindPostRes = buildAskHumanContextDraft({
    caseItem: blindCase,
    caseDetail: detail,
    postsIncomplete: false,
    postId: 11,
    selectedOption: 'SECRET_OPT',
  });
  assert.equal(blindPostRes.ok, false);

  // 3. 最新可见提问自动跳过 #11 命中可见 #5，并携带用户选择的选项标签
  const visibleAskRes = buildAskHumanContextDraft({
    caseItem: blindCase,
    caseDetail: detail,
    postsIncomplete: false,
    selectedOption: '采用方案 A',
  });
  assert.equal(visibleAskRes.ok, true);
  if (visibleAskRes.ok) {
    assert.ok(visibleAskRes.draft.text.includes('是否采用方案 A？'));
    assert.ok(visibleAskRes.draft.text.includes('采用方案 A'));
    assert.equal(visibleAskRes.draft.text.includes('SECRET_BLIND_QUESTION'), false);
    assert.equal(containsInternalToolToken(visibleAskRes.draft.text), false);
  }

  // 4. 盲审隐藏 Run（含传递关联未显式标 hidden）严格拒绝构造 Run 摘要
  const blindRun = makeRun({
    runId: 'run-blind-rev',
    triggerPostId: 10,
    preview: 'SECRET_BLIND_RUN_PREVIEW',
  });
  const blindRunRes = buildRunSummaryContextDraft({
    run: blindRun,
    parentCase: blindCase,
    parentCaseDetail: detail,
  });
  assert.equal(blindRunRes.ok, false);

  // 5. 非盲审 Run 正常构造摘要并分离 Requested / Observed 模型，同时脱敏内部工具名
  const publicRun = makeRun({
    runId: 'run-pub-1',
    preview: '已修复 overseer_submit_wait 边界问题',
  });
  const pubRunRes = buildRunSummaryContextDraft({ run: publicRun });
  assert.equal(pubRunRes.ok, true);
  if (pubRunRes.ok) {
    assert.ok(pubRunRes.draft.text.includes('run-pub-1'));
    assert.ok(pubRunRes.draft.text.includes('gemini-pro (high)'));
    assert.ok(pubRunRes.draft.text.includes('gemini-pro-actual (high)'));
    assert.equal(pubRunRes.draft.text.includes('overseer_submit_wait'), false);
  }
});

test('attachHostModelContext / clearHostModelContext 能力检测、_meta 胶囊格式、工具名拦截与零 sendMessage', async () => {
  const calls: HostUpdateModelContextParams[] = [];
  let sendMessageCalled = false;

  const capableApp: McpAppLike & { sendMessage?: () => Promise<void> } = {
    getHostCapabilities() {
      return { serverTools: {}, updateModelContext: {} };
    },
    async updateModelContext(params) {
      calls.push(params);
      return { ok: true };
    },
    async sendMessage() {
      sendMessageCalled = true;
      throw new Error('严禁调用 sendMessage');
    },
  };

  const globalApp: McpAppLike = {
    getHostCapabilities() {
      return { serverTools: {} };
    },
  };

  assert.equal(hasUpdateModelContextCapability(capableApp), true);
  assert.equal(hasUpdateModelContextCapability(globalApp), false);

  // 含受禁内部工具名的手工草稿必须在调用前被硬拦截
  const badDraft = {
    key: 'bad',
    label: '非法草稿',
    description: '调用 overseer_case',
    text: '请执行 overseer_dispatch',
  };
  assert.equal(validateHostContextDraft(badDraft).ok, false);
  const blockedRes = await attachHostModelContext(capableApp, badDraft);
  assert.equal(blockedRes.ok, false);
  assert.equal(calls.length, 0);

  // global 视图缺少 updateModelContext 能力时优雅返回失败
  const goodDraft = {
    key: 'case:1:resume',
    label: '继续恢复 · case-ctx-1',
    description: '恢复协作（rev=4）',
    text: '请在主对话中继续推进协作 case-ctx-1（revision=4）。',
  };
  assert.equal((await attachHostModelContext(globalApp, goodDraft)).ok, false);
  assert.equal((await clearHostModelContext(globalApp)).ok, false);

  // aux_pane 挂载带 _meta['com.google.antigravity/ui'] 胶囊
  const attachRes = await attachHostModelContext(capableApp, goodDraft);
  assert.equal(attachRes.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    content: [
      {
        type: 'text',
        text: goodDraft.text,
        _meta: {
          'com.google.antigravity/ui': {
            label: goodDraft.label,
            description: goodDraft.description,
          },
        },
      },
    ],
  });

  // 显式清除发送 { content: [] }
  const clearRes = await clearHostModelContext(capableApp);
  assert.equal(clearRes.ok, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { content: [] });
  assert.equal(sendMessageCalled, false);
});

test('host-context 回归：拦截带 MCP 命名空间前缀的内部工具名、保留 200 字符选项区分度并阻断过期详情草稿', () => {
  // 1. MCP 命名空间前缀工具名严禁绕过清洗与校验
  assert.equal(containsInternalToolToken('mcp__overseer__overseer_case'), true);
  assert.equal(containsInternalToolToken('mcp__agy_overseer__overseer_dispatch'), true);
  assert.equal(
    validateHostContextDraft({
      key: 'bad-ns',
      label: 'mcp__overseer__overseer_case 触发',
      description: 'desc',
      text: '调用 mcp__agy_overseer__overseer_dispatch',
    }).ok,
    false,
  );

  const nsCase = makeCase({
    caseId: 'case-ns-1',
    title: '通过 mcp__overseer__overseer_case 协作',
    reason: 'mcp__agy_overseer__overseer_dispatch 阻塞',
  });
  const nsCaseDraft = buildCaseActionContextDraft({ caseItem: nsCase, action: 'resume' });
  assert.equal(nsCaseDraft.ok, true);
  if (nsCaseDraft.ok) {
    assert.equal(containsInternalToolToken(nsCaseDraft.draft.text), false);
    assert.equal(containsInternalToolToken(nsCaseDraft.draft.description), false);
    assert.equal(nsCaseDraft.draft.text.includes('mcp__overseer__overseer_case'), false);
    assert.equal(nsCaseDraft.draft.text.includes('mcp__agy_overseer__overseer_dispatch'), false);
  }

  const nsRunDraft = buildRunSummaryContextDraft({
    run: makeRun({
      runId: 'run-ns-1',
      preview: '已完成 mcp__agy_overseer__overseer_dispatch 检查',
    }),
  });
  assert.equal(nsRunDraft.ok, true);
  if (nsRunDraft.ok) {
    assert.equal(containsInternalToolToken(nsRunDraft.draft.text), false);
    assert.equal(nsRunDraft.draft.text.includes('mcp__agy_overseer__overseer_dispatch'), false);
  }

  // 2. 200 字符协议合法选项不得在 120 字符处被错误截断碰撞
  const sharedPrefix = '甲'.repeat(130);
  const optApprove = `${sharedPrefix}——同意原树落地`;
  const optReject = `${sharedPrefix}——不同意，退回重审`;
  const optCase = makeCase({ caseId: 'case-opt-200', revision: 4, segment: 1 });
  const optDetail: BoardCaseDetailProjection = {
    ...optCase,
    id: optCase.caseId,
    brief: 'brief',
    actorSubject: 'host',
    config: {},
    members: [],
    returnHolds: {},
    currentV: 1,
    currentQ: 1,
    posts: [
      makePost(
        1,
        'reply',
        {
          kind: 'ask_human',
          question: '请选择方案',
          options: [optApprove, optReject],
        },
        { caseId: optCase.caseId, segment: 1 },
      ),
    ],
    runs: [],
    workspaces: [],
  };
  const d1 = buildAskHumanContextDraft({
    caseItem: optCase,
    caseDetail: optDetail,
    postsIncomplete: false,
    selectedOption: optApprove,
  });
  const d2 = buildAskHumanContextDraft({
    caseItem: optCase,
    caseDetail: optDetail,
    postsIncomplete: false,
    selectedOption: optReject,
  });
  assert.equal(d1.ok, true);
  assert.equal(d2.ok, true);
  if (d1.ok && d2.ok) {
    assert.notEqual(d1.draft.text, d2.draft.text, '200 字符内末尾不同的合法选项不得生成相同草稿');
    assert.ok(d1.draft.text.includes('同意原树落地'));
    assert.ok(d2.draft.text.includes('不同意，退回重审'));
  }

  // 3. 详情过期（detailStale=true 或 revision/segment 不一致）严禁生成过期人工回复草稿
  const staleRes = buildAskHumanContextDraft({
    caseItem: { ...optCase, revision: 5 },
    caseDetail: optDetail,
    postsIncomplete: false,
    detailStale: true,
    selectedOption: optApprove,
  });
  assert.equal(staleRes.ok, false);
});
