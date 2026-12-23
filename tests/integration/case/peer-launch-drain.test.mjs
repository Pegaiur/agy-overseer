// TD-P1-3 回归测试：仅剩 launchPeerRun 在飞仍阻止排空、父先于子终结清理死父键、
// 子无句柄早退清理父子映射、以及 handlePeerAsk 异常结算与 DB 异常诚实透出。
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { createCaseDispatcher } from '../../../src/sidecar/case-dispatch.mjs';
import { createPeerAskCoordinator } from '../../../src/sidecar/peer.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver, createFakeDriverRegistry } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

function makeInlineWorkers() {
  return buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [
        { id: 'custom-agy-inline', label: 'Inline AGY', adapter: 'agy-acp', inlinePeer: true },
        { id: 'custom-agy-worker', label: 'AGY Worker', adapter: 'agy-acp' },
      ],
    }),
    { source: 'file' },
  );
}

async function waitForCondition(predicate, timeoutMs = 2_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`等待超时（${timeoutMs}ms）：${label}`);
}

async function waitForInlineParentAndTargetReady(h, caseId, getParentReady) {
  await waitForCondition(() => {
    const c = h.store.getCase(caseId, { viewer: 'internal_gather' });
    const m2Run = c.runs.find((r) => r.memberId === 'm2');
    return Boolean(getParentReady() && m2Run?.status === 'completed');
  }, 2_000, '父 Run 获得 peerToken 且目标 m2 初始轮完成');
}

function makeInlineConsultInput(requestId, projectDir, brief) {
  return {
    action: 'start',
    requestId,
    template: 'consult',
    independentReview: false,
    peerMode: 'inline',
    maxRuns: 4,
    projectPath: projectDir,
    brief,
    members: [
      { id: 'm1', profile: 'custom-agy-inline', purpose: 'research', access: 'read', canAsk: ['m2'] },
      { id: 'm2', profile: 'custom-agy-worker', purpose: 'research', access: 'read' },
    ],
  };
}

function extractPeerToken(spec) {
  const tokenArg = (spec.mcpServers?.[0]?.args || []).find((a) => a.startsWith('--peer-token='));
  return tokenArg ? tokenArg.slice('--peer-token='.length) : null;
}

/**
 * peer.mjs 的超时定时器调用了 unref()；纯内存门闩无活动 I/O 句柄时需短暂保持事件循环存活等待 40ms 超时触发。
 */
async function awaitUnrefTimeout(promise, keepAliveMs = 2_000) {
  const timer = setTimeout(() => {}, keepAliveMs);
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

test('TD-P1-3a：仅剩未建句柄的 launchPeerRun 在飞时仍阻止排空（依赖 launchTasks 追踪）', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-td-p1-3-drain-');
  const workers = makeInlineWorkers();
  const parentGate = createGate();
  const childLaunchGate = createGate();
  t.after(() => {
    parentGate.release();
    childLaunchGate.release();
  });

  let capturedPeerToken = null;
  let capturedParentRunId = null;
  let targetCaseId = null;
  let engineHarness = null;

  const baseRegistry = createFakeDriverRegistry({
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          if (spec.memberId === 'm1') {
            capturedPeerToken = extractPeerToken(spec);
            capturedParentRunId = spec.runId;
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
            await parentGate.hold();
            finish({ status: 'completed', reason: 'completed', reportText: 'parent done' });
            return;
          }
          finish({ status: 'completed', reason: 'completed', reportText: 'child done' });
        },
      }),
    ],
  });

  const wrappedRegistry = {
    ...baseRegistry,
    async resolveEffectiveCapabilities(args) {
      // 精准命中子 launchOneRun 内部探测（此时 DB 已存在 inline starting 子 Run，已越过 peer.mjs 预检）
      if (targetCaseId && engineHarness) {
        const curCase = engineHarness.store.getCase(targetCaseId, { viewer: 'internal_gather' });
        const hasStartingInlineChild = curCase.runs.some(
          (r) => r.memberId === 'm2' && r.input?.inline === true && r.status === 'starting',
        );
        if (hasStartingInlineChild && !childLaunchGate.isReleased) {
          await childLaunchGate.hold();
        }
      }
      return baseRegistry.resolveEffectiveCapabilities(args);
    },
  };

  engineHarness = createEngineHarness(t, {
    driverRegistry: wrappedRegistry,
    workersState: workers,
    peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
    peerAskTimeoutMs: 40,
  });

  const started = await engineHarness.startCase({
    input: makeInlineConsultInput('req-td-p1-3-drain-only-launch', projectDir, 'launchPeerRun drain tracking'),
  });
  targetCaseId = started.case.id;
  await waitForInlineParentAndTargetReady(engineHarness, targetCaseId, () => capturedPeerToken && capturedParentRunId);

  const askPromise = engineHarness.engine.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: capturedParentRunId,
    peerToken: capturedPeerToken,
    to: 'm2',
    question: 'hold inside child launchOneRun',
    timeoutMs: 40,
  });
  await childLaunchGate.entered;

  // 先等 ask_peer 超时结束（清空 pendingAskTasks/waiters），再放行父 Run 完成结算（清空 handles/settlementTasks/runQueues）
  const askRes = await awaitUnrefTimeout(askPromise);
  assert.equal(askRes.ok, false);
  assert.equal(askRes.error.code, 'PEER_TIMEOUT');

  parentGate.release();
  await waitForCondition(
    () => engineHarness.store.getRun(capturedParentRunId, { viewer: 'internal_gather' }).status === 'completed',
    2_000,
    '父 Run 完成结算',
  );
  await new Promise((r) => setTimeout(r, 30));

  // 此刻仅剩尚未建句柄的 child launchOneRun 在飞：若移除 trackTask(launchTasks, rawPromise)，下面两项必失败
  assert.equal(engineHarness.engine.hasInFlightWork(), true, '仅剩 launchPeerRun 在飞时 hasInFlightWork 必须为 true');
  assert.equal(await engineHarness.engine.waitForIdle({ timeoutMs: 40 }), false, '仅剩 launchPeerRun 在飞时 waitForIdle 必须返回 false');

  childLaunchGate.release();
  await engineHarness.assertIdle();
});

