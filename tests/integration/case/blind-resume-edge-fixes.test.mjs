// Batch 5A 盲审返工专项回归测试：盲写后首次公开轮预留失败补额不复用旧轮投票、ready_to_publish 圆桌单席约束、原 Q 缺卷禁误绑 ask_gather、自定义 pause reason 不遮蔽盲写三态。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { CASE_CONTEXT_BUILDER, actionBlock, makeMutableWorkersState } from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

test('1. 盲写公开后首次公开轮预留遇 budget_exhausted，补额恢复必须从 s1@r2 空票开始（禁复用 r1 投票误收敛）', async (t) => {
  const seenTurns = [];
  let s2R1Asked = false;
  let blindAsked = false;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_blind') {
          if (spec.memberId === 's1' && !blindAsked) {
            blindAsked = true;
            return finish({ status: 'completed', reportText: `盲写提问${actionBlock({ action: 'ask_human', question: '确认方向?' })}` });
          }
          return finish({ status: 'completed', reportText: `盲写 ${spec.memberId}` });
        }
        seenTurns.push({
          memberId: spec.memberId,
          round: spec.input?.turnContext?.round,
          seatIndex: spec.input?.seatIndex,
          unanimous: [...(spec.input?.unanimousMembers || [])],
        });
        if (spec.input?.turnContext?.round === 1 && spec.memberId === 's1') {
          return finish({ status: 'completed', reportText: `r1 同意${actionBlock({ action: 'complete' })}` });
        }
        if (spec.input?.turnContext?.round === 1 && spec.memberId === 's2' && !s2R1Asked) {
          s2R1Asked = true;
          return finish({ status: 'completed', reportText: `r1 提问${actionBlock({ action: 'ask_human', question: '先盲写?' })}` });
        }
        finish({ status: 'completed', reportText: `同意${actionBlock({ action: 'complete' })}` });
      },
    })],
  });

  // maxRuns=4：r1 s1(1) + r1 s2(1) + 中途盲写 s1/s2(2) = 4，公开后剩余 0
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-f1-start',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 3,
      maxRuns: 4,
      brief: '盲写后首次公开轮预留失败补额不复用旧轮投票',
      projectPath: withTempDir(t, 'ovsr-b5a-f1-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'ask_human');

  // 中途盲写消耗剩余 2 份预算并公开广播 B2（停在 ask_human，remainingRuns=0）
  await h.resume({ requestId: 'req-b5a-f1-blind', caseId: w1.id, expectedRevision: w1.revision, next: 'review' });
  await h.assertIdle();
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w2.exit.reason, 'ask_human');
  assert.equal(w2.remainingRuns, 0);
  const blindBcId = w2.exit.anchor.broadcastPostId;
  assert.ok(blindBcId);

  // 不补额显式 continue -> 预留首个公开轮失败停 budget_exhausted，须保留 stage='salon_blind' + broadcastPostId
  await h.resume({ requestId: 'req-b5a-f1-nobudget', caseId: w1.id, expectedRevision: w2.revision, next: 'continue' });
  await h.assertIdle();
  const w3 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w3.exit.reason, 'budget_exhausted');
  assert.equal(w3.exit.anchor.stage, 'salon_blind', '首个公开轮预留失败须保留 salon_blind 阶段依据');
  assert.equal(w3.exit.anchor.broadcastPostId, blindBcId);

  // 补额 1 份默认恢复 -> 必须派出 s1@r2（seatIndex=0, unanimous=[]），绝不得派出 s2@r1 复用 ['s1'] 误收敛
  await h.resume({ requestId: 'req-b5a-f1-add1', caseId: w1.id, expectedRevision: w3.revision, extraRuns: 1 });
  await h.assertIdle();
  const w4 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  const postBlindTurn = seenTurns.at(-1);
  assert.deepEqual(postBlindTurn, { memberId: 's1', round: 2, seatIndex: 0, unanimous: [] });
  assert.equal(w4.exit.reason, 'budget_exhausted', '仅 s1@r2 投同意票时严禁误报 salon_converged');
});

