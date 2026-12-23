// review_loop 恢复计划与责任成员保权测试：评审阶段重建与 .done 信号、ask_reply turnContext 与交棒只读拒收、补额保权与双作者返工绑定。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPeerAskCoordinator } from '../../../src/sidecar/peer.mjs';
import {
  CASE_CONTEXT_BUILDER,
  RL_MEMBERS,
  actionBlock,
  assertDoneSignal,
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

test('review_loop 末答前暂停且答齐后以显式 targetMembers 恢复，绝不以齐卷后继覆盖已确认的恢复计划', async (t) => {
  const r2Gate = createGate();
  t.after(() => r2Gate.release());
  const seg2Specs = [];
  let hARef = null;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        const seg = hARef.store.getRun(spec.runId, { viewer: 'internal_gather' })?.segment ?? 1;
        if (seg === 2) {
          seg2Specs.push({ memberId: spec.memberId, phase: spec.input?.phase ?? null });
          return finish({ status: 'completed', reportText: `${spec.memberId} 只读补充` });
        }
        if (spec.memberId === 'author') return finish({ status: 'completed', reportText: '交付 V1' });
        if (spec.memberId === 'r2') {
          r2Gate.enter();
          await r2Gate.hold();
        }
        finish({ status: 'completed', reportText: `需要修改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
      },
    })],
  });
  hARef = hA;
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-r3-1a-start', template: 'review_loop', brief: '齐卷恢复不越权写盘',
      projectPath: withTempDir(t, 'ovsr-r3-1a-'), maxRuns: 8, maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await r2Gate.entered;
  await waitFor(
    () => hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 'r1' && r.status === 'completed',
    ),
    { label: 'r1 completed before pause' },
  );
  const midA = hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' });
  const pA = await hA.controlCase({ input: { action: 'pause', requestId: 'req-r3-1a-pause', caseId: midA.id, expectedRevision: midA.revision } });
  r2Gate.release();
  await hA.assertIdle();

  await hA.resume({
    requestId: 'req-r3-1a-resume',
    caseId: midA.id,
    expectedRevision: pA.receipt.revision,
    next: 'continue',
    targetMembers: ['r1', 'r2'],
  });
  await hA.assertIdle();
  const endA = hA.store.getCase(midA.id, { viewer: 'internal_gather' });
  const seg2RunsA = endA.runs.filter((r) => r.segment === 2);
  assert.deepEqual(seg2RunsA.map((r) => r.memberId).sort(), ['r1', 'r2'], '绝不可越过恢复计划派出 author/rework');
  assert.ok(seg2RunsA.every((r) => r.access === 'read' && r.input?.phase === 'continue'));
  assert.equal(seg2Specs.some((x) => x.memberId === 'author' || x.phase === 'rework'), false);
});

test('双作者 review_loop 显式指定 B 返工失败遇配对预算不足，补额默认恢复仍绑定 B 而非回退 A', async (t) => {
  let bCalls = 0;
  const launches = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        launches.push({ memberId: spec.memberId, phase: spec.input?.phase, access: spec.access });
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'a') return finish({ status: 'completed', reportText: 'A delivered V1' });
        if (spec.memberId === 'rev') {
          const outcome = bCalls >= 2 ? 'approve' : 'changes_requested';
          return finish({ status: 'completed', reportText: `rev${actionBlock({ action: 'complete', outcome })}` });
        }
        bCalls += 1;
        if (bCalls === 1) return finish({ status: 'failed', reason: 'transient_err', reportText: 'B failed' });
        finish({ status: 'completed', reportText: `B fixed${actionBlock({ action: 'complete', outcome: 'changed' })}` });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start', requestId: 'req-r5-2-start', template: 'review_loop', maxReworks: 0, maxRuns: 4,
      brief: '双作者返工配对预算保留 B', projectPath: withTempDir(t, 'ovsr-r5-2-'),
      members: [
        { id: 'a', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'b', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'rev', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'max_reworks_reached');
  // 剩余预算 2：显式派 B 返工并失败后剩余 1（不足配对预算 2）
  await h.resume({
    requestId: 'req-r5-2-b1', caseId: w1.id, expectedRevision: w1.revision, next: 'rework', targetMembers: ['b'],
  });
  await h.assertIdle();
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w2.remainingRuns, 1);
  // 默认重试（不补额）触发配对预算不足，出点锚点必须保留 B 的 sourceRunId
  await h.resume({ requestId: 'req-r5-2-retry-low', caseId: w2.id, expectedRevision: w2.revision });
  await h.assertIdle();
  const w3 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w3.exit.reason, 'budget_exhausted');
  const bFirstRun = w3.runs.find((r) => r.memberId === 'b');
  assert.equal(w3.exit.anchor.sourceRunId, bFirstRun.id);
  // 补额 1 次默认恢复，必须派出 b/rework/write 而非 a
  await h.resume({ requestId: 'req-r5-2-topup', caseId: w3.id, expectedRevision: w3.revision, extraRuns: 1 });
  await h.assertIdle();
  const w4 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w4.exit.reason, 'review_approved');
  assert.deepEqual(
    w4.runs.filter((r) => r.input?.phase === 'rework').map((r) => ({ memberId: r.memberId, access: r.access })),
    [{ memberId: 'b', access: 'write' }, { memberId: 'b', access: 'write' }],
  );
});

test('ask_reply 失败后三人恢复触发 budget_exhausted，补额默认恢复必须派回原提问者 author 而非把顾问升为写作者', async (t) => {
  const launches = [];
  let advAskFailed = false;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        launches.push({
          memberId: spec.memberId,
          phase: spec.input?.phase,
          access: spec.input?.access,
          purpose: spec.input?.purpose,
        });
        if (spec.memberId === 'author' && launches.filter((x) => x.memberId === 'author').length === 1) {
          return finish({
            status: 'completed',
            reportText: `求助顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '确认细节' })}`,
          });
        }
        if (spec.memberId === 'adv' && spec.input?.phase === 'ask_reply' && !advAskFailed) {
          advAskFailed = true;
          return finish({ status: 'failed', reason: 'advisor_transient' });
        }
        if (spec.memberId === 'r1') {
          return finish({ status: 'completed', reportText: `通过${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        }
        finish({ status: 'completed', reportText: 'author 完成交付' });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-1-start',
      template: 'review_loop',
      brief: 'ask_reply 失败后补额恢复禁升写顾问',
      projectPath: withTempDir(t, 'ovsr-r4-1-'),
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'peer_ask_incomplete');
  assert.equal(w1.remainingRuns, 2);

  // 三人恢复超出剩余预算 2 -> budget_exhausted
  await h.resume({
    requestId: 'req-r4-1-over',
    caseId: w1.id,
    expectedRevision: w1.revision,
    targetMembers: ['author', 'adv', 'r1'],
  });
  await h.assertIdle();
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w2.exit.reason, 'budget_exhausted');

  // 补额 1 并默认恢复：必须绑定回 author/write，严禁把 adv 升为 write/implement
  await h.resume({
    requestId: 'req-r4-1-default',
    caseId: w2.id,
    expectedRevision: w2.revision,
    extraRuns: 1,
  });
  await h.assertIdle();
  assert.equal(launches.some((x) => x.memberId === 'adv' && x.access === 'write'), false, '只读顾问绝不可获得写权限');
  const authorRetries = launches.filter((x) => x.memberId === 'author');
  assert.equal(authorRetries.length, 2);
  assert.equal(authorRetries[1].access, 'write');
  const endCase = h.store.getCase(w2.id, { viewer: 'internal_gather' });
  const deliveryPost = endCase.posts.find((p) => p.id === endCase.currentV);
  assert.equal(deliveryPost?.fromMember, 'author');
});
