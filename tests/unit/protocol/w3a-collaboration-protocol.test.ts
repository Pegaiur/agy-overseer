// tests/unit/protocol/w3a-collaboration-protocol.test.ts — Wave 3A 协作协议纯决策内核全量单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  OVSR_ACTION_MAX_JSON_BYTES,
  PROTOCOL_EXIT_ANCHOR_KEYS,
  PROTOCOL_EXIT_FACT_KEYS,
  PROTOCOL_VERSION,
  buildProtocolExitEnvelope,
  buildProtocolExitFact,
  compileCasePlan,
  computeProtocolSuggestedActions,
  computeReworkCycleStats,
  createOvsrActionScanner,
  decideConsultGather,
  decideReviewGather,
  decideReworkSettlement,
  decideSalonTurn,
  inheritTurnContext,
  normalizeLegacyProtocolReason,
  normalizeTurnContext,
  parseOvsrAction,
  projectWaitCompactExit,
  resolveStepPlan,
  utf8ByteLength,
  type CompiledCasePlan,
  type V6RoomConfig,
} from '@ovsr/protocol';

const VERIFY_LOOP_V6: V6RoomConfig = {
  version: 6, kind: 'room', policy: 'verify_loop', blind: true, nextInlineSlot: 5, rosterRevision: 1, removedMemberIds: [],
};