test('2. salon ready_to_publish 定向恢复多目标 Fail-Closed 守住单席约束（不烧段号不双发），单目标放行', async (t) => {
  const s2Gate = createGate();
  t.after(() => s2Gate.release());
  const launchedTurns = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_blind' && spec.memberId === 's2') {
          s2Gate.enter();
          await s2Gate.hold();
          return finish({ status: 'completed', reportText: 's2 blind done' });
        }
        if (spec.input?.phase === 'salon_turn') {
          launchedTurns.push(`${spec.memberId}@r${spec.input?.turnContext?.round}:s${spec.input?.seatIndex}`);
          return finish({ status: 'completed', reportText: `收口${actionBlock({ action: 'complete' })}` });
        }
        finish({ status: 'completed', reportText: 's1 blind done' });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-f2-start',
      template: 'salon',
      startMode: 'blind_parallel',
      salonEnd: 'explicit',
      maxRounds: 3,
      maxRuns: 8,
      brief: 'ready_to_publish 圆桌单席约束',
      projectPath: withTempDir(t, 'ovsr-b5a-f2-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await s2Gate.entered;
  await waitFor(
    () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' }).runs.some(
      (r) => r.memberId === 's1' && r.status === 'completed',
    ),
    { label: 's1 blind done before pause' },
  );
  const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const paused = await h.controlCase({
    input: { action: 'pause', requestId: 'req-b5a-f2-pause', caseId: mid.id, expectedRevision: mid.revision },
  });
  s2Gate.release();
  await h.assertIdle();
  const ready = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.equal(ready.blockingBlind.state, 'ready_to_publish');

  for (const [idx, nextOpt] of [undefined, 'continue'].entries()) {
    await rejectsContractError(
      () => h.resume({
        requestId: `req-b5a-f2-multi-${idx}`,
        caseId: mid.id,
        expectedRevision: paused.receipt.revision,
        ...(nextOpt ? { next: nextOpt } : {}),
        targetMembers: ['s2', 's1'],
      }),
      ERROR_CODES.INVALID_INPUT,
      { reason: 'salon_single_target_only' },
    );
    const unchanged = h.store.getCase(mid.id, { viewer: 'internal_gather' });
    assert.equal(unchanged.segment, ready.segment);
    assert.equal(unchanged.revision, ready.revision);
  }
  assert.deepEqual(launchedTurns, []);

  // 单目标 s2 放行发布广播并仅派出 s2@r2:s1
  await h.resume({
    requestId: 'req-b5a-f2-single',
    caseId: mid.id,
    expectedRevision: paused.receipt.revision,
    targetMembers: ['s2'],
  });
  await h.assertIdle();
  assert.deepEqual(launchedTurns, ['s2@r2:s1']);
  assert.equal(h.store.getCase(mid.id).exit.reason, 'salon_completed');
});

