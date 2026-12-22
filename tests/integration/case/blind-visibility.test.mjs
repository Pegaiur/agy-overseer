// 独立盲审可见性隔离、失败重审防泄露与盲审提示红线集成测试（零真实 Git、零静态能力覆写）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { buildPeerCapabilityHint, createCaseDispatcher } from '../../../src/sidecar/case-dispatch.mjs';
import { assertBlindPendingHidden } from '../../support/asserts.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

test('独立盲审绝不透传 Case 级 threadId 且强制 Hermes memoryScope=run @blind', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-blind-iso-');
  const workersState = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-hermes-proj', adapter: 'hermes-acp', memoryScope: 'project', inlinePeer: false }],
    }),
    { source: 'file' },
  );
  let hermesChecked = false;
  let agyChecked = false;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: 'V1' });
            return;
          }
          assert.equal(spec.input?.threadId, undefined);
          agyChecked = true;
          finish({ status: 'completed', reportText: '通过，无需修改。\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' });
        },
      }),
      createFakeDriver({
        id: 'hermes-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ memoryKey: `hermes-home:run-${spec.runId}` });
          assert.equal(spec.memoryScope, 'run', '独立盲审必须强制 run 记忆域');
          assert.equal(spec.input?.memoryScope, 'run');
          assert.equal(spec.executionProfile?.memoryScope, 'run');
          assert.equal(spec.input?.threadId, undefined);
          hermesChecked = true;
          finish({ status: 'completed', reportText: '通过，无需修改。\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```' });
        },
      }),
    ],
  });

  const biRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p12-blind-iso',
      template: 'review_loop',
      threadId: 'thr-case-shared',
      brief: 'BLIND_ISO_CASE',
      projectPath: projectDir,
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'custom-hermes-proj', memoryScope: 'project' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  assert.equal(hermesChecked, true);
  assert.equal(agyChecked, true);
  const biCase = h.store.getCase(biRes.receipt.caseId);
  assert.equal(biCase.state, 'waiting');
  assert.equal(biCase.reason, 'review_approved');
});

test('盲审期间 reviewer 试图 ask_peer 作者被 blind_review_blocked 阻断且零 ask 帖 @blind', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-blind-block-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: 'V1' });
            return;
          }
          finish({
            status: 'completed',
            reportText: '盲审期间试图私聊作者。\n\n```ovsr-action\n{"action":"ask_peer","to":["author"],"question":"盲审偷看"}\n```',
          });
        },
      }),
    ],
  });

  const bRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-blind-block-1',
      template: 'review_loop',
      brief: '盲审禁止互通',
      projectPath: projectDir,
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['r1'] },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read', canAsk: ['author'] },
      ],
    },
  });
  await h.assertIdle();
  const bCase = h.store.getCase(bRes.receipt.caseId);
  const r1Reply = bCase.posts.find((p) => p.kind === 'reply' && p.fromMember === 'r1');
  assert.equal(r1Reply.payload.actionError.code, 'blind_review_blocked');
  assert.equal(bCase.posts.filter((p) => p.kind === 'ask').length, 0);
});

test('未齐卷旧盲审 currentQ 在 resume(next=continue) 时被保护不覆盖 @blind', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-blind-protect-q-');
  const r2HoldGate = createGate();
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: 'V1' });
            return;
          }
          if (spec.memberId === 'r1') {
            finish({ status: 'completed', reportText: 'r1 done' });
            return;
          }
          await r2HoldGate.hold();
          finish({ status: 'completed', reportText: 'r2 late done' });
        },
      }),
    ],
  });
  t.after(() => {
    r2HoldGate.release();
  });

  const pq = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p17-protect-q',
      template: 'review_loop',
      brief: 'PROTECT_Q_CASE',
      projectPath: projectDir,
      maxRuns: 5,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await waitFor(() => {
    const c = h.store.getCase(pq.receipt.caseId, { viewer: 'internal_gather' });
    return c.currentQ !== null && c.runs.some((r) => r.memberId === 'r1' && r.status === 'completed');
  }, { label: 'blind q created and r1 finished' });

  const pqMid = h.store.getCase(pq.receipt.caseId, { viewer: 'internal_gather' });
  const origQ = pqMid.currentQ;
  await h.controlCase({
    input: { action: 'pause', requestId: 'req-p17-pause', caseId: pqMid.id, expectedRevision: pqMid.revision },
  });
  const pqPaused = h.store.getCase(pqMid.id, { viewer: 'internal_gather' });
  const pqResumed = await h.resume({
    requestId: 'req-p17-cont',
    caseId: pqMid.id,
    expectedRevision: pqPaused.revision,
    next: 'continue',
  });
  assert.equal(pqResumed.case.state, 'waiting');
  assert.equal(pqResumed.case.reason, 'blind_review_pending');
  assert.equal(pqResumed.case.currentQ, origQ, '原未公开盲审 Q 绝不能被 continue 覆盖');
  r2HoldGate.release();
  await h.assertIdle();
});

