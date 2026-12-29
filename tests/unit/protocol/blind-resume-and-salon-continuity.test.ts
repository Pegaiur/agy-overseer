// tests/unit/protocol/blind-resume-and-salon-continuity.test.ts — 盲写恢复三态、consult 延迟求助分类、圆桌连续性与 isEphemeralRun 回归

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildProtocolExitFact,
  compileCasePlan,
  decideConsultGather,
  decideSalonTurn,
  isEphemeralRun,
  resolveStepPlan,
  type ResolveStepPlanInput,
  type V6RoomConfig,
} from '@ovsr/protocol';

const BLIND_CONSULT_V6: V6RoomConfig = {
  version: 6, kind: 'room', policy: null, blind: true, nextInlineSlot: 3, rosterRevision: 1, removedMemberIds: [],
};
const SALON_V6: V6RoomConfig = {
  version: 6, kind: 'room', policy: 'round_robin', blind: false, nextInlineSlot: 4, rosterRevision: 1, removedMemberIds: [],
};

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

test('盲咨推进三态：in_flight / ready_to_publish 拦截，failed_incomplete 允许重审且不污染新公开 Q', () => {
  const plan = makeBlindConsultPlan();
  const faultExit = buildProtocolExitFact({
    class: 'fault',
    reason: 'partial_failure',
    anchor: { stage: 'consult', solicitPostId: 10 },
  });

  // 1) in_flight -> 拒绝并发重开
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: BLIND_CONSULT_V6,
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

  // 2) ready_to_publish -> 要求先 publish:true
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: BLIND_CONSULT_V6,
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

  // 3) failed_incomplete 命中当前未公开盲 Q + incompleteBlindSolicit -> 复用原盲 Q 补卷（reuse_blind_solicit）
  const retryBlind = resolveStepPlan({
    plan,
    v6Room: BLIND_CONSULT_V6,
    caseState: 'waiting',
    remainingRuns: 4,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 10,
    exitFact: faultExit,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    incompleteBlindSolicit: {
      solicitPostId: 10,
      stage: 'consult',
      requiredMembers: ['c1', 'c2'],
      repliedMembers: ['c1'],
      missingMembers: ['c2'],
      hasValidReply: true,
    },
    currentSolicitBlind: true,
    currentSolicitPublished: false,
  });
  assert.equal(retryBlind.kind, 'launch');
  if (retryBlind.kind === 'launch') {
    assert.equal(retryBlind.launchKind, 'reuse_blind_solicit');
    assert.equal(retryBlind.stage, 'consult');
    assert.deepEqual(retryBlind.targetMembers, ['c2']);
  }

  // 4) 历史 failed_incomplete（solicitPostId=10）不得污染新的非盲 Q（solicitPostId=20, currentSolicitBlind=false）
  const openStop = buildProtocolExitFact({
    class: 'interrupted',
    reason: 'manual_stop',
    anchor: { stage: 'consult', solicitPostId: 20 },
  });
  const openResume = resolveStepPlan({
    plan,
    v6Room: BLIND_CONSULT_V6,
    caseState: 'waiting',
    remainingRuns: 4,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 20,
    exitFact: openStop,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    currentSolicitBlind: false,
    currentSolicitPublished: false,
    targetMembers: ['c1'],
    lastRun: { runId: 'run-open', memberId: 'c1', access: 'read', stage: 'consult' },
  });
  assert.equal(openResume.kind, 'launch');
  if (openResume.kind === 'launch') {
    assert.equal(openResume.launchKind, 'continue');
    assert.equal(openResume.stage, 'consult');
    assert.deepEqual(openResume.targetMembers, ['c1']);
  }

  // 5) 显式 next='review' 重开盲咨（stage='consult', blind:true）
  const explicitConsultBlindReview = resolveStepPlan({
    plan,
    v6Room: BLIND_CONSULT_V6,
    caseState: 'waiting',
    remainingRuns: 4,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 10,
    next: 'review',
    exitFact: faultExit,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    currentSolicitBlind: true,
    currentSolicitPublished: false,
  });
  assert.equal(explicitConsultBlindReview.kind, 'launch');
  if (explicitConsultBlindReview.kind === 'launch') {
    assert.equal(explicitConsultBlindReview.launchKind, 'review');
    assert.equal(explicitConsultBlindReview.stage, 'consult');
    assert.equal(explicitConsultBlindReview.blind, true);
  }
});