test('3. 原 consult Q 缺卷时（双时序参数化），ask_gather 广播严禁错绑为原 Q 退出锚点 broadcastPostId', async (t) => {
  for (const order of ['e2_fails_first', 'e2_fails_last']) {
    const e2Gate = createGate();
    t.after(() => e2Gate.release());
    let hRef = null;
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'e3' && spec.input?.phase !== 'ask_reply') {
            return finish({ status: 'completed', reportText: 'e3 首轮完稿' });
          }
          if (spec.memberId === 'e2') {
            if (order === 'e2_fails_last') {
              e2Gate.enter();
              await e2Gate.hold();
            }
            return finish({ status: 'failed', reason: 'e2_missing_boom' });
          }
          if (spec.memberId === 'e1') {
            if (order === 'e2_fails_first') {
              await waitFor(
                () => hRef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs.some(
                  (r) => r.memberId === 'e2' && r.status === 'failed',
                ),
                { label: `${order}: e2 failed first` },
              );
            } else {
              await e2Gate.entered;
            }
            await waitFor(
              () => hRef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs.some(
                (r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed',
              ),
              { label: `${order}: e3 settled` },
            );
            return finish({
              status: 'completed',
              reportText: `求助 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '核对' })}`,
            });
          }
          // e3 ask_reply 产出畸形块触发 ask_gather 广播
          finish({ status: 'completed', reportText: '畸形答复\n\n```ovsr-action\n{bad\n```' });
        },
      })],
    });
    hRef = h;

    const started = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-b5a-f3-${order}`,
        template: 'consult',
        independentReview: false,
        maxRuns: 8,
        brief: `原 Q 缺卷禁误绑 ask_gather (${order})`,
        projectPath: withTempDir(t, `ovsr-b5a-f3-${order}-`),
        members: [
          { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
          { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    if (order === 'e2_fails_last') {
      await waitFor(
        () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' }).posts.some(
          (p) => p.kind === 'broadcast' && p.payload?.kind === 'ask_gather',
        ),
        { label: 'ask_gather written while e2 still running' },
      );
      e2Gate.release();
    }
    await h.assertIdle();

    const end = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
    const q1 = end.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
    const askPost = end.posts.find((p) => p.kind === 'ask');
    assert.ok(end.posts.some((p) => p.kind === 'broadcast' && p.refPostId === askPost.id && p.payload?.kind === 'ask_gather'));
    assert.equal(end.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q1.id), false, `${order}: 原 Q 缺卷不得有原 Q 广播`);
    assert.equal(end.exit.anchor.solicitPostId, q1.id);
    assert.equal(end.exit.anchor.broadcastPostId, undefined, `${order}: 严禁将 ask_gather 广播错绑到原 Q 退出锚点`);
  }
});

test('4. 盲写期间 pause(reason=ask_human) 不遮蔽盲写三态：in_flight 抛 blind_review_pending，ready_to_publish 省略 next 放行发布', async (t) => {
  const s2Gate = createGate();
  t.after(() => s2Gate.release());
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_blind' && spec.memberId === 's2') {
          s2Gate.enter();
          await s2Gate.hold();
          return finish({ status: 'completed', reportText: 's2 blind ok' });
        }
        if (spec.input?.phase === 'salon_turn') {
          return finish({ status: 'completed', reportText: `收口${actionBlock({ action: 'complete' })}` });
        }
        finish({ status: 'completed', reportText: 's1 blind ok' });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-f4-start',
      template: 'salon',
      startMode: 'blind_parallel',
      salonEnd: 'explicit',
      maxRounds: 3,
      maxRuns: 8,
      brief: '自定义 pause(reason=ask_human) 不遮蔽盲写三态',
      projectPath: withTempDir(t, 'ovsr-b5a-f4-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await s2Gate.entered;
  await waitFor(
    () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' }).runs.some(
      (r) => r.memberId === 's1' && r.status === 'completed',
    ),
    { label: 's1 blind done before custom pause' },
  );
  const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const paused = await h.controlCase({
    input: {
      action: 'pause',
      requestId: 'req-b5a-f4-pause',
      caseId: mid.id,
      expectedRevision: mid.revision,
      reason: 'ask_human',
    },
  });

  // in_flight + 省略 next -> 必须报 STALE_CONTROL/blind_review_pending，绝不得误报 INVALID_INPUT/ruling_direction_required
  await rejectsContractError(
    () => h.resume({ requestId: 'req-b5a-f4-inflight', caseId: mid.id, expectedRevision: paused.receipt.revision }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'blind_review_pending' },
  );

  // s2 暂停期答齐 -> ready_to_publish + 省略 next -> 放行发布广播并完成公开轮收敛
  s2Gate.release();
  await h.assertIdle();
  await h.resume({ requestId: 'req-b5a-f4-ready', caseId: mid.id, expectedRevision: paused.receipt.revision });
  await h.assertIdle();
  const end = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.equal(end.exit.class, 'converged');
  assert.equal(end.exit.reason, 'salon_completed');
});

test('5. P3-2：二次返航消费 hold 清除历史 peerActionFailure，二试 preStartBlocked 诚实报新错不误报首次历史失败码', async (t) => {
  const { base, mutable } = makeMutableWorkersState([
    { id: 'custom-p32-e1', adapter: 'agy-acp', label: 'E1 P32' },
  ]);
  let driverAvailable = true;
  let hRef = null;
  let retSuccessCalls = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: mutable,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      probe: async () =>
        driverAvailable
          ? { available: true }
          : { available: false, reason: 'executable_not_found', message: '二试驱动不可用' },
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e3' && spec.input?.phase !== 'ask_reply') {
          return finish({ status: 'completed', reportText: 'e3 首轮完稿' });
        }
        if (spec.memberId === 'e2') {
          return finish({ status: 'completed', reportText: 'e2 首轮完稿' });
        }
        if (spec.memberId === 'e1' && spec.input?.phase !== 'ask_return') {
          await waitFor(
            () => {
              const runs = hRef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs;
              return runs.some((r) => r.memberId === 'e2' && r.status === 'completed') &&
                runs.some((r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed');
            },
            { label: 'e2 and e3 settled before e1 asks' },
          );
          return finish({
            status: 'completed',
            reportText: `求助 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '核对二次返航' })}`,
          });
        }
        if (spec.memberId === 'e3' && spec.input?.phase === 'ask_reply') {
          delete mutable.byId['custom-p32-e1'];
          mutable.workers = mutable.workers.filter((w) => w.id !== 'custom-p32-e1');
          return finish({ status: 'completed', reportText: 'e3 专项答复' });
        }
        retSuccessCalls += 1;
        finish({ status: 'completed', reportText: 'e1 三试返航成功' });
      },
    })],
  });
  hRef = h;

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-p32-1',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: '二次返航清除过时 peerActionFailure',
      projectPath: withTempDir(t, 'ovsr-b5a-p32-'),
      members: [
        { id: 'e1', profile: 'custom-p32-e1', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'worker_preset_missing');

  mutable.byId['custom-p32-e1'] = base.byId['custom-p32-e1'];
  mutable.workers = [...base.workers];
  driverAvailable = false;
  await h.resume({ requestId: 'req-b5a-p32-2', caseId: w1.id, expectedRevision: w1.revision });
  await h.assertIdle();

  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  const e1OrigRun = w2.runs.find((r) => r.memberId === 'e1' && r.input?.phase === 'consult');
  assert.equal(e1OrigRun.result?.peerActionFailure, undefined, '消费 returnHold 时须同事务清除历史 peerActionFailure');
  assert.equal(w2.exit.reason, 'executable_not_found', '二试 preStartBlocked 必须诚实报真实新错，严禁误报首次 worker_preset_missing');

  driverAvailable = true;
  await h.resume({ requestId: 'req-b5a-p32-3', caseId: w1.id, expectedRevision: w2.revision });
  await h.assertIdle();
  const w3 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(retSuccessCalls, 1);
  assert.equal(w3.exit.class, 'converged');
  assert.equal(w3.exit.reason, 'consult_gathered');
});

test('6. 盲写公开停在 max_rounds_reached 后再 pause，resume 仍按账本广播事实拒收（禁绕过上限并继承旧票误收敛）', async (t) => {
  let s2Asked = false;
  const postBlindTurns = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_blind') {
          return finish({ status: 'completed', reportText: `盲写 ${spec.memberId}` });
        }
        if (spec.input?.turnContext?.round === 1 && spec.memberId === 's1') {
          return finish({ status: 'completed', reportText: `同意${actionBlock({ action: 'complete' })}` });
        }
        if (spec.input?.turnContext?.round === 1 && spec.memberId === 's2' && !s2Asked) {
          s2Asked = true;
          return finish({ status: 'completed', reportText: `提问${actionBlock({ action: 'ask_human', question: '盲写?' })}` });
        }
        postBlindTurns.push(`${spec.memberId}@r${spec.input?.turnContext?.round}`);
        finish({ status: 'completed', reportText: `同意${actionBlock({ action: 'complete' })}` });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-f6-start',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 1,
      maxRuns: 8,
      brief: '盲写后 pause 不得绕过 maxRounds',
      projectPath: withTempDir(t, 'ovsr-b5a-f6-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'ask_human');

  await h.resume({ requestId: 'req-b5a-f6-blind', caseId: w1.id, expectedRevision: w1.revision, next: 'review' });
  await h.assertIdle();
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w2.exit.reason, 'max_rounds_reached');

  // 合法 pause 抹掉退出锚点中的 broadcastPostId 后，continue 与省略 next 均须依然拦截 max_rounds_reached
  const paused = await h.controlCase({
    input: { action: 'pause', requestId: 'req-b5a-f6-pause', caseId: w1.id, expectedRevision: w2.revision },
  });
  for (const [idx, nextOpt] of ['continue', undefined].entries()) {
    await rejectsContractError(
      () => h.resume({
        requestId: `req-b5a-f6-resume-${idx}`,
        caseId: w1.id,
        expectedRevision: paused.receipt.revision,
        ...(nextOpt ? { next: nextOpt } : {}),
      }),
      ERROR_CODES.INVALID_INPUT,
      { reason: 'max_rounds_reached' },
    );
  }
  assert.deepEqual(postBlindTurns, []);
});

test('7. 旧段求助退款并推进至 s2 遇 session_key_busy 后，迟到答复（完成/失败）均不得逆转席位回 s1', async (t) => {
  for (const lateOutcome of ['completed', 'failed']) {
    const askGate = createGate();
    t.after(() => { askGate.release(); });
    let s1Asked = false;
    const salonTurns = [];

    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStop: () => {},
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'ask_reply') {
            askGate.enter();
            await askGate.hold();
            if (lateOutcome === 'failed') {
              return finish({ status: 'failed', reason: 'late_ask_boom' });
            }
            return finish({ status: 'completed', reportText: '迟到答复' });
          }
          salonTurns.push(`${spec.memberId}@r${spec.input?.turnContext?.round}`);
          if (spec.memberId === 's1' && !s1Asked) {
            s1Asked = true;
            return finish({
              status: 'completed',
              reportText: `求助 s2${actionBlock({ action: 'ask_peer', to: ['s2'], question: '确认细节' })}`,
            });
          }
          finish({ status: 'completed', reportText: `收口${actionBlock({ action: 'complete' })}` });
        },
      })],
    });

    const projectPath = withTempDir(t, `ovsr-b5a-f7-${lateOutcome}-`);
    const started = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-b5a-f7-start-${lateOutcome}`,
        template: 'salon',
        startMode: 'sequential',
        salonEnd: 'explicit',
        maxRounds: 1,
        maxRuns: 3,
        brief: `旧段退款后迟到答复与中途失败盲审均不逆转席位 (${lateOutcome})`,
        projectPath,
        members: [
          { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['s2'] },
          { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read', sessionKey: `s2-key-${lateOutcome}` },
        ],
      },
    });
    await askGate.entered;

    // 答疑在途时暂停并立即切段恢复：旧段未答齐 hold 退款（剩余预算回升至 1），推进 s2 但遇 session_key_busy
    const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
    const paused = await h.controlCase({
      input: { action: 'pause', requestId: `req-b5a-f7-pause-${lateOutcome}`, caseId: mid.id, expectedRevision: mid.revision },
    });
    await h.resume({ requestId: `req-b5a-f7-r1-${lateOutcome}`, caseId: mid.id, expectedRevision: paused.receipt.revision });
    await waitFor(
      () => h.store.getCase(mid.id, { viewer: 'internal_gather' }).state === 'waiting',
      { label: `${lateOutcome}: salon waiting on s2 session_key_busy` },
    );
    const busyWait = h.store.getCase(mid.id, { viewer: 'internal_gather' });
    assert.equal(busyWait.exit.reason, 'session_key_busy');
    assert.deepEqual(busyWait.returnHolds, {});

    // 迟到答复返回前插入一次预留失败的双席 review（剩余预算仅 1 -> budget_exhausted，未建新 Run），严禁遮蔽已推进至 s2 的事实
    await h.resume({ requestId: `req-b5a-f7-rev-${lateOutcome}`, caseId: mid.id, expectedRevision: busyWait.revision, next: 'review' });
    await waitFor(
      () => h.store.getCase(mid.id, { viewer: 'internal_gather' }).state === 'waiting',
      { label: `${lateOutcome}: blind review failed on budget_exhausted` },
    );
    assert.equal(h.store.getCase(mid.id, { viewer: 'internal_gather' }).exit.reason, 'budget_exhausted');

    // 放行旧段迟到答复：显式再指 s1 必拦 max_rounds_reached，默认恢复必继续派 s2（绝不逆转回 s1）
    askGate.release();
    await h.assertIdle();
    const afterLate = h.store.getCase(mid.id, { viewer: 'internal_gather' });
    await rejectsContractError(
      () => h.resume({ requestId: `req-b5a-f7-s1-${lateOutcome}`, caseId: mid.id, expectedRevision: afterLate.revision, targetMembers: ['s1'] }),
      ERROR_CODES.INVALID_INPUT,
      { reason: 'max_rounds_reached' },
    );
    await h.resume({ requestId: `req-b5a-f7-r2-${lateOutcome}`, caseId: mid.id, expectedRevision: afterLate.revision });
    await h.assertIdle();
    assert.deepEqual(salonTurns, ['s1@r1', 's2@r1'], `${lateOutcome}: 迟到答复后必须继续派出 s2`);
  }
});

