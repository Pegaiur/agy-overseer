// tests/unit/ui/wave4-template-regressions.test.ts — Wave 4 模板微图协议一致性回归测试（review_loop 仲裁/续跑归并/unavailable 降级与 salon 跨段票/历史与中段盲卷隔离）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
} from '@ovsr/protocol/ui';
import { deriveReviewLoopRail, deriveSalonConsensusMatrix } from '@ovsr/ui';

function makeCompactCase(
  overrides: Partial<BoardCompactCaseProjection> = {},
): BoardCompactCaseProjection {
  return {
    caseId: 'case-w4-reg',
    template: 'review_loop',
    projectId: 'proj-w4',
    projectRoot: '/demo/w4',
    title: 'Wave 4 回归 Case',
    state: 'waiting',
    reason: null,
    revision: 3,
    segment: 2,
    waitId: 'case-w4-reg.s2',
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

test('回归 1（P1）：review_loop 仲裁对齐 decideReviewGather — approve+unverified/缺席/隐式/!ok/unavailable 严禁误报已通过', () => {
  const baseCase = makeCompactCase({ template: 'review_loop', segment: 1 });
  const members = [
    { id: 'author', role: 'author', access: 'write' },
    { id: 'rev-a', role: 'reviewer', access: 'read' },
    { id: 'rev-b', role: 'reviewer', access: 'read' },
  ];
  const baseRuns = [
    { runId: 'r-i1', memberId: 'author', adapter: 'agy-acp', segment: 1, purpose: 'implement', status: 'completed', createdAt: '2026-12-25T00:01:00.000Z' },
    { runId: 'r-ra', memberId: 'rev-a', adapter: 'codex-gpt', segment: 1, purpose: 'review', triggerPostId: 10, status: 'completed', createdAt: '2026-12-25T00:02:00.000Z' },
    { runId: 'r-rb', memberId: 'rev-b', adapter: 'hermes-acp', segment: 1, purpose: 'review', triggerPostId: 10, status: 'completed', createdAt: '2026-12-25T00:02:05.000Z' },
  ];
  const solicit = makePost(10, baseCase.caseId, 'question', { kind: 'solicit', stage: 'review', cycle: 0, independentReview: true }, { segment: 1, toMembers: ['rev-a', 'rev-b'] });
  const gather = makePost(19, baseCase.caseId, 'gather', { kind: 'review_gather' }, { segment: 1, refPostId: 10 });
  const approveA = makePost(11, baseCase.caseId, 'reply', { stage: 'review', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } }, { segment: 1, fromMember: 'rev-a', refPostId: 10, sourceRunId: 'r-ra' });

  // 1a. approve + unverified -> 必须落 unverified，绝不误报 approved
  const unverifiedB = makePost(12, baseCase.caseId, 'reply', { stage: 'review', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'unverified' } } }, { segment: 1, fromMember: 'rev-b', refPostId: 10, sourceRunId: 'r-rb' });
  const railUnv = deriveReviewLoopRail(baseCase, makeDetail(baseCase, { members, runs: baseRuns, posts: [solicit, approveA, unverifiedB, gather] }));
  assert.equal(railUnv?.nodes[1]?.verdict, 'unverified');
  assert.equal(railUnv?.nodes[1]?.verdictLabel, '待核实');

  // 1b. approve + 缺席 -> 绝不误报 approved
  const railMissing = deriveReviewLoopRail(baseCase, makeDetail(baseCase, { members, runs: baseRuns, posts: [solicit, approveA, gather] }));
  assert.equal(railMissing?.nodes[1]?.verdict, 'unverified');

  // 1c. approve + 隐式 complete -> 绝不误报 approved
  const implicitB = makePost(13, baseCase.caseId, 'reply', { stage: 'review', parsedAction: { ok: true, implicit: true, action: { action: 'complete', outcome: 'approve' } } }, { segment: 1, fromMember: 'rev-b', refPostId: 10, sourceRunId: 'r-rb' });
  const railImp = deriveReviewLoopRail(baseCase, makeDetail(baseCase, { members, runs: baseRuns, posts: [solicit, approveA, implicitB, gather] }));
  assert.equal(railImp?.nodes[1]?.verdict, 'unverified');

  // 1d. approve + parsedAction.ok === false -> 绝不误报 approved
  const errB = makePost(14, baseCase.caseId, 'reply', { stage: 'review', actionError: 'invalid_action', parsedAction: { ok: false, implicit: false, errorCode: 'invalid_action' } }, { segment: 1, fromMember: 'rev-b', refPostId: 10, sourceRunId: 'r-rb' });
  const railErr = deriveReviewLoopRail(baseCase, makeDetail(baseCase, { members, runs: baseRuns, posts: [solicit, approveA, errB, gather] }));
  assert.equal(railErr?.nodes[1]?.verdict, 'unverified');

  // 1e. 全员显式有效 approve -> approved（已通过）
  const approveB = makePost(15, baseCase.caseId, 'reply', { stage: 'review', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } }, { segment: 1, fromMember: 'rev-b', refPostId: 10, sourceRunId: 'r-rb' });
  const railOk = deriveReviewLoopRail(baseCase, makeDetail(baseCase, { members, runs: baseRuns, posts: [solicit, approveA, approveB, gather] }));
  assert.equal(railOk?.nodes[1]?.verdict, 'approved');
  assert.equal(railOk?.nodes[1]?.verdictLabel, '已通过');

  // 1f. 全员显式 approve 但交付依据 reviewBasis.kind === 'unavailable' -> 按协议降级为 unverified
  const unavailDelivery = makePost(
    9,
    baseCase.caseId,
    'delivery',
    { stage: 'implement', cycle: 0, reviewBasis: { kind: 'unavailable', note: '无基线交付证据' } },
    { segment: 1, fromMember: 'author', sourceRunId: 'r-i1' },
  );
  const solicitWithDelivery = makePost(
    10,
    baseCase.caseId,
    'question',
    { kind: 'solicit', stage: 'review', cycle: 0, independentReview: true, deliveryPostId: 9 },
    { segment: 1, refPostId: 9, toMembers: ['rev-a', 'rev-b'] },
  );
  const railUnavail = deriveReviewLoopRail(
    baseCase,
    makeDetail(baseCase, {
      members,
      runs: baseRuns,
      posts: [unavailDelivery, solicitWithDelivery, approveA, approveB, gather],
    }),
  );
  assert.equal(railUnavail?.nodes[1]?.verdict, 'unverified');
  assert.equal(railUnavail?.nodes[1]?.verdictLabel, '待核实');
});

