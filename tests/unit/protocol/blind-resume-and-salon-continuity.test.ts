// tests/unit/protocol/blind-resume-and-salon-continuity.test.ts — 盲写恢复三态、consult 延迟求助分类、圆桌连续性与 isEphemeralRun 回归

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProtocolExitFact,
  compileCasePlan,
  decideConsultGather,
  decideSalonTurn,
  isEphemeralRun,
  resolveResumePlan,
  type ResolveResumePlanInput,
} from '@ovsr/protocol';

function makeBlindConsultPlan() {
  return compileCasePlan({
    template: 'consult',
    brief: '盲审咨询三态回归',
    independentReview: true,
    members: [
      { id: 'c1', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
      { id: 'c2', role: 'advisor', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt' },
    ],
  });
}

function makeSalonPlanWithAdvisor() {
  return compileCasePlan({
    template: 'salon',
    brief: '圆桌连续性回归',
    startMode: 'sequential',
    maxRounds: 3,
    members: [
      { id: 'p1', role: 'peer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
      { id: 'p2', role: 'peer', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt' },
      { id: 'adv', role: 'advisor', access: 'read', workerId: 'hermes-expert', adapter: 'hermes-acp' },
    ],
  });
}

test('盲咨恢复三态：in_flight / ready_to_publish 拦截，failed_incomplete 允许重审且不污染新公开 Q', () => {
  const plan = makeBlindConsultPlan();
  const faultExit = buildProtocolExitFact({
    class: 'fault',
    reason: 'partial_failure',
    anchor: { stage: 'consult', solicitPostId: 10 },
  });

  // 1) in_flight -> 拒绝并发重开
  assert.throws(
    () =>
      resolveResumePlan({
        plan,
        caseState: 'waiting',
        remainingRuns: 4,
        unresolvedRunIds: [],
        currentV: 0,
        currentQ: 10,
        exitFact: faultExit,
        blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
        currentSolicitBlind: true,
        currentSolicitPublished: false,
      }),
    (err: unknown) => (err as { reason?: string })?.reason === 'blind_review_pending',
  );

  // 2) ready_to_publish -> 要求先 publish
  assert.throws(
    () =>
      resolveResumePlan({
        plan,
        caseState: 'waiting',
        remainingRuns: 4,
        unresolvedRunIds: [],
        currentV: 0,
        currentQ: 10,
        exitFact: faultExit,
        blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 10 },
        currentSolicitBlind: true,
        currentSolicitPublished: false,
      }),
    (err: unknown) => (err as { reason?: string })?.reason === 'blind_review_pending',
  );

  // 3) failed_incomplete 命中当前未公开盲 Q -> 自动重开盲咨（kind='review', stage='consult'）
  const retryBlind = resolveResumePlan({
    plan,
    caseState: 'waiting',
    remainingRuns: 4,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 10,
    exitFact: faultExit,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    currentSolicitBlind: true,
    currentSolicitPublished: false,
  });
  assert.equal(retryBlind.kind, 'review');
  assert.equal(retryBlind.stage, 'consult');
  assert.deepEqual(retryBlind.targetMembers, ['c1', 'c2']);

  // 4) 历史 failed_incomplete（solicitPostId=10）不得污染新的非盲 Q（solicitPostId=20, currentSolicitBlind=false）
  const openPause = buildProtocolExitFact({
    class: 'interrupted',
    reason: 'paused',
    anchor: { stage: 'consult', solicitPostId: 20 },
  });
  const openResume = resolveResumePlan({
    plan,
    caseState: 'waiting',
    remainingRuns: 4,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 20,
    exitFact: openPause,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    currentSolicitBlind: false,
    currentSolicitPublished: false,
    lastRun: { runId: 'run-open', memberId: 'c1', access: 'read', stage: 'consult' },
  });
  assert.equal(openResume.kind, 'retry');
  assert.equal(openResume.stage, 'consult');
  assert.deepEqual(openResume.targetMembers, ['c1']);

  // 5) 显式 next='continue' 在当前未公开失败盲咨上同样走 resolveBlindConsultRecovery 重开盲咨（stage='consult'）
  const explicitConsultBlindContinue = resolveResumePlan({
    plan,
    caseState: 'waiting',
    remainingRuns: 4,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 10,
    next: 'continue',
    exitFact: faultExit,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    currentSolicitBlind: true,
    currentSolicitPublished: false,
  });
  assert.equal(explicitConsultBlindContinue.kind, 'review');
  assert.equal(explicitConsultBlindContinue.stage, 'consult');
});

test('人工 pause(interrupted) 携带自定义 reason 时绝不遮蔽恢复路由', () => {
  const plan = makeBlindConsultPlan();
  const pausedWithTrickyReason = buildProtocolExitFact({
    class: 'interrupted',
    reason: 'review_approved',
    anchor: { stage: 'consult', solicitPostId: 20 },
  });
  const resolved = resolveResumePlan({
    plan,
    caseState: 'waiting',
    remainingRuns: 4,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 20,
    exitFact: pausedWithTrickyReason,
    currentSolicitBlind: false,
    currentSolicitPublished: true,
    lastRun: { runId: 'r-1', memberId: 'c2', access: 'read', stage: 'consult' },
  });
  assert.equal(resolved.kind, 'retry');
  assert.deepEqual(resolved.targetMembers, ['c2']);
});

test('decideConsultGather 延迟 peerActionFailures 正确区分 needs_ruling 与 fault', () => {
  const replies = [
    {
      memberId: 'c1',
      postId: 1,
      parsedAction: { ok: true as const, implicit: true, action: { action: 'complete' as const } },
    },
  ];
  for (const rulingReason of ['ask_human', 'budget_exhausted', 'invalid_action', 'action_parse_incomplete']) {
    const res = decideConsultGather({ replies, peerActionFailures: [rulingReason], solicitPostId: 5 });
    assert.equal(res.exitFact.class, 'needs_ruling', `reason=${rulingReason} 应为 needs_ruling`);
    assert.equal(res.exitFact.reason, rulingReason);
  }
  const faultRes = decideConsultGather({ replies, peerActionFailures: ['peer_ask_incomplete'], solicitPostId: 5 });
  assert.equal(faultRes.exitFact.class, 'fault');
  assert.equal(faultRes.exitFact.reason, 'peer_ask_incomplete');
});

test('Salon 连续性：顾问席保留 lastSeatIndex 游标、中段盲写切新公开轮、禁多目标与 answer_human 禁消费旧 hold', () => {
  const plan = makeSalonPlanWithAdvisor();

  // 1) 顾问席发言时保留上一次参与席索引（p1=0 -> 顾问发言 -> 下席为 p2，不重置回 p1）
  const afterAdvisor = decideSalonTurn({
    plan,
    stage: 'salon_turn',
    currentRound: 1,
    currentMemberId: 'adv',
    lastSeatIndex: 0,
    parsedAction: { ok: true, implicit: true, action: { action: 'complete' } },
    historyInRound: [],
  });
  assert.equal(afterAdvisor.kind, 'next_turn');
  if (afterAdvisor.kind === 'next_turn') {
    assert.equal(afterAdvisor.nextMemberId, 'p2');
    assert.equal(afterAdvisor.nextRound, 1);
  }

  // 2) 中段显式 next='review' 启动 salon_blind 且默认仅目标参与席（participants）
  const midBlind = resolveResumePlan({
    plan,
    caseState: 'waiting',
    remainingRuns: 6,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 0,
    next: 'review',
    exitFact: buildProtocolExitFact({ class: 'converged', reason: 'salon_continue', anchor: { stage: 'salon_turn' } }),
    salon: { currentRound: 2, maxSalonTurnRound: 2, lastMemberId: 'p1', lastSeatIndex: 0 },
  });
  assert.equal(midBlind.kind, 'review');
  assert.equal(midBlind.stage, 'salon_blind');
  assert.deepEqual(midBlind.targetMembers, ['p1', 'p2']);

  // 3) 中段盲写广播后（pendingBlindBroadcastPostId），切入 maxSalonTurnRound + 1 新公开轮，且不沿用盲写前旧 hold
  const resumeAfterMidBlind = resolveResumePlan({
    plan,
    caseState: 'waiting',
    remainingRuns: 6,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 30,
    exitFact: buildProtocolExitFact({
      class: 'needs_ruling',
      reason: 'salon_turn_ready',
      anchor: { stage: 'salon_turn' },
    }),
    salon: {
      currentRound: 2,
      maxSalonTurnRound: 2,
      lastMemberId: 'p1',
      lastSeatIndex: 0,
      pendingBlindBroadcastPostId: 35,
    },
    pendingReturnHold: { askPostId: 12, askerMemberId: 'p1', stage: 'salon_turn', access: 'read', round: 2 },
  });
  assert.equal(resumeAfterMidBlind.kind, 'salon_next_turn');
  assert.equal(resumeAfterMidBlind.round, 3);
  assert.equal(resumeAfterMidBlind.broadcastPostId, 35);
  assert.equal(resumeAfterMidBlind.consumeReturnHoldAskPostId, undefined);
  assert.deepEqual(resumeAfterMidBlind.targetMembers, ['p1']);

  // 4) 公开圆桌禁止 targetMembers 指定多名成员
  assert.throws(
    () =>
      resolveResumePlan({
        plan,
        caseState: 'waiting',
        remainingRuns: 6,
        unresolvedRunIds: [],
        currentV: 0,
        currentQ: 0,
        next: 'continue',
        targetMembers: ['p1', 'p2'],
        exitFact: buildProtocolExitFact({ class: 'converged', reason: 'salon_continue', anchor: { stage: 'salon_turn' } }),
        salon: { currentRound: 1, lastMemberId: 'p1', lastSeatIndex: 0 },
      }),
    (err: unknown) => (err as { reason?: string })?.reason === 'salon_single_target_only',
  );

  // 5) answer_human 在圆桌不消费旧 returnHold，且显式回绕至前席时推进 round + 1
  const askHumanInput: ResolveResumePlanInput = {
    plan,
    caseState: 'waiting',
    remainingRuns: 6,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 0,
    exitFact: buildProtocolExitFact({
      class: 'needs_ruling',
      reason: 'ask_human',
      anchor: { stage: 'salon_turn', askerMemberIds: ['p2'] },
    }),
    salon: { currentRound: 1, lastMemberId: 'p2', lastSeatIndex: 1 },
    pendingReturnHold: { askPostId: 18, askerMemberId: 'p2', stage: 'salon_turn', access: 'read', round: 1 },
  };
  const answerSame = resolveResumePlan(askHumanInput);
  assert.equal(answerSame.kind, 'answer_human');
  assert.equal(answerSame.consumeReturnHoldAskPostId, undefined);
  assert.deepEqual(answerSame.targetMembers, ['p2']);
  assert.equal(answerSame.round, 1);

  const answerWrap = resolveResumePlan({ ...askHumanInput, targetMembers: ['p1'] });
  assert.equal(answerWrap.kind, 'answer_human');
  assert.deepEqual(answerWrap.targetMembers, ['p1']);
  assert.equal(answerWrap.round, 2);
});

test('isEphemeralRun 对非 codex-gpt 驱动恒返回 false，防止 AGY/Hermes 隔离轮误标临时轮', () => {
  assert.equal(
    isEphemeralRun({ adapter: 'agy-acp', binding: { sessionMode: 'ephemeral', ephemeral: true } }),
    false,
  );
  assert.equal(
    isEphemeralRun({ adapter: 'hermes-acp', input: { ephemeral: true } }),
    false,
  );
  assert.equal(
    isEphemeralRun({ adapter: 'codex-gpt', binding: { sessionMode: 'ephemeral' } }),
    true,
  );
  assert.equal(
    isEphemeralRun({ adapter: 'codex-gpt', binding: { ephemeral: false }, input: { ephemeral: true } }),
    false,
  );
});
