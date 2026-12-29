// tests/unit/sidecar/case-engine-w1b-fixes.test.ts — W1B 缺陷 1 / 4 / 5 回归单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  normalizeSingleDispatch,
  type SignalsPort,
  type StopEvidence,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createSignalsStore, foldPathKey } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { CaseEngine } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeWorkspace(cwd: string): WorkspaceProbeResult {
  const folded = foldPathKey(cwd);
  return {
    cwd,
    checkoutRoot: cwd,
    checkoutKey: `dir:${folded}`,
    repoKey: `dir:${folded}`,
    cwdRel: '.',
    gitState: 'non_git',
  };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitUntil 超时（${timeoutMs}ms）。`);
}

test('缺陷 1 回归：写产物期间到达 stop() 且返回 descendants_unverified 时串行收口、账本与回执零分裂且保留占位', async () => {
  const dir = makeTempDir('ovsr-fix1-artifact-stop-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signalsDir = path.join(dir, 'signals');

  try {
    let artifactEntered!: () => void;
    const artifactEnteredPromise = new Promise<void>((r) => {
      artifactEntered = r;
    });
    let releaseArtifact!: () => void;
    const artifactGate = new Promise<void>((r) => {
      releaseArtifact = r;
    });

    let stopStarted!: () => void;
    const stopStartedPromise = new Promise<void>((r) => {
      stopStarted = r;
    });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((r) => {
      releaseStop = r;
    });

    const unsettledEv: StopEvidence = {
      protocolStop: false,
      forced: true,
      killExit: 0,
      exitSeen: true,
      closeSeen: true,
      residualRisk: 'descendants_unverified',
    };

    const driver = createFakeDriver({
      id: 'fake-artifact-race',
      defaultScript: {
        autoSettle: false,
        onStop: async () => {
          stopStarted();
          await stopGate;
          return unsettledEv;
        },
      },
    });
    const registry = new DriverRegistry().registerAdapter(driver);

    const engine = new CaseEngine({
      instanceId: 'sc-fix1-1',
      store,
      drivers: registry,
      signals: createSignalsStore(signalsDir),
      artifactWriter: {
        async writeReport(runId, content) {
          artifactEntered();
          await artifactGate;
          const file = path.join(dir, `${runId}.md`);
          fs.writeFileSync(file, content, 'utf8');
          return file;
        },
      },
    });

    const plan = normalizeSingleDispatch({
      brief: 'artifact stop concurrency',
      adapter: 'fake-artifact-race',
      purpose: 'implement',
      sessionKey: 'sess-fix1-1',
      memoryKey: 'mem-fix1-1',
    });
    const started = engine.startSingleCase(
      {
        requestId: 'req-fix1-1',
        instanceId: 'sc-fix1-1',
        projectId: 'proj-fix1',
        projectRoot: dir,
        frozenCwd: foldPathKey(dir),
        workspace: makeWorkspace(dir),
        title: plan.title,
        brief: plan.brief,
        adapter: plan.adapter,
        purpose: plan.purpose,
        access: plan.access,
        canonicalIntent: plan.canonicalIntent,
        sessionKey: plan.sessionKey,
        memoryKey: plan.memoryKey,
      },
      { ephemeralTriState: plan.ephemeralTriState, cwd: dir, cwdRel: '.' },
    );

    await waitUntil(() => store.queryRunStatus(started.runId)?.status === 'running');

    // 1. 驱动自然完成进入 writeFrozenReportArtifact 异步写产物窗口并挂起
    const ctrl1 = driver.getController(started.runId)!;
    ctrl1.markEndTurnReceived();
    ctrl1.complete({
      summary: 'completed report',
      reportText: 'frozen artifact body',
    });
    await artifactEnteredPromise;

    // 2. 写产物挂起期间到达 stop()，进入 handle.stop() 并挂起等待返回 descendants_unverified
    const stopPromise = engine.stop({ requestId: 'stop-fix1-1', runId: started.runId });
    await stopStartedPromise;

    // 3. 先放行写产物（早于 handle.stop() 返回）：结算必须继续等待在途 stop 归并证据，严禁提前按 completed 放锁
    releaseArtifact();
    await new Promise((r) => setTimeout(r, 30));
    const midRun = store.queryRunStatus(started.runId)!;
    assert.notEqual(midRun.status, 'completed', '在途 stop 未收敛前绝不得提前按 completed 提交结算');

    // 4. 放行 handle.stop() 返回 descendants_unverified
    releaseStop();
    const receipt = await stopPromise;
    await waitUntil(() => store.queryRunStatus(started.runId)?.status === 'unknown');

    // 5. 账本与回执严格一致：unknown + descendants_unverified + 保留写/会话/记忆占位
    const finalRun = store.queryRunStatus(started.runId)!;
    assert.equal(finalRun.status, 'unknown');
    assert.equal(finalRun.reason, 'descendants_unverified');
    assert.equal(finalRun.isUnresolvedUnknown, true);
    assert.deepEqual(finalRun.stopEvidence, unsettledEv);
    assert.equal(store.queryCaseStatus(started.caseId)?.state, 'waiting');

    assert.deepEqual(receipt['stoppedRunIds'], []);
    assert.deepEqual(receipt['unresolvedRunIds'], [started.runId]);
    assert.equal((receipt['runStates'] as Record<string, string>)[started.runId], 'unknown');

    // 写锁占位仍保留，二次写派发必须报 BUSY
    assert.throws(
      () =>
        engine.startSingleCase(
          {
            requestId: 'req-fix1-busy',
            instanceId: 'sc-fix1-1',
            projectId: 'proj-fix1',
            projectRoot: dir,
            frozenCwd: foldPathKey(dir),
            workspace: makeWorkspace(dir),
            title: 'busy check',
            brief: 'blocked while unknown',
            adapter: 'fake-artifact-race',
            purpose: 'implement',
            access: 'write',
            canonicalIntent: normalizeSingleDispatch({
              brief: 'blocked while unknown',
              adapter: 'fake-artifact-race',
              purpose: 'implement',
            }).canonicalIntent,
          },
          { ephemeralTriState: 'unspecified', cwd: dir, cwdRel: '.' },
        ),
      (err: unknown) => (err as { code?: string }).code === 'BUSY',
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('缺陷 1b 回归：handle.wait() 抛错时 #settleStartFailure 同样排空在途 stop 并保留停稳证据', async () => {
  const dir = makeTempDir('ovsr-fix1b-wait-err-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signalsDir = path.join(dir, 'signals');

  try {
    let stopStarted!: () => void;
    const stopStartedPromise = new Promise<void>((r) => {
      stopStarted = r;
    });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((r) => {
      releaseStop = r;
    });
    let rejectWait!: (err: Error) => void;

    const unsettledEv: StopEvidence = {
      protocolStop: false,
      forced: true,
      killExit: 1,
      exitSeen: false,
      closeSeen: false,
      residualRisk: 'kill_failed',
    };

    const registry = new DriverRegistry().registerAdapter({
      id: 'fake-wait-throw',
      label: 'Fake Wait Throw',
      transport: 'fake',
      implemented: true,
      capabilities: { stop: 'process' },
      async start(ctx) {
        await ctx.hooks?.onBeforeSend?.();
        await ctx.hooks?.onStarted?.();
        return {
          runId: ctx.runId,
          capabilities: { stop: 'process' },
          endTurnReceived: false,
          async stop() {
            stopStarted();
            await stopGate;
            return unsettledEv;
          },
          wait() {
            return new Promise((_resolve, reject) => {
              rejectWait = reject;
            });
          },
        };
      },
    });

    const engine = new CaseEngine({
      instanceId: 'sc-fix1b-1',
      store,
      drivers: registry,
      signals: createSignalsStore(signalsDir),
    });

    const plan = normalizeSingleDispatch({
      brief: 'wait error during stop',
      adapter: 'fake-wait-throw',
      purpose: 'consult',
    });
    const started = engine.startSingleCase(
      {
        requestId: 'req-fix1b-1',
        instanceId: 'sc-fix1b-1',
        projectId: 'proj-fix1b',
        projectRoot: dir,
        frozenCwd: foldPathKey(dir),
        workspace: makeWorkspace(dir),
        title: plan.title,
        brief: plan.brief,
        adapter: plan.adapter,
        purpose: plan.purpose,
        access: plan.access,
        canonicalIntent: plan.canonicalIntent,
      },
      { ephemeralTriState: plan.ephemeralTriState, cwd: dir, cwdRel: '.' },
    );

    await waitUntil(() => store.queryRunStatus(started.runId)?.status === 'running');

    const stopPromise = engine.stop({ requestId: 'stop-fix1b-1', runId: started.runId });
    await stopStartedPromise;

    // 在途 stop 尚未返回时 handle.wait() 抛错
    rejectWait(new Error('transport crashed'));
    await new Promise((r) => setTimeout(r, 25));
    assert.notEqual(
      store.queryRunStatus(started.runId)?.status,
      'unknown',
      'wait 抛错结算必须等待在途 stop 收敛后再提交',
    );

    releaseStop();
    const receipt = await stopPromise;
    await waitUntil(() => store.queryRunStatus(started.runId)?.status === 'unknown');

    const finalRun = store.queryRunStatus(started.runId)!;
    assert.equal(finalRun.status, 'unknown');
    assert.deepEqual(finalRun.stopEvidence, unsettledEv);
    assert.deepEqual(receipt['stoppedRunIds'], []);
    assert.deepEqual(receipt['unresolvedRunIds'], [started.runId]);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('缺陷 4 回归：capabilities.stop === external 驱动在 500ms 窗口内自然完成绝不误计入 stoppedRunIds', async () => {
  const dir = makeTempDir('ovsr-fix4-ext-stop-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signalsDir = path.join(dir, 'signals');

  try {
    const extDriver = createFakeDriver({
      id: 'fake-external',
      defaultScript: { autoSettle: false, stopCapability: 'external' },
    });
    const registry = new DriverRegistry().registerAdapter(extDriver);
    const engine = new CaseEngine({
      instanceId: 'sc-fix4-1',
      store,
      drivers: registry,
      signals: createSignalsStore(signalsDir),
      stopSettlementWaitMs: 300,
    });

    const launch = (reqId: string, brief: string) => {
      const plan = normalizeSingleDispatch({ brief, adapter: 'fake-external', purpose: 'consult' });
      return engine.startSingleCase(
        {
          requestId: reqId,
          instanceId: 'sc-fix4-1',
          projectId: 'proj-fix4',
          projectRoot: dir,
          frozenCwd: foldPathKey(dir),
          workspace: makeWorkspace(dir),
          title: plan.title,
          brief: plan.brief,
          adapter: plan.adapter,
          purpose: plan.purpose,
          access: plan.access,
          canonicalIntent: plan.canonicalIntent,
        },
        { ephemeralTriState: plan.ephemeralTriState, cwd: dir, cwdRel: '.' },
      );
    };

    // 1. external 驱动在 500ms 窗口内自然完成（completed）：严禁计入 stoppedRunIds，如实披露 runStates
    const sNatural = launch('req-ext-natural', 'external finishes naturally');
    await waitUntil(() => store.queryRunStatus(sNatural.runId)?.status === 'running');
    const naturalStopPromise = engine.stop({ requestId: 'stop-ext-natural', runId: sNatural.runId });
    setTimeout(() => {
      const ctrl = extDriver.getController(sNatural.runId);
      ctrl?.markEndTurnReceived();
      ctrl?.complete({
        summary: 'completed on its own',
      });
    }, 25);

    const naturalReceipt = await naturalStopPromise;
    assert.deepEqual(
      naturalReceipt['stoppedRunIds'],
      [],
      'external 驱动自然完成绝不得伪造本地停止成功列入 stoppedRunIds',
    );
    assert.deepEqual(naturalReceipt['unresolvedRunIds'], []);
    assert.equal(
      (naturalReceipt['runStates'] as Record<string, string>)[sNatural.runId],
      'completed',
    );

    // 2. external 驱动在窗口内以无停稳证据的 cancelled 结束：未核实外部停稳归 unresolvedRunIds，严禁进 stoppedRunIds
    const sUnverifiedCancel = launch('req-ext-cancel', 'external unverified cancel');
    await waitUntil(() => store.queryRunStatus(sUnverifiedCancel.runId)?.status === 'running');
    const cancelStopPromise = engine.stop({
      requestId: 'stop-ext-cancel',
      runId: sUnverifiedCancel.runId,
    });
    setTimeout(() => {
      extDriver.getController(sUnverifiedCancel.runId)?.cancel('external_cancelled');
    }, 25);

    const cancelReceipt = await cancelStopPromise;
    assert.deepEqual(cancelReceipt['stoppedRunIds'], []);
    assert.deepEqual(cancelReceipt['unresolvedRunIds'], [sUnverifiedCancel.runId]);
    assert.equal(
      (cancelReceipt['runStates'] as Record<string, string>)[sUnverifiedCancel.runId],
      'cancelled',
    );

    // 3. 启动窗口竞态：onStarted 已推进至 running，但 adapter.start() 延迟返回 external 句柄期间到达 stop()：
    //    随后自然完成或无证据取消均严禁误计入 stoppedRunIds
    for (const finishKind of ['completed', 'cancelled'] as const) {
      let releaseHandle!: () => void;
      const handleGate = new Promise<void>((r) => {
        releaseHandle = r;
      });
      const delayedExtDriver = createFakeDriver({
        id: `fake-delayed-ext-${finishKind}`,
        defaultScript: { autoSettle: false, stopCapability: 'external' },
        onStart: async (ctrl) => {
          await ctrl.triggerBeforeSend();
          await ctrl.triggerStarted();
          await handleGate;
        },
      });
      registry.registerAdapter(delayedExtDriver);

      const pWin = normalizeSingleDispatch({
        brief: `delayed external handle ${finishKind}`,
        adapter: delayedExtDriver.id,
        purpose: 'consult',
      });
      const sWin = engine.startSingleCase(
        {
          requestId: `req-delayed-ext-${finishKind}`,
          instanceId: 'sc-fix4-1',
          projectId: 'proj-fix4',
          projectRoot: dir,
          frozenCwd: foldPathKey(dir),
          workspace: makeWorkspace(dir),
          title: pWin.title,
          brief: pWin.brief,
          adapter: pWin.adapter,
          purpose: pWin.purpose,
          access: pWin.access,
          canonicalIntent: pWin.canonicalIntent,
        },
        { ephemeralTriState: pWin.ephemeralTriState, cwd: dir, cwdRel: '.' },
      );

      await waitUntil(() => store.queryRunStatus(sWin.runId)?.status === 'running');
      const winStopPromise = engine.stop({
        requestId: `stop-delayed-ext-${finishKind}`,
        runId: sWin.runId,
      });
      await new Promise((r) => setTimeout(r, 15));
      releaseHandle();

      setTimeout(() => {
        const ctrl = delayedExtDriver.getController(sWin.runId);
        if (finishKind === 'completed') {
          ctrl?.markEndTurnReceived();
          ctrl?.complete({ summary: 'delayed external finished naturally' });
        } else {
          ctrl?.cancel('delayed_external_cancelled');
        }
      }, 20);

      const winReceipt = await winStopPromise;
      assert.deepEqual(
        delayedExtDriver.getController(sWin.runId)?.stopCalls ?? [],
        [],
        'external 句柄不应调用本地 stop',
      );
      assert.deepEqual(
        winReceipt['stoppedRunIds'],
        [],
        `启动窗口延迟返回 external 句柄（${finishKind}）绝不得伪造本地停止成功`,
      );
      assert.deepEqual(
        winReceipt['unresolvedRunIds'],
        finishKind === 'cancelled' ? [sWin.runId] : [],
      );
      assert.equal(
        (winReceipt['runStates'] as Record<string, string>)[sWin.runId],
        finishKind,
      );
    }
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('缺陷 5 回归（单测）：flushPendingWakes 计入 inFlightTasks 且 flushSignals 有界等待收口', async () => {
  const dir = makeTempDir('ovsr-fix5-wake-track-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));

  try {
    const plan = normalizeSingleDispatch({ brief: 'orphan for wake', adapter: 'fake' });
    store.startCase({
      requestId: 'req-fix5-orphan',
      instanceId: 'sc-dead',
      projectId: 'proj-fix5',
      projectRoot: dir,
      frozenCwd: foldPathKey(dir),
      workspace: makeWorkspace(dir),
      title: plan.title,
      brief: plan.brief,
      adapter: plan.adapter,
      purpose: plan.purpose,
      access: plan.access,
      canonicalIntent: plan.canonicalIntent,
    });

    let writeEntered!: () => void;
    const writeEnteredPromise = new Promise<void>((r) => {
      writeEntered = r;
    });
    let releaseWrite!: () => void;
    const writeGate = new Promise<void>((r) => {
      releaseWrite = r;
    });

    const hangingSignals: SignalsPort = {
      async writeDone(id) {
        writeEntered();
        await writeGate;
        return id;
      },
      readDone() {
        return null;
      },
      prune() {
        return 0;
      },
    };

    const engine = new CaseEngine({
      instanceId: 'sc-alive',
      store,
      drivers: new DriverRegistry(),
      signals: hangingSignals,
    });
    engine.recoverOnStartup();
    assert.ok(store.listPendingWakes().length > 0);

    const flushPromise = engine.flushPendingWakes();
    await writeEnteredPromise;
    assert.ok(
      engine.getActivityCounts().inFlightTasks >= 1,
      '活跃 flushPendingWakes 必须计入 inFlightTasks 阻断原子排空',
    );

    const startedWait = Date.now();
    await engine.flushSignals(60);
    const elapsed = Date.now() - startedWait;
    assert.ok(elapsed >= 40 && elapsed < 1500, `flushSignals 应有界等待约 60ms，实测 ${elapsed}ms`);

    releaseWrite();
    await flushPromise;
    assert.equal(engine.getActivityCounts().inFlightTasks, 0);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('缺陷 4b 回归：无停稳证据取消后重启 Sidecar，新 requestId stop 仍列 unresolvedRunIds 绝不伪造停止成功', async () => {
  const dir = makeTempDir('ovsr-w1b-fix4b-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const plan = normalizeSingleDispatch({ brief: 'verify unverified cancel stays unresolved', adapter: 'codex-gpt' });
    const started = store.startCase({
      requestId: 'req-ext-restart-run',
      instanceId: 'sc-old',
      projectId: 'proj-ext-restart',
      projectRoot: dir,
      frozenCwd: foldPathKey(dir),
      workspace: makeWorkspace(dir),
      title: plan.title,
      brief: plan.brief,
      adapter: plan.adapter,
      purpose: plan.purpose,
      access: plan.access,
      canonicalIntent: plan.canonicalIntent,
    });
    const runId = started.runId;
    store.markBeforeSend({ runId, instanceId: 'sc-old' });
    store.markStarted({ runId, instanceId: 'sc-old' });
    // 模拟外部驱动取消结算且无停稳证据（stopEvidence: null）
    store.commitRunSettlementAndAdvance({
      runId,
      instanceId: 'sc-old',
      status: 'cancelled',
      reason: 'external_cancelled',
      stopEvidence: null,
      result: { summary: 'external cancelled without stop evidence' },
    });

    // 重启后的新 CaseEngine（未注册原驱动）收到全新 requestId 的 stop 请求
    const restartedEngine = new CaseEngine({
      instanceId: 'sc-restarted',
      store,
      drivers: new DriverRegistry(),
      signals: createSignalsStore(path.join(dir, 'signals')),
    });
    const receipt = await restartedEngine.stop({
      requestId: 'req-stop-after-restart-new',
      runId,
      reason: 'user_stop',
    });
    assert.deepEqual(receipt['stoppedRunIds'], []);
    assert.deepEqual(receipt['unresolvedRunIds'], [runId]);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('缺陷 3b 回归：SidecarService.handleCall 统一在 query(case_list) 拒绝同时传 projectId 与 projectPath', async () => {
  const dir = makeTempDir('ovsr-w1b-fix3b-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    const engine = new CaseEngine({
      instanceId: 'sc-q-mutex',
      store,
      drivers: new DriverRegistry(),
      signals: createSignalsStore(path.join(dir, 'signals')),
    });
    const { SidecarService } = await import('@ovsr/sidecar');
    const service = new SidecarService({ engine, store, drivers: new DriverRegistry() });
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'query',
          input: {
            view: 'case_list',
            projectId: 'proj-a',
            projectPath: dir,
          },
        }),
      (err: unknown) =>
        err instanceof Error &&
        'code' in err &&
        (err as { code: string }).code === 'INVALID_INPUT',
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
