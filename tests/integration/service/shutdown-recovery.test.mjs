// Sidecar Service 终态信号唤醒（生产 wait-hub）、启动失败兜底、句柄单次释放与排空门禁集成测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWaitHub } from '../../../src/mcp/wait-hub.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { makeActor } from '../../support/builders.mjs';
import { waitFor } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

const ROOT_1 = makeActor({ subject: 'app-root:conv-boundary-1', conversationId: 'conv-boundary-1', projectIds: ['proj-1'] });

/**
 * 经生产 wait-hub（fs.watch + scanSignals）等待指定终态 .done 信号落盘并校验信号结构。
 */
async function waitForSignalViaHub(hub, signalId, { timeoutMs = 3_000 } = {}) {
  const targetIds = new Set([signalId]);
  hub.ensureWatcher();
  const immediate = hub.scanSignals(targetIds);
  if (immediate.has(signalId)) {
    return immediate.get(signalId);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let sub = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sub?.unsubscribe();
      reject(new Error(`wait-hub 等待信号超时（${timeoutMs}ms）：${signalId}`));
    }, timeoutMs);
    const finish = (sig) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sub?.unsubscribe();
      resolve(sig);
    };
    sub = hub.subscribe({
      getSignalIds: () => targetIds,
      onEvent: () => {
        const found = hub.scanSignals(targetIds);
        if (found.has(signalId)) {
          finish(found.get(signalId));
        }
      },
    });
    const afterSub = hub.scanSignals(targetIds);
    if (afterSub.has(signalId)) {
      finish(afterSub.get(signalId));
    }
  });
}

test('1. GPT deadlineAt 合法、派发→结算经生产 wait-hub 唤醒、启动失败落 unknown/adapter_start_error 与关停有界退出', async (t) => {
  const pendingGates = new Map();
  const capturedSpecs = new Map();
  let throwOnStart = false;

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-signal-',
    instanceId: 'inst-sig-1',
    withSignals: true,
    adapters: {
      'codex-gpt': {
        rawStart: (spec) => {
          capturedSpecs.set(spec.runId, spec);
          if (throwOnStart) {
            throwOnStart = false;
            throw new Error('simulated adapter start crash');
          }
          const gate = createGate();
          pendingGates.set(spec.runId, gate);
          return { done: gate.hold(), async dispose() {} };
        },
      },
      'agy-acp': {
        onStart: async (spec, _ctx, { finish }) => {
          capturedSpecs.set(spec.runId, spec);
          const gate = createGate();
          pendingGates.set(spec.runId, gate);
          finish(await gate.hold());
        },
      },
    },
  });
  h.registerBeforeDispose(() => {
    for (const gate of pendingGates.values()) gate.release({ status: 'cancelled', reason: 'cleanup' });
  });
  const hub = createWaitHub({ signalsDir: h.signalsDir });
  t.after(() => hub.close());

  const disp1 = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-sig-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: '正常任务' },
  });
  assert.equal(disp1.ok, true);
  const runId1 = disp1.data.runId;
  await waitFor(() => capturedSpecs.has(runId1), { label: 'run1 started' });
  const dl1 = capturedSpecs.get(runId1).deadlineAt;
  assert.equal(dl1 === null || Number.isSafeInteger(dl1), true);

  const wakePromise1 = waitForSignalViaHub(hub, runId1);
  pendingGates.get(runId1).release({ status: 'completed', reason: 'completed' });
  const wake1 = await wakePromise1;
  assert.equal(wake1.runId, runId1);
  assert.equal(wake1.status, 'completed');

  throwOnStart = true;
  const dispFail = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-sig-start-fail', projectId: 'proj-1', profile: 'gpt-expert', prompt: '启动失败任务' },
  });
  assert.equal(dispFail.ok, true);
  const failRunId = dispFail.data.runId;
  const wakeFail = await waitForSignalViaHub(hub, failRunId);
  assert.equal(wakeFail.runId, failRunId);
  assert.equal(wakeFail.status, 'unknown');
  assert.equal(h.store.getRun(failRunId).reason, 'adapter_start_error');
  await h.assertIdle();

  const dispHung = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-sig-hung', projectId: 'proj-1', profile: 'gpt-expert', prompt: '阻塞任务' },
  });
  assert.equal(dispHung.ok, true);
  const hungRunId = dispHung.data.runId;
  await waitFor(
    () => pendingGates.get(hungRunId)?.isEntered === true && h.service.getActiveHandleCount() === 1,
    { label: 'hung run entered active handle' },
  );
  const t0 = Date.now();
  await h.service.disposeAll({ timeoutMs: 80 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 60 && elapsed < 1000, `disposeAll 应按 80ms 有界等待挂起句柄后退出（实际 ${elapsed}ms）`);
  assert.equal(h.service.getActiveHandleCount(), 1, '挂起句柄未结算前应仍保留活跃句柄计数');
  pendingGates.get(hungRunId).release({ status: 'cancelled', reason: 'cleanup' });
  await h.assertIdle();
  await h.signals.flush(2000);
});

