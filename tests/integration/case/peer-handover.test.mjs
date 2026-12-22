// 回合末直连 ask_peer / handover、轮内 handlePeerAsk 边界与原子回滚集成测试（零真实 Git/stdio、零静态能力覆写）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { createCaseDispatcher } from '../../../src/sidecar/case-dispatch.mjs';
import { createPeerAskCoordinator, planEndTurnAskPeerDirective, reserveEndTurnHandover } from '../../../src/sidecar/peer.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

function readCliFlagValue(args, flagName) {
  if (!Array.isArray(args)) return null;
  const prefix = `${flagName}=`;
  for (let i = 0; i < args.length; i += 1) {
    const item = String(args[i]);
    if (item.startsWith(prefix)) return item.slice(prefix.length);
    if (item === flagName && i + 1 < args.length) return String(args[i + 1]);
  }
  return null;
}

test('回合末 ask_peer 问 2 人精准预扣 N+1 并消费 returnHolds 返航（含尾块提示校验）', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-peer-hold-');
  let returnPrompt = '';
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'm1' && !spec.input?.askPostId) {
            finish({
              status: 'completed',
              reportText: '需要问两人。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2","m3"],"question":"核实接口"}\n```',
            });
            return;
          }
          if (spec.memberId === 'm2' || spec.memberId === 'm3') {
            finish({ status: 'completed', reportText: `REPLY_${spec.memberId}` });
            return;
          }
          returnPrompt = spec.rawPrompt;
          finish({ status: 'completed', reportText: '已完成。\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });

  const pCaseRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-ask-hold-exact',
      template: 'salon',
      startMode: 'sequential',
      brief: '精准验证 N+1 预扣',
      projectPath: projectDir,
      maxRuns: 4,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2', 'm3'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m3'] },
        { id: 'm3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const pCase = h.store.getCase(pCaseRes.receipt.caseId, { viewer: 'external' });
  assert.equal(pCase.remainingRuns, 0);
  assert.deepEqual(pCase.returnHolds, {});
  assert.ok(pCase.posts.some((p) => p.kind === 'ask' && p.toMembers.length === 2));
  assert.ok(returnPrompt.includes('REPLY_m2'));
  assert.ok(returnPrompt.includes('REPLY_m3'));
  assert.ok(returnPrompt.includes('{"action":"complete"}'));
  assert.ok(returnPrompt.includes('ask_human'));
  assert.ok(returnPrompt.includes('首行仅 ```ovsr-action，换行写'));
  assert.equal(returnPrompt.includes('```ovsr-action {"action":"complete"}'), false);
});

test('回合末 ask_peer 预留后暂停，未启动子 Run 与 returnHold 准确退回 @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-peer-refund-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (_spec, _ctx, { finish }) => {
          finish({
            status: 'completed',
            reportText: '问两人。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2","m3"],"question":"暂停退回"}\n```',
          });
        },
      }),
    ],
  });

  const origCommit = h.store.commitRunSettlementAndAdvance.bind(h.store);
  let pausedOnAsk = false;
  t.after(() => {
    h.store.commitRunSettlementAndAdvance = origCommit;
  });
  h.store.commitRunSettlementAndAdvance = (args) => {
    const r = origCommit(args);
    if (r?.triggerPost?.kind === 'ask' && !pausedOnAsk) {
      pausedOnAsk = true;
      const cSnap = h.store.getCase(r.case.id, { viewer: 'internal_gather' });
      h.store.controlCase({
        input: { action: 'pause', requestId: 'req-pause-ask-refund', caseId: r.case.id, expectedRevision: cSnap.revision },
      });
    }
    return r;
  };

  const rCaseRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-ask-refund-1',
      template: 'salon',
      startMode: 'sequential',
      brief: 'pause 退回 N+1',
      projectPath: projectDir,
      maxRuns: 4,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2', 'm3'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'm3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  h.store.commitRunSettlementAndAdvance = origCommit;
  assert.equal(pausedOnAsk, true);
  const rCase = h.store.getCase(rCaseRes.receipt.caseId);
  assert.equal(rCase.remainingRuns, 3, '初始 m1 耗 1，N+1=3 全部退回');
  assert.deepEqual(rCase.returnHolds, {});
});

