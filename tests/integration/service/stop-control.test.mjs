// Sidecar Service 停止控制集成测试：自然完成竞争、双停幂等、外部驱动诚实未停稳、全主体可停与 P1-10 requestId 原子预占。
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeActor } from '../../support/builders.mjs';
import { waitFor } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

const ROOT_ACTOR = makeActor({ subject: 'app-root:conv-int-1111', conversationId: 'conv-int-1111', projectIds: ['proj-1'] });
const BOARD_ACTOR = makeActor({ subject: 'app-board:conv-int-1111', conversationId: 'conv-int-1111', projectIds: ['proj-1'] });

test('1. stop 串行化：自然完成竞争不调 handle.stop、双停幂等且 stop(caseId) 诚实列出 external unresolvedRunIds', async (t) => {
  const holdGates = new Map();
  const stopCalls = [];

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-stop-race-',
    instanceId: 'inst-stop-1',
    adapters: {
      'codex-gpt': {
        onStart: async (spec, _ctx, { finish }) => {
          const gate = createGate();
          holdGates.set(spec.runId, gate);
          finish(await gate.hold());
        },
      },
      'agy-acp': {
        onStart: async (spec, _ctx, { finish, setStop }) => {
          const gate = createGate();
          holdGates.set(spec.runId, gate);
          setStop(() => {
            stopCalls.push(spec.runId);
          });
          finish(await gate.hold());
        },
      },
    },
  });
  h.registerBeforeDispose(() => {
    for (const gate of holdGates.values()) gate.release({ status: 'cancelled', reason: 'cleanup' });
  });

  // 自然完成 Run 后再 stop 不调用 handle.stop
  const race = await h.call({
    actor: ROOT_ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-stop-race', projectId: 'proj-1', purpose: 'research', profile: 'agy-expert', prompt: '自然完成' },
  });
  assert.equal(race.ok, true);
  await waitFor(() => holdGates.has(race.data.runId), { label: 'race run started' });
  holdGates.get(race.data.runId).release({ status: 'completed', reason: 'completed', result: { preview: '自然完成' } });
  await h.assertIdle();

  const raceStop = await h.call({ actor: BOARD_ACTOR, op: 'stop', input: { requestId: 'req-stop-race-1', runId: race.data.runId } });
  assert.equal(raceStop.ok, true);
  assert.equal(raceStop.data.status, 'completed');
  assert.equal(raceStop.data.stopping, false);
  assert.deepEqual(raceStop.data.unresolvedRunIds, []);
  assert.equal(stopCalls.length, 0, '已自然终结的 Run 不得再调用 handle.stop');

  // 双停幂等：第一次调用 handle.stop，第二次处于 stopping 不重复调用
  const impl = await h.call({
    actor: ROOT_ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-stop-acp', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: '可停任务' },
  });
  assert.equal(impl.ok, true);
  await waitFor(() => holdGates.has(impl.data.runId), { label: 'impl run started' });
  const firstStop = await h.call({ actor: BOARD_ACTOR, op: 'stop', input: { requestId: 'req-stop-acp-1', runId: impl.data.runId } });
  assert.equal(firstStop.ok, true);
  assert.equal(firstStop.data.status, 'stopping');
  assert.equal(firstStop.data.stopping, true);
  const secondStop = await h.call({ actor: BOARD_ACTOR, op: 'stop', input: { requestId: 'req-stop-acp-2', runId: impl.data.runId } });
  assert.equal(secondStop.ok, true);
  assert.equal(secondStop.data.status, 'stopping');
  assert.deepEqual(stopCalls, [impl.data.runId]);

  // 外部驱动（stop: 'external'）发起 stop(caseId) 时诚实列入 unresolvedRunIds
  const gptCase = await h.call({
    actor: ROOT_ACTOR,
    op: 'case',
    input: {
      action: 'start',
      requestId: 'req-stop-ext-case',
      projectId: 'proj-1',
      template: 'single',
      brief: '外部 GPT',
      members: [{ id: 'gpt', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
  });
  assert.equal(gptCase.ok, true);
  await waitFor(() => holdGates.has(gptCase.data.runId), { label: 'gpt case run started' });
  const caseStopRes = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-stop-ext-case-1', caseId: gptCase.data.caseId, expectedRevision: 1 },
  });
  assert.equal(caseStopRes.ok, true);
  assert.equal(caseStopRes.data.state, 'waiting');
  assert.deepEqual(caseStopRes.data.unresolvedRunIds, [gptCase.data.runId]);
});

