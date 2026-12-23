// 返航 returnHold 原子性与重试恢复测试：单事务回滚保 hold、多 hold 不静默退费、预设缺失/驱动不可用保留重试、换绑 controlPost 与禁绕过只读多目标。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CASE_CONTEXT_BUILDER,
  actionBlock,
  makeMutableWorkersState,
} from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

test('P1-3 returnHold 恢复单事务回滚保 hold、多 hold 不静默退费、message 透传、临时预设缺失保留重试与非业务异常传播', async (t) => {
  const seedAskWithHold = (store, { requestId, projectPath, extraAsk = false, askerProfile = 'worker' }) => {
    const started = store.startCase({
      input: {
        action: 'start',
        requestId,
        template: 'consult',
        brief: 'returnHold 原子性回归',
        projectPath,
        maxRuns: 8,
        members: [
          { id: 'c1', profile: askerProfile, purpose: 'research', access: 'read', canAsk: ['c2'] },
          { id: 'c2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
      project: { projectId: requestId, root: projectPath },
      initialRuns: [],
    });
    const caseId = started.receipt.caseId;
    const makeReadyAsk = (qText) => {
      const rsv = store.reserveRuns({
        caseId,
        segment: 1,
        triggerPost: {
          kind: 'ask',
          fromMember: 'c1',
          toMembers: ['c2'],
          payload: {
            question: qText,
            returnAccess: 'read',
            returnPurpose: 'research',
            returnPhase: 'consult',
            turnContext: { stage: 'consult' },
          },
        },
        runs: [{ memberId: 'c2', purpose: 'research', access: 'read', input: { phase: 'ask_reply' } }],
        returnHoldCount: 1,
      });
      const askPost = rsv.triggerPost;
      store.settleRun({
        runId: rsv.runs[0].id,
        status: 'completed',
        replyPost: { fromMember: 'c2', refPostId: askPost.id, payload: { text: `答复：${qText}` } },
      });
      return askPost;
    };
    const ask1 = makeReadyAsk('问题一');
    const ask2 = extraAsk ? makeReadyAsk('问题二') : null;
    const waitRes = store.transitionCaseWaiting({ caseId, expectedSegment: 1, reason: 'paused' });
    return { caseId, ask1, ask2, waiting: waitRes.case };
  };

  // A) 预留遇可恢复业务错误：整事务回滚、无孤儿广播、不退 hold、落 waiting
  const storeA = createStoreHarness(t, { instanceId: 'inst-rh-a' });
  const seededA = seedAskWithHold(storeA.store, {
    requestId: 'req-grd-6a',
    projectPath: withTempDir(t, 'ovsr-grd-rh-a-'),
  });
  const origAtomic = storeA.store.publishBroadcastAndReserve.bind(storeA.store);
  storeA.store.publishBroadcastAndReserve = (args) =>
    origAtomic({
      ...args,
      reserve: {
        ...args.reserve,
        runs: args.reserve.runs.map((spec) => ({ ...spec, memberId: 'missing-member' })),
      },
    });
  const hA = createEngineHarness(t, {
    storeHarness: storeA,
    instanceId: 'inst-rh-a',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({ id: 'agy-acp' })],
  });
  await hA.resume({
    requestId: 'req-grd-6a-res',
    caseId: seededA.caseId,
    expectedRevision: seededA.waiting.revision,
    next: 'continue',
  });
  await hA.assertIdle();
  const afterA = storeA.store.getCase(seededA.caseId, { viewer: 'internal_gather' });
  assert.equal(afterA.state, 'waiting');
  assert.equal(afterA.posts.filter((p) => p.kind === 'broadcast').length, 0, '单事务失败不得残留孤儿广播');
  assert.equal(afterA.returnHolds[String(seededA.ask1.id)], 1, '预留失败不得退回 returnHold');

  // B) ≥2 条已答齐 hold + resumeInput.message 透传：启动第 1 条且保留第 2 条 hold，且 message 透传至 ask_return
  const capturedAskReturn = [];
  const storeB = createStoreHarness(t, { instanceId: 'inst-rh-b' });
  const seededB = seedAskWithHold(storeB.store, {
    requestId: 'req-grd-6b',
    projectPath: withTempDir(t, 'ovsr-grd-rh-b-'),
    extraAsk: true,
  });
  const hB = createEngineHarness(t, {
    storeHarness: storeB,
    instanceId: 'inst-rh-b',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'ask_return') {
            capturedAskReturn.push({
              askPostId: spec.input.askPostId,
              message: spec.input.message ?? null,
              rawPrompt: spec.rawPrompt,
            });
          }
          finish({ status: 'completed', reportText: '返航完成' });
        },
      }),
    ],
  });
  await hB.resume({
    requestId: 'req-grd-6b-res',
    caseId: seededB.caseId,
    expectedRevision: seededB.waiting.revision,
    next: 'continue',
    message: '请一并核查边缘情况',
  });
  await hB.assertIdle();
  const afterB = storeB.store.getCase(seededB.caseId, { viewer: 'internal_gather' });
  assert.equal(capturedAskReturn.length, 1);
  assert.equal(capturedAskReturn[0].askPostId, seededB.ask1.id);
  assert.equal(capturedAskReturn[0].message, '请一并核查边缘情况');
  assert.ok(capturedAskReturn[0].rawPrompt.includes('请一并核查边缘情况'));
  assert.equal(afterB.returnHolds[String(seededB.ask1.id)] ?? 0, 0, '第 1 条 hold 已被返航消费');
  assert.equal(afterB.returnHolds[String(seededB.ask2.id)], 1, '第 2 条已答齐 hold 不得被静默退费丢弃');

  // C) 临时移除预设 -> worker_preset_missing 保留 hold；恢复预设后重跑可启动 ask_return
  const { base: baseW, mutable: mutW } = makeMutableWorkersState([
    { id: 'custom-asker', adapter: 'agy-acp', label: '临时提问者' },
  ]);
  const storeC = createStoreHarness(t, { instanceId: 'inst-rh-c' });
  const seededC = seedAskWithHold(storeC.store, {
    requestId: 'req-grd-6c',
    projectPath: withTempDir(t, 'ovsr-grd-rh-c-'),
    askerProfile: 'custom-asker',
  });
  delete mutW.byId['custom-asker'];
  mutW.workers = mutW.workers.filter((w) => w.id !== 'custom-asker');
  const phasesC = [];
  const hC = createEngineHarness(t, {
    storeHarness: storeC,
    instanceId: 'inst-rh-c',
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: mutW,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          phasesC.push(spec.input?.phase);
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });
  await hC.resume({
    requestId: 'req-grd-6c-r1',
    caseId: seededC.caseId,
    expectedRevision: seededC.waiting.revision,
    next: 'continue',
  });
  await hC.assertIdle();
  const wC1 = storeC.store.getCase(seededC.caseId, { viewer: 'internal_gather' });
  assert.equal(wC1.reason, 'worker_preset_missing');
  assert.equal(wC1.returnHolds[String(seededC.ask1.id)], 1, '临时预设缺失不得退掉返航 hold');

  mutW.byId['custom-asker'] = baseW.byId['custom-asker'];
  mutW.workers = [...baseW.workers];
  await hC.resume({
    requestId: 'req-grd-6c-r2',
    caseId: wC1.id,
    expectedRevision: wC1.revision,
    next: 'continue',
  });
  await hC.assertIdle();
  assert.deepEqual(phasesC, ['ask_return'], '恢复预设后续跑须重新启动原 ask_return 而非普通 continue');
  assert.equal(storeC.store.getCase(seededC.caseId, { viewer: 'internal_gather' }).returnHolds[String(seededC.ask1.id)] ?? 0, 0);

  // D) 非业务普通 Error 必须传播（严禁吞成 return_reserve_failed 正常返回）
  const storeD = createStoreHarness(t, { instanceId: 'inst-rh-d' });
  const seededD = seedAskWithHold(storeD.store, {
    requestId: 'req-grd-6d',
    projectPath: withTempDir(t, 'ovsr-grd-rh-d-'),
  });
  storeD.store.publishBroadcastAndReserve = () => {
    throw new Error('unexpected_db_boom');
  };
  const hD = createEngineHarness(t, {
    storeHarness: storeD,
    instanceId: 'inst-rh-d',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({ id: 'agy-acp' })],
  });
  await assert.rejects(
    () => hD.resume({
      requestId: 'req-grd-6d-res',
      caseId: seededD.caseId,
      expectedRevision: seededD.waiting.revision,
      next: 'continue',
    }),
    /unexpected_db_boom/,
  );
  const afterD = storeD.store.getCase(seededD.caseId, { viewer: 'internal_gather' });
  assert.equal(afterD.state, 'waiting');
  assert.equal(afterD.returnHolds[String(seededD.ask1.id)], 1);

  // E) 驱动暂时不可用（checkDriverForMember 返回 executable_not_found）不得丢失返航 hold；恢复驱动后续跑重发原 ask_return
  let driverAvailableE = false;
  const capturedE = [];
  const storeE = createStoreHarness(t, { instanceId: 'inst-rh-e' });
  const seededE = seedAskWithHold(storeE.store, {
    requestId: 'req-grd-6e',
    projectPath: withTempDir(t, 'ovsr-grd-rh-e-'),
  });
  const remBeforeE = storeE.store.getCase(seededE.caseId, { viewer: 'internal_gather' }).remainingRuns;
  const hE = createEngineHarness(t, {
    storeHarness: storeE,
    instanceId: 'inst-rh-e',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        probe: async () =>
          driverAvailableE
            ? { available: true }
            : { available: false, reason: 'executable_not_found', message: '未找到可执行文件' },
        onStart: async (spec, ctx, { finish }) => {
          capturedE.push({ phase: spec.input?.phase, askPostId: spec.input?.askPostId });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: '驱动恢复后返航完成' });
        },
      }),
    ],
  });
  await hE.resume({
    requestId: 'req-grd-6e-r1',
    caseId: seededE.caseId,
    expectedRevision: seededE.waiting.revision,
    next: 'continue',
  });
  await hE.assertIdle();
  const wE1 = storeE.store.getCase(seededE.caseId, { viewer: 'internal_gather' });
  assert.equal(wE1.state, 'waiting');
  assert.equal(wE1.reason, 'run_blocked');
  const blockedAskReturn = wE1.runs.find((r) => r.input?.phase === 'ask_return');
  assert.equal(blockedAskReturn?.status, 'blocked');
  assert.equal(blockedAskReturn?.reason, 'executable_not_found');
  assert.equal(wE1.remainingRuns, remBeforeE, 'hold 资助的 ask_return 启前阻断不得折成普通 remainingRuns');
  assert.equal(wE1.returnHolds[String(seededE.ask1.id)], 1, '驱动暂时不可用须原样归还 returnHold');

  driverAvailableE = true;
  await hE.resume({
    requestId: 'req-grd-6e-r2',
    caseId: wE1.id,
    expectedRevision: wE1.revision,
    next: 'continue',
  });
  await hE.assertIdle();
  assert.deepEqual(capturedE, [{ phase: 'ask_return', askPostId: seededE.ask1.id }]);
  const wE2 = storeE.store.getCase(seededE.caseId, { viewer: 'internal_gather' });
  assert.equal(wE2.returnHolds[String(seededE.ask1.id)] ?? 0, 0);
  assert.equal(wE2.remainingRuns, remBeforeE);
});

