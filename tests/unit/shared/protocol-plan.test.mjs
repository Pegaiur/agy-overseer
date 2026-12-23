// tests/unit/shared/protocol-plan.test.mjs — src/shared/protocol.mjs CasePlan 编译、TurnContext/ReviewBasis/ExitFact/ExitEnvelope 与 resolveResumePlan 单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/validation.mjs';
import {
  PROTOCOL_VERSION,
  SUGGESTED_ACTIONS,
  compileCasePlan,
  computeNextSalonRoundAfterBlind,
  createExitFact,
  createReviewBasis,
  inferExitClass,
  inferStageForExit,
  inheritTurnContext,
  isNewProtocolCase,
  isWritableMember,
  normalizeReviewBasis,
  normalizeTurnContext,
  projectExitEnvelope,
  projectLegacyExitEnvelope,
  readSalonCarryMeta,
  resolveResumePlan,
} from '../../../src/shared/protocol.mjs';
import { throwsContractError } from '../../support/asserts.mjs';

test('protocol 常量契约：PROTOCOL_VERSION 与 SUGGESTED_ACTIONS', () => {
  assert.equal(PROTOCOL_VERSION, 1);
  assert.deepEqual(SUGGESTED_ACTIONS, [
    'close',
    'resume',
    'resume:rework',
    'resume:review',
    'resume:publish',
    'release',
  ]);
});