test('回合末 ask_peer 深度 1 拒绝嵌套求助，非盲审 consult 先于汇合执行 ask_peer', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-peer-depth-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'm1' && !spec.input?.askPostId) {
            finish({ status: 'completed', reportText: '求助 m2。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"一层"}\n```' });
            return;
          }
          if (spec.memberId === 'm2') {
            finish({ status: 'completed', reportText: '答疑者违规再求助。\n\n```ovsr-action\n{"action":"ask_peer","to":["m3"],"question":"二层"}\n```' });
            return;
          }
          finish({ status: 'completed', reportText: 'done\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });

  const dRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-depth-1',
      template: 'salon',
      startMode: 'sequential',
      brief: '深度 1 测试',
      projectPath: projectDir,
      maxRuns: 5,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m3'] },
        { id: 'm3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const dCase = h.store.getCase(dRes.receipt.caseId);
  assert.equal(dCase.state, 'waiting');
  assert.equal(dCase.reason, 'peer_depth_exceeded');
  assert.equal(dCase.posts.find((p) => p.kind === 'reply' && p.fromMember === 'm2').payload.actionError.code, 'peer_depth_exceeded');
  assert.equal(dCase.runs.some((r) => r.memberId === 'm3'), false);

  // 非盲审 consult 的合法回合末 ask_peer 先于汇合分支执行（待 e2 落账 completed 后再由 e1 发起 ask_peer，消除 finish() 竞态）
  const e2DoneGate = createGate();
  let nbcRef = null;
  const nbcH = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'e1' && !spec.input?.askPostId && spec.input?.phase !== 'ask_return') {
            await e2DoneGate.entered;
            await waitFor(
              () => nbcRef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs.some((r) => r.memberId === 'e2' && r.status === 'completed'),
              { label: 'e2 settled completed' },
            );
            finish({ status: 'completed', reportText: '求助 e2。\n\n```ovsr-action\n{"action":"ask_peer","to":["e2"],"question":"核实结论"}\n```' });
            return;
          }
          if (spec.memberId === 'e2') {
            finish({ status: 'completed', reportText: 'E2_CONSULT_PEER_REPLY' });
            e2DoneGate.enter();
            return;
          }
          finish({ status: 'completed', reportText: 'e1 收到答复并完成' });
        },
      }),
    ],
  });
  nbcRef = nbcH;

  const nbcRes = await nbcH.startCase({
    input: {
      action: 'start',
      requestId: 'req-p11-consult-ask',
      template: 'consult',
      independentReview: false,
      maxRuns: 4,
      brief: 'NONBLIND_CONSULT_ASK',
      projectPath: projectDir,
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e2'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await nbcH.assertIdle();
  const nbcCase = nbcH.store.getCase(nbcRes.receipt.caseId);
  assert.equal(nbcCase.state, 'waiting');
  assert.equal(nbcCase.reason, 'consult_gathered');
  assert.ok(nbcCase.posts.some((p) => p.kind === 'ask' && p.fromMember === 'e1'));
  const nbcQ = nbcCase.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  assert.ok(nbcCase.posts.some((p) => p.kind === 'broadcast' && p.refPostId === nbcQ.id));
});

test('暂停期间答齐的 ask_peer returnHolds 在 resume(continue) 时消费返航 @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-peer-paused-ret-');
  const pauseDoneGate = createGate();
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'm1' && !spec.input?.askPostId && spec.input?.phase !== 'ask_return') {
            finish({ status: 'completed', reportText: '问 m2。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"暂停期间回答"}\n```' });
            return;
          }
          if (spec.memberId === 'm2') {
            await pauseDoneGate.hold();
            finish({ status: 'completed', reportText: 'M2_PAUSED_ANSWER' });
            return;
          }
          finish({ status: 'completed', reportText: 'm1 恢复返航完成\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });
  t.after(() => {
    pauseDoneGate.release();
  });

  const holdRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p111-hold',
      template: 'salon',
      startMode: 'sequential',
      maxRuns: 3,
      brief: 'PAUSED_ASK_HOLD',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await waitFor(() => Object.keys(h.store.getCase(holdRes.receipt.caseId, { viewer: 'internal_gather' }).returnHolds).length > 0, {
    label: 'ask return hold created',
  });
  const hMid = h.store.getCase(holdRes.receipt.caseId, { viewer: 'internal_gather' });
  const pHold = await h.controlCase({
    input: { action: 'pause', requestId: 'req-p111-pause', caseId: hMid.id, expectedRevision: hMid.revision },
  });
  pauseDoneGate.release();
  await waitFor(() => h.store.getCase(hMid.id, { viewer: 'internal_gather' }).runs.some((r) => r.memberId === 'm2' && r.status === 'completed'), {
    label: 'm2 answered while paused',
  });
  await h.resume({
    requestId: 'req-p111-res',
    caseId: hMid.id,
    expectedRevision: pHold.receipt.revision,
    next: 'continue',
  });
  await h.assertIdle();
  const hAfter = h.store.getCase(hMid.id, { viewer: 'internal_gather' });
  assert.deepEqual(hAfter.returnHolds, {});
  assert.equal(hAfter.runs.some((r) => r.input?.phase === 'ask_return'), true);
});

