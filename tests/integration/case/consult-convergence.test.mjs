// 非盲 consult 在途兄弟保护与齐卷收敛测试：单席 ask_peer/handover/ask_reply 失败不提前冻结，旧段或轮内超时子 Run 不阻塞齐卷。
import assert from 'node:assert/strict';
import test from 'node:test';
import { CASE_CONTEXT_BUILDER, actionBlock } from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

test('TD-P0-7：多成员非盲 consult 单席 ask_peer 失败（target_busy / budget_exhausted）不提前切 waiting，待兄弟收齐统一裁决', async (t) => {
  // A) e1 向在途兄弟 e2 发起 ask_peer 触发 target_busy -> 保持 running 等 e2 完成 -> 统一齐卷落 needs_ruling/target_busy
  const e2Gate = createGate();
  t.after(() => e2Gate.release());
  let e2Finished = false;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e1') {
          await e2Gate.entered;
          return finish({
            status: 'completed',
            reportText: `向在途兄弟求助${actionBlock({ action: 'ask_peer', to: ['e2'], question: '你那边结论?' })}`,
          });
        }
        e2Gate.enter();
        await e2Gate.hold();
        e2Finished = true;
        finish({ status: 'completed', reportText: 'e2 正常完稿' });
      },
    })],
  });

  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-7-ask-busy',
      template: 'consult',
      independentReview: false,
      maxRuns: 6,
      brief: '非盲 consult ask_peer target_busy 保在途兄弟',
      projectPath: withTempDir(t, 'ovsr-td-p0-7-ask-busy-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e2'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });

  await waitFor(
    () => hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some((r) => r.memberId === 'e1' && r.status === 'completed'),
    { label: 'e1 settled with target_busy while e2 still in flight' },
  );
  const midA = hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(midA.state, 'running', '存在在途兄弟 e2 时，e1 ask_peer(target_busy) 严禁提前切整案 waiting');
  assert.equal(e2Finished, false);

  e2Gate.release();
  await hA.assertIdle();
  const endA = hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(e2Finished, true);
  assert.equal(endA.state, 'waiting');
  assert.equal(endA.exit.class, 'needs_ruling');
  assert.equal(endA.exit.reason, 'target_busy');
  const qA = endA.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  const bcA = endA.posts.find((p) => p.kind === 'broadcast' && p.refPostId === qA.id);
  assert.ok(bcA, '待全部兄弟结束后须由齐卷逻辑写出广播');
  assert.equal(bcA.payload.replies.length, 2);

  // B) e1 向已空闲的 e3 发起 ask_peer 但预算不足（budget_exhausted）而 e2 在途 -> 同样不提前 waiting，待 e2 结束后齐卷落 budget_exhausted
  const e2GateB = createGate();
  t.after(() => e2GateB.release());
  let hBRef = null;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e1') {
          await e2GateB.entered;
          await waitFor(
            () => hBRef.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
              (r) => r.memberId === 'e3' && r.status === 'completed',
            ),
            { label: 'e3 settled before e1 asks e3 (ask_peer budget_exhausted)' },
          );
          return finish({
            status: 'completed',
            reportText: `预算不足求助${actionBlock({ action: 'ask_peer', to: ['e3'], question: '细节?' })}`,
          });
        }
        if (spec.memberId === 'e2') {
          e2GateB.enter();
          await e2GateB.hold();
          return finish({ status: 'completed', reportText: 'e2 完稿' });
        }
        finish({ status: 'completed', reportText: 'e3 完稿' });
      },
    })],
  });
  hBRef = hB;
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-7-ask-bud',
      template: 'consult',
      independentReview: false,
      maxRuns: 3,
      brief: '非盲 consult ask_peer budget_exhausted 保在途兄弟',
      projectPath: withTempDir(t, 'ovsr-td-p0-7-ask-bud-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await waitFor(
    () => hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some((r) => r.memberId === 'e1' && r.status === 'completed'),
    { label: 'e1 settled with budget_exhausted while e2 in flight' },
  );
  assert.equal(hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' }).state, 'running');
  e2GateB.release();
  await hB.assertIdle();
  const endB = hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(endB.state, 'waiting');
  assert.equal(endB.exit.class, 'needs_ruling');
  assert.equal(endB.exit.reason, 'budget_exhausted');
  const qB = endB.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  assert.ok(endB.posts.some((p) => p.kind === 'broadcast' && p.refPostId === qB.id));
});