test('2. 中立停止语义：原根 / 他根 / board_aux / board_global 均可停止 ACP Run', async (t) => {
  const OTHER_ROOT = makeActor({ subject: 'app-root:conv-int-other-2222', conversationId: 'conv-int-other-2222', projectIds: ['proj-1'] });
  const BOARD_AUX_OTHER_CONV = makeActor({ subject: 'app-board:conv-int-board-3333', conversationId: 'conv-int-board-3333', projectIds: ['proj-1'] });
  const BOARD_GLOBAL = makeActor({ subject: 'app-board:global', conversationId: null, projectIds: ['proj-1'] });

  const stopCalls = [];
  const holdGates = new Map();
  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-neutral-stop-',
    instanceId: 'inst-v4-stop',
    adapters: {
      'codex-gpt': {},
      'agy-acp': {
        onStart: async (spec, _ctx, { finish, setStop }) => {
          const gate = createGate();
          holdGates.set(spec.runId, gate);
          setStop(() => {
            stopCalls.push(spec.runId);
            gate.release({ status: 'cancelled', reason: 'cancelled' });
          });
          finish(await gate.hold());
        },
      },
    },
  });
  h.registerBeforeDispose(() => {
    for (const gate of holdGates.values()) gate.release({ status: 'cancelled', reason: 'cleanup' });
  });

  const cases = [
    { reqId: 'req-v4-owner', stopper: ROOT_ACTOR },
    { reqId: 'req-v4-other', stopper: OTHER_ROOT },
    { reqId: 'req-v4-aux', stopper: BOARD_AUX_OTHER_CONV },
    { reqId: 'req-v4-global', stopper: BOARD_GLOBAL },
  ];
  for (const c of cases) {
    const disp = await h.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: c.reqId, projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: 'stop test' },
    });
    assert.equal(disp.ok, true);
    const runId = disp.data.runId;
    await waitFor(() => holdGates.has(runId), { label: `${c.reqId} started` });
    const stopsBefore = stopCalls.length;

    const allowed = await h.call({ actor: c.stopper, op: 'stop', input: { requestId: `req-stop-${c.reqId}`, runId } });
    assert.equal(allowed.ok, true);
    assert.deepEqual(allowed.data.unresolvedRunIds, []);
    await h.assertIdle();
    assert.equal(stopCalls.length, stopsBefore + 1);
    assert.equal(h.store.getRun(runId).status, 'cancelled');
  }
});