test('compileCasePlan：四模板判别联合、新旧协议默认、侧翼席防空与 review_loop 互斥严格校验', () => {
  const single = compileCasePlan({
    template: 'single',
    members: [{ id: 'm1', role: 'worker', access: 'write' }],
  }, { strict: true });
  assert.equal(single.kind, 'single');
  assert.equal(single.member.id, 'm1');
  throwsContractError(
    () => compileCasePlan({
      template: 'single',
      members: [{ id: 'm1' }, { id: 'm2' }],
    }, { strict: true }),
    ERROR_CODES.INVALID_INPUT,
  );

  const consult = compileCasePlan({
    template: 'consult',
    config: { independentReview: true },
    members: [
      { id: 'a1', role: 'advisor', access: 'read' },
      { id: 'a2', role: 'advisor', access: 'read' },
    ],
  }, { strict: true });
  assert.equal(consult.kind, 'consult');
  assert.equal(consult.blind, true);
  assert.deepEqual(consult.participants.map((m) => m.id), ['a1', 'a2']);

  const salonNew = compileCasePlan({
    template: 'salon',
    config: { protocolVersion: 1, maxRounds: 5 },
    members: [
      { id: 'p1', role: 'peer', access: 'read' },
      { id: 'p2', role: 'peer', access: 'read' },
      { id: 'adv', role: 'advisor', access: 'read' },
    ],
  }, { strict: true });
  assert.equal(salonNew.kind, 'salon');
  assert.equal(salonNew.end, 'unanimous');
  assert.equal(salonNew.blindFirst, true);
  assert.equal(salonNew.maxRounds, 5);
  assert.deepEqual(salonNew.participants.map((m) => m.id), ['p1', 'p2']);
  assert.deepEqual(salonNew.advisors.map((m) => m.id), ['adv']);

  const salonLegacy = compileCasePlan({
    template: 'salon',
    config: { startMode: 'sequential' },
    members: [
      { id: 'p1', role: 'peer', access: 'read' },
      { id: 'p2', role: 'peer', access: 'read' },
    ],
  });
  assert.equal(salonLegacy.end, 'explicit');
  assert.equal(salonLegacy.blindFirst, false);
  assert.equal(salonLegacy.maxRounds, null);

  // 全员都是 advisor(read) 时不令参与席为空
  const salonAllAdvisors = compileCasePlan({
    template: 'salon',
    config: { protocolVersion: 1, salonEnd: 'explicit' },
    members: [
      { id: 'a1', role: 'advisor', access: 'read' },
      { id: 'a2', role: 'advisor', access: 'read' },
    ],
  }, { strict: true });
  assert.deepEqual(salonAllAdvisors.participants.map((m) => m.id), ['a1', 'a2']);
  assert.deepEqual(salonAllAdvisors.advisors, []);
  assert.equal(salonAllAdvisors.end, 'explicit');

  const rlNew = compileCasePlan({
    template: 'review_loop',
    config: { protocolVersion: 1, maxReworks: 3 },
    members: [
      { id: 'rev1', role: 'reviewer', access: 'read' },
      { id: 'auth1', role: 'author', access: 'write' },
      { id: 'auth2', role: 'author', access: 'write' },
      { id: 'adv1', role: 'advisor', access: 'read' },
    ],
  }, { strict: true });
  assert.equal(rlNew.kind, 'review_loop');
  assert.equal(rlNew.lead.id, 'auth1');
  assert.deepEqual(rlNew.producers.map((m) => m.id), ['auth1', 'auth2']);
  assert.deepEqual(rlNew.reviewers.map((m) => m.id), ['rev1']);
  assert.deepEqual(rlNew.advisors.map((m) => m.id), ['adv1']);
  assert.equal(rlNew.maxReworks, 3);
  assert.equal(rlNew.legacyPauseAfterRework, false);
  assert.deepEqual(rlNew.diagnostics, []);

  const rlLegacy = compileCasePlan({
    template: 'review_loop',
    members: [
      { id: 'w1', role: 'worker', access: 'write', purpose: 'implement' },
      { id: 'r1', role: 'worker', access: 'read', purpose: 'review' },
    ],
  });
  assert.equal(rlLegacy.legacyPauseAfterRework, true);
  assert.equal(rlLegacy.lead.id, 'w1');
  assert.deepEqual(rlLegacy.reviewers.map((m) => m.id), ['r1']);
  assert.ok(rlLegacy.diagnostics.some((d) => d.code === 'legacy_member_projected'));

  // 冲突成员：strict 抛错，兼容模式诚实记录 diagnostics 且不升格只读成员
  for (const badMembers of [
    [{ id: 'a', role: 'author', access: 'read' }, { id: 'r', role: 'reviewer', access: 'read' }],
    [{ id: 'a', role: 'author', access: 'write' }, { id: 'r', role: 'reviewer', access: 'write' }],
    [{ id: 'a', role: 'author', access: 'write' }, { id: 'adv', role: 'advisor', access: 'write' }],
    [{ id: 'a', role: 'author', access: 'write' }, { id: 'adv', role: 'advisor', access: 'read' }],
    [{ id: 'w', role: 'worker', access: 'read' }, { id: 'r', role: 'reviewer', access: 'read' }],
  ]) {
    throwsContractError(
      () => compileCasePlan({ template: 'review_loop', config: { protocolVersion: 1 }, members: badMembers }, { strict: true }),
      ERROR_CODES.INVALID_INPUT,
    );
    const compat = compileCasePlan({ template: 'review_loop', members: badMembers }, { strict: false });
    assert.ok(compat.diagnostics.length > 0);
    assert.equal(compat.producers.some((m) => m.access === 'read'), false, '严禁将只读成员升格为写者');
  }
});

test('TurnContext 归一化与 ask_return / handover 严格继承原 stage 与 cycle', () => {
  const base = normalizeTurnContext({
    stage: 'review',
    originRunId: 'run-r1',
    deliveryPostId: 10,
    solicitPostId: 11,
    broadcastPostId: 12,
    cycle: 2,
    round: 1,
  });
  assert.equal(base.stage, 'review');
  assert.equal(base.cycle, 2);
  throwsContractError(
    () => normalizeTurnContext({ stage: 'review', broadcastPostId: '$broadcast' }),
    ERROR_CODES.INVALID_INPUT,
  );

  const askReply = inheritTurnContext(base, { via: 'ask_reply', originRunId: 'run-r1', round: 2 });
  assert.equal(askReply.via, 'ask_reply');
  assert.equal(askReply.stage, 'review');
  assert.equal(askReply.cycle, 2);
  assert.equal(askReply.round, 2);

  const askReturn = inheritTurnContext(askReply, { via: 'ask_return' });
  assert.equal(askReturn.via, 'ask_return');
  assert.equal(askReturn.stage, 'review');
  assert.equal(askReturn.cycle, 2);
  assert.equal(askReturn.deliveryPostId, 10);

  const handover = inheritTurnContext(base, { via: 'handover', originRunId: 'run-r2' });
  assert.equal(handover.via, 'handover');
  assert.equal(handover.stage, 'review');
  assert.equal(handover.cycle, 2);
  assert.equal(handover.originRunId, 'run-r2');

  throwsContractError(
    () => inheritTurnContext(base, { via: 'ask_return', stage: 'rework' }),
    ERROR_CODES.INVALID_INPUT,
  );
  throwsContractError(
    () => inheritTurnContext(base, { via: 'handover', cycle: 3 }),
    ERROR_CODES.INVALID_INPUT,
  );
  throwsContractError(
    () => normalizeTurnContext({ stage: 'unknown_stage' }),
    ERROR_CODES.INVALID_INPUT,
  );
  throwsContractError(
    () => normalizeTurnContext({ stage: 'review', extraField: true }),
    ERROR_CODES.INVALID_INPUT,
  );
});

