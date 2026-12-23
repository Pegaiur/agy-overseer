// 圆桌（salon）跨段恢复与守卫测试：暂停齐卷定向恢复、跨段保留合议票、maxRounds 上限守恒与旧轮 returnHold 隔离。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CASE_CONTEXT_BUILDER,
  actionBlock,
  makeMutableWorkersState,
} from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

test('圆桌 blind_parallel 末答前暂停且答齐后以显式 targetMembers 恢复，绝不以齐卷后继覆盖已确认的恢复计划', async (t) => {
  const s2BlindGate = createGate();
  t.after(() => s2BlindGate.release());
  const seg2Turns = [];
  let hBRef = null;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        const seg = hBRef.store.getRun(spec.runId, { viewer: 'internal_gather' })?.segment ?? 1;
        if (seg === 2) {
          seg2Turns.push(`${spec.memberId}@r${spec.input?.turnContext?.round}:s${spec.input?.seatIndex}`);
          return finish({ status: 'completed', reportText: `定向发言${actionBlock({ action: 'complete' })}` });
        }
        if (spec.memberId === 's2') {
          s2BlindGate.enter();
          await s2BlindGate.hold();
        }
        finish({ status: 'completed', reportText: `盲写观点 ${spec.memberId}` });
      },
    })],
  });
  hBRef = hB;
  const sB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-r3-1b-start', template: 'salon', startMode: 'blind_parallel', salonEnd: 'unanimous',
      maxRounds: 2, maxRuns: 6, brief: '圆桌盲写齐卷定向恢复 s2', projectPath: withTempDir(t, 'ovsr-r3-1b-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await s2BlindGate.entered;
  await waitFor(
    () => hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 's1' && r.status === 'completed',
    ),
    { label: 's1 blind completed before pause' },
  );
  const midB = hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' });
  const pB = await hB.controlCase({ input: { action: 'pause', requestId: 'req-r3-1b-pause', caseId: midB.id, expectedRevision: midB.revision } });
  s2BlindGate.release();
  await hB.assertIdle();

  await hB.resume({
    requestId: 'req-r3-1b-resume',
    caseId: midB.id,
    expectedRevision: pB.receipt.revision,
    next: 'continue',
    targetMembers: ['s2'],
  });
  await hB.assertIdle();
  assert.equal(seg2Turns[0], 's2@r2:s1', '齐卷后定向恢复必须先派 s2 而非绕过计划派 s1');
});

