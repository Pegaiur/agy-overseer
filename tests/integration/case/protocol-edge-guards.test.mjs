// 协议边界收口回归测试：评审阶段重建与 .done 信号、ask_reply turnContext 与交棒只读拒收、single 结案、配对预算补额与角色/权限保持。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPeerAskCoordinator } from '../../../src/sidecar/peer.mjs';
import {
  CASE_CONTEXT_BUILDER,
  RL_MEMBERS,
  actionBlock,
  assertDoneSignal,
  createFakeWorktreeManager,
  makeMutableWorkersState,
} from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

test('1. 评审阶段恢复精准重建盲审（不重派 I1/非盲审 continue）且预留失败发射新段 .done', async (t) => {
  const { base, mutable } = makeMutableWorkersState([{ id: 'custom-rev', adapter: 'agy-acp', label: '可热删评审' }]);
  const hA = createEngineHarness(t, {
    workersState: mutable,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') {
          delete mutable.byId['custom-rev'];
          mutable.workers = mutable.workers.filter((w) => w.id !== 'custom-rev');
          return finish({ status: 'completed', reportText: 'v1' });
        }
        assert.equal(spec.input?.phase, 'review');
        assert.equal(spec.input?.turnContext?.stage, 'review');
        finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-edge-3a', template: 'review_loop', brief: '评审预设缺失恢复', projectPath: withTempDir(t, 'ovsr-edge-rev-preset-'), maxRuns: 4,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'r1', role: 'reviewer', profile: 'custom-rev', purpose: 'review', access: 'read' }],
    },
  });
  await hA.assertIdle();
  const cS1 = hA.store.getCase(sA.receipt.caseId);
  assert.equal(cS1.exit.reason, 'worker_preset_missing');
  const v1Id = cS1.currentV;

  await hA.resume({ requestId: 'req-edge-3a-s2', caseId: cS1.id, expectedRevision: cS1.revision });
  await hA.assertIdle();
  const cS2 = hA.store.getCase(cS1.id);
  assert.equal(cS2.segment, 2);
  await assertDoneSignal(hA, cS2.id, 2);

  mutable.byId['custom-rev'] = base.byId['custom-rev'];
  mutable.workers = [...base.workers];
  await hA.resume({ requestId: 'req-edge-3a-s3', caseId: cS2.id, expectedRevision: cS2.revision });
  await hA.assertIdle();
  const cS3 = hA.store.getCase(cS1.id);
  assert.equal(cS3.exit.reason, 'review_approved');
  assert.equal(cS3.runs.filter((r) => r.input?.phase === 'implement').length, 1);
  assert.equal(cS3.currentV, v1Id);

  // 1v2 I1 后预算不足，补 2 次并省略 next -> 正规盲审直接收敛
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        assert.equal(spec.input?.phase, 'review');
        finish({ status: 'completed', reportText: `批${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-edge-3b', template: 'review_loop', brief: '1v2 补额度直接盲审', projectPath: withTempDir(t, 'ovsr-edge-rev-bud-'), maxRuns: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const cBWait = hB.store.getCase(sB.receipt.caseId);
  await hB.resume({ requestId: 'req-edge-3b-go', caseId: cBWait.id, expectedRevision: cBWait.revision, extraRuns: 2 });
  await hB.assertIdle();
  const cBEnd = hB.store.getCase(cBWait.id);
  assert.equal(cBEnd.exit.reason, 'review_approved');
  assert.equal(cBEnd.remainingRuns, 0);
  for (const rr of cBEnd.runs.filter((r) => r.input?.phase === 'review')) {
    assert.equal(cBEnd.posts.find((p) => p.id === rr.triggerPostId).payload.independentReview, true);
  }
});

test('2. 只读成员禁受交棒产交付，end_turn/inline ask_reply 含 turnContext 且失败恢复不升格顾问', async (t) => {
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        finish({ status: 'completed', reportText: `交棒只读${actionBlock({ action: 'handover', to: 'r1', nextStep: '请接棒' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-edge-4a', template: 'review_loop', brief: '禁交棒只读评审', projectPath: withTempDir(t, 'ovsr-edge-ho-ro-'), maxRuns: 5,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['r1'] }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hA.assertIdle();
  assert.equal(hA.store.getCase(sA.receipt.caseId).exit.reason, 'handover_target_not_writable');
  assert.equal(hA.store.getCase(sA.receipt.caseId).runs.some((r) => r.memberId === 'r1'), false);

  // end_turn ask_reply 含 turnContext(via='ask_reply')，顾问答疑失败恢复回退 author
  let advTurnCtx = null;
  let authorCalls = 0;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'adv') { advTurnCtx = spec.input?.turnContext ?? null; return finish({ status: 'failed', reason: 'advisor_crash' }); }
        if (spec.memberId === 'author') { authorCalls += 1; return finish({ status: 'completed', reportText: authorCalls === 1 ? `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '边界?' })}` : '作者完成 v1' }); }
        finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-edge-4b', template: 'review_loop', brief: '顾问失败恢复守权', projectPath: withTempDir(t, 'ovsr-edge-adv-fail-'), maxRuns: 6,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] }, { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hB.assertIdle();
  const cBWait = hB.store.getCase(sB.receipt.caseId);
  assert.equal(cBWait.exit.reason, 'peer_ask_incomplete');
  assert.deepEqual(advTurnCtx, { stage: 'implement', via: 'ask_reply', originRunId: cBWait.runs[0].id, cycle: 0, round: 1 });
  await hB.resume({ requestId: 'req-edge-4b-go', caseId: cBWait.id, expectedRevision: cBWait.revision });
  await hB.assertIdle();
  const cBEnd = hB.store.getCase(cBWait.id);
  assert.equal(cBEnd.exit.reason, 'review_approved');
  assert.equal(cBEnd.posts.find((p) => p.id === cBEnd.currentV).fromMember, 'author');

  // inline ask_peer 的 ask_reply 同样写入规范化 turnContext(via='ask_reply')
  const inlineStore = createStoreHarness(t, { instanceId: 'inst-in', autoRecover: false });
  const startedIn = inlineStore.store.startCase({
    input: {
      action: 'start', requestId: 'req-edge-4c', template: 'review_loop', peerMode: 'inline', brief: 'inline turnContext', projectPath: withTempDir(t, 'ovsr-edge-inline-tc-'), maxRuns: 4,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] }, { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
    initialRuns: [{ memberId: 'author', purpose: 'implement', access: 'write', adapter: 'agy-acp', input: { phase: 'implement', turnContext: { stage: 'implement', cycle: 0, round: 1 } } }],
  });
  const parentRunIn = startedIn.runs[0];
  let childTurnCtxIn = null;
  const peerCoord = createPeerAskCoordinator({
    store: inlineStore.store,
    dispatcher: {
      getWorkerPreset: () => ({ id: 'worker', adapter: 'agy-acp', inlinePeer: true }),
      checkDriverForMember: async () => ({ driverId: 'agy-acp', effective: { stop: 'process', inlinePeer: true } }),
      buildSnapshotForMember: (m, adapter) => ({ snapshotVersion: 1, workerId: m.workerId, label: m.alias || m.workerId, registryRevision: 0, adapter, role: 'acp', model: 'gemini-helium', thoughtLevel: 'high' }),
    },
    getInstanceId: () => 'inst-in',
    launchPeerRun: (item) => {
      childTurnCtxIn = item.run.input?.turnContext ?? null;
      const done = inlineStore.store.settleRun({ runId: item.run.id, instanceId: 'inst-in', status: 'completed', replyPost: { fromMember: item.member.id, refPostId: item.triggerPost.id, payload: { text: 'ok' } } });
      peerCoord.notifyPeerChildSettled(item.run.id, done.run, done.post);
    },
    stopPeerRun: async () => {},
  });
  const inlineRes = await peerCoord.handlePeerAsk({ instanceId: 'inst-in', runId: parentRunIn.id, peerToken: peerCoord.issueToken(parentRunIn.id), to: 'adv', question: '边界?' });
  assert.equal(inlineRes.ok, true);
  assert.deepEqual(childTurnCtxIn, { stage: 'implement', via: 'ask_reply', originRunId: parentRunIn.id, cycle: 0, round: 1 });
});

test('3. single ask_human 恢复结案与自动恢复返工配对预算补额闭环', async (t) => {
  let call = 0;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        call += 1;
        finish({ status: 'completed', reportText: call === 1 ? `请问${actionBlock({ action: 'ask_human', question: '继续?' })}` : `完成${actionBlock({ action: 'complete' })}` });
      },
    })],
  });
  const sA = await hA.startCase({ input: { action: 'start', requestId: 'req-edge-5', template: 'single', brief: 'single 人工回灌', projectPath: withTempDir(t, 'ovsr-edge-single-ask-'), maxRuns: 3, members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }] } });
  await hA.assertIdle();
  const cWait = hA.store.getCase(sA.receipt.caseId);
  await hA.resume({ requestId: 'req-edge-5-go', caseId: cWait.id, expectedRevision: cWait.revision, message: '确认继续' });
  await hA.assertIdle();
  const cEnd = hA.store.getCase(cWait.id);
  assert.equal(cEnd.state, 'closed');
  assert.equal(cEnd.exit.reason, 'single_completed');
  await assertDoneSignal(hA, cEnd.id, 2);

  let rev = 0;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        if (spec.input?.phase === 'rework') return finish({ status: 'completed', reportText: `已改${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        rev += 1;
        finish({ status: 'completed', reportText: rev === 1 ? `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `通过${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sB = await hB.startCase({ input: { action: 'start', requestId: 'req-edge-7', template: 'review_loop', brief: '配对预算恢复', projectPath: withTempDir(t, 'ovsr-edge-pair-'), maxRuns: 2, maxReworks: 1, members: RL_MEMBERS } });
  await hB.assertIdle();
  const c1 = hB.store.getCase(sB.receipt.caseId);
  await hB.resume({ requestId: 'req-edge-7-add1', caseId: c1.id, expectedRevision: c1.revision, extraRuns: 1 });
  await hB.assertIdle();
  const c2 = hB.store.getCase(c1.id);
  assert.equal(c2.exit.reason, 'budget_exhausted');
  assert.equal(c2.remainingRuns, 1);
  assert.equal(c2.runs.filter((r) => r.input?.phase === 'rework').length, 0);
  await assertDoneSignal(hB, c2.id, 2);
  await hB.resume({ requestId: 'req-edge-7-add2', caseId: c2.id, expectedRevision: c2.revision, extraRuns: 1 });
  await hB.assertIdle();
  assert.equal(hB.store.getCase(c1.id).exit.reason, 'review_approved');
});

test('4. 双作者跨版本回灌不覆盖新广播，且 implement 预算不足补额恢复保持可写', async (t) => {
  let revRound = 0;
  let bReworkCount = 0;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'I1 V1' });
        if (spec.input?.phase === 'review') {
          revRound += 1;
          return finish({ status: 'completed', reportText: revRound <= 2 ? `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        }
        if (spec.input?.phase === 'rework' && spec.memberId === 'authorA' && revRound === 1) return finish({ status: 'completed', reportText: `交棒 B${actionBlock({ action: 'handover', to: 'authorB', nextStep: 'V2' })}` });
        if (spec.input?.phase === 'handover') return finish({ status: 'completed', reportText: `V2 改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        if (spec.input?.phase === 'rework' && spec.memberId === 'authorB') { bReworkCount += 1; return finish({ status: 'completed', reportText: `提问${actionBlock({ action: 'ask_human', question: 'V3?' })}` }); }
        finish({ status: 'completed', reportText: `V3 改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-grd-7a', template: 'review_loop', brief: '双作者跨版回灌', projectPath: withTempDir(t, 'ovsr-grd-reg-a-'), maxRuns: 12, maxReworks: 2,
      members: [{ id: 'authorA', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['authorB'] }, { id: 'authorB', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hA.assertIdle();
  const wA = hA.store.getCase(sA.receipt.caseId);
  assert.equal(bReworkCount, 1);
  const bc2 = wA.posts.filter((p) => p.kind === 'broadcast' && p.payload?.kind === 'gather').at(-1);
  await hA.resume({ requestId: 'req-grd-7a-ans', caseId: wA.id, expectedRevision: wA.revision, targetMembers: ['authorA'], message: '完成 V3' });
  await hA.assertIdle();
  const endA = hA.store.getCase(wA.id);
  assert.equal(endA.exit.reason, 'review_approved');
  assert.equal(endA.runs.find((r) => r.memberId === 'authorA' && r.input?.phase === 'rework' && r.segment === endA.segment).input.turnContext.broadcastPostId, bc2.id);

  let i1Calls = 0;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') {
          i1Calls += 1;
          if (i1Calls === 1) return finish({ status: 'completed', reportText: `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '边界' })}` });
          assert.equal(spec.input.access, 'write');
          return finish({ status: 'completed', reportText: 'I1 交付' });
        }
        finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-grd-7b', template: 'review_loop', brief: 'I1 补额保持可写', projectPath: withTempDir(t, 'ovsr-grd-reg-b-'), maxRuns: 2,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] }, { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hB.assertIdle();
  const wB = hB.store.getCase(sB.receipt.caseId);
  assert.equal(wB.exit.reason, 'budget_exhausted');
  await hB.resume({ requestId: 'req-grd-7b-add', caseId: wB.id, expectedRevision: wB.revision, extraRuns: 1 });
  await hB.assertIdle();
  assert.equal(hB.store.getCase(wB.id).exit.reason, 'review_approved');
});

test('5. 补额恢复保留原责任成员与实际权限：只读顾问不升写为 lead，双作者 B 返工不改派 A', async (t) => {
  let advCalls = 0;
  let advResumeAccess = null;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author') return finish({ status: 'completed', reportText: `确认${actionBlock({ action: 'ask_human', question: '让顾问先看' })}` });
        if (spec.memberId === 'adv') {
          advCalls += 1;
          if (advCalls === 1) return finish({ status: 'completed', reportText: `转问${actionBlock({ action: 'ask_peer', to: ['r1'], question: '核对' })}` });
          advResumeAccess = spec.input.access;
          return finish({ status: 'completed', reportText: '顾问只读补充' });
        }
        finish({ status: 'completed', reportText: `不应误审${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-advb-1', template: 'review_loop', brief: '顾问补额不升写', projectPath: withTempDir(t, 'ovsr-grd-adv-budget-'), maxRuns: 2,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['r1'] }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hA.assertIdle();
  const wA1 = hA.store.getCase(sA.receipt.caseId);
  await hA.resume({ requestId: 'req-advb-2', caseId: wA1.id, expectedRevision: wA1.revision, targetMembers: ['adv'], message: '先看现状' });
  await hA.assertIdle();
  const wA2 = hA.store.getCase(wA1.id);
  await hA.resume({ requestId: 'req-advb-2b-nobudget', caseId: wA1.id, expectedRevision: wA2.revision });
  await hA.assertIdle();
  const wA2b = hA.store.getCase(wA1.id);
  assert.equal(wA2b.exit.anchor.sourceRunId, wA2.exit.anchor.sourceRunId);
  await hA.controlCase({ input: { action: 'pause', requestId: 'req-advb-2c-pause', caseId: wA1.id, expectedRevision: wA2b.revision, reason: '人工复核暂停 备注' } });
  const wA2c = hA.store.getCase(wA1.id);
  assert.equal(wA2c.exit.anchor.sourceRunId, wA2.exit.anchor.sourceRunId);
  await hA.resume({ requestId: 'req-advb-3', caseId: wA1.id, expectedRevision: wA2c.revision, extraRuns: 2 });
  await hA.assertIdle();
  const endA = hA.store.getCase(wA1.id);
  const seg4Runs = endA.runs.filter((r) => r.segment === endA.segment);
  assert.equal(seg4Runs[0].memberId, 'adv');
  assert.equal(seg4Runs[0].status, 'completed');
  assert.equal(seg4Runs[0].access, 'read');
  assert.equal(advResumeAccess, 'read');
  assert.equal(endA.currentV, null);

  let bReworkCalls = 0;
  let r1Calls = 0;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'authorA') return finish({ status: 'completed', reportText: `交棒 B${actionBlock({ action: 'handover', to: 'authorB', nextStep: 'B 完稿' })}` });
        if (spec.memberId === 'authorB' && spec.input?.phase !== 'rework') return finish({ status: 'completed', reportText: 'B 产出 V1' });
        if (spec.memberId === 'r1') { r1Calls += 1; return finish({ status: 'completed', reportText: r1Calls === 1 ? `需改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `通过${actionBlock({ action: 'complete', outcome: 'approve' })}` }); }
        bReworkCalls += 1;
        finish({ status: 'completed', reportText: bReworkCalls === 1 ? `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '细节' })}` : `已修复${actionBlock({ action: 'complete', outcome: 'changed' })}` });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-dualb-1', template: 'review_loop', brief: '双作者 B 返工补额', projectPath: withTempDir(t, 'ovsr-grd-dual-budget-'), maxRuns: 5, maxReworks: 2,
      members: [
        { id: 'authorA', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['authorB'] },
        { id: 'authorB', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const wB = hB.store.getCase(sB.receipt.caseId);
  assert.equal(wB.exit.reason, 'budget_exhausted');
  await hB.resume({ requestId: 'req-dualb-2', caseId: wB.id, expectedRevision: wB.revision, extraRuns: 2 });
  await hB.assertIdle();
  const endB = hB.store.getCase(wB.id);
  const seg2Rework = endB.runs.find((r) => r.segment === 2 && r.input?.phase === 'rework');
  assert.equal(seg2Rework.memberId, 'authorB');
  assert.equal(seg2Rework.access, 'write');
  assert.equal(endB.exit.reason, 'review_approved');
});

test('6. TD-P0-5 single 写委托（direct/worktree）经 retry/ask_human/budget_exhausted 恢复保持写锁、重挂原树并产交付；只读保持只读', async (t) => {
  // 6A) dispatch(purpose='implement', isolation='worktree') -> 失败 -> 无预算 resume(budget_exhausted) -> 补额恢复 -> 重挂原 worktree 冻结交付并闭案
  const storeWt = createStoreHarness(t);
  const wtState = { current: { changed: ['src/app.mjs'], diff: 'diff --git a/src/app.mjs\n+fix\n' } };
  const wtMgr = createFakeWorktreeManager(storeWt.runsDir, wtState, { repoKey: 'repo:single-wt' });
  let wtCalls = 0;
  const seenWtRuns = [];
  const hWt = createEngineHarness(t, {
    storeHarness: storeWt,
    worktreeManager: wtMgr,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        wtCalls += 1;
        seenWtRuns.push({
          call: wtCalls,
          access: spec.input?.access,
          purpose: spec.input?.purpose,
          effectiveIsolation: spec.workspace?.effectiveIsolation ?? null,
          worktree: spec.workspace?.worktreePath ?? spec.workspaceAttach?.worktreePath ?? null,
        });
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (wtCalls === 1) {
          return finish({ status: 'failed', reason: 'transient_crash' });
        }
        finish({ status: 'completed', reportText: '已在原 worktree 完成修改' });
      },
    })],
  });
  const startedWt = await hWt.startCase({
    kind: 'dispatch',
    input: {
      requestId: 'req-td-p0-5-wt',
      profile: 'worker',
      purpose: 'implement',
      isolation: 'worktree',
      prompt: '修复 single worktree 写委托恢复',
      projectPath: withTempDir(t, 'ovsr-td-p0-5-wt-'),
    },
  });
  await hWt.assertIdle();
  const cWt1 = storeWt.store.getCase(startedWt.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cWt1.state, 'waiting');
  assert.equal(cWt1.exit.reason, 'run_failed');
  assert.equal(cWt1.remainingRuns, 0);
  const ownedWtBefore = cWt1.workspaces.find((w) => w.kind === 'worktree');
  assert.ok(ownedWtBefore, '首轮应已创建自有 worktree');

  // 不补预算直接恢复 -> 落 needs_ruling / budget_exhausted
  await hWt.resume({ requestId: 'req-td-p0-5-wt-nobud', caseId: cWt1.id, expectedRevision: cWt1.revision });
  await hWt.assertIdle();
  const cWt2 = storeWt.store.getCase(cWt1.id, { viewer: 'internal_gather' });
  assert.equal(cWt2.exit.class, 'needs_ruling');
  assert.equal(cWt2.exit.reason, 'budget_exhausted');

  // 补额恢复（预算续跑）-> 保持 write/implement、重挂原 worktree、经 controlPost 触发、冻结交付并闭案
  await hWt.resume({ requestId: 'req-td-p0-5-wt-go', caseId: cWt1.id, expectedRevision: cWt2.revision, extraRuns: 1 });
  await hWt.assertIdle();
  const cWtEnd = storeWt.store.getCase(cWt1.id, { viewer: 'internal_gather' });
  assert.equal(cWtEnd.state, 'closed');
  assert.equal(cWtEnd.exit.reason, 'single_completed');
  assert.equal(wtCalls, 2);
  assert.equal(seenWtRuns[1].access, 'write');
  assert.equal(seenWtRuns[1].purpose, 'implement');
  assert.equal(seenWtRuns[1].worktree, ownedWtBefore.checkoutRoot);
  const run2 = cWtEnd.runs.at(-1);
  assert.equal(run2.access, 'write');
  assert.equal(run2.purpose, 'implement');
  assert.equal(run2.workspaceId, ownedWtBefore.id);
  const trigger2 = cWtEnd.posts.find((p) => p.id === run2.triggerPostId);
  assert.equal(trigger2?.kind, 'control');
  const deliv = cWtEnd.posts.find((p) => p.kind === 'delivery' && p.sourceRunId === run2.id);
  assert.ok(deliv, '恢复后必须产出有效 delivery 帖');
  assert.equal(deliv.payload.isValidDelivery, true);
  assert.equal(deliv.payload.reviewBasis?.kind, 'frozen');
  assert.ok(deliv.payload.diffPath && deliv.payload.filesPath);
  assert.equal(cWtEnd.currentV, deliv.id, '闭案须以新交付作为 acceptVersion 更新 currentV');

  // 6B) dispatch(purpose='implement', isolation='direct') 遇 ask_human 恢复保持 write、获写锁并产交付；只读 single 仍保持 read
  let directCalls = 0;
  let directWriteLockObserved = false;
  let hDirRef = null;
  const hDir = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.rawPrompt.includes('RO_SINGLE')) {
          assert.equal(spec.input?.access, 'read');
          assert.equal(spec.input?.purpose, 'research');
          if (spec.rawPrompt.includes('确认只读')) {
            return finish({ status: 'completed', reportText: '只读完成' });
          }
          return finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: '确认?' })}` });
        }
        directCalls += 1;
        if (directCalls === 1) {
          return finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: '确认写改?' })}` });
        }
        const liveCase = hDirRef.store.getCase(spec.caseId, { viewer: 'internal_gather' });
        directWriteLockObserved = liveCase.workspaces.some((w) => w.writerRunId === spec.runId);
        finish({ status: 'completed', reportText: 'direct 写改完成' });
      },
    })],
  });
  hDirRef = hDir;

  const sDir = await hDir.startCase({
    kind: 'dispatch',
    input: {
      requestId: 'req-td-p0-5-dir',
      profile: 'worker',
      purpose: 'implement',
      isolation: 'direct',
      prompt: 'direct 写委托 ask_human 恢复',
      projectPath: withTempDir(t, 'ovsr-td-p0-5-dir-'),
    },
  });
  await hDir.assertIdle();
  const cDirWait = hDir.store.getCase(sDir.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cDirWait.exit.reason, 'ask_human');
  await hDir.resume({
    requestId: 'req-td-p0-5-dir-go',
    caseId: cDirWait.id,
    expectedRevision: cDirWait.revision,
    extraRuns: 1,
    message: '继续写改',
  });
  await hDir.assertIdle();
  const cDirEnd = hDir.store.getCase(cDirWait.id, { viewer: 'internal_gather' });
  assert.equal(cDirEnd.state, 'closed');
  assert.equal(directWriteLockObserved, true, 'direct single 恢复写 Run 必须持有工作区写锁');
  const dirRun2 = cDirEnd.runs.at(-1);
  assert.equal(dirRun2.access, 'write');
  assert.equal(dirRun2.purpose, 'implement');
  const dirDeliv = cDirEnd.posts.find((p) => p.kind === 'delivery' && p.sourceRunId === dirRun2.id);
  assert.ok(dirDeliv);
  assert.equal(dirDeliv.payload.reviewBasis?.kind, 'live');
  assert.equal(cDirEnd.currentV, dirDeliv.id);

  // 只读 single 经 ask_human 恢复仍保持只读与无写锁
  const sRo = await hDir.startCase({
    kind: 'dispatch',
    input: {
      requestId: 'req-td-p0-5-ro',
      profile: 'worker',
      purpose: 'research',
      prompt: 'RO_SINGLE 只读调查',
      projectPath: withTempDir(t, 'ovsr-td-p0-5-ro-'),
    },
  });
  await hDir.assertIdle();
  const cRoWait = hDir.store.getCase(sRo.receipt.caseId, { viewer: 'internal_gather' });
  await hDir.resume({
    requestId: 'req-td-p0-5-ro-go',
    caseId: cRoWait.id,
    expectedRevision: cRoWait.revision,
    extraRuns: 1,
    message: '确认只读',
  });
  await hDir.assertIdle();
  const cRoEnd = hDir.store.getCase(cRoWait.id, { viewer: 'internal_gather' });
  assert.equal(cRoEnd.state, 'closed');
  assert.equal(cRoEnd.runs.at(-1).access, 'read');
  assert.equal(cRoEnd.runs.at(-1).workspaceId, null);
});