test('人工 stop(interrupted) 携带自定义 reason 时绝不遮蔽推进路由', () => {
  const plan = makeBlindConsultPlan();
  const interruptedWithTrickyReason = buildProtocolExitFact({
    class: 'interrupted',
    reason: 'review_approved',
    anchor: { stage: 'consult', solicitPostId: 20 },
  });
  const resolved = resolveStepPlan({
    plan,
    v6Room: BLIND_CONSULT_V6,
    caseState: 'waiting',
    remainingRuns: 4,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 20,
    exitFact: interruptedWithTrickyReason,
    currentSolicitBlind: false,
    currentSolicitPublished: true,
    targetMembers: ['c2'],
    lastRun: { runId: 'r-1', memberId: 'c2', access: 'read', stage: 'consult' },
  });
  assert.equal(resolved.kind, 'launch');
  if (resolved.kind === 'launch') {
    assert.equal(resolved.launchKind, 'continue');
    assert.deepEqual(resolved.targetMembers, ['c2']);
  }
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
  const midBlind = resolveStepPlan({
    plan,
    v6Room: SALON_V6,
    caseState: 'waiting',
    remainingRuns: 6,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 0,
    next: 'review',
    exitFact: buildProtocolExitFact({ class: 'converged', reason: 'salon_continue', anchor: { stage: 'salon_turn' } }),
    salon: { currentRound: 2, maxSalonTurnRound: 2, lastMemberId: 'p1', lastSeatIndex: 0 },
  });
  assert.equal(midBlind.kind, 'launch');
  if (midBlind.kind === 'launch') {
    assert.equal(midBlind.launchKind, 'review');
    assert.equal(midBlind.stage, 'salon_blind');
    assert.deepEqual(midBlind.targetMembers, ['p1', 'p2']);
  }

  // 3) 中段盲写广播后（pendingBlindBroadcastPostId），切入 maxSalonTurnRound + 1 新公开轮
  const resumeAfterMidBlind = resolveStepPlan({
    plan,
    v6Room: SALON_V6,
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
  });
  assert.equal(resumeAfterMidBlind.kind, 'launch');
  if (resumeAfterMidBlind.kind === 'launch') {
    assert.equal(resumeAfterMidBlind.launchKind, 'salon_next_turn');
    assert.equal(resumeAfterMidBlind.round, 3);
    assert.equal(resumeAfterMidBlind.broadcastPostId, 35);
    assert.deepEqual(resumeAfterMidBlind.targetMembers, ['p1']);
  }

  // 4) 公开圆桌禁止 targetMembers 指定多名成员
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: SALON_V6,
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

  // 5) answer_human 在圆桌带 message 严格绑定原提问者，显式改派其他成员报错
  const askHumanInput: ResolveStepPlanInput = {
    plan,
    v6Room: SALON_V6,
    caseState: 'waiting',
    remainingRuns: 6,
    unresolvedRunIds: [],
    currentV: 0,
    currentQ: 0,
    message: '按方案 A 推进',
    exitFact: buildProtocolExitFact({
      class: 'needs_ruling',
      reason: 'ask_human',
      anchor: { stage: 'salon_turn', askerMemberIds: ['p2'] },
    }),
    salon: { currentRound: 1, lastMemberId: 'p2', lastSeatIndex: 1 },
  };
  const answerSame = resolveStepPlan(askHumanInput);
  assert.equal(answerSame.kind, 'launch');
  if (answerSame.kind === 'launch') {
    assert.equal(answerSame.launchKind, 'answer_human');
    assert.deepEqual(answerSame.targetMembers, ['p2']);
    assert.equal(answerSame.round, 1);
  }

  assert.throws(
    () => resolveStepPlan({ ...askHumanInput, targetMembers: ['p1'] }),
    (err: unknown) => (err as { reason?: string })?.reason === 'invalid_answer_human_target',
  );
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
