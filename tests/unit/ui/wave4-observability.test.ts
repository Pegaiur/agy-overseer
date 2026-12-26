// tests/unit/ui/wave4-observability.test.ts — Wave 4 纯逻辑单元测试（blockingBlind 三态、review_loop 阶段轨、salon 共识矩阵、toolEvents 归类折叠与 agy-acp usageSummary；零 DOM / 零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import {
  TOOL_EVENTS_COLLAPSE_THRESHOLD,
  deriveAgyUsageSummaryDisplay,
  deriveBlockingBlindVisual,
  deriveReviewLoopRail,
  deriveSalonConsensusMatrix,
  deriveToolEventsSummary,
} from '@ovsr/ui';

function makeCompactCase(
  overrides: Partial<BoardCompactCaseProjection> = {},
): BoardCompactCaseProjection {
  return {
    caseId: 'case-w4-1',
    template: 'review_loop',
    projectId: 'proj-w4',
    projectRoot: '/demo/w4',
    title: 'Wave 4 单测 Case',
    state: 'waiting',
    reason: null,
    revision: 3,
    segment: 2,
    waitId: 'case-w4-1.s2',
    remainingRuns: 4,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 0,
    conversationId: 'conv-w4',
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:10:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

function makeDetail(
  base: BoardCompactCaseProjection,
  extra: Partial<Pick<BoardCaseDetailProjection, 'config' | 'members' | 'posts' | 'runs' | 'currentQ'>> = {},
): BoardCaseDetailProjection {
  return {
    ...base,
    id: base.caseId,
    brief: 'brief',
    actorSubject: 'host',
    config: extra.config ?? {},
    members: extra.members ?? [],
    returnHolds: {},
    currentV: 1,
    currentQ: extra.currentQ ?? 0,
    posts: extra.posts ?? [],
    runs: extra.runs ?? [],
    workspaces: [],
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
    fromMember: 'host',
    toMembers: null,
    refPostId: null,
    sourceRunId: null,
    requestId: null,
    payload,
    receipt: null,
    createdAt: '2026-12-25T00:01:00.000Z',
    ...extra,
  };
}

function makeRunSlice(
  overrides: Partial<Pick<BoardRunProjection, 'adapter' | 'result'>> = {},
): Pick<BoardRunProjection, 'adapter' | 'result'> {
  return {
    adapter: 'agy-acp',
    result: null,
    ...overrides,
  };
}

test('blockingBlind 三态进度条：覆盖 in_flight / ready_to_publish / failed_incomplete、席位回退链与盲审零泄漏', () => {
  // 0. 非阻塞态返回 null
  const inactive = makeCompactCase({ blockingBlind: { blocked: false, state: null, solicitPostId: null } });
  assert.equal(deriveBlockingBlindVisual(inactive, makeDetail(inactive)), null);

  // 1. in_flight：优先从 solicitPost.toMembers 读取目标席位，严格映射中性状态且零泄漏正文/结论/ask_human
  const inFlightCase = makeCompactCase({
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 202 },
  });
  const inFlightDetail = makeDetail(inFlightCase, {
    members: [
      { id: 'author', role: 'author' },
      { id: 'rev-a', role: 'reviewer' },
      { id: 'rev-b', role: 'reviewer' },
      { id: 'rev-c', role: 'reviewer' },
    ],
    posts: [
      makePost(202, inFlightCase.caseId, 'solicit', { independentReview: true }, { segment: 2, toMembers: ['rev-a', 'rev-b', 'rev-c'] }),
      makePost(
        203,
        inFlightCase.caseId,
        'reply',
        {
          text: 'SECRET_BLIND_BODY_A',
          preview: 'SECRET_BLIND_PREVIEW',
          parsedAction: { ok: true, action: { action: 'ask_human', outcome: 'changes_requested', question: 'SECRET_Q', options: ['SECRET_OPT'] } },
        },
        { segment: 2, fromMember: 'rev-a', refPostId: 202, sourceRunId: 'run-a', hidden: true, blindPending: true },
      ),
    ],
    runs: [
      { runId: 'run-a', memberId: 'rev-a', adapter: 'codex-gpt', purpose: 'review', triggerPostId: 202, status: 'completed', hidden: true, blindPending: true },
      { runId: 'run-b', memberId: 'rev-b', adapter: 'hermes-acp', purpose: 'review', triggerPostId: 202, status: 'running', hidden: true, blindPending: true },
    ],
  });
  const vInFlight = deriveBlockingBlindVisual(inFlightCase, inFlightDetail);
  assert.ok(vInFlight);
  assert.equal(vInFlight.state, 'in_flight');
  assert.equal(vInFlight.totalSeats, 3);
  assert.equal(vInFlight.submittedCount, 1);
  assert.equal(vInFlight.inFlightCount, 1);
  assert.equal(vInFlight.pendingCount, 1);
  assert.equal(vInFlight.incompleteCount, 0);
  assert.equal(vInFlight.progressPercent, 33);
  assert.deepEqual(
    vInFlight.seats.map((s) => [s.memberId, s.status, s.label]),
    [
      ['rev-a', 'submitted', '已交卷'],
      ['rev-b', 'reviewing', '评审中'],
      ['rev-c', 'pending', '待命'],
    ],
  );
  const serialized = JSON.stringify(vInFlight);
  for (const secret of ['SECRET_BLIND_BODY_A', 'SECRET_BLIND_PREVIEW', 'SECRET_Q', 'SECRET_OPT', 'changes_requested']) {
    assert.equal(serialized.includes(secret), false, `盲审进度条严禁泄漏 ${secret}`);
  }

  // 2. ready_to_publish：无 toMembers 时回退至 role === 'reviewer' 成员
  const readyCase = makeCompactCase({
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 301 },
  });
  const readyDetail = makeDetail(readyCase, {
    members: [
      { id: 'author', role: 'author' },
      { id: 'rev-1', role: 'reviewer' },
      { id: 'rev-2', role: 'reviewer' },
    ],
    runs: [
      { runId: 'r-old', memberId: 'rev-1', adapter: 'codex-gpt', purpose: 'review', triggerPostId: 100, status: 'failed' },
      { runId: 'r-1', memberId: 'rev-1', adapter: 'codex-gpt', purpose: 'review', triggerPostId: 301, status: 'completed' },
      { runId: 'r-2', memberId: 'rev-2', adapter: 'hermes-acp', purpose: 'review', triggerPostId: 301, status: 'completed' },
    ],
  });
  const vReady = deriveBlockingBlindVisual(readyCase, readyDetail);
  assert.ok(vReady);
  assert.equal(vReady.state, 'ready_to_publish');
  assert.equal(vReady.submittedCount, 2);
  assert.equal(vReady.totalSeats, 2);
  assert.equal(vReady.progressPercent, 100);

  // 3. failed_incomplete：无 members 时回退至 triggerPostId === solicitPostId 的 runs
  const failCase = makeCompactCase({
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'failed_incomplete', solicitPostId: 401 },
  });
  const failDetail = makeDetail(failCase, {
    runs: [
      { runId: 'rf-1', memberId: 'rev-x', adapter: 'codex-gpt', purpose: 'review', triggerPostId: 401, status: 'completed' },
      { runId: 'rf-2', memberId: 'rev-y', adapter: 'hermes-acp', purpose: 'review', triggerPostId: 401, status: 'failed' },
      { runId: 'rf-3', memberId: 'rev-z', adapter: 'agy-acp', purpose: 'review', triggerPostId: 401, status: 'unknown' },
    ],
  });
  const vFail = deriveBlockingBlindVisual(failCase, failDetail);
  assert.ok(vFail);
  assert.equal(vFail.state, 'failed_incomplete');
  assert.equal(vFail.submittedCount, 1);
  assert.equal(vFail.incompleteCount, 2);
  assert.equal(vFail.totalSeats, 3);
  assert.deepEqual(
    vFail.seats.map((s) => [s.memberId, s.status]),
    [
      ['rev-x', 'submitted'],
      ['rev-y', 'incomplete'],
      ['rev-z', 'incomplete'],
    ],
  );
});