test('blind_parallel 首轮 run 记忆域留键后，次轮切换 project 记忆域推导并触发 memory_key_busy @blind @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-blind-mem-');
  const workersProj = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-h-proj', adapter: 'hermes-acp', memoryScope: 'project' }],
    }),
    { source: 'file' },
  );
  const h1BlindBoundGate = createGate();
  const blindPeerGate = createGate();
  const otherStartedGate = createGate();
  const holdOtherGate = createGate();
  let h1BlindRunId = null;
  let salonRound2Started = false;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: workersProj,
    drivers: [
      createFakeDriver({
        id: 'hermes-acp',
        onStart: async (spec, ctx, { finish }) => {
          if (spec.input?.brief === 'HOLD_PROJ_MEM') {
            await ctx.beforeSend({});
            otherStartedGate.enter();
            await holdOtherGate.hold();
            finish({ status: 'completed', reportText: 'holder done' });
            return;
          }
          if (spec.input?.phase === 'salon_blind') {
            h1BlindRunId = spec.runId;
            await ctx.beforeSend({ memoryKey: `hermes-home:fake-run-${spec.runId}` });
            h1BlindBoundGate.enter();
            finish({ status: 'completed', reportText: 'blind round 1 done' });
            return;
          }
          salonRound2Started = true;
          finish({ status: 'completed', reportText: 'should not run' });
        },
      }),
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `a-${spec.runId}` });
          await blindPeerGate.hold();
          finish({ status: 'completed', reportText: 'peer blind done' });
        },
      }),
    ],
  });
  t.after(() => {
    blindPeerGate.release();
    holdOtherGate.release();
  });

  const salRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-fin-p12-sal',
      template: 'salon',
      startMode: 'blind_parallel',
      maxRuns: 4,
      brief: '盲写转项目记忆域冲突',
      projectPath: projectDir,
      members: [
        { id: 'h1', profile: 'custom-h-proj', purpose: 'research', access: 'read' },
        { id: 'a1', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h1BlindBoundGate.entered;
  const midSalMember = h.store.getCase(salRes.receipt.caseId, { viewer: 'internal_gather' }).members.find((m) => m.id === 'h1');
  assert.equal(midSalMember.memoryKey, `hermes-home:fake-run-${h1BlindRunId}`);

  await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-fin-p12-hold',
      template: 'single',
      brief: 'HOLD_PROJ_MEM',
      projectPath: projectDir,
      members: [{ id: 'holder', profile: 'custom-h-proj', purpose: 'research', access: 'read' }],
    },
  });
  await otherStartedGate.entered;
  blindPeerGate.release();
  await waitFor(() => h.store.getCase(salRes.receipt.caseId, { viewer: 'internal_gather' }).state === 'waiting', {
    label: 'salon blocked on round 2 project memory BUSY',
  });
  const salAfter = h.store.getCase(salRes.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(salAfter.state, 'waiting');
  assert.equal(salAfter.reason, 'memory_key_busy');
  assert.equal(salonRound2Started, false, '次轮切换 project 记忆域冲突时绝不得跳过推导启动');
  holdOtherGate.release();
  await h.assertIdle();
});

