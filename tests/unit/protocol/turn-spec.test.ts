// tests/unit/protocol/turn-spec.test.ts — 单源 CompiledTurnSpec（首轮/单回合编译）与 maxRuns 1..64 / 历史 65..100 兼容单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  LEGACY_MAX_CASE_RUNS,
  MAX_CASE_RUNS,
  compileCasePlan,
  compileInitialTurnSpec,
  compileRunTurnSpec,
  computeTurnBudgetRequirement,
  isMemberEligibleForInitialCaseThread,
  normalizeSingleDispatch,
  resolveCodexEphemeralPolicy,
} from '@ovsr/protocol';
import { buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';

test('compileInitialTurnSpec：4 模板首轮阶段、目标席、写权、盲审、配对预算、历史可见性与会话寿命单源对齐', () => {
  // 1. single (read & write)
  const singleRead = compileCasePlan({
    template: 'single',
    brief: '只读核查',
    members: [{ id: 'w1', workerId: 'agy-acp', purpose: 'research', access: 'read' }],
  });
  const sReadSpec = compileInitialTurnSpec(singleRead);
  assert.equal(sReadSpec.stage, 'single');
  assert.deepEqual(sReadSpec.targetMembers, ['w1']);
  assert.equal(sReadSpec.access, 'read');
  assert.equal(sReadSpec.writesWorkspace, false);
  assert.equal(sReadSpec.blindIsolated, false);
  assert.equal(sReadSpec.forceIndependentSession, false);
  assert.equal(sReadSpec.needsSolicit, false);
  assert.equal(sReadSpec.historyVisibility, 'required_only');
  assert.equal(sReadSpec.sessionLifespan, 'ephemeral');
  assert.equal(sReadSpec.allowSessionResume, false);
  assert.equal(sReadSpec.directBudget, 1);
  assert.equal(sReadSpec.reviewReserve, 0);
  assert.equal(sReadSpec.requiredBudget, 1);
  assert.deepEqual(sReadSpec.caseThreadEligibleMembers, ['w1']);
  assert.equal(sReadSpec.retention, 'close');

  const singleWrite = compileCasePlan({
    template: 'single',
    brief: '实现补丁',
    members: [{ id: 'w1', workerId: 'agy-acp', purpose: 'implement', access: 'write' }],
  });
  const sWriteSpec = compileInitialTurnSpec(singleWrite);
  assert.equal(sWriteSpec.access, 'write');
  assert.equal(sWriteSpec.writesWorkspace, true);
  assert.equal(sWriteSpec.reviewReserve, 0);
  assert.equal(sWriteSpec.requiredBudget, 1);

  // 2. consult (非盲 vs 盲咨)
  const consultOpen = compileCasePlan({
    template: 'consult',
    brief: '开放咨询',
    independentReview: false,
    members: [
      { id: 'a1', workerId: 'agy-acp', canAsk: ['a2'] },
      { id: 'a2', workerId: 'codex-gpt' },
    ],
  });
  const cOpenSpec = compileInitialTurnSpec(consultOpen);
  assert.equal(cOpenSpec.stage, 'consult');
  assert.deepEqual(cOpenSpec.targetMembers, ['a1', 'a2']);
  assert.equal(cOpenSpec.access, 'read');
  assert.equal(cOpenSpec.writesWorkspace, false);
  assert.equal(cOpenSpec.blindIsolated, false);
  assert.equal(cOpenSpec.forceIndependentSession, false);
  assert.equal(cOpenSpec.needsSolicit, true);
  assert.equal(cOpenSpec.historyVisibility, 'public_history');
  assert.equal(cOpenSpec.sessionLifespan, 'persistent_reuse');
  assert.equal(cOpenSpec.allowSessionResume, true);
  assert.equal(cOpenSpec.directBudget, 2);
  assert.equal(cOpenSpec.requiredBudget, 2);
  assert.deepEqual(cOpenSpec.caseThreadEligibleMembers, ['a1', 'a2']);
  assert.equal(cOpenSpec.allowedActions.askPeer, true);

  const consultBlind = compileCasePlan({
    template: 'consult',
    brief: '盲咨',
    independentReview: true,
    members: [
      { id: 'a1', workerId: 'agy-acp', canAsk: ['a2'] },
      { id: 'a2', workerId: 'codex-gpt' },
    ],
  });
  const cBlindSpec = compileInitialTurnSpec(consultBlind);
  assert.equal(cBlindSpec.blindIsolated, true);
  assert.equal(cBlindSpec.forceIndependentSession, true);
  assert.equal(cBlindSpec.needsSolicit, true);
  assert.equal(cBlindSpec.historyVisibility, 'isolated');
  // W4：支持自动复用的驱动（agy-acp/codex-gpt）首轮盲审使用 isolated_seed，保留独立可续聊锚点供广播后 self_only 增量复核
  assert.equal(cBlindSpec.sessionLifespan, 'isolated_seed');
  assert.equal(cBlindSpec.allowSessionResume, false);
  assert.deepEqual(cBlindSpec.caseThreadEligibleMembers, []);
  assert.equal(cBlindSpec.allowedActions.askPeer, false);
  assert.equal(cBlindSpec.allowedActions.inlinePeer, false);

  // 3. review_loop（首轮 implement：写权 + reviewers 配对预算）
  const reviewLoop = compileCasePlan({
    template: 'review_loop',
    brief: '写审闭环',
    members: [
      { id: 'author', role: 'author', workerId: 'agy-acp', canAsk: ['rev1'] },
      { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
      { id: 'rev2', role: 'reviewer', workerId: 'agy-acp' },
    ],
  });
  const rlSpec = compileInitialTurnSpec(reviewLoop);
  assert.equal(rlSpec.stage, 'implement');
  assert.deepEqual(rlSpec.targetMembers, ['author']);
  assert.equal(rlSpec.access, 'write');
  assert.equal(rlSpec.writesWorkspace, true);
  assert.equal(rlSpec.stagePurposeOverride, 'implement');
  assert.equal(rlSpec.initialCycle, 0);
  assert.equal(rlSpec.initialRound, 1);
  assert.equal(rlSpec.blindIsolated, false);
  assert.equal(rlSpec.needsSolicit, false);
  assert.equal(rlSpec.historyVisibility, 'required_only');
  assert.equal(rlSpec.sessionLifespan, 'persistent_reuse');
  assert.equal(rlSpec.allowSessionResume, false); // implement 首轮强制 fresh seed
  assert.equal(rlSpec.directBudget, 1);
  assert.equal(rlSpec.reviewReserve, 2);
  assert.equal(rlSpec.requiredBudget, 3);
  assert.deepEqual(rlSpec.caseThreadEligibleMembers, ['author']);

  // 4. salon（blind_parallel -> isolated_seed vs sequential -> public_history/persistent_reuse）
  const salonBlind = compileCasePlan({
    template: 'salon',
    brief: '盲写圆桌',
    startMode: 'blind_parallel',
    members: [
      { id: 'p1', role: 'peer', workerId: 'agy-acp' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
      { id: 'adv', role: 'advisor', workerId: 'agy-acp' },
    ],
  });
  const sbSpec = compileInitialTurnSpec(salonBlind);
  assert.equal(sbSpec.stage, 'salon_blind');
  assert.deepEqual(sbSpec.targetMembers, ['p1', 'p2']);
  assert.equal(sbSpec.access, 'read');
  assert.equal(sbSpec.blindIsolated, true);
  assert.equal(sbSpec.forceIndependentSession, true);
  assert.equal(sbSpec.needsSolicit, true);
  assert.equal(sbSpec.initialRound, 1);
  assert.equal(sbSpec.historyVisibility, 'isolated');
  assert.equal(sbSpec.sessionLifespan, 'isolated_seed');
  assert.equal(sbSpec.allowSessionResume, false);
  assert.deepEqual(sbSpec.caseThreadEligibleMembers, []);

  const salonSeq = compileCasePlan({
    template: 'salon',
    brief: '顺序圆桌',
    startMode: 'sequential',
    members: [
      { id: 'p1', role: 'peer', workerId: 'agy-acp' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
    ],
  });
  const ssSpec = compileInitialTurnSpec(salonSeq);
  assert.equal(ssSpec.stage, 'salon_turn');
  assert.deepEqual(ssSpec.targetMembers, ['p1']);
  assert.equal(ssSpec.blindIsolated, false);
  assert.equal(ssSpec.needsSolicit, false);
  assert.equal(ssSpec.initialRound, 1);
  assert.equal(ssSpec.historyVisibility, 'public_history');
  assert.equal(ssSpec.sessionLifespan, 'persistent_reuse');
  assert.equal(ssSpec.allowSessionResume, true);
  assert.deepEqual(ssSpec.caseThreadEligibleMembers, ['p1']);
});

test('compileRunTurnSpec：单回合盲审隔离、3 态会话寿命、4 态历史可见性与动作资格边界', () => {
  const rlPlan = compileCasePlan({
    template: 'review_loop',
    brief: '写审闭环',
    members: [
      { id: 'author', role: 'author', workerId: 'agy-acp', canAsk: ['rev1'], canHandover: [] },
      { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt', canAsk: ['author'] },
    ],
  });
  const author = rlPlan.members[0]!;
  const rev1 = rlPlan.members[1]!;

  // 正式首轮盲审 review（支持自动复用驱动）-> isolated + isolated_seed + 禁止同行通信；显式重试仍强制 ephemeral
  const revSpec = compileRunTurnSpec({
    plan: rlPlan,
    member: rev1,
    memberId: rev1.id,
    access: 'read',
    turnContext: { stage: 'review', deliveryPostId: 10, cycle: 0 },
  });
  assert.equal(revSpec.blindIsolated, true);
  assert.equal(revSpec.forceIndependentSession, true);
  assert.equal(revSpec.historyVisibility, 'isolated');
  assert.equal(revSpec.sessionLifespan, 'isolated_seed');
  assert.equal(revSpec.allowSessionResume, false);
  assert.equal(revSpec.allowedActions.askPeer, false);
  assert.equal(revSpec.allowedActions.inlinePeer, false);

  const revRetrySpec = compileRunTurnSpec({
    plan: rlPlan,
    member: rev1,
    memberId: rev1.id,
    access: 'read',
    turnContext: { stage: 'review', deliveryPostId: 10, cycle: 0 },
    explicitReviewRetry: true,
  });
  assert.equal(revRetrySpec.sessionLifespan, 'ephemeral');
  assert.equal(revRetrySpec.blindIsolated, true);

  // review 阶段非正式 continue（只读续谈）-> 不再盲审隔离，但 sessionLifespan 仍保 ephemeral 防跨轮复用
  const revContSpec = compileRunTurnSpec({
    plan: rlPlan,
    member: rev1,
    memberId: rev1.id,
    access: 'read',
    turnContext: { stage: 'review' },
    resumeKind: 'continue',
  });
  assert.equal(revContSpec.blindIsolated, false);
  assert.equal(revContSpec.forceIndependentSession, false);
  assert.equal(revContSpec.historyVisibility, 'required_only');
  assert.equal(revContSpec.sessionLifespan, 'ephemeral');
  assert.equal(revContSpec.allowedActions.askPeer, true);

  // rework 写轮 -> required_only + persistent_reuse + allowSessionResume + reviewReserve=1
  const reworkSpec = compileRunTurnSpec({
    plan: rlPlan,
    member: author,
    memberId: author.id,
    access: 'write',
    turnContext: { stage: 'rework', cycle: 1, broadcastPostId: 20 },
  });
  assert.equal(reworkSpec.blindIsolated, false);
  assert.equal(reworkSpec.historyVisibility, 'required_only');
  assert.equal(reworkSpec.sessionLifespan, 'persistent_reuse');
  assert.equal(reworkSpec.allowSessionResume, true);
  assert.equal(reworkSpec.reviewReserve, 1);
  assert.equal(reworkSpec.requiredBudget, 2);
  assert.equal(reworkSpec.allowedActions.inlinePeer, true);

  // implement 经 ask_return 返航允许接续原会话，且消费既有 returnHold（directBudget=0，仅保留 reviewers=1）
  const implReturnSpec = compileRunTurnSpec({
    plan: rlPlan,
    member: author,
    memberId: author.id,
    access: 'write',
    turnContext: { stage: 'implement', via: 'ask_return' },
  });
  assert.equal(implReturnSpec.sessionLifespan, 'persistent_reuse');
  assert.equal(implReturnSpec.allowSessionResume, true);
  assert.equal(implReturnSpec.historyVisibility, 'required_only');
  assert.equal(implReturnSpec.directBudget, 0);
  assert.equal(implReturnSpec.reviewReserve, 1);
  assert.equal(implReturnSpec.requiredBudget, 1);

  // ask_reply 与轮内子 Run -> ephemeral + forceIndependentSession + 深度 1 禁同行通信
  const askReplySpec = compileRunTurnSpec({
    plan: rlPlan,
    member: rev1,
    memberId: rev1.id,
    access: 'read',
    turnContext: { stage: 'rework', via: 'ask_reply' },
  });
  assert.equal(askReplySpec.blindIsolated, false);
  assert.equal(askReplySpec.forceIndependentSession, true);
  assert.equal(askReplySpec.sessionLifespan, 'ephemeral');
  assert.equal(askReplySpec.historyVisibility, 'required_only');
  assert.equal(askReplySpec.allowedActions.complete, false);
  assert.equal(askReplySpec.allowedActions.askHuman, true);
  assert.equal(askReplySpec.allowedActions.askPeer, false);

  const inlineChildSpec = compileRunTurnSpec({
    plan: rlPlan,
    member: rev1,
    memberId: rev1.id,
    access: 'read',
    turnContext: { stage: 'rework', via: 'ask_reply' },
    isInlineChild: true,
  });
  assert.equal(inlineChildSpec.allowedActions.askHuman, false);
  assert.equal(inlineChildSpec.allowedActions.complete, false);

  // salon_blind 正常首轮 isolated_seed vs 显式重试 ephemeral
  const salonPlan = compileCasePlan({
    template: 'salon',
    brief: '圆桌',
    members: [
      { id: 'p1', role: 'peer', workerId: 'agy-acp' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
    ],
  });
  const sbSeed = compileRunTurnSpec({
    plan: salonPlan,
    member: salonPlan.members[0]!,
    memberId: 'p1',
    turnContext: { stage: 'salon_blind', round: 1 },
  });
  assert.equal(sbSeed.sessionLifespan, 'isolated_seed');
  assert.equal(sbSeed.blindIsolated, true);
  assert.equal(sbSeed.historyVisibility, 'isolated');

  const sbRetry = compileRunTurnSpec({
    plan: salonPlan,
    member: salonPlan.members[0]!,
    memberId: 'p1',
    turnContext: { stage: 'salon_blind', round: 1 },
    explicitReviewRetry: true,
  });
  assert.equal(sbRetry.sessionLifespan, 'ephemeral');
  assert.equal(sbRetry.blindIsolated, true);

  // consult 显式 independentBlind:false 覆盖 plan.independentReview:true
  const nonBlindConsult = compileRunTurnSpec({
    plan: rlPlan,
    member: author,
    memberId: 'author',
    turnContext: { stage: 'consult' },
    runIndependentBlind: false,
  });
  assert.equal(nonBlindConsult.blindIsolated, false);
  assert.equal(nonBlindConsult.historyVisibility, 'public_history');
  assert.equal(nonBlindConsult.sessionLifespan, 'persistent_reuse');

  // 预留 4 态历史可见性 self_only 与正交 retention='standby'
  const selfOnlySpec = compileRunTurnSpec({
    plan: salonPlan,
    member: salonPlan.members[0]!,
    memberId: 'p1',
    turnContext: { stage: 'salon_turn', round: 2 },
    historyScope: 'self_only',
  });
  assert.equal(selfOnlySpec.historyVisibility, 'self_only');

  const standbySingle = compileRunTurnSpec({
    template: 'single',
    memberId: 'm1',
    access: 'read',
    turnContext: { stage: 'single' },
    retention: 'standby',
  });
  assert.equal(standbySingle.sessionLifespan, 'persistent_reuse');
  assert.equal(standbySingle.allowSessionResume, true);
  assert.equal(standbySingle.retention, 'standby');

  // 预算辅助与 Case 线程资格辅助单源一致
  assert.deepEqual(
    computeTurnBudgetRequirement({
      template: 'review_loop',
      stage: 'rework',
      writesWorkspace: true,
      targetCount: 1,
      reviewerCount: 2,
      consumesReturnHold: true,
    }),
    { directBudget: 0, reviewReserve: 2, requiredBudget: 2 },
  );
  assert.equal(
    isMemberEligibleForInitialCaseThread({
      template: 'salon',
      caseConfig: { startMode: 'blind_parallel' },
      rosterMembers: [{ id: 'p1', role: 'peer' }],
      memberId: 'p1',
    }),
    false,
  );
  assert.equal(
    isMemberEligibleForInitialCaseThread({
      template: 'salon',
      caseConfig: { startMode: 'sequential' },
      rosterMembers: [{ id: 'adv', role: 'advisor' }, { id: 'p1', role: 'peer' }],
      memberId: 'p1',
    }),
    true,
  );
});

test('maxRuns 统一 1..64 与历史 65..100 读取/重放兼容（协议层 + 工具 Schema）', () => {
  assert.equal(MAX_CASE_RUNS, 64);
  assert.equal(LEGACY_MAX_CASE_RUNS, 100);

  // 工具 Schema 协作房间 open 入口统一 maximum = 64
  const defs = buildCanonicalToolDefinitions('next');
  const caseOpenBranch = (defs.find((d) => d.name === 'overseer_case')!.inputSchema.oneOf ?? [])[0] as {
    readonly properties?: Record<string, Record<string, unknown>>;
  };
  assert.equal(caseOpenBranch.properties?.['maxRuns']?.['maximum'], 64);

  // normalizeSingleDispatch：默认 1..64，拒收 65；allowLegacyMaxRuns:true 保留 65..100 不截断、仍拒 101
  assert.equal(normalizeSingleDispatch({ brief: 'ok', maxRuns: 64 }).maxRuns, 64);
  assert.throws(
    () => normalizeSingleDispatch({ brief: 'over', maxRuns: 65 }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'invalid_max_runs',
  );
  const legacySingle = normalizeSingleDispatch(
    { brief: 'legacy-replay', maxRuns: 85 },
    { allowLegacyMaxRuns: true },
  );
  assert.equal(legacySingle.maxRuns, 85);
  assert.ok(legacySingle.canonicalIntent.includes('"maxRuns":85'));
  assert.throws(
    () => normalizeSingleDispatch({ brief: 'too-big', maxRuns: 101 }, { allowLegacyMaxRuns: true }),
    (err: unknown) => err instanceof ContractError && err.reason === 'invalid_max_runs',
  );

  // compileCasePlan：严格新建 1..64；strict:false 与 allowLegacyMaxRuns:true 保留 65..100 不截断、仍拒 101
  const basePlanInput = {
    template: 'consult' as const,
    brief: '预算边界',
    members: [{ id: 'a1', workerId: 'agy-acp' }],
  };
  assert.equal(compileCasePlan({ ...basePlanInput, maxRuns: 64 }).maxRuns, 64);
  assert.throws(
    () => compileCasePlan({ ...basePlanInput, maxRuns: 65 }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'invalid_max_runs',
  );
  assert.equal(
    compileCasePlan({ ...basePlanInput, maxRuns: 92 }, { strict: false }).maxRuns,
    92,
  );
  assert.equal(
    compileCasePlan({ ...basePlanInput, maxRuns: 92 }, { allowLegacyMaxRuns: true }).maxRuns,
    92,
  );
  assert.throws(
    () => compileCasePlan({ ...basePlanInput, maxRuns: 101 }, { strict: false }),
    (err: unknown) => err instanceof ContractError && err.reason === 'invalid_max_runs',
  );
});

test('盲审回归：写席交接目标过滤、ask_return 预算不重复计费、会话寿命与 codex-policy 单源一致', () => {
  // 1. review_loop 写席 canHandover:true 绝不包含只读评审席/顾问席，仅保留可写 producers；只读续谈则放行原白名单
  const rlSingleProducer = compileCasePlan({
    template: 'review_loop',
    brief: '单作者写席交接过滤',
    members: [
      { id: 'author', role: 'author', workerId: 'agy-acp', canHandover: true },
      { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
    ],
  });
  const rlSingleInit = compileInitialTurnSpec(rlSingleProducer);
  assert.deepEqual(rlSingleInit.allowedActions.allowedHandoverTargets, []);
  assert.equal(rlSingleInit.allowedActions.handover, false);

  const rlMultiProducer = compileCasePlan({
    template: 'review_loop',
    brief: '双作者写席交接过滤',
    members: [
      { id: 'author1', role: 'author', workerId: 'agy-acp', canHandover: true },
      { id: 'author2', role: 'author', workerId: 'agy-acp' },
      { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
    ],
  });
  const rlMultiInit = compileInitialTurnSpec(rlMultiProducer);
  assert.deepEqual(rlMultiInit.allowedActions.allowedHandoverTargets, ['author2']);
  assert.equal(rlMultiInit.allowedActions.handover, true);

  const rlReadCont = compileRunTurnSpec({
    plan: rlSingleProducer,
    member: rlSingleProducer.members[0]!,
    memberId: 'author',
    access: 'read',
    turnContext: { stage: 'rework', cycle: 1 },
    resumeKind: 'continue',
  });
  assert.deepEqual(rlReadCont.allowedActions.allowedHandoverTargets, ['rev1']);
  assert.equal(rlReadCont.allowedActions.handover, true);

  // 2. ask_return 预算消费既有 hold（写席 1 评审仅需 reviewReserve=1；只读席需 0）
  const readReturn = compileRunTurnSpec({
    template: 'salon',
    memberId: 'p1',
    access: 'read',
    turnContext: { stage: 'salon_turn', via: 'ask_return', round: 1 },
  });
  assert.equal(readReturn.directBudget, 0);
  assert.equal(readReturn.reviewReserve, 0);
  assert.equal(readReturn.requiredBudget, 0);

  // 3. Codex 会话寿命严格对齐 resolveCodexEphemeralPolicy（覆盖评审表全部 3 类反例）
  // 3a. 非盲 consult + codexDefaultEphemeral:true -> ephemeral
  const consultCodexDef = compileCasePlan({
    template: 'consult',
    brief: '非盲默认临时',
    independentReview: false,
    codexDefaultEphemeral: true,
    members: [{ id: 'a1', workerId: 'codex-gpt' }],
  });
  const consultInit = compileInitialTurnSpec(consultCodexDef);
  const consultRun = compileRunTurnSpec({
    plan: consultCodexDef,
    member: consultCodexDef.members[0]!,
    memberId: 'a1',
    turnContext: { stage: 'consult' },
  });
  const consultExpected = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'consult',
    stage: 'consult',
    caseConfig: { codexDefaultEphemeral: true, independentReview: false },
  });
  assert.equal(consultExpected.ephemeral, true);
  assert.equal(consultInit.sessionLifespan, 'ephemeral');
  assert.equal(consultRun.sessionLifespan, 'ephemeral');
  assert.equal(consultRun.codexPolicy?.reason, consultExpected.reason);

  // 3b. single + ephemeral:false -> persistent_reuse（W2 retention='close' 下仍不自动复用 allowSessionResume=false）
  const singleCodexPersist = compileCasePlan({
    template: 'single',
    brief: '单发显式持久',
    ephemeral: false,
    members: [{ id: 'm1', workerId: 'codex-gpt', access: 'read' }],
  });
  const singleInit = compileInitialTurnSpec(singleCodexPersist);
  const singleRun = compileRunTurnSpec({
    plan: singleCodexPersist,
    member: singleCodexPersist.members[0]!,
    memberId: 'm1',
    turnContext: { stage: 'single' },
  });
  const singleExpected = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'single',
    stage: 'single',
    caseConfig: { ephemeral: false },
  });
  assert.equal(singleExpected.ephemeral, false);
  assert.equal(singleInit.sessionLifespan, 'persistent_reuse');
  assert.equal(singleRun.sessionLifespan, 'persistent_reuse');
  assert.equal(singleRun.allowSessionResume, false);
  assert.equal(singleRun.codexPolicy?.reason, singleExpected.reason);

  // 3c. salon 盲写 + ephemeral:true -> ephemeral（绝非 isolated_seed）
  const salonBlindEph = compileCasePlan({
    template: 'salon',
    brief: '圆桌盲写显式临时',
    startMode: 'blind_parallel',
    ephemeral: true,
    members: [
      { id: 'p1', role: 'peer', workerId: 'codex-gpt' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
    ],
  });
  const salonInit = compileInitialTurnSpec(salonBlindEph);
  const salonRun = compileRunTurnSpec({
    plan: salonBlindEph,
    member: salonBlindEph.members[0]!,
    memberId: 'p1',
    turnContext: { stage: 'salon_blind', round: 1 },
  });
  const salonExpected = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'salon',
    stage: 'salon_blind',
    caseConfig: { ephemeral: true },
  });
  assert.equal(salonExpected.ephemeral, true);
  assert.equal(salonInit.sessionLifespan, 'ephemeral');
  assert.equal(salonRun.sessionLifespan, 'ephemeral');
  assert.equal(salonRun.codexPolicy?.reason, salonExpected.reason);

  // 3d. salon 盲写已有持久历史 -> ephemeral (salon_blind_prior_exists)
  const salonNormal = compileCasePlan({
    template: 'salon',
    brief: '圆桌盲写已有持久历史',
    startMode: 'blind_parallel',
    members: [
      { id: 'p1', role: 'peer', workerId: 'codex-gpt' },
      { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
    ],
  });
  const salonWithPrior = compileRunTurnSpec({
    plan: salonNormal,
    member: salonNormal.members[0]!,
    memberId: 'p1',
    turnContext: { stage: 'salon_blind', round: 1 },
    hasPriorPersistentHistory: true,
  });
  assert.equal(salonWithPrior.sessionLifespan, 'ephemeral');
  assert.equal(salonWithPrior.codexPolicy?.reason, 'salon_blind_prior_exists');
});
