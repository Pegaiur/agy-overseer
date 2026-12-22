// 协议圆桌/会诊/语义恢复集成测试：salon 合议/轮转/跨段返航/交棒席位，consult 提示纯度/齐卷仲裁/二段暂停，省略 next 续接与 strict start。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { CASE_CONTEXT_BUILDER, RL_MEMBERS, actionBlock } from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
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

test('consult 盲写提示清洁、盲审/非盲审齐卷仲裁及被拒 ask_peer 进 invalid_action', async (t) => {
  const runConsult = async (name, { blind, replies }) => {
    const prompts = {};
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          prompts[spec.memberId] = spec.rawPrompt;
          finish(replies[spec.memberId]);
        },
      })],
    });
    const res = await h.startCase({
      input: {
        action: 'start', requestId: `req-cons-${name}`, template: 'consult', independentReview: blind, brief: name, projectPath: withTempDir(t, `ovsr-cons-${name}-`),
        members: [
          { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.assertIdle();
    return { c: h.store.getCase(res.receipt.caseId), prompts };
  };

  const blindNorm = await runConsult('blind-norm', {
    blind: true,
    replies: { e1: { status: 'completed', reportText: '独立意见 1' }, e2: { status: 'completed', reportText: '独立意见 2' } },
  });
  assert.equal(blindNorm.prompts.e1.includes('"outcome":"approve"'), false);
  assert.equal(blindNorm.prompts.e1.includes('changes_requested'), false);
  assert.equal(blindNorm.c.exit.reason, 'consult_gathered');

  const blindErr = await runConsult('blind-err', {
    blind: true,
    replies: { e1: { status: 'completed', reportText: 'bad\n\n```ovsr-action\n{bad\n```' }, e2: { status: 'completed', reportText: '正常意见' } },
  });
  assert.equal(blindErr.c.exit.reason, 'invalid_action');
  assert.equal(blindErr.c.posts.filter((p) => p.kind === 'broadcast').length, 1);

  const blindAsk = await runConsult('blind-ask', {
    blind: true,
    replies: {
      e1: { status: 'completed', reportText: `请确认${actionBlock({ action: 'ask_human', question: '需补充背景?' })}` },
      e2: { status: 'completed', reportText: '正常意见' },
    },
  });
  assert.equal(blindAsk.c.exit.reason, 'ask_human');
  assert.equal(blindAsk.c.posts.filter((p) => p.kind === 'broadcast').length, 1);
  assert.deepEqual(blindAsk.c.exit.anchor.askerMemberIds, ['e1']);
  assert.equal(blindAsk.c.exit.anchor.questionPostIds.length, 1);

  const nonBlindAsk = await runConsult('nb-ask', {
    blind: false,
    replies: {
      e1: { status: 'completed', reportText: `问1${actionBlock({ action: 'ask_human', question: 'Q1?' })}` },
      e2: { status: 'completed', reportText: `问2${actionBlock({ action: 'ask_human', question: 'Q2?' })}` },
    },
  });
  assert.equal(nonBlindAsk.c.exit.reason, 'ask_human');
  assert.deepEqual([...nonBlindAsk.c.exit.anchor.askerMemberIds].sort(), ['e1', 'e2']);
  assert.equal(nonBlindAsk.c.exit.anchor.questionPostIds.length, 2);

  const nonBlindErr = await runConsult('nb-err', {
    blind: false,
    replies: {
      e1: { status: 'completed', reportText: `问1${actionBlock({ action: 'ask_human', question: 'Q1?' })}` },
      e2: { status: 'completed', reportText: 'bad\n\n```ovsr-action\n{bad\n```' },
    },
  });
  assert.equal(nonBlindErr.c.exit.reason, 'invalid_action');
  assert.equal(nonBlindErr.c.posts.filter((p) => p.kind === 'broadcast').length, 1);

  const rejectedAsk = await runConsult('rej-ask', {
    blind: false,
    replies: {
      e1: { status: 'completed', reportText: `越权求助${actionBlock({ action: 'ask_peer', to: ['e2'], question: '未授权' })}` },
      e2: { status: 'completed', reportText: '正常答卷' },
    },
  });
  assert.equal(rejectedAsk.c.exit.reason, 'invalid_action');
  assert.equal(rejectedAsk.c.posts.some((p) => p.kind === 'broadcast' && p.payload?.kind === 'gather'), true);
});

test('consult 二段 continue 返航回流仲裁与末答前暂停恢复', async (t) => {
  // A) 二段 continue 中 e2 ask_human + e1 ask_peer -> ask_return 后仍落唯一齐卷广播并保留 ask_human
  const e2Gate = createGate();
  let hARef = null;
  let roundNo = 1;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (roundNo === 1) return finish({ status: 'completed', reportText: `${spec.memberId} 首段` });
        if (spec.memberId === 'e2') {
          finish({ status: 'completed', reportText: `需拍板${actionBlock({ action: 'ask_human', question: '二段优先级？' })}` });
          e2Gate.enter();
          return;
        }
        if (spec.memberId === 'e1' && spec.input?.phase !== 'ask_return') {
          await e2Gate.entered;
          await waitFor(
            () => hARef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs.some((r) => r.memberId === 'e2' && r.input?.phase === 'continue' && r.status === 'completed'),
            { label: 'e2 continue ask_human settled' },
          );
          return finish({ status: 'completed', reportText: `问 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '细节' })}` });
        }
        finish({ status: 'completed', reportText: spec.input?.phase === 'ask_reply' ? 'e3 答疑' : 'e1 返航完成' });
      },
    })],
  });
  hARef = hA;
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-cons-c2-ret', template: 'consult', independentReview: false, maxRuns: 8, brief: '二段返航', projectPath: withTempDir(t, 'ovsr-cons-c2-ret-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const c1 = hA.store.getCase(sA.receipt.caseId);
  roundNo = 2;
  await hA.resume({ requestId: 'req-cons-c2-go', caseId: c1.id, expectedRevision: c1.revision, next: 'continue', targetMembers: ['e1', 'e2'] });
  await hA.assertIdle();
  const c2 = hA.store.getCase(c1.id);
  assert.equal(c2.exit.reason, 'ask_human');
  assert.deepEqual(c2.exit.anchor.askerMemberIds, ['e2']);
  const q2 = c2.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'continue');
  assert.ok(c2.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q2.id));

  // B) 末答前暂停、答齐后恢复落唯一齐卷广播且不吞 ask_human
  const gateE2 = createGate();
  let phaseNo = 1;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (phaseNo === 1) return finish({ status: 'completed', reportText: `${spec.memberId} 首段` });
        if (spec.memberId === 'e1') return finish({ status: 'completed', reportText: `二段提问${actionBlock({ action: 'ask_human', question: '兼容旧接口？' })}` });
        await gateE2.hold();
        finish({ status: 'completed', reportText: 'e2 补充意见' });
      },
    })],
  });
  t.after(() => gateE2.release());
  const sB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-cpause-1', template: 'consult', independentReview: false, brief: '二段暂停恢复', projectPath: withTempDir(t, 'ovsr-cons-pause-'), maxRuns: 8,
      members: [
        { id: 'e1', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const w1 = hB.store.getCase(sB.receipt.caseId);
  phaseNo = 2;
  await hB.resume({ requestId: 'req-cpause-2', caseId: w1.id, expectedRevision: w1.revision, next: 'continue', targetMembers: ['e1', 'e2'], message: '继续评估' });
  await gateE2.entered;
  await waitFor(() => hB.store.getCase(w1.id).runs.some((r) => r.segment === 2 && r.memberId === 'e1' && r.status === 'completed'));
  await hB.controlCase({ input: { action: 'pause', requestId: 'req-cpause-p', caseId: w1.id, expectedRevision: hB.store.getCase(w1.id).revision, reason: '暂停检查' } });
  gateE2.release();
  await hB.assertIdle();
  const w2 = hB.store.getCase(w1.id);
  const seg2QId = w2.currentQ;
  assert.equal(w2.posts.some((p) => p.kind === 'broadcast' && p.refPostId === seg2QId), false);
  await hB.resume({ requestId: 'req-cpause-3', caseId: w1.id, expectedRevision: w2.revision });
  await hB.assertIdle();
  const endB = hB.store.getCase(w1.id);
  assert.equal(endB.posts.some((p) => p.kind === 'broadcast' && p.refPostId === seg2QId), true);
  assert.equal(endB.exit.reason, 'ask_human');
  assert.deepEqual(endB.exit.anchor.askerMemberIds, ['e1']);
});