test('review_loop 失败盲审后 resume(next=review) 重审成功且旧 Q1 答卷永久封存 @blind', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-blind-retry-');
  let r1Attempt = 0;
  let r2Attempt = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `n2-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'impl v1' });
            return;
          }
          if (spec.memberId === 'r1') {
            r1Attempt += 1;
            finish({
              status: 'completed',
              reportText: r1Attempt === 1
                ? 'SECRET_Q1_R1_REPORT'
                : 'PUBLIC_Q2_R1_APPROVED 无需修改\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
            });
            return;
          }
          r2Attempt += 1;
          if (r2Attempt === 1) {
            finish({ status: 'failed', reason: 'r2_failed', message: 'r2 crash' });
            return;
          }
          finish({
            status: 'completed',
            reportText: 'PUBLIC_Q2_R2_APPROVED 无需修改\n\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```',
          });
        },
      }),
    ],
  });

  const cN2 = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-fin-n2-e2e',
      template: 'review_loop',
      maxRuns: 6,
      brief: '失败盲审重审闭环',
      projectPath: projectDir,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const midN2 = h.store.getCase(cN2.receipt.caseId, { viewer: 'external' });
  assert.equal(midN2.state, 'waiting');
  assert.equal(midN2.reason, 'review_incomplete');
  const q1Id = midN2.currentQ;

  await h.resume({
    requestId: 'req-fin-n2-resume',
    caseId: midN2.id,
    expectedRevision: midN2.revision,
    next: 'review',
  });
  await h.assertIdle();
  const endN2 = h.store.getCase(midN2.id, { viewer: 'external' });
  assert.equal(endN2.state, 'waiting');
  assert.equal(endN2.reason, 'review_approved');
  assert.notEqual(endN2.currentQ, q1Id);

  const oldQ1Reply = endN2.posts.find((p) => p.kind === 'reply' && p.refPostId === q1Id);
  assertBlindPendingHidden(oldQ1Reply, ['SECRET_Q1_R1_REPORT'], '旧 Q1 回复');
  const oldQ1Art = h.store.readArtifact({ runId: oldQ1Reply.sourceRunId, kind: 'report', viewer: 'external' });
  assert.equal(oldQ1Art.blindPending, true);
  assert.equal(oldQ1Art.content, null);

  const newQ2Reply = endN2.posts.find((p) => p.kind === 'reply' && p.refPostId === endN2.currentQ && p.fromMember === 'r1');
  assert.equal(newQ2Reply.blindPending, undefined);
  const newQ2Art = h.store.readArtifact({ runId: newQ2Reply.sourceRunId, kind: 'report', viewer: 'external' });
  assert.ok(newQ2Art.content.includes('PUBLIC_Q2_R1_APPROVED'));
});

test('单席 consult 盲审失败后 resume(next=review) 复用原 Q 成员重审成功 @blind', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-blind-c1-');
  let singleConsultTry = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `c1-${spec.runId}` });
          singleConsultTry += 1;
          if (singleConsultTry === 1) {
            finish({ status: 'failed', reason: 'transient_error', message: 'first failed' });
            return;
          }
          finish({ status: 'completed', reportText: 'SINGLE_CONSULT_Q2_OK' });
        },
      }),
    ],
  });

  const c1Start = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-final5-n2-c1',
      template: 'consult',
      independentReview: true,
      maxRuns: 3,
      brief: '单席盲审征询失败重审',
      projectPath: projectDir,
      members: [{ id: 'adv1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const c1Wait = h.store.getCase(c1Start.receipt.caseId);
  assert.equal(c1Wait.state, 'waiting');

  const c1Retry = await h.resume({
    requestId: 'req-final5-n2-c1-retry',
    caseId: c1Start.receipt.caseId,
    expectedRevision: c1Wait.revision,
    next: 'review',
    extraRuns: 1,
  });
  assert.equal(c1Retry.case.state, 'running');
  await h.assertIdle();
  const c1After = h.store.getCase(c1Start.receipt.caseId);
  assert.equal(c1After.state, 'waiting');
  assert.notEqual(c1After.reason, 'reviewers_missing');
  assert.ok(c1After.posts.some((p) => p.kind === 'broadcast' && p.payload?.replies?.length === 1));
});