test('7. 盲审回归：只读顾问 peer_ask_incomplete 不升写、review 预算耗尽指定只读目标不派作者、显式 continue 补额保盲审', async (t) => {
  // 7A) author ask_human -> 定向恢复只读 adv1 -> adv1 求助 adv2 失败(peer_ask_incomplete) -> 默认恢复仍保 adv1 只读，零交付、零盲审
  let adv1Calls = 0;
  let adv1ResumedAccess = null;
  let revCallsA = 0;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author') {
          return finish({ status: 'completed', reportText: `请决策${actionBlock({ action: 'ask_human', question: '先咨询?' })}` });
        }
        if (spec.memberId === 'adv1') {
          adv1Calls += 1;
          if (adv1Calls === 1) {
            return finish({ status: 'completed', reportText: `问 adv2${actionBlock({ action: 'ask_peer', to: ['adv2'], question: '核查' })}` });
          }
          adv1ResumedAccess = spec.input?.access;
          return finish({ status: 'completed', reportText: 'adv1 只读续答' });
        }
        if (spec.memberId === 'adv2') {
          return finish({ status: 'failed', reason: 'adv2_boom' });
        }
        revCallsA += 1;
        finish({ status: 'completed', reportText: `不应触发盲审${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-rw-f1a',
      template: 'review_loop',
      brief: '只读顾问 peer_ask_incomplete 守权',
      projectPath: withTempDir(t, 'ovsr-rw-f1a-'),
      maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'adv1', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['adv2'] },
        { id: 'adv2', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const wA1 = hA.store.getCase(sA.receipt.caseId);
  await hA.resume({ requestId: 'req-rw-f1a-adv', caseId: wA1.id, expectedRevision: wA1.revision, targetMembers: ['adv1'] });
  await hA.assertIdle();
  const wA2 = hA.store.getCase(wA1.id);
  assert.equal(wA2.exit.reason, 'peer_ask_incomplete');
  await hA.resume({ requestId: 'req-rw-f1a-retry', caseId: wA1.id, expectedRevision: wA2.revision });
  await hA.assertIdle();
  const endA = hA.store.getCase(wA1.id, { viewer: 'internal_gather' });
  const adv1Run2 = endA.runs.filter((r) => r.memberId === 'adv1').at(-1);
  assert.equal(adv1Run2.access, 'read');
  assert.equal(adv1ResumedAccess, 'read');
  assert.equal(endA.currentV, null);
  assert.equal(revCallsA, 0);

  // 7B) 评审要求返工但预算耗尽 -> 省略 next 且显式指定只读目标 ['r1','adv'] -> 仅只读派出 r1/adv，绝不误派未指定可写 author
  let authorStartsB = 0;
  const resumedB = [];
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author') {
          authorStartsB += 1;
          return finish({ status: 'completed', reportText: 'I1 v1' });
        }
        if (spec.input?.phase === 'review') {
          return finish({ status: 'completed', reportText: `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
        }
        resumedB.push({ memberId: spec.memberId, access: spec.input?.access });
        finish({ status: 'completed', reportText: '只读核查' });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-rw-f1b',
      template: 'review_loop',
      brief: 'review 预算耗尽指定只读目标禁派作者',
      projectPath: withTempDir(t, 'ovsr-rw-f1b-'),
      maxRuns: 2,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const wB = hB.store.getCase(sB.receipt.caseId);
  assert.equal(wB.exit.reason, 'budget_exhausted');
  await hB.resume({
    requestId: 'req-rw-f1b-ro',
    caseId: wB.id,
    expectedRevision: wB.revision,
    extraRuns: 2,
    targetMembers: ['r1', 'adv'],
  });
  await hB.assertIdle();
  assert.equal(authorStartsB, 1, '绝不得误派未指定的可写 author');
  assert.deepEqual(
    resumedB.sort((a, b) => a.memberId.localeCompare(b.memberId)),
    [{ memberId: 'adv', access: 'read' }, { memberId: 'r1', access: 'read' }],
  );

  // 7C) 1v2 maxRuns:1 作者交付后 budget_exhausted -> 显式 resume(next:'continue', extraRuns:2) 须恢复独立盲审并正常收敛
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author') return finish({ status: 'completed', reportText: 'v1' });
        assert.equal(spec.input?.phase, 'review');
        finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start',
      requestId: 'req-rw-f3',
      template: 'review_loop',
      brief: '显式 continue 补额恢复独立盲审',
      projectPath: withTempDir(t, 'ovsr-rw-f3-'),
      maxRuns: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const wC = hC.store.getCase(sC.receipt.caseId);
  assert.equal(wC.exit.reason, 'budget_exhausted');
  await hC.resume({
    requestId: 'req-rw-f3-go',
    caseId: wC.id,
    expectedRevision: wC.revision,
    next: 'continue',
    extraRuns: 2,
  });
  await hC.assertIdle();
  const endC = hC.store.getCase(wC.id, { viewer: 'internal_gather' });
  assert.equal(endC.exit.class, 'converged');
  assert.equal(endC.exit.reason, 'review_approved');
  const revRunsC = endC.runs.filter((r) => r.memberId === 'r1' || r.memberId === 'r2');
  assert.equal(revRunsC.length, 2);
  for (const rr of revRunsC) {
    assert.equal(endC.posts.find((p) => p.id === rr.triggerPostId)?.payload?.independentReview, true);
  }
});

test('R5 #1：非盲 consult 切段后旧段异步交棒准备不计为在途，e1 返航完成诚实收敛 waiting 而非卡死 running', async (t) => {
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