test('review_loop 阶段轨：推导 I1→R1→I2→R2、合并同段多席并发评审、展示非盲结论芯片并严格屏蔽盲审阶段结论', () => {
  const nonReview = makeCompactCase({ template: 'consult' });
  assert.equal(deriveReviewLoopRail(nonReview, makeDetail(nonReview)), null);

  const rlCase = makeCompactCase({
    template: 'review_loop',
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 20 },
  });
  const rlDetail = makeDetail(rlCase, {
    members: [
      { id: 'author', role: 'author' },
      { id: 'rev-a', role: 'reviewer' },
      { id: 'rev-b', role: 'reviewer' },
    ],
    posts: [
      makePost(10, rlCase.caseId, 'solicit', { independentReview: true }, { segment: 1, toMembers: ['rev-a', 'rev-b'] }),
      makePost(
        11,
        rlCase.caseId,
        'reply',
        { parsedAction: { ok: true, action: { action: 'review', outcome: 'approve' } } },
        { segment: 1, fromMember: 'rev-a', refPostId: 10, sourceRunId: 'run-r1-a' },
      ),
      makePost(
        12,
        rlCase.caseId,
        'reply',
        { parsedAction: { ok: true, action: { action: 'review', outcome: 'changes_requested' } } },
        { segment: 1, fromMember: 'rev-b', refPostId: 10, sourceRunId: 'run-r1-b' },
      ),
      makePost(13, rlCase.caseId, 'gather', { kind: 'review_gather' }, { segment: 1, refPostId: 10 }),
      makePost(20, rlCase.caseId, 'solicit', { independentReview: true }, { segment: 2, toMembers: ['rev-a', 'rev-b'] }),
      makePost(
        21,
        rlCase.caseId,
        'reply',
        {
          text: 'SECRET_R2_TEXT',
          parsedAction: { ok: true, action: { action: 'review', outcome: 'changes_requested' } },
        },
        { segment: 2, fromMember: 'rev-a', refPostId: 20, sourceRunId: 'run-r2-a' },
      ),
    ],
    runs: [
      { runId: 'run-i1', memberId: 'author', adapter: 'agy-acp', segment: 1, purpose: 'implement', status: 'completed', createdAt: '2026-12-25T00:01:00.000Z' },
      { runId: 'run-r1-a', memberId: 'rev-a', adapter: 'codex-gpt', segment: 1, purpose: 'review', triggerPostId: 10, status: 'completed', createdAt: '2026-12-25T00:02:00.000Z' },
      { runId: 'run-r1-b', memberId: 'rev-b', adapter: 'hermes-acp', segment: 1, purpose: 'review', triggerPostId: 10, status: 'completed', createdAt: '2026-12-25T00:02:05.000Z' },
      { runId: 'run-i2', memberId: 'author', adapter: 'agy-acp', segment: 2, purpose: 'rework', status: 'completed', createdAt: '2026-12-25T00:04:00.000Z' },
      { runId: 'run-r2-a', memberId: 'rev-a', adapter: 'codex-gpt', segment: 2, purpose: 'review', triggerPostId: 20, status: 'completed', createdAt: '2026-12-25T00:05:00.000Z' },
      { runId: 'run-r2-b', memberId: 'rev-b', adapter: 'hermes-acp', segment: 2, purpose: 'review', triggerPostId: 20, status: 'completed', createdAt: '2026-12-25T00:05:10.000Z' },
    ],
  });

  const rail = deriveReviewLoopRail(rlCase, rlDetail);
  assert.ok(rail);
  assert.deepEqual(
    rail.nodes.map((n) => n.code),
    ['I1', 'R1', 'I2', 'R2'],
  );

  const [i1, r1, i2, r2] = rail.nodes;
  assert.equal(i1!.label, '实现');
  assert.equal(i1!.blindHidden, false);

  // R1 已通过 gather 公开：2 席合并，approve + changes_requested 保守合并为需返工
  assert.equal(r1!.seatCount, 2);
  assert.equal(r1!.blindHidden, false);
  assert.equal(r1!.verdict, 'changes_requested');
  assert.equal(r1!.verdictLabel, '需返工');

  assert.equal(i2!.label, '返工');
  assert.equal(i2!.blindHidden, false);

  // R2 处于盲审保护期：2 席合并，带 🔒 且严禁暴露任何 verdict/结论
  assert.equal(r2!.seatCount, 2);
  assert.equal(r2!.blindHidden, true);
  assert.equal(r2!.verdict, null);
  assert.equal(r2!.verdictLabel, null);
  assert.equal(JSON.stringify(r2).includes('SECRET_R2_TEXT'), false);
  assert.equal(JSON.stringify(r2).includes('changes_requested'), false);
});