test('切段 resume(continue) 退回旧段仍在途的 ask 返航预留 returnHolds @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-peer-seg-refund-');
  const m2HoldGate = createGate();
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'm1' && !spec.input?.origPhase) {
            finish({ status: 'completed', reportText: '问 m2。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"跨段在途"}\n```' });
            return;
          }
          if (spec.memberId === 'm2') {
            await m2HoldGate.hold();
            finish({ status: 'completed', reportText: 'm2 晚答' });
            return;
          }
          finish({ status: 'completed', reportText: 'seg2 done\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });
  t.after(() => {
    m2HoldGate.release();
  });

  const holdRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p111-seg-refund',
      template: 'salon',
      startMode: 'sequential',
      maxRuns: 4,
      brief: '切段退 hold',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await waitFor(() => Object.keys(h.store.getCase(holdRes.receipt.caseId, { viewer: 'internal_gather' }).returnHolds).length === 1, {
    label: 'hold reserved while m2 in-flight',
  });
  const mid = h.store.getCase(holdRes.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(mid.remainingRuns, 1);
  const paused = await h.controlCase({
    input: { action: 'pause', requestId: 'req-p111-sr-p', caseId: mid.id, expectedRevision: mid.revision },
  });
  await h.resume({
    requestId: 'req-p111-sr-r',
    caseId: mid.id,
    expectedRevision: paused.receipt.revision,
    next: 'continue',
  });
  await waitFor(() => h.store.getCase(mid.id, { viewer: 'internal_gather' }).state === 'waiting', {
    label: 'seg2 completed while old m2 still held',
  });
  const afterSeg2 = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.deepEqual(afterSeg2.returnHolds, {});
  assert.equal(afterSeg2.remainingRuns, 2, '旧段在途 hold=1 必须退回预算，且下一席 m2 忙时不误重派 m1');
  m2HoldGate.release();
  await h.assertIdle();
});

test('热移除 custom-* 预设后 ask_peer 与 handover 安全转 waiting(worker_preset_missing) 且零孤儿帖', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-peer-hot-remove-');
  const baseWorkers = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-peer', adapter: 'agy-acp', label: '热移除目标' }],
    }),
    { source: 'file' },
  );
  const mutableWorkers = {
    revision: baseWorkers.revision,
    source: 'test',
    workers: [...baseWorkers.workers],
    byId: { ...baseWorkers.byId },
    warnings: [],
  };
  let mode = 'ask_peer';
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: mutableWorkers,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          delete mutableWorkers.byId['custom-peer'];
          mutableWorkers.workers = mutableWorkers.workers.filter((w) => w.id !== 'custom-peer');
          mutableWorkers.revision += 1;
          finish({
            status: 'completed',
            reportText: mode === 'ask_peer'
              ? '求助已移除预设。\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"还在吗"}\n```'
              : '交棒已移除预设。\n\n```ovsr-action\n{"action":"handover","to":"m2","nextStep":"请接棒"}\n```',
          });
        },
      }),
    ],
  });

  const askHot = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-fp3-r4-ask',
      template: 'salon',
      startMode: 'sequential',
      maxRuns: 4,
      brief: 'ask_peer 热移除',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
        { id: 'm2', profile: 'custom-peer', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const askCase = h.store.getCase(askHot.receipt.caseId);
  assert.equal(askCase.state, 'waiting');
  assert.equal(askCase.reason, 'worker_preset_missing');
  assert.equal(askCase.posts.filter((p) => p.kind === 'ask').length, 0);
  assert.equal(askCase.remainingRuns, 3);

  mutableWorkers.byId['custom-peer'] = baseWorkers.byId['custom-peer'];
  mutableWorkers.workers = [...baseWorkers.workers];
  mutableWorkers.revision += 1;
  mode = 'handover';
  const hoHot = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-fp3-r4-ho',
      template: 'salon',
      startMode: 'sequential',
      maxRuns: 4,
      brief: 'handover 热移除',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['m2'] },
        { id: 'm2', profile: 'custom-peer', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const hoCase = h.store.getCase(hoHot.receipt.caseId);
  assert.equal(hoCase.state, 'waiting');
  assert.equal(hoCase.reason, 'worker_preset_missing');
  assert.equal(hoCase.posts.filter((p) => p.kind === 'handover').length, 0);
  assert.equal(hoCase.remainingRuns, 3);
});

