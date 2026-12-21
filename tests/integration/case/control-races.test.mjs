// 控制面竞态、同步 reserveRuns 拦截、STALE_CONTROL、stop 冻结/级联与诚实停稳集成测试（零真实 Git/stdio、零静态能力覆写）。
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { isValidSignalFile } from '../../../src/sidecar/signals.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

function readCliFlagValue(args, flagName) {
  if (!Array.isArray(args)) return null;
  const prefix = `${flagName}=`;
  for (let i = 0; i < args.length; i += 1) {
    const item = String(args[i]);
    if (item.startsWith(prefix)) return item.slice(prefix.length);
    if (item === flagName && i + 1 < args.length) return String(args[i + 1]);
  }
  return null;
}

test('pause 先于末答保持盲审封存，不写广播也不自动返工 @race @blind', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-pause-first-');
  const r2Gate = createGate();
  let r1Done = false;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: 'V1' });
            return;
          }
          if (spec.memberId === 'r1') {
            finish({ status: 'completed', reportText: 'CASE_A_R1_SECRET 需要修改' });
            r1Done = true;
            return;
          }
          await r2Gate.hold();
          finish({ status: 'completed', reportText: 'CASE_A_R2_SECRET 需要修改' });
        },
      }),
    ],
  });
  t.after(() => {
    r2Gate.release();
  });

  const aRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-race-a',
      template: 'review_loop',
      brief: 'pause 先于末答测试',
      projectPath: projectDir,
      maxRuns: 4,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  const caseAId = aRes.receipt.caseId;
  await waitFor(() => r1Done, { label: 'caseA r1 done' });
  const midA = h.store.getCase(caseAId, { viewer: 'external' });
  await h.controlCase({
    input: { action: 'pause', requestId: 'req-pause-a', caseId: caseAId, expectedRevision: midA.revision, reason: 'host_paused' },
  });
  r2Gate.release();
  await h.assertIdle();

  const afterA = h.store.getCase(caseAId, { viewer: 'external' });
  assert.equal(afterA.state, 'waiting');
  assert.equal(afterA.reason, 'host_paused');
  assert.equal(afterA.blindReviewPending, true);
  assert.equal(afterA.posts.filter((p) => p.kind === 'broadcast').length, 0);
  assert.equal(afterA.posts.filter((p) => p.kind === 'reply').length, 2);
  assert.equal(afterA.posts.filter((p) => p.kind === 'reply').every((p) => p.blindPending === true), true);
  assert.equal(afterA.runs.filter((r) => r.input?.phase === 'rework').length, 0);
});

test('同步 reserveRuns 拦截窗口：返工预留后发送前 pause，保留广播并退回额度 @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-reserve-');
  let i2Launched = false;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'author' && spec.input?.phase === 'rework') {
            i2Launched = true;
            finish({ status: 'completed', reportText: 'SHOULD_NOT_RUN' });
            return;
          }
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: 'V1' });
            return;
          }
          finish({
            status: 'completed',
            reportText: `CASE_B_${spec.memberId} 需要修改\n\n\`\`\`ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n\`\`\``,
          });
        },
      }),
    ],
  });

  const origCommit = h.store.commitRunSettlementAndAdvance.bind(h.store);
  let pausedOnI2Reserve = false;
  t.after(() => {
    h.store.commitRunSettlementAndAdvance = origCommit;
  });

  const caseBStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-race-b',
      template: 'review_loop',
      brief: '汇合先于 pause 测试',
      projectPath: projectDir,
      maxRuns: 6,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  const caseBId = caseBStart.receipt.caseId;

  // 在单事务原子提交 I2 预留后、异步启动微任务前立即模拟并发 pause 抵达
  h.store.commitRunSettlementAndAdvance = (args) => {
    const result = origCommit(args);
    if (result?.case?.id === caseBId && result.reservedRuns?.some((r) => r.input?.phase === 'rework') && !pausedOnI2Reserve) {
      pausedOnI2Reserve = true;
      const snap = h.store.getCase(caseBId, { viewer: 'internal_gather' });
      h.store.controlCase({
        input: { action: 'pause', requestId: 'req-pause-b-after-gather', caseId: caseBId, expectedRevision: snap.revision, reason: 'paused_after_gather' },
      });
    }
    return result;
  };
  await h.assertIdle();
  h.store.commitRunSettlementAndAdvance = origCommit;

  assert.equal(pausedOnI2Reserve, true);
  assert.equal(i2Launched, false);
  const afterB = h.store.getCase(caseBId, { viewer: 'external' });
  assert.equal(afterB.state, 'waiting');
  assert.equal(afterB.blindReviewPending, false);
  assert.equal(afterB.posts.filter((p) => p.kind === 'broadcast').length, 1);
  const cancelledI2 = afterB.runs.find((r) => r.input?.phase === 'rework');
  assert.ok(cancelledI2);
  assert.equal(cancelledI2.status, 'cancelled');
  assert.equal(cancelledI2.reason, 'cancelled_before_send');
  assert.equal(afterB.remainingRuns, 3);
});

