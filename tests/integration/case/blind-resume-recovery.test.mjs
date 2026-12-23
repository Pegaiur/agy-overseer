// Batch 5A 状态机根治集成回归测试：盲写失败默认恢复、非盲 consult 求助统一仲裁、顺序圆桌三处真相源合一与二次返航过时失败清理。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { assertBlindPendingHidden, rejectsContractError } from '../../support/asserts.mjs';
import { CASE_CONTEXT_BUILDER, actionBlock, makeMutableWorkersState } from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

test('1. P1-1：salon_blind 与盲审 consult partial_failure 默认/显式 continue 重开盲审，in_flight Fail-Closed 不烧段号', async (t) => {
  // 1A：salon_blind partial_failure 省略 next 与显式 continue 均直接重开隔离 Q2（允许多目标），旧 Q1 永久封存
  for (const [idx, nextOpt] of [undefined, 'continue'].entries()) {
    let s2Calls = 0;
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'salon_blind' && spec.memberId === 's1') {
            return finish({ status: 'completed', reportText: `SECRET_S1_${spec.runId}` });
          }
          if (spec.input?.phase === 'salon_blind' && spec.memberId === 's2') {
            s2Calls += 1;
            if (s2Calls === 1) return finish({ status: 'failed', reason: 's2_blind_boom' });
            return finish({ status: 'completed', reportText: 'PUBLIC_S2_Q2' });
          }
          finish({ status: 'completed', reportText: `合议完成${actionBlock({ action: 'complete' })}` });
        },
      })],
    });
    const started = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-b5a-sal-pf-${idx}`,
        template: 'salon',
        startMode: 'blind_parallel',
        salonEnd: 'unanimous',
        maxRuns: 8,
        brief: 'salon_blind partial_failure 默认重开盲审',
        projectPath: withTempDir(t, `ovsr-b5a-sal-pf-${idx}-`),
        members: [
          { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.assertIdle();
    const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'external' });
    assert.equal(w1.exit.reason, 'partial_failure');
    const q1Id = w1.currentQ;

    await h.resume({
      requestId: `req-b5a-sal-pf-go-${idx}`,
      caseId: w1.id,
      expectedRevision: w1.revision,
      ...(nextOpt ? { next: nextOpt } : {}),
      ...(idx === 1 ? { targetMembers: ['s1', 's2'] } : {}),
    });
    await h.assertIdle();
    const end = h.store.getCase(w1.id, { viewer: 'external' });
    assert.equal(end.exit.class, 'converged');
    assert.equal(end.exit.reason, 'salon_converged');
    assert.notEqual(end.currentQ, q1Id);
    const oldReply = end.posts.find((p) => p.kind === 'reply' && p.refPostId === q1Id);
    assertBlindPendingHidden(oldReply, ['SECRET_S1_'], 'salon 旧 Q1 答卷永久封存');
  }

  // 1B：盲审 consult partial_failure 默认 resume() 重开隔离盲审；in_flight 暂停后省略 next 与显式 continue 均抛 STALE_CONTROL 不烧段号
  const e2Gate = createGate();
  t.after(() => e2Gate.release());
  let e2Tries = 0;
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e1') return finish({ status: 'completed', reportText: `E1_${spec.runId}` });
        e2Tries += 1;
        if (e2Tries === 1) return finish({ status: 'failed', reason: 'e2_fail_q1' });
        e2Gate.enter();
        await e2Gate.hold();
        finish({ status: 'completed', reportText: 'E2_Q2_DONE' });
      },
    })],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-cblind-start',
      template: 'consult',
      independentReview: true,
      maxRuns: 8,
      brief: '盲审 consult partial_failure 与 in_flight 守卫',
      projectPath: withTempDir(t, 'ovsr-b5a-cblind-'),
      members: [
        { id: 'e1', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const cW1 = hC.store.getCase(sC.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cW1.exit.reason, 'partial_failure');
  const q1C = cW1.currentQ;

  await hC.resume({ requestId: 'req-b5a-cblind-retry', caseId: cW1.id, expectedRevision: cW1.revision });
  await e2Gate.entered;
  await waitFor(
    () => hC.store.getCase(cW1.id, { viewer: 'internal_gather' }).runs.some((r) => r.segment === 2 && r.memberId === 'e1' && r.status === 'completed'),
    { label: 'e1 completed Q2 while e2 in flight' },
  );
  const cMid = hC.store.getCase(cW1.id, { viewer: 'internal_gather' });
  assert.notEqual(cMid.currentQ, q1C);
  const pC = await hC.controlCase({
    input: { action: 'pause', requestId: 'req-b5a-cblind-pause', caseId: cW1.id, expectedRevision: cMid.revision },
  });
  const beforeBlock = hC.store.getCase(cW1.id, { viewer: 'internal_gather' });
  for (const [i, nextOpt] of [undefined, 'continue'].entries()) {
    await rejectsContractError(
      () => hC.resume({
        requestId: `req-b5a-cblind-inflight-${i}`,
        caseId: cW1.id,
        expectedRevision: pC.receipt.revision,
        ...(nextOpt ? { next: nextOpt } : {}),
      }),
      ERROR_CODES.STALE_CONTROL,
      { reason: 'blind_review_pending' },
    );
    const unchanged = hC.store.getCase(cW1.id, { viewer: 'internal_gather' });
    assert.equal(unchanged.segment, beforeBlock.segment, 'in_flight 拒绝不得递增 segment');
    assert.equal(unchanged.revision, beforeBlock.revision, 'in_flight 拒绝不得递增 revision');
    assert.equal(unchanged.remainingRuns, beforeBlock.remainingRuns, 'in_flight 拒绝不得扣减预算');
  }

  // 暂停期 e2 答齐 -> ready_to_publish -> 省略 next 放行发广播并收敛 consult_gathered
  e2Gate.release();
  await hC.assertIdle();
  await hC.resume({ requestId: 'req-b5a-cblind-ready', caseId: cW1.id, expectedRevision: pC.receipt.revision });
  await hC.assertIdle();
  const cEnd = hC.store.getCase(cW1.id, { viewer: 'external' });
  assert.equal(cEnd.exit.class, 'converged');
  assert.equal(cEnd.exit.reason, 'consult_gathered');
  assert.equal(cEnd.posts.some((p) => p.kind === 'broadcast' && p.refPostId === cEnd.currentQ), true);
  assert.equal(cEnd.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q1C), false);
});

test('2. P1-1：盲审 consult 发 B1 后二段非盲 continue 失败不误重开盲审；重审 budget_exhausted 补额再恢复与旧 blind_review_pending 兼容', async (t) => {
  // 2A：盲审 consult 发 B1 后二段非盲 continue 失败，默认恢复走非盲重试而非重开盲审
  let seg2E2Fail = true;
  const seenSeg3Blind = [];
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        const seg = hA.store.getRun(spec.runId, { viewer: 'internal_gather' }).segment;
        if (seg === 2 && spec.memberId === 'e2' && seg2E2Fail) {
          seg2E2Fail = false;
          return finish({ status: 'failed', reason: 'seg2_fail' });
        }
        if (seg === 3) {
          const trig = hA.store.posts.getPostById(
            hA.store.getRun(spec.runId, { viewer: 'internal_gather' }).triggerPostId,
            { viewer: 'internal_gather' },
          );
          seenSeg3Blind.push(trig?.payload?.independentReview === true);
        }
        finish({ status: 'completed', reportText: `${spec.memberId}-seg${seg}-ok` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-b1-cont-1',
      template: 'consult',
      independentReview: true,
      maxRuns: 8,
      brief: 'B1 后二段非盲 continue 失败不误重开盲审',
      projectPath: withTempDir(t, 'ovsr-b5a-b1-cont-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const wA1 = hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(wA1.exit.reason, 'consult_gathered');

  await hA.resume({
    requestId: 'req-b5a-b1-cont-2',
    caseId: wA1.id,
    expectedRevision: wA1.revision,
    next: 'continue',
    targetMembers: ['e1', 'e2'],
  });
  await hA.assertIdle();
  const wA2 = hA.store.getCase(wA1.id, { viewer: 'internal_gather' });
  assert.equal(wA2.exit.reason, 'partial_failure');

  await hA.resume({ requestId: 'req-b5a-b1-cont-3', caseId: wA1.id, expectedRevision: wA2.revision });
  await hA.assertIdle();
  assert.deepEqual(seenSeg3Blind, [false], 'B1 后二段非盲 continue 失败默认恢复绝不可误重开盲审');

  // 2B：普通 consult 显式开启盲写 Q 失败 -> 预算为 0 触发重审 budget_exhausted（revAnchor 携带 Q）-> 补额后默认恢复成功
  let blindTries = 0;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        const run = hB.store.getRun(spec.runId, { viewer: 'internal_gather' });
        const trig = hB.store.posts.getPostById(run.triggerPostId, { viewer: 'internal_gather' });
        if (trig?.payload?.independentReview === true && spec.memberId === 'e2') {
          blindTries += 1;
          if (blindTries === 1) return finish({ status: 'failed', reason: 'explicit_blind_fail' });
        }
        finish({ status: 'completed', reportText: `${spec.memberId} ok` });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-bud-1',
      template: 'consult',
      independentReview: false,
      maxRuns: 4,
      brief: '普通 consult 显式盲写遇 budget_exhausted 补额再恢复',
      projectPath: withTempDir(t, 'ovsr-b5a-bud-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const wB1 = hB.store.getCase(sB.receipt.caseId, { viewer: 'internal_gather' });
  await hB.resume({ requestId: 'req-b5a-bud-2', caseId: wB1.id, expectedRevision: wB1.revision, next: 'review' });
  await hB.assertIdle();
  const wB2 = hB.store.getCase(wB1.id, { viewer: 'internal_gather' });
  assert.equal(wB2.exit.reason, 'partial_failure');
  assert.equal(wB2.remainingRuns, 0);
  const failedQId = wB2.currentQ;

  // 不加额直接默认恢复 -> revAnchor 携带 failedQId 并停在 budget_exhausted
  await hB.resume({ requestId: 'req-b5a-bud-3', caseId: wB1.id, expectedRevision: wB2.revision });
  await hB.assertIdle();
  const wB3 = hB.store.getCase(wB1.id, { viewer: 'internal_gather' });
  assert.equal(wB3.exit.reason, 'budget_exhausted');
  assert.equal(wB3.exit.anchor.solicitPostId, failedQId, 'revAnchor 必须携带当前盲写 Q 锚点');

  // 补额默认恢复 -> 直接重开盲写 Q 成功收敛（不再误落 blind_review_pending）
  await hB.resume({ requestId: 'req-b5a-bud-4', caseId: wB1.id, expectedRevision: wB3.revision, extraRuns: 2 });
  await hB.assertIdle();
  const wB4 = hB.store.getCase(wB1.id, { viewer: 'internal_gather' });
  assert.equal(wB4.exit.class, 'converged');
  assert.equal(wB4.exit.reason, 'consult_gathered');
  assert.notEqual(wB4.currentQ, failedQId);
});

test('3. P1-2：非盲 consult ask_reply 失败（无兄弟/晚兄弟双时序、actionError 双广播、SAVEPOINT 锁冲突）与 pause 不跳过他席 hold', async (t) => {
  // 3A：参数化双时序（no_sibling vs late_sibling）+ ask_reply 常规失败与 actionError 双广播
  for (const mode of ['no_sibling_fail', 'late_sibling_fail', 'no_sibling_action_err']) {
    const e2Gate = createGate();
    t.after(() => e2Gate.release());
    const resumedMembers = [];
    let hRef = null;
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          const seg = hRef.store.getRun(spec.runId, { viewer: 'internal_gather' }).segment;
          if (seg === 2) {
            resumedMembers.push(spec.memberId);
            return finish({ status: 'completed', reportText: `${spec.memberId} seg2 done` });
          }
          if (spec.memberId === 'e3' && spec.input?.phase !== 'ask_reply') {
            return finish({ status: 'completed', reportText: 'e3 首轮完稿' });
          }
          if (spec.memberId === 'e2') {
            if (mode === 'late_sibling_fail') {
              e2Gate.enter();
              await e2Gate.hold();
            }
            return finish({ status: 'completed', reportText: 'e2 首轮完稿' });
          }
          if (spec.memberId === 'e1') {
            if (mode === 'late_sibling_fail') {
              await e2Gate.entered;
            } else {
              await waitFor(
                () => hRef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs.some(
                  (r) => r.memberId === 'e2' && r.status === 'completed',
                ),
                { label: `${mode}: e2 finished before e1 asks` },
              );
            }
            await waitFor(
              () => hRef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs.some(
                (r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed',
              ),
              { label: `${mode}: e3 initial finished` },
            );
            return finish({
              status: 'completed',
              reportText: `求助 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '请核对' })}`,
            });
          }
          // e3 ask_reply
          if (mode === 'no_sibling_action_err') {
            return finish({ status: 'completed', reportText: '畸形答复\n\n```ovsr-action\n{bad\n```' });
          }
          finish({ status: 'failed', reason: 'ask_reply_boom' });
        },
      })],
    });
    hRef = h;

    const s = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-b5a-p12-${mode}`,
        template: 'consult',
        independentReview: false,
        maxRuns: 8,
        brief: `p12-${mode}`,
        projectPath: withTempDir(t, `ovsr-b5a-p12-${mode}-`),
        members: [
          { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
          { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    if (mode === 'late_sibling_fail') {
      await waitFor(
        () => h.store.getCase(s.receipt.caseId, { viewer: 'internal_gather' }).runs.some(
          (r) => r.input?.phase === 'ask_reply' && r.status === 'failed',
        ),
        { label: 'late_sibling_fail: ask_reply failed while e2 running' },
      );
      e2Gate.release();
    }
    await h.assertIdle();

    const w1 = h.store.getCase(s.receipt.caseId, { viewer: 'internal_gather' });
    const q1 = w1.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
    const askPost = w1.posts.find((p) => p.kind === 'ask');
    const e1Run = w1.runs.find((r) => r.memberId === 'e1' && r.input?.phase === 'consult');
    const qBc = w1.posts.find((p) => p.kind === 'broadcast' && p.refPostId === q1.id);
    assert.ok(qBc, `${mode}: 必须统一写出原 consult Q 广播`);
    assert.equal(w1.exit.anchor.broadcastPostId, qBc.id, `${mode}: 最终退出锚点必须绑定原 Q 广播`);
    assert.equal(w1.exit.anchor.sourceRunId, e1Run.id, `${mode}: sourceRunId 必须指向原提问者 e1`);
    assert.deepEqual(w1.returnHolds, {}, `${mode}: 失败求助 hold 必须退清`);
    if (mode === 'no_sibling_action_err') {
      assert.equal(w1.exit.reason, 'invalid_action');
      assert.ok(w1.posts.some((p) => p.kind === 'broadcast' && p.refPostId === askPost.id && p.payload?.kind === 'ask_gather'), '单事务必须同时写出 ask_gather 与原 Q 广播');
    } else {
      assert.equal(w1.exit.reason, 'peer_ask_incomplete');
      // 默认 resume() 必须命中提问者 e1，绝不误派答疑者 e3
      await h.resume({ requestId: `req-b5a-p12-res-${mode}`, caseId: w1.id, expectedRevision: w1.revision });
      await h.assertIdle();
      assert.deepEqual(resumedMembers, ['e1'], `${mode}: 默认恢复必须派回原提问者 e1`);
    }
  }

  // 3B：真实 SQLite BUSY（memory_key_busy）SAVEPOINT 预留冲突（无活跃兄弟初次 ask_peer）-> 禁重复退款且统一原 Q 广播
  const spDir = withTempDir(t, 'ovsr-b5a-sp-');
  const { mutable: spWorkers } = makeMutableWorkersState([
    { id: 'custom-sp-hermes', adapter: 'hermes-acp', label: 'Hermes Proj', memoryScope: 'project' },
  ]);
  const holderEntered = createGate();
  const holderRelease = createGate();
  t.after(() => holderRelease.release());
  let hSpRef = null;
  let spSeg = 1;
  const hSp = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: spWorkers,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spSeg === 1 || spec.memberId === 'e3') {
            return finish({ status: 'completed', reportText: `${spec.memberId} seg${spSeg} ok` });
          }
          await waitFor(
            () => hSpRef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs.some(
              (r) => r.segment === 2 && r.memberId === 'e3' && r.status === 'completed',
            ),
            { label: 'e3 seg2 settled before e1 asks e2 (real BUSY savepoint)' },
          );
          finish({
            status: 'completed',
            reportText: `求助 e2${actionBlock({ action: 'ask_peer', to: ['e2'], question: '真实锁冲突' })}`,
          });
        },
      }),
      createFakeDriver({
        id: 'hermes-acp',
        onStart: async (spec, ctx, { finish }) => {
          if (spec.input?.brief === 'HOLD_PROJ_MEM_SP') {
            await ctx.beforeSend({});
            holderEntered.enter();
            await holderRelease.hold();
            return finish({ status: 'completed', reportText: 'holder done' });
          }
          await ctx.beforeSend({ memoryKey: `hermes-home:run-${spec.runId}` });
          finish({ status: 'completed', reportText: 'e2 blind ok' });
        },
      }),
    ],
  });
  hSpRef = hSp;
  const sSp = await hSp.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-sp-1',
      template: 'consult',
      independentReview: true,
      maxRuns: 8,
      brief: '真实 SQLite BUSY SAVEPOINT 回滚不重复退款并走原 Q 广播',
      projectPath: spDir,
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e2'] },
        { id: 'e2', profile: 'custom-sp-hermes', purpose: 'research', access: 'read', memoryScope: 'project' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hSp.assertIdle();
  const cSp1 = hSp.store.getCase(sSp.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cSp1.remainingRuns, 5);

  // 启动外部单发委托占用同目录 project 级 memory_key，使二段非盲 e1->e2 ask_peer 在 SAVEPOINT 内触发真实 SQLite BUSY
  await hSp.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-sp-holder',
      template: 'single',
      brief: 'HOLD_PROJ_MEM_SP',
      projectPath: spDir,
      members: [{ id: 'holder', profile: 'custom-sp-hermes', purpose: 'research', access: 'read', memoryScope: 'project' }],
    },
  });
  await holderEntered.entered;

  spSeg = 2;
  await hSp.resume({
    requestId: 'req-b5a-sp-2',
    caseId: cSp1.id,
    expectedRevision: cSp1.revision,
    next: 'continue',
    targetMembers: ['e1', 'e3'],
  });
  await waitFor(
    () => hSp.store.getCase(cSp1.id, { viewer: 'internal_gather' }).state === 'waiting',
    { label: 'consult settled waiting after real SQLite memory_key_busy SAVEPOINT rollback' },
  );
  const cSp = hSp.store.getCase(cSp1.id, { viewer: 'internal_gather' });
  const e1Seg2 = cSp.runs.find((r) => r.segment === 2 && r.memberId === 'e1');
  assert.equal(cSp.remainingRuns, 3, 'SAVEPOINT 已回滚初次 ask_peer 预留，严禁重复退款导致预算膨胀');
  assert.equal(cSp.exit.class, 'fault');
  assert.equal(cSp.exit.reason, 'memory_key_busy');
  assert.equal(cSp.exit.anchor.sourceRunId, e1Seg2.id);
  const qSp2 = cSp.posts.filter((p) => p.kind === 'solicit').at(-1);
  const bcSp2 = cSp.posts.find((p) => p.kind === 'broadcast' && p.refPostId === qSp2.id);
  assert.ok(bcSp2, '真实 BUSY SAVEPOINT 回滚后须走原 Q 仲裁广播');
  assert.equal(cSp.exit.anchor.broadcastPostId, bcSp2.id);
  assert.equal(cSp.posts.some((p) => p.kind === 'ask'), false, 'SAVEPOINT 回滚后不得残留孤儿 ask 帖');
  holderRelease.release();
  await hSp.assertIdle();

  // 3C：暂停场景（e2 仍在途并写入 anchor.sourceRunId，e1 已有答齐 returnHold）-> resume 不得误跳过 e1 的 returnHold
  const e2PauseGate = createGate();
  t.after(() => e2PauseGate.release());
  let e1Returned = false;
  let hPRef = null;
  const hP = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e3' && spec.input?.phase !== 'ask_reply') return finish({ status: 'completed', reportText: 'e3 ok' });
        if (spec.memberId === 'e2') {
          e2PauseGate.enter();
          await e2PauseGate.hold();
          return finish({ status: 'completed', reportText: 'e2 late ok' });
        }
        if (spec.memberId === 'e1' && spec.input?.phase !== 'ask_return') {
          await e2PauseGate.entered;
          await waitFor(
            () => hPRef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs.some(
              (r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed',
            ),
            { label: 'e3 done before e1 asks' },
          );
          return finish({
            status: 'completed',
            reportText: `问 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '暂停前答齐' })}`,
          });
        }
        if (spec.memberId === 'e3' && spec.input?.phase === 'ask_reply') {
          await e2PauseGate.hold();
          return finish({ status: 'completed', reportText: 'e3 暂停期答复' });
        }
        e1Returned = true;
        finish({ status: 'completed', reportText: 'e1 消费 hold 返航完成' });
      },
    })],
  });
  hPRef = hP;
  const sP = await hP.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-pause-hold',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: '暂停不误跳过他席 returnHold',
      projectPath: withTempDir(t, 'ovsr-b5a-pause-hold-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await waitFor(
    () => Object.keys(hP.store.getCase(sP.receipt.caseId, { viewer: 'internal_gather' }).returnHolds).length === 1,
    { label: 'e1 ask returnHold created' },
  );
  const midP = hP.store.getCase(sP.receipt.caseId, { viewer: 'internal_gather' });
  const pausedP = await hP.controlCase({
    input: { action: 'pause', requestId: 'req-b5a-pause-hold-p', caseId: midP.id, expectedRevision: midP.revision },
  });
  e2PauseGate.release();
  await hP.assertIdle();
  await hP.resume({ requestId: 'req-b5a-pause-hold-r', caseId: midP.id, expectedRevision: pausedP.receipt.revision });
  await hP.assertIdle();
  const endP = hP.store.getCase(midP.id, { viewer: 'internal_gather' });
  assert.equal(e1Returned, true, '暂停后恢复必须消费 e1 的 returnHold 而非被 e2 活跃席锚点跳过');
  assert.equal(endP.exit.reason, 'consult_gathered');
});

