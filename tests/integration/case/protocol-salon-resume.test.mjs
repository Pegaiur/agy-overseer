// 圆桌（salon）协议主流程集成测试：blind_parallel 禁早停与齐卷仲裁、unanimous 合议、顺序轮 handover 席位保持与多人 targetMembers 拒收。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { CASE_CONTEXT_BUILDER, actionBlock } from '../../support/case-protocol.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

test('salon_blind 首轮禁单席/全席 complete 早停，actionError 优先于 ask_human，ask_human 齐卷转 needs_ruling', async (t) => {
  const runBlind = async (name, onStart) => {
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({ id: 'agy-acp', onStart })],
    });
    const res = await h.startCase({
      input: {
        action: 'start', requestId: `req-sal-blind-${name}`, template: 'salon', startMode: 'blind_parallel', maxRuns: 6, brief: name, projectPath: withTempDir(t, `ovsr-sal-b-${name}-`),
        members: [
          { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.assertIdle();
    return h.store.getCase(res.receipt.caseId);
  };

  const seenRounds = [];
  const cA = await runBlind('no-stop', async (spec, ctx, { finish }) => {
    seenRounds.push({ memberId: spec.memberId, phase: spec.input?.phase, round: spec.input?.turnContext?.round });
    await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
    finish({ status: 'completed', reportText: `同意${actionBlock({ action: 'complete' })}` });
  });
  assert.ok(seenRounds.some((r) => r.phase === 'salon_turn' && r.round === 2));
  assert.equal(cA.exit.class, 'converged');
  assert.equal(cA.exit.reason, 'salon_converged');

  const cB = await runBlind('err-first', async (spec, ctx, { finish }) => {
    await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
    finish({ status: 'completed', reportText: spec.memberId === 's1' ? 'bad\n\n```ovsr-action\n{bad\n```' : `请问${actionBlock({ action: 'ask_human', question: 'Q?' })}` });
  });
  assert.equal(cB.exit.reason, 'invalid_action');
  assert.equal(cB.posts.filter((p) => p.kind === 'broadcast').length, 1);

  const cC = await runBlind('ask', async (spec, ctx, { finish }) => {
    await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
    finish({ status: 'completed', reportText: spec.memberId === 's1' ? `请拍板${actionBlock({ action: 'ask_human', question: '怎么选?' })}` : `同意${actionBlock({ action: 'complete' })}` });
  });
  assert.equal(cC.exit.reason, 'ask_human');
  assert.deepEqual(cC.exit.anchor.askerMemberIds, ['s1']);
  assert.equal(cC.exit.anchor.questionPostIds.length, 1);
});

test('salon unanimous 合议（排除顾问/普通完成清零）、explicit/maxRounds 与跨段续接原轮次下一席', async (t) => {
  const seq = [];
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_blind') return finish({ status: 'completed', reportText: `盲写-${spec.memberId}` });
        const round = spec.input?.turnContext?.round;
        seq.push(`${spec.memberId}@r${round}`);
        if (round === 2 && spec.memberId === 's1') return finish({ status: 'completed', reportText: `同意${actionBlock({ action: 'complete' })}` });
        if (round === 2 && spec.memberId === 's2') return finish({ status: 'completed', reportText: '还有疑问，普通发言' });
        if (round === 3 && spec.memberId === 's1') return finish({ status: 'completed', reportText: `再同意${actionBlock({ action: 'complete' })}` });
        if (round === 3 && spec.memberId === 's2') return finish({ status: 'completed', reportText: '无尾块隐式完成' });
        finish({ status: 'completed', reportText: `正式同意${actionBlock({ action: 'complete' })}` });
      },
    })],
  });
  const resA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-sal-unan', template: 'salon', startMode: 'blind_parallel', maxRuns: 10, brief: 'unanimous', projectPath: withTempDir(t, 'ovsr-proto-sal-unan-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const cA = hA.store.getCase(resA.receipt.caseId);
  assert.equal(cA.exit.reason, 'salon_converged');
  assert.deepEqual(seq, ['s1@r2', 's2@r2', 's1@r3', 's2@r3', 's1@r4', 's2@r4']);
  assert.equal(cA.runs.some((r) => r.memberId === 'adv'), false);

  // maxRounds: 3 公开轮预算耗尽续接 s2@r3，且 explicit 允许单席收口
  const turnSeq = [];
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_turn') turnSeq.push(`${spec.memberId}@r${spec.input?.turnContext?.round}`);
        finish({ status: 'completed', reportText: spec.rawPrompt.includes('EXPLICIT') && spec.input?.phase === 'salon_turn' ? `收口${actionBlock({ action: 'complete' })}` : `发言 ${spec.memberId}` });
      },
    })],
  });
  const resB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-sal-maxr-res', template: 'salon', startMode: 'blind_parallel', maxRounds: 3, maxRuns: 5, brief: 'r3s1 耗尽续 s2@r3', projectPath: withTempDir(t, 'ovsr-sal-r3-'),
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const cBWait = hB.store.getCase(resB.receipt.caseId);
  assert.equal(cBWait.exit.reason, 'budget_exhausted');
  assert.deepEqual(turnSeq, ['s1@r2', 's2@r2', 's1@r3']);
  await hB.resume({ requestId: 'req-sal-maxr-go', caseId: cBWait.id, expectedRevision: cBWait.revision, extraRuns: 1 });
  await hB.assertIdle();
  assert.deepEqual(turnSeq, ['s1@r2', 's2@r2', 's1@r3', 's2@r3']);
  assert.equal(hB.store.getCase(cBWait.id).exit.reason, 'max_rounds_reached');

  const resC = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-sal-expl', template: 'salon', startMode: 'blind_parallel', salonEnd: 'explicit', maxRuns: 6, brief: 'EXPLICIT', projectPath: withTempDir(t, 'ovsr-sal-expl-'),
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  assert.equal(hB.store.getCase(resC.receipt.caseId).exit.reason, 'salon_completed');
});