test('盲审回归：review_loop 作者返航 hold 挂起时，resume 指定只读多目标不得绕过计划误派可写作者或触发盲审', async (t) => {
  let driverAvailable = true;
  const launched = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      probe: async () =>
        driverAvailable
          ? { available: true }
          : { available: false, reason: 'executable_not_found', message: '临时不可用' },
      onStart: async (spec, ctx, { finish }) => {
        launched.push({
          memberId: spec.memberId,
          access: spec.access,
          purpose: spec.purpose,
          phase: spec.input?.phase ?? null,
        });
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author' && spec.input?.phase === 'implement') {
          return finish({
            status: 'completed',
            reportText: '请顾问确认\n```ovsr-action\n{"action":"ask_peer","to":["adv"],"question":"确认接口"}\n```',
          });
        }
        if (spec.memberId === 'adv' && spec.input?.phase === 'ask_reply') {
          driverAvailable = false;
          return finish({ status: 'completed', reportText: '顾问答复' });
        }
        finish({ status: 'completed', reportText: `${spec.memberId} 只读补充` });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-hold-no-bypass-1',
      template: 'review_loop',
      brief: '验证 returnHold 不可绕过只读多目标恢复计划',
      projectPath: withTempDir(t, 'ovsr-hold-no-bypass-'),
      maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'rev', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.state, 'waiting');
  const holdEntries = Object.entries(w1.returnHolds || {}).filter(([, v]) => Number(v) > 0);
  assert.equal(holdEntries.length, 1, '首试返航受阻后必须保留 returnHold');

  // 恢复驱动后显式指定只读多目标 ['adv', 'rev']：必须只派 adv/rev 只读 continue，严禁绕过计划误派可写 author
  driverAvailable = true;
  launched.length = 0;
  await h.resume({
    requestId: 'req-hold-no-bypass-2',
    caseId: w1.id,
    expectedRevision: w1.revision,
    next: 'continue',
    targetMembers: ['adv', 'rev'],
  });
  await h.assertIdle();

  assert.deepEqual(
    launched.map((x) => x.memberId).sort(),
    ['adv', 'rev'],
    '严禁消费作者 returnHold 误派 author',
  );
  assert.ok(launched.every((x) => x.phase === 'continue'));
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  const seg2Runs = w2.runs.filter((r) => r.segment === 2);
  assert.deepEqual(seg2Runs.map((r) => r.memberId).sort(), ['adv', 'rev']);
  assert.ok(seg2Runs.every((r) => r.access === 'read'));
  assert.equal(w2.exit.reason, 'continue_completed');
  assert.equal(w2.currentV, null, '严禁产出未授权交付或触发盲审');
  assert.equal(w2.returnHolds[holdEntries[0][0]], 1, '未消费的作者 returnHold 必须原样保留');
});