test('close(acceptVersion) 与 resume(next=rework) 同 revision 竞争互拒 STALE_CONTROL @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-stale-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, _ctx, { finish }) => {
          finish({ status: 'completed', reportText: spec.memberId === 'author' ? 'V1' : '通过，无需修改。' });
        },
      }),
    ],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-stale-seed',
      template: 'review_loop',
      brief: 'STALE_CONTROL 测试',
      projectPath: projectDir,
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const snap = h.store.getCase(started.receipt.caseId, { viewer: 'external' });
  await h.controlCase({
    input: {
      action: 'close',
      requestId: 'req-close-stale',
      caseId: snap.id,
      expectedRevision: snap.revision,
      acceptVersion: snap.currentV,
    },
  });
  await rejectsContractError(
    () => h.resume({
      requestId: 'req-resume-stale',
      caseId: snap.id,
      expectedRevision: snap.revision,
      next: 'rework',
    }),
    ERROR_CODES.STALE_CONTROL,
  );
});

test('父 Run 轮内等待期间 stopRun(parent) 防死锁 runQueues 且级联中断子 Run @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-cascade-');
  const inlineWorkersState = buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, slots: { worker: { inlinePeer: true } } }),
    { source: 'file' },
  );
  const childStartedGate = createGate();
  const parentStoppedGate = createGate();
  let childStoppedByCascade = false;
  let parentStopped = false;
  let h;

  h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: inlineWorkersState,
    peerServerConfig: { port: 49999, instanceId: 'inst-test-1' },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish, setStop }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'm1' && !spec.input?.inline) {
            setStop(() => {
              parentStopped = true;
              parentStoppedGate.enter();
              finish({ status: 'cancelled', reason: 'parent_stopped' });
            });
            const peerToken = readCliFlagValue(spec.mcpServers?.[0]?.args, '--peer-token');
            const askPromise = h.engine.handlePeerAsk({
              instanceId: 'inst-test-1',
              runId: spec.runId,
              peerToken,
              to: 'm2',
              question: '父停子随',
              timeoutMs: 10_000,
            });
            await childStartedGate.entered;
            const res = await askPromise;
            assert.equal(res.ok, false);
            assert.equal(res.error.code, 'PARENT_STOPPED');
            await parentStoppedGate.entered;
            return;
          }
          childStartedGate.enter();
          setStop(() => {
            childStoppedByCascade = true;
            finish({ status: 'cancelled', reason: 'parent_stopped' });
          });
        },
      }),
    ],
  });
  t.after(() => {
    parentStoppedGate.enter();
  });

  const rStop = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-inline-stop-1',
      template: 'salon',
      startMode: 'sequential',
      peerMode: 'inline',
      maxRuns: 4,
      brief: '父停止防死锁级联测试',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await childStartedGate.entered;
  const parentRun = h.store.getCase(rStop.receipt.caseId).runs.find((r) => r.memberId === 'm1');
  const stopRes = await h.engine.stopRun({ runId: parentRun.id, reason: 'user_stop' });
  await h.assertIdle();

  assert.equal(childStoppedByCascade, true);
  assert.equal(parentStopped, true);
  assert.equal(stopRes.cascadedChildRunIds.length, 1);
  assert.deepEqual(stopRes.unresolvedRunIds, []);
});