test('salon 失败重审保持 salon_blind 语义，齐卷前不进顺序轮转且零泄露 @blind @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-blind-sal-retry-');
  let salonBCount = 0;
  const salonBQ2Gate = createGate();
  const receivedPromptsB = [];

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `sr-${spec.runId}` });
          if (spec.memberId === 'p1') {
            finish({ status: 'completed', reportText: `SECRET_SALON_P1_${spec.input?.phase}_${spec.runId}` });
            return;
          }
          receivedPromptsB.push(String(spec.prompt || spec.rawPrompt || ''));
          salonBCount += 1;
          if (salonBCount === 1) {
            finish({ status: 'failed', reason: 'peer_b_crash', message: 'Q1 B failed' });
            return;
          }
          if (salonBCount === 2) {
            await salonBQ2Gate.hold();
            finish({ status: 'completed', reportText: 'SALON_P2_Q2_DONE' });
            return;
          }
          finish({ status: 'completed', reportText: 'SALON_P2_TURN_DONE\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });
  t.after(() => {
    salonBQ2Gate.release();
  });

  const sStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-final5-p1a-start',
      template: 'salon',
      startMode: 'blind_parallel',
      maxRuns: 8,
      brief: '沙龙盲写首轮失败重审防泄露',
      projectPath: projectDir,
      members: [
        { id: 'p1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'p2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const sWait = h.store.getCase(sStart.receipt.caseId);
  assert.equal(sWait.state, 'waiting');

  await h.resume({
    requestId: 'req-final5-p1a-retry',
    caseId: sStart.receipt.caseId,
    expectedRevision: sWait.revision,
    next: 'review',
    extraRuns: 2,
  });
  await waitFor(() => {
    const snap = h.store.getCase(sStart.receipt.caseId, { viewer: 'internal_gather' });
    return snap.runs.filter((r) => r.segment === 2).some((r) => r.memberId === 'p1' && r.status === 'completed');
  }, { label: 'salon Q2 p1 completed while p2 blocked' });

  const midSnapInt = h.store.getCase(sStart.receipt.caseId, { viewer: 'internal_gather' });
  const midSnapExt = h.store.getCase(sStart.receipt.caseId, { viewer: 'external' });
  const q2RunsInt = midSnapInt.runs.filter((r) => r.segment === 2);
  const q2RunsExt = midSnapExt.runs.filter((r) => r.segment === 2);
  assert.equal(q2RunsInt.length, 2, 'p1 完成后在 p2 齐卷前绝不得启动额外顺序轮次');
  assert.equal(q2RunsInt.every((r) => r.input?.phase === 'salon_blind'), true);
  assert.equal(q2RunsExt.every((r) => r.hidden === true || r.blindPending === true), true);
  assert.equal(receivedPromptsB.some((txt) => txt.includes('SECRET_SALON_P1_')), false);

  salonBQ2Gate.release();
  await h.assertIdle();
  const finalSnap = h.store.getCase(sStart.receipt.caseId, { viewer: 'external' });
  assert.ok(finalSnap.posts.some((p) => p.kind === 'broadcast' && p.segment === 2));
});

test('consult 盲审 Q1 失败后重审推进 Q2，暂停后再 publish 仅公开 Q2 且 Q1 仍封存 @blind', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-blind-publish-');
  let p1cTry = 0;
  const p1cQ2Gate = createGate();
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `p1c-${spec.runId}` });
          p1cTry += 1;
          if (p1cTry === 1) {
            finish({ status: 'failed', reason: 'q1_fail', message: 'Q1 failed' });
            return;
          }
          await p1cQ2Gate.hold();
          finish({ status: 'completed', reportText: 'P1C_Q2_PUBLISHED_BODY' });
        },
      }),
    ],
  });
  t.after(() => {
    p1cQ2Gate.release();
  });

  const p1cStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p1c-start',
      template: 'consult',
      independentReview: true,
      maxRuns: 4,
      brief: 'consult 重审推进 current_q 并支持暂停后 publish',
      projectPath: projectDir,
      members: [{ id: 'adv1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await h.assertIdle();
  const afterQ1Fail = h.store.getCase(p1cStart.receipt.caseId);
  const q1Id = afterQ1Fail.currentQ;

  const retryRes = await h.resume({
    requestId: 'req-p1c-retry',
    caseId: p1cStart.receipt.caseId,
    expectedRevision: afterQ1Fail.revision,
    next: 'review',
    extraRuns: 1,
  });
  await p1cQ2Gate.entered;
  const duringQ2 = h.store.getCase(p1cStart.receipt.caseId);
  assert.notEqual(duringQ2.currentQ, q1Id);
  const q2Id = duringQ2.currentQ;

  const paused = await h.controlCase({
    input: {
      action: 'pause',
      requestId: 'req-p1c-pause',
      caseId: p1cStart.receipt.caseId,
      expectedRevision: retryRes.case.revision,
      reason: 'pause_before_q2_reply',
    },
  });
  assert.equal(paused.case.state, 'waiting');

  p1cQ2Gate.release();
  await h.assertIdle();
  const pausedWithReply = h.store.getCase(p1cStart.receipt.caseId, { viewer: 'external' });
  assert.equal(pausedWithReply.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q2Id), false);

  await h.resume({
    requestId: 'req-p1c-publish',
    caseId: p1cStart.receipt.caseId,
    expectedRevision: pausedWithReply.revision,
    next: 'publish',
  });
  await h.assertIdle();
  const published = h.store.getCase(p1cStart.receipt.caseId, { viewer: 'external' });
  assert.ok(published.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q2Id));
  assert.equal(published.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q1Id), false);
});