test('TD-P0-6：非盲 consult ask_return 首试退还 hold 后经 resume 换绑 controlPost.id 重试成功并正常齐卷广播', async (t) => {
  let driverAvailable = true;
  let askReplyDone = false;
  let retAttempts = 0;
  const e3InitialDone = createGate();
  let hRef = null;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      probe: async () =>
        driverAvailable
          ? { available: true }
          : { available: false, reason: 'executable_not_found', message: '临时不可用' },
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e3' && spec.input?.phase !== 'ask_reply') {
          finish({ status: 'completed', reportText: 'e3 初始答卷' });
          e3InitialDone.enter();
          return;
        }
        if (spec.memberId === 'e1' && spec.input?.phase !== 'ask_return') {
          await e3InitialDone.entered;
          await waitFor(
            () => hRef.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
              (r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed',
            ),
            { label: 'e3 initial consult run settled' },
          );
          return finish({
            status: 'completed',
            reportText: `向 e3 求助${actionBlock({ action: 'ask_peer', to: ['e3'], question: '核对边界' })}`,
          });
        }
        if (spec.memberId === 'e3' && spec.input?.phase === 'ask_reply') {
          // 答疑完成后临时令驱动不可用，使 ask_return 首试在启前阻断并退还 returnHold
          askReplyDone = true;
          driverAvailable = false;
          return finish({ status: 'completed', reportText: 'e3 已答复' });
        }
        if (spec.memberId === 'e1' && spec.input?.phase === 'ask_return') {
          retAttempts += 1;
          return finish({ status: 'completed', reportText: 'e1 返航续答完成' });
        }
        finish({ status: 'completed', reportText: 'e2 正常答卷' });
      },
    })],
  });
  hRef = h;

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-6-start',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: 'consult 返航换绑 controlPost 重试齐卷',
      projectPath: withTempDir(t, 'ovsr-td-p0-6-'),
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  assert.equal(askReplyDone, true);

  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.state, 'waiting');
  const firstRetRun = w1.runs.find((r) => r.input?.phase === 'ask_return');
  assert.ok(firstRetRun);
  assert.equal(firstRetRun.status, 'blocked');
  assert.equal(firstRetRun.result?.returnHoldRestored, true);
  assert.equal(Object.values(w1.returnHolds || {}).some((v) => Number(v) > 0), true);
  const origSolicit = w1.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  assert.ok(origSolicit);
  assert.equal(w1.posts.some((p) => p.kind === 'broadcast' && p.refPostId === origSolicit.id), false);

  // 恢复驱动并 resume -> ask_return 重试换绑 controlPost.id 后必须完成齐卷广播（绝不永久 partial_failure）
  driverAvailable = true;
  await h.resume({
    requestId: 'req-td-p0-6-retry',
    caseId: w1.id,
    expectedRevision: w1.revision,
    next: 'continue',
  });
  await h.assertIdle();

  const end = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(retAttempts, 1);
  assert.equal(end.exit.class, 'converged');
  assert.equal(end.exit.reason, 'consult_gathered');
  const retRuns = end.runs.filter((r) => r.input?.phase === 'ask_return');
  assert.equal(retRuns.length, 2);
  const retryTrigger = end.posts.find((p) => p.id === retRuns[1].triggerPostId);
  assert.equal(retryTrigger?.kind, 'control', '重试 ask_return 应换绑至 resume controlPost');
  const gatherBc = end.posts.find((p) => p.kind === 'broadcast' && p.refPostId === origSolicit.id);
  assert.ok(gatherBc, '重试成功后必须写出原 consult solicit 的齐卷广播');
  assert.equal(gatherBc.payload.replies.length, 3);
  assert.equal(gatherBc.payload.replies.some((r) => r.sourceRunId === retRuns[1].id), true);
});