test('8. consult 双向切换盲写属性后，ask_human 裁决与人工答复严格依据当前 Q 真实盲写属性', async (t) => {
  // 8A：普通非盲 consult 显式开启盲写 Q_blind 齐卷含 ask_human -> 省略 next 必须抛 ruling_direction_required
  let openPhase = 0;
  const hOpen = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (openPhase === 1 && spec.memberId === 'e1') {
          return finish({ status: 'completed', reportText: `盲写提问${actionBlock({ action: 'ask_human', question: '裁决?' })}` });
        }
        finish({ status: 'completed', reportText: `${spec.memberId} ok` });
      },
    })],
  });
  const sOpen = await hOpen.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-f8a-start',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: '非盲 consult 显式开启盲写含 ask_human',
      projectPath: withTempDir(t, 'ovsr-b5a-f8a-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hOpen.assertIdle();
  openPhase = 1;
  const wOpen1 = hOpen.store.getCase(sOpen.receipt.caseId, { viewer: 'internal_gather' });
  await hOpen.resume({ requestId: 'req-b5a-f8a-review', caseId: wOpen1.id, expectedRevision: wOpen1.revision, next: 'review' });
  await hOpen.assertIdle();
  const wOpen2 = hOpen.store.getCase(wOpen1.id, { viewer: 'internal_gather' });
  assert.equal(wOpen2.exit.reason, 'ask_human');
  await rejectsContractError(
    () => hOpen.resume({ requestId: 'req-b5a-f8a-auto', caseId: wOpen1.id, expectedRevision: wOpen2.revision }),
    ERROR_CODES.INVALID_INPUT,
    { reason: 'ruling_direction_required' },
  );

  // 8B：初始盲审 consult 发布后，非盲定向续跑 e2 提 ask_human -> 省略 next 与显式 continue 均答复 e2（禁拒绝或错派 e1）
  const answeredTargets = [];
  let e2AskCount = 0;
  const hBlind = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'continue') {
          answeredTargets.push(spec.memberId);
          if (spec.memberId === 'e2' && e2AskCount < 2) {
            e2AskCount += 1;
            return finish({ status: 'completed', reportText: `续跑提问#${e2AskCount}${actionBlock({ action: 'ask_human', question: `问题${e2AskCount}` })}` });
          }
        }
        finish({ status: 'completed', reportText: `${spec.memberId} 完成` });
      },
    })],
  });
  const sBlind = await hBlind.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-f8b-start',
      template: 'consult',
      independentReview: true,
      maxRuns: 8,
      brief: '盲审 consult 后非盲续跑 e2 提 ask_human',
      projectPath: withTempDir(t, 'ovsr-b5a-f8b-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hBlind.assertIdle();
  const wB1 = hBlind.store.getCase(sBlind.receipt.caseId, { viewer: 'internal_gather' });
  await hBlind.resume({
    requestId: 'req-b5a-f8b-cont-e2',
    caseId: wB1.id,
    expectedRevision: wB1.revision,
    next: 'continue',
    targetMembers: ['e2'],
  });
  await hBlind.assertIdle();
  const wB2 = hBlind.store.getCase(wB1.id, { viewer: 'internal_gather' });
  assert.equal(wB2.exit.reason, 'ask_human');
  assert.deepEqual(wB2.exit.suggestedActions, ['resume', 'close']);

  // 省略 next -> 自动 answer_human 派给 e2（e2 第二次提问）
  await hBlind.resume({ requestId: 'req-b5a-f8b-ans1', caseId: wB1.id, expectedRevision: wB2.revision, message: '答复1' });
  await hBlind.assertIdle();
  const wB3 = hBlind.store.getCase(wB1.id, { viewer: 'internal_gather' });
  assert.equal(wB3.exit.reason, 'ask_human');

  // 显式 next:'continue'（省略 targetMembers）-> 同样答复 e2，严禁错派 e1
  await hBlind.resume({
    requestId: 'req-b5a-f8b-ans2',
    caseId: wB1.id,
    expectedRevision: wB3.revision,
    next: 'continue',
    message: '答复2',
  });
  await hBlind.assertIdle();
  assert.deepEqual(answeredTargets, ['e2', 'e2', 'e2']);
});

