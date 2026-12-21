// Batch 3 会诊/沙龙/跨版恢复流转回归测试（聚焦：consult continue 返航/被拒 ask_peer/超 8 跳、
// salon 返航 reply 保票、双作者跨版回灌与 implement 补额可写）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { compileCasePlan, resolveResumePlan } from '../../../src/shared/protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

function actionBlock(obj) {
  return `\n\n\`\`\`ovsr-action\n${JSON.stringify(obj)}\n\`\`\``;
}

test('1. consult 二段 continue 返航回流仲裁、被拒 ask_peer 不吞错及超 8 跳链不截断', async (t) => {
  const projA = withTempDir(t, 'ovsr-grd-consult-a-');
  const e2Gate = createGate();
  let hARef = null;
  let roundNo = 0;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (roundNo === 1) {
            finish({ status: 'completed', reportText: `${spec.memberId} 首段意见` });
            return;
          }
          if (spec.memberId === 'e2') {
            finish({ status: 'completed', reportText: `需拍板${actionBlock({ action: 'ask_human', question: '二段优先级？' })}` });
            e2Gate.enter();
            return;
          }
          if (spec.memberId === 'e1' && spec.input?.phase !== 'ask_return') {
            await e2Gate.entered;
            await waitFor(
              () => hARef.store.getCase(spec.caseId, { viewer: 'internal_gather' })
                .runs.some((r) => r.memberId === 'e2' && r.input?.phase === 'continue' && r.status === 'completed'),
              { label: 'e2 continue ask_human settled' },
            );
            finish({ status: 'completed', reportText: `问 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '确认细节' })}` });
            return;
          }
          if (spec.input?.phase === 'ask_reply') {
            finish({ status: 'completed', reportText: 'e3 答疑' });
            return;
          }
          finish({ status: 'completed', reportText: 'e1 返航完成' });
        },
      }),
    ],
  });
  hARef = hA;
  roundNo = 1;
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-5a',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: '二段 continue 返航回流不挂死',
      projectPath: projA,
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const c1 = hA.store.getCase(sA.receipt.caseId);
  assert.equal(c1.exit.reason, 'consult_gathered');

  roundNo = 2;
  await hA.resume({
    requestId: 'req-grd-5a-c2',
    caseId: c1.id,
    expectedRevision: c1.revision,
    next: 'continue',
    targetMembers: ['e1', 'e2'],
  });
  await hA.assertIdle();
  const c2 = hA.store.getCase(c1.id);
  assert.equal(c2.state, 'waiting');
  assert.equal(c2.exit.reason, 'ask_human');
  assert.deepEqual(c2.exit.anchor.askerMemberIds, ['e2']);
  const q2 = c2.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'continue');
  assert.ok(q2);
  assert.ok(c2.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q2.id), '必须为二段 Q2 写唯一齐卷广播');

  const projB = withTempDir(t, 'ovsr-grd-consult-b-');
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'e1') {
            finish({ status: 'completed', reportText: `越权求助${actionBlock({ action: 'ask_peer', to: ['e2'], question: '未授权' })}` });
          } else {
            finish({ status: 'completed', reportText: 'e2 正常答卷' });
          }
        },
      }),
    ],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-5b',
      template: 'consult',
      independentReview: false,
      maxRuns: 4,
      brief: '被拒 ask_peer 进 invalid_action',
      projectPath: projB,
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const cB = hB.store.getCase(sB.receipt.caseId);
  assert.equal(cB.state, 'waiting');
  assert.equal(cB.exit.reason, 'invalid_action');
  assert.equal(cB.posts.some((p) => p.kind === 'broadcast' && p.payload?.kind === 'gather'), true);

  // 9 跳合法连续 ask_peer 返航链路不因固定 8 跳上限误判 partial_failure
  const projC = withTempDir(t, 'ovsr-grd-consult-c-');
  const instId = 'inst-test-1';
  const e2Hold = createGate();
  const hC = createEngineHarness(t, {
    instanceId: instId,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'e2') {
            await e2Hold.entered;
          }
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-5c',
      template: 'consult',
      independentReview: false,
      maxRuns: 20,
      brief: '超 8 跳连续求助链不截断',
      projectPath: projC,
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e2'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await waitFor(
    () => hC.store.getCase(sC.receipt.caseId, { viewer: 'internal_gather' }).runs.length === 2,
    { label: 'consult initial runs reserved' },
  );
  const cC0 = hC.store.getCase(sC.receipt.caseId, { viewer: 'internal_gather' });
  const q1 = cC0.posts.find((p) => p.kind === 'solicit');
  const e1Run0 = cC0.runs.find((r) => r.memberId === 'e1');
  let prevRunId = e1Run0.id;
  let prevTriggerId = q1.id;
  for (let hop = 0; hop < 9; hop += 1) {
    hC.store.settleRun({
      runId: prevRunId,
      instanceId: instId,
      status: 'completed',
      replyPost: {
        fromMember: 'e1',
        refPostId: prevTriggerId,
        payload: { phase: hop === 0 ? 'consult' : 'ask_return', turnContext: { stage: 'consult', solicitPostId: q1.id }, action: { action: 'ask_peer', to: ['e2'] } },
      },
    });
    const askRes = hC.store.reserveRuns({
      caseId: cC0.id,
      segment: cC0.segment,
      expectedCaseState: 'running',
      expectedSegment: cC0.segment,
      triggerPost: { kind: 'ask', fromMember: 'e1', toMembers: ['e2'], refPostId: prevTriggerId, sourceRunId: prevRunId, payload: { inline: false, turnContext: { stage: 'consult', solicitPostId: q1.id } } },
      runs: [{ memberId: 'e2', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'ask_reply' } }],
      instanceId: instId,
    });
    hC.store.settleRun({
      runId: askRes.runs[0].id,
      instanceId: instId,
      status: 'completed',
      replyPost: { fromMember: 'e2', refPostId: askRes.triggerPost.id, payload: { phase: 'ask_reply' } },
    });
    const askBc = hC.store.publishBroadcast({
      caseId: cC0.id,
      segment: cC0.segment,
      refPostId: askRes.triggerPost.id,
      fromMember: null,
      toMembers: ['e1'],
      payload: { kind: 'ask_gather', askPostId: askRes.triggerPost.id, replies: [] },
    });
    const retRun = hC.store.reserveRuns({
      caseId: cC0.id,
      segment: cC0.segment,
      expectedCaseState: 'running',
      expectedSegment: cC0.segment,
      triggerPostId: askBc.post.id,
      runs: [{ memberId: 'e1', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'ask_return', turnContext: { stage: 'consult', solicitPostId: q1.id } } }],
      instanceId: instId,
    }).runs[0];
    prevRunId = retRun.id;
    prevTriggerId = askBc.post.id;
  }
  hC.store.settleRun({
    runId: prevRunId,
    instanceId: instId,
    status: 'completed',
    replyPost: {
      fromMember: 'e1',
      refPostId: prevTriggerId,
      payload: { phase: 'ask_return', turnContext: { stage: 'consult', solicitPostId: q1.id }, action: { action: 'complete' } },
    },
  });
  e2Hold.enter();
  await hC.assertIdle();
  const cCEnd = hC.store.getCase(cC0.id);
  assert.equal(cCEnd.exit.reason, 'consult_gathered', '9 跳合法求助链不得误判 partial_failure');
  assert.equal(cCEnd.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q1.id), true);
});