test('TD-P0-7：多成员非盲 consult 单席 handover 失败（target_busy / budget_exhausted）不提前切 waiting，待兄弟收齐统一裁决', async (t) => {
  // A) e1 交棒给在途兄弟 e2（target_busy）-> 不提前 waiting，e2 完成后齐卷落 needs_ruling/target_busy
  const e2Gate = createGate();
  t.after(() => e2Gate.release());
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e1') {
          await e2Gate.entered;
          return finish({
            status: 'completed',
            reportText: `交棒在途兄弟${actionBlock({ action: 'handover', to: 'e2', nextStep: '合并收尾' })}`,
          });
        }
        e2Gate.enter();
        await e2Gate.hold();
        finish({ status: 'completed', reportText: 'e2 正常完成' });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-7-ho-busy',
      template: 'consult',
      independentReview: false,
      maxRuns: 6,
      brief: '非盲 consult handover target_busy 保在途兄弟',
      projectPath: withTempDir(t, 'ovsr-td-p0-7-ho-busy-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['e2'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await waitFor(
    () => hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 'e1' && r.result?.peerActionFailure?.reason === 'target_busy',
    ),
    { label: 'e1 handover failure recorded while e2 in flight' },
  );
  assert.equal(hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' }).state, 'running');
  e2Gate.release();
  await hA.assertIdle();
  const endA = hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(endA.state, 'waiting');
  assert.equal(endA.exit.class, 'needs_ruling');
  assert.equal(endA.exit.reason, 'target_busy');
  const qA = endA.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  const bcA = endA.posts.find((p) => p.kind === 'broadcast' && p.refPostId === qA.id);
  assert.ok(bcA);
  assert.equal(bcA.payload.replies.length, 2);

  // B) e1 交棒给已空闲的 e3 但预算耗尽（budget_exhausted）而 e2 在途 -> 同样待 e2 结束后齐卷落 needs_ruling/budget_exhausted
  const e2GateB = createGate();
  t.after(() => e2GateB.release());
  let hHoBRef = null;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e1') {
          await e2GateB.entered;
          await waitFor(
            () => hHoBRef.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
              (r) => r.memberId === 'e3' && r.status === 'completed',
            ),
            { label: 'e3 settled before e1 hands over to e3 (budget_exhausted)' },
          );
          return finish({
            status: 'completed',
            reportText: `预算不足交棒${actionBlock({ action: 'handover', to: 'e3', nextStep: '接手' })}`,
          });
        }
        if (spec.memberId === 'e2') {
          e2GateB.enter();
          await e2GateB.hold();
          return finish({ status: 'completed', reportText: 'e2 正常完成' });
        }
        finish({ status: 'completed', reportText: 'e3 正常完成' });
      },
    })],
  });
  hHoBRef = hB;
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-7-ho-bud',
      template: 'consult',
      independentReview: false,
      maxRuns: 3,
      brief: '非盲 consult handover budget_exhausted 保在途兄弟',
      projectPath: withTempDir(t, 'ovsr-td-p0-7-ho-bud-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await waitFor(
    () => hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 'e1' && r.result?.peerActionFailure?.reason === 'budget_exhausted',
    ),
    { label: 'e1 handover budget failure recorded while e2 in flight' },
  );
  assert.equal(hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' }).state, 'running');
  e2GateB.release();
  await hB.assertIdle();
  const endB = hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(endB.state, 'waiting');
  assert.equal(endB.exit.class, 'needs_ruling');
  assert.equal(endB.exit.reason, 'budget_exhausted');
  const qB = endB.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  assert.ok(endB.posts.some((p) => p.kind === 'broadcast' && p.refPostId === qB.id));
});