test('salon 席位共识矩阵：区分 unanimous/explicit、统计最新段与公开帖数并阻断盲审帖计入公开共识', () => {
  const nonSalon = makeCompactCase({ template: 'single' });
  assert.equal(deriveSalonConsensusMatrix(nonSalon, makeDetail(nonSalon)), null);

  const salonCase = makeCompactCase({
    template: 'salon',
    segment: 2,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 500 },
  });
  const salonDetail = makeDetail(salonCase, {
    config: { salonEnd: 'explicit' },
    members: [
      { id: 'arch', alias: '架构席', role: 'architect', access: 'read' },
      { id: 'rev', alias: '复核席', role: 'reviewer', access: 'read' },
      { id: 'ops', alias: '运维席', role: 'ops', access: 'read' },
      { id: 'sec', alias: '安全席', role: 'security', access: 'read' },
      { id: 'qa', alias: '测试席', role: 'qa', access: 'read' },
    ],
    posts: [
      makePost(500, salonCase.caseId, 'solicit', { independentReview: true }, { segment: 2, toMembers: ['sec'] }),
      makePost(501, salonCase.caseId, 'reply', { stage: 'salon_turn', round: 1, explicitComplete: false, text: 'seg1 arch' }, { segment: 1, fromMember: 'arch' }),
      makePost(
        502,
        salonCase.caseId,
        'reply',
        { stage: 'salon_turn', round: 2, explicitComplete: true, text: 'seg2 arch agree', parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } },
        { segment: 2, fromMember: 'arch' },
      ),
      makePost(503, salonCase.caseId, 'reply', { stage: 'salon_turn', round: 2, explicitComplete: false, text: 'seg2 rev comment' }, { segment: 2, fromMember: 'rev' }),
      // 盲审隐藏帖含 complete，严禁计入公开共识数或公开总帖数
      makePost(
        504,
        salonCase.caseId,
        'reply',
        { stage: 'salon_turn', round: 2, explicitComplete: true, text: 'SECRET_SALON_BLIND', parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } },
        { segment: 2, fromMember: 'sec', refPostId: 500, hidden: true, blindPending: true },
      ),
    ],
    runs: [
      { runId: 'sr-arch', memberId: 'arch', adapter: 'agy-acp', segment: 2, status: 'completed' },
      { runId: 'sr-rev', memberId: 'rev', adapter: 'codex-gpt', segment: 2, status: 'completed' },
      { runId: 'sr-ops', memberId: 'ops', adapter: 'hermes-acp', segment: 2, status: 'running' },
      { runId: 'sr-sec', memberId: 'sec', adapter: 'codex-gpt', segment: 2, triggerPostId: 500, status: 'completed', hidden: true, blindPending: true },
      { runId: 'sr-qa', memberId: 'qa', adapter: 'agy-acp', segment: 2, status: 'failed' },
    ],
  });

  const matrix = deriveSalonConsensusMatrix(salonCase, salonDetail);
  assert.ok(matrix);
  assert.equal(matrix.mode, 'explicit');
  assert.equal(matrix.modeLabel, '显式结案 (explicit)');
  assert.equal(matrix.phase, 'salon_turn');
  assert.equal(matrix.currentRound, 2);
  assert.equal(matrix.roundLabel, '公开第 2 轮');
  assert.equal(matrix.totalParticipants, 5);
  assert.equal(matrix.consentedCount, 1, '盲审隐藏帖的 complete 绝不可计入公开共识数');

  const byId = new Map(matrix.rows.map((r) => [r.memberId, r]));
  assert.equal(byId.get('arch')?.status, 'consented');
  assert.equal(byId.get('arch')?.publicPostCount, 2);
  assert.equal(byId.get('rev')?.status, 'spoken');
  assert.equal(byId.get('ops')?.status, 'speaking');
  assert.equal(byId.get('sec')?.status, 'blind_masked');
  assert.equal(byId.get('sec')?.consented, false);
  assert.equal(byId.get('sec')?.publicPostCount, 0);
  assert.equal(byId.get('qa')?.status, 'error');

  // 默认配置缺省时为全员一致 (unanimous)
  const defaultSalon = deriveSalonConsensusMatrix(
    makeCompactCase({ template: 'salon', segment: 1 }),
    makeDetail(makeCompactCase({ template: 'salon', segment: 1 }), { members: [{ id: 'm1', role: 'member' }] }),
  );
  assert.equal(defaultSalon?.mode, 'unanimous');
  assert.equal(defaultSalon?.rows[0]?.status, 'waiting');
});