test('9. 盲写期间 pause(reason=no_gather_broadcast) 不遮蔽盲写三态：in_flight 报 blind_review_pending，ready_to_publish 放行发布', async (t) => {
  const s2Gate = createGate();
  t.after(() => s2Gate.release());
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStop: () => {},
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_blind' && spec.memberId === 's2') {
          s2Gate.enter();
          await s2Gate.hold();
          return finish({ status: 'completed', reportText: 's2 blind done' });
        }
        if (spec.input?.phase === 'salon_turn') {
          return finish({ status: 'completed', reportText: `收口${actionBlock({ action: 'complete' })}` });
        }
        finish({ status: 'completed', reportText: 's1 blind done' });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-b5a-f9-start',
      template: 'salon',
      startMode: 'blind_parallel',
      salonEnd: 'explicit',
      maxRounds: 3,
      maxRuns: 8,
      brief: '自定义 pause(reason=no_gather_broadcast) 不遮蔽盲写三态',
      projectPath: withTempDir(t, 'ovsr-b5a-f9-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await s2Gate.entered;
  await waitFor(
    () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' }).runs.some(
      (r) => r.memberId === 's1' && r.status === 'completed',
    ),
    { label: 's1 blind done before pause(no_gather_broadcast)' },
  );
  const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const paused = await h.controlCase({
    input: {
      action: 'pause',
      requestId: 'req-b5a-f9-pause',
      caseId: mid.id,
      expectedRevision: mid.revision,
      reason: 'no_gather_broadcast',
    },
  });

  await rejectsContractError(
    () => h.resume({ requestId: 'req-b5a-f9-inflight', caseId: mid.id, expectedRevision: paused.receipt.revision }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'blind_review_pending' },
  );

  s2Gate.release();
  await h.assertIdle();
  await h.resume({ requestId: 'req-b5a-f9-ready', caseId: mid.id, expectedRevision: paused.receipt.revision });
  await h.assertIdle();
  const end = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.equal(end.exit.class, 'converged');
  assert.equal(end.exit.reason, 'salon_completed');
});