test('ReviewBasis 三态判别联合校验与 normalizeReviewBasis', () => {
  const frozen = createReviewBasis({
    kind: 'frozen',
    filesPath: 'W:\\runs\\r1\\files.json',
    diffPath: 'W:\\runs\\r1\\diff.patch',
    hasChanges: true,
    changedCount: 2,
    addedCount: 1,
    deletedCount: 0,
    truncated: true,
  });
  assert.equal(frozen.kind, 'frozen');
  assert.equal(frozen.truncated, true);

  const live = createReviewBasis({
    kind: 'live',
    workspaceId: 'ws-1',
    scope: ['src/shared'],
  });
  assert.equal(live.kind, 'live');
  assert.deepEqual(live.scope, ['src/shared']);

  const unavailable = createReviewBasis({
    kind: 'unavailable',
    reason: 'freeze_failed',
  });
  assert.equal(unavailable.kind, 'unavailable');
  assert.equal(unavailable.reason, 'freeze_failed');

  assert.equal(normalizeReviewBasis(null), null);
  assert.equal(normalizeReviewBasis(undefined), null);
  assert.deepEqual(normalizeReviewBasis(frozen), frozen);

  throwsContractError(() => createReviewBasis({ kind: 'frozen' }), ERROR_CODES.INVALID_INPUT);
  throwsContractError(() => createReviewBasis({ kind: 'unavailable', reason: '' }), ERROR_CODES.INVALID_INPUT);
  throwsContractError(() => createReviewBasis({ kind: 'other' }), ERROR_CODES.INVALID_INPUT);
});