test('2. salon 返航结算归 reply 且跨段保留 unanimous 合议票', async (t) => {
  const proj = withTempDir(t, 'ovsr-grd-salon-ret-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 's1' && spec.input?.phase === 'salon_turn') {
            finish({ status: 'completed', reportText: `先问 s2${actionBlock({ action: 'ask_peer', to: ['s2'], question: '意见？' })}` });
          } else if (spec.input?.phase === 'ask_reply') {
            finish({ status: 'completed', reportText: 's2 答复' });
          } else {
            finish({ status: 'completed', reportText: `${spec.memberId} 明确完成${actionBlock({ action: 'complete' })}` });
          }
        },
      }),
    ],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-6',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 1,
      maxRuns: 3, // s1 ask_peer(1) + s2 ask_reply(1) + s1 ask_return(1) -> 剩余 0
      brief: 'salon 返航完成票跨段保留',
      projectPath: proj,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['s2'] },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId);
  assert.equal(w1.exit.reason, 'budget_exhausted');
  const retRun = w1.runs.find((r) => r.input?.phase === 'ask_return');
  assert.ok(retRun);
  assert.equal(w1.posts.some((p) => p.kind === 'reply' && p.sourceRunId === retRun.id), true, 'salon ask_return 必须落 reply');
  assert.equal(w1.posts.some((p) => p.kind === 'delivery' && p.sourceRunId === retRun.id), false);

  await h.resume({
    requestId: 'req-grd-6-add1',
    caseId: w1.id,
    expectedRevision: w1.revision,
    extraRuns: 1,
  });
  await h.assertIdle();
  const cEnd = h.store.getCase(w1.id);
  const s2Turn = cEnd.runs.find((r) => r.memberId === 's2' && r.input?.phase === 'salon_turn');
  assert.deepEqual(s2Turn.input.unanimousMembers, ['s1']);
  assert.equal(cEnd.exit.class, 'converged');
  assert.equal(cEnd.exit.reason, 'salon_converged');
});