test('3. P1-10 overseer_stop requestId 原子预占与幂等：缺号拒接、阻断抢号、原地定稿、重放不误停新段、换目标报冲突', async (t) => {
  const stopHoldGate = createGate();
  let holdFirstStop = true;
  const holdGates = new Map();
  let startCount = 0;

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-stop-idem-',
    instanceId: 'inst-stop-idem',
    adapters: {
      'agy-acp': {
        onStart: async (spec, _ctx, { finish, setStop }) => {
          startCount += 1;
          const gate = createGate();
          holdGates.set(spec.runId, gate);
          setStop(async () => {
            if (holdFirstStop) {
              holdFirstStop = false;
              await stopHoldGate.hold();
            }
            gate.release({ status: 'cancelled', reason: 'stopped' });
          });
          finish(await gate.hold());
        },
      },
    },
  });
  h.registerBeforeDispose(() => {
    stopHoldGate.release();
    for (const gate of holdGates.values()) gate.release({ status: 'cancelled', reason: 'cleanup' });
  });

  const missingReq = await h.call({ actor: BOARD_ACTOR, op: 'stop', input: { caseId: 'case-nonexistent' } });
  assert.equal(missingReq.ok, false);
  assert.equal(missingReq.error.code, 'INVALID_INPUT');

  const started = await h.call({
    actor: ROOT_ACTOR,
    op: 'case',
    input: {
      action: 'start',
      requestId: 'req-idem-start-1',
      projectId: 'proj-1',
      template: 'consult',
      brief: '幂等与原子预占停止测试',
      members: [{ id: 'a', profile: 'worker' }],
      maxRuns: 4,
    },
  });
  assert.equal(started.ok, true);
  const caseId = started.data.caseId;
  await waitFor(() => startCount === 1, { label: 'seg 1 run started' });

  const stopPromise = h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-idem-stop-1', caseId, expectedRevision: 1 },
  });
  await stopHoldGate.entered;

  const pendingQuery = await h.call({ actor: ROOT_ACTOR, op: 'query', input: { view: 'request', requestId: 'req-idem-stop-1' } });
  assert.equal(pendingQuery.ok, true);
  assert.equal(pendingQuery.data.pending, true);

  const hijackDispatch = await h.call({
    actor: ROOT_ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-idem-stop-1', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: '抢号' },
  });
  assert.equal(hijackDispatch.ok, false);
  assert.equal(hijackDispatch.error.code, 'REQUEST_CONFLICT');

  const hijackCase = await h.call({
    actor: ROOT_ACTOR,
    op: 'case',
    input: { action: 'pause', requestId: 'req-idem-stop-1', caseId, expectedRevision: 2 },
  });
  assert.equal(hijackCase.ok, false);
  assert.equal(hijackCase.error.code, 'REQUEST_CONFLICT');

  stopHoldGate.release();
  const firstStop = await stopPromise;
  assert.equal(firstStop.ok, true);
  assert.equal(firstStop.data.pending, undefined);
  assert.equal(firstStop.data.requestId, 'req-idem-stop-1');
  assert.equal(firstStop.data.state, 'waiting');
  assert.equal(firstStop.data.segment, 1);
  assert.equal(firstStop.data.revision, 2);
  await h.assertIdle();

  const reqRec = await h.call({ actor: ROOT_ACTOR, op: 'query', input: { view: 'request', requestId: 'req-idem-stop-1' } });
  assert.equal(reqRec.ok, true);
  assert.equal(reqRec.data.pending, undefined);
  assert.deepEqual(reqRec.data, firstStop.data);

  const resumed = await h.call({
    actor: ROOT_ACTOR,
    op: 'case',
    input: { action: 'resume', requestId: 'req-idem-resume-1', caseId, expectedRevision: 2, next: 'continue', message: '继续第二段' },
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.data.segment, 2);
  assert.equal(resumed.data.state, 'running');
  await waitFor(() => startCount === 2, { label: 'seg 2 run started' });
  const seg2RunsBefore = startCount;

  const otherRoot = makeActor({ subject: 'app-root:conv-idem-other', conversationId: 'conv-idem-other', projectIds: ['proj-1'] });
  const replayedStop = await h.call({
    actor: otherRoot,
    op: 'stop',
    input: { requestId: 'req-idem-stop-1', caseId, expectedRevision: 1 },
  });
  assert.equal(replayedStop.ok, true);
  assert.deepEqual(replayedStop.data, firstStop.data);
  const caseAfterReplay = h.store.getCase(caseId);
  assert.equal(caseAfterReplay.state, 'running', '幂等重放严禁误停已恢复的新段');
  assert.equal(caseAfterReplay.segment, 2);
  assert.equal(startCount, seg2RunsBefore);

  const conflictCase = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-idem-stop-1', caseId: 'case-other', expectedRevision: 1 },
  });
  assert.equal(conflictCase.ok, false);
  assert.equal(conflictCase.error.code, 'REQUEST_CONFLICT');

  const conflictRev = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-idem-stop-1', caseId, expectedRevision: 3 },
  });
  assert.equal(conflictRev.ok, false);
  assert.equal(conflictRev.error.code, 'REQUEST_CONFLICT');

  const seg2Run = caseAfterReplay.runs.find((r) => r.segment === 2);
  assert.ok(seg2Run);
  const conflictKind = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-idem-stop-1', runId: seg2Run.id },
  });
  assert.equal(conflictKind.ok, false);
  assert.equal(conflictKind.error.code, 'REQUEST_CONFLICT');

  const runStop1 = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-idem-run-stop-1', runId: seg2Run.id },
  });
  assert.equal(runStop1.ok, true);
  assert.equal(runStop1.data.requestId, 'req-idem-run-stop-1');
  const runStopReplay = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-idem-run-stop-1', runId: seg2Run.id },
  });
  assert.equal(runStopReplay.ok, true);
  assert.deepEqual(runStopReplay.data, runStop1.data);
  const runStopConflict = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-idem-run-stop-1', runId: 'run-other-id' },
  });
  assert.equal(runStopConflict.ok, false);
  assert.equal(runStopConflict.error.code, 'REQUEST_CONFLICT');
});

