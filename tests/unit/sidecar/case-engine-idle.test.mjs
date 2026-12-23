// tests/unit/sidecar/case-engine-idle.test.mjs — waitForIdle() 与 disposeAll() 竞速定时器释放、超时与 draining 语义单测。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { reserveEndTurnHandover } from '../../../src/sidecar/peer.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { makeActor, makeCaseResumeInput, makeCaseStartInput } from '../../support/builders.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

function trackTimers(t) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const active = new Map();
  const created = [];

  globalThis.setTimeout = function patchedSetTimeout(fn, delay, ...args) {
    let handle;
    handle = realSetTimeout(() => {
      active.delete(handle);
      fn(...args);
    }, delay);
    active.set(handle, delay);
    created.push({ handle, delay });
    return handle;
  };
  globalThis.clearTimeout = function patchedClearTimeout(handle) {
    active.delete(handle);
    return realClearTimeout(handle);
  };
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  });

  return {
    created,
    activeCount: () => active.size,
  };
}

test('waitForIdle() 在任务提前完成后立即 clearTimeout 释放竞速定时器', async (t) => {
  const timers = trackTimers(t);
  const runGate = createGate();
  const harness = createEngineHarness(t, {
    withSignals: false,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (_spec, _ctx, { finish }) => {
          await runGate.hold();
          finish({ status: 'completed', reason: 'completed', reportText: 'done' });
        },
      }),
    ],
  });

  const actor = makeActor({ projectIds: ['proj-a'] });
  await harness.startCase({
    actor,
    input: makeCaseStartInput({
      requestId: 'req-idle-clear-1',
      template: 'single',
      members: [{ id: 'm1', alias: 'A', profile: 'worker' }],
    }),
    project: { projectId: 'proj-a', root: harness.rootDir },
    workspace: { checkoutRoot: harness.rootDir, cwd: harness.rootDir, cwdRel: '', kind: 'direct', gitState: 'none' },
  });
  await runGate.entered;

  const waitPromise = harness.engine.waitForIdle({ timeoutMs: 60_000 });
  const longTimerCountBefore = timers.created.filter((item) => item.delay >= 30_000).length;
  assert.equal(longTimerCountBefore, 1, 'waitForIdle 应注册长超时竞速定时器');

  runGate.release();
  assert.equal(await waitPromise, true);
  assert.equal(
    timers.activeCount(),
    0,
    '任务提前结束后 waitForIdle 必须清除全部竞速定时器',
  );
});

test('waitForIdle() 超时后诚实返回 false 且不残留活跃定时器', async (t) => {
  const timers = trackTimers(t);
  const runGate = createGate();
  const harness = createEngineHarness(t, {
    withSignals: false,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (_spec, _ctx, { finish }) => {
          await runGate.hold();
          finish({ status: 'completed', reason: 'completed', reportText: 'late' });
        },
      }),
    ],
  });

  await harness.startCase({
    actor: makeActor({ projectIds: ['proj-a'] }),
    input: makeCaseStartInput({
      requestId: 'req-idle-timeout-1',
      template: 'single',
      members: [{ id: 'm1', alias: 'A', profile: 'worker' }],
    }),
    project: { projectId: 'proj-a', root: harness.rootDir },
    workspace: { checkoutRoot: harness.rootDir, cwd: harness.rootDir, cwdRel: '', kind: 'direct', gitState: 'none' },
  });
  await runGate.entered;

  const idle = await harness.engine.waitForIdle({ timeoutMs: 40 });
  assert.equal(idle, false, '有未结束任务时 waitForIdle 超时应返回 false');
  assert.equal(timers.activeCount(), 0);

  runGate.release();
  await harness.assertIdle({ timeoutMs: 2_000 });
  assert.equal(timers.activeCount(), 0);
});