test('4. P1-3：顺序圆桌中途盲写 maxRounds 守卫与游标重置、ask_human->budget_exhausted、handover/未授权 ask_peer 重试与历史 Q0+Q2 共存', async (t) => {
  // 4A：ask_human -> budget_exhausted -> 补额 resume 原席 s1 重试（不跳 s2）
  const seqA = [];
  let s1Asked = false;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        seqA.push(`${spec.memberId}@r${spec.input?.turnContext?.round}`);
        if (spec.memberId === 's1' && !s1Asked) {
          s1Asked = true;
          return finish({ status: 'completed', reportText: `请确认${actionBlock({ action: 'ask_human', question: '方向?' })}` });
        }
        finish({ status: 'completed', reportText: `完成${actionBlock({ action: 'complete' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-b5a-sal-ah-1', template: 'salon', startMode: 'sequential', salonEnd: 'explicit',
      maxRounds: 2, maxRuns: 1, brief: 'ask_human 后预算耗尽原席重试', projectPath: withTempDir(t, 'ovsr-b5a-sal-ah-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const wA1 = hA.store.getCase(sA.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(wA1.exit.reason, 'ask_human');
  await hA.resume({ requestId: 'req-b5a-sal-ah-2', caseId: wA1.id, expectedRevision: wA1.revision, message: '按方向A' });
  await hA.assertIdle();
  const wA2 = hA.store.getCase(wA1.id, { viewer: 'internal_gather' });
  assert.equal(wA2.exit.reason, 'budget_exhausted');
  await hA.resume({ requestId: 'req-b5a-sal-ah-3', caseId: wA1.id, expectedRevision: wA2.revision, extraRuns: 1, message: '补额按方向A' });
  await hA.assertIdle();
  assert.deepEqual(seqA, ['s1@r1', 's1@r1'], 'ask_human 遇 budget_exhausted 补额后必须重试原席 s1 而非跳过到 s2');

  // 4B：handover 失败（预算不足）与未授权 ask_peer 均按 turnSettled=false 原席重试
  for (const kind of ['handover_fail', 'unauth_ask']) {
    const seq = [];
    let first = true;
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          seq.push(`${spec.memberId}@r${spec.input?.turnContext?.round}`);
          if (spec.memberId === 's1' && first) {
            first = false;
            return finish({
              status: 'completed',
              reportText: kind === 'handover_fail'
                ? `交棒${actionBlock({ action: 'handover', to: 's2', nextStep: '接手' })}`
                : `越权问${actionBlock({ action: 'ask_peer', to: ['s2'], question: '未授权' })}`,
            });
          }
          finish({ status: 'completed', reportText: `收口${actionBlock({ action: 'complete' })}` });
        },
      })],
    });
    const st = await h.startCase({
      input: {
        action: 'start', requestId: `req-b5a-sal-${kind}`, template: 'salon', startMode: 'sequential', salonEnd: 'explicit',
        maxRounds: 2, maxRuns: kind === 'handover_fail' ? 1 : 4, brief: kind, projectPath: withTempDir(t, `ovsr-b5a-sal-${kind}-`),
        members: [
          {
            id: 's1',
            role: 'peer',
            profile: 'worker',
            purpose: 'research',
            access: 'read',
            ...(kind === 'handover_fail' ? { canHandover: ['s2'] } : { canAsk: [] }),
          },
          { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.assertIdle();
    const w = h.store.getCase(st.receipt.caseId, { viewer: 'internal_gather' });
    await h.resume({
      requestId: `req-b5a-sal-${kind}-go`,
      caseId: w.id,
      expectedRevision: w.revision,
      ...(kind === 'handover_fail' ? { extraRuns: 1 } : { next: 'continue' }),
    });
    await h.assertIdle();
    assert.deepEqual(seq, ['s1@r1', 's1@r1'], `${kind}: 必须原席 s1 重试`);
  }

  // 4C：历史封存失败盲写 Q0 + 新公开盲写 Q2（ask_human）共存 -> 不被 Q0 污染，continue 重置游标至 s1@r2 且超 maxRounds 拦截
  const seqC = [];
  let blindRound = 0;
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_blind') {
          if (spec.memberId === 's1') return finish({ status: 'completed', reportText: `B_S1_${blindRound}` });
          blindRound += 1;
          if (blindRound === 1) return finish({ status: 'failed', reason: 'q0_s2_fail' });
          return finish({ status: 'completed', reportText: `盲写提问${actionBlock({ action: 'ask_human', question: '公开后选谁?' })}` });
        }
        seqC.push(`${spec.memberId}@r${spec.input?.turnContext?.round}:s${spec.input?.seatIndex}`);
        finish({ status: 'completed', reportText: `收口${actionBlock({ action: 'complete' })}` });
      },
    })],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start', requestId: 'req-b5a-sal-q0q2', template: 'salon', startMode: 'blind_parallel', salonEnd: 'explicit',
      maxRounds: 2, maxRuns: 8, brief: 'Q0 封存 + Q2 公开后进入 r2', projectPath: withTempDir(t, 'ovsr-b5a-sal-q0q2-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const wC1 = hC.store.getCase(sC.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(wC1.exit.reason, 'partial_failure');
  const q0Id = wC1.currentQ;

  // 默认恢复重开 Q2，Q2 齐卷写出广播并停在 ask_human
  await hC.resume({ requestId: 'req-b5a-sal-q0q2-2', caseId: wC1.id, expectedRevision: wC1.revision });
  await hC.assertIdle();
  const wC2 = hC.store.getCase(wC1.id, { viewer: 'internal_gather' });
  assert.equal(wC2.exit.reason, 'ask_human');
  assert.notEqual(wC2.currentQ, q0Id);
  assert.equal(wC2.blockingBlind.state, 'failed_incomplete', '历史 Q0 仍保持封存态');

  // Q2 已公开，显式 continue 不受 Q0 污染，直接进入 s1@r2 并收敛
  await hC.resume({ requestId: 'req-b5a-sal-q0q2-3', caseId: wC1.id, expectedRevision: wC2.revision, next: 'continue', message: '继续公开讨论' });
  await hC.assertIdle();
  assert.deepEqual(seqC, ['s1@r2:s0']);
  assert.equal(hC.store.getCase(wC1.id).exit.reason, 'salon_completed');

  // 4D：顺序圆桌 maxRounds=1 完轮后中途盲写发布广播，显式 continue 超轮次上限直接在控制事务抛 max_rounds_reached 不烧段号
  const hD = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_blind' && spec.memberId === 's1') {
          return finish({ status: 'completed', reportText: `中途盲写提问${actionBlock({ action: 'ask_human', question: '超限测试?' })}` });
        }
        finish({ status: 'completed', reportText: `${spec.memberId} 发言` });
      },
    })],
  });
  const sD = await hD.startCase({
    input: {
      action: 'start', requestId: 'req-b5a-sal-mid-max1', template: 'salon', startMode: 'sequential', salonEnd: 'explicit',
      maxRounds: 1, maxRuns: 8, brief: '顺序圆桌中途盲写 maxRounds 守卫', projectPath: withTempDir(t, 'ovsr-b5a-sal-mid-max1-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hD.assertIdle();
  const wD1 = hD.store.getCase(sD.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(wD1.exit.reason, 'max_rounds_reached');
  await hD.resume({ requestId: 'req-b5a-sal-mid-rev', caseId: wD1.id, expectedRevision: wD1.revision, next: 'review' });
  await hD.assertIdle();
  const wD2 = hD.store.getCase(wD1.id, { viewer: 'internal_gather' });
  assert.equal(wD2.exit.reason, 'ask_human');
  await rejectsContractError(
    () => hD.resume({ requestId: 'req-b5a-sal-mid-over', caseId: wD1.id, expectedRevision: wD2.revision, next: 'continue' }),
    ERROR_CODES.INVALID_INPUT,
    { reason: 'max_rounds_reached' },
  );
  assert.equal(hD.store.getCase(wD1.id).segment, wD2.segment, '超 maxRounds 拒收不得递增 segment');
});