test('TD-P1-3b：父先于活跃子终结时清理死父键；子无句柄早退而父仍在飞时清理父子映射', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-td-p1-3-map-');
  const workers = makeInlineWorkers();

  // 子场景 1：父先于活跃子终结，unregisterParentChildRelation(parentRunId) 必须删除死父键
  {
    const parentGate = createGate();
    const childRunGate = createGate();
    t.after(() => {
      parentGate.release();
      childRunGate.release();
    });
    let capturedPeerToken = null;
    let capturedParentRunId = null;
    let childInlineRunId = null;

    const h = createEngineHarness(t, {
      workersState: workers,
      peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
      peerAskTimeoutMs: 40,
      drivers: [
        createFakeDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            if (spec.memberId === 'm1') {
              capturedPeerToken = extractPeerToken(spec);
              capturedParentRunId = spec.runId;
              await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
              await parentGate.hold();
              finish({ status: 'completed', reason: 'completed', reportText: 'parent done first' });
              return;
            }
            if (spec.input?.inline === true) {
              childInlineRunId = spec.runId;
              await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
              await ctx.record({ type: 'started' });
              await childRunGate.hold();
              finish({ status: 'completed', reason: 'completed', reportText: 'late child done' });
              return;
            }
            finish({ status: 'completed', reason: 'completed', reportText: 'initial m2 done' });
          },
        }),
      ],
    });

    const started = await h.startCase({
      input: makeInlineConsultInput('req-td-p1-3-parent-first', projectDir, 'parent ends before active child'),
    });
    await waitForInlineParentAndTargetReady(h, started.case.id, () => capturedPeerToken && capturedParentRunId);

    const askPromise = h.engine.handlePeerAsk({
      instanceId: 'inst-test-1',
      runId: capturedParentRunId,
      peerToken: capturedPeerToken,
      to: 'm2',
      question: 'keep child running past parent',
      timeoutMs: 40,
    });
    await childRunGate.entered;
    const askRes = await awaitUnrefTimeout(askPromise);
    assert.equal(askRes.error.code, 'PEER_TIMEOUT');

    parentGate.release();
    await waitForCondition(
      () => h.store.getRun(capturedParentRunId, { viewer: 'internal_gather' }).status === 'completed',
      2_000,
      '父 Run 完成结算',
    );
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(h.store.getRun(childInlineRunId, { viewer: 'internal_gather' }).status, 'running');
    const stopAfterParentDone = await h.engine.stopRun({ runId: capturedParentRunId, reason: 'verify_parent_key_deleted' });
    assert.deepEqual(stopAfterParentDone.cascadedChildRunIds, []);

    childRunGate.release();
    await h.assertIdle();
  }

  // 子场景 2：子 Run 无句柄早退（driver.start 同步抛错）而父仍在跑，finally 必须移除父子映射
  {
    const parentGate = createGate();
    t.after(() => parentGate.release());
    let capturedPeerToken = null;
    let capturedParentRunId = null;

    const h = createEngineHarness(t, {
      workersState: workers,
      peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
      drivers: [
        createFakeDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish, setStop }) => {
            if (spec.memberId === 'm1') {
              capturedPeerToken = extractPeerToken(spec);
              capturedParentRunId = spec.runId;
              await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
              await ctx.record({ type: 'started' });
              setStop(async () => {
                parentGate.release();
                finish({ status: 'cancelled', reason: 'cancelled' });
              });
              await parentGate.hold();
              finish({ status: 'completed', reason: 'completed', reportText: 'parent done' });
              return;
            }
            finish({ status: 'completed', reason: 'completed', reportText: 'initial m2 done' });
          },
        }),
      ],
    });

    const baseDriver = h.driverRegistry.get('agy-acp');
    const origStart = baseDriver.start.bind(baseDriver);
    baseDriver.start = (spec, ctx) => {
      if (spec.input?.inline === true) {
        throw new Error('child sync start boom');
      }
      return origStart(spec, ctx);
    };

    const started = await h.startCase({
      input: makeInlineConsultInput('req-td-p1-3-child-early-exit', projectDir, 'child exits early without handle'),
    });
    await waitForInlineParentAndTargetReady(h, started.case.id, () => capturedPeerToken && capturedParentRunId);

    const askRes = await h.engine.handlePeerAsk({
      instanceId: 'inst-test-1',
      runId: capturedParentRunId,
      peerToken: capturedPeerToken,
      to: 'm2',
      question: 'trigger handle-less early exit',
    });
    assert.equal(askRes.ok, false);
    const earlyChild = h.store.getRun(askRes.childRunId, { viewer: 'internal_gather' });
    assert.equal(earlyChild.status, 'unknown');
    assert.equal(earlyChild.reason, 'adapter_start_error');
    await waitForCondition(() => h.engine.getRuntimeCounts().launchTasks === 0, 2_000, '早退子 Run 启动任务收尾');

    // 仅父 Run 仍在飞：deadlineByRunId 必须仅剩 1（移除 L1059 清理将残留为 2），且父子映射与停止标记已清空
    assert.equal(h.store.getRun(capturedParentRunId, { viewer: 'internal_gather' }).status, 'running');
    const midCounts = h.engine.getRuntimeCounts();
    assert.equal(midCounts.deadlineByRunId, 1, '同步启动抛错早退后 deadlineByRunId 不得残留子 Run');
    assert.equal(midCounts.childRunsByParent, 0, '同步启动抛错早退后 childRunsByParent 必须清空');
    assert.equal(midCounts.stoppingRunIds, 0, '同步启动抛错早退后 stoppingRunIds 必须清空');

    const stopParent = await h.engine.stopRun({ runId: capturedParentRunId, reason: 'verify_child_early_cleanup' });
    assert.deepEqual(stopParent.cascadedChildRunIds, []);
    await h.assertIdle();
  }
});