test('resume 省略 next 唯一后继自动续接、歧义出点 Fail-Closed 与 start strict 校验', async (t) => {
  // 1) 非盲审 rework ask_human -> 回灌 author 原 (rework, cycle=1) 自动收敛
  let reworkCalls = 0;
  let revCalls = 0;
  const hAsk = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.turnContext?.stage === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        if (spec.input?.turnContext?.stage === 'rework') {
          reworkCalls += 1;
          assert.equal(spec.input.turnContext.cycle, 1);
          if (reworkCalls === 1) return finish({ status: 'completed', reportText: `选A还是B${actionBlock({ action: 'ask_human', question: 'Q' })}` });
          assert.ok(spec.rawPrompt.includes('选方案A'));
          return finish({ status: 'completed', reportText: `改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        }
        revCalls += 1;
        finish({ status: 'completed', reportText: revCalls === 1 ? `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const resAsk = await hAsk.startCase({ input: { action: 'start', requestId: 'req-res-ask', template: 'review_loop', brief: 'ask_human 续接', projectPath: withTempDir(t, 'ovsr-res-ask-'), maxRuns: 8, maxReworks: 1, members: RL_MEMBERS } });
  await hAsk.assertIdle();
  const waitAsk = hAsk.store.getCase(resAsk.receipt.caseId);
  await hAsk.resume({ requestId: 'req-res-ask-cont', caseId: waitAsk.id, expectedRevision: waitAsk.revision, message: '选方案A' });
  await hAsk.assertIdle();
  assert.equal(hAsk.store.getCase(waitAsk.id).exit.reason, 'review_approved');

  // 2) max_reworks_reached 与 review_incomplete 省略 next 自动续接
  let revMax = 0;
  let incRev = 0;
  const hAuto = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.rawPrompt.includes('AMB_')) {
          if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
          if (spec.input?.phase === 'rework') return finish({ status: 'completed', reportText: `异议${actionBlock({ action: 'complete', outcome: 'disputed' })}` });
          if (spec.rawPrompt.includes('AMB_ASK')) return finish({ status: 'completed', reportText: `问人${actionBlock({ action: 'ask_human', question: 'Q' })}` });
          if (spec.rawPrompt.includes('AMB_DISP')) return finish({ status: 'completed', reportText: `改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
          return finish({ status: 'completed', reportText: `批${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        }
        if (spec.rawPrompt.includes('INC_CASE')) {
          if (spec.input?.turnContext?.stage === 'implement') return finish({ status: 'completed', reportText: 'v1' });
          incRev += 1;
          return finish(incRev === 1 ? { status: 'failed', reason: 'transient' } : { status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        }
        if (spec.input?.turnContext?.stage === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        if (spec.input?.turnContext?.stage === 'rework') return finish({ status: 'completed', reportText: `返工${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        revMax += 1;
        finish({ status: 'completed', reportText: revMax === 1 ? `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });

  // strict start 拒收职责冲突
  await rejectsContractError(
    () => hAuto.startCase({
      input: {
        action: 'start', requestId: 'req-strict-conflict', template: 'review_loop', brief: '职责冲突', projectPath: withTempDir(t, 'ovsr-strict-'),
        members: [{ id: 'a1', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'implement', access: 'write' }],
      },
    }),
    ERROR_CODES.INVALID_INPUT,
  );

  const resMax = await hAuto.startCase({ input: { action: 'start', requestId: 'req-res-maxrw', template: 'review_loop', brief: 'MAXRW', projectPath: withTempDir(t, 'ovsr-res-maxrw-'), maxRuns: 4, maxReworks: 0, members: RL_MEMBERS } });
  await hAuto.assertIdle();
  const waitMax = hAuto.store.getCase(resMax.receipt.caseId);
  assert.equal(waitMax.exit.reason, 'max_reworks_reached');
  const origBcId = waitMax.exit.anchor.broadcastPostId;
  await hAuto.resume({ requestId: 'req-res-maxrw-go', caseId: waitMax.id, expectedRevision: waitMax.revision, extraRuns: 1 });
  await hAuto.assertIdle();
  assert.equal(hAuto.store.getCase(waitMax.id).runs.find((r) => r.input?.phase === 'rework').input.gatherPostId, origBcId);

  const resInc = await hAuto.startCase({ input: { action: 'start', requestId: 'req-res-inc', template: 'review_loop', brief: 'INC_CASE', projectPath: withTempDir(t, 'ovsr-res-inc-'), maxRuns: 4, members: RL_MEMBERS } });
  await hAuto.assertIdle();
  const waitInc = hAuto.store.getCase(resInc.receipt.caseId);
  assert.equal(waitInc.exit.reason, 'review_incomplete');
  await hAuto.resume({ requestId: 'req-res-inc-go', caseId: waitInc.id, expectedRevision: waitInc.revision });
  await hAuto.assertIdle();
  assert.equal(hAuto.store.getCase(waitInc.id).exit.reason, 'review_approved');

  // 3) 四类歧义出点省略 next Fail-Closed 不改 segment/revision
  for (const [key, template, brief] of [
    ['approved', 'review_loop', 'AMB_OK'],
    ['blind_ask', 'review_loop', 'AMB_ASK'],
    ['disputed', 'review_loop', 'AMB_DISP'],
    ['consult', 'consult', 'AMB_CONS'],
  ]) {
    const s = await hAuto.startCase({
      input: {
        action: 'start', requestId: `req-amb-${key}`, template, brief, projectPath: withTempDir(t, `ovsr-amb-${key}-`), maxRuns: 5, maxReworks: 1,
        members: template === 'consult' ? [{ id: 'e1', profile: 'worker', purpose: 'research', access: 'read' }] : RL_MEMBERS,
      },
    });
    await hAuto.assertIdle();
    const before = hAuto.store.getCase(s.receipt.caseId);
    await rejectsContractError(
      () => hAuto.resume({ requestId: `req-amb-fail-${key}`, caseId: before.id, expectedRevision: before.revision }),
      ERROR_CODES.INVALID_INPUT,
    );
    const after = hAuto.store.getCase(before.id);
    assert.equal(after.segment, before.segment, `${key} 不得递增 segment`);
    assert.equal(after.revision, before.revision, `${key} 不得递增 revision`);
  }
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