test('顺序圆桌同轮首席显式 complete 后末席 ask_human，恢复末席显式 complete 保留合议票并 salon_converged', async (t) => {
  let s2Asked = false;
  const seenUnanimous = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        seenUnanimous.push({ memberId: spec.memberId, unanimous: [...(spec.input?.unanimousMembers || [])] });
        if (spec.memberId === 's1') {
          return finish({ status: 'completed', reportText: `首席同意${actionBlock({ action: 'complete' })}` });
        }
        if (!s2Asked) {
          s2Asked = true;
          return finish({ status: 'completed', reportText: `请人工确认${actionBlock({ action: 'ask_human', question: '是否采纳方案 A？' })}` });
        }
        finish({ status: 'completed', reportText: `末席同意收敛${actionBlock({ action: 'complete' })}` });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start', requestId: 'req-r3-4-start', template: 'salon', startMode: 'sequential', salonEnd: 'unanimous',
      maxRounds: 1, maxRuns: 6, brief: 'ask_human 跨段保票合议', projectPath: withTempDir(t, 'ovsr-r3-4-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'ask_human');

  await h.resume({
    requestId: 'req-r3-4-ans',
    caseId: w1.id,
    expectedRevision: w1.revision,
    message: '采纳方案 A',
  });
  await h.assertIdle();
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.deepEqual(seenUnanimous.at(-1), { memberId: 's2', unanimous: ['s1'] }, '恢复 s2 时必须保留同轮 s1 的合议票');
  assert.equal(w2.exit.class, 'converged');
  assert.equal(w2.exit.reason, 'salon_converged');
});

test('顺序圆桌 maxRounds:1 完轮后显式盲写暂停，齐卷定向恢复 s2 停在 max_rounds_reached 且不重派 r1', async (t) => {
  const s2BlindGate = createGate();
  t.after(() => s2BlindGate.release());
  const seen = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        seen.push({ memberId: spec.memberId, phase: spec.input?.phase, round: spec.input?.turnContext?.round ?? null });
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_blind' && spec.memberId === 's2') {
          s2BlindGate.enter();
          await s2BlindGate.hold();
        }
        finish({ status: 'completed', reportText: `${spec.memberId} ok` });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start', requestId: 'req-r5-3-start', template: 'salon', startMode: 'sequential', salonEnd: 'explicit',
      maxRounds: 1, maxRuns: 8, brief: '顺序圆桌盲写后上限守恒', projectPath: withTempDir(t, 'ovsr-r5-3-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'max_rounds_reached');

  await h.resume({ requestId: 'req-r5-3-blind', caseId: w1.id, expectedRevision: w1.revision, next: 'review' });
  await s2BlindGate.entered;
  await waitFor(
    () => h.store.getCase(w1.id, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 's1' && r.input?.phase === 'salon_blind' && r.status === 'completed',
    ),
    { label: 's1 blind reply done' },
  );
  const mid = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  const paused = await h.controlCase({
    input: { action: 'pause', requestId: 'req-r5-3-pause', caseId: w1.id, expectedRevision: mid.revision },
  });
  s2BlindGate.release();
  await h.assertIdle();
  const remBefore = h.store.getCase(w1.id, { viewer: 'internal_gather' }).remainingRuns;

  await h.resume({
    requestId: 'req-r5-3-resume', caseId: w1.id, expectedRevision: paused.receipt.revision, targetMembers: ['s2'],
  });
  await h.assertIdle();
  const end = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(end.state, 'waiting');
  assert.equal(end.exit.reason, 'max_rounds_reached');
  assert.equal(end.remainingRuns, remBefore, '超轮次上限不得扣减额度或重派 s2@r1');
  assert.equal(seen.filter((x) => x.phase === 'salon_turn').length, 2);
});

test('圆桌第 1 轮遗留 s2 returnHold 不得劫持第 2 轮 s1 的 ask_human 人工答复', async (t) => {
  const { base: baseW, mutable: mutW } = makeMutableWorkersState([
    { id: 'custom-s2-r4', adapter: 'agy-acp', label: 'S2 R4' },
  ]);
  let s1AskedInR2 = false;
  const seen = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: mutW,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        seen.push(`${spec.memberId}:${spec.input?.phase}@r${spec.input?.turnContext?.round}`);
        if (spec.memberId === 's1' && spec.input?.turnContext?.round === 1 && spec.input?.phase === 'salon_turn') {
          return finish({ status: 'completed', reportText: `首轮同意${actionBlock({ action: 'complete' })}` });
        }
        if (spec.memberId === 's2' && spec.input?.phase === 'salon_turn') {
          return finish({
            status: 'completed',
            reportText: `求助 s1${actionBlock({ action: 'ask_peer', to: ['s1'], question: '确认?' })}`,
          });
        }
        if (spec.memberId === 's1' && spec.input?.phase === 'ask_reply') {
          delete mutW.byId['custom-s2-r4'];
          mutW.workers = mutW.workers.filter((w) => w.id !== 'custom-s2-r4');
          return finish({ status: 'completed', reportText: 's1 答复' });
        }
        if (spec.memberId === 's1' && spec.input?.turnContext?.round === 2 && !s1AskedInR2) {
          s1AskedInR2 = true;
          return finish({
            status: 'completed',
            reportText: `请人工确认${actionBlock({ action: 'ask_human', question: '第二轮怎么选？' })}`,
          });
        }
        finish({ status: 'completed', reportText: '第二轮 s1 收到人工答复继续讨论' });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-2-start',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 2,
      maxRuns: 10,
      brief: '旧轮 hold 不得劫持新轮 ask_human',
      projectPath: withTempDir(t, 'ovsr-r4-2-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'custom-s2-r4', purpose: 'research', access: 'read', canAsk: ['s1'] },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'worker_preset_missing');

  // 恢复 s2 预设后定向跳到 s1 进入第 2 轮并触发 ask_human
  mutW.byId['custom-s2-r4'] = baseW.byId['custom-s2-r4'];
  mutW.workers = [...baseW.workers];
  await h.resume({
    requestId: 'req-r4-2-to-s1',
    caseId: w1.id,
    expectedRevision: w1.revision,
    targetMembers: ['s1'],
  });
  await h.assertIdle();
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w2.exit.reason, 'ask_human');
  assert.deepEqual(w2.exit.anchor.askerMemberIds, ['s1']);

  // 人工答复（省略 targetMembers）：必须派给 s1@r2，绝不得消费旧轮 s2@r1 的 returnHold 并误 salon_converged
  const beforeLen = seen.length;
  await h.resume({
    requestId: 'req-r4-2-answer',
    caseId: w2.id,
    expectedRevision: w2.revision,
    message: '选方案 B',
  });
  await h.assertIdle();
  assert.equal(seen[beforeLen], 's1:salon_turn@r2', '人工答复必须送达计划目标 s1@r2 而非旧轮 s2:ask_return@r1');
  assert.equal(seen.slice(beforeLen).some((s) => s.startsWith('s2:ask_return')), false);
  const w3 = h.store.getCase(w2.id, { viewer: 'internal_gather' });
  assert.notEqual(w3.exit.reason, 'salon_converged');
});

test('圆桌盲写 maxRounds=1 末答前暂停，答齐后定向恢复 s2 仅发布广播并止于 max_rounds_reached（不扣额不启 r2）', async (t) => {
  const s2Gate = createGate();
  t.after(() => s2Gate.release());
  const launchedTurns = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_turn') {
          launchedTurns.push(`${spec.memberId}@r${spec.input?.turnContext?.round}`);
          return finish({ status: 'completed', reportText: '不应启动 r2' });
        }
        if (spec.memberId === 's2') {
          s2Gate.enter();
          await s2Gate.hold();
        }
        finish({ status: 'completed', reportText: `盲写 ${spec.memberId}` });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-3-start',
      template: 'salon',
      startMode: 'blind_parallel',
      salonEnd: 'unanimous',
      maxRounds: 1,
      maxRuns: 6,
      brief: '盲写 maxRounds=1 暂停定向恢复',
      projectPath: withTempDir(t, 'ovsr-r4-3-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await s2Gate.entered;
  await waitFor(
    () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 's1' && r.status === 'completed',
    ),
    { label: 's1 blind done before pause' },
  );
  const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const paused = await h.controlCase({
    input: { action: 'pause', requestId: 'req-r4-3-pause', caseId: mid.id, expectedRevision: mid.revision },
  });
  s2Gate.release();
  await h.assertIdle();
  const remBefore = h.store.getCase(mid.id, { viewer: 'internal_gather' }).remainingRuns;

  await h.resume({
    requestId: 'req-r4-3-resume',
    caseId: mid.id,
    expectedRevision: paused.receipt.revision,
    next: 'continue',
    targetMembers: ['s2'],
  });
  await h.assertIdle();
  const end = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.deepEqual(launchedTurns, [], 'maxRounds=1 严禁启动第 2 轮 salon_turn');
  assert.equal(end.remainingRuns, remBefore, '未派发 r2 时不得扣除预算');
  assert.equal(end.exit.reason, 'max_rounds_reached');
  assert.equal(end.posts.some((p) => p.kind === 'broadcast' && p.refPostId === end.currentQ), true);
});