test('回归 2（P2）：review_loop 首轮 implement 经 ask_peer -> ask_return -> handover 归并为单节点 I1 实现，rework(cycle:1) 才出 I2 返工', () => {
  const c = makeCompactCase({ template: 'review_loop', segment: 2 });
  const detail = makeDetail(c, {
    members: [
      { id: 'author', role: 'author', access: 'write' },
      { id: 'author2', role: 'author', access: 'write' },
      { id: 'advisor', role: 'advisor', access: 'read' },
      { id: 'rev-a', role: 'reviewer', access: 'read' },
    ],
    posts: [
      makePost(1, c.caseId, 'brief', { stage: 'implement', text: '初始任务简报' }, { segment: 1 }),
      makePost(2, c.caseId, 'question', { kind: 'ask', stage: 'implement', cycle: 0, question: '请顾问确认边界' }, { segment: 1, fromMember: 'author', toMembers: ['advisor'] }),
      makePost(3, c.caseId, 'question', { kind: 'ask_return', stage: 'implement', via: 'ask_return', cycle: 0 }, { segment: 1, toMembers: ['author'] }),
      makePost(4, c.caseId, 'question', { kind: 'handover', stage: 'implement', via: 'handover', cycle: 0 }, { segment: 1, fromMember: 'author', toMembers: ['author2'] }),
      makePost(5, c.caseId, 'question', { kind: 'solicit', stage: 'review', cycle: 0, independentReview: true }, { segment: 1, toMembers: ['rev-a'] }),
      makePost(6, c.caseId, 'reply', { stage: 'review', cycle: 0, parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'changes_requested' } } }, { segment: 1, fromMember: 'rev-a', refPostId: 5, sourceRunId: 'run-r1' }),
      makePost(7, c.caseId, 'gather', { kind: 'review_gather' }, { segment: 1, refPostId: 5 }),
      makePost(8, c.caseId, 'question', { kind: 'rework', stage: 'rework', cycle: 1 }, { segment: 2, toMembers: ['author2'] }),
    ],
    runs: [
      { runId: 'run-i1-a', memberId: 'author', adapter: 'agy-acp', segment: 1, triggerPostId: 1, purpose: 'implement', access: 'write', status: 'completed', createdAt: '2026-12-25T00:01:00.000Z' },
      { runId: 'run-ask-peer', memberId: 'advisor', adapter: 'hermes-acp', segment: 1, triggerPostId: 2, purpose: 'consult', access: 'read', status: 'completed', createdAt: '2026-12-25T00:01:30.000Z' },
      { runId: 'run-i1-ret', memberId: 'author', adapter: 'agy-acp', segment: 1, triggerPostId: 3, purpose: 'implement', access: 'write', status: 'completed', createdAt: '2026-12-25T00:02:00.000Z' },
      { runId: 'run-i1-ho', memberId: 'author2', adapter: 'agy-acp', segment: 1, triggerPostId: 4, purpose: 'implement', access: 'write', status: 'completed', createdAt: '2026-12-25T00:02:30.000Z' },
      { runId: 'run-r1', memberId: 'rev-a', adapter: 'codex-gpt', segment: 1, triggerPostId: 5, purpose: 'review', access: 'read', status: 'completed', createdAt: '2026-12-25T00:03:00.000Z' },
      { runId: 'run-i2-rw', memberId: 'author2', adapter: 'agy-acp', segment: 2, triggerPostId: 8, purpose: 'rework', access: 'write', status: 'running', createdAt: '2026-12-25T00:04:00.000Z' },
    ],
  });

  const rail = deriveReviewLoopRail(c, detail);
  assert.ok(rail);
  assert.deepEqual(
    rail.nodes.map((n) => [n.code, n.label, n.runCount]),
    [
      ['I1', '实现', 3],
      ['R1', '评审', 1],
      ['I2', '返工', 1],
    ],
  );
  assert.equal(rail.nodes[1]?.verdict, 'changes_requested');
});