test('TD-P1-3c：handlePeerAsk 启动异常诚实结算 starting 子 Run、不覆写终态、不吞没 DB 异常', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-td-p1-3-peer-catch-');
  const workers = makeInlineWorkers();
  const h = createEngineHarness(t, {
    workersState: workers,
    peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
    drivers: [createFakeDriver({ id: 'agy-acp', onStart: async () => {} })],
  });

  const disp = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    instanceId: 'inst-test-1',
    runsDir: h.storeHarness.runsDir,
    workersState: workers,
    peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
  });

  const started = h.store.startCase({
    input: {
      ...makeInlineConsultInput('req-peer-catch-1', projectDir, 'peer launch error settle'),
      maxRuns: 8,
    },
    project: { projectId: 'proj-a', root: projectDir },
    instanceId: 'inst-test-1',
    initialTriggerPost: { kind: 'solicit', fromMember: null, toMembers: ['m1'], payload: { phase: 'consult' } },
    initialRuns: [{ memberId: 'm1', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'consult' } }],
  });
  const parentRunId = started.runs[0].id;
  h.store.applyRunEvent({ runId: parentRunId, instanceId: 'inst-test-1', event: { type: 'started' } });

  const makeCoord = (storeOverride, launchPeerRun) =>
    createPeerAskCoordinator({
      store: storeOverride,
      dispatcher: disp,
      getInstanceId: () => 'inst-test-1',
      launchPeerRun,
      stopPeerRun: () => {},
    });

  // 1) 异步 reject：DB 中仍为 starting 的子 Run 须诚实结算为 failed/launch_failed 且退回预算
  const remBefore = h.store.getCase(started.case.id, { viewer: 'internal_gather' }).remainingRuns;
  const asyncCoord = makeCoord(h.store, () => Promise.reject(Object.assign(new Error('boom async'), { code: 'BOOM_ASYNC' })));
  const resAsync = await asyncCoord.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: parentRunId,
    peerToken: asyncCoord.issueToken(parentRunId),
    to: 'm2',
    question: 'async fail',
  });
  assert.equal(resAsync.ok, false);
  assert.equal(resAsync.error.code, 'LAUNCH_FAILED');
  assert.equal(h.store.getRun(resAsync.childRunId, { viewer: 'internal_gather' }).status, 'failed');
  assert.equal(h.store.getRun(resAsync.childRunId, { viewer: 'internal_gather' }).reason, 'launch_failed');
  assert.equal(h.store.getCase(started.case.id, { viewer: 'internal_gather' }).remainingRuns, remBefore);

  // 2) 同步 throw：同样结算为 failed/launch_failed 且退回预算
  const syncCoord = makeCoord(h.store, () => {
    throw Object.assign(new Error('boom sync'), { code: 'BOOM_SYNC' });
  });
  const resSync = await syncCoord.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: parentRunId,
    peerToken: syncCoord.issueToken(parentRunId),
    to: 'm2',
    question: 'sync fail',
  });
  assert.equal(resSync.ok, false);
  assert.equal(resSync.error.code, 'LAUNCH_FAILED');
  assert.equal(h.store.getRun(resSync.childRunId, { viewer: 'internal_gather' }).status, 'failed');
  assert.equal(h.store.getRun(resSync.childRunId, { viewer: 'internal_gather' }).reason, 'launch_failed');

  // 3) 内部已结算（blocked）后再 reject：不得覆盖原终态
  const preSettledCoord = makeCoord(h.store, ({ run }) => {
    h.store.settleRun({
      runId: run.id,
      instanceId: 'inst-test-1',
      status: 'blocked',
      reason: 'driver_unavailable',
      refundBudget: true,
    });
    return Promise.reject(new Error('late reject after settle'));
  });
  const resPre = await preSettledCoord.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: parentRunId,
    peerToken: preSettledCoord.issueToken(parentRunId),
    to: 'm2',
    question: 'already settled',
  });
  assert.equal(resPre.ok, false);
  assert.equal(h.store.getRun(resPre.childRunId, { viewer: 'internal_gather' }).status, 'blocked');
  assert.equal(h.store.getRun(resPre.childRunId, { viewer: 'internal_gather' }).reason, 'driver_unavailable');

  // 4) getRun 抛异常：严禁空 catch 静默吞错返普通 LAUNCH_FAILED，须诚实返回 LAUNCH_FAILED_UNSETTLED
  const failingGetRunStore = {
    ...h.store,
    getRun: (runId, opts) => {
      if (runId !== parentRunId) throw new Error('sqlite read boom');
      return h.store.getRun(runId, opts);
    },
  };
  const readFailCoord = makeCoord(failingGetRunStore, () => Promise.reject(new Error('launch boom with db read err')));
  const resReadFail = await readFailCoord.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: parentRunId,
    peerToken: readFailCoord.issueToken(parentRunId),
    to: 'm2',
    question: 'db read fail on settle',
  });
  assert.equal(resReadFail.ok, false);
  assert.equal(resReadFail.error.code, 'LAUNCH_FAILED_UNSETTLED');
  assert.equal(resReadFail.error.childSettlementFailed, true);
  h.store.settleRun({ runId: resReadFail.childRunId, instanceId: 'inst-test-1', status: 'failed', reason: 'test_cleanup', refundBudget: true });

  // 5) settleRun 抛非 STALE_CONTROL 异常：同样诚实返回 LAUNCH_FAILED_UNSETTLED
  const failingSettleStore = {
    ...h.store,
    settleRun: () => {
      throw new Error('sqlite write boom');
    },
  };
  const writeFailCoord = makeCoord(failingSettleStore, () => Promise.reject(new Error('launch boom with db write err')));
  const resWriteFail = await writeFailCoord.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: parentRunId,
    peerToken: writeFailCoord.issueToken(parentRunId),
    to: 'm2',
    question: 'db write fail on settle',
  });
  assert.equal(resWriteFail.ok, false);
  assert.equal(resWriteFail.error.code, 'LAUNCH_FAILED_UNSETTLED');
  assert.equal(resWriteFail.error.childSettlementFailed, true);
  h.store.settleRun({ runId: resWriteFail.childRunId, instanceId: 'inst-test-1', status: 'failed', reason: 'test_cleanup', refundBudget: true });
});