test('disposeAll() 提前完成时立即 clearTimeout，超时后保持 draining 拦截新请求', async (t) => {
  const timers = trackTimers(t);
  const disposeGate = createGate();
  const runGate = createGate();
  const harness = createEngineHarness(t, {
    withSignals: false,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (_spec, _ctx, { finish, setDispose }) => {
          setDispose(() => disposeGate.hold());
          await runGate.hold();
          finish({ status: 'completed', reason: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });

  const actor = makeActor({ projectIds: ['proj-a'] });
  const started = await harness.startCase({
    actor,
    input: makeCaseStartInput({
      requestId: 'req-dispose-clear-1',
      template: 'single',
      members: [{ id: 'm1', alias: 'A', profile: 'worker' }],
    }),
    project: { projectId: 'proj-a', root: harness.rootDir },
    workspace: { checkoutRoot: harness.rootDir, cwd: harness.rootDir, cwdRel: '', kind: 'direct', gitState: 'none' },
  });
  await runGate.entered;

  // 1) 超时路径：disposeAll 在 timeoutMs 到达后返回且保持 draining=true，阻断新 startCase / controlCase
  const firstDispose = harness.engine.disposeAll({ timeoutMs: 40 });
  await firstDispose;
  await rejectsContractError(
    () => harness.startCase({
      actor,
      input: makeCaseStartInput({
        requestId: 'req-after-drain',
        template: 'single',
        members: [{ id: 'm1', alias: 'A', profile: 'worker' }],
      }),
      project: { projectId: 'proj-a', root: harness.rootDir },
    }),
    ERROR_CODES.BUSY,
  );
  await rejectsContractError(
    () => harness.controlCase({
      actor,
      input: makeCaseResumeInput({
        requestId: 'req-ctrl-after-drain',
        caseId: started.case.id,
        expectedRevision: started.case.revision,
      }),
    }),
    ERROR_CODES.BUSY,
  );

  // 2) 提前完成路径：放行 runGate / disposeGate 后，第二次 disposeAll 登记长定时器并在完成后立即清理
  runGate.release();
  disposeGate.release();
  await harness.assertIdle({ timeoutMs: 2_000 });
  assert.equal(timers.activeCount(), 0);

  // 再测一次“任务在 disposeAll 等待期间提前结束”的长定时器释放
  const fastTimersGate = createGate();
  const fastHarness = createEngineHarness(t, {
    withSignals: false,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (_spec, _ctx, { finish }) => {
          await fastTimersGate.hold();
          finish({ status: 'completed', reason: 'completed', reportText: 'done' });
        },
      }),
    ],
  });
  await fastHarness.startCase({
    actor,
    input: makeCaseStartInput({
      requestId: 'req-dispose-early-1',
      template: 'single',
      members: [{ id: 'm1', alias: 'A', profile: 'worker' }],
    }),
    project: { projectId: 'proj-a', root: fastHarness.rootDir },
    workspace: { checkoutRoot: fastHarness.rootDir, cwd: fastHarness.rootDir, cwdRel: '', kind: 'direct', gitState: 'none' },
  });
  await fastTimersGate.entered;

  const disposePromise = fastHarness.engine.disposeAll({ timeoutMs: 60_000 });
  assert.ok(
    timers.created.some((item) => item.delay >= 30_000),
    'disposeAll 应注册长超时竞速定时器',
  );
  fastTimersGate.release();
  await disposePromise;
  assert.equal(
    timers.activeCount(),
    0,
    '任务提前完成后 disposeAll 必须清除竞速定时器',
  );
});