test('3. 双作者跨版本回灌不覆盖新广播，且 implement 预算不足补额恢复保持可写', async (t) => {
  const projA = withTempDir(t, 'ovsr-grd-reg-a-');
  let revRound = 0;
  let bReworkCount = 0;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'I1 V1' });
          } else if (spec.input?.phase === 'review') {
            revRound += 1;
            finish({
              status: 'completed',
              reportText: revRound <= 2
                ? `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}`
                : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}`,
            });
          } else if (spec.input?.phase === 'rework' && spec.memberId === 'authorA' && revRound === 1) {
            finish({ status: 'completed', reportText: `交棒 B${actionBlock({ action: 'handover', to: 'authorB', nextStep: '完成 V2' })}` });
          } else if (spec.input?.phase === 'handover') {
            finish({ status: 'completed', reportText: `V2 改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
          } else if (spec.input?.phase === 'rework' && spec.memberId === 'authorB') {
            bReworkCount += 1;
            finish({ status: 'completed', reportText: `提问${actionBlock({ action: 'ask_human', question: 'V3 怎么处理？' })}` });
          } else {
            finish({ status: 'completed', reportText: `V3 改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
          }
        },
      }),
    ],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-7a',
      template: 'review_loop',
      brief: '双作者跨版本回灌不误停 no_gather_broadcast',
      projectPath: projA,
      maxRuns: 12,
      maxReworks: 2,
      members: [
        { id: 'authorA', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['authorB'] },
        { id: 'authorB', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const wA = hA.store.getCase(sA.receipt.caseId);
  assert.equal(bReworkCount, 1);
  assert.equal(wA.exit.reason, 'ask_human');
  const bc2 = wA.posts.filter((p) => p.kind === 'broadcast' && p.payload?.kind === 'gather').at(-1);
  assert.equal(bc2.payload.deliveryPostId, wA.currentV);

  await hA.resume({
    requestId: 'req-grd-7a-ans',
    caseId: wA.id,
    expectedRevision: wA.revision,
    targetMembers: ['authorA'],
    message: '按方案 1 完成 V3',
  });
  await hA.assertIdle();
  const endA = hA.store.getCase(wA.id);
  assert.notEqual(endA.exit.reason, 'no_gather_broadcast');
  assert.equal(endA.exit.reason, 'review_approved');
  const aFinalRework = endA.runs.find((r) => r.memberId === 'authorA' && r.input?.phase === 'rework' && r.segment === endA.segment);
  assert.ok(aFinalRework);
  assert.equal(aFinalRework.input.turnContext.broadcastPostId, bc2.id);

  // implement 预算不足补额恢复必须保持 writesWorkspace=true，并可继续交付进入盲审收敛
  const implPlan = compileCasePlan({
    template: 'review_loop',
    config: { protocolVersion: 1, maxReworks: 1 },
    members: [
      { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
      { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
    ],
  }, { strict: true });
  const rp = resolveResumePlan({
    plan: implPlan,
    caseState: 'waiting',
    exitEnvelope: { class: 'needs_ruling', reason: 'budget_exhausted', anchor: { stage: 'implement', cycle: 0 } },
    extraRuns: 1,
  });
  assert.equal(rp.writesWorkspace, true);

  const projB = withTempDir(t, 'ovsr-grd-reg-b-');
  let i1Calls = 0;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            i1Calls += 1;
            if (i1Calls === 1) {
              finish({ status: 'completed', reportText: `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '核对边界' })}` });
            } else {
              assert.equal(spec.input.access, 'write');
              finish({ status: 'completed', reportText: 'I1 正式交付' });
            }
          } else {
            finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
          }
        },
      }),
    ],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-7b',
      template: 'review_loop',
      brief: 'I1 预算不足补额后继续交付并进盲审',
      projectPath: projB,
      maxRuns: 2, // I1(1) -> 剩余 1，ask_peer 需 1+1+1=3 被拒 budget_exhausted
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const wB = hB.store.getCase(sB.receipt.caseId);
  assert.equal(wB.exit.reason, 'budget_exhausted');
  assert.equal(wB.exit.anchor.stage, 'implement');

  await hB.resume({
    requestId: 'req-grd-7b-add',
    caseId: wB.id,
    expectedRevision: wB.revision,
    extraRuns: 1,
  });
  await hB.assertIdle();
  const endB = hB.store.getCase(wB.id);
  assert.equal(endB.exit.class, 'converged');
  assert.equal(endB.exit.reason, 'review_approved');
  assert.ok(endB.currentV);
});

test('4. 无有效交付（currentV=null）禁经 resume(next=review) 盲审伪通过或自动返工', async (t) => {
  const proj = withTempDir(t, 'ovsr-grd-nodeliv-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `需确认需求${actionBlock({ action: 'ask_human', question: '范围是否含 UI？' })}` });
        },
      }),
    ],
  });
  const s = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-nodeliv-1',
      template: 'review_loop',
      brief: 'I1 ask_human 后无交付禁开盲审',
      projectPath: proj,
      maxRuns: 6,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w = h.store.getCase(s.receipt.caseId);
  assert.equal(w.currentV, null);
  assert.equal(w.exit.reason, 'ask_human');

  await assert.rejects(
    () => h.resume({
      requestId: 'req-nodeliv-rev',
      caseId: w.id,
      expectedRevision: w.revision,
      next: 'review',
    }),
    (err) => err?.code === 'STALE_CONTROL' && err?.details?.reason === 'delivery_missing',
  );
  const after = h.store.getCase(w.id);
  assert.equal(after.segment, w.segment);
  assert.equal(after.revision, w.revision);
  assert.equal(after.runs.filter((r) => r.memberId === 'r1').length, 0);
});

test('5. 非盲审 consult 二段 continue 末答前暂停、答齐后恢复落唯一齐卷广播且不吞 ask_human', async (t) => {
  const proj = withTempDir(t, 'ovsr-grd-consult-pause-');
  const gateE2 = createGate();
  let phaseNo = 1;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (phaseNo === 1) {
            finish({ status: 'completed', reportText: `${spec.memberId} 首段结论` });
            return;
          }
          if (spec.memberId === 'e1') {
            finish({ status: 'completed', reportText: `二段提问${actionBlock({ action: 'ask_human', question: '是否兼容旧接口？' })}` });
            return;
          }
          await gateE2.hold();
          finish({ status: 'completed', reportText: 'e2 二段补充意见' });
        },
      }),
    ],
  });
  const s = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-cpause-1',
      template: 'consult',
      independentReview: false,
      brief: '二段 continue 暂停答齐恢复不吞 ask_human',
      projectPath: proj,
      maxRuns: 8,
      members: [
        { id: 'e1', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(s.receipt.caseId);
  assert.equal(w1.exit.reason, 'consult_gathered');

  phaseNo = 2;
  await h.resume({
    requestId: 'req-cpause-2',
    caseId: w1.id,
    expectedRevision: w1.revision,
    next: 'continue',
    targetMembers: ['e1', 'e2'],
    message: '请继续评估二段',
  });
  await gateE2.entered;
  await waitFor(() => {
    const cur = h.store.getCase(w1.id);
    return cur.runs.some((r) => r.segment === 2 && r.memberId === 'e1' && r.status === 'completed');
  });
  const paused = await h.controlCase({
    input: {
      action: 'pause',
      requestId: 'req-cpause-p',
      caseId: w1.id,
      expectedRevision: h.store.getCase(w1.id).revision,
      reason: '暂停检查',
    },
  });
  gateE2.release();
  await h.assertIdle();
  const w2 = h.store.getCase(w1.id);
  const seg2QId = w2.currentQ;
  assert.equal(w2.posts.some((p) => p.kind === 'broadcast' && p.refPostId === seg2QId), false);

  await h.resume({
    requestId: 'req-cpause-3',
    caseId: w1.id,
    expectedRevision: w2.revision,
  });
  await h.assertIdle();
  const end = h.store.getCase(w1.id);
  assert.equal(end.posts.some((p) => p.kind === 'broadcast' && p.refPostId === seg2QId), true);
  assert.equal(end.exit.class, 'needs_ruling');
  assert.equal(end.exit.reason, 'ask_human');
  assert.deepEqual(end.exit.anchor.askerMemberIds, ['e1']);
  assert.ok(paused.receipt.accepted);
});

test('6. 补额恢复保留原责任成员与实际权限：只读顾问不升写为 lead，双作者 B 返工不改派 A', async (t) => {
  // 6A: implement 阶段只读顾问求助预算不足，补额恢复必须保持只读原顾问，绝不派出 lead 写盘进盲审
  const projA = withTempDir(t, 'ovsr-grd-adv-budget-');
  let advCalls = 0;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: `请确认${actionBlock({ action: 'ask_human', question: '让顾问先看' })}` });
          } else if (spec.memberId === 'adv') {
            advCalls += 1;
            if (advCalls === 1) {
              finish({ status: 'completed', reportText: `转问${actionBlock({ action: 'ask_peer', to: ['r1'], question: '核对接口' })}` });
            } else {
              assert.equal(spec.input.access, 'read');
              finish({ status: 'completed', reportText: '顾问只读补充说明' });
            }
          } else {
            finish({ status: 'completed', reportText: `不应被误审${actionBlock({ action: 'complete', outcome: 'approve' })}` });
          }
        },
      }),
    ],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-advb-1',
      template: 'review_loop',
      brief: '只读顾问预算不足补额不升写',
      projectPath: projA,
      maxRuns: 2, // I1(1) + adv(1) -> 剩余 0，adv ask_peer 落 budget_exhausted
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['r1'] },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const wA1 = hA.store.getCase(sA.receipt.caseId);
  await hA.resume({
    requestId: 'req-advb-2',
    caseId: wA1.id,
    expectedRevision: wA1.revision,
    targetMembers: ['adv'],
    message: '请顾问先看现状',
  });
  await hA.assertIdle();
  const wA2 = hA.store.getCase(wA1.id);
  assert.equal(wA2.exit.reason, 'budget_exhausted');
  assert.equal(wA2.exit.anchor.stage, 'implement');

  // 先执行一次不补额的 resume（再次预留失败 budget_exhausted），须保留原 sourceRunId
  await hA.resume({
    requestId: 'req-advb-2b-nobudget',
    caseId: wA1.id,
    expectedRevision: wA2.revision,
  });
  await hA.assertIdle();
  const wA2b = hA.store.getCase(wA1.id);
  assert.equal(wA2b.exit.reason, 'budget_exhausted');
  assert.equal(wA2b.exit.anchor.sourceRunId, wA2.exit.anchor.sourceRunId);

  // 再带自由文本备注 pause，仍须保留原只读顾问 sourceRunId，后续补额恢复不得升写为 lead
  await hA.controlCase({
    input: {
      action: 'pause',
      requestId: 'req-advb-2c-pause',
      caseId: wA1.id,
      expectedRevision: wA2b.revision,
      reason: '人工复核暂停 备注含空格',
    },
  });
  const wA2c = hA.store.getCase(wA1.id);
  assert.equal(wA2c.exit.class, 'interrupted');
  assert.equal(wA2c.exit.anchor.sourceRunId, wA2.exit.anchor.sourceRunId);

  await hA.resume({
    requestId: 'req-advb-3',
    caseId: wA1.id,
    expectedRevision: wA2c.revision,
    extraRuns: 2,
  });
  await hA.assertIdle();
  const endA = hA.store.getCase(wA1.id);
  const seg4Runs = endA.runs.filter((r) => r.segment === endA.segment);
  assert.equal(seg4Runs.length, 1);
  assert.equal(seg4Runs[0].memberId, 'adv');
  assert.equal(seg4Runs[0].access, 'read');
  assert.equal(endA.currentV, null);
  assert.equal(endA.runs.filter((r) => r.memberId === 'r1').length, 0);

  // 6B: 双作者 A->B 接力交付 V1，B 返工求助预算不足，补额后同周期继续派 B 而非改派 A
  const projB = withTempDir(t, 'ovsr-grd-dual-budget-');
  let bReworkCalls = 0;
  let r1Calls = 0;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'authorA') {
            finish({ status: 'completed', reportText: `交棒 B${actionBlock({ action: 'handover', to: 'authorB', nextStep: '由 B 完稿' })}` });
          } else if (spec.memberId === 'authorB' && spec.input?.phase !== 'rework') {
            finish({ status: 'completed', reportText: 'B 产出 V1' });
          } else if (spec.memberId === 'r1') {
            r1Calls += 1;
            if (r1Calls === 1) {
              finish({ status: 'completed', reportText: `需改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
            } else {
              finish({ status: 'completed', reportText: `通过${actionBlock({ action: 'complete', outcome: 'approve' })}` });
            }
          } else if (spec.memberId === 'authorB') {
            bReworkCalls += 1;
            if (bReworkCalls === 1) {
              finish({ status: 'completed', reportText: `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '确认细节' })}` });
            } else {
              finish({ status: 'completed', reportText: `已修复${actionBlock({ action: 'complete', outcome: 'changed' })}` });
            }
          }
        },
      }),
    ],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-dualb-1',
      template: 'review_loop',
      brief: '双作者 B 返工补额不改派 A',
      projectPath: projB,
      maxRuns: 5, // A(1)+B(1)+R1(1)+B_rework(1)=4，剩余 1 不足以 ask_peer(需 1+1+1=3) -> budget_exhausted
      maxReworks: 2,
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
  assert.equal(wB.exit.anchor.stage, 'rework');

  await hB.resume({
    requestId: 'req-dualb-2',
    caseId: wB.id,
    expectedRevision: wB.revision,
    extraRuns: 2, // 剩余 1+2=3 >= 1+1 配对预算，续跑 B 返工 + R2
  });
  await hB.assertIdle();
  const endB = hB.store.getCase(wB.id);
  const seg2Rework = endB.runs.find((r) => r.segment === 2 && r.input?.phase === 'rework');
  assert.ok(seg2Rework);
  assert.equal(seg2Rework.memberId, 'authorB');
  assert.equal(seg2Rework.access, 'write');
  assert.equal(endB.exit.class, 'converged');
  assert.equal(endB.exit.reason, 'review_approved');
});