test('盲审回归：非盲 consult 返航准备失败保留 hold 时不得提前广播原齐卷，恢复预设续跑后正常齐卷不卡 running', async (t) => {
  const { base: baseW, mutable: mutW } = makeMutableWorkersState([
    { id: 'custom-e1', adapter: 'agy-acp', label: 'E1 Custom' },
  ]);
  const e2Gate = createGate();
  t.after(() => e2Gate.release());
  let hRef = null;
  let returnRunsCount = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: mutW,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e3' && spec.input?.phase !== 'ask_reply') {
          return finish({ status: 'completed', reportText: 'e3 首轮结论' });
        }
        if (spec.memberId === 'e2') {
          e2Gate.enter();
          await e2Gate.hold();
          return finish({ status: 'completed', reportText: 'e2 最终答卷' });
        }
        if (spec.memberId === 'e1' && spec.input?.phase !== 'ask_return') {
          await e2Gate.entered;
          await waitFor(
            () => hRef.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
              (r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed',
            ),
            { label: 'e3 settled before e1 asks e3' },
          );
          return finish({
            status: 'completed',
            reportText: `求助 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '确认细节' })}`,
          });
        }
        if (spec.memberId === 'e3' && spec.input?.phase === 'ask_reply') {
          // 在答疑结算触发 ask_return 准备前热删 e1 预设，使返航准备失败且保留 returnHold
          delete mutW.byId['custom-e1'];
          mutW.workers = mutW.workers.filter((w) => w.id !== 'custom-e1');
          return finish({ status: 'completed', reportText: 'e3 专项答复' });
        }
        returnRunsCount += 1;
        finish({ status: 'completed', reportText: 'e1 返航续答结论' });
      },
    })],
  });
  hRef = h;

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-hold-no-premature-bc-1',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: '返航准备失败保留 hold 时禁提前齐卷广播',
      projectPath: withTempDir(t, 'ovsr-hold-no-premature-bc-'),
      members: [
        { id: 'e1', profile: 'custom-e1', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });

  await waitFor(
    () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 'e1' && r.result?.peerActionFailure?.reason === 'worker_preset_missing',
    ),
    { label: 'e1 return prep failed with worker_preset_missing while e2 in flight' },
  );
  e2Gate.release();
  await h.assertIdle();

  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.state, 'waiting');
  assert.equal(w1.exit.class, 'fault');
  assert.equal(w1.exit.reason, 'worker_preset_missing');
  const q1 = w1.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  const askPost = w1.posts.find((p) => p.kind === 'ask' && p.fromMember === 'e1');
  assert.equal(w1.returnHolds[String(askPost.id)], 1, '返航 hold 必须保留');
  assert.equal(
    w1.posts.some((p) => p.kind === 'broadcast' && p.refPostId === q1.id),
    false,
    '保留返航 hold 时严禁提前写出原 consult 齐卷广播',
  );

  // 恢复 e1 预设并续跑：返航成功完成后必须自然齐卷并收敛到 waiting / consult_gathered（绝不卡在 running）
  mutW.byId['custom-e1'] = baseW.byId['custom-e1'];
  mutW.workers = [...baseW.workers];
  await h.resume({
    requestId: 'req-hold-no-premature-bc-2',
    caseId: w1.id,
    expectedRevision: w1.revision,
    next: 'continue',
  });
  await h.assertIdle();

  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(returnRunsCount, 1);
  assert.equal(w2.state, 'waiting', '返航完成后必须收敛到 waiting，严禁永久停在 running');
  assert.equal(w2.activeRunCount, 0);
  assert.equal(w2.returnHolds[String(askPost.id)] ?? 0, 0);
  assert.equal(w2.exit.class, 'converged');
  assert.equal(w2.exit.reason, 'consult_gathered');
  const retRun = w2.runs.find((r) => r.memberId === 'e1' && r.input?.phase === 'ask_return' && r.status === 'completed');
  assert.ok(retRun);
  const finalBc = w2.posts.find((p) => p.kind === 'broadcast' && p.refPostId === q1.id);
  assert.ok(finalBc, '返航续答完成后必须写出完整原 consult 齐卷广播');
  assert.equal(finalBc.payload.replies.length, 3);
  assert.equal(finalBc.payload.replies.some((r) => r.fromMember === 'e1' && r.sourceRunId === retRun.id), true);
  const retReplyPost = w2.posts.find((p) => p.sourceRunId === retRun.id && p.kind === 'reply');
  assert.ok(retReplyPost?.payload?.preview?.includes('e1 返航续答结论'));
});