test('ExitFact 禁止敏感锚点，历史 review_completed 仅认结构化 complete(approve)，并排除已释放 unknown Run', () => {
  const fact = createExitFact({
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: {
      stage: 'review',
      cycle: 1,
      solicitPostId: 4,
      broadcastPostId: 7,
      questionPostIds: [5, 6, 5],
      askerMemberIds: ['r1', 'r2', 'r1'],
    },
  });
  assert.deepEqual(fact.anchor.questionPostIds, [5, 6]);
  assert.deepEqual(fact.anchor.askerMemberIds, ['r1', 'r2']);

  for (const forbidden of [
    { body: '未公开正文' },
    { reportPath: 'W:\\secret\\report.md' },
    { summary: '摘要' },
    { question: 'ask_human 问题文本' },
    { diffPath: 'W:\\secret\\diff.patch' },
  ]) {
    throwsContractError(
      () => createExitFact({
        class: 'needs_ruling',
        reason: 'ask_human',
        anchor: { stage: 'review', ...forbidden },
      }),
      ERROR_CODES.INVALID_INPUT,
    );
  }

  const envUnresolved = projectExitEnvelope(fact, {
    segment: 3,
    revision: 8,
    activeRunCount: 0,
    unresolvedRunIds: ['run-u1'],
  });
  assert.equal(envUnresolved.segment, 3);
  assert.equal(envUnresolved.revision, 8);
  assert.equal(envUnresolved.suggestedActions[0], 'release');
  assert.ok(envUnresolved.suggestedActions.length <= 3);

  const envApproved = projectExitEnvelope(
    createExitFact({ class: 'converged', reason: 'review_approved', anchor: { stage: 'review', broadcastPostId: 9 } }),
    { segment: 2, revision: 4 },
  );
  assert.deepEqual(envApproved.suggestedActions, ['close', 'resume:rework']);

  // 历史 review_completed 无证据 / 仅 config.reviewVerdict / 仅正文 / 含旧正则 verdict 一律降级 review_unverified
  for (const legacyCase of [
    { template: 'review_loop', state: 'waiting', reason: 'review_completed', currentV: 1, currentQ: 2 },
    { template: 'review_loop', state: 'waiting', reason: 'review_completed', config: { reviewVerdict: 'approve' } },
    {
      template: 'review_loop',
      state: 'waiting',
      reason: 'review_completed',
      broadcastReplies: [{ fromMember: 'r1', payload: { text: 'LGTM, looks good!' } }],
    },
    {
      template: 'review_loop',
      state: 'waiting',
      reason: 'review_completed',
      broadcastReplies: [
        { fromMember: 'r1', payload: { action: { action: 'complete', outcome: 'approve' } } },
        { fromMember: 'r2', payload: { verdict: 'approve', text: 'Tests passed. I could not verify the implementation.' } },
      ],
    },
    {
      template: 'review_loop',
      state: 'waiting',
      reason: 'review_completed',
      broadcastReplies: [
        { fromMember: 'r1', payload: { action: { action: 'complete', outcome: 'approve' }, actionError: { code: 'invalid_json' } } },
      ],
    },
  ]) {
    const env = projectLegacyExitEnvelope(legacyCase);
    assert.equal(env.class, 'needs_ruling');
    assert.equal(env.reason, 'review_unverified');
  }

  // 仅当全员携带明确结构化 complete(outcome: 'approve') 动作时才投影 converged / review_approved
  const legacyAllApproved = projectLegacyExitEnvelope({
    template: 'review_loop',
    state: 'waiting',
    reason: 'review_completed',
    broadcastReplies: [
      { fromMember: 'r1', payload: { action: { action: 'complete', outcome: 'approve' } } },
      { fromMember: 'r2', payload: { action: { action: 'complete', outcome: 'approve' } } },
    ],
  });
  assert.equal(legacyAllApproved.class, 'converged');
  assert.equal(legacyAllApproved.reason, 'review_approved');

  const legacyRework = projectLegacyExitEnvelope({
    template: 'review_loop',
    state: 'waiting',
    reason: 'rework_completed',
  });
  assert.equal(legacyRework.class, 'needs_ruling');
  assert.equal(legacyRework.reason, 'rework_outcome_missing');

  // 已显式释放的 unknown Run（releasedAt / released_at != null）不得继续阻断恢复
  const legacyReleased = projectLegacyExitEnvelope({
    template: 'review_loop',
    state: 'waiting',
    reason: 'rework_unknown',
    runs: [
      { id: 'run-rel-camel', status: 'unknown', releasedAt: 1700000000000 },
      { id: 'run-rel-snake', status: 'unknown', released_at: 1700000000001 },
    ],
  });
  assert.deepEqual(legacyReleased.unresolvedRunIds, []);
  assert.equal(legacyReleased.suggestedActions.includes('release'), false);

  const legacyMixedUnknown = projectLegacyExitEnvelope({
    template: 'review_loop',
    state: 'waiting',
    reason: 'rework_unknown',
    unresolvedRunIds: ['run-rel-camel', 'run-open'],
    runs: [
      { id: 'run-rel-camel', status: 'unknown', releasedAt: 1700000000000 },
      { id: 'run-open', status: 'unknown', releasedAt: null },
    ],
  });
  assert.deepEqual(legacyMixedUnknown.unresolvedRunIds, ['run-open']);
});