test('TD-P1-3d：子 Run 探测期收到停止请求后探测失败早退，必须清理 stoppingRunIds 与父子映射', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-td-p1-3-stop-probe-');
  const workers = makeInlineWorkers();
  const parentGate = createGate();
  const childProbeGate = createGate();
  t.after(() => {
    parentGate.release();
    childProbeGate.release();
  });

  let capturedPeerToken = null;
  let capturedParentRunId = null;
  let targetCaseId = null;
  let h = null;
  let shouldFailChildProbe = false;

  const baseRegistry = createFakeDriverRegistry({
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish, setStop }) => {
          if (spec.memberId === 'm1') {
            capturedPeerToken = extractPeerToken(spec);
            capturedParentRunId = spec.runId;
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
            await ctx.record({ type: 'started' });
            setStop(async () => {
              parentGate.release();
              finish({ status: 'cancelled', reason: 'cancelled' });
            });
            await parentGate.hold();
            finish({ status: 'completed', reason: 'completed', reportText: 'parent done' });
            return;
          }
          finish({ status: 'completed', reason: 'completed', reportText: 'initial m2 done' });
        },
      }),
    ],
  });

  const wrappedRegistry = {
    ...baseRegistry,
    async resolveEffectiveCapabilities(args) {
      if (targetCaseId && h) {
        const curCase = h.store.getCase(targetCaseId, { viewer: 'internal_gather' });
        const startingChild = curCase.runs.find(
          (r) => r.memberId === 'm2' && r.input?.inline === true && r.status === 'starting',
        );
        if (startingChild && !childProbeGate.isReleased) {
          await childProbeGate.hold();
          if (shouldFailChildProbe) {
            throw new Error('child probe failed after stop');
          }
        }
      }
      return baseRegistry.resolveEffectiveCapabilities(args);
    },
  };

  h = createEngineHarness(t, {
    driverRegistry: wrappedRegistry,
    workersState: workers,
    peerServerConfig: { port: 43210, instanceId: 'inst-test-1' },
  });

  const started = await h.startCase({
    input: makeInlineConsultInput('req-td-p1-3-stop-probe', projectDir, 'stop during child probe then probe fails'),
  });
  targetCaseId = started.case.id;
  await waitForInlineParentAndTargetReady(h, targetCaseId, () => capturedPeerToken && capturedParentRunId);

  const askPromise = h.engine.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: capturedParentRunId,
    peerToken: capturedPeerToken,
    to: 'm2',
    question: 'hold child in probe while stopping',
  });
  await childProbeGate.entered;

  const curCase = h.store.getCase(targetCaseId, { viewer: 'internal_gather' });
  const childRun = curCase.runs.find((r) => r.memberId === 'm2' && r.input?.inline === true && r.status === 'starting');
  assert.ok(childRun, '应已预留 starting 态轮内子 Run');
  assert.equal(h.engine.getRuntimeCounts().stoppingRunIds, 0);

  // 子 Run 尚未建立句柄期间收到停止请求：stoppingRunIds 同步登记该子 Run，返回 handle_missing
  const stopChildRes = await h.engine.stopRun({ runId: childRun.id, reason: 'stop_during_probe' });
  assert.ok(stopChildRes.unresolvedRunIds.includes(childRun.id));
  assert.equal(h.engine.getRuntimeCounts().stoppingRunIds, 1, '探测期 stopRun 必须先登记 stoppingRunIds');

  // 随后探测抛错走无句柄早退路径（未经过 settleRunCancelledBeforeSend），finally 必须清空 stoppingRunIds 与父子映射
  shouldFailChildProbe = true;
  childProbeGate.release();

  const askRes = await askPromise;
  assert.equal(askRes.ok, false);
  const settledChild = h.store.getRun(childRun.id, { viewer: 'internal_gather' });
  assert.equal(settledChild.status, 'blocked');
  await waitForCondition(() => h.engine.getRuntimeCounts().launchTasks === 0, 2_000, '探测失败子 Run 启动任务收尾');

  const midCounts = h.engine.getRuntimeCounts();
  assert.equal(midCounts.stoppingRunIds, 0, '探测失败无句柄早退后 stoppingRunIds 必须清空');
  assert.equal(midCounts.childRunsByParent, 0, '探测失败无句柄早退后 childRunsByParent 必须清空');
  assert.equal(midCounts.deadlineByRunId, 1, '仅父 Run 保留 deadline');

  const stopParent = await h.engine.stopRun({ runId: capturedParentRunId, reason: 'cleanup_parent' });
  assert.deepEqual(stopParent.cascadedChildRunIds, []);
  await h.assertIdle();
});
