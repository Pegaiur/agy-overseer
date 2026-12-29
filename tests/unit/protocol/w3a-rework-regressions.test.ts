// tests/unit/protocol/w3a-rework-regressions.test.ts — Wave 3A 评审返工回归单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  PROTOCOL_VERSION,
  buildMcpErrorResultBranch,
  buildProtocolExitFact,
  compileCasePlan,
  decideReviewGather,
  decideSalonTurn,
  parseOvsrAction,
  resolveStepPlan,
  upgradeLegacyExitFactToProtocol,
  type V6RoomConfig,
} from '@ovsr/protocol';

const VERIFY_LOOP_V6: V6RoomConfig = {
  version: 6, kind: 'room', policy: 'verify_loop', blind: true, nextInlineSlot: 4, rosterRevision: 1, removedMemberIds: [],
};
const SALON_BLIND_V6: V6RoomConfig = {
  version: 6, kind: 'room', policy: 'round_robin', blind: true, nextInlineSlot: 3, rosterRevision: 1, removedMemberIds: [],
};
const SALON_SEQ_V6: V6RoomConfig = {
  version: 6, kind: 'room', policy: 'round_robin', blind: false, nextInlineSlot: 3, rosterRevision: 1, removedMemberIds: [],
};

function makeReviewLoopPlan() {
  return compileCasePlan({
    template: 'review_loop',
    protocolVersion: PROTOCOL_VERSION,
    brief: '返工恢复回归',
    maxRuns: 10,
    maxReworks: 2,
    members: [
      { id: 'author', role: 'author', workerId: 'agy-acp' },
      { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
    ],
  });
}

test('回归 #1：resolveStepPlan 封死 continue 绕过写权/配对预算/广播绑定、拦截非法 next 且同周期重试不递增 cycle', () => {
  const plan = makeReviewLoopPlan();
  const validGather = { solicitPostId: 10, broadcastPostId: 15, deliveryPostId: 5, kind: 'gather' };

  // 1. 返工遇 fault/interrupted：显式 next:'retry' 同样受广播与配对预算(1+1=2)限制，余额 1 必拒！
  assert.throws(
    () =>
      resolveStepPlan({
        plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 5, currentQ: 10, remainingRuns: 1, unresolvedRunIds: [],
        next: 'retry',
        lastDelivery: { postId: 5, producerId: 'author' },
        validGatherForCurrentV: validGather,
        exitFact: buildProtocolExitFact({ class: 'fault', reason: 'run_failed', anchor: { stage: 'rework', cycle: 1 } }),
        lastRun: { runId: 'r1', memberId: 'author', access: 'write', stage: 'rework', cycle: 1 },
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'budget_exhausted',
  );

  // 缺少有效 gather 广播时，显式 next:'retry' 在 rework 阶段报 STALE_CONTROL/no_gather_broadcast
  assert.throws(
    () =>
      resolveStepPlan({
        plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 5, currentQ: 10, remainingRuns: 5, unresolvedRunIds: [],
        next: 'retry',
        lastDelivery: { postId: 5, producerId: 'author' },
        validGatherForCurrentV: null,
        exitFact: buildProtocolExitFact({ class: 'fault', reason: 'run_failed', anchor: { stage: 'rework', cycle: 1 } }),
        lastRun: { runId: 'r1', memberId: 'author', access: 'write', stage: 'rework', cycle: 1 },
      }),
    (e: unknown) => e instanceof ContractError && e.code === ERROR_CODES.STALE_CONTROL && e.reason === 'no_gather_broadcast',
  );

  // 余额充足时，同周期失败显式 retry 继承 cycle=1，绝不推升至 cycle=2！
  const retryExplicit = resolveStepPlan({
    plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 5, currentQ: 10, remainingRuns: 2, unresolvedRunIds: [],
    next: 'retry',
    lastDelivery: { postId: 5, producerId: 'author' },
    validGatherForCurrentV: validGather,
    nextReworkCycle: 2,
    exitFact: buildProtocolExitFact({ class: 'fault', reason: 'run_failed', anchor: { stage: 'rework', cycle: 1 } }),
    lastRun: { runId: 'r1', memberId: 'author', access: 'write', stage: 'rework', cycle: 1 },
  });
  assert.equal(retryExplicit.kind, 'launch');
  if (retryExplicit.kind === 'launch') {
    assert.equal(retryExplicit.writesWorkspace, true);
    assert.equal(retryExplicit.cycle, 1, '同周期失败重试必须继承原 cycle=1，绝不重复消耗 maxReworks');
  }

  // 2. rework 阶段 ask_human 答复（带 message）延续写权同样必须受配对预算(1+1=2)约束
  assert.throws(
    () =>
      resolveStepPlan({
        plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 5, currentQ: 10, remainingRuns: 1, unresolvedRunIds: [],
        message: '请继续按方案 A 修改',
        lastDelivery: { postId: 5, producerId: 'author' },
        validGatherForCurrentV: validGather,
        exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'rework', cycle: 1, askerMemberIds: ['author'] } }),
        lastRun: { runId: 'r1', memberId: 'author', access: 'write', stage: 'rework', cycle: 1 },
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'budget_exhausted',
  );

  // 3. continue 兜底分支在非白名单 needs_ruling（如 invalid_action / published / max_reworks_reached）严禁升写权
  for (const reason of ['invalid_action', 'action_parse_incomplete', 'no_gather_broadcast', 'rework_completed', 'review_unverified', 'max_reworks_reached', 'published']) {
    const res = resolveStepPlan({
      plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 5, currentQ: 10, remainingRuns: 5, unresolvedRunIds: [],
      next: 'continue',
      targetMembers: ['author'],
      exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason, anchor: { stage: 'rework', cycle: 1 } }),
      lastRun: { runId: 'r1', memberId: 'author', access: 'write', stage: 'rework', cycle: 1 },
    });
    assert.equal(res.kind, 'launch');
    if (res.kind === 'launch') {
      assert.equal(res.writesWorkspace, false, `continue 兜底在 reason=${reason} 下严禁获得写权`);
    }
  }

  // 4. 非法 next 枚举直接报 INVALID_INPUT/invalid_step_next，绝不静默穿透为 continue
  assert.throws(
    () =>
      resolveStepPlan({
        plan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 5, currentQ: 10, remainingRuns: 5, unresolvedRunIds: [],
        next: 'bogus_next' as unknown as 'continue',
        exitFact: null,
      }),
    (e: unknown) => e instanceof ContractError && e.code === ERROR_CODES.INVALID_INPUT && e.reason === 'invalid_step_next',
  );
});

