// tests/unit/sidecar/case-engine-idle.test.mjs — waitForIdle() 与 disposeAll() 竞速定时器释放、超时与 draining 语义单测。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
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
