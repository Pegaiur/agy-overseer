// 恢复权限边界与目标校验测试：非交付/只读 continue 禁触发盲审或升格写权限、全返工路径配对预算、未知 targetMembers 整批拒收与定向单席复审。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { CASE_CONTEXT_BUILDER, RL_MEMBERS, actionBlock } from '../../support/case-protocol.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

test('3. 非交付 reply 与只读 continue（含 handover/多目标）禁触发盲审或升格写权限', async (t) => {
  // 3A：I1 ask_human 转只读顾问 -> 普通 reply 不触发盲审；currentV 保持 null 且顾问 Run 实际成功完成并保持只读
  let revCallsA = 0;
  let advSeenAccess = null;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author') return finish({ status: 'completed', reportText: `决策${actionBlock({ action: 'ask_human', question: '选?' })}` });
        if (spec.memberId === 'adv') { advSeenAccess = spec.input.access; return finish({ status: 'completed', reportText: '顾问意见' }); }
        revCallsA += 1;
        finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-inv-3a', template: 'review_loop', brief: '顾问回复禁伪通过', projectPath: withTempDir(t, 'ovsr-inv-3a-'), maxRuns: 6,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hA.assertIdle();
  const wA = hA.store.getCase(sA.receipt.caseId);
  await hA.resume({ requestId: 'req-inv-3a-adv', caseId: wA.id, expectedRevision: wA.revision, targetMembers: ['adv'], message: '先给建议' });
  await hA.assertIdle();
  const endA = hA.store.getCase(wA.id);
  const advRun = endA.runs.find((r) => r.memberId === 'adv');
  assert.ok(advRun);
  assert.equal(advRun.status, 'completed');
  assert.equal(advRun.access, 'read');
  assert.equal(advSeenAccess, 'read');
  assert.equal(endA.currentV, null);
  assert.equal(revCallsA, 0);

  // 3B：只读 continue 恢复经 handover 交给另一作者 authorB -> 仍保持 read、不推进 currentV、不触发盲审
  let revCallsB = 0;
  let authorAContinueAccess = null;
  let authorBAccess = null;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'I1 v1' });
        if (spec.input?.phase === 'review') { revCallsB += 1; return finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: '确认?' })}` }); }
        if (spec.memberId === 'authorA' && spec.input?.phase === 'continue') { authorAContinueAccess = spec.input.access; return finish({ status: 'completed', reportText: `交棒 B${actionBlock({ action: 'handover', to: 'authorB', nextStep: '补充说明' })}` }); }
        authorBAccess = spec.input.access;
        finish({ status: 'completed', reportText: 'B 只读补充' });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-grd-3', template: 'review_loop', brief: '只读恢复交棒禁升写', projectPath: withTempDir(t, 'ovsr-grd-ro-ho-'), maxRuns: 8,
      members: [{ id: 'authorA', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['authorB'] }, { id: 'authorB', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hB.assertIdle();
  const wB = hB.store.getCase(sB.receipt.caseId);
  await hB.resume({ requestId: 'req-grd-3-cont', caseId: wB.id, expectedRevision: wB.revision, next: 'continue', targetMembers: ['authorA'] });
  await hB.assertIdle();
  const endB = hB.store.getCase(wB.id);
  const aContRun = endB.runs.find((r) => r.memberId === 'authorA' && r.input?.phase === 'continue');
  const bRun = endB.runs.find((r) => r.memberId === 'authorB');
  assert.ok(aContRun);
  assert.equal(aContRun.status, 'completed');
  assert.equal(aContRun.access, 'read');
  assert.equal(authorAContinueAccess, 'read');
  assert.equal(authorBAccess, 'read');
  assert.equal(bRun.status, 'completed');
  assert.equal(bRun.access, 'read');
  assert.equal(endB.currentV, wB.currentV);
  assert.equal(revCallsB, 1);
  assert.equal(endB.posts.some((p) => p.kind === 'delivery' && p.sourceRunId === bRun.id), false);
  assert.equal(endB.exit.reason, 'continue_completed');

  // 3C：多目标恢复强制全部只读，绝不绕过返工配对预算获得写权限
  const resumedAccess = [];
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        if (spec.input?.phase === 'review') return finish({ status: 'completed', reportText: `需改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
        if (spec.input?.phase === 'rework') return finish({ status: 'failed', reason: 'boom' });
        resumedAccess.push(spec.input.access);
        finish({ status: 'completed', reportText: '只读核查' });
      },
    })],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start', requestId: 'req-grd-4', template: 'review_loop', brief: '1v2 多目标只读', projectPath: withTempDir(t, 'ovsr-grd-multi-ro-'), maxRuns: 6, maxReworks: 2,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const wC = hC.store.getCase(sC.receipt.caseId);
  await hC.resume({ requestId: 'req-grd-4-multi', caseId: wC.id, expectedRevision: wC.revision, targetMembers: ['author', 'adv'] });
  await hC.assertIdle();
  assert.deepEqual(resumedAccess, ['read', 'read']);
  assert.equal(hC.store.getCase(wC.id).currentV, wC.currentV);
});