test('盲审回归：三席非盲 consult 两席同时交棒给已完成第三席且异步探测均不可用，必须齐卷广播并转 waiting', async (t) => {
  let allowProbe = true;
  let failProbeCount = 0;
  const bothProbing = createGate();
  const releaseProbes = createGate();
  t.after(() => releaseProbes.release());
  let hRef = null;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      probe: async () => {
        if (allowProbe) return { id: 'agy-acp', available: true };
        failProbeCount += 1;
        if (failProbeCount >= 2) {
          bothProbing.enter();
          releaseProbes.release();
        } else {
          await releaseProbes.hold();
        }
        return { id: 'agy-acp', available: false, reason: 'driver_unavailable', message: '并发探测不可用' };
      },
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e3') {
          return finish({ status: 'completed', reportText: 'e3 首轮完成' });
        }
        await waitFor(
          () => hRef.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
            (r) => r.memberId === 'e3' && r.status === 'completed',
          ),
          { label: 'e3 settled before e1/e2 handover' },
        );
        allowProbe = false;
        finish({
          status: 'completed',
          reportText: `${spec.memberId} 交棒 e3${actionBlock({ action: 'handover', to: 'e3', nextStep: '请整合' })}`,
        });
      },
    })],
  });
  hRef = h;

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-rw-f2-real',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: '双并发交棒失败必齐卷收敛',
      projectPath: withTempDir(t, 'ovsr-rw-f2-real-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['e3'] },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await bothProbing.entered;
  await h.assertIdle();

  const end = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(end.state, 'waiting', '双并发交棒失败严禁永久卡在 running');
  assert.ok(end.exit, '必须写出结构化 exit');
  assert.equal(end.exit.reason, 'driver_unavailable');
  const q = end.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  const bc = end.posts.find((p) => p.kind === 'broadcast' && p.refPostId === q.id);
  assert.ok(bc, '双并发交棒失败全部落账后必须写出齐卷广播');
  assert.equal(bc.payload.replies.length, 3);
});

test('盲审回归：非盲 consult 求助子 Run（ask_reply）失败时若仍有在途兄弟，不得提前冻结，待兄弟收齐齐卷并保留 peer_ask_incomplete', async (t) => {
  const e2Gate = createGate();
  t.after(() => e2Gate.release());
  let e2Finished = false;
  let hRef = null;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e3' && spec.input?.phase !== 'ask_reply') {
          return finish({ status: 'completed', reportText: 'e3 首轮完成' });
        }
        if (spec.memberId === 'e2') {
          e2Gate.enter();
          await e2Gate.hold();
          e2Finished = true;
          return finish({ status: 'completed', reportText: 'e2 正常完稿' });
        }
        if (spec.memberId === 'e1') {
          await e2Gate.entered;
          await waitFor(
            () => hRef.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
              (r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed',
            ),
            { label: 'e3 settled before e1 asks e3' },
          );
          return finish({
            status: 'completed',
            reportText: `求助 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '核对细节?' })}`,
          });
        }
        // e3 的 ask_reply 子 Run 失败，此时 e2 仍在途
        finish({ status: 'failed', reason: 'ask_reply_boom' });
      },
    })],
  });
  hRef = h;

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-rw-f5-ask-reply-fail',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: 'ask_reply 失败不提前冻结在途兄弟',
      projectPath: withTempDir(t, 'ovsr-rw-f5-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });

  await waitFor(
    () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.input?.phase === 'ask_reply' && r.status === 'failed',
    ),
    { label: 'ask_reply failed while e2 still running' },
  );
  const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(mid.state, 'running', 'ask_reply 失败且兄弟 e2 在途时，严禁提前切整案 waiting');
  assert.equal(mid.activeRunCount, 1);
  assert.equal(e2Finished, false);

  e2Gate.release();
  await h.assertIdle();
  const end = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(e2Finished, true);
  assert.equal(end.state, 'waiting');
  assert.equal(end.exit.class, 'fault');
  assert.equal(end.exit.reason, 'peer_ask_incomplete');
  const q = end.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  const bc = end.posts.find((p) => p.kind === 'broadcast' && p.refPostId === q.id);
  assert.ok(bc, '待在途兄弟完成后必须齐卷广播');
  assert.equal(bc.payload.replies.length, 3);
});