function makeReviewLoopPlan(overrides?: { maxRuns?: number; maxReworks?: number }): CompiledCasePlan {
  return compileCasePlan({
    template: 'review_loop',
    protocolVersion: PROTOCOL_VERSION,
    brief: '实现并盲审 Wave 3A 协议层',
    maxRuns: overrides?.maxRuns ?? 12,
    maxReworks: overrides?.maxReworks ?? 2,
    members: [
      { id: 'author', role: 'author', workerId: 'agy-acp' },
      { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
      { id: 'rev2', role: 'reviewer', workerId: 'hermes-acp' },
      { id: 'adv1', role: 'advisor', workerId: 'agy-acp' },
    ],
  });
}

function makeSalonPlan(overrides?: {
  salonEnd?: 'unanimous' | 'explicit';
  maxRounds?: number | null;
  startMode?: 'blind_parallel' | 'sequential';
  protocolVersion?: number | null;
}): CompiledCasePlan {
  return compileCasePlan({
    template: 'salon',
    protocolVersion: overrides?.protocolVersion === undefined ? PROTOCOL_VERSION : overrides.protocolVersion,
    brief: '三席架构圆桌沙龙',
    ...(overrides?.salonEnd ? { salonEnd: overrides.salonEnd } : {}),
    ...(overrides?.maxRounds !== undefined ? { maxRounds: overrides.maxRounds } : {}),
    ...(overrides?.startMode ? { startMode: overrides.startMode } : {}),
    members: [
      { id: 'p1', role: 'peer', workerId: 'agy-acp' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
      { id: 'obs', role: 'advisor', workerId: 'hermes-acp' },
    ],
  });
}

test('CasePlan 4 模板编译：默认席位、忽略大小写判重、严分区、salon 顾问剔除与 canAsk 校验', () => {
  assert.equal(PROTOCOL_VERSION, 1);

  // 1. single / consult / review_loop / salon 默认值与角色分区
  const single = compileCasePlan({
    template: 'single',
    protocolVersion: 1,
    brief: '单任务',
    members: [{ profile: 'agy-acp' }],
  });
  assert.equal(single.maxRuns, 1);
  assert.equal(single.peerMode, 'end_turn');
  assert.equal(single.members[0]!.id, 'm1');
  assert.equal(single.members[0]!.role, 'worker');
  assert.equal(single.members[0]!.access, 'read');

  const consult = compileCasePlan({
    template: 'consult',
    protocolVersion: 1,
    brief: '并行会诊',
    members: [{ workerId: 'agy-acp' }, { profile: 'codex-gpt' }],
  });
  assert.equal(consult.maxRuns, 8);
  assert.equal(consult.startMode, 'blind_parallel');
  assert.equal(consult.independentReview, false);
  assert.deepEqual(consult.memberIds, ['m1', 'm2']);

  const rl = makeReviewLoopPlan();
  assert.equal(rl.independentReview, true);
  assert.deepEqual(rl.producers, ['author']);
  assert.deepEqual(rl.reviewers, ['rev1', 'rev2']);
  assert.deepEqual(rl.advisors, ['adv1']);
  assert.equal(rl.leadMemberId, 'author');

  // 2. salon 默认 unanimous（v0 默认 explicit），advisor/read 剔除轮转计票席，全员顾问则全员参与
  const salonV1 = makeSalonPlan();
  assert.equal(salonV1.salonEnd, 'unanimous');
  assert.deepEqual(salonV1.participants, ['p1', 'p2']);
  assert.deepEqual(salonV1.advisors, ['obs']);
  assert.deepEqual(salonV1.members[0]!.canAsk, ['p2', 'obs']);

  const salonV0 = makeSalonPlan({ protocolVersion: null });
  assert.equal(salonV0.protocolVersion, 0);
  assert.equal(salonV0.salonEnd, 'explicit');

  const allAdvisorSalon = compileCasePlan({
    template: 'salon',
    protocolVersion: 1,
    brief: '全员顾问',
    members: [
      { id: 'a1', role: 'advisor', workerId: 'agy-acp' },
      { id: 'a2', role: 'advisor', workerId: 'codex-gpt' },
    ],
  });
  assert.deepEqual(allAdvisorSalon.participants, ['a1', 'a2']);

  // 3. 负向校验：忽略大小写判重、profile/workerId 冲突、review_loop 冲突/缺席、canAsk 自身/未知、salonEnd 越界
  assert.throws(
    () =>
      compileCasePlan({
        template: 'consult',
        protocolVersion: 1,
        brief: 'dup',
        members: [
          { id: 'Alice', workerId: 'agy-acp' },
          { id: 'alice', workerId: 'codex-gpt' },
        ],
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'duplicate_member_id',
  );
  assert.throws(
    () =>
      compileCasePlan({
        template: 'single',
        protocolVersion: 1,
        brief: 'mismatch',
        members: [{ profile: 'agy-acp', workerId: 'codex-gpt' }],
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'profile_worker_mismatch',
  );
  assert.throws(
    () =>
      compileCasePlan({
        template: 'review_loop',
        protocolVersion: 1,
        brief: 'conflict',
        members: [
          { id: 'a', role: 'author', access: 'read', workerId: 'agy-acp' },
          { id: 'r', role: 'reviewer', workerId: 'codex-gpt' },
        ],
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'role_conflict',
  );
  assert.throws(
    () =>
      compileCasePlan({
        template: 'review_loop',
        protocolVersion: 1,
        brief: 'no reviewer',
        members: [
          { id: 'a', role: 'author', workerId: 'agy-acp' },
          { id: 'adv', role: 'advisor', workerId: 'codex-gpt' },
        ],
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'reviewers_missing',
  );
  assert.throws(
    () =>
      compileCasePlan({
        template: 'consult',
        protocolVersion: 1,
        brief: 'self ask',
        members: [
          { id: 'm1', workerId: 'agy-acp', canAsk: ['m1'] },
          { id: 'm2', workerId: 'codex-gpt' },
        ],
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'canAsk_self_forbidden',
  );
  assert.throws(
    () =>
      compileCasePlan({
        template: 'consult',
        protocolVersion: 1,
        brief: 'bad salonEnd',
        salonEnd: 'unanimous',
        members: [{ workerId: 'agy-acp' }],
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'salon_end_only_for_salon',
  );
});

test('TurnContext 封闭键、ask_return 严格继承父 (stage, cycle) 与逻辑返工周期不重复计费', () => {
  // 禁止未知键与 0 占位哨兵
  assert.throws(
    () => normalizeTurnContext({ stage: 'review', deliveryPostId: 0 }),
    (e: unknown) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
  );
  assert.throws(
    () => normalizeTurnContext({ stage: 'review', extraLeak: true }),
    (e: unknown) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT,
  );

  // ask_return 严格继承父 (stage, cycle)，冲突报 INVALID_INPUT
  const parent = normalizeTurnContext({ stage: 'rework', cycle: 2, deliveryPostId: 10 });
  const returned = inheritTurnContext(parent, { via: 'ask_return', originRunId: 'r-1' });
  assert.equal(returned.stage, 'rework');
  assert.equal(returned.cycle, 2);
  assert.equal(returned.deliveryPostId, 10);

  assert.throws(
    () => inheritTurnContext(parent, { via: 'ask_return', stage: 'implement' }),
    (e: unknown) => e instanceof ContractError && e.reason === 'turn_context_inheritance_conflict',
  );
  assert.throws(
    () => inheritTurnContext(parent, { via: 'ask_return', cycle: 3 }),
    (e: unknown) => e instanceof ContractError && e.reason === 'turn_context_inheritance_conflict',
  );

  // 父无 cycle 时，ask_return 不允许强塞 cycle
  const noCycleParent = normalizeTurnContext({ stage: 'consult' });
  assert.throws(
    () => inheritTurnContext(noCycleParent, { via: 'ask_return', cycle: 1 }),
    (e: unknown) => e instanceof ContractError && e.reason === 'turn_context_inheritance_conflict',
  );
  // ask_reply 豁免继承约束
  const replyCtx = inheritTurnContext(parent, { via: 'ask_reply', stage: 'consult' });
  assert.equal(replyCtx.stage, 'consult');
  assert.equal(replyCtx.via, 'ask_reply');

  // 逻辑返工周期：同 cycle 的返航/重试绝不重复消耗 maxReworks，ask_reply 不计入，历史缺 cycle 单独累加
  const stats = computeReworkCycleStats([
    { turnContext: { stage: 'rework', cycle: 1 } },
    { turnContext: { stage: 'rework', via: 'ask_return', cycle: 1 } },
    { turnContext: { stage: 'rework', via: 'ask_reply', cycle: 99 } },
    { turnContext: { stage: 'rework', cycle: 2 } },
    { phase: 'rework', purpose: 'rework' }, // 历史无 cycle
  ]);
  assert.deepEqual(stats.distinctCycles, [1, 2]);
  assert.equal(stats.legacyMissingCycleCount, 1);
  assert.equal(stats.reworksUsed, 3);
  assert.equal(stats.nextCycle, 3);
});

test('ovsr-action 围栏解析、流式分块扫描、截断禁猜裁决与阶段 outcome 区分校验', () => {
  assert.equal(utf8ByteLength('hello中文😀'), 5 + 6 + 4);

  // 反引号与波浪号围栏、块后仅允许空白
  const okTilde = parseOvsrAction(
    '已完成全部审查。\n\n~~~ovsr-action\n{"action":"complete","outcome":"approve"}\n~~~\n   \n',
    { turnContext: { stage: 'review' } },
  );
  assert.equal(okTilde.ok, true);
  assert.equal(okTilde.implicit, false);
  assert.deepEqual(okTilde.action, { action: 'complete', outcome: 'approve' });

  // 流式跨行分块扫描
  const scanner = createOvsrActionScanner();
  scanner.push('前文内容\n``');
  scanner.push('`ovsr-action\n{"action":"ask_peer","to":["r1","r2","r1"],"question":"请核对"');
  scanner.push('}\n```\n');
  const streamed = scanner.finish({ completeConfirmed: true });
  assert.equal(streamed.ok, true);
  assert.deepEqual(streamed.action, { action: 'ask_peer', to: ['r1', 'r2'], question: '请核对' });

  // 截断或无法确认完整报告 -> action_parse_incomplete（严禁猜裁决）
  const trunc = parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"approve"}\n```', {
    truncated: true,
    turnContext: { stage: 'review' },
  });
  assert.equal(trunc.ok, false);
  assert.equal(trunc.errorCode, 'action_parse_incomplete');
  assert.equal(trunc.errorReason, 'action_parse_incomplete');

  // 非末尾、重复块、未闭合、超 8192B
  assert.equal(
    parseOvsrAction('```ovsr-action\n{"action":"complete"}\n```\n后续多余文字').errorCode,
    'trailing_content_after_action',
  );
  assert.equal(
    parseOvsrAction(
      '```ovsr-action\n{"action":"complete"}\n```\n```ovsr-action\n{"action":"complete"}\n```',
    ).errorCode,
    'duplicate_action',
  );
  assert.equal(
    parseOvsrAction('```ovsr-action\n{"action":"complete"}').errorCode,
    'unclosed_action_fence',
  );
  const bigMsg = 'a'.repeat(OVSR_ACTION_MAX_JSON_BYTES + 10);
  assert.equal(
    parseOvsrAction(`\`\`\`ovsr-action\n{"action":"complete","message":"${bigMsg}"}\n\`\`\``).errorCode,
    'action_too_large',
  );

  // review / rework 区分漏写与非法 outcome；implement 带 outcome 判 invalid_action；ask_reply 豁免
  assert.equal(
    parseOvsrAction('```ovsr-action\n{"action":"complete"}\n```', {
      turnContext: { stage: 'review' },
    }).errorCode,
    'missing_outcome',
  );
  assert.equal(
    parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"lgtm"}\n```', {
      turnContext: { stage: 'review' },
    }).errorCode,
    'invalid_outcome',
  );
  assert.equal(
    parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"changed"}\n```', {
      turnContext: { stage: 'implement' },
    }).errorCode,
    'unexpected_outcome',
  );
  assert.equal(
    parseOvsrAction('```ovsr-action\n{"action":"complete"}\n```', {
      turnContext: { stage: 'review', via: 'ask_reply' },
    }).ok,
    true,
  );
});

test('Review 5 级固定仲裁、1+reviewers 配对预算与 ReviewBasis.unavailable 降级', () => {
  const plan = makeReviewLoopPlan({ maxRuns: 10, maxReworks: 2 });

  // Level 1: action_parse_incomplete 优先于 invalid_action / ask_human / changes_requested
  const l1 = decideReviewGather({
    plan,
    cycle: 0,
    reworksUsed: 0,
    remainingRuns: 8,
    replies: [
      { memberId: 'rev1', parsedAction: parseOvsrAction('```ovsr-action\n{bad}\n```') },
      { memberId: 'rev2', parsedAction: parseOvsrAction(null) },
    ],
  });
  assert.equal(l1.kind, 'wait');
  assert.equal(l1.exitFact.reason, 'action_parse_incomplete');

  // Level 2: ask_human 优先于 review_unverified / changes_requested
  const l2 = decideReviewGather({
    plan,
    cycle: 0,
    reworksUsed: 0,
    remainingRuns: 8,
    replies: [
      {
        memberId: 'rev1',
        postId: 21,
        parsedAction: parseOvsrAction('```ovsr-action\n{"action":"ask_human","question":"需要确认接口?"}\n```'),
      },
      {
        memberId: 'rev2',
        postId: 22,
        parsedAction: parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```', {
          turnContext: { stage: 'review' },
        }),
      },
    ],
  });
  assert.equal(l2.kind, 'wait');
  assert.equal(l2.exitFact.reason, 'ask_human');
  assert.deepEqual(l2.exitFact.anchor.questionPostIds, [21]);
  assert.deepEqual(l2.exitFact.anchor.askerMemberIds, ['rev1']);

  // Level 3: 缺/非法/unverified 落 review_unverified
  const l3 = decideReviewGather({
    plan,
    cycle: 0,
    reworksUsed: 0,
    remainingRuns: 8,
    replies: [
      {
        memberId: 'rev1',
        parsedAction: parseOvsrAction('```ovsr-action\n{"action":"complete"}\n```', {
          turnContext: { stage: 'review' },
        }),
      },
      {
        memberId: 'rev2',
        parsedAction: parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"approve"}\n```', {
          turnContext: { stage: 'review' },
        }),
      },
    ],
  });
  assert.equal(l3.kind, 'wait');
  assert.equal(l3.exitFact.reason, 'review_unverified');

  // Level 4: changes_requested 先检 maxReworks 再检 1 + reviewers.length (1+2=3) 配对预算
  const crReplies = [
    {
      memberId: 'rev1',
      parsedAction: parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n```', {
        turnContext: { stage: 'review' },
      }),
    },
  ];
  const maxRew = decideReviewGather({ plan, cycle: 2, reworksUsed: 2, remainingRuns: 10, replies: crReplies });
  assert.equal(maxRew.kind, 'wait');
  assert.equal(maxRew.exitFact.reason, 'max_reworks_reached');

  // 即使定向重审仅 1 席，配对预算仍按完整 reviewers.length (1+2=3) 计算
  const lowBudget = decideReviewGather({ plan, cycle: 0, reworksUsed: 0, remainingRuns: 2, replies: crReplies });
  assert.equal(lowBudget.kind, 'wait');
  assert.equal(lowBudget.exitFact.reason, 'budget_exhausted');

  const okRework = decideReviewGather({ plan, cycle: 0, reworksUsed: 0, remainingRuns: 3, replies: crReplies });
  assert.equal(okRework.kind, 'rework');
  assert.equal(okRework.producerId, 'author');
  assert.equal(okRework.requiredPairedRuns, 3);

  // Level 5: 全员显式 approve；ReviewBasis.unavailable 降级 review_unverified
  const approveReplies = [
    {
      memberId: 'rev1',
      parsedAction: parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"approve"}\n```', {
        turnContext: { stage: 'review' },
      }),
    },
    {
      memberId: 'rev2',
      parsedAction: parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"approve"}\n```', {
        turnContext: { stage: 'review' },
      }),
    },
  ];
  const approved = decideReviewGather({
    plan,
    cycle: 0,
    reworksUsed: 0,
    remainingRuns: 5,
    reviewBasis: { kind: 'live' },
    replies: approveReplies,
  });
  assert.equal(approved.kind, 'wait');
  assert.equal(approved.exitFact.class, 'converged');
  assert.equal(approved.exitFact.reason, 'review_approved');

  const unavail = decideReviewGather({
    plan,
    cycle: 0,
    reworksUsed: 0,
    remainingRuns: 5,
    reviewBasis: { kind: 'unavailable', reason: 'git_corrupt' },
    replies: approveReplies,
  });
  assert.equal(unavail.kind, 'wait');
  assert.equal(unavail.exitFact.class, 'needs_ruling');
  assert.equal(unavail.exitFact.reason, 'review_unverified');

  // Consult 齐卷正常落 consult_gathered
  const consultRes = decideConsultGather({
    replies: [{ memberId: 'm1', parsedAction: parseOvsrAction('结论如下') }],
    solicitPostId: 5,
    broadcastPostId: 9,
  });
  assert.equal(consultRes.exitFact.class, 'converged');
  assert.equal(consultRes.exitFact.reason, 'consult_gathered');
});

test('返工证据三态结算（live/frozen/unavailable）与 Salon 一致性收敛/跨段票恢复', () => {
  const implicitRework = parseOvsrAction('已修复', { turnContext: { stage: 'rework' } });
  const explicitChanged = parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"changed"}\n```', {
    turnContext: { stage: 'rework' },
  });
  const explicitDisputed = parseOvsrAction('```ovsr-action\n{"action":"complete","outcome":"disputed"}\n```', {
    turnContext: { stage: 'rework' },
  });

  // live 须显式 changed，否则 rework_outcome_missing
  const liveMiss = decideReworkSettlement({
    runId: 'r1', memberId: 'author', runStatus: 'completed', parsedAction: implicitRework,
    reviewBasis: { kind: 'live' }, cycle: 1,
  });
  assert.equal(liveMiss.kind, 'wait');
  assert.equal(liveMiss.exitFact.reason, 'rework_outcome_missing');

  // frozen 有真实变更容忍隐式 changed
  const frozenImplicit = decideReworkSettlement({
    runId: 'r2', memberId: 'author', runStatus: 'completed', parsedAction: implicitRework,
    reviewBasis: { kind: 'frozen', filesPath: 'f', diffPath: 'd', hasChanges: true, changedCount: 1, addedCount: 0, deletedCount: 0 },
    cycle: 1,
  });
  assert.equal(frozenImplicit.kind, 'trigger_review');
  assert.equal(frozenImplicit.implicitOutcome, true);

  // frozen 零变更或同前版即使声明 changed 也落 rework_no_change
  const frozenNoChange = decideReworkSettlement({
    runId: 'r3', memberId: 'author', runStatus: 'completed', parsedAction: explicitChanged,
    reviewBasis: { kind: 'frozen', filesPath: 'f', diffPath: 'd', hasChanges: true, changedCount: 1, addedCount: 0, deletedCount: 0 },
    sameAsPreviousDelivery: true,
    cycle: 1,
  });
  assert.equal(frozenNoChange.kind, 'wait');
  assert.equal(frozenNoChange.exitFact.reason, 'rework_no_change');

  // 显式 disputed 优先于 frozen 有变更；unavailable 落 review_unverified
  const disputed = decideReworkSettlement({
    runId: 'r4', memberId: 'author', runStatus: 'completed', parsedAction: explicitDisputed,
    reviewBasis: { kind: 'frozen', filesPath: 'f', diffPath: 'd', hasChanges: true, changedCount: 2, addedCount: 0, deletedCount: 0 },
    cycle: 1,
  });
  assert.equal(disputed.kind, 'wait');
  assert.equal(disputed.exitFact.reason, 'rework_disputed');

  const unavailRework = decideReworkSettlement({
    runId: 'r5', memberId: 'author', runStatus: 'completed', parsedAction: explicitChanged,
    reviewBasis: { kind: 'unavailable', reason: 'diff_truncated' },
    cycle: 1,
  });
  assert.equal(unavailRework.kind, 'wait');
  assert.equal(unavailRework.exitFact.reason, 'review_unverified');

  // Salon 收敛：blind_parallel 首轮不收敛 -> 公开第 2 轮
  const salon = makeSalonPlan({ salonEnd: 'unanimous', maxRounds: 2 });
  const afterBlind = decideSalonTurn({ plan: salon, stage: 'salon_blind', currentRound: 1 });
  assert.equal(afterBlind.kind, 'next_turn');
  assert.equal(afterBlind.nextRound, 2);
  assert.equal(afterBlind.nextMemberId, 'p1');

  // unanimous 跨段恢复 p1 显式票（排除 ask_reply），p2 显式 complete -> salon_converged
  const converged = decideSalonTurn({
    plan: salon,
    stage: 'salon_turn',
    currentRound: 2,
    currentMemberId: 'p2',
    parsedAction: parseOvsrAction('```ovsr-action\n{"action":"complete"}\n```'),
    historyInRound: [
      { memberId: 'p1', stage: 'salon_turn', round: 2, explicitComplete: true },
      { memberId: 'p1', stage: 'salon_turn', via: 'ask_reply', round: 2, explicitComplete: false },
    ],
  });
  assert.equal(converged.kind, 'wait');
  assert.equal(converged.exitFact.class, 'converged');
  assert.equal(converged.exitFact.reason, 'salon_converged');

  // 隐式完成清票并回绕超 maxRounds=2 -> max_rounds_reached
  const wrapped = decideSalonTurn({
    plan: salon,
    stage: 'salon_turn',
    currentRound: 2,
    currentMemberId: 'p2',
    parsedAction: parseOvsrAction('继续讨论'),
    historyInRound: [{ memberId: 'p1', stage: 'salon_turn', round: 2, explicitComplete: true }],
  });
  assert.equal(wrapped.kind, 'wait');
  assert.equal(wrapped.exitFact.reason, 'max_rounds_reached');
});

test('ExitFact 严格白名单剥离、suggestedActions 精确表与 legacy-compat 保守投影', () => {
  const fact = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'rework_disputed',
    anchor: {
      stage: 'rework',
      cycle: 1,
      sourceRunId: 'r-1',
      deliveryPostId: 12,
      questionPostIds: [30, 30],
      askerMemberIds: ['rev1', 'rev1'],
      ...({ round: 2, via: 'ask_return', preview: 'leak', path: 'C:/leak' } as Record<string, unknown>),
    },
  });
  assert.deepEqual(Object.keys(fact).sort(), [...PROTOCOL_EXIT_FACT_KEYS].sort());
  for (const k of Object.keys(fact.anchor)) {
    assert.ok((PROTOCOL_EXIT_ANCHOR_KEYS as readonly string[]).includes(k));
  }
  assert.equal('round' in fact.anchor, false);
  assert.equal('via' in fact.anchor, false);

  const envNoUnknown = buildProtocolExitEnvelope({ fact, segment: 2, revision: 5, activeRunCount: 0 });
  assert.deepEqual(envNoUnknown.suggestedActions, ['step:rework', 'step:review', 'close']);

  const envWithUnknown = buildProtocolExitEnvelope({
    fact,
    segment: 2,
    revision: 5,
    activeRunCount: 0,
    unresolvedRunIds: ['run-u1'],
  });
  assert.deepEqual(envWithUnknown.suggestedActions, ['release', 'step:rework', 'step:review']);
  assert.deepEqual(Object.keys(projectWaitCompactExit(envWithUnknown)).sort(), [
    'anchor', 'class', 'reason', 'suggestedActions',
  ]);

  // blind_review_pending ready vs not ready
  const blindFact = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'blind_review_pending',
    anchor: { stage: 'review', solicitPostId: 9 },
  });
  assert.deepEqual(
    computeProtocolSuggestedActions({ exit: blindFact, blindReadyToPublish: true }),
    ['step:publish', 'close'],
  );
  assert.deepEqual(
    computeProtocolSuggestedActions({ exit: blindFact, blindReadyToPublish: false }),
    ['step', 'close'],
  );

  // legacy-compat 保守追认
  const legacyUnverified = normalizeLegacyProtocolReason({
    reason: 'review_completed',
    stage: 'review',
    allReviewersExplicitlyApproved: false,
    broadcastPostId: 10,
  });
  assert.equal(legacyUnverified.class, 'needs_ruling');
  assert.equal(legacyUnverified.reason, 'review_unverified');

  const legacyApproved = normalizeLegacyProtocolReason({
    reason: 'review_completed',
    stage: 'review',
    allReviewersExplicitlyApproved: true,
    broadcastPostId: 10,
  });
  assert.equal(legacyApproved.class, 'converged');
  assert.equal(legacyApproved.reason, 'review_approved');

  const legacyRework = normalizeLegacyProtocolReason({ reason: 'rework_completed', stage: 'rework' });
  assert.equal(legacyRework.reason, 'rework_outcome_missing');
});