test('2. driver.start 同步抛错或返回非法句柄落 unknown/adapter_start_error；open_board 首屏 bootstrapOnly', async (t) => {
  const holdGates = new Map();
  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-start-fail-',
    instanceId: 'inst-start-1',
    adapters: {
      'codex-gpt': {
        rawStart: () => {
          throw new Error('sync-start-boom');
        },
      },
      'agy-acp': {
        rawStart: (spec) => {
          if (spec.input.prompt === 'invalid-handle' || spec.prompt === 'invalid-handle') return {};
          if (spec.input.prompt === 'sync-throw' || spec.prompt === 'sync-throw') throw new Error('acp-sync-boom');
          const gate = createGate();
          holdGates.set(spec.runId, gate);
          return { done: gate.hold(), async stop() {}, async dispose() {} };
        },
      },
    },
  });
  h.registerBeforeDispose(() => {
    for (const gate of holdGates.values()) gate.release({ status: 'cancelled', reason: 'cleanup' });
  });

  for (const [reqId, profile, prompt] of [
    ['req-start-gpt', 'gpt-expert', 'GPT 启动抛错'],
    ['req-start-invalid', 'worker', 'invalid-handle'],
    ['req-start-throw', 'worker', 'sync-throw'],
  ]) {
    const res = await h.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: reqId, projectId: 'proj-1', purpose: 'research', profile, prompt },
    });
    assert.equal(res.ok, true);
    await h.assertIdle();
    assert.equal(h.store.getRun(res.data.runId).status, 'unknown');
    assert.equal(h.store.getRun(res.data.runId).reason, 'adapter_start_error');
  }
  assert.equal(h.service.getActiveHandleCount(), 0);

  const validRuns = [];
  for (let i = 1; i <= 4; i += 1) {
    const disp = await h.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: `req-valid-${i}`, projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: `valid-${i}` },
    });
    assert.equal(disp.ok, true);
    validRuns.push(disp.data.runId);
  }
  await waitFor(() => validRuns.every((id) => holdGates.has(id)), { label: 'all 4 valid runs started' });
  holdGates.get(validRuns[0]).release({ status: 'completed', reason: 'completed' });
  holdGates.get(validRuns[1]).release({ status: 'completed', reason: 'completed' });
  await waitFor(() => h.service.getActiveHandleCount() === 2, { label: '2 active runs remaining' });

  const board = await h.call({ actor: ROOT_1, op: 'open_board', input: {} });
  assert.equal(board.ok, true);
  assert.equal(board.data.bootstrapOnly, true);
  assert.equal(board.data.nextCursor, null);
  assert.equal(board.data.activeRunCount, 2);
  assert.equal(board.data.runs.length, 3);
});

test('3. disposeAll 句柄单次去重、同步抛错兼容、释放期 BUSY 门禁与 drain 防重复置位', async (t) => {
  let dispose2Calls = 0;
  const h1 = createServiceHarness(t, {
    prefix: 'ovsr-svc-dispose-sync-',
    instanceId: 'inst-b202',
    adapters: {
      'codex-gpt': {
        rawStart: () => ({
          done: Promise.resolve({ status: 'completed', reason: 'completed', result: { preview: 'ok' } }),
          dispose() {
            dispose2Calls += 1;
            throw new Error('sync dispose boom');
          },
        }),
      },
      'agy-acp': {},
    },
  });
  const dispSync = await h1.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-b202-sync-throw', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'sync-throw' },
  });
  assert.equal(dispSync.ok, true);
  await h1.assertIdle();
  await h1.service.disposeAll({ timeoutMs: 1000 });
  assert.equal(dispose2Calls, 1, 'handle.dispose 仅应调用一次');

  let dispose1Calls = 0;
  const runGate = createGate();
  const disposeGate = createGate();
  const h2 = createServiceHarness(t, {
    prefix: 'ovsr-svc-dispose-dedup-',
    instanceId: 'inst-b202-b',
    adapters: {
      'codex-gpt': {
        onStart: async (_spec, _ctx, { finish, setDispose }) => {
          setDispose(() => {
            dispose1Calls += 1;
            return disposeGate.hold();
          });
          finish(await runGate.hold());
        },
      },
      'agy-acp': {},
    },
  });
  h2.registerBeforeDispose(() => {
    runGate.release({ status: 'cancelled', reason: 'cleanup' });
    disposeGate.release();
  });

  const d = await h2.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-b202-dedup', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'slow' },
  });
  assert.equal(d.ok, true);
  await waitFor(() => h2.service.getActiveHandleCount() === 1, { label: 'slow run registered' });
  runGate.release({ status: 'completed', reason: 'completed' });
  await disposeGate.entered;
  assert.equal(dispose1Calls, 1);

  await rejectsContractError(() => h2.drain({ ifInstanceId: 'inst-b202-b' }), ERROR_CODES.BUSY);

  const disposeTask = h2.service.disposeAll({ timeoutMs: 2000 });
  await waitFor(() => h2.call !== undefined && dispose1Calls === 1, { label: 'disposeAll joined' });
  assert.equal(dispose1Calls, 1, 'disposeAll 与 settlementTask 必须共享同一 dispose Promise');
  const blocked = await h2.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-blocked', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'blocked' },
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, ERROR_CODES.BUSY);

  disposeGate.release();
  await disposeTask;

  const d1 = await h2.drain({ ifInstanceId: 'inst-b202-b' });
  assert.equal(d1.draining, true);
  assert.equal(d1.instanceId, 'inst-b202-b');
  await rejectsContractError(() => h2.drain({ ifInstanceId: 'inst-b202-b' }), ERROR_CODES.BUSY);
});