test('回归 #2：compileCasePlan 禁止外部传 strict 关闭校验，且 canonicalIntent 覆盖全部成员执行参数', () => {
  // 外部入参传入 strict: false 必须被封闭键集拒绝
  assert.throws(
    () =>
      compileCasePlan({
        template: 'review_loop',
        protocolVersion: 1,
        brief: '企图绕过严格分区',
        ...({ strict: false } as Record<string, unknown>),
        members: [
          { id: 'r1', role: 'reviewer', access: 'write', workerId: 'agy-acp' },
          { id: 'r2', role: 'reviewer', access: 'read', workerId: 'codex-gpt' },
        ],
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'unknown_field',
  );

  // 同成员变更 model / thoughtLevel / mode / threadId / sessionKey / memoryKey 必须产生不同 canonicalIntent
  const base = compileCasePlan({
    template: 'single',
    protocolVersion: 1,
    brief: '执行任务',
    members: [{ id: 'm1', workerId: 'agy-acp', model: 'model-A', thoughtLevel: 'low', sessionKey: 's1' }],
  });
  const diffModel = compileCasePlan({
    template: 'single',
    protocolVersion: 1,
    brief: '执行任务',
    members: [{ id: 'm1', workerId: 'agy-acp', model: 'model-B', thoughtLevel: 'low', sessionKey: 's1' }],
  });
  const diffSession = compileCasePlan({
    template: 'single',
    protocolVersion: 1,
    brief: '执行任务',
    members: [{ id: 'm1', workerId: 'agy-acp', model: 'model-A', thoughtLevel: 'low', sessionKey: 's2' }],
  });
  assert.notEqual(base.canonicalIntent, diffModel.canonicalIntent);
  assert.notEqual(base.canonicalIntent, diffSession.canonicalIntent);
});

test('回归 #3：Salon 顾问席不参与 explicit 收敛且在 unanimous 下不清空已投出票；SUGGESTED_ACTIONS 保留 resume:* 与 legacy-compat 补齐', () => {
  const salonExplicit = compileCasePlan({
    template: 'salon',
    protocolVersion: 1,
    salonEnd: 'explicit',
    brief: '顾问不收敛测试',
    members: [
      { id: 'p1', role: 'peer', workerId: 'agy-acp' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
      { id: 'adv', role: 'advisor', workerId: 'hermes-acp' },
    ],
  });
  const advExplicit = decideSalonTurn({
    plan: salonExplicit,
    stage: 'salon_turn',
    currentRound: 2,
    currentMemberId: 'adv',
    parsedAction: parseOvsrAction('```ovsr-action\n{"action":"complete"}\n```'),
  });
  assert.equal(advExplicit.kind, 'next_turn', 'advisor 显式 complete 绝不能在 explicit 模式下收敛圆桌');

  const salonUnanimous = compileCasePlan({
    template: 'salon',
    protocolVersion: 1,
    salonEnd: 'unanimous',
    brief: '顾问不清票测试',
    members: [
      { id: 'p1', role: 'peer', workerId: 'agy-acp' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
      { id: 'adv', role: 'advisor', workerId: 'hermes-acp' },
    ],
  });
  const afterAdv = decideSalonTurn({
    plan: salonUnanimous,
    stage: 'salon_turn',
    currentRound: 2,
    currentMemberId: 'adv',
    parsedAction: parseOvsrAction('顾问旁白'),
    historyInRound: [{ memberId: 'p1', stage: 'salon_turn', round: 2, explicitComplete: true }],
  });
  assert.equal(afterAdv.kind, 'next_turn');
  assert.deepEqual(afterAdv.votesInRound, ['p1'], 'advisor 发言绝不能清空参与席已投出的票');

  // buildMcpErrorResultBranch 保留 step:rework / step:review / step:publish（并兼容映射旧 resume:*）
  const branch = buildMcpErrorResultBranch({
    code: ERROR_CODES.INVALID_INPUT,
    message: '需要裁决',
    next: 'step',
    suggestedActions: ['resume:rework', 'step:review', 'step:publish', 'close'],
  });
  assert.deepEqual(branch.suggestedActions, ['step:rework', 'step:review', 'step:publish']);

  // legacy-compat：历史 rawExit 升格 ProtocolExitFact 时 rework_completed -> rework_outcome_missing；review_completed + allApproved -> converged/review_approved
  const legacyRework = upgradeLegacyExitFactToProtocol({
    rawExit: { v: 1, exitClass: 'needs_ruling', reason: 'rework_completed' },
    stage: 'rework',
  });
  assert.equal(legacyRework.reason, 'rework_outcome_missing');
  const legacyApproved = upgradeLegacyExitFactToProtocol({
    rawExit: { v: 1, exitClass: 'needs_ruling', reason: 'review_completed', triggerRunId: 'run-rev-old' },
    stage: 'review',
    allReviewersExplicitlyApproved: true,
  });
  assert.equal(legacyApproved.class, 'converged');
  assert.equal(legacyApproved.reason, 'review_approved');
  assert.equal(legacyApproved.anchor.sourceRunId, 'run-rev-old');
});

test('回归 #4：Markdown 列表项内嵌套 ovsr-action 示例绝不误判为正式批准', () => {
  const reportWithNestedExample = [
    '评审说明如下：',
    '- 动作格式示例：',
    '  ~~~ovsr-action',
    '  {"action":"complete","outcome":"approve"}',
    '  ~~~',
  ].join('\n');

  const parsed = parseOvsrAction(reportWithNestedExample, { turnContext: { stage: 'review' } });
  // 列表内缩进示例不是顶层围栏，故未检测到显式块，review 阶段缺 outcome -> missing_outcome，绝不误判 approve！
  assert.equal(parsed.ok, false);
  assert.equal(parsed.errorCode, 'missing_outcome');

  const plan = makeReviewLoopPlan();
  const verdict = decideReviewGather({
    plan,
    cycle: 0,
    reworksUsed: 0,
    remainingRuns: 8,
    replies: [{ memberId: 'rev1', parsedAction: parsed }],
  });
  assert.equal(verdict.kind, 'wait');
  assert.equal(verdict.exitFact.reason, 'review_unverified');

  // 顶层真实块不受前置列表项示例影响，正常解析
  const withRealBlock = `${reportWithNestedExample}\n\n\`\`\`ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n\`\`\`\n`;
  const parsedReal = parseOvsrAction(withRealBlock, { turnContext: { stage: 'review' } });
  assert.equal(parsedReal.ok, true);
  assert.deepEqual(parsedReal.action, { action: 'complete', outcome: 'changes_requested' });

  // decideReviewGather 尊重 nextReworkCycle 防周期号碰撞
  const reworkDec = decideReviewGather({
    plan,
    cycle: 1,
    nextReworkCycle: 4,
    reworksUsed: 1,
    remainingRuns: 8,
    replies: [{ memberId: 'rev1', parsedAction: parsedReal }],
  });
  assert.equal(reworkDec.kind, 'rework');
  assert.equal(reworkDec.nextCycle, 4);
});

test('回归 #5：salon_blind 未公开拦截/公开后切公开第 2 轮、maxRounds 防绕过、多 producer ask_reply 防升写权与旧 hold 门禁', () => {
  const salonBlindPlan = compileCasePlan({
    template: 'salon',
    protocolVersion: PROTOCOL_VERSION,
    startMode: 'blind_parallel',
    maxRounds: 2,
    brief: '盲写圆桌路由测试',
    members: [
      { id: 'p1', role: 'peer', workerId: 'agy-acp' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
    ],
  });

  // 1. 未公开盲审圆桌调 continue 或 fault 省略 next 均必被 blind_review_pending 拦截
  assert.throws(
    () =>
      resolveStepPlan({
        plan: salonBlindPlan, v6Room: SALON_BLIND_V6, caseState: 'waiting', currentV: 0, currentQ: 5, remainingRuns: 6, unresolvedRunIds: [],
        next: 'continue',
        blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 5 },
        exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'blind_review_pending', anchor: { stage: 'salon_blind', solicitPostId: 5 } }),
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'blind_review_pending',
  );

  // 2. 盲审公开（reason='published', stage='salon_blind'）后 continue 正确切入公开第 2 轮首席 p1
  const toRound2 = resolveStepPlan({
    plan: salonBlindPlan, v6Room: SALON_BLIND_V6, caseState: 'waiting', currentV: 0, currentQ: 5, remainingRuns: 6, unresolvedRunIds: [],
    next: 'continue',
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'published', anchor: { stage: 'salon_blind', solicitPostId: 5, broadcastPostId: 9 } }),
  });
  assert.equal(toRound2.kind, 'launch');
  if (toRound2.kind === 'launch') {
    assert.equal(toRound2.launchKind, 'salon_next_turn');
    assert.equal(toRound2.stage, 'salon_turn');
    assert.equal(toRound2.round, 2);
    assert.deepEqual(toRound2.targetMembers, ['p1']);
  }

  // 3. maxRounds=1 顺序圆桌最后一席完成后，显式指定首席 p1 必须触发回绕超限报 max_rounds_reached
  const salonMax1 = compileCasePlan({
    template: 'salon',
    protocolVersion: PROTOCOL_VERSION,
    startMode: 'sequential',
    maxRounds: 1,
    brief: '单轮上限测试',
    members: [
      { id: 'p1', role: 'peer', workerId: 'agy-acp' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
    ],
  });
  assert.throws(
    () =>
      resolveStepPlan({
        plan: salonMax1, v6Room: SALON_SEQ_V6, caseState: 'waiting', currentV: 0, currentQ: 0, remainingRuns: 6, unresolvedRunIds: [],
        next: 'continue',
        targetMembers: ['p1'],
        salon: { currentRound: 1, lastMemberId: 'p2' },
        exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'salon_turn_ready', anchor: { stage: 'salon_turn' } }),
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'max_rounds_reached',
  );

  // 4. 多 producer 场景下 ask_reply 来源绝不将只读答疑席（author2）静默升级为写者
  const multiProdPlan = compileCasePlan({
    template: 'review_loop',
    protocolVersion: PROTOCOL_VERSION,
    brief: '多 producer 防升写权',
    maxRuns: 10,
    members: [
      { id: 'author1', role: 'author', workerId: 'agy-acp' },
      { id: 'author2', role: 'author', workerId: 'codex-gpt' },
      { id: 'rev1', role: 'reviewer', workerId: 'hermes-acp' },
    ],
  });
  const askReplyToAuthor2 = resolveStepPlan({
    plan: multiProdPlan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 0, currentQ: 0, remainingRuns: 8, unresolvedRunIds: [],
    message: '答复 author2 提问',
    exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'implement', askerMemberIds: ['author2'] } }),
    lastRun: { runId: 'r-ask', memberId: 'author2', access: 'read', stage: 'implement', via: 'ask_reply', originMemberId: 'author1', originAccess: 'write' },
  });
  assert.equal(askReplyToAuthor2.kind, 'launch');
  if (askReplyToAuthor2.kind === 'launch') {
    assert.deepEqual(askReplyToAuthor2.targetMembers, ['author2']);
    assert.equal(askReplyToAuthor2.writesWorkspace, false, '只读 ask_reply 应答席 author2 绝不可升格为写权');
  }

  // 5. rework ask_human 恢复写权受配对预算(1+1=2)限制
  const rlPlan = makeReviewLoopPlan();
  assert.throws(
    () =>
      resolveStepPlan({
        plan: rlPlan, v6Room: VERIFY_LOOP_V6, caseState: 'waiting', currentV: 5, currentQ: 10, remainingRuns: 1, unresolvedRunIds: [],
        message: '答复 author',
        lastDelivery: { postId: 5, producerId: 'author' },
        validGatherForCurrentV: { solicitPostId: 10, broadcastPostId: 15, deliveryPostId: 5, kind: 'gather' },
        exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'rework', cycle: 2, askerMemberIds: ['author'] } }),
        lastRun: { runId: 'r-c2', memberId: 'author', access: 'write', stage: 'rework', cycle: 2 },
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'budget_exhausted',
  );
});

