// tests/unit/sidecar/case-engine.test.ts — CaseEngine single 编排、FakeDriver、两事务 stop 与 pendingWakes 单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  normalizeSingleDispatch,
  type DoneSignalPayload,
  type SignalsPort,
  type StopEvidence,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createSignalsStore, foldPathKey, readDoneSignal } from '@ovsr/platform';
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

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitUntil 超时（${timeoutMs}ms）。`);
}

test('CaseEngine single 完整执行链：冻结产物落盘（无 reportText 写库、预览限 180/400）+ .done 信号', async () => {
  const dir = makeTempDir('ovsr-engine-ok-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signalsDir = path.join(dir, 'signals');
  const runsDir = path.join(dir, 'runs-v4');

  try {
    const longReport = `REPORT-${'X'.repeat(800)}`;
    const longSummary = `SUMMARY-${'S'.repeat(300)}`;
    const fakeDriver = createFakeDriver({
      id: 'fake',
      defaultScript: {
        autoSettle: true,
        beforeSendPatch: { turnId: 'turn-1', binding: { threadId: 'th-1' } },
        startedPatch: { activityText: 'working' },
        outcome: {
          status: 'completed',
          summary: longSummary,
          reportText: longReport,
          endTurnReceived: true,
        },
      },
    });
    const registry = new DriverRegistry().registerAdapter(fakeDriver);
    const signals = createSignalsStore(signalsDir);
    const engine = new CaseEngine({
      instanceId: 'sc-test-1',
      store,
      drivers: registry,
      signals,
      runsDir,
    });

    const plan = normalizeSingleDispatch({ brief: 'run single task', adapter: 'fake', purpose: 'implement' });
    const started = engine.startSingleCase(
      {
        requestId: 'req-single-1',
        instanceId: 'sc-test-1',
        projectId: 'proj-1',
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

    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'closed');

    const runDetail = store.queryRunDetail(started.runId)!;
    assert.equal(runDetail.status, 'completed');
    assert.equal(runDetail.sendState, 'bound');
    assert.equal(runDetail.turnId, 'turn-1');
    // 正文绝不写入 result.reportText，预览严格 <= 180 / <= 400
    assert.equal('reportText' in (runDetail.result ?? {}), false);
    const savedSummary = String(runDetail.result?.['summary'] ?? '');
    const savedPreview = String(runDetail.result?.['preview'] ?? '');
    assert.ok(savedSummary.length > 0 && savedSummary.length <= 180);
    assert.ok(savedPreview.length > 0 && savedPreview.length <= 400);

    const artifactPath = String(runDetail.result?.['artifactPath'] ?? '');
    assert.ok(fs.existsSync(artifactPath));
    assert.equal(fs.readFileSync(artifactPath, 'utf8'), longReport);

    // 验证 Run 级与 Case 级 .done 信号落盘
    const runSignal = readDoneSignal(signalsDir, started.runId);
    const caseSignal = readDoneSignal(signalsDir, started.waitId);
    assert.equal(runSignal?.status, 'completed');
    assert.equal(caseSignal?.status, 'completed');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CaseEngine start 抛错/无效句柄落 unknown(不退预算)、preStartBlocked 退预算、external stop 不伪造取消与重放不误停新段', async () => {
  const dir = makeTempDir('ovsr-engine-edge-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signalsDir = path.join(dir, 'signals');

  try {
    const fakeDriver = createFakeDriver({ id: 'fake' });
    const registry = new DriverRegistry().registerAdapter(fakeDriver);
    const engine = new CaseEngine({
      instanceId: 'sc-edge-1',
      store,
      drivers: registry,
      signals: createSignalsStore(signalsDir),
    });

    const launch = (reqId: string, brief: string, purpose: 'consult' | 'implement' = 'consult') => {
      const plan = normalizeSingleDispatch({ brief, adapter: 'fake', purpose });
      return engine.startSingleCase(
        {
          requestId: reqId,
          instanceId: 'sc-edge-1',
          projectId: 'proj-1',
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

    // 1. driver.start() 抛错 -> unknown / adapter_start_error（不退预算）
    fakeDriver.enqueueScript({ startError: new Error('spawn exploded') });
    const s1 = launch('req-err-1', 'start throw');
    await waitUntil(() => store.queryRunStatus(s1.runId)?.status === 'unknown');
    assert.equal(store.queryRunStatus(s1.runId)?.reason, 'adapter_start_error');
    assert.equal(store.queryCaseStatus(s1.caseId)?.remainingRuns, 0);

    // 2. driver.start() 返回无效句柄 -> unknown / adapter_start_error
    fakeDriver.enqueueScript({ returnInvalidHandle: true });
    const s2 = launch('req-err-2', 'invalid handle');
    await waitUntil(() => store.queryRunStatus(s2.runId)?.status === 'unknown');
    assert.equal(store.queryRunStatus(s2.runId)?.reason, 'adapter_start_error');

    // 3. preStartBlocked 且 send_state='none' -> 退还预算 +1
    fakeDriver.enqueueScript({ preStartBlocked: true });
    const s3 = launch('req-pre-block', 'pre start blocked');
    await waitUntil(() => store.queryRunStatus(s3.runId)?.status === 'blocked');
    assert.equal(store.queryRunStatus(s3.runId)?.sendState, 'none');
    assert.equal(store.queryCaseStatus(s3.caseId)?.remainingRuns, 1, '明确未投递必须退还预算');

    // 4. external stop 能力：严禁伪造取消成功，列入 unresolvedRunIds
    fakeDriver.enqueueScript({ autoSettle: false, stopCapability: 'external' });
    const s4 = launch('req-ext-stop', 'external stop test');
    await waitUntil(() => store.queryRunStatus(s4.runId)?.status === 'running');
    const extStopReceipt = await engine.stop({ requestId: 'stop-ext-1', runId: s4.runId });
    assert.deepEqual(extStopReceipt['unresolvedRunIds'], [s4.runId]);
    assert.deepEqual(extStopReceipt['stoppedRunIds'], []);
    // 清理挂起 controller 防止残留
    fakeDriver.getController(s4.runId)?.cancel('cleanup');
    await waitUntil(() => store.queryRunStatus(s4.runId)?.status === 'cancelled');

    // 5. process stop 能力正常停稳 + 同 requestId 重放返回原回执绝不二次调用 stop
    fakeDriver.enqueueScript({ autoSettle: false, stopCapability: 'process' });
    const s5 = launch('req-proc-stop', 'process stop test');
    await waitUntil(() => store.queryRunStatus(s5.runId)?.status === 'running');
    const ctrl5 = fakeDriver.getController(s5.runId)!;
    const stop1 = await engine.stop({ requestId: 'stop-proc-1', caseId: s5.caseId });
    assert.deepEqual(stop1['stoppedRunIds'], [s5.runId]);
    assert.equal(ctrl5.stopCalls.length, 1);

    const stopReplay = await engine.stop({ requestId: 'stop-proc-1', caseId: s5.caseId });
    assert.deepEqual(stopReplay, stop1);
    assert.equal(ctrl5.stopCalls.length, 1, 'stop 重放绝不得再次触发底层 stop');

    // 6. 未停稳 6 键 stopEvidence 经 CaseEngine 结算强降 unknown，保留占位
    const unsettledEv: StopEvidence = {
      protocolStop: false,
      forced: true,
      killExit: 0,
      exitSeen: true,
      closeSeen: true,
      residualRisk: 'descendants_unverified',
    };
    fakeDriver.enqueueScript({ autoSettle: false, stopCapability: 'process' });
    const s6 = launch('req-unsettled', 'unsettled stop test');
    await waitUntil(() => store.queryRunStatus(s6.runId)?.status === 'running');
    fakeDriver.getController(s6.runId)?.cancel('forced', { stopEvidence: unsettledEv });
    await waitUntil(() => store.queryRunStatus(s6.runId)?.status === 'unknown');
    assert.equal(store.queryRunStatus(s6.runId)?.isUnresolvedUnknown, true);
    assert.deepEqual(store.queryRunStatus(s6.runId)?.stopEvidence, unsettledEv);

    // 7. beforeSend 之前被停止冻结且 send_state='none' -> cancelled_before_send 并退还预算
    let releaseStartGate!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStartGate = resolve;
    });
    const gatedDriver = createFakeDriver({
      id: 'fake-gated',
      onStart: async (ctrl) => {
        await startGate;
        await ctrl.triggerBeforeSend();
      },
    });
    registry.registerAdapter(gatedDriver);
    const plan7 = normalizeSingleDispatch({ brief: 'stop before send', adapter: 'fake-gated' });
    const s7 = engine.startSingleCase(
      {
        requestId: 'req-before-send-cancel',
        instanceId: 'sc-edge-1',
        projectId: 'proj-1',
        projectRoot: dir,
        frozenCwd: foldPathKey(dir),
        workspace: makeWorkspace(dir),
        title: plan7.title,
        brief: plan7.brief,
        adapter: plan7.adapter,
        purpose: plan7.purpose,
        access: plan7.access,
        canonicalIntent: plan7.canonicalIntent,
      },
      { ephemeralTriState: plan7.ephemeralTriState, cwd: dir, cwdRel: '.' },
    );
    await waitUntil(() => gatedDriver.startedRuns.length === 1);
    const stopPromise = engine.stop({ requestId: 'stop-before-send-1', runId: s7.runId });
    releaseStartGate();
    const stop7Receipt = await stopPromise;
    await waitUntil(() => store.queryRunStatus(s7.runId)?.status === 'cancelled');
    assert.equal(store.queryRunStatus(s7.runId)?.reason, 'cancelled_before_send');
    assert.equal(store.queryRunStatus(s7.runId)?.sendState, 'none');
    assert.equal(store.queryCaseStatus(s7.caseId)?.remainingRuns, 1, '发送前取消必须退还预算');
    assert.deepEqual(stop7Receipt['stoppedRunIds'], [s7.runId]);
    assert.deepEqual(stop7Receipt['unresolvedRunIds'], [], '定稿回执 stoppedRunIds 与 unresolvedRunIds 必须互斥');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CaseEngine 回归：启动窗口防漏停、未停稳 StopEvidence 持久化合并、并发 stop 单飞、产物写失败不静默收敛、pause 护栏与 >100 精确计数', async () => {
  const dir = makeTempDir('ovsr-engine-rework-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signalsDir = path.join(dir, 'signals');

  try {
    const registry = new DriverRegistry();
    const engine = new CaseEngine({
      instanceId: 'sc-rework-1',
      store,
      drivers: registry,
      signals: createSignalsStore(signalsDir),
    });

    const launchWith = (
      reqId: string,
      adapter: string,
      brief: string,
      opts: { purpose?: 'consult' | 'implement'; sessionKey?: string; memoryKey?: string } = {},
    ) => {
      const plan = normalizeSingleDispatch({
        brief,
        adapter,
        purpose: opts.purpose ?? 'consult',
        sessionKey: opts.sessionKey,
        memoryKey: opts.memoryKey,
      });
      return engine.startSingleCase(
        {
          requestId: reqId,
          instanceId: 'sc-rework-1',
          projectId: 'proj-1',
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
    };

    // 1. 启动窗口防漏停：onStarted 已推进至 running，但 adapter.start() 尚未返回 handle 时收到 stop()
    let releaseHandleReturn!: () => void;
    const handleGate = new Promise<void>((r) => {
      releaseHandleReturn = r;
    });
    const slowReturnDriver = createFakeDriver({
      id: 'fake-slow-return',
      onStart: async (ctrl) => {
        await ctrl.triggerBeforeSend();
        await ctrl.triggerStarted();
        await handleGate;
      },
    });
    registry.registerAdapter(slowReturnDriver);
    const sWin = launchWith('req-start-window', 'fake-slow-return', 'start window race');
    await waitUntil(() => store.queryRunStatus(sWin.runId)?.status === 'running');
    const winStopPromise = engine.stop({ requestId: 'stop-win-1', runId: sWin.runId });
    await new Promise((r) => setTimeout(r, 15));
    releaseHandleReturn();
    const winReceipt = await winStopPromise;
    await waitUntil(() => store.queryRunStatus(sWin.runId)?.status === 'cancelled');
    assert.equal(slowReturnDriver.getController(sWin.runId)?.stopCalls.length, 1, '句柄返回后必须立即补发 handle.stop()');
    assert.deepEqual(winReceipt['stoppedRunIds'], [sWin.runId]);
    assert.deepEqual(winReceipt['unresolvedRunIds'], []);

    // 2. handle.stop() 返回未停稳 StopEvidence（descendants_unverified）而 outcome 报 completed/endTurnReceived：
    //    必须强降 unknown、保留写/会话/记忆占位、delivery.status 为 unknown、且 stopped/unresolved 互斥
    const unsettledEv: StopEvidence = {
      protocolStop: null,
      forced: true,
      killExit: 0,
      exitSeen: true,
      closeSeen: true,
      residualRisk: 'descendants_unverified',
    };
    const leakDriver = createFakeDriver({
      id: 'fake-unsettled-merge',
      defaultScript: {
        autoSettle: false,
        onStop: async (_cause, ctrl) => {
          ctrl.markEndTurnReceived();
          setTimeout(() => ctrl.complete({ summary: 'done after unsettled stop' }), 10);
          return unsettledEv;
        },
      },
    });
    registry.registerAdapter(leakDriver);
    const sMerge = launchWith('req-ev-merge', 'fake-unsettled-merge', 'merge stop evidence', {
      purpose: 'implement',
      sessionKey: 'sess-hold-1',
      memoryKey: 'mem-hold-1',
    });
    await waitUntil(() => store.queryRunStatus(sMerge.runId)?.status === 'running');

    // 2b. 活跃 Run 在途时 pauseCase 必须报 STALE_CONTROL(case_has_active_runs)
    assert.throws(
      () => engine.pauseCase({ requestId: 'pause-active-1', caseId: sMerge.caseId }),
      (err: unknown) => (err as { reason?: string }).reason === 'case_has_active_runs',
    );

    // 3. 并发同 requestId 调用 stop()：单飞复用，底层 handle.stop() 仅触发 1 次
    const [mStopA, mStopB] = await Promise.all([
      engine.stop({ requestId: 'stop-merge-1', runId: sMerge.runId }),
      engine.stop({ requestId: 'stop-merge-1', runId: sMerge.runId }),
    ]);
    assert.equal(leakDriver.getController(sMerge.runId)?.stopCalls.length, 1, '并发重放同 requestId 严禁重复触发底层 stop');
    assert.deepEqual(mStopA, mStopB);
    assert.deepEqual(mStopA['stoppedRunIds'], []);
    assert.deepEqual(mStopA['unresolvedRunIds'], [sMerge.runId]);

    const runAfterMerge = store.queryRunStatus(sMerge.runId)!;
    assert.equal(runAfterMerge.status, 'unknown');
    assert.equal(runAfterMerge.isUnresolvedUnknown, true);
    const caseDetailAfterMerge = store.queryCaseDetail(sMerge.caseId)!;
    const deliveryPost = caseDetailAfterMerge.posts.find((p) => p.kind === 'delivery');
    assert.equal(deliveryPost?.payload['status'], 'unknown', 'delivery.status 必须与账本 unknown 一致');
    // 写锁/会话/记忆占位仍保留
    assert.throws(
      () =>
        launchWith('req-blocked-by-unknown', 'fake-unsettled-merge', 'should be busy', {
          purpose: 'implement',
        }),
      (err: unknown) => (err as { code?: string }).code === 'BUSY',
    );
    engine.releaseRun({ requestId: 'rel-merge-1', runId: sMerge.runId, confirmedStopped: true });
    engine.closeCase({ requestId: 'cls-merge-1', caseId: sMerge.caseId });

    // 4. 冻结产物落盘失败严禁静默以 completed/closed 成功收敛
    const failArtifactEngine = new CaseEngine({
      instanceId: 'sc-rework-1',
      store,
      drivers: registry,
      signals: createSignalsStore(signalsDir),
      artifactWriter: {
        writeReport() {
          throw new Error('ENOSPC: disk full');
        },
      },
    });
    const okDriver = createFakeDriver({
      id: 'fake-artifact-fail',
      defaultScript: {
        autoSettle: true,
        outcome: { status: 'completed', summary: 'ok', reportText: 'R'.repeat(600), endTurnReceived: true },
      },
    });
    registry.registerAdapter(okDriver);
    const planArt = normalizeSingleDispatch({ brief: 'artifact fail', adapter: 'fake-artifact-fail' });
    const sArt = failArtifactEngine.startSingleCase(
      {
        requestId: 'req-art-fail',
        instanceId: 'sc-rework-1',
        projectId: 'proj-1',
        projectRoot: dir,
        frozenCwd: foldPathKey(dir),
        workspace: makeWorkspace(dir),
        title: planArt.title,
        brief: planArt.brief,
        adapter: planArt.adapter,
        purpose: planArt.purpose,
        access: planArt.access,
        canonicalIntent: planArt.canonicalIntent,
      },
      { ephemeralTriState: planArt.ephemeralTriState, cwd: dir, cwdRel: '.' },
    );
    await waitUntil(() => store.queryRunStatus(sArt.runId)?.status === 'failed');
    assert.equal(store.queryRunStatus(sArt.runId)?.reason, 'artifact_write_failed');
    assert.equal(store.queryCaseStatus(sArt.caseId)?.state, 'waiting');

    // 5. 健康计数突破 100 条分页上限（105 个 waiting Case 精确返回 105）
    for (let i = 0; i < 104; i += 1) {
      const p = normalizeSingleDispatch({ brief: `wait-case-${i}`, adapter: 'fake-artifact-fail' });
      const s = store.startCase({
        requestId: `req-cnt-${i}`,
        instanceId: 'sc-rework-1',
        projectId: 'proj-cnt',
        projectRoot: dir,
        frozenCwd: foldPathKey(dir),
        workspace: makeWorkspace(dir),
        title: p.title,
        brief: p.brief,
        adapter: p.adapter,
        purpose: p.purpose,
        access: p.access,
        canonicalIntent: p.canonicalIntent,
      });
      store.commitRunSettlementAndAdvance({
        runId: s.runId,
        instanceId: 'sc-rework-1',
        status: 'failed',
        reason: 'test_wait',
      });
    }
    // 5. 健康计数突破 100 条分页上限（前面 sWin + sArt 2 个 waiting + 新造 104 个 waiting = 106）
    assert.equal(engine.getActivityCounts().waitingCases, 106);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CaseEngine 回归 2：停稳证据晚到不提前放锁 + 并发 stop 换目标立即报 REQUEST_CONFLICT', async () => {
  const dir = makeTempDir('ovsr-engine-rework2-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signalsDir = path.join(dir, 'signals');

  try {
    const registry = new DriverRegistry();
    const engine = new CaseEngine({
      instanceId: 'sc-rework-2',
      store,
      drivers: registry,
      signals: createSignalsStore(signalsDir),
    });

    // 1. onStop 先触发 ctrl.complete()，25ms 后才返回 descendants_unverified：结算必须等停稳证据归并并强降 unknown 保留占位
    const lateEv: StopEvidence = {
      protocolStop: null,
      forced: true,
      killExit: 0,
      exitSeen: true,
      closeSeen: true,
      residualRisk: 'descendants_unverified',
    };
    const lateEvDriver = createFakeDriver({
      id: 'fake-late-ev',
      defaultScript: {
        autoSettle: false,
        onStop: async (_cause, ctrl) => {
          ctrl.complete({ summary: 'finished before stop returned' });
          await new Promise((r) => setTimeout(r, 25));
          return lateEv;
        },
      },
    });
    registry.registerAdapter(lateEvDriver);

    const pLate = normalizeSingleDispatch({
      brief: 'late stop evidence',
      adapter: 'fake-late-ev',
      purpose: 'implement',
      sessionKey: 'sess-late-1',
      memoryKey: 'mem-late-1',
    });
    const sLate = engine.startSingleCase(
      {
        requestId: 'req-late-ev',
        instanceId: 'sc-rework-2',
        projectId: 'proj-1',
        projectRoot: dir,
        frozenCwd: foldPathKey(dir),
        workspace: makeWorkspace(dir),
        title: pLate.title,
        brief: pLate.brief,
        adapter: pLate.adapter,
        purpose: pLate.purpose,
        access: pLate.access,
        canonicalIntent: pLate.canonicalIntent,
        sessionKey: pLate.sessionKey,
        memoryKey: pLate.memoryKey,
      },
      { ephemeralTriState: pLate.ephemeralTriState, cwd: dir, cwdRel: '.' },
    );
    await waitUntil(() => store.queryRunStatus(sLate.runId)?.status === 'running');

    const lateStopReceipt = await engine.stop({ requestId: 'stop-late-ev-1', runId: sLate.runId });
    assert.deepEqual(lateStopReceipt['stoppedRunIds'], []);
    assert.deepEqual(lateStopReceipt['unresolvedRunIds'], [sLate.runId]);
    assert.equal(store.queryRunStatus(sLate.runId)?.status, 'unknown');
    assert.equal(store.queryRunStatus(sLate.runId)?.isUnresolvedUnknown, true);
    assert.equal(store.queryCaseStatus(sLate.caseId)?.state, 'waiting');
    assert.equal(readDoneSignal(signalsDir, sLate.runId)?.status, 'unknown');
    // 写锁/会话/记忆占位必须保持
    assert.throws(
      () =>
        engine.startSingleCase(
          {
            requestId: 'req-late-busy',
            instanceId: 'sc-rework-2',
            projectId: 'proj-1',
            projectRoot: dir,
            frozenCwd: foldPathKey(dir),
            workspace: makeWorkspace(dir),
            title: 'busy',
            brief: 'blocked',
            adapter: 'fake-late-ev',
            purpose: 'implement',
            access: 'write',
            canonicalIntent: normalizeSingleDispatch({ brief: 'blocked', adapter: 'fake-late-ev', purpose: 'implement' }).canonicalIntent,
          },
          { ephemeralTriState: 'unspecified', cwd: dir, cwdRel: '.' },
        ),
      (err: unknown) => (err as { code?: string }).code === 'BUSY',
    );
    engine.releaseRun({ requestId: 'rel-late-1', runId: sLate.runId, confirmedStopped: true });
    engine.closeCase({ requestId: 'cls-late-1', caseId: sLate.caseId });

    // 2. 并发 stop(S, runA) 与 stop(S, runB)：换目标必须立刻报 REQUEST_CONFLICT 且 runB 保持 running
    const slowStopDriver = createFakeDriver({
      id: 'fake-slow-stop',
      defaultScript: {
        autoSettle: false,
        onStop: async (_cause, ctrl) => {
          await new Promise((r) => setTimeout(r, 30));
          const okEv: StopEvidence = {
            protocolStop: true,
            forced: false,
            killExit: null,
            exitSeen: true,
            closeSeen: true,
            residualRisk: null,
          };
          ctrl.cancel('stopped', { stopEvidence: okEv });
          return okEv;
        },
      },
    });
    registry.registerAdapter(slowStopDriver);

    const launchRead = (reqId: string, brief: string) => {
      const p = normalizeSingleDispatch({ brief, adapter: 'fake-slow-stop', purpose: 'consult' });
      return engine.startSingleCase(
        {
          requestId: reqId,
          instanceId: 'sc-rework-2',
          projectId: 'proj-1',
          projectRoot: dir,
          frozenCwd: foldPathKey(dir),
          workspace: makeWorkspace(dir),
          title: p.title,
          brief: p.brief,
          adapter: p.adapter,
          purpose: p.purpose,
          access: p.access,
          canonicalIntent: p.canonicalIntent,
        },
        { ephemeralTriState: p.ephemeralTriState, cwd: dir, cwdRel: '.' },
      );
    };
    const rA = launchRead('req-run-a', 'run A');
    const rB = launchRead('req-run-b', 'run B');
    await waitUntil(
      () =>
        store.queryRunStatus(rA.runId)?.status === 'running' &&
        store.queryRunStatus(rB.runId)?.status === 'running',
    );

    const stopAPromise = engine.stop({ requestId: 'stop-conflict-same-req', runId: rA.runId });
    await assert.rejects(
      () => engine.stop({ requestId: 'stop-conflict-same-req', runId: rB.runId }),
      (err: unknown) => (err as { code?: string }).code === 'REQUEST_CONFLICT',
    );
    await stopAPromise;
    assert.equal(store.queryRunStatus(rB.runId)?.status, 'running', '换目标冲突绝不能误停 runB');
    slowStopDriver.getController(rB.runId)?.complete();
    await waitUntil(() => store.queryRunStatus(rB.runId)?.status === 'completed');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CaseEngine recoverOnStartup 与 flushPendingWakes 仅清除发射成功的 wake', async () => {
  const dir = makeTempDir('ovsr-engine-recover-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));

  try {
    const plan = normalizeSingleDispatch({ brief: 'orphan', adapter: 'fake' });
    const started = store.startCase({
      requestId: 'req-orphan-1',
      instanceId: 'sc-crashed',
      projectId: 'proj-1',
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

    // 构造一个对 run 级信号成功、对 segment 级信号首次失败的 SignalsPort
    let failSegment = true;
    const emitted: Array<{ id: string; payload: DoneSignalPayload }> = [];
    const flakySignals: SignalsPort = {
      async writeDone(id, payload) {
        if (failSegment && id.includes('.s')) {
          throw new Error('disk busy');
        }
        emitted.push({ id, payload });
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
      instanceId: 'sc-new',
      store,
      drivers: new DriverRegistry(),
      signals: flakySignals,
    });

    const rec = engine.recoverOnStartup();
    assert.deepEqual(rec.recoveredRunIds, [started.runId]);
    assert.equal(store.listPendingWakes().length, 2);

    const firstFlush = await engine.flushPendingWakes();
    assert.equal(firstFlush.emitted, 1);
    assert.equal(firstFlush.failed, 1);
    // 仅清除成功的 run 级 wake，失败的 segment 级 wake 必须保留
    const remaining = store.listPendingWakes();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.wake.scope, 'segment');
    assert.equal(remaining[0]?.wake.status, 'standby');

    // 第二次恢复正常，补发并彻底清除
    failSegment = false;
    const secondFlush = await engine.flushPendingWakes();
    assert.equal(secondFlush.emitted, 1);
    assert.equal(secondFlush.failed, 0);
    assert.equal(store.listPendingWakes().length, 0);
    const segEmitted = emitted.find((e) => e.id.includes('.s'));
    assert.equal(segEmitted?.payload.status, 'standby');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