test('resolveResumePlan：阶段化 ask_human、严格 publish 门禁、全模板 rework 写职责校验与未知占位释放', () => {
  const singlePlan = compileCasePlan({
    template: 'single',
    config: { protocolVersion: 1 },
    members: [{ id: 's1', role: 'worker', access: 'write' }],
  }, { strict: true });
  const singleRoPlan = compileCasePlan({
    template: 'single',
    config: { protocolVersion: 1 },
    members: [{ id: 's1', role: 'worker', access: 'read', purpose: 'research' }],
  }, { strict: true });
  const rlPlan = compileCasePlan({
    template: 'review_loop',
    config: { protocolVersion: 1, maxReworks: 2 },
    members: [
      { id: 'author', role: 'author', access: 'write' },
      { id: 'rev1', role: 'reviewer', access: 'read' },
    ],
  }, { strict: true });
  const consultRoPlan = compileCasePlan({
    template: 'consult',
    config: { protocolVersion: 1, independentReview: false },
    members: [{ id: 'm1', role: 'advisor', access: 'read', purpose: 'research' }],
  }, { strict: true });
  const consultBlindPlan = compileCasePlan({
    template: 'consult',
    config: { protocolVersion: 1, independentReview: true },
    members: [{ id: 'm1', role: 'advisor', access: 'read', purpose: 'research' }],
  }, { strict: true });
  const consultWritablePlan = compileCasePlan({
    template: 'consult',
    config: { protocolVersion: 1, independentReview: false },
    members: [
      { id: 'adv', role: 'advisor', access: 'read', purpose: 'research' },
      { id: 'dev', role: 'author', access: 'write', purpose: 'implement' },
    ],
  }, { strict: true });
  const salonPlan = compileCasePlan({
    template: 'salon',
    config: { protocolVersion: 1 },
    members: [
      { id: 'p1', role: 'peer', access: 'read' },
      { id: 'p2', role: 'peer', access: 'read' },
    ],
  }, { strict: true });

  // 歧义出点与全部盲审/齐卷阶段（review / consult / salon_blind，即便无 broadcastPostId）省略 next 一律 Fail-Closed
  const legacySalonBlindAsk = projectLegacyExitEnvelope({
    template: 'salon',
    state: 'waiting',
    reason: 'ask_human',
  });
  assert.equal(legacySalonBlindAsk.anchor.stage, 'salon_blind');

  const ambiguousEntries = [
    [rlPlan, projectExitEnvelope(createExitFact({ class: 'needs_ruling', reason: 'rework_disputed', anchor: { stage: 'rework' } }))],
    [rlPlan, projectExitEnvelope(createExitFact({ class: 'needs_ruling', reason: 'rework_no_change', anchor: { stage: 'rework' } }))],
    [rlPlan, projectExitEnvelope(createExitFact({ class: 'needs_ruling', reason: 'rework_outcome_missing', anchor: { stage: 'rework' } }))],
    [rlPlan, projectExitEnvelope(createExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'review', questionPostIds: [4], askerMemberIds: ['rev1'] } }))],
    [consultBlindPlan, projectExitEnvelope(createExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'consult', questionPostIds: [2], askerMemberIds: ['m1'] } }), { blind: true })],
    [salonPlan, legacySalonBlindAsk],
    [rlPlan, projectExitEnvelope(createExitFact({ class: 'converged', reason: 'review_approved', anchor: { stage: 'review', broadcastPostId: 9 } }))],
    [consultRoPlan, projectExitEnvelope(createExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult', broadcastPostId: 5 } }))],
    [rlPlan, projectExitEnvelope(createExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'rework', questionPostIds: [12, 13], askerMemberIds: ['author', 'rev1'] } }))],
  ];
  for (const [planForEnv, env] of ambiguousEntries) {
    throwsContractError(
      () => resolveResumePlan({ plan: planForEnv, caseState: 'waiting', exitEnvelope: env }),
      ERROR_CODES.INVALID_INPUT,
      (err) => {
        assert.equal(err.details?.reason, 'ruling_direction_required');
        assert.ok(Array.isArray(err.details?.suggestedActions) && err.details.suggestedActions.length >= 1);
        return true;
      },
    );
  }

  // 非盲审单人阶段（single / rework 哪怕携带上一轮 broadcastPostId）省略 next 自动解析为 answer_human
  const autoSingleAsk = resolveResumePlan({
    plan: singlePlan,
    caseState: 'waiting',
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'needs_ruling',
      reason: 'ask_human',
      anchor: { stage: 'single', askerMemberIds: ['s1'], questionPostIds: [2] },
    })),
    message: '按方案 A 继续',
  });
  assert.equal(autoSingleAsk.kind, 'answer_human');
  assert.equal(autoSingleAsk.autoDerived, true);
  assert.deepEqual(autoSingleAsk.targetMembers, ['s1']);

  const autoReworkAskWithPriorBroadcast = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'needs_ruling',
      reason: 'ask_human',
      anchor: { stage: 'rework', broadcastPostId: 9, askerMemberIds: ['author'], questionPostIds: [15] },
    })),
    message: '请仅修改导出函数',
  });
  assert.equal(autoReworkAskWithPriorBroadcast.kind, 'answer_human');
  assert.equal(autoReworkAskWithPriorBroadcast.stage, 'rework');
  assert.equal(autoReworkAskWithPriorBroadcast.autoDerived, true);
  assert.deepEqual(autoReworkAskWithPriorBroadcast.targetMembers, ['author']);

  // 非盲审单人 consult（independentReview: false）唯一成员提问省略 next 应自动解析为 answer_human
  const autoNonBlindConsultAsk = resolveResumePlan({
    plan: consultRoPlan,
    caseState: 'waiting',
    exitEnvelope: projectExitEnvelope(
      createExitFact({
        class: 'needs_ruling',
        reason: 'ask_human',
        anchor: { stage: 'consult', questionPostIds: [2], askerMemberIds: ['m1'] },
      }),
      { blind: false },
    ),
    message: '补充背景后继续咨询',
  });
  assert.equal(autoNonBlindConsultAsk.kind, 'answer_human');
  assert.equal(autoNonBlindConsultAsk.stage, 'consult');
  assert.equal(autoNonBlindConsultAsk.autoDerived, true);
  assert.deepEqual(autoNonBlindConsultAsk.targetMembers, ['m1']);

  // 预算续接、review 重开、fault 重试、released unknown 可恢复、salon 续下一席
  const autoBudgetRework = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'needs_ruling',
      reason: 'max_reworks_reached',
      anchor: { stage: 'review', deliveryPostId: 1, broadcastPostId: 4 },
    })),
    extraRuns: 3,
  });
  assert.equal(autoBudgetRework.kind, 'rework');
  assert.equal(autoBudgetRework.autoDerived, true);
  assert.equal(autoBudgetRework.writesWorkspace, true);

  const autoRetryReview = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'needs_ruling',
      reason: 'review_unverified',
      anchor: { stage: 'review', deliveryPostId: 1 },
    })),
  });
  assert.equal(autoRetryReview.kind, 'review');
  assert.equal(autoRetryReview.autoDerived, true);

  const releasedRetry = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: projectLegacyExitEnvelope({
      template: 'review_loop',
      state: 'waiting',
      reason: 'rework_unknown',
      runs: [{ id: 'run-u1', status: 'unknown', releasedAt: 1700000000000 }],
    }),
  });
  assert.equal(releasedRetry.kind, 'retry');

  throwsContractError(
    () => resolveResumePlan({
      plan: rlPlan,
      caseState: 'waiting',
      exitEnvelope: projectExitEnvelope(
        createExitFact({ class: 'fault', reason: 'rework_unknown', anchor: { stage: 'rework', sourceRunId: 'run-u1' } }),
        { unresolvedRunIds: ['run-u1'] },
      ),
    }),
    ERROR_CODES.STALE_CONTROL,
  );

  // 历史 salon 显式保留 stage: 'salon_turn' 时允许自动续下一席
  const salonTurnEnv = projectLegacyExitEnvelope({
    template: 'salon',
    state: 'waiting',
    stage: 'salon_turn',
    reason: 'paused',
  });
  assert.equal(salonTurnEnv.anchor.stage, 'salon_turn');
  assert.equal(resolveResumePlan({ plan: salonPlan, caseState: 'waiting', exitEnvelope: salonTurnEnv }).kind, 'salon_next_turn');

  // publish 严格限定仅 ready_to_publish 允许，拒绝 in_flight / failed_incomplete / null
  const blindEnv = projectExitEnvelope(createExitFact({
    class: 'needs_ruling',
    reason: 'blind_review_pending',
    anchor: { stage: 'review', solicitPostId: 8 },
  }));
  const pub = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: blindEnv,
    next: 'publish',
    blockingBlind: { blocked: true, state: 'ready_to_publish' },
  });
  assert.equal(pub.kind, 'publish');
  assert.equal(pub.writesWorkspace, false);
  assert.equal(pub.solicitPostId, 8);

  for (const invalidBlind of [
    { blocked: true, state: 'in_flight' },
    { blocked: false, state: 'failed_incomplete' },
    { blocked: false, state: null },
    null,
  ]) {
    throwsContractError(
      () => resolveResumePlan({
        plan: rlPlan,
        caseState: 'waiting',
        exitEnvelope: blindEnv,
        next: 'publish',
        blockingBlind: invalidBlind,
      }),
      ERROR_CODES.STALE_CONTROL,
    );
  }

  throwsContractError(
    () => resolveResumePlan({
      plan: rlPlan,
      caseState: 'waiting',
      exitEnvelope: ambiguousEntries[0][1],
      next: 'review',
      blockingBlind: { blocked: true, state: 'ready_to_publish' },
    }),
    ERROR_CODES.STALE_CONTROL,
  );

  // 所有模板显式 next: 'rework' 均须具备可写作者成员
  for (const roPlan of [consultRoPlan, salonPlan, singleRoPlan]) {
    throwsContractError(
      () => resolveResumePlan({
        plan: roPlan,
        caseState: 'waiting',
        exitEnvelope: projectExitEnvelope(createExitFact({
          class: 'converged',
          reason: 'consult_gathered',
          anchor: { stage: roPlan.kind === 'single' ? 'single' : (roPlan.kind === 'salon' ? 'salon_turn' : 'consult') },
        })),
        next: 'rework',
      }),
      ERROR_CODES.INVALID_INPUT,
      (err) => err.details?.reason === 'writable_author_missing',
    );
  }

  const consultReworkOk = resolveResumePlan({
    plan: consultWritablePlan,
    caseState: 'waiting',
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'converged',
      reason: 'consult_gathered',
      anchor: { stage: 'consult' },
    })),
    next: 'rework',
  });
  assert.equal(consultReworkOk.kind, 'rework');
  assert.equal(consultReworkOk.writesWorkspace, true);

  // 显式 continue 在歧义出点上不静默启动写盘
  const explicitCont = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: ambiguousEntries[0][1],
    next: 'continue',
  });
  assert.equal(explicitCont.kind, 'continue');
  assert.equal(explicitCont.writesWorkspace, false);
  assert.equal(explicitCont.autoDerived, false);
});