test('toolEvents 归类折叠轨迹：5 类稳定归类、防路径误判、>5 默认折叠阈值与盲审强制置空', () => {
  assert.equal(TOOL_EVENTS_COLLAPSE_THRESHOLD, 5);

  const fiveEvents = [
    { title: 'read_file packages/mcp/src/server.ts', status: 'completed' },
    { title: 'run_command pnpm run typecheck', status: 'completed' },
    { title: 'grep_search BoardApp packages/ui', status: 'running' },
    { title: 'mcp:ovsr-peer/ask_peer reviewer', status: 'failed' },
    { title: 'custom_telemetry_flush', status: 'ok' },
  ];
  const sum5 = deriveToolEventsSummary(makeRunSlice({ result: { toolEvents: fiveEvents } }), false);
  assert.equal(sum5.totalCount, 5);
  assert.equal(sum5.defaultCollapsed, false, '5 条及以下默认展开');
  assert.equal(sum5.completedCount, 3);
  assert.equal(sum5.runningCount, 1);
  assert.equal(sum5.failedCount, 1);
  assert.deepEqual(
    sum5.groups.map((g) => [g.category, g.count]),
    [
      ['file', 1],
      ['command', 1],
      ['search', 1],
      ['mcp', 1],
      ['other', 1],
    ],
  );
  // 关键防误判：read_file packages/mcp/src/server.ts 必须归入 file 而非 mcp
  assert.equal(sum5.groups.find((g) => g.category === 'file')?.events[0]?.title, 'read_file packages/mcp/src/server.ts');

  const sixEvents = [...fiveEvents, { title: 'write_file packages/ui/src/a.ts', status: 'completed' }];
  const sum6 = deriveToolEventsSummary(makeRunSlice({ result: { toolEvents: sixEvents } }), false);
  assert.equal(sum6.totalCount, 6);
  assert.equal(sum6.defaultCollapsed, true, '超过 5 条默认折叠');

  // 盲审隐藏强制返回空
  const sumBlind = deriveToolEventsSummary(makeRunSlice({ result: { toolEvents: sixEvents } }), true);
  assert.equal(sumBlind.totalCount, 0);
  assert.deepEqual(sumBlind.groups, []);
});