test('TD-P1-7：已显式 release 的 unknown Run 调用 stop(runId) 与 stop(caseId) 均零回流 unresolvedRunIds', async (t) => {
  const h = createServiceHarness(t, {
    prefix: 'ovsr-stop-released-unknown-',
    instanceId: 'inst-stop-rel-unk',
    adapters: {
      'codex-gpt': {
        onStart: async (_spec, _ctx, { finish }) => {
          finish({ status: 'unknown', reason: 'connection_lost', message: '连接中断待核实' });
        },
      },
    },
  });

  const started = await h.call({
    actor: ROOT_ACTOR,
    op: 'dispatch',
    input: { requestId: 'req-unk-rel-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: '模拟 unknown' },
  });
  assert.equal(started.ok, true);
  await h.assertIdle();

  const { caseId, runId } = started.data;
  const runBefore = h.store.getRun(runId, { viewer: 'internal_gather' });
  assert.equal(runBefore.status, 'unknown');
  assert.equal(runBefore.releasedAt, null);

  // 未释放前调 stop(runId) 必须诚实返回 unresolvedRunIds: [runId]
  const stopBeforeRel = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-stop-before-rel', runId },
  });
  assert.equal(stopBeforeRel.ok, true);
  assert.deepEqual(stopBeforeRel.data.unresolvedRunIds, [runId]);

  // 显式 release 后再次调 stop(runId) 与 stop(caseId)，unresolvedRunIds 均必须为空数组（零回流）
  const cBefore = h.store.getCase(caseId);
  const relRes = await h.call({
    actor: ROOT_ACTOR,
    op: 'case',
    input: {
      action: 'release',
      requestId: 'req-rel-unk-ok',
      caseId,
      expectedRevision: cBefore.revision,
      runId,
      confirmedStopped: true,
      note: '已核实进程退出',
    },
  });
  assert.equal(relRes.ok, true);

  const stopRunAfterRel = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-stop-run-after-rel', runId },
  });
  assert.equal(stopRunAfterRel.ok, true);
  assert.equal(stopRunAfterRel.data.status, 'unknown');
  assert.equal(stopRunAfterRel.data.stopping, false);
  assert.deepEqual(stopRunAfterRel.data.unresolvedRunIds, [], '已释放 unknown 不得在 stopRun 回执中回流');

  const stopCaseAfterRel = await h.call({
    actor: BOARD_ACTOR,
    op: 'stop',
    input: { requestId: 'req-stop-case-after-rel', caseId },
  });
  assert.equal(stopCaseAfterRel.ok, true);
  assert.deepEqual(stopCaseAfterRel.data.unresolvedRunIds, []);
});