test('回归 #6（P1#2）：Markdown 列表行内开围栏（- ~~~ts 配缩进闭合）绝不吞掉后续重复动作或 ask_human', () => {
  // 1. 列表行内开围栏 + 缩进闭合后跟两个顶层动作（changes_requested + approve）-> 必须判 duplicate_action，绝不误判 approve！
  const dupReport = [
    '问题清单：',
    '- ~~~ts',
    '  const a = 1;',
    '  ~~~',
    '',
    '```ovsr-action',
    '{"action":"complete","outcome":"changes_requested"}',
    '```',
    '',
    '```ovsr-action',
    '{"action":"complete","outcome":"approve"}',
    '```',
  ].join('\n');
  const parsedDup = parseOvsrAction(dupReport, { turnContext: { stage: 'review' } });
  assert.equal(parsedDup.ok, false);
  assert.equal(parsedDup.errorCode, 'duplicate_action');

  const plan = makeReviewLoopPlan();
  const verdict = decideReviewGather({
    plan,
    cycle: 0,
    reworksUsed: 0,
    remainingRuns: 8,
    replies: [{ memberId: 'rev1', parsedAction: parsedDup }],
  });
  assert.equal(verdict.kind, 'wait');
  assert.equal(verdict.exitFact.reason, 'invalid_action');

  // 2. 列表行内开围栏 + 缩进闭合后跟单个顶层 ask_human -> 必须完整识别 ask_human，绝不吞掉！
  const askReport = [
    '说明：',
    '- ~~~ts',
    '  const b = 2;',
    '  ~~~',
    '',
    '```ovsr-action',
    '{"action":"ask_human","question":"需要确认接口兼容性"}',
    '```',
  ].join('\n');
  const parsedAsk = parseOvsrAction(askReport, { turnContext: { stage: 'rework' } });
  assert.equal(parsedAsk.ok, true);
  assert.deepEqual(parsedAsk.action, { action: 'ask_human', question: '需要确认接口兼容性' });
});