test('agy-acp usageSummary：严守适配器与盲审门槛、突出 acp_wire_partial、真实 0 保留且缺省严禁伪造 0 或费用', () => {
  const partialUsage = {
    source: 'acp_wire_partial',
    inputTokens: 12000,
    cachedReadTokens: 36000,
    outputTokens: 0, // 真实 0 必须保留
    cacheHitRate: 0.725,
    steps: 4,
    // 故意省略 cachedWriteTokens / thoughtTokens / totalTokens / maxContextTokens / firstStepCacheHitRate / cacheDropCount
  };

  const display = deriveAgyUsageSummaryDisplay(
    makeRunSlice({ adapter: 'agy-acp', result: { usageSummary: partialUsage } }),
    false,
  );
  assert.ok(display);
  assert.equal(display.source, 'acp_wire_partial');
  assert.equal(display.isPartial, true);
  assert.equal(display.badgeLabel, '部分统计 (acp_wire_partial)');
  assert.deepEqual(
    display.metrics.map((m) => [m.key, m.valueText]),
    [
      ['inputTokens', '12,000'],
      ['cachedReadTokens', '36,000'],
      ['outputTokens', '0'],
      ['steps', '4'],
      ['cacheHitRate', '72.5%'],
    ],
  );
  assert.equal(JSON.stringify(display).includes('$'), false, '严禁编造美元费用');

  // 完整 acp_wire
  const fullDisplay = deriveAgyUsageSummaryDisplay(
    makeRunSlice({
      adapter: 'agy-acp',
      result: {
        usageSummary: {
          source: 'acp_wire',
          inputTokens: 1000,
          cachedReadTokens: 1000,
          firstStepCacheHitRate: 0.5,
          cacheDropCount: 0,
        },
      },
    }),
    false,
  );
  assert.ok(fullDisplay);
  assert.equal(fullDisplay.isPartial, false);
  assert.equal(fullDisplay.badgeLabel, 'AGY Wire (acp_wire)');
  assert.ok(fullDisplay.metrics.some((m) => m.key === 'firstStepCacheHitRate' && m.valueText === '50.0%'));
  assert.ok(fullDisplay.metrics.some((m) => m.key === 'cacheDropCount' && m.valueText === '0'));

  // 非 agy-acp、盲审隐藏、非法 source、非法/空字段一律返回 null
  assert.equal(
    deriveAgyUsageSummaryDisplay(makeRunSlice({ adapter: 'codex-gpt', result: { usageSummary: partialUsage } }), false),
    null,
  );
  assert.equal(
    deriveAgyUsageSummaryDisplay(makeRunSlice({ adapter: 'hermes-acp', result: { usageSummary: partialUsage } }), false),
    null,
  );
  assert.equal(
    deriveAgyUsageSummaryDisplay(makeRunSlice({ adapter: 'agy-acp', result: { usageSummary: partialUsage } }), true),
    null,
  );
  assert.equal(
    deriveAgyUsageSummaryDisplay(makeRunSlice({ adapter: 'agy-acp', result: { usageSummary: { source: 'estimated', inputTokens: 10 } } }), false),
    null,
  );
  assert.equal(
    deriveAgyUsageSummaryDisplay(makeRunSlice({ adapter: 'agy-acp', result: { usageSummary: { source: 'acp_wire', inputTokens: -5, cacheHitRate: 1.5 } } }), false),
    null,
  );
});