test('stopRun(parent) 同步冻结阻断新问询并诚实归入未停稳 unresolvedRunIds @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-freeze-');
  const workersV2 = buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, slots: { worker: { inlinePeer: true } } }),
    { source: 'file' },
  );
  const parentReadyGate = createGate();
  const childStartedGate = createGate();
  const childStopGate = createGate();
  let parentPeerToken = null;
  let parentRunId = null;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: workersV2,
    peerServerConfig: { port: 49999, instanceId: 'inst-test-1' },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish, setStop }) => {
          if (spec.memberId === 'm1' && !spec.input?.inline) {
            parentRunId = spec.runId;
            parentPeerToken = readCliFlagValue(spec.mcpServers?.[0]?.args, '--peer-token');
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
            // stop 返回但未 settle done，验证 unresolvedRunIds 诚实披露
            setStop(() => {});
            parentReadyGate.enter();
            return;
          }
          childStartedGate.enter();
          setStop(async () => {
            await childStopGate.hold();
            finish({ status: 'cancelled', reason: 'parent_stopped' });
          });
        },
      }),
    ],
  });
  t.after(() => {
    childStopGate.release();
  });

  await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p19-freeze',
      template: 'salon',
      startMode: 'sequential',
      peerMode: 'inline',
      maxRuns: 4,
      brief: 'STOP_FREEZE_CASE',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await parentReadyGate.entered;
  void h.engine.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: parentRunId,
    peerToken: parentPeerToken,
    to: 'm2',
    question: '子问询挂起',
    timeoutMs: 10_000,
  });
  await childStartedGate.entered;

  const stopParentPromise = h.engine.stopRun({ runId: parentRunId, reason: 'user_stop' });
  const blockedAsk = await h.engine.handlePeerAsk({
    instanceId: 'inst-test-1',
    runId: parentRunId,
    peerToken: parentPeerToken,
    to: 'm2',
    question: '停止中偷插新问询',
    timeoutMs: 5_000,
  });
  assert.equal(blockedAsk.ok, false);
  assert.equal(blockedAsk.error.code, 'PARENT_STOPPED');
  childStopGate.release();
  const stopParentOut = await stopParentPromise;
  assert.ok(stopParentOut.unresolvedRunIds.includes(parentRunId));
});