test('回归 3（P1）：salon 隐式完成清票、已广播盲写不混入公开轮、跨 segment 保票、历史与中段失败盲卷隔离', () => {
  const c = makeCompactCase({ template: 'salon', segment: 3 });
  const members = [
    { id: 'p1', role: 'peer', access: 'read' },
    { id: 'p2', role: 'peer', access: 'read' },
    { id: 'adv', role: 'advisor', access: 'read' },
  ];

  // 3a. 1 席显式 complete + 1 席隐式 complete -> reconstructSalonRoundVotes 清票为 0
  const implicitReset = deriveSalonConsensusMatrix(
    c,
    makeDetail(c, {
      config: { salonEnd: 'unanimous' },
      members,
      posts: [
        makePost(1, c.caseId, 'reply', { stage: 'salon_turn', round: 2, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 1, fromMember: 'p1' }),
        makePost(2, c.caseId, 'reply', { stage: 'salon_turn', round: 2, explicitComplete: false, parsedAction: { ok: true, implicit: true, action: { action: 'complete' } } }, { segment: 1, fromMember: 'p2' }),
      ],
    }),
  );
  assert.ok(implicitReset);
  assert.equal(implicitReset.totalParticipants, 2, '顾问席不计入共识分母');
  assert.equal(implicitReset.consentedCount, 0, '隐式完成必须清空此前显式共识票');
  assert.equal(implicitReset.rows.find((r) => r.memberId === 'adv')?.isParticipant, false);

  // 3b. 已广播 salon_blind 绝不混入公开轮；同公开轮 round:2 跨 segment 1 -> 2（经 ask_human 暂停）完整保留 p1 显式票
  const crossSeg = deriveSalonConsensusMatrix(
    c,
    makeDetail(c, {
      config: { salonEnd: 'unanimous' },
      members,
      posts: [
        makePost(10, c.caseId, 'question', { kind: 'solicit', stage: 'salon_blind', independentReview: true }, { segment: 1, toMembers: ['p1', 'p2'] }),
        makePost(11, c.caseId, 'reply', { stage: 'salon_blind', round: 1, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 1, fromMember: 'p1', refPostId: 10 }),
        makePost(12, c.caseId, 'reply', { stage: 'salon_blind', round: 1, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 1, fromMember: 'p2', refPostId: 10 }),
        makePost(13, c.caseId, 'broadcast', { kind: 'salon_blind_broadcast' }, { segment: 1, refPostId: 10 }),
        makePost(21, c.caseId, 'reply', { stage: 'salon_turn', round: 2, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 1, fromMember: 'p1' }),
        makePost(22, c.caseId, 'reply', { stage: 'salon_turn', round: 2, explicitComplete: false, parsedAction: { ok: true, implicit: false, action: { action: 'ask_human', question: '请确认方向' } } }, { segment: 1, fromMember: 'p2' }),
        makePost(23, c.caseId, 'reply', { stage: 'salon_turn', round: 2, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 2, fromMember: 'adv' }),
      ],
    }),
  );
  assert.ok(crossSeg);
  assert.equal(crossSeg.phase, 'salon_turn');
  assert.equal(crossSeg.currentRound, 2);
  assert.equal(crossSeg.roundLabel, '公开第 2 轮');
  assert.equal(crossSeg.totalParticipants, 2);
  assert.equal(crossSeg.consentedCount, 1);
  assert.equal(crossSeg.rows.find((r) => r.memberId === 'p1')?.status, 'consented');
  assert.equal(crossSeg.rows.find((r) => r.memberId === 'p2')?.status, 'spoken');
  assert.equal(crossSeg.rows.find((r) => r.memberId === 'adv')?.consented, false);

  // 3c. 盲写首轮（活跃 blockingBlind.state='in_flight' 且尚无任何 salon_turn）-> phase='salon_blind' 且公开共识恒为 0
  const blindFirstCase = makeCompactCase({
    template: 'salon',
    segment: 1,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 29 },
  });
  const blindFirst = deriveSalonConsensusMatrix(
    blindFirstCase,
    makeDetail(blindFirstCase, {
      members,
      currentQ: 29,
      posts: [
        makePost(29, blindFirstCase.caseId, 'question', { kind: 'solicit', stage: 'salon_blind', independentReview: true }, { segment: 1, toMembers: ['p1', 'p2'] }),
        makePost(30, blindFirstCase.caseId, 'reply', { stage: 'salon_blind', round: 1, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 1, fromMember: 'p1', refPostId: 29 }),
      ],
    }),
  );
  assert.ok(blindFirst);
  assert.equal(blindFirst.phase, 'salon_blind');
  assert.equal(blindFirst.roundLabel, '盲写首轮');
  assert.equal(blindFirst.consentedCount, 0);

  // 3d-3e. 连续四段状态演进：
  // 首轮盲写部分失败 Q100（封存）-> 重开 Q200 广播并公开第 2 轮收敛（2/2）-> 中段 resume next=review Q300 失败（currentQ=300、blocked=false、state=failed_incomplete -> 0/2 且双席盲审屏蔽）-> 再重开 Q400 广播并公开第 3 轮收敛（2/2）
  const twoPeers = [
    { id: 'p1', role: 'peer', access: 'read' },
    { id: 'p2', role: 'peer', access: 'read' },
  ];
  const basePosts = [
    makePost(100, c.caseId, 'question', { kind: 'solicit', stage: 'salon_blind', independentReview: true }, { segment: 1, toMembers: ['p1', 'p2'] }),
    makePost(101, c.caseId, 'reply', { stage: 'salon_blind', round: 1, text: 'SEALED_FAILED_BLIND_P1', explicitComplete: true }, { segment: 1, fromMember: 'p1', refPostId: 100, sourceRunId: 'r-fail-p1', hidden: true, blindPending: true }),
    makePost(200, c.caseId, 'question', { kind: 'solicit', stage: 'salon_blind', independentReview: true }, { segment: 2, toMembers: ['p1', 'p2'] }),
    makePost(201, c.caseId, 'reply', { stage: 'salon_blind', round: 1, text: 'retry blind p1' }, { segment: 2, fromMember: 'p1', refPostId: 200, sourceRunId: 'r-ok-p1' }),
    makePost(202, c.caseId, 'reply', { stage: 'salon_blind', round: 1, text: 'retry blind p2' }, { segment: 2, fromMember: 'p2', refPostId: 200, sourceRunId: 'r-ok-p2' }),
    makePost(203, c.caseId, 'broadcast', { kind: 'salon_blind_broadcast' }, { segment: 2, refPostId: 200 }),
    makePost(210, c.caseId, 'reply', { stage: 'salon_turn', round: 2, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 2, fromMember: 'p1', sourceRunId: 'r-pub-p1' }),
    makePost(211, c.caseId, 'reply', { stage: 'salon_turn', round: 2, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 2, fromMember: 'p2', sourceRunId: 'r-pub-p2' }),
  ];
  const baseRuns = [
    { runId: 'r-fail-p1', memberId: 'p1', adapter: 'agy-acp', segment: 1, triggerPostId: 100, status: 'completed', hidden: true, blindPending: true, createdAt: '2026-12-25T00:01:00.000Z' },
    { runId: 'r-fail-p2', memberId: 'p2', adapter: 'codex-gpt', segment: 1, triggerPostId: 100, status: 'failed', hidden: true, blindPending: true, createdAt: '2026-12-25T00:01:10.000Z' },
    { runId: 'r-ok-p1', memberId: 'p1', adapter: 'agy-acp', segment: 2, triggerPostId: 200, status: 'completed', createdAt: '2026-12-25T00:02:00.000Z' },
    { runId: 'r-ok-p2', memberId: 'p2', adapter: 'codex-gpt', segment: 2, triggerPostId: 200, status: 'completed', createdAt: '2026-12-25T00:02:10.000Z' },
    { runId: 'r-pub-p1', memberId: 'p1', adapter: 'agy-acp', segment: 2, status: 'completed', createdAt: '2026-12-25T00:03:00.000Z' },
    { runId: 'r-pub-p2', memberId: 'p2', adapter: 'codex-gpt', segment: 2, status: 'completed', createdAt: '2026-12-25T00:03:10.000Z' },
  ];

  // 阶段 1.5：Q100 失败封存，Q200 重试广播后暂停（如 ask_human），尚无公开 salon_turn 帖：
  // 此时 blocked=false 且 currentQ=200 已公开，两席必须为 waiting 而绝不被历史 Q100 误标 blind_masked
  const pausedBeforePublicCase = makeCompactCase({
    template: 'salon',
    segment: 2,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 100 },
  });
  const pausedBeforePublic = deriveSalonConsensusMatrix(
    pausedBeforePublicCase,
    makeDetail(pausedBeforePublicCase, {
      config: { salonEnd: 'unanimous' },
      currentQ: 200,
      members: twoPeers,
      posts: basePosts.filter((p) => p.id <= 203),
      runs: baseRuns.filter((r) => !r.runId.startsWith('r-pub-')),
    }),
  );
  assert.ok(pausedBeforePublic);
  assert.equal(pausedBeforePublic.phase, 'salon_turn');
  assert.equal(pausedBeforePublic.consentedCount, 0);
  assert.deepEqual(
    pausedBeforePublic.rows.map((r) => [r.memberId, r.status]),
    [['p1', 'waiting'], ['p2', 'waiting']],
  );

  // 阶段 2：首轮失败重试广播后公开第 2 轮收敛 -> 真实 Store 仍保留旧卷 Q100 的 failed_incomplete，须正确显示 2/2（历史 Q100 不遮蔽、不泄漏）
  const retryCase = makeCompactCase({
    template: 'salon',
    segment: 2,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 100 },
  });
  const retryConverged = deriveSalonConsensusMatrix(retryCase, makeDetail(retryCase, { config: { salonEnd: 'unanimous' }, currentQ: 200, members: twoPeers, posts: basePosts, runs: baseRuns }));
  assert.ok(retryConverged);
  assert.equal(retryConverged.phase, 'salon_turn');
  assert.equal(retryConverged.currentRound, 2);
  assert.equal(retryConverged.consentedCount, 2);
  assert.deepEqual(
    retryConverged.rows.map((r) => [r.memberId, r.status, r.publicPostCount]),
    [['p1', 'consented', 1], ['p2', 'consented', 1]],
  );
  assert.equal(JSON.stringify(retryConverged).includes('SEALED_FAILED_BLIND_P1'), false);

  // 阶段 3：中段 resume next=review 发起 Q300 盲写失败（currentQ=300、blocked=false、state=failed_incomplete）-> 严禁复用旧票误报 2/2
  const midPosts = [
    ...basePosts,
    makePost(300, c.caseId, 'question', { kind: 'solicit', stage: 'salon_blind', independentReview: true }, { segment: 3, toMembers: ['p1', 'p2'] }),
    makePost(301, c.caseId, 'reply', { stage: 'salon_blind', text: 'SEALED_MID_Q300_P1', explicitComplete: true }, { segment: 3, fromMember: 'p1', refPostId: 300, sourceRunId: 'r-mid-p1', hidden: true, blindPending: true }),
  ];
  const midRuns = [
    ...baseRuns,
    { runId: 'r-mid-p1', memberId: 'p1', adapter: 'agy-acp', segment: 3, triggerPostId: 300, status: 'completed', hidden: true, blindPending: true, createdAt: '2026-12-25T00:04:00.000Z' },
    { runId: 'r-mid-p2', memberId: 'p2', adapter: 'codex-gpt', segment: 3, triggerPostId: 300, status: 'failed', hidden: true, blindPending: true, createdAt: '2026-12-25T00:04:10.000Z' },
  ];
  const midCase = makeCompactCase({ template: 'salon', segment: 3, blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 300 } });
  const midFailed = deriveSalonConsensusMatrix(midCase, makeDetail(midCase, { config: { salonEnd: 'unanimous' }, currentQ: 300, members: twoPeers, posts: midPosts, runs: midRuns }));
  assert.ok(midFailed);
  assert.equal(midFailed.phase, 'salon_blind');
  assert.equal(midFailed.roundLabel, '中段盲写（未公开）');
  assert.equal(midFailed.consentedCount, 0);
  assert.deepEqual(
    midFailed.rows.map((r) => [r.memberId, r.status]),
    [['p1', 'waiting'], ['p2', 'error']],
  );
  // 闭案或 blockingBlind.state === null 且无活跃 salon_blind 运行时，绝不从历史未广播集合重新推导活跃盲写提示
  const closedWithHistBlind = makeCompactCase({
    template: 'salon',
    state: 'closed',
    segment: 3,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
  });
  const closedMatrix = deriveSalonConsensusMatrix(
    closedWithHistBlind,
    makeDetail(closedWithHistBlind, {
      config: { salonEnd: 'unanimous' },
      currentQ: 300,
      members: twoPeers,
      posts: [
        makePost(300, c.caseId, 'question', { kind: 'solicit', stage: 'salon_blind', independentReview: true }, { segment: 3, toMembers: ['p1', 'p2'] }),
      ],
      runs: [
        { runId: 'r-old-blind', memberId: 'p1', adapter: 'agy-acp', segment: 3, triggerPostId: 300, status: 'completed' },
      ],
    }),
  );
  assert.ok(closedMatrix);
  assert.equal(closedMatrix.phase, 'salon_turn');
  assert.equal(closedMatrix.roundLabel, '已结案（无公开轮）');
  assert.equal(closedMatrix.rows.some((r) => r.status === 'waiting'), true);

  const nullStateActiveCase = makeCompactCase({
    template: 'salon',
    state: 'waiting',
    segment: 3,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
  });
  const nullStateMatrix = deriveSalonConsensusMatrix(
    nullStateActiveCase,
    makeDetail(nullStateActiveCase, {
      config: { salonEnd: 'unanimous' },
      currentQ: 300,
      members: twoPeers,
      posts: midPosts,
      runs: midRuns,
    }),
  );
  assert.ok(nullStateMatrix);
  assert.equal(nullStateMatrix.phase, 'salon_turn');

  // 阶段 4：再次重开 Q400 广播并公开第 3 轮收敛 -> 真实 Store 仍保留旧卷 Q300 的 failed_incomplete，须恢复 2/2 且 Q100/Q300 保持封存
  const recCase = makeCompactCase({
    template: 'salon',
    segment: 4,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 300 },
  });
  const recPosts = [
    ...midPosts,
    makePost(400, c.caseId, 'question', { kind: 'solicit', stage: 'salon_blind', independentReview: true }, { segment: 4, toMembers: ['p1', 'p2'] }),
    makePost(401, c.caseId, 'reply', { stage: 'salon_blind', text: 'q400 p1' }, { segment: 4, fromMember: 'p1', refPostId: 400, sourceRunId: 'r-q400-p1' }),
    makePost(402, c.caseId, 'reply', { stage: 'salon_blind', text: 'q400 p2' }, { segment: 4, fromMember: 'p2', refPostId: 400, sourceRunId: 'r-q400-p2' }),
    makePost(403, c.caseId, 'broadcast', { kind: 'salon_blind_broadcast' }, { segment: 4, refPostId: 400 }),
    makePost(410, c.caseId, 'reply', { stage: 'salon_turn', round: 3, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 4, fromMember: 'p1', sourceRunId: 'r-pub3-p1' }),
    makePost(411, c.caseId, 'reply', { stage: 'salon_turn', round: 3, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 4, fromMember: 'p2', sourceRunId: 'r-pub3-p2' }),
  ];
  const recRuns = [
    ...midRuns,
    { runId: 'r-q400-p1', memberId: 'p1', adapter: 'agy-acp', segment: 4, triggerPostId: 400, status: 'completed', createdAt: '2026-12-25T00:05:00.000Z' },
    { runId: 'r-q400-p2', memberId: 'p2', adapter: 'codex-gpt', segment: 4, triggerPostId: 400, status: 'completed', createdAt: '2026-12-25T00:05:10.000Z' },
    { runId: 'r-pub3-p1', memberId: 'p1', adapter: 'agy-acp', segment: 4, status: 'completed', createdAt: '2026-12-25T00:06:00.000Z' },
    { runId: 'r-pub3-p2', memberId: 'p2', adapter: 'codex-gpt', segment: 4, status: 'completed', createdAt: '2026-12-25T00:06:10.000Z' },
  ];
  const midRecovered = deriveSalonConsensusMatrix(recCase, makeDetail(recCase, { config: { salonEnd: 'unanimous' }, currentQ: 400, members: twoPeers, posts: recPosts, runs: recRuns }));
  assert.ok(midRecovered);
  assert.equal(midRecovered.phase, 'salon_turn');
  assert.equal(midRecovered.currentRound, 3);
  assert.equal(midRecovered.consentedCount, 2);
  assert.deepEqual(
    midRecovered.rows.map((r) => [r.memberId, r.status, r.publicPostCount]),
    [['p1', 'consented', 2], ['p2', 'consented', 2]],
  );
});