test('4. 所有返工恢复路径（budget_exhausted / rework_failed / ask_human）均守住配对预算 1 + reviewers.length', async (t) => {
  const membersWithAdv = [
    { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
    { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
    { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
  ];
  for (const sc of [
    { name: 'budget_exhausted', reworkBehavior: () => ({ status: 'completed', reportText: `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '边界?' })}` }) },
    { name: 'rework_failed', reworkBehavior: () => ({ status: 'failed', reason: 'transient_crash' }) },
    { name: 'ask_human', reworkBehavior: () => ({ status: 'completed', reportText: `问人${actionBlock({ action: 'ask_human', question: '继续吗？' })}` }) },
  ]) {
    let reworkStarts = 0;
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'I1 v1' });
          if (spec.input?.phase === 'review') return finish({ status: 'completed', reportText: `需返工${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
          if (spec.input?.phase === 'rework') { reworkStarts += 1; return finish(sc.reworkBehavior()); }
          finish({ status: 'completed', reportText: 'ok' });
        },
      })],
    });
    const started = await h.startCase({ input: { action: 'start', requestId: `req-inv-4-${sc.name}`, template: 'review_loop', brief: sc.name, projectPath: withTempDir(t, `ovsr-inv-pair-${sc.name}-`), maxRuns: 4, maxReworks: 1, members: membersWithAdv } });
    await h.assertIdle();
    const w1 = h.store.getCase(started.receipt.caseId);
    assert.equal(w1.remainingRuns, 1, sc.name);
    await h.resume({ requestId: `req-inv-4-res-${sc.name}`, caseId: w1.id, expectedRevision: w1.revision, ...(sc.name === 'ask_human' ? { message: '继续改' } : {}) });
    await h.assertIdle();
    const w2 = h.store.getCase(w1.id);
    assert.equal(w2.exit.reason, 'budget_exhausted', sc.name);
    assert.equal(w2.remainingRuns, 1, sc.name);
    assert.equal(reworkStarts, 1, sc.name);
  }
});

test('5. TD-P0-2 未知/部分失配 targetMembers 在控制事务整批拒收（不改 segment/revision、不误派作者）', async (t) => {
  let authorStarts = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author') {
          authorStarts += 1;
          return finish({ status: 'failed', reason: 'transient_err' });
        }
        finish({ status: 'completed', reportText: 'ok' });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-2-start',
      template: 'review_loop',
      brief: '未知 targetMembers Fail-Closed',
      projectPath: withTempDir(t, 'ovsr-td-p0-2-'),
      maxRuns: 6,
      members: RL_MEMBERS,
    },
  });
  await h.assertIdle();
  const before = h.store.getCase(started.receipt.caseId);
  assert.equal(before.state, 'waiting');
  assert.equal(authorStarts, 1);

  for (const [idx, badTargets] of [['review-typo'], ['author', 'review-typo']].entries()) {
    await rejectsContractError(
      () => h.resume({
        requestId: `req-td-p0-2-bad-${idx}`,
        caseId: before.id,
        expectedRevision: before.revision,
        targetMembers: badTargets,
      }),
      ERROR_CODES.INVALID_INPUT,
      { reason: 'unknown_target_member' },
    );
    const after = h.store.getCase(before.id);
    assert.equal(after.segment, before.segment, '未知 targetMembers 不得递增 segment');
    assert.equal(after.revision, before.revision, '未知 targetMembers 不得递增 revision');
    assert.equal(after.remainingRuns, before.remainingRuns, '未知 targetMembers 不得扣减预算');
    assert.equal(authorStarts, 1, '未知 targetMembers 不得静默回退派发可写作者');
  }
});

test('盲审回归：review_unverified 定向恢复单名 reviewer 时，只派该席并只扣 1 份预算', async (t) => {
  const revCalls = [];
  let firstPass = true;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') {
          return finish({ status: 'completed', reportText: '交付 v1' });
        }
        revCalls.push(spec.memberId);
        if (firstPass) {
          return finish({ status: 'completed', reportText: `待核实${actionBlock({ action: 'complete', outcome: 'unverified' })}` });
        }
        finish({ status: 'completed', reportText: `核实通过${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-unverified-single-1',
      template: 'review_loop',
      brief: 'review_unverified 定向单席复审',
      projectPath: withTempDir(t, 'ovsr-unverified-single-'),
      maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'review_unverified');
  assert.equal(w1.remainingRuns, 5);

  firstPass = false;
  revCalls.length = 0;
  await h.resume({
    requestId: 'req-unverified-single-2',
    caseId: w1.id,
    expectedRevision: w1.revision,
    targetMembers: ['r1'],
  });
  await h.assertIdle();

  assert.deepEqual(revCalls, ['r1'], '定向复审只允许派出 r1，不得连带派出 r2');
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w2.remainingRuns, 4, '定向单席复审只扣除 1 份预算');
  const latestSolicit = w2.posts.filter((p) => p.kind === 'solicit' && p.payload?.phase === 'review').at(-1);
  assert.deepEqual(latestSolicit.toMembers, ['r1']);
  assert.equal(w2.exit.reason, 'review_approved');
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