test('stopCase 对 codex-gpt（external）归入 unresolvedRunIds；stopRun 区分 stop_unsupported 与 handle_missing', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-stop-cap-');
  const codexStartedGate = createGate();
  const codexHoldGate = createGate();
  const hermesStartedGate = createGate();
  const hermesHoldGate = createGate();

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({ id: 'agy-acp' }),
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (_spec, _ctx, { finish }) => {
          codexStartedGate.enter();
          await codexHoldGate.hold();
          finish({ status: 'completed', reportText: 'gpt done' });
        },
      }),
      createFakeDriver({
        id: 'hermes-acp',
        omitStop: true,
        onStart: async (_spec, _ctx, { finish }) => {
          hermesStartedGate.enter();
          await hermesHoldGate.hold();
          finish({ status: 'completed', reportText: 'hermes done' });
        },
      }),
    ],
  });
  t.after(() => {
    codexHoldGate.release();
    hermesHoldGate.release();
  });

  // 1) stopCase 对 codex-gpt（真实 stop: 'external'）诚实归入 unresolvedRunIds
  const extRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p19-ext',
      template: 'single',
      brief: '不可中断外部驱动',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
  });
  await codexStartedGate.entered;
  const extStop = await h.engine.stopCase({ caseId: extRes.receipt.caseId, reason: 'stop_ext' });
  assert.deepEqual(extStop.stoppedRunIds, []);
  assert.deepEqual(extStop.unresolvedRunIds, [extRes.receipt.runId]);
  assert.equal((await h.engine.stopRun({ runId: extRes.receipt.runId, reason: 'user_stop' })).reason, 'stop_unsupported');
  codexHoldGate.release();
  await h.assertIdle();

  // 2) hermes-acp（真实 stop: 'protocol'）但句柄缺 stop() -> stop_unsupported
  const workersStateHermes = buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, slots: { worker: { adapter: 'hermes-acp' } } }),
    { source: 'file' },
  );
  const hStart = await h.startCase({
    workersState: workersStateHermes,
    input: {
      action: 'start',
      requestId: 'req-b1-stop-hermes-nostop',
      template: 'single',
      brief: 'handle without stop fn',
      projectPath: projectDir,
      members: [{ id: 'h1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await hermesStartedGate.entered;
  assert.equal((await h.engine.stopRun({ runId: hStart.receipt.runId, reason: 'user_stop' })).reason, 'stop_unsupported');
  hermesHoldGate.release();
  await h.assertIdle();

  // 3) hermes-acp 且句柄缺失 -> handle_missing
  const orphanCase = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-b1-stop-missing',
      template: 'single',
      brief: 'handle missing test',
      projectPath: projectDir,
      members: [{ id: 'h2', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'proj-b1', root: projectDir },
    initialRuns: [{ memberId: 'h2', purpose: 'research', access: 'read', adapter: 'hermes-acp' }],
  });
  assert.equal((await h.engine.stopRun({ runId: orphanCase.runs[0].id, reason: 'user_stop' })).reason, 'handle_missing');
});

test('single 发送前 stopRun 取消 Run、退回预算、关闭 Case 并发射段级 .done 信号 @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-before-send-');
  let probeCall = 0;
  const probe2Gate = createGate();
  t.after(() => {
    probe2Gate.release();
  });

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        probe: async () => {
          probeCall += 1;
          if (probeCall === 2) {
            await probe2Gate.hold();
          }
          return { id: 'agy-acp', available: true, reason: null, warnings: [] };
        },
        onStart: async () => {
          throw new Error('SHOULD_NOT_START_AFTER_STOP_BEFORE_SEND');
        },
      }),
    ],
  });

  const sRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-fp3-r3-single',
      template: 'single',
      maxRuns: 1,
      brief: 'single 发送前取消',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await probe2Gate.entered;
  await h.engine.stopRun({ runId: sRes.receipt.runId, reason: 'user_cancel' });
  probe2Gate.release();
  await h.assertIdle();

  const closedSingle = h.store.getCase(sRes.receipt.caseId);
  assert.equal(closedSingle.runs[0].status, 'cancelled');
  assert.equal(closedSingle.runs[0].reason, 'cancelled_before_send');
  assert.equal(closedSingle.remainingRuns, 1);
  assert.equal(closedSingle.state, 'closed');
  await h.signals.flush(1000);
  assert.equal(
    await isValidSignalFile(path.join(h.signalsDir, `${closedSingle.id}.s1.done`), `${closedSingle.id}.s1`, h.signalsDir),
    true,
  );
});

