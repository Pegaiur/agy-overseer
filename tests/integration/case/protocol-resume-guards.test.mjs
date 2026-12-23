// 恢复绑定与通用恢复语义测试：交付广播绑定校验、恢复预留 BUSY 诚实落态、省略 next 续接与 strict start、single 写委托恢复。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '../../../src/shared/contract.mjs';
import { rejectsContractError, throwsContractError } from '../../support/asserts.mjs';
import {
  CASE_CONTEXT_BUILDER,
  RL_MEMBERS,
  actionBlock,
  createFakeWorktreeManager,
  makeMutableWorkersState,
} from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

test('2. 齐卷广播严格校验 deliveryPostId === currentV，普通 continue 回复禁冒充且未齐卷/legacy no_gather_broadcast 禁返工', async (t) => {
  // 2A：真实引擎路径下 V2 交付前热删评审预设，R1 广播指向 V1 而 currentV=V2 -> resume(next=rework) 拒收 no_gather_broadcast
  const { mutable } = makeMutableWorkersState([{ id: 'custom-rev-inv', adapter: 'agy-acp', label: '可热删评审' }]);
  let reworkCount = 0;
  const hA = createEngineHarness(t, {
    workersState: mutable,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'I1 v1' });
        if (spec.input?.phase === 'rework') {
          reworkCount += 1;
          mutable.workers = [];
          mutable.byId = {};
          return finish({ status: 'completed', reportText: `V2 改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        }
        finish({ status: 'completed', reportText: `R1 需改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-inv-2', template: 'review_loop', brief: '禁跨版复用 R1 广播返工 V2', projectPath: withTempDir(t, 'ovsr-inv-stale-bc-'), maxRuns: 8, maxReworks: 2,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'r1', role: 'reviewer', profile: 'custom-rev-inv', purpose: 'review', access: 'read' }],
    },
  });
  await hA.assertIdle();
  const cA = hA.store.getCase(sA.receipt.caseId);
  assert.equal(cA.exit.reason, 'worker_preset_missing');
  const r1Bc = cA.posts.find((p) => p.kind === 'broadcast' && p.payload?.kind === 'gather');
  assert.notEqual(r1Bc.payload.deliveryPostId, cA.currentV);
  await rejectsContractError(
    () => hA.resume({ requestId: 'req-inv-2-bad-rw', caseId: cA.id, expectedRevision: cA.revision, next: 'rework' }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'no_gather_broadcast' },
  );
  assert.equal(reworkCount, 1);

  // 2B：continue 作者回复绝不冒充评审齐卷广播；review_incomplete 禁返工
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.rawPrompt.includes('INCOMPLETE')) {
          return finish(spec.input?.phase === 'implement' ? { status: 'completed', reportText: 'v1' } : { status: 'failed', reason: 'crash' });
        }
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'I1 v1' });
        if (spec.input?.phase === 'review') return finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: '兼容？' })}` });
        finish({ status: 'completed', reportText: `越权批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sB = await hB.startCase({ input: { action: 'start', requestId: 'req-grd-2a', template: 'review_loop', brief: 'continue 禁冒充广播', projectPath: withTempDir(t, 'ovsr-grd-fake-bc-'), maxRuns: 8, members: RL_MEMBERS } });
  await hB.assertIdle();
  const w1 = hB.store.getCase(sB.receipt.caseId);
  await hB.resume({ requestId: 'req-grd-2a-c1', caseId: w1.id, expectedRevision: w1.revision, next: 'continue', targetMembers: ['author'] });
  await hB.assertIdle();
  const w2 = hB.store.getCase(w1.id);
  assert.notEqual(w2.exit.reason, 'review_approved');
  assert.equal(w2.posts.filter((p) => p.kind === 'broadcast').length, w1.posts.filter((p) => p.kind === 'broadcast').length);

  const sInc = await hB.startCase({ input: { action: 'start', requestId: 'req-edge-ng', template: 'review_loop', brief: 'INCOMPLETE', projectPath: withTempDir(t, 'ovsr-edge-ng-'), maxRuns: 5, maxReworks: 1, members: RL_MEMBERS } });
  await hB.assertIdle();
  const cInc = hB.store.getCase(sInc.receipt.caseId);
  await rejectsContractError(
    () => hB.resume({ requestId: 'req-edge-ng-rw', caseId: cInc.id, expectedRevision: cInc.revision, next: 'rework' }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'no_gather_broadcast' },
  );

  // 2C：currentV=null 禁经 next=review 或 next=rework 绕过校验
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        finish({ status: 'completed', reportText: spec.memberId === 'author' ? `请问${actionBlock({ action: 'ask_human', question: '范围？' })}` : '顾问意见' });
      },
    })],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start', requestId: 'req-grd-nodeliv', template: 'review_loop', brief: 'currentV=null', projectPath: withTempDir(t, 'ovsr-grd-nodeliv-'), maxRuns: 8,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hC.assertIdle();
  const cNull = hC.store.getCase(sC.receipt.caseId);
  assert.equal(cNull.currentV, null);
  await rejectsContractError(
    () => hC.resume({ requestId: 'req-nodeliv-rev', caseId: cNull.id, expectedRevision: cNull.revision, next: 'review' }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'delivery_missing' },
  );
  await rejectsContractError(
    () => hC.resume({ requestId: 'req-nodeliv-rw', caseId: cNull.id, expectedRevision: cNull.revision, next: 'rework' }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'no_gather_broadcast' },
  );

  // 2D：历史库遗留 fault/no_gather_broadcast 省略 next 仍拒收
  const storeH = createStoreHarness(t);
  const legacyNg = storeH.store.startCase({ input: { action: 'start', requestId: 'req-edge-ng-legacy', template: 'review_loop', brief: 'legacy', projectPath: withTempDir(t, 'ovsr-edge-leg-'), maxRuns: 4, members: RL_MEMBERS }, initialRuns: [] });
  storeH.store.transitionCaseWaiting({ caseId: legacyNg.receipt.caseId, expectedSegment: 1, reason: 'no_gather_broadcast', exitFact: { class: 'fault', reason: 'no_gather_broadcast', anchor: { stage: 'rework' } } });
  const ngWait = storeH.store.getCase(legacyNg.receipt.caseId);
  throwsContractError(
    () => storeH.store.controlCase({ input: { action: 'resume', requestId: 'req-edge-ng-leg-res', caseId: ngWait.id, expectedRevision: ngWait.revision } }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'no_gather_broadcast' },
  );
});

