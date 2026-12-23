// 会诊（consult）协议与切段隔离测试：盲写提示清洁与齐卷仲裁、二段 continue 返航回流与暂停恢复、旧段交棒/在途 Run 不阻塞新段收敛。
import assert from 'node:assert/strict';
import test from 'node:test';
import { CASE_CONTEXT_BUILDER, actionBlock } from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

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

test('非盲 consult 切段后旧段异步交棒准备不计为在途，e1 返航完成诚实收敛 waiting 而非卡死 running', async (t) => {
  const hoProbeGate = createGate();
  t.after(() => hoProbeGate.release());
  let holdNextProbe = false;
  let e1ReturnAttempts = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      probe: async () => {
        if (holdNextProbe) {
          holdNextProbe = false;
          hoProbeGate.enter();
          await hoProbeGate.hold();
        }
        return { id: 'agy-acp', available: true, reason: null, warnings: [] };
      },
      onStart: async (spec, ctx, { finish }) => {
        if (spec.memberId === 'e1' && spec.input?.phase === 'ask_return') {
          e1ReturnAttempts += 1;
          if (e1ReturnAttempts === 1) {
            return finish({ status: 'blocked', reason: 'transient_prestart', preStartBlocked: true, reportText: 'blocked' });
          }
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          return finish({ status: 'completed', reportText: 'e1 returned final' });
        }
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e1' && spec.input?.phase === 'consult') {
          await waitFor(
            () => h.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
              (r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed',
            ),
            { label: 'e3 consult done' },
          );
          return finish({ status: 'completed', reportText: `问 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '核对' })}` });
        }
        if (spec.memberId === 'e2' && spec.input?.phase === 'consult') {
          await waitFor(
            () => h.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
              (r) => r.memberId === 'e1' && r.input?.phase === 'ask_return' && r.status === 'blocked',
            ),
            { label: 'e1 first ask_return blocked' },
          );
          holdNextProbe = true;
          return finish({ status: 'completed', reportText: `交棒 e3${actionBlock({ action: 'handover', to: 'e3', nextStep: '接力' })}` });
        }
        finish({ status: 'completed', reportText: `${spec.memberId} ok` });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start', requestId: 'req-r5-1-start', template: 'consult', startMode: 'sequential', peerMode: 'end_turn',
      maxRuns: 8, brief: '旧段交棒不阻塞新段齐卷', projectPath: withTempDir(t, 'ovsr-r5-1-'),
      members: [
        { id: 'e1', role: 'expert', profile: 'worker', purpose: 'research', access: 'read', canAsk: true },
        { id: 'e2', role: 'expert', profile: 'worker', purpose: 'research', access: 'read', canHandover: true },
        { id: 'e3', role: 'expert', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hoProbeGate.entered;
  const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const paused = await h.controlCase({ input: { action: 'pause', requestId: 'req-r5-1-pause', caseId: mid.id, expectedRevision: mid.revision } });
  await h.resume({ requestId: 'req-r5-1-resume', caseId: mid.id, expectedRevision: paused.receipt.revision });
  await waitFor(
    () => h.store.getCase(mid.id, { viewer: 'internal_gather' })?.runs?.some((r) => r.memberId === 'e1' && r.input?.phase === 'ask_return' && r.status === 'completed'),
    { label: 'e1 retry ask_return done' },
  );
  hoProbeGate.release();
  await h.assertIdle();
  const end = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.equal(end.state, 'waiting', '旧段交棒准备释放后引擎不得永久停留在 running / activeRunCount=0');
  assert.equal(end.exit.class, 'fault');
  assert.equal(end.exit.reason, 'partial_failure');
});

test('consult 返航重试成功时旧段 e2 仍在途，不得因等待旧段 Run 而永久卡在 running(activeRunCount=0)', async (t) => {
  const e2Gate = createGate();
  t.after(() => e2Gate.release());
  let e1ReturnBlockedOnce = false;
  let harnessRef = null;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        if (spec.memberId === 'e1' && spec.input?.phase === 'ask_return' && !e1ReturnBlockedOnce) {
          e1ReturnBlockedOnce = true;
          return finish({ status: 'blocked', reason: 'pre_send_busy', preStartBlocked: true });
        }
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e2') {
          e2Gate.enter();
          await e2Gate.hold();
          return finish({ status: 'completed', reportText: 'e2 迟答完成' });
        }
        if (spec.memberId === 'e3' && spec.input?.phase === 'consult') {
          return finish({ status: 'completed', reportText: 'e3 首轮完成' });
        }
        if (spec.memberId === 'e1' && spec.input?.phase === 'consult') {
          await waitFor(
            () => harnessRef.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
              (r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed',
            ),
            { label: 'e3 consult settled before e1 asks e3' },
          );
          return finish({
            status: 'completed',
            reportText: `求助 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '核对' })}`,
          });
        }
        if (spec.memberId === 'e3' && spec.input?.phase === 'ask_reply') {
          return finish({ status: 'completed', reportText: 'e3 答复' });
        }
        finish({ status: 'completed', reportText: 'e1 返航重试完成' });
      },
    })],
  });
  harnessRef = h;
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-4-start',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: '旧段在途不得令新段返航后卡死 running',
      projectPath: withTempDir(t, 'ovsr-r4-4-'),
      members: [
        { id: 'e1', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await e2Gate.entered;
  await waitFor(
    () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 'e1' && r.input?.phase === 'ask_return' && r.status === 'blocked',
    ),
    { label: 'e1 first ask_return blocked while e2 in flight' },
  );
  const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const paused = await h.controlCase({
    input: { action: 'pause', requestId: 'req-r4-4-pause', caseId: mid.id, expectedRevision: mid.revision },
  });
  // 旧段 e2 仍在途时恢复新段重试 e1 返航
  await h.resume({
    requestId: 'req-r4-4-resume',
    caseId: mid.id,
    expectedRevision: paused.receipt.revision,
  });
  await waitFor(
    () => h.store.getCase(mid.id, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.segment === 2 && r.memberId === 'e1' && r.input?.phase === 'ask_return' && r.status === 'completed',
    ),
    { label: 'e1 seg2 ask_return completed' },
  );
  // e2 随后结束，全部 Run 终结后案件绝不可永久停留在 running / activeRunCount=0
  e2Gate.release();
  await h.assertIdle();
  const afterAll = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.equal(afterAll.state, 'waiting', '全部 Run 结束后绝不可卡在 running');
  assert.equal(afterAll.activeRunCount, 0);
  // 再恢复一次即可用已落盘的 e1+e2 答卷完成齐卷广播并收敛
  await h.resume({
    requestId: 'req-r4-4-gather',
    caseId: mid.id,
    expectedRevision: afterAll.revision,
  });
  await h.assertIdle();
  const converged = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.equal(converged.exit.class, 'converged');
  assert.equal(converged.exit.reason, 'consult_gathered');
});
