// Batch 3 恢复与直连安全不变量测试（聚焦：peer 未释放 unknown 拦截、continue 禁冒充评审广播与
// currentV=null 禁返工、只读交棒禁升写、多目标恢复强制只读）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { reserveEndTurnHandover } from '../../../src/sidecar/peer.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

function actionBlock(obj) {
  return `\n\n\`\`\`ovsr-action\n${JSON.stringify(obj)}\n\`\`\``;
}

async function rejectsContractError(fn, expectedCode, expectedReason = null) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `预期抛出 ContractError(${expectedCode})`);
  assert.equal(caught.code, expectedCode);
  if (expectedReason !== null) assert.equal(caught.details?.reason, expectedReason);
  return caught;
}

test('1. 轮内 ask_peer 与 handover 入口均拦截未释放 unknown（含异步准备期间竞态）', async (t) => {
  const proj = withTempDir(t, 'ovsr-grd-peer-unk-');
  const workers = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [
        { id: 'custom-grd-a', adapter: 'agy-acp', label: '作者', inlinePeer: true },
        { id: 'custom-grd-b', adapter: 'agy-acp', label: '顾问', inlinePeer: true },
      ],
    }),
    { source: 'file' },
  );

  let engineRef = null;
  let advInlineCalls = 0;
  let firstAskRes = null;
  let secondAskRes = null;
  let childRunId = null;

  const h = createEngineHarness(t, {
    instanceId: 'inst-grd-1',
    peerServerConfig: { port: 49997, instanceId: 'inst-grd-1' },
    workersState: workers,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.inline === true) {
            advInlineCalls += 1;
            childRunId = spec.runId;
            finish({ status: 'unknown', reason: 'child_lost' });
            return;
          }
          if (spec.memberId === 'author') {
            const peerToken = spec.mcpServers[0].args
              .find((a) => String(a).startsWith('--peer-token='))
              .slice('--peer-token='.length);
            firstAskRes = await engineRef.engine.handlePeerAsk({
              instanceId: 'inst-grd-1',
              runId: spec.runId,
              peerToken,
              to: 'adv',
              question: '首次求助',
              timeoutMs: 3000,
            });
            secondAskRes = await engineRef.engine.handlePeerAsk({
              instanceId: 'inst-grd-1',
              runId: spec.runId,
              peerToken,
              to: 'adv',
              question: '未释放 unknown 时的第二次求助',
              timeoutMs: 3000,
            });
            finish({ status: 'completed', reportText: 'done' });
            return;
          }
          finish({ status: 'completed', reportText: `ok${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        },
      }),
    ],
  });
  engineRef = h;

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-1',
      template: 'review_loop',
      peerMode: 'inline',
      brief: '轮内求助与交棒拦截 unknown',
      projectPath: proj,
      maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'custom-grd-a', purpose: 'implement', access: 'write', canAsk: ['adv'], canHandover: ['author2'] },
        { id: 'author2', role: 'author', profile: 'custom-grd-a', purpose: 'implement', access: 'write' },
        { id: 'adv', role: 'advisor', profile: 'custom-grd-b', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'custom-grd-b', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();

  assert.equal(firstAskRes?.ok, false);
  assert.equal(secondAskRes?.ok, false);
  assert.equal(secondAskRes?.error?.reason, 'unresolved_runs');
  assert.equal(advInlineCalls, 1, '严禁向尚未释放 unknown 的成员预留第二个子 Run');

  // 交棒入口：前置拦截未释放 unknown
  const cWait = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const authorRun = cWait.runs.find((r) => r.memberId === 'author');
  const preBlock = await reserveEndTurnHandover({
    store: h.store,
    dispatcher: null,
    caseRecord: { ...cWait, state: 'running' },
    run: authorRun,
    evaluation: { action: { action: 'handover', to: 'author2', nextStep: '接棒' }, currentDepth: 0 },
    instanceId: 'inst-grd-1',
  });
  assert.equal(preBlock.ok, false);
  assert.equal(preBlock.code, 'unresolved_runs');

  // 释放后再次模拟异步交棒准备期间出现 unknown -> 同样必须阻断预留
  const rel = await h.controlCase({
    input: {
      action: 'release',
      requestId: 'req-grd-1-rel',
      caseId: cWait.id,
      expectedRevision: cWait.revision,
      runId: childRunId,
      confirmedStopped: true,
    },
  });
  const resumed = h.store.controlCase({
    input: {
      action: 'resume',
      requestId: 'req-grd-1-res',
      caseId: cWait.id,
      expectedRevision: rel.receipt.revision,
      next: 'continue',
      targetMembers: ['author2'],
    },
  });
  const dummyRun = h.store.reserveRuns({
    caseId: cWait.id,
    segment: resumed.receipt.segment,
    expectedCaseState: 'running',
    expectedSegment: resumed.receipt.segment,
    triggerPost: { kind: 'solicit', fromMember: null, toMembers: ['adv'], payload: { phase: 'continue' } },
    runs: [{ memberId: 'adv', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'continue' } }],
    instanceId: 'inst-grd-1',
  }).runs[0];
  const raceBlock = await reserveEndTurnHandover({
    store: h.store,
    dispatcher: {
      resolveAdapterForMember: () => 'agy-acp',
      buildSnapshotForMember: () => undefined,
      checkDriverForMember: async () => {
        h.store.settleRun({
          runId: dummyRun.id,
          instanceId: 'inst-grd-1',
          status: 'unknown',
          reason: 'late_unknown',
          releaseWrite: false,
          releaseSession: false,
        });
      },
      prepareWorkspaceBeforeReserve: async () => null,
    },
    caseRecord: h.store.getCase(cWait.id, { viewer: 'internal_gather' }),
    run: { ...authorRun, segment: resumed.receipt.segment },
    evaluation: { action: { action: 'handover', to: 'author2', nextStep: '接棒' }, currentDepth: 0 },
    instanceId: 'inst-grd-1',
  });
  assert.equal(raceBlock.ok, false);
  assert.equal(raceBlock.code, 'unresolved_runs');
});

test('2. 普通 continue 回复绝不冒充评审齐卷广播，且 currentV=null 绝不可绕过返工校验', async (t) => {
  const projA = withTempDir(t, 'ovsr-grd-fake-bc-a-');
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'I1 v1' });
          } else if (spec.input?.phase === 'review') {
            finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: '兼容吗？' })}` });
          } else {
            finish({ status: 'completed', reportText: `越权批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
          }
        },
      }),
    ],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-2a',
      template: 'review_loop',
      brief: 'continue 作者回复禁冒充评审广播',
      projectPath: projA,
      maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const w1 = hA.store.getCase(sA.receipt.caseId);
  assert.equal(w1.exit.reason, 'ask_human');

  await hA.resume({
    requestId: 'req-grd-2a-c1',
    caseId: w1.id,
    expectedRevision: w1.revision,
    next: 'continue',
    targetMembers: ['author'],
  });
  await hA.assertIdle();
  const w2 = hA.store.getCase(w1.id);
  const bcCountBefore = w2.posts.filter((p) => p.kind === 'broadcast').length;

  await hA.resume({
    requestId: 'req-grd-2a-c2',
    caseId: w2.id,
    expectedRevision: w2.revision,
    next: 'continue',
    targetMembers: ['author'],
  });
  await hA.assertIdle();
  const w3 = hA.store.getCase(w2.id);
  assert.notEqual(w3.exit.reason, 'review_approved');
  assert.equal(w3.posts.filter((p) => p.kind === 'broadcast').length, bcCountBefore, 'continue 普通回复不得触发评审广播');

  const projB = withTempDir(t, 'ovsr-grd-fake-bc-b-');
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: '方向？' })}` });
          } else {
            finish({ status: 'completed', reportText: '顾问普通意见' });
          }
        },
      }),
    ],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-2b',
      template: 'review_loop',
      brief: 'currentV=null 禁通过返工广播校验',
      projectPath: projB,
      maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const b1 = hB.store.getCase(sB.receipt.caseId);
  assert.equal(b1.currentV, null);

  await hB.resume({
    requestId: 'req-grd-2b-adv',
    caseId: b1.id,
    expectedRevision: b1.revision,
    next: 'continue',
    targetMembers: ['adv'],
  });
  await hB.assertIdle();
  const b2 = hB.store.getCase(b1.id);
  assert.equal(b2.currentV, null);
  assert.equal(b2.posts.filter((p) => p.kind === 'broadcast').length, 0);

  const fakeBc = hB.store.publishBroadcast({
    caseId: b2.id,
    segment: b2.segment,
    refPostId: b2.currentQ,
    fromMember: null,
    toMembers: ['author'],
    payload: { kind: 'gather', deliveryPostId: null, replies: [] },
  });
  await rejectsContractError(
    () => hB.resume({
      requestId: 'req-grd-2b-rw',
      caseId: b2.id,
      expectedRevision: b2.revision,
      next: 'rework',
    }),
    ERROR_CODES.STALE_CONTROL,
    'no_gather_broadcast',
  );
  assert.ok(fakeBc.post.id >= 1);
  const bAfter = hB.store.getCase(b2.id);
  assert.equal(bAfter.segment, b2.segment);
  assert.equal(bAfter.revision, b2.revision);
});