test('probe 降级 stop 拒绝轮内 ask_peer，且探测异常显式传播 driver_unavailable', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-peer-probe-err-');
  const inlineWorkersState = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      slots: { worker: { inlinePeer: true } },
    }),
    { source: 'file' },
  );
  // 通过 probe() 返回 stop 差异真实触发不可中断降级，绝不伪造 agy-acp 静态 capabilities
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: inlineWorkersState,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        probeCapabilities: { stop: 'external' },
      }),
    ],
  });

  const disp = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    workersState: inlineWorkersState,
    instanceId: 'inst-test-1',
  });
  const extCoord = createPeerAskCoordinator({
    store: h.store,
    dispatcher: disp,
    getInstanceId: () => 'inst-test-1',
    launchPeerRun: () => {},
    stopPeerRun: () => {},
  });
  const extCase = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-ext-stop-inline',
      template: 'single',
      peerMode: 'inline',
      brief: 'probe 降级拒绝轮内',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true }],
    },
    instanceId: 'inst-test-1',
  });
  const extAsk = await extCoord.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: extCase.runs[0].id,
    peerToken: extCoord.issueToken(extCase.runs[0].id),
    to: 'm2',
    question: 'q',
  });
  assert.equal(extAsk.ok, false);
  assert.equal(extAsk.error.code, 'INLINE_PEER_UNSUPPORTED');
  assert.equal(extAsk.error.reason, 'driver_not_interruptible');

  const errCoord = createPeerAskCoordinator({
    store: h.store,
    dispatcher: {
      getWorkerPreset: (m) => disp.getWorkerPreset(m),
      checkDriverForMember: async () => {
        throw new Error('probe crashed');
      },
    },
    getInstanceId: () => 'inst-test-1',
    launchPeerRun: () => {},
    stopPeerRun: () => {},
  });
  const errAsk = await errCoord.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: extCase.runs[0].id,
    peerToken: errCoord.issueToken(extCase.runs[0].id),
    to: 'm2',
    question: 'q',
  });
  assert.equal(errAsk.ok, false);
  assert.equal(errAsk.error.code, 'UNSUPPORTED');
  assert.equal(errAsk.error.reason, 'driver_unavailable');
});

test('轮内答疑 24KiB 完整返回与 72KiB 显式 truncated 披露', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-peer-large-');
  const workersInline = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-inline', adapter: 'agy-acp', inlinePeer: true }],
    }),
    { source: 'file' },
  );
  let peerRes24k = null;
  let peerRes72k = null;
  const bothReceivedGate = createGate();
  let h;
  h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: workersInline,
    peerServerConfig: { port: 12345, instanceId: 'inst-test-1' },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `n4-${spec.runId}` });
          if (spec.memberId === 'p1') {
            if (peerRes24k && peerRes72k) {
              finish({ status: 'completed', reportText: 'done\n\n```ovsr-action\n{"action":"complete"}\n```' });
              return;
            }
            const parentTok = readCliFlagValue(spec.mcpServers?.[0]?.args, '--peer-token');
            peerRes24k = await h.engine.handlePeerAsk({
              instanceId: 'inst-test-1',
              runId: spec.runId,
              peerToken: parentTok,
              to: 'p2',
              question: 'REPLY_24K',
            });
            peerRes72k = await h.engine.handlePeerAsk({
              instanceId: 'inst-test-1',
              runId: spec.runId,
              peerToken: parentTok,
              to: 'p2',
              question: 'REPLY_72K',
            });
            bothReceivedGate.enter();
            finish({ status: 'completed', reportText: 'inline parent done\n\n```ovsr-action\n{"action":"complete"}\n```' });
            return;
          }
          const q = String(spec.input?.question || '');
          finish({
            status: 'completed',
            reportText: q.includes('REPLY_24K') ? `${'K'.repeat(24 * 1024)}_END24` : `${'Z'.repeat(72 * 1024)}_END72`,
          });
        },
      }),
    ],
  });

  await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-fin-n4-inline-sal',
      template: 'salon',
      startMode: 'sequential',
      peerMode: 'inline',
      maxRuns: 5,
      brief: '轮内答疑大文本测试',
      projectPath: projectDir,
      members: [
        { id: 'p1', profile: 'custom-inline', purpose: 'research', access: 'read', canAsk: ['p2'] },
        { id: 'p2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await bothReceivedGate.entered;
  await h.assertIdle();
  assert.equal(peerRes24k.ok, true);
  assert.equal(peerRes24k.truncated, undefined);
  assert.ok(peerRes24k.reply.endsWith('_END24'));
  assert.equal(peerRes72k.ok, true);
  assert.equal(peerRes72k.truncated, true);
  assert.ok(peerRes72k.totalBytes > 65536);
  assert.equal(peerRes72k.nextOffset, 65536);
  assert.equal(typeof peerRes72k.reportPath, 'string');
  assert.equal(peerRes72k.postId, peerRes72k.replyPostId);
});