test('非盲 consult 旧段在途 Run 与轮内超时 inline 子 Run 均不得误判为活跃兄弟导致永久 running', async (t) => {
  // A) 旧段在途成员触发二段 target_busy -> 二段必须立即收口 waiting 并写出齐卷广播，严禁等旧段导致永久 running
  const oldE2Gate = createGate();
  t.after(() => oldE2Gate.release());
  let hARef = null;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        const seg = hARef.store.getRun(spec.runId, { viewer: 'internal_gather' })?.segment ?? 1;
        if (seg === 1 && spec.memberId === 'e2') {
          oldE2Gate.enter();
          await oldE2Gate.hold();
          return finish({ status: 'completed', reportText: '旧段 e2 迟答' });
        }
        if (seg === 2 && spec.memberId === 'e1') {
          return finish({
            status: 'completed',
            reportText: `求助旧段在途 e2${actionBlock({ action: 'ask_peer', to: ['e2'], question: '状态?' })}`,
          });
        }
        finish({ status: 'completed', reportText: `${spec.memberId} 正常完成` });
      },
    })],
  });
  hARef = hA;
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-r3-2a-start', template: 'consult', independentReview: false,
      maxRuns: 8, brief: '旧段在途不卡死二段齐卷', projectPath: withTempDir(t, 'ovsr-r3-2a-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e2'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await oldE2Gate.entered;
  await waitFor(
    () => hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.segment === 1 && r.memberId === 'e1' && r.status === 'completed',
    ),
    { label: 'segment 1 e1 settled before pause' },
  );
  const midA = hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' });
  const pA = await hA.controlCase({ input: { action: 'pause', requestId: 'req-r3-2a-pause', caseId: midA.id, expectedRevision: midA.revision } });
  await hA.resume({
    requestId: 'req-r3-2a-res',
    caseId: midA.id,
    expectedRevision: pA.receipt.revision,
    next: 'continue',
    targetMembers: ['e1'],
  });
  await waitFor(
    () => hA.store.getCase(midA.id, { viewer: 'internal_gather' })?.state === 'waiting',
    { label: 'segment 2 settled to waiting despite old segment 1 run' },
  );
  oldE2Gate.release();
  await hA.assertIdle();
  const endA = hA.store.getCase(midA.id, { viewer: 'internal_gather' });
  assert.equal(endA.state, 'waiting');
  assert.equal(endA.activeRunCount, 0);
  assert.equal(endA.exit.reason, 'target_busy');
  const q2A = endA.posts.filter((p) => p.kind === 'solicit').at(-1);
  assert.ok(endA.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q2A.id));

  // B) 轮内 inline ask_peer 超时后 e1 回合末再触发 ask_peer -> target_busy，不得因 inline 子 Run 卡死在 running
  const inlineGate = createGate();
  t.after(() => inlineGate.release());
  let hBRef = null;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    peerServerConfig: { port: 49999, instanceId: 'inst-test-1' },
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.inline === true) {
          inlineGate.enter();
          await inlineGate.hold();
          return finish({ status: 'completed', reportText: '轮内子 Run 迟答' });
        }
        if (spec.memberId === 'e2') return finish({ status: 'completed', reportText: 'e2 首轮完成' });
        await waitFor(
          () => hBRef.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
            (r) => r.memberId === 'e2' && r.status === 'completed',
          ),
          { label: 'e2 initial consult settled before inline ask' },
        );
        const args = spec.mcpServers?.[0]?.args ?? [];
        const eqArg = args.find((a) => String(a).startsWith('--peer-token='));
        const peerToken = eqArg ? eqArg.slice('--peer-token='.length) : args[args.indexOf('--peer-token') + 1];
        await hBRef.engine.handlePeerAsk({
          instanceId: 'inst-test-1', runId: spec.runId, peerToken, to: 'e2', question: '先轮内问一次', timeoutMs: 25,
        });
        await inlineGate.entered;
        finish({ status: 'completed', reportText: `再回合末求助${actionBlock({ action: 'ask_peer', to: ['e2'], question: '回合末再问' })}` });
      },
    })],
  });
  hBRef = hB;
  const sB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-r3-2b-start', template: 'consult', independentReview: false, peerMode: 'inline',
      maxRuns: 8, brief: 'inline 子 Run 不卡死齐卷', projectPath: withTempDir(t, 'ovsr-r3-2b-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['e2'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await waitFor(
    () => hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' })?.state === 'waiting',
    { label: 'consult settled to waiting while inline child run still running' },
  );
  inlineGate.release();
  await hB.assertIdle();
  const endB = hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(endB.state, 'waiting');
  assert.equal(endB.activeRunCount, 0);
  assert.equal(endB.exit.reason, 'target_busy');
  const q1B = endB.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  assert.ok(endB.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q1B.id));
});