test('3. 只读 continue 恢复严禁经 handover 将目标作者升格为写 Run', async (t) => {
  const proj = withTempDir(t, 'ovsr-grd-ro-ho-');
  let revCalls = 0;
  let authorBSpecAccess = null;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'I1 v1' });
          } else if (spec.input?.phase === 'review') {
            revCalls += 1;
            finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: '确认吗？' })}` });
          } else if (spec.memberId === 'authorA' && spec.input?.phase === 'continue') {
            assert.equal(spec.input.access, 'read');
            finish({ status: 'completed', reportText: `交棒 B${actionBlock({ action: 'handover', to: 'authorB', nextStep: '补充说明' })}` });
          } else if (spec.memberId === 'authorB') {
            authorBSpecAccess = spec.input.access;
            finish({ status: 'completed', reportText: 'B 只读补充完毕' });
          }
        },
      }),
    ],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-3',
      template: 'review_loop',
      brief: '只读恢复交棒禁升写',
      projectPath: proj,
      maxRuns: 8,
      members: [
        { id: 'authorA', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['authorB'] },
        { id: 'authorB', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId);
  const v1 = w1.currentV;
  assert.ok(v1);

  await h.resume({
    requestId: 'req-grd-3-cont',
    caseId: w1.id,
    expectedRevision: w1.revision,
    next: 'continue',
    targetMembers: ['authorA'],
  });
  await h.assertIdle();
  const cEnd = h.store.getCase(w1.id);
  const bRun = cEnd.runs.find((r) => r.memberId === 'authorB');
  assert.ok(bRun);
  assert.equal(authorBSpecAccess, 'read');
  assert.equal(bRun.access, 'read');
  assert.equal(cEnd.currentV, v1, '只读交棒严禁推进 currentV');
  assert.equal(revCalls, 1, '只读交棒严禁触发新一轮盲审');
  assert.equal(cEnd.posts.some((p) => p.kind === 'delivery' && p.sourceRunId === bRun.id), false);
  assert.equal(cEnd.posts.some((p) => p.kind === 'reply' && p.sourceRunId === bRun.id), true);
  assert.equal(cEnd.exit.reason, 'continue_completed');
});

test('4. 多目标恢复强制全部只读，绝不绕过返工配对预算获得写权限', async (t) => {
  const proj = withTempDir(t, 'ovsr-grd-multi-ro-');
  const resumedAccess = [];
  let revCalls = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'I1 v1' });
          } else if (spec.input?.phase === 'review') {
            revCalls += 1;
            finish({ status: 'completed', reportText: `需改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
          } else if (spec.input?.phase === 'rework') {
            finish({ status: 'failed', reason: 'boom' });
          } else {
            resumedAccess.push({ memberId: spec.memberId, access: spec.input.access });
            finish({ status: 'completed', reportText: '只读核查完毕' });
          }
        },
      }),
    ],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-4',
      template: 'review_loop',
      brief: '1v2 多目标恢复禁绕过配对预算写盘',
      projectPath: proj,
      maxRuns: 6, // I1(1) + R1(2) + I2(1,failed) -> 剩余 2 < 1+2=3
      maxReworks: 2,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId);
  assert.equal(w1.remainingRuns, 2);
  const v1 = w1.currentV;

  await h.resume({
    requestId: 'req-grd-4-multi',
    caseId: w1.id,
    expectedRevision: w1.revision,
    targetMembers: ['author', 'adv'],
  });
  await h.assertIdle();
  const cEnd = h.store.getCase(w1.id);
  assert.equal(resumedAccess.length, 2);
  assert.deepEqual(resumedAccess.map((x) => x.access), ['read', 'read']);
  assert.equal(cEnd.currentV, v1);
  assert.equal(revCalls, 2);
  assert.equal(cEnd.runs.filter((r) => r.memberId === 'author' && r.input?.phase === 'continue').every((r) => r.access === 'read'), true);
});