test('handlePeerAsk / planEndTurnAskPeerDirective+reserveRuns / reserveEndTurnHandover 失败回滚零孤儿帖与零 inlineSeq 污染', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-peer-rollback-');
  const storeHarness = createStoreHarness(t, { instanceId: 'inst-b3', autoRecover: false });
  const store = storeHarness.store;

  const startInline = store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-b3-inline-1',
      template: 'consult',
      peerMode: 'inline',
      maxRuns: 1,
      brief: 'inline ask rollback',
      projectPath: projectDir,
      members: [
        { id: 'alpha', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['beta'] },
        { id: 'beta', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
    project: { projectId: 'proj-b3', root: projectDir },
    initialRuns: [],
  });
  const inlineCaseId = startInline.receipt.caseId;
  const initSolicit = store.posts.appendSolicit({
    caseId: inlineCaseId,
    segment: 1,
    toMembers: ['alpha'],
    payload: { phase: 'consult' },
  });
  const parentRun = store.reserveRuns({
    caseId: inlineCaseId,
    segment: 1,
    triggerPostId: initSolicit.id,
    runs: [{ memberId: 'alpha', purpose: 'research', access: 'read', adapter: 'agy-acp' }],
    instanceId: 'inst-b3',
  }).runs[0];

  const coord = createPeerAskCoordinator({
    store,
    dispatcher: {
      getWorkerPreset: () => ({ id: 'worker', adapter: 'agy-acp', inlinePeer: true }),
      checkDriverForMember: async () => ({ driverId: 'agy-acp', effective: { stop: 'process', inlinePeer: true } }),
      buildSnapshotForMember: (m, adapter) => ({
        snapshotVersion: 1,
        workerId: m.workerId,
        label: m.alias || m.workerId,
        registryRevision: 0,
        adapter,
        role: 'acp',
        model: 'gemini-helium',
        thoughtLevel: 'high',
      }),
    },
    getInstanceId: () => 'inst-b3',
    launchPeerRun: (item) => {
      const reply = store.settleRun({
        runId: item.run.id,
        instanceId: 'inst-b3',
        status: 'completed',
        replyPost: { fromMember: item.member.id, refPostId: item.triggerPost.id, payload: { text: 'ok' } },
      });
      coord.notifyPeerChildSettled(item.run.id, reply.run, reply.post);
    },
    stopPeerRun: async () => {},
  });
  const token = coord.issueToken(parentRun.id);
  const exhaustedRes = await coord.handlePeerAsk({
    instanceId: 'inst-b3',
    runId: parentRun.id,
    peerToken: token,
    to: 'beta',
    question: '预算不足不应写帖或递增 inlineSeq',
  });
  assert.equal(exhaustedRes.ok, false);
  assert.equal(exhaustedRes.error.code, 'BUDGET_EXHAUSTED');
  assert.equal(exhaustedRes.error.remainingRuns, 0);
  assert.equal(store.posts.listPostsByCaseAndKind(inlineCaseId, 'ask', { viewer: 'internal_gather' }).length, 0);

  store.refundBudget({ caseId: inlineCaseId, amount: 1 });
  const okRes = await coord.handlePeerAsk({
    instanceId: 'inst-b3',
    runId: parentRun.id,
    peerToken: token,
    to: 'beta',
    question: '首次成功求助',
  });
  assert.equal(okRes.ok, true);
  const askPosts = store.posts.listPostsByCaseAndKind(inlineCaseId, 'ask', { viewer: 'internal_gather' });
  assert.equal(askPosts.length, 1);
  assert.equal(askPosts[0].payload.inlineSeq, 1);

  store.refundBudget({ caseId: inlineCaseId, amount: 2 });
  const origReserve = store.reserveRuns.bind(store);
  let failOnce = true;
  const flakyStore = {
    ...store,
    reserveRuns: (args) => {
      if (failOnce) {
        failOnce = false;
        return origReserve({
          ...args,
          runs: args.runs.map((r) => ({ ...r, sessionKey: 'sess-conflict-b3' })),
        });
      }
      return origReserve(args);
    },
  };
  store.applyRunEvent({ runId: parentRun.id, instanceId: 'inst-b3', event: { type: 'reserve_keys', sessionKey: 'sess-conflict-b3' } });

  const runAskViaReserve = (question) => {
    const planned = planEndTurnAskPeerDirective({
      dispatcher: null,
      caseRecord: store.getCase(inlineCaseId, { viewer: 'internal_gather' }),
      run: parentRun,
      evaluation: { action: { action: 'ask_peer', to: ['beta'], question }, currentDepth: 0 },
    });
    if (!planned.ok) return planned;
    try {
      const r = flakyStore.reserveRuns({
        caseId: inlineCaseId, segment: parentRun.segment, expectedCaseState: 'running', expectedSegment: parentRun.segment,
        triggerPost: planned.reserve.triggerPost, runs: planned.reserve.runs, instanceId: 'inst-b3', returnHoldCount: planned.reserve.returnHoldCount,
      });
      return { ok: true, askPost: r.triggerPost, runs: r.runs };
    } catch (err) {
      return { ok: false, code: err?.details?.reason || err?.code || 'reserve_failed' };
    }
  };

  const askFail = runAskViaReserve('回滚测试');
  assert.equal(askFail.ok, false);
  assert.equal(askFail.code, 'session_key_busy');
  assert.equal(store.posts.listPostsByCaseAndKind(inlineCaseId, 'ask', { viewer: 'internal_gather' }).filter((p) => p.sourceRunId === parentRun.id).length, 0);

  const askRetry = runAskViaReserve('重试应成功');
  assert.equal(askRetry.ok, true);
  store.settleRun({
    runId: askRetry.runs[0].id,
    instanceId: 'inst-b3',
    status: 'completed',
    replyPost: { fromMember: 'beta', refPostId: askRetry.askPost.id, payload: { text: 'done' } },
  });
  store.refundBudget({ caseId: inlineCaseId, amount: 0, holdPostId: askRetry.askPost.id, refundHold: true });

  failOnce = true;
  const hoFail = await reserveEndTurnHandover({
    store: flakyStore,
    dispatcher: null,
    caseRecord: store.getCase(inlineCaseId, { viewer: 'internal_gather' }),
    run: parentRun,
    evaluation: { action: { action: 'handover', to: 'beta', nextStep: '交棒回滚' }, currentDepth: 0 },
    instanceId: 'inst-b3',
  });
  assert.equal(hoFail.ok, false);
  assert.equal(hoFail.code, 'session_key_busy');
  assert.equal(store.posts.listPostsByCaseAndKind(inlineCaseId, 'handover', { viewer: 'internal_gather' }).length, 0);

  const hoRetry = await reserveEndTurnHandover({
    store: flakyStore,
    dispatcher: null,
    caseRecord: store.getCase(inlineCaseId, { viewer: 'internal_gather' }),
    run: parentRun,
    evaluation: { action: { action: 'handover', to: 'beta', nextStep: '交棒重试应成功' }, currentDepth: 0 },
    instanceId: 'inst-b3',
  });
  assert.equal(hoRetry.ok, true);
  assert.equal(hoRetry.handoverPost.kind, 'handover');
  assert.equal(hoRetry.runs[0].input.handoverPostId, hoRetry.handoverPost.id);
});
