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
import {
  makeCase as baseMakeCase,
  makeCaseDetail as baseMakeCaseDetail,
  makePost as baseMakePost,
  makeRun as baseMakeRun,
} from '../../support/ui-fixtures.ts';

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
  return baseMakeCase({
    caseId: 'case-ctx-1', title: '协作标题测试', revision: 4, segment: 2, waitId: 'case-ctx-1.s2',
    exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume', 'close'] },
    createdAt: '2026-12-25T00:00:00.000Z', updatedAt: '2026-12-25T00:05:00.000Z', ...overrides,
  });
}

function makeDetail(
  base: BoardCompactCaseProjection,
  extra: Partial<Pick<BoardCaseDetailProjection, 'posts' | 'runs' | 'workspaces'>> = {},
): BoardCaseDetailProjection {
  return baseMakeCaseDetail(base, extra);
}

function makePost(
  id: number,
  kind: string,
  payload: Record<string, unknown>,
  extra: Partial<BoardPostProjection> = {},
): BoardPostProjection {
  return baseMakePost(id, 'case-ctx-1', kind, payload, {
    segment: 2, fromMember: 'author', toMembers: ['host'], createdAt: '2026-12-25T00:05:00.000Z',
    ...extra,
  });
}

function makeRun(overrides: Partial<BoardRunProjection> = {}): BoardRunProjection {
  return baseMakeRun({
    id: 'run-ctx-1', runId: 'run-ctx-1', caseId: 'case-ctx-1', segment: 2, memberId: 'author',
    input: { model: 'gemini-pro', thought_level: 'high' },
    execution: { model: 'gemini-pro', observed: { model: 'gemini-pro-actual', thought_level: 'high' } },
    binding: { config: { requested: { model: 'gemini-pro', thought_level: 'high' } } },
    createdAt: '2026-12-25T00:00:00.000Z', startedAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:05:00.000Z', endedAt: '2026-12-25T00:05:00.000Z',
    releasedAt: '2026-12-25T00:05:00.000Z',
    preview: '已完成核心功能实现与自测', reportBytes: 120, diffBytes: 40, ...overrides,
  });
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

test('buildAskHumanContextDraft 与 buildRunSummaryContextDraft：postsIncomplete 拒绝、盲审去遮罩直出与工具名脱敏', () => {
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
            action: { action: 'ask_human', question: 'LATEST_ASK_QUESTION', options: ['OPT_1'] },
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

  // 2. 指定帖 #5 正常提取并携带选项标签
  const post5Res = buildAskHumanContextDraft({
    caseItem: blindCase,
    caseDetail: detail,
    postsIncomplete: false,
    postId: 5,
    selectedOption: '采用方案 A',
  });
  assert.equal(post5Res.ok, true);
  if (post5Res.ok) {
    assert.ok(post5Res.draft.text.includes('是否采用方案 A？'));
    assert.ok(post5Res.draft.text.includes('采用方案 A'));
    assert.equal(containsInternalToolToken(post5Res.draft.text), false);
  }

  // 3. 最新提问直出命中 #11（不再受盲审遮罩墙拦截）
  const latestAskRes = buildAskHumanContextDraft({
    caseItem: blindCase,
    caseDetail: detail,
    postsIncomplete: false,
    selectedOption: 'OPT_1',
  });
  assert.equal(latestAskRes.ok, true);
  if (latestAskRes.ok) {
    assert.ok(latestAskRes.draft.text.includes('LATEST_ASK_QUESTION'));
    assert.ok(latestAskRes.draft.text.includes('OPT_1'));
    assert.equal(containsInternalToolToken(latestAskRes.draft.text), false);
  }

  // 4. 盲审 Run 去遮罩后允许构造摘要草稿
  const blindRun = makeRun({
    runId: 'run-blind-rev',
    triggerPostId: 10,
    preview: 'BLIND_RUN_DIRECT_PREVIEW',
  });
  const blindRunRes = buildRunSummaryContextDraft({
    run: blindRun,
    parentCase: blindCase,
    parentCaseDetail: detail,
  });
  assert.equal(blindRunRes.ok, true);
  if (blindRunRes.ok) {
    assert.ok(blindRunRes.draft.text.includes('BLIND_RUN_DIRECT_PREVIEW'));
  }

  // 5. 普通 Run 正常构造摘要并分离 Requested / Observed 模型，同时脱敏内部工具名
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