test('唯一 resolveStepPlan：全表 Fail-Closed、continue 禁升写权、rework 广播绑定与 publish 三态', () => {
  const plan = makeReviewLoopPlan({ maxRuns: 12, maxReworks: 1 });

  // 1. 全部歧义出点省略 next 必报 INVALID_INPUT/ruling_direction_required + suggestedActions
  for (const ambiguousReason of [
    'rework_disputed',
    'rework_no_change',
    'rework_outcome_missing',
    'review_approved',
    'consult_gathered',
    'review_completed',
  ]) {
    assert.throws(
      () =>
        resolveStepPlan({
          plan,
          v6Room: VERIFY_LOOP_V6,
          caseState: 'waiting',
          currentV: 1,
          currentQ: 10,
          remainingRuns: 6,
          unresolvedRunIds: [],
          exitFact: buildProtocolExitFact({
            class: 'needs_ruling',
            reason: ambiguousReason,
            anchor: { stage: ambiguousReason.startsWith('rework') ? 'rework' : 'review' },
          }),
        }),
      (e: unknown) =>
        e instanceof ContractError &&
        e.code === ERROR_CODES.INVALID_INPUT &&
        e.reason === 'ruling_direction_required' &&
        Array.isArray(e.details?.['suggestedActions']),
    );
  }

  // 2. 盲审或多人 ask_human（即使带 message）省略 next 同样 Fail-Closed
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: VERIFY_LOOP_V6,
        caseState: 'waiting',
        currentV: 1,
        currentQ: 10,
        remainingRuns: 6,
        unresolvedRunIds: [],
        message: '回答盲审问题',
        exitFact: buildProtocolExitFact({
          class: 'needs_ruling',
          reason: 'ask_human',
          anchor: { stage: 'review', askerMemberIds: ['rev1'] },
        }),
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'ruling_direction_required',
  );

  // 3. 显式 continue 在歧义出点绝不绕过裁决升写权
  const contOnDisputed = resolveStepPlan({
    plan,
    v6Room: VERIFY_LOOP_V6,
    caseState: 'waiting',
    currentV: 1,
    currentQ: 10,
    remainingRuns: 6,
    unresolvedRunIds: [],
    next: 'continue',
    targetMembers: ['author'],
    exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_disputed', anchor: { stage: 'rework' } }),
    lastRun: { runId: 'r1', memberId: 'author', access: 'write', stage: 'rework' },
  });
  assert.equal(contOnDisputed.kind, 'launch');
  if (contOnDisputed.kind === 'launch') {
    assert.equal(contOnDisputed.writesWorkspace, false);
  }

  // 4. rework 缺有效同 V gather 广播或仅存在 ask_gather -> STALE_CONTROL/no_gather_broadcast
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: VERIFY_LOOP_V6,
        caseState: 'waiting',
        currentV: 2,
        currentQ: 10,
        remainingRuns: 6,
        unresolvedRunIds: [],
        next: 'rework',
        lastDelivery: { postId: 20, producerId: 'author' },
        validGatherForCurrentV: { solicitPostId: 10, broadcastPostId: 15, deliveryPostId: 20, kind: 'ask_gather' },
        exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_disputed', anchor: { stage: 'rework' } }),
      }),
    (e: unknown) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL && e.reason === 'no_gather_broadcast',
  );

  // 合法同 V gather 广播 + 足够配对预算 -> rework 成立
  const validRework = resolveStepPlan({
    plan,
    v6Room: VERIFY_LOOP_V6,
    caseState: 'waiting',
    currentV: 2,
    currentQ: 10,
    remainingRuns: 2,
    extraRuns: 1, // 2 + 1 = 3 === 1 + 2 reviewers
    unresolvedRunIds: [],
    next: 'rework',
    lastDelivery: { postId: 20, producerId: 'author' },
    validGatherForCurrentV: { solicitPostId: 10, broadcastPostId: 15, deliveryPostId: 20, kind: 'gather' },
    exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_disputed', anchor: { stage: 'rework', cycle: 1 } }),
  });
  assert.equal(validRework.kind, 'launch');
  if (validRework.kind === 'launch') {
    assert.equal(validRework.launchKind, 'rework');
    assert.equal(validRework.writesWorkspace, true);
    assert.deepEqual(validRework.targetMembers, ['author']);
    assert.equal(validRework.broadcastPostId, 15);
  }

  // 5. publish:true 仅 ready_to_publish 可用
  assert.throws(
    () =>
      resolveStepPlan({
        plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 1, currentQ: 10, remainingRuns: 6, unresolvedRunIds: [],
        publish: true, blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 }, exitFact: null,
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'blind_review_pending',
  );
  const pub = resolveStepPlan({
    plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 1, currentQ: 10, remainingRuns: 6, unresolvedRunIds: [],
    publish: true, blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 10 }, exitFact: null,
  });
  assert.equal(pub.kind, 'mutate_only');
  assert.equal(pub.publish, true);
  assert.equal(pub.publishSolicitPostId, 10);

  // 6. 未释放 unknown 阻断推进；未知 targetMembers 整批拒绝
  assert.throws(
    () =>
      resolveStepPlan({
        plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 1, currentQ: 10, remainingRuns: 6,
        unresolvedRunIds: ['run-u1'], next: 'continue', exitFact: null,
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'unresolved_runs',
  );
  assert.throws(
    () =>
      resolveStepPlan({
        plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 1, currentQ: 10, remainingRuns: 6,
        unresolvedRunIds: [], next: 'continue', targetMembers: ['author', 'ghost'], exitFact: null,
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'unknown_target_member',
  );
});