test('TD-P2-7 & TD-P3-6：reserveEndTurnHandover 校验 reuse/supportsImages，caseEngine.hasActiveHandle 与 scheduleLaunchBatch 日志脱敏', async (t) => {
  const seenRequests = [];
  const fakeDispatcher = {
    resolveAdapterForMember: (m) => m.adapter || 'agy-acp',
    buildSnapshotForMember: () => ({ snapshotVersion: 1 }),
    checkDriverForMember: async ({ request }) => {
      seenRequests.push(request);
      throw Object.assign(new Error('missing_cap'), { code: 'UNSUPPORTED', details: { reason: 'cap_check_ok' } });
    },
    prepareWorkspaceBeforeReserve: async () => null,
  };
  const hoRes = await reserveEndTurnHandover({
    store: { getCase: () => null },
    dispatcher: fakeDispatcher,
    caseRecord: {
      id: 'c-ho-cap',
      template: 'consult',
      state: 'running',
      segment: 1,
      remainingRuns: 3,
      config: { workspace: { mode: 'reuse' }, imagePaths: ['C:\\tmp\\a.png'] },
      members: [
        { id: 'm1', workerId: 'worker', role: 'advisor', purpose: 'implement', access: 'write' },
        { id: 'm2', workerId: 'worker', role: 'advisor', purpose: 'implement', access: 'write' },
      ],
      runs: [],
      workspaces: [],
      unresolvedRunIds: [],
    },
    run: { id: 'r1', memberId: 'm1', access: 'write', purpose: 'implement', segment: 1, input: {} },
    evaluation: { action: { action: 'handover', to: 'm2', nextStep: 'continue' }, currentDepth: 0 },
    instanceId: 'inst-1',
  });
  assert.equal(hoRes.ok, false);
  assert.equal(hoRes.code, 'cap_check_ok');
  assert.deepEqual(seenRequests, [{ supportsWorktree: true, supportsImages: true }]);

  // hasActiveHandle 反映真实句柄生命周期；scheduleLaunchBatch stderr 脱敏敏感字段
  const runGate = createGate();
  let capturedRunId = null;
  const stderrChunks = [];
  const writeMock = t.mock.method(process.stderr, 'write', (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  try {
    const harness = createEngineHarness(t, {
      withSignals: false,
      drivers: [
        createFakeDriver({
          id: 'agy-acp',
          onStart: async (spec, _ctx, { finish }) => {
            capturedRunId = spec.runId;
            await runGate.hold();
            finish({ status: 'completed', reason: 'completed', reportText: 'ok' });
          },
        }),
      ],
    });
    const started = await harness.startCase({
      actor: makeActor({ projectIds: ['proj-a'] }),
      input: makeCaseStartInput({
        requestId: 'req-active-handle-1',
        template: 'single',
        members: [{ id: 'm1', alias: 'A', profile: 'worker' }],
      }),
      project: { projectId: 'proj-a', root: harness.rootDir },
      workspace: { checkoutRoot: harness.rootDir, cwd: harness.rootDir, cwdRel: '', kind: 'direct', gitState: 'none' },
    });
    await runGate.entered;
    assert.equal(harness.engine.hasActiveHandle(capturedRunId), true);
    assert.equal(harness.engine.hasActiveHandle('run-missing'), false);
    runGate.release();
    await harness.assertIdle({ timeoutMs: 2_000 });
    assert.equal(harness.engine.hasActiveHandle(started.runs[0].id), false);

    // 触发 launchOneRun 未捕获异常以核验 scheduleLaunchBatch stderr 经过脱敏
    const errHarness = createEngineHarness(t, {
      withSignals: false,
      drivers: [createFakeDriver({ id: 'agy-acp' })],
    });
    const origGetCase = errHarness.store.getCase.bind(errHarness.store);
    let injected = false;
    errHarness.store.getCase = (...args) => {
      const stack = new Error().stack || '';
      if (!injected && stack.includes('launchOneRun') && !stack.includes('assertCaseAndRunCurrent')) {
        injected = true;
        throw new Error('boom api_key=sk-secret-launch-1234567890');
      }
      return origGetCase(...args);
    };
    await errHarness.startCase({
      actor: makeActor({ projectIds: ['proj-a'] }),
      input: makeCaseStartInput({
        requestId: 'req-launch-redact-1',
        template: 'single',
        members: [{ id: 'm1', alias: 'A', profile: 'worker' }],
      }),
      project: { projectId: 'proj-a', root: errHarness.rootDir },
      workspace: { checkoutRoot: errHarness.rootDir, cwd: errHarness.rootDir, cwdRel: '', kind: 'direct', gitState: 'none' },
    });
    await errHarness.assertIdle({ timeoutMs: 2_000 });
    const logged = stderrChunks.join('');
    assert.equal(logged.includes('sk-secret-launch-1234567890'), false, 'scheduleLaunchBatch stderr 必须脱敏');
    assert.match(logged, /stage=launch/);
  } finally {
    writeMock.mock.restore();
  }
});