test('顺序圆桌 maxRounds=1 末席待返航因预设缺失失败后，恢复预设默认恢复与定向原席均留在第 1 轮完成返航', async (t) => {
  const runScenario = async (reqPrefix, resumeExtra) => {
    const { base: baseW, mutable: mutW } = makeMutableWorkersState([
      { id: 'custom-s2', adapter: 'agy-acp', label: 'S2 Custom' },
    ]);
    const phases = [];
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      workersState: mutW,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          phases.push(`${spec.memberId}:${spec.input?.phase}@r${spec.input?.turnContext?.round}`);
          if (spec.memberId === 's1' && spec.input?.phase === 'salon_turn') {
            return finish({ status: 'completed', reportText: '首席同意\n```ovsr-action\n{"action":"complete"}\n```' });
          }
          if (spec.memberId === 's2' && spec.input?.phase === 'salon_turn') {
            return finish({
              status: 'completed',
              reportText: '问首席\n```ovsr-action\n{"action":"ask_peer","to":["s1"],"question":"确认?"}\n```',
            });
          }
          if (spec.memberId === 's1' && spec.input?.phase === 'ask_reply') {
            delete mutW.byId['custom-s2'];
            mutW.workers = mutW.workers.filter((w) => w.id !== 'custom-s2');
            return finish({ status: 'completed', reportText: '首席答复' });
          }
          finish({ status: 'completed', reportText: '末席返航同意\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      })],
    });
    const started = await h.startCase({
      input: {
        action: 'start', requestId: `${reqPrefix}-start`, template: 'salon', startMode: 'sequential', salonEnd: 'unanimous',
        maxRounds: 1, maxRuns: 8, brief: 'maxRounds=1 末席返航留本轮', projectPath: withTempDir(t, `ovsr-${reqPrefix}-`),
        members: [
          { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 's2', role: 'peer', profile: 'custom-s2', purpose: 'research', access: 'read', canAsk: ['s1'] },
        ],
      },
    });
    await h.assertIdle();
    const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(w1.exit.reason, 'worker_preset_missing');
    assert.equal(Object.values(w1.returnHolds || {}).some((v) => Number(v) > 0), true);

    mutW.byId['custom-s2'] = baseW.byId['custom-s2'];
    mutW.workers = [...baseW.workers];
    await h.resume({
      requestId: `${reqPrefix}-resume`,
      caseId: w1.id,
      expectedRevision: w1.revision,
      ...resumeExtra,
    });
    await h.assertIdle();
    const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
    assert.equal(phases.at(-1), 's2:ask_return@r1', '返航必须留在第 1 轮完成');
    assert.equal(w2.exit.class, 'converged');
    assert.equal(w2.exit.reason, 'salon_converged');
  };

  await runScenario('r3-3-default', {});
  await runScenario('r3-3-directed', { targetMembers: ['s2'] });
});