test('resolveResumePlan 双分支合流回归：next=continue 守住只读重试与盲审 consult ask_human，及退出分类单真相源', () => {
  const rlPlan = compileCasePlan({
    template: 'review_loop',
    config: { protocolVersion: 1 },
    members: [
      { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
      { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
    ],
  });
  const blindConsultPlan = compileCasePlan({
    template: 'consult',
    config: { protocolVersion: 1, independentReview: true },
    members: [
      { id: 'c1', profile: 'worker', purpose: 'research', access: 'read' },
      { id: 'c2', profile: 'worker', purpose: 'research', access: 'read' },
    ],
  });
  const openConsultPlan = compileCasePlan({
    template: 'consult',
    config: { protocolVersion: 1, independentReview: false },
    members: [
      { id: 'c1', profile: 'worker', purpose: 'research', access: 'read' },
      { id: 'c2', profile: 'worker', purpose: 'research', access: 'read' },
    ],
  });

  // 1) next=continue 与 next=undefined 在 fault/interrupted + 只读源 Run 上均返回 writesWorkspace: false
  const reworkFaultEnv = projectExitEnvelope(createExitFact({
    class: 'fault',
    reason: 'rework_failed',
    anchor: { stage: 'rework', sourceRunId: 'run-ro-1', deliveryPostId: 10 },
  }));
  const omittedReadonlyRetry = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: reworkFaultEnv,
    sourceRunAccess: 'read',
    sourceMemberId: 'adv',
  });
  const explicitReadonlyRetry = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: reworkFaultEnv,
    next: 'continue',
    sourceRunAccess: 'read',
    sourceMemberId: 'adv',
  });
  assert.equal(omittedReadonlyRetry.kind, 'retry');
  assert.equal(omittedReadonlyRetry.writesWorkspace, false);
  assert.equal(explicitReadonlyRetry.kind, 'retry');
  assert.equal(explicitReadonlyRetry.writesWorkspace, false);

  // 非 producer 成员即使 access=write 也不得在 rework 重试中被赋予 writesWorkspace: true
  const nonProducerRetry = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: reworkFaultEnv,
    next: 'continue',
    sourceRunAccess: 'write',
    sourceMemberId: 'adv',
  });
  assert.equal(nonProducerRetry.writesWorkspace, false);

  // 2) next=continue 在盲审 consult ask_human 上必须透传 blind: true，禁止返回 answer_human
  const consultAskEnv = projectExitEnvelope(createExitFact({
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: { stage: 'consult', solicitPostId: 20, askerMemberIds: ['c1'] },
  }));
  const blindContinue = resolveResumePlan({
    plan: blindConsultPlan,
    caseState: 'waiting',
    exitEnvelope: consultAskEnv,
    next: 'continue',
  });
  assert.notEqual(blindContinue.kind, 'answer_human');
  assert.equal(blindContinue.kind, 'continue');
  assert.equal(blindContinue.writesWorkspace, false);

  const openContinue = resolveResumePlan({
    plan: openConsultPlan,
    caseState: 'waiting',
    exitEnvelope: consultAskEnv,
    next: 'continue',
  });
  assert.equal(openContinue.kind, 'answer_human');

  // implement 阶段预算不足补额恢复必须保持 writesWorkspace=true
  const implBudgetPlan = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: { class: 'needs_ruling', reason: 'budget_exhausted', anchor: { stage: 'implement', cycle: 0 } },
    extraRuns: 1,
  });
  assert.equal(implBudgetPlan.writesWorkspace, true);

  // 3) inferExitClass / inferStageForExit 单一真相源（含 consult_gathered / salon_converged / published）
  assert.equal(inferExitClass('consult_gathered'), 'converged');
  assert.equal(inferExitClass('salon_converged'), 'converged');
  assert.equal(inferExitClass('published'), 'needs_ruling');
  assert.equal(inferExitClass('already_published'), 'needs_ruling');
  assert.equal(inferExitClass('handle_lost'), 'fault');
  assert.equal(inferExitClass('paused'), 'interrupted');
  assert.equal(inferExitClass('anything', { action: 'close' }), 'converged');
  assert.equal(inferStageForExit('salon', 'salon_converged'), 'salon_turn');
  assert.equal(inferStageForExit('salon', 'paused', { config: { startMode: 'sequential' } }), 'salon_turn');
  assert.equal(inferStageForExit('salon', 'paused', { config: { startMode: 'blind_parallel' } }), 'salon_blind');

  // 4) Batch 5A 单一真相源小工具：computeNextSalonRoundAfterBlind / isWritableMember / isNewProtocolCase / readSalonCarryMeta
  assert.equal(computeNextSalonRoundAfterBlind(null), 2);
  assert.equal(computeNextSalonRoundAfterBlind(1), 2);
  assert.equal(computeNextSalonRoundAfterBlind(3), 4);
  assert.equal(isWritableMember({ access: 'write', purpose: 'research' }), true);
  assert.equal(isWritableMember({ access: 'read', purpose: 'implement' }), false);
  assert.equal(isWritableMember({ purpose: 'implement' }), true);
  assert.equal(isNewProtocolCase({ config: { protocolVersion: 1 } }), true);
  assert.equal(isNewProtocolCase({ config: {} }), false);
  assert.deepEqual(readSalonCarryMeta({ input: { seatIndex: 2, unanimousMembers: ['s1'] } }), {
    seatIndex: 2,
    unanimousMembers: ['s1'],
  });
  assert.deepEqual(readSalonCarryMeta({ input: {} }, { payload: { seatIndex: 1 } }), {
    seatIndex: 1,
    unanimousMembers: [],
  });
  assert.deepEqual(readSalonCarryMeta({}), { seatIndex: null, unanimousMembers: [] });
});