test('6. TD-P0-4 case.resume 预留遇 BUSY（工作区/会话键冲突）诚实落 fault/<actualReason>，仅真实缺预算落 budget_exhausted', async (t) => {
  // 6A：真实 SQLite 工作区写锁冲突（Case B 持有 sharedDir 写锁，预算充足的 Case A resume 预留写 Run）-> 诚实落 fault / workspace_busy
  const sharedDir = withTempDir(t, 'ovsr-td-p0-4-ws-');
  const gateB = createGate();
  t.after(() => gateB.release());
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.rawPrompt.includes('CASE_B_HOLD')) {
          gateB.enter();
          await gateB.hold();
          return finish({ status: 'completed', reportText: 'B done' });
        }
        finish({ status: 'completed', reportText: 'A ok' });
      },
    })],
  });

  await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p0-4-b',
      template: 'single',
      brief: 'CASE_B_HOLD',
      projectPath: sharedDir,
      maxRuns: 2,
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
  });
  await gateB.entered;

  // Case A 处于 implement_failed 等待态且预算充足（remainingRuns=6），同目录正被 Case B 写锁占用
  const sA = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-p0-4-a',
      template: 'review_loop',
      brief: 'CASE_A_FAIL',
      projectPath: sharedDir,
      maxRuns: 6,
      members: RL_MEMBERS,
    },
    project: { projectId: 'p0-4-a', root: sharedDir },
    initialRuns: [],
  });
  const wA = h.store.transitionCaseWaiting({
    caseId: sA.receipt.caseId,
    expectedSegment: 1,
    reason: 'implement_failed',
    exitFact: { class: 'fault', reason: 'implement_failed', anchor: { stage: 'implement' } },
  }).case;
  assert.equal(wA.remainingRuns, 6);

  await h.resume({ requestId: 'req-p0-4-a-res', caseId: wA.id, expectedRevision: wA.revision });
  await waitFor(() => {
    const c = h.store.getCase(wA.id);
    return c?.segment === 2 && c.state === 'waiting';
  }, { label: 'case A waiting after workspace_busy' });
  const cABusy = h.store.getCase(wA.id);
  assert.equal(cABusy.reason, 'workspace_busy');
  assert.equal(cABusy.exit.class, 'fault');
  assert.equal(cABusy.exit.reason, 'workspace_busy');
  assert.equal(cABusy.exit.anchor.stage, 'implement');
  assert.equal(cABusy.remainingRuns, 6);

  gateB.release();
  await h.assertIdle();

  // 6B：review 分支预留遇 session_key_busy -> 诚实落 fault / session_key_busy（非 budget_exhausted）
  const dirRevA = withTempDir(t, 'ovsr-td-p0-4-rev-a-');
  const dirRevB = withTempDir(t, 'ovsr-td-p0-4-rev-b-');
  const hSess = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.rawPrompt.includes('REV_A') && spec.input?.phase === 'implement') {
          return finish({ status: 'completed', reportText: 'v1' });
        }
        if (spec.rawPrompt.includes('REV_A')) {
          return finish({ status: 'failed', reason: 'r1_crash' });
        }
        finish({ status: 'completed', reportText: 'B ok' });
      },
    })],
  });
  const sRevA = await hSess.startCase({
    input: {
      action: 'start',
      requestId: 'req-p0-4-reva',
      template: 'review_loop',
      brief: 'REV_A',
      projectPath: dirRevA,
      maxRuns: 6,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hSess.assertIdle();
  const cRevAWait = hSess.store.getCase(sRevA.receipt.caseId);
  assert.equal(cRevAWait.exit.reason, 'review_incomplete');

  const origReserve = hSess.store.reserveRuns.bind(hSess.store);
  hSess.store.reserveRuns = (args) => {
    if (args.caseId === cRevAWait.id && args.segment === 2) {
      throw new ContractError(ERROR_CODES.BUSY, 'session_key 被占用', { reason: 'session_key_busy' });
    }
    return origReserve(args);
  };
  await hSess.resume({ requestId: 'req-p0-4-reva-res', caseId: cRevAWait.id, expectedRevision: cRevAWait.revision, next: 'review' });
  await hSess.assertIdle();
  const cRevABusy = hSess.store.getCase(cRevAWait.id);
  assert.equal(cRevABusy.reason, 'session_key_busy');
  assert.equal(cRevABusy.exit.class, 'fault');
  assert.equal(cRevABusy.exit.reason, 'session_key_busy');
  assert.equal(cRevABusy.exit.anchor.stage, 'review');
  assert.equal(cRevABusy.exit.anchor.deliveryPostId, cRevAWait.currentV);

  // 真实预算耗尽仍落 needs_ruling / budget_exhausted
  hSess.store.reserveRuns = origReserve;
  const sZero = await hSess.startCase({
    input: {
      action: 'start',
      requestId: 'req-p0-4-zero',
      template: 'review_loop',
      brief: 'REV_A',
      projectPath: dirRevB,
      maxRuns: 2,
      members: RL_MEMBERS,
    },
  });
  await hSess.assertIdle();
  const cZero = hSess.store.getCase(sZero.receipt.caseId);
  assert.equal(cZero.remainingRuns, 0);
  await hSess.resume({ requestId: 'req-p0-4-zero-res', caseId: cZero.id, expectedRevision: cZero.revision, next: 'review' });
  await hSess.assertIdle();
  const cZeroAfter = hSess.store.getCase(cZero.id);
  assert.equal(cZeroAfter.reason, 'budget_exhausted');
  assert.equal(cZeroAfter.exit.class, 'needs_ruling');
  assert.equal(cZeroAfter.exit.reason, 'budget_exhausted');
});

test('resume 省略 next 唯一后继自动续接、歧义出点 Fail-Closed 与 start strict 校验', async (t) => {
  // 1) 非盲审 rework ask_human -> 回灌 author 原 (rework, cycle=1) 自动收敛
  let reworkCalls = 0;
  let revCalls = 0;
  const hAsk = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.turnContext?.stage === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        if (spec.input?.turnContext?.stage === 'rework') {
          reworkCalls += 1;
          assert.equal(spec.input.turnContext.cycle, 1);
          if (reworkCalls === 1) return finish({ status: 'completed', reportText: `选A还是B${actionBlock({ action: 'ask_human', question: 'Q' })}` });
          assert.ok(spec.rawPrompt.includes('选方案A'));
          return finish({ status: 'completed', reportText: `改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        }
        revCalls += 1;
        finish({ status: 'completed', reportText: revCalls === 1 ? `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const resAsk = await hAsk.startCase({ input: { action: 'start', requestId: 'req-res-ask', template: 'review_loop', brief: 'ask_human 续接', projectPath: withTempDir(t, 'ovsr-res-ask-'), maxRuns: 8, maxReworks: 1, members: RL_MEMBERS } });
  await hAsk.assertIdle();
  const waitAsk = hAsk.store.getCase(resAsk.receipt.caseId);
  await hAsk.resume({ requestId: 'req-res-ask-cont', caseId: waitAsk.id, expectedRevision: waitAsk.revision, message: '选方案A' });
  await hAsk.assertIdle();
  assert.equal(hAsk.store.getCase(waitAsk.id).exit.reason, 'review_approved');

  // 2) max_reworks_reached 与 review_incomplete 省略 next 自动续接
  let revMax = 0;
  let incRev = 0;
  const hAuto = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.rawPrompt.includes('AMB_')) {
          if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
          if (spec.input?.phase === 'rework') return finish({ status: 'completed', reportText: `异议${actionBlock({ action: 'complete', outcome: 'disputed' })}` });
          if (spec.rawPrompt.includes('AMB_ASK')) return finish({ status: 'completed', reportText: `问人${actionBlock({ action: 'ask_human', question: 'Q' })}` });
          if (spec.rawPrompt.includes('AMB_DISP')) return finish({ status: 'completed', reportText: `改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
          return finish({ status: 'completed', reportText: `批${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        }
        if (spec.rawPrompt.includes('INC_CASE')) {
          if (spec.input?.turnContext?.stage === 'implement') return finish({ status: 'completed', reportText: 'v1' });
          incRev += 1;
          return finish(incRev === 1 ? { status: 'failed', reason: 'transient' } : { status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        }
        if (spec.input?.turnContext?.stage === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        if (spec.input?.turnContext?.stage === 'rework') return finish({ status: 'completed', reportText: `返工${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        revMax += 1;
        finish({ status: 'completed', reportText: revMax === 1 ? `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });

  // strict start 拒收职责冲突
  await rejectsContractError(
    () => hAuto.startCase({
      input: {
        action: 'start', requestId: 'req-strict-conflict', template: 'review_loop', brief: '职责冲突', projectPath: withTempDir(t, 'ovsr-strict-'),
        members: [{ id: 'a1', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'implement', access: 'write' }],
      },
    }),
    ERROR_CODES.INVALID_INPUT,
  );

  const resMax = await hAuto.startCase({ input: { action: 'start', requestId: 'req-res-maxrw', template: 'review_loop', brief: 'MAXRW', projectPath: withTempDir(t, 'ovsr-res-maxrw-'), maxRuns: 4, maxReworks: 0, members: RL_MEMBERS } });
  await hAuto.assertIdle();
  const waitMax = hAuto.store.getCase(resMax.receipt.caseId);
  assert.equal(waitMax.exit.reason, 'max_reworks_reached');
  const origBcId = waitMax.exit.anchor.broadcastPostId;
  await hAuto.resume({ requestId: 'req-res-maxrw-go', caseId: waitMax.id, expectedRevision: waitMax.revision, extraRuns: 1 });
  await hAuto.assertIdle();
  assert.equal(hAuto.store.getCase(waitMax.id).runs.find((r) => r.input?.phase === 'rework').input.gatherPostId, origBcId);

  const resInc = await hAuto.startCase({ input: { action: 'start', requestId: 'req-res-inc', template: 'review_loop', brief: 'INC_CASE', projectPath: withTempDir(t, 'ovsr-res-inc-'), maxRuns: 4, members: RL_MEMBERS } });
  await hAuto.assertIdle();
  const waitInc = hAuto.store.getCase(resInc.receipt.caseId);
  assert.equal(waitInc.exit.reason, 'review_incomplete');
  await hAuto.resume({ requestId: 'req-res-inc-go', caseId: waitInc.id, expectedRevision: waitInc.revision });
  await hAuto.assertIdle();
  assert.equal(hAuto.store.getCase(waitInc.id).exit.reason, 'review_approved');

  // 3) 四类歧义出点省略 next Fail-Closed 不改 segment/revision
  for (const [key, template, brief] of [
    ['approved', 'review_loop', 'AMB_OK'],
    ['blind_ask', 'review_loop', 'AMB_ASK'],
    ['disputed', 'review_loop', 'AMB_DISP'],
    ['consult', 'consult', 'AMB_CONS'],
  ]) {
    const s = await hAuto.startCase({
      input: {
        action: 'start', requestId: `req-amb-${key}`, template, brief, projectPath: withTempDir(t, `ovsr-amb-${key}-`), maxRuns: 5, maxReworks: 1,
        members: template === 'consult' ? [{ id: 'e1', profile: 'worker', purpose: 'research', access: 'read' }] : RL_MEMBERS,
      },
    });
    await hAuto.assertIdle();
    const before = hAuto.store.getCase(s.receipt.caseId);
    await rejectsContractError(
      () => hAuto.resume({ requestId: `req-amb-fail-${key}`, caseId: before.id, expectedRevision: before.revision }),
      ERROR_CODES.INVALID_INPUT,
    );
    const after = hAuto.store.getCase(before.id);
    assert.equal(after.segment, before.segment, `${key} 不得递增 segment`);
    assert.equal(after.revision, before.revision, `${key} 不得递增 revision`);
  }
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