test('stopRun 与含 ask_peer/ask_human 的 completed 竞争：保留原文与终态，不启后继且不自动关闭 @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-stop-complete-');
  const askReadyGate = createGate();
  const askHumanReadyGate = createGate();
  const askHumanStopGate = createGate();

  // 1) ask_peer 竞争
  const hPeer = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish, setStop }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'm1') {
            setStop(() => {
              finish({ status: 'completed', reportText: '竞态完成原文\n\n```ovsr-action\n{"action":"ask_peer","to":["m2"],"question":"不应发出"}\n```' });
            });
            askReadyGate.enter();
            return;
          }
          throw new Error('SUCCESSOR_RUN_MUST_NOT_LAUNCH');
        },
      }),
    ],
  });

  const startPeer = await hPeer.startCase({
    input: {
      action: 'start',
      requestId: 'req-p19-ask_peer',
      template: 'salon',
      startMode: 'sequential',
      maxRuns: 4,
      brief: 'stop 撞 ask_peer',
      projectPath: projectDir,
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'], canHandover: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await askReadyGate.entered;
  const peerRunId = hPeer.store.getCase(startPeer.receipt.caseId).runs[0].id;
  await hPeer.engine.stopRun({ runId: peerRunId, reason: 'stop_race' });
  await hPeer.assertIdle();
  const afterPeer = hPeer.store.getCase(startPeer.receipt.caseId);
  assert.equal(afterPeer.state, 'waiting');
  assert.equal(afterPeer.runs.length, 1);
  assert.equal(afterPeer.runs[0].status, 'completed');
  assert.ok(hPeer.store.readArtifact({ runId: peerRunId, kind: 'report' }).content.includes('竞态完成原文'));

  // 2) single 停止竞争撞上 ask_human -> 转 waiting，严禁自动关闭
  const hHuman = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish, setStop }) => {
          await ctx.beforeSend({ sessionId: `n3-${spec.runId}` });
          setStop(async () => {
            await askHumanStopGate.hold();
            finish({ status: 'completed', reportText: '需要人工决定\n\n```ovsr-action\n{"action":"ask_human","question":"选方案A还是B？"}\n```' });
          });
          askHumanReadyGate.enter();
        },
      }),
    ],
  });
  t.after(() => {
    askHumanStopGate.release();
  });

  const startHuman = await hHuman.startCase({
    input: {
      action: 'start',
      requestId: 'req-fin-n3-askhuman',
      template: 'single',
      brief: 'single 停止撞 ask_human',
      projectPath: projectDir,
      members: [{ id: 'w1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await askHumanReadyGate.entered;
  const stopP = hHuman.engine.stopRun({ runId: startHuman.receipt.runId, reason: 'stop_race_ask_human' });
  askHumanStopGate.release();
  await stopP;
  await hHuman.assertIdle();
  const afterHuman = hHuman.store.getCase(startHuman.receipt.caseId);
  assert.equal(afterHuman.state, 'waiting');
  assert.equal(afterHuman.reason, 'ask_human');
});

test('父 Run 已 completed，交棒在异步重挂期间被 stopRun(parent) 拦停，零 handover 帖与零后继 Run @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-ho-stop-');
  const wtBaseDir = withTempDir(t, 'ovsr-race-ho-wt-');
  const attachHoldGate = createGate();
  let successorStarted = false;
  const fakeWtMgr = {
    async prepareWorktree() {
      return { worktreePath: path.join(wtBaseDir, 'wt-p19-ho'), worktreeCwd: path.join(wtBaseDir, 'wt-p19-ho'), cwdRel: '', repoKey: 'repo:p19ho', baseline: { commitRef: 'abc123' }, worktreeLifecycle: {} };
    },
    async attachExistingWorktree() {
      await attachHoldGate.hold();
      return { worktreeCwd: path.join(wtBaseDir, 'wt-p19-ho'), repoKey: 'repo:p19ho' };
    },
  };

  const h = createEngineHarness(t, {
    worktreeManager: fakeWtMgr,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `ho-${spec.runId}` });
          if (spec.memberId === 'm1') {
            finish({ status: 'completed', reportText: '父完成交棒原文\n\n```ovsr-action\n{"action":"handover","to":"m2","nextStep":"继续收尾"}\n```' });
            return;
          }
          successorStarted = true;
          finish({ status: 'completed', reportText: 'successor should never start' });
        },
      }),
    ],
  });
  t.after(() => {
    attachHoldGate.release();
  });

  const hoStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-fin-p19-ho',
      template: 'review_loop',
      maxRuns: 4,
      workspace: { mode: 'worktree' },
      brief: '交棒重挂期间被 stopRun(parent) 拦停',
      projectPath: projectDir,
      members: [
        { id: 'm1', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['m2'] },
        { id: 'm2', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await attachHoldGate.entered;
  const parentRunId = h.store.getCase(hoStart.receipt.caseId).runs[0].id;
  assert.equal(h.store.getRun(parentRunId).status, 'completed');
  const stopPromise = h.engine.stopRun({ runId: parentRunId, reason: 'stop_during_ho' });
  attachHoldGate.release();
  const stopRes = await stopPromise;
  await h.assertIdle();

  assert.equal(stopRes.status, 'completed');
  assert.deepEqual(stopRes.unresolvedRunIds, []);
  const afterHo = h.store.getCase(hoStart.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(afterHo.state, 'waiting');
  assert.equal(afterHo.runs.length, 1);
  assert.equal(afterHo.posts.some((p) => p.kind === 'handover'), false);
  assert.equal(successorStarted, false);
});

test('pause→resume(segment=2) 期间旧段异步建树失败绝不把新段打回 waiting @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-race-old-prep-');
  const wtBaseDir = withTempDir(t, 'ovsr-race-old-wt-');
  const oldPrepGate = createGate();
  let wtPrepCall = 0;
  const fakeWtMgr = {
    async prepareWorktree() {
      wtPrepCall += 1;
      if (wtPrepCall === 1) {
        await oldPrepGate.hold();
      }
      return { worktreePath: path.join(wtBaseDir, 'wt-ok'), worktreeCwd: path.join(wtBaseDir, 'wt-ok'), cwdRel: '', repoKey: 'repo:p18', baseline: { commitRef: 'abc123' }, worktreeLifecycle: {} };
    },
    async attachExistingWorktree() {
      return { worktreeCwd: path.join(wtBaseDir, 'wt-ok'), repoKey: 'repo:p18' };
    },
  };

  const holdSeg2Gate = createGate();
  const h = createEngineHarness(t, {
    worktreeManager: fakeWtMgr,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (_spec, _ctx, { finish }) => {
          await holdSeg2Gate.hold();
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });
  t.after(() => {
    oldPrepGate.fail(new Error('cleanup'));
    holdSeg2Gate.release();
  });

  const startP = h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p18-seg',
      template: 'review_loop',
      workspace: { mode: 'worktree' },
      brief: 'pause resume 保护新段',
      projectPath: projectDir,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await oldPrepGate.entered;
  const caseId = h.store.listCases().cases[0].id;
  const paused = await h.controlCase({
    input: { action: 'pause', requestId: 'req-p18-pause', caseId, expectedRevision: 1 },
  });
  const resumed = await h.resume({
    requestId: 'req-p18-resume',
    caseId: paused.receipt.caseId,
    expectedRevision: paused.receipt.revision,
    next: 'continue',
  });
  assert.equal(resumed.receipt.segment, 2);
  assert.equal(resumed.case.state, 'running');

  const started = await startP;
  assert.equal(started.runs.length, 1);
  oldPrepGate.fail(new Error('old_segment_git_worktree_failed'));
  await waitFor(() => {
    const r1 = h.store.getRun(started.runs[0].id);
    return r1?.status === 'failed';
  }, { label: 'old segment I1 settled failed' });
  const seg2After = h.store.getCase(paused.receipt.caseId);
  assert.equal(seg2After.segment, 2);
  assert.equal(seg2After.state, 'running', '旧段建树失败绝不得把新段打回 waiting');
  holdSeg2Gate.release();
  await h.assertIdle();
});