test('salon 顺序轮 handover 席位保持与 ask_return 归 reply 跨段保留 unanimous 合议票', async (t) => {
  // A) s1(0) -> s2(1) -> handover advisor -> ask_human -> answer_human -> s3(2)
  const seqA = [];
  let advisorAsked = false;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        seqA.push(`${spec.memberId}@r${spec.input?.turnContext?.round}:s${spec.input?.seatIndex}`);
        if (spec.memberId === 's2' && spec.input?.phase === 'salon_turn') return finish({ status: 'completed', reportText: `交棒顾问${actionBlock({ action: 'handover', to: 'adv', nextStep: '建议' })}` });
        if (spec.memberId === 'adv' && !advisorAsked) { advisorAsked = true; return finish({ status: 'completed', reportText: `拍板${actionBlock({ action: 'ask_human', question: '约束?' })}` }); }
        if (spec.memberId === 's3') return finish({ status: 'completed', reportText: `收口${actionBlock({ action: 'complete' })}` });
        finish({ status: 'completed', reportText: `发言 ${spec.memberId}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-sal-ho-adv', template: 'salon', startMode: 'sequential', salonEnd: 'explicit', maxRounds: 2, maxRuns: 8, brief: 'advisor 席位保持', projectPath: withTempDir(t, 'ovsr-sal-ho-adv-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['adv'] },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['adv'] },
        { id: 's3', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const cWait = hA.store.getCase(sA.receipt.caseId);
  assert.deepEqual(seqA, ['s1@r1:s0', 's2@r1:s1', 'adv@r1:s1']);
  await hA.resume({ requestId: 'req-sal-ho-adv-go', caseId: cWait.id, expectedRevision: cWait.revision, message: '继续' });
  await hA.assertIdle();
  assert.deepEqual(seqA, ['s1@r1:s0', 's2@r1:s1', 'adv@r1:s1', 'adv@r1:s1', 's3@r1:s2']);

  // B) s1(0) -> handover s2(1) -> s3(2)
  const seqB = [];
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        seqB.push(`${spec.memberId}@r${spec.input?.turnContext?.round}:s${spec.input?.seatIndex}`);
        if (spec.memberId === 's1') return finish({ status: 'completed', reportText: `交棒 s2${actionBlock({ action: 'handover', to: 's2', nextStep: '接棒' })}` });
        if (spec.memberId === 's3') return finish({ status: 'completed', reportText: `收口${actionBlock({ action: 'complete' })}` });
        finish({ status: 'completed', reportText: `发言 ${spec.memberId}` });
      },
    })],
  });
  await hB.startCase({
    input: {
      action: 'start', requestId: 'req-sal-ho-peer', template: 'salon', startMode: 'sequential', salonEnd: 'explicit', maxRounds: 2, maxRuns: 6, brief: 'peer 席位重算', projectPath: withTempDir(t, 'ovsr-sal-ho-peer-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['s2'] },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's3', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  assert.deepEqual(seqB, ['s1@r1:s0', 's2@r1:s1', 's3@r1:s2']);

  // C) ask_return 结算归 reply 且顺序 maxRounds=1 跨段保留 unanimousMembers（两席全 complete 收敛而非 max_rounds_reached）
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 's1' && spec.input?.phase === 'salon_turn') return finish({ status: 'completed', reportText: `问 s2${actionBlock({ action: 'ask_peer', to: ['s2'], question: '意见？' })}` });
        if (spec.input?.phase === 'ask_reply') return finish({ status: 'completed', reportText: 's2 答复' });
        finish({ status: 'completed', reportText: `${spec.memberId} 完成${actionBlock({ action: 'complete' })}` });
      },
    })],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start', requestId: 'req-sal-ret-unan', template: 'salon', startMode: 'sequential', salonEnd: 'unanimous', maxRounds: 1, maxRuns: 3, brief: '返航保票', projectPath: withTempDir(t, 'ovsr-sal-ret-unan-'),
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['s2'] },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const wC = hC.store.getCase(sC.receipt.caseId);
  assert.equal(wC.exit.reason, 'budget_exhausted');
  const retRun = wC.runs.find((r) => r.input?.phase === 'ask_return');
  assert.equal(wC.posts.some((p) => p.kind === 'reply' && p.sourceRunId === retRun.id), true);
  assert.equal(wC.posts.some((p) => p.kind === 'delivery' && p.sourceRunId === retRun.id), false);

  await hC.resume({ requestId: 'req-sal-ret-add1', caseId: wC.id, expectedRevision: wC.revision, extraRuns: 1 });
  await hC.assertIdle();
  const cEnd = hC.store.getCase(wC.id);
  assert.deepEqual(cEnd.runs.find((r) => r.memberId === 's2' && r.input?.phase === 'salon_turn').input.unanimousMembers, ['s1']);
  assert.equal(cEnd.exit.class, 'converged');
  assert.equal(cEnd.exit.reason, 'salon_converged');
});

test('TD-P0-3：顺序圆桌拒收多人 targetMembers，maxRounds 末席失败定向/默认恢复守恒 round 与同轮 unanimous 合议', async (t) => {
  // 1) maxRounds: 2，r1(s1,s2) 完成，r2 s1 显式 complete，r2 s2 失败 -> 多人拒收不改段/版本，单席定向恢复 s2 守恒 r2 并承接 s1 票
  const seqA = [];
  let s2FailOnce = true;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        const round = spec.input?.turnContext?.round;
        const seat = spec.input?.seatIndex;
        seqA.push(`${spec.memberId}@r${round}:s${seat}`);
        if (round === 2 && spec.memberId === 's1') {
          return finish({ status: 'completed', reportText: `r2 s1 同意${actionBlock({ action: 'complete' })}` });
        }
        if (round === 2 && spec.memberId === 's2' && s2FailOnce) {
          s2FailOnce = false;
          return finish({ status: 'failed', reason: 'transient_s2_fail' });
        }
        if (round === 2 && spec.memberId === 's2') {
          // 模拟普通发言不合议，验证完成后触发 max_rounds_reached 而非突破 maxRounds: 2 进入 r3
          return finish({ status: 'completed', reportText: 'r2 s2 补充观点' });
        }
        finish({ status: 'completed', reportText: `发言 ${spec.memberId}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-3-a',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 2,
      maxRuns: 8,
      brief: 'maxRounds=2 末席失败定向恢复',
      projectPath: withTempDir(t, 'ovsr-td-p0-3-a-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const wA = hA.store.getCase(sA.receipt.caseId);
  assert.equal(wA.exit.class, 'fault');
  assert.equal(wA.exit.reason, 'run_failed');
  assert.deepEqual(seqA, ['s1@r1:s0', 's2@r1:s1', 's1@r2:s0', 's2@r2:s1']);

  // 多人 targetMembers 在控制边界 Fail-Closed 拒收（不改 segment/revision）
  for (const [idx, nextOpt] of [undefined, 'continue'].entries()) {
    await rejectsContractError(
      () => hA.resume({
        requestId: `req-td-p0-3-multi-${idx}`,
        caseId: wA.id,
        expectedRevision: wA.revision,
        ...(nextOpt ? { next: nextOpt } : {}),
        targetMembers: ['s1', 's2'],
      }),
      ERROR_CODES.INVALID_INPUT,
      { reason: 'salon_single_target_only' },
    );
    const unchanged = hA.store.getCase(wA.id);
    assert.equal(unchanged.segment, wA.segment);
    assert.equal(unchanged.revision, wA.revision);
  }

  // 定向恢复 s2：必须守恒 round=2、seatIndex=1、承接 unanimous=['s1']，完成后触发 max_rounds_reached 不突破 maxRounds=2
  await hA.resume({
    requestId: 'req-td-p0-3-dir-s2',
    caseId: wA.id,
    expectedRevision: wA.revision,
    targetMembers: ['s2'],
  });
  await hA.assertIdle();
  const endA = hA.store.getCase(wA.id);
  assert.deepEqual(seqA, ['s1@r1:s0', 's2@r1:s1', 's1@r2:s0', 's2@r2:s1', 's2@r2:s1']);
  const retriedS2 = endA.runs.filter((r) => r.memberId === 's2').at(-1);
  assert.equal(retriedS2.input.turnContext.round, 2);
  assert.equal(retriedS2.input.seatIndex, 1);
  assert.deepEqual(retriedS2.input.unanimousMembers, ['s1']);
  assert.equal(endA.exit.reason, 'max_rounds_reached');

  // 2) 同场景默认自动恢复（省略 targetMembers）且 s2 显式 complete -> 承接同轮 s1 投票直接 salon_converged
  const seqB = [];
  let s2FailB = true;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        const round = spec.input?.turnContext?.round;
        seqB.push(`${spec.memberId}@r${round}:s${spec.input?.seatIndex}`);
        if (round === 2 && spec.memberId === 's1') {
          return finish({ status: 'completed', reportText: `同意${actionBlock({ action: 'complete' })}` });
        }
        if (round === 2 && spec.memberId === 's2' && s2FailB) {
          s2FailB = false;
          return finish({ status: 'failed', reason: 'transient_s2_fail_b' });
        }
        if (round === 2 && spec.memberId === 's2') {
          return finish({ status: 'completed', reportText: `同意收敛${actionBlock({ action: 'complete' })}` });
        }
        finish({ status: 'completed', reportText: '继续讨论' });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-3-b',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 2,
      maxRuns: 8,
      brief: '末席失败默认恢复承接 unanimous',
      projectPath: withTempDir(t, 'ovsr-td-p0-3-b-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const wB = hB.store.getCase(sB.receipt.caseId);
  await hB.resume({ requestId: 'req-td-p0-3-b-go', caseId: wB.id, expectedRevision: wB.revision });
  await hB.assertIdle();
  const endB = hB.store.getCase(wB.id);
  assert.deepEqual(seqB, ['s1@r1:s0', 's2@r1:s1', 's1@r2:s0', 's2@r2:s1', 's2@r2:s1']);
  assert.equal(endB.exit.class, 'converged');
  assert.equal(endB.exit.reason, 'salon_converged');

  // 3) 盲审回归：maxRounds:1, maxRuns:1 首席完成后预算耗尽，定向恢复首席会推进到 round=2 > maxRounds，必须在控制事务直接拒收不扣预算
  const seqC = [];
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        seqC.push(`${spec.memberId}@r${spec.input?.turnContext?.round}:s${spec.input?.seatIndex}`);
        finish({ status: 'completed', reportText: `发言 ${spec.memberId}` });
      },
    })],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-3-max1',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 1,
      maxRuns: 1,
      brief: 'maxRounds=1 禁定向恢复突破轮次',
      projectPath: withTempDir(t, 'ovsr-td-p0-3-max1-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const wC = hC.store.getCase(sC.receipt.caseId);
  assert.equal(wC.exit.reason, 'budget_exhausted');
  assert.deepEqual(seqC, ['s1@r1:s0']);

  await rejectsContractError(
    () => hC.resume({
      requestId: 'req-td-p0-3-max1-s1',
      caseId: wC.id,
      expectedRevision: wC.revision,
      extraRuns: 1,
      targetMembers: ['s1'],
    }),
    ERROR_CODES.INVALID_INPUT,
    { reason: 'max_rounds_reached' },
  );
  const afterRejected = hC.store.getCase(wC.id);
  assert.equal(afterRejected.segment, wC.segment);
  assert.equal(afterRejected.revision, wC.revision);
  assert.equal(afterRejected.remainingRuns, 0);
  assert.deepEqual(seqC, ['s1@r1:s0']);

  // 同场景定向恢复次席 s2 仍在 round=1 <= maxRounds，正常执行后收口 max_rounds_reached
  await hC.resume({
    requestId: 'req-td-p0-3-max1-s2',
    caseId: wC.id,
    expectedRevision: wC.revision,
    extraRuns: 1,
    targetMembers: ['s2'],
  });
  await hC.assertIdle();
  assert.deepEqual(seqC, ['s1@r1:s0', 's2@r1:s1']);
  assert.equal(hC.store.getCase(wC.id).exit.reason, 'max_rounds_reached');

  // 4) 盲审第二轮回归：maxRounds:1 首席完成、末席失败后，定向回退到已完成首席须推进到 round=2 > maxRounds 并直接拒收
  let failS2D = true;
  const seqD = [];
  const hD = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        seqD.push(`${spec.memberId}@r${spec.input?.turnContext?.round}:s${spec.input?.seatIndex}`);
        if (spec.memberId === 's2' && failS2D) {
          failS2D = false;
          return finish({ status: 'failed', reason: 's2_boom' });
        }
        finish({ status: 'completed', reportText: `发言 ${spec.memberId}` });
      },
    })],
  });
  const sD = await hD.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-3-backwrap',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 1,
      maxRuns: 6,
      brief: '末席失败禁向前回绕突破 maxRounds',
      projectPath: withTempDir(t, 'ovsr-td-p0-3-backwrap-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hD.assertIdle();
  const wD = hD.store.getCase(sD.receipt.caseId);
  assert.deepEqual(seqD, ['s1@r1:s0', 's2@r1:s1']);
  await rejectsContractError(
    () => hD.resume({ requestId: 'req-td-p0-3-backwrap-s1', caseId: wD.id, expectedRevision: wD.revision, targetMembers: ['s1'] }),
    ERROR_CODES.INVALID_INPUT,
    { reason: 'max_rounds_reached' },
  );
  assert.equal(hD.store.getCase(wD.id).revision, wD.revision);
  await hD.resume({ requestId: 'req-td-p0-3-backwrap-s2', caseId: wD.id, expectedRevision: wD.revision, targetMembers: ['s2'] });
  await hD.assertIdle();
  assert.deepEqual(seqD, ['s1@r1:s0', 's2@r1:s1', 's2@r1:s1']);
  assert.equal(hD.store.getCase(wD.id).exit.reason, 'max_rounds_reached');
});