test('盲审红线：仅注入自身身份且零同伴名册/直连诱导，评审 Run 落盘 inlinePeerActive=false @blind', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-blind-prompt-');
  const defaultWorkers = buildEffectiveWorkerRegistry(null, { source: 'default' });
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: defaultWorkers,
    peerServerConfig: { port: 49999, instanceId: 'inst-test-1' },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: '通过，无需修改。' });
        },
      }),
    ],
  });

  const blindDisp = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    workersState: defaultWorkers,
    peerServerConfig: { port: 49999, instanceId: 'inst-test-1' },
    instanceId: 'inst-test-1',
  });
  const blindMembers = [
    { id: 'r1', alias: '审查者甲', workerId: 'worker', canAsk: ['r2'], canHandover: ['author'] },
    { id: 'r2', alias: '秘密同伴乙', workerId: 'worker', canAsk: ['r1'] },
    { id: 'author', alias: '作者', workerId: 'worker' },
  ];
  const rlBlindPrep = blindDisp.prepareRunSpec({
    caseRecord: {
      id: 'case-bb-blind-rl',
      template: 'review_loop',
      title: '盲审',
      brief: '审查改动',
      projectId: 'p1',
      projectRoot: projectDir,
      members: blindMembers,
      config: { peerMode: 'inline', workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
    },
    run: { id: 'r-bb-b1', segment: 1, adapter: 'agy-acp', purpose: 'review', access: 'read', input: { phase: 'review' } },
    member: blindMembers[0],
    triggerPost: { kind: 'solicit', payload: { independentReview: true } },
    workspaceInfo: { workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir } },
    driverEffectiveCaps: { inlinePeer: true, stop: 'process' },
    blindReviewActive: true,
  });
  assert.ok(rlBlindPrep.spec.rawPrompt.includes('[成员身份] 你是成员 r1（审查者甲）'));
  assert.equal(rlBlindPrep.spec.rawPrompt.includes('秘密同伴乙'), false);
  assert.equal(rlBlindPrep.spec.rawPrompt.includes('[协作直连]'), false);
  assert.equal(rlBlindPrep.spec.rawPrompt.includes('ask_peer'), false);
  assert.equal(rlBlindPrep.spec.rawPrompt.includes('handover'), false);
  assert.equal(rlBlindPrep.spec.rawPrompt.includes('ovsr-action'), false);
  assert.deepEqual(rlBlindPrep.mcpServers, []);

  assert.equal(
    buildPeerCapabilityHint({
      caseRecord: { members: blindMembers },
      member: blindMembers[0],
      triggerPost: { kind: 'solicit', payload: { independentReview: true } },
      blindReviewActive: false,
      hasInlinePeerMcp: true,
    }),
    '',
  );

  const rlActiveStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-bb-blind-active',
      template: 'review_loop',
      peerMode: 'inline',
      brief: 'blind review 不应置 inlinePeerActive=true',
      projectPath: projectDir,
      members: [
        { id: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'rev1', profile: 'worker', purpose: 'review', access: 'read', canAsk: ['rev2'] },
        { id: 'rev2', profile: 'worker', purpose: 'review', access: 'read', canAsk: ['rev1'] },
      ],
    },
  });
  await h.assertIdle();
  const rlActiveCase = h.store.getCase(rlActiveStart.receipt.caseId, { viewer: 'internal_gather' });
  for (const r of rlActiveCase.runs) {
    if (r.purpose === 'review') {
      assert.equal(r.execution.inlinePeerActive, false);
    }
  }
});