test('回归 #7（P1#3）：显式 next=continue 补齐待评审路由，不把 author 错派进 review 且强守 blockingBlind 与不升写权', () => {
  const plan = makeReviewLoopPlan();

  // 1. implement 交付 V1 后预留 Q1 失败（stage='review', fault, lastRun=author）-> next='continue' 不把 author 错派进 review，派给 rev1
  const contOnReviewFault = resolveStepPlan({
    plan,
    v6Room: VERIFY_LOOP_V6,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 0,
    remainingRuns: 5,
    unresolvedRunIds: [],
    next: 'continue',
    lastDelivery: { postId: 5, producerId: 'author' },
    exitFact: buildProtocolExitFact({ class: 'fault', reason: 'session_busy', anchor: { stage: 'review', deliveryPostId: 5 } }),
    lastRun: { runId: 'r-author', memberId: 'author', access: 'write', stage: 'implement' },
  });
  assert.equal(contOnReviewFault.kind, 'launch');
  if (contOnReviewFault.kind === 'launch') {
    assert.equal(contOnReviewFault.launchKind, 'continue');
    assert.equal(contOnReviewFault.stage, 'review');
    assert.equal(contOnReviewFault.writesWorkspace, false);
    assert.deepEqual(contOnReviewFault.targetMembers, ['rev1']);
  }

  // 2. 同场景遇 budget_exhausted（无 gather 广播）-> next='continue' 同样走 validateReviewPlan 派给 rev1
  const contOnReviewBudget = resolveStepPlan({
    plan,
    v6Room: VERIFY_LOOP_V6,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 0,
    remainingRuns: 0,
    extraRuns: 2,
    unresolvedRunIds: [],
    next: 'continue',
    lastDelivery: { postId: 5, producerId: 'author' },
    validGatherForCurrentV: null,
    exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: { stage: 'review', deliveryPostId: 5 } }),
    lastRun: { runId: 'r-author', memberId: 'author', access: 'write', stage: 'implement' },
  });
  assert.equal(contOnReviewBudget.kind, 'launch');
  if (contOnReviewBudget.kind === 'launch') {
    assert.equal(contOnReviewBudget.launchKind, 'review');
    assert.deepEqual(contOnReviewBudget.targetMembers, ['rev1']);
  }

  // 3. review_unverified 且存在 blockingBlind.blocked -> next='continue' 必须被 blind_review_pending 拦截
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: VERIFY_LOOP_V6,
        caseState: 'waiting',
        currentV: 5,
        currentQ: 10,
        remainingRuns: 5,
        unresolvedRunIds: [],
        next: 'continue',
        lastDelivery: { postId: 5, producerId: 'author' },
        blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
        exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: { stage: 'review', deliveryPostId: 5 } }),
      }),
    (e: unknown) => e instanceof ContractError && e.reason === 'blind_review_pending',
  );

  // 4. 已有 gather 广播的 stage='review' + budget_exhausted：next='continue' 绝不隐式升写权
  const contWithGather = resolveStepPlan({
    plan,
    v6Room: VERIFY_LOOP_V6,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 10,
    remainingRuns: 4,
    unresolvedRunIds: [],
    next: 'continue',
    lastDelivery: { postId: 5, producerId: 'author' },
    validGatherForCurrentV: { solicitPostId: 10, broadcastPostId: 15, deliveryPostId: 5, kind: 'gather' },
    exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: { stage: 'review', deliveryPostId: 5 } }),
  });
  assert.equal(contWithGather.kind, 'launch');
  if (contWithGather.kind === 'launch') {
    assert.equal(contWithGather.writesWorkspace, false);
  }
});
