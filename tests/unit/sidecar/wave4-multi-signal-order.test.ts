// tests/unit/sidecar/wave4-multi-signal-order.test.ts — Wave 4 多轮结算信号调序、异常边界与 reload 判定窗口回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  type DoneSignalPayload,
  type SignalsPort,
} from '@ovsr/protocol';
import { openStore } from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { CaseEngine, PeerInlineHub, SidecarService } from '@ovsr/sidecar';
import { createSidecarHttpServer } from '../../../packages/sidecar/src/http-server.ts';
import { settleMultiMemberRun } from '../../../packages/sidecar/src/case-engine-multi.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function actionFence(obj: Record<string, unknown>, body = 'done'): string {
  return `${body}\n\n\`\`\`ovsr-action\n${JSON.stringify(obj)}\n\`\`\`\n`;
}

function mem(
  id: string,
  role: string,
  adapter: string,
  access: 'read' | 'write',
): Record<string, unknown> {
  return { id, role, profile: adapter, adapter, access };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitUntil 超时（${timeoutMs}ms）。`);
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function httpPostJson(
  port: number,
  urlPath: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ readonly statusCode: number; readonly body: Record<string, unknown> }> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          host: `127.0.0.1:${port}`,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({
            statusCode: res.statusCode ?? 0,
            body: text ? (JSON.parse(text) as Record<string, unknown>) : {},
          });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

test('Wave 4 正向：旧 Run .done 信号挂起时后继 Run 立即进入驱动 start()，释放后原任务与全部信号收敛归零', async () => {
  const dir = makeTempDir('ovsr-w4-order-');
  const repoDir = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dataDir, 'overseer-v4.sqlite'));

  const signalGates = new Map<string, ReturnType<typeof deferred<string>>>();
  const signalCalls: Array<{ readonly id: string; readonly payload: DoneSignalPayload }> = [];
  let authorRunId = '';
  const authorSignalEntered = deferred();
  const reviewerStarted = deferred<string>();
  const reviewerStartedRunIdRef: { value: string } = { value: '' };

  const signals: SignalsPort = {
    writeDone(id, payload) {
      signalCalls.push({ id, payload });
      if (id === authorRunId) {
        const gate = deferred<string>();
        signalGates.set(id, gate);
        authorSignalEntered.resolve();
        return gate.promise;
      }
      return Promise.resolve(id);
    },
    readDone() {
      return null;
    },
    prune() {
      return 0;
    },
  };

  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      if (ctx.memberId === 'author') {
        authorRunId = ctx.runId;
        ctrl.complete({ reportText: actionFence({ action: 'complete' }, 'I1 done') });
        return;
      }
      reviewerStartedRunIdRef.value = ctx.runId;
      reviewerStarted.resolve(ctx.runId);
      ctrl.complete({
        reportText: actionFence({ action: 'complete', outcome: 'approve' }, 'R1 approved'),
      });
    },
  });

  const registry = new DriverRegistry().registerAdapter(driver);
  const engine = new CaseEngine({
    instanceId: 'sc-w4-order',
    store,
    drivers: registry,
    signals,
    runsDir: path.join(dataDir, 'runs-v4'),
  });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w4-order-1',
        policy: 'verify_loop',
        brief: 'signal order regression',
        projectPath: repoDir,
        maxRuns: 8,
        members: [
          mem('author', 'author', 'fake', 'write'),
          mem('rev1', 'reviewer', 'fake', 'read'),
        ],
      },
    })) as { caseId: string; runIds: string[] };

    // 1. author 结算进入 .done 写入并挂起
    await authorSignalEntered.promise;
    const authorGate = signalGates.get(authorRunId);
    assert.ok(authorGate, '旧 Run 信号写入应已同步发起并挂起');

    // 2. 不释放 author 的 .done 信号，后继 rev1 必须立即进入驱动 start()
    const reviewerRunId = await Promise.race([
      reviewerStarted.promise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('后继 Run 未在旧 Run .done 挂起期间立即启动')), 2_000),
      ),
    ]);
    assert.notEqual(reviewerRunId, authorRunId);
    assert.equal(reviewerRunId, reviewerStartedRunIdRef.value);

    // 3. flushSignals 在旧 Run 信号未释放期间应有界等待而非立即穿透
    const flushStart = Date.now();
    await engine.flushSignals(50);
    const flushElapsed = Date.now() - flushStart;
    assert.ok(
      flushElapsed >= 35 && flushElapsed < 1_500,
      `flushSignals 应覆盖尚未完成的旧 Run 信号，实测 ${flushElapsed}ms`,
    );

    // 4. 在旧 Run 信号仍挂起时等待 rev1 完成结算，但原任务 author 仍应驻留 runTasks 等候 signalPromise
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');
    assert.ok(
      engine.getRuntimeCounts().runTasks >= 1,
      '旧 Run 信号未释放前，原任务仍应等待 signalPromise 并留在 runTasks',
    );

    // 5. 释放旧 Run .done 信号，原任务与全部信号正常收敛且 runTasks / inFlightTasks 归零
    authorGate.resolve(authorRunId);
    await waitUntil(
      () =>
        engine.getRuntimeCounts().runTasks === 0 &&
        engine.getActivityCounts().inFlightTasks === 0,
    );
    await engine.flushSignals(500);
    assert.equal(store.queryCaseStatus(started.caseId)?.exit?.reason, 'review_approved');
    assert.ok(signalCalls.some((c) => c.id === authorRunId));
    assert.ok(signalCalls.some((c) => c.id === reviewerRunId));
    assert.ok(signalCalls.some((c) => c.id === `${started.caseId}.s1`));
  } finally {
    for (const gate of signalGates.values()) gate.resolve('cleanup');
    await engine.flushSignals(500);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4 边界：reservedRunIds 为空时原任务仍等待信号完成，释放后 runTasks 归零', async () => {
  const dir = makeTempDir('ovsr-w4-empty-reserved-');
  const repoDir = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dataDir, 'overseer-v4.sqlite'));

  const signalGate = deferred<string>();
  const signalEntered = deferred();
  const seenIds: string[] = [];

  const signals: SignalsPort = {
    writeDone(id) {
      seenIds.push(id);
      if (seenIds.length === 1) {
        signalEntered.resolve();
      }
      return signalGate.promise;
    },
    readDone() {
      return null;
    },
    prune() {
      return 0;
    },
  };

  const driver = createFakeDriver({
    id: 'fake',
    capabilities: { stop: 'process', supportsWorktree: true },
    onStart: async (ctrl) => {
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      ctrl.complete({ reportText: actionFence({ action: 'complete' }, 'consult answer') });
    },
  });

  const registry = new DriverRegistry().registerAdapter(driver);
  const engine = new CaseEngine({
    instanceId: 'sc-w4-empty',
    store,
    drivers: registry,
    signals,
    runsDir: path.join(dataDir, 'runs-v4'),
  });
  const service = new SidecarService({ engine, store, drivers: registry });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w4-empty-1',
        brief: 'empty reservedRunIds waits for signal',
        projectPath: repoDir,
        maxRuns: 4,
        members: [mem('adv1', 'advisor', 'fake', 'read')],
      },
    })) as { caseId: string; runIds: string[] };

    await signalEntered.promise;
    await waitUntil(() => store.queryCaseStatus(started.caseId)?.state === 'waiting');

    // 给事件循环若干轮机会，确保若原任务错误跳过 await signalPromise 会立刻暴露
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      engine.getRuntimeCounts().runTasks,
      1,
      'reservedRunIds 为空时原任务仍须等待信号完成后才退出 runTasks',
    );
    assert.ok(seenIds.includes(started.runIds[0]!));
    assert.ok(seenIds.includes(`${started.caseId}.s1`));

    signalGate.resolve('ok');
    await waitUntil(() => engine.getRuntimeCounts().runTasks === 0);
    assert.equal(engine.getActivityCounts().inFlightTasks, 0);
  } finally {
    signalGate.resolve('cleanup');
    await engine.flushSignals(500);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4 边界：launchStoredRun 同步抛错时等待信号排空、不产生未捕获拒绝且不掩盖主错误', async () => {
  const dir = makeTempDir('ovsr-w4-launch-err-');
  const repoDir = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dataDir, 'overseer-v4.sqlite'));

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);

  try {
    const started = store.openV6Room({
      requestId: 'req-w4-err-1',
      instanceId: 'sc-w4-err',
      projectId: 'proj-w4-err',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: {
        cwd: repoDir,
        checkoutRoot: repoDir,
        checkoutKey: `dir:${repoDir.toLowerCase()}`,
        repoKey: `dir:${repoDir.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      brief: 'launch error signal boundary',
      policy: 'verify_loop',
      maxRuns: 6,
      members: [
        { id: 'author', role: 'author', profile: 'fake', adapter: 'fake', access: 'write' },
        { id: 'rev1', role: 'reviewer', profile: 'fake', adapter: 'fake', access: 'read' },
      ],
    });
    const runId = started.runIds[0]!;
    store.markBeforeSend({ runId, instanceId: 'sc-w4-err' });
    store.markStarted({ runId, instanceId: 'sc-w4-err' });

    const registry = new DriverRegistry();
    const peerInline = new PeerInlineHub({
      instanceId: 'sc-w4-err',
      store,
      drivers: registry,
      launchChildRun: () => true,
      cancelChildRun: () => undefined,
    });

    // 场景 A：signals.writeDone 同步抛错（signalPromise 拒绝）且 launchStoredRun 同步抛主错误
    const primaryErrA = new Error('launch boom A');
    const syncThrowSignals: SignalsPort = {
      writeDone() {
        throw new Error('secondary sync signal error');
      },
      readDone() {
        return null;
      },
      prune() {
        return 0;
      },
    };
    await assert.rejects(
      () =>
        settleMultiMemberRun({
          req: {
            runId,
            caseId: started.caseId,
            segment: started.segment,
            memberId: 'author',
            role: 'author',
            adapter: 'fake',
            purpose: 'implement',
            access: 'write',
            brief: 'launch error signal boundary',
            ephemeralTriState: 'unspecified',
            cwd: repoDir,
            cwdRel: '.',
            entryPaths: [],
            imagePaths: [],
            isMultiMember: true,
          },
          instanceId: 'sc-w4-err',
          store,
          drivers: registry,
          signals: syncThrowSignals,
          peerInline,
          outcome: { status: 'completed', summary: 'I1', reportText: 'I1', endTurnReceived: true },
          recordedStopEvidence: undefined,
          artifactPath: null,
          artifactWriteFailed: false,
          artifactErrorMsg: undefined,
          freezeResult: null,
          reviewBasis: null,
          rawReport: actionFence({ action: 'complete' }, 'I1'),
          isStoppedDuringSettlement: () => false,
          isCaseStoppedOrFrozen: () => false,
          enqueueRunOp: async (_id, op) => await op(),
          trackSignal: () => undefined,
          launchStoredRun: () => {
            throw primaryErrA;
          },
        }),
      (err) => err === primaryErrA,
    );

    // 场景 B：signals.writeDone 挂起时 launchStoredRun 同步抛主错误，须先等 signalPromise 收敛并登记 tracked，再抛出主错误
    const repoDirB = path.join(dir, 'repo-b');
    fs.mkdirSync(repoDirB, { recursive: true });
    const startedB = store.openV6Room({
      requestId: 'req-w4-err-2',
      instanceId: 'sc-w4-err',
      projectId: 'proj-w4-err-b',
      projectRoot: repoDirB,
      frozenCwd: repoDirB,
      workspace: {
        cwd: repoDirB,
        checkoutRoot: repoDirB,
        checkoutKey: `dir:${repoDirB.toLowerCase()}`,
        repoKey: `dir:${repoDirB.toLowerCase()}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      brief: 'launch error waits hanging signal',
      policy: 'verify_loop',
      maxRuns: 6,
      members: [
        { id: 'author', role: 'author', profile: 'fake', adapter: 'fake', access: 'write' },
        { id: 'rev1', role: 'reviewer', profile: 'fake', adapter: 'fake', access: 'read' },
      ],
    });
    const runIdB = startedB.runIds[0]!;
    store.markBeforeSend({ runId: runIdB, instanceId: 'sc-w4-err' });
    store.markStarted({ runId: runIdB, instanceId: 'sc-w4-err' });
    const primaryErrB = new Error('launch boom B');
    const sigGateB = deferred<string>();
    const trackedB: Promise<unknown>[] = [];
    let settledB = false;

    const pB = settleMultiMemberRun({
      req: {
        runId: runIdB,
        caseId: startedB.caseId,
        segment: startedB.segment,
        memberId: 'author',
        role: 'author',
        adapter: 'fake',
        purpose: 'implement',
        access: 'write',
        brief: 'launch error waits hanging signal',
        ephemeralTriState: 'unspecified',
        cwd: repoDirB,
        cwdRel: '.',
        entryPaths: [],
        imagePaths: [],
        isMultiMember: true,
      },
      instanceId: 'sc-w4-err',
      store,
      drivers: registry,
      signals: {
        writeDone() {
          return sigGateB.promise;
        },
        readDone() {
          return null;
        },
        prune() {
          return 0;
        },
      },
      peerInline,
      outcome: { status: 'completed', summary: 'I1-B', reportText: 'I1-B', endTurnReceived: true },
      recordedStopEvidence: undefined,
      artifactPath: null,
      artifactWriteFailed: false,
      artifactErrorMsg: undefined,
      freezeResult: null,
      reviewBasis: null,
      rawReport: actionFence({ action: 'complete' }, 'I1-B'),
      isStoppedDuringSettlement: () => false,
      isCaseStoppedOrFrozen: () => false,
      enqueueRunOp: async (_id, op) => await op(),
      trackSignal: (p) => {
        trackedB.push(p);
      },
      launchStoredRun: () => {
        throw primaryErrB;
      },
    }).finally(() => {
      settledB = true;
    });

    await waitUntil(() => trackedB.length === 1);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(settledB, false, 'launchStoredRun 抛错时仍须等待已登记的 signalPromise 收敛');
    sigGateB.resolve('ok');
    await assert.rejects(() => pB, (err) => err === primaryErrB);
    await Promise.allSettled(trackedB);

    await new Promise((r) => setImmediate(r));
    assert.deepEqual(unhandled, [], '严禁产生未捕获 Promise 拒绝');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 4 边界：emitSegmentSignalAsync 慢写盘不计入 inFlightTasks 且不导致 /v1/admin/reload 误报 409 BUSY', async () => {
  const dir = makeTempDir('ovsr-w4-reload-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const sigGate = deferred<string>();
  const sigEntered = deferred();
  let shutdownCalled = 0;

  const engine = new CaseEngine({
    instanceId: 'sc-w4-reload',
    store,
    drivers: new DriverRegistry(),
    signals: {
      writeDone() {
        sigEntered.resolve();
        return sigGate.promise;
      },
      readDone() {
        return null;
      },
      prune() {
        return 0;
      },
    },
  });
  const service = new SidecarService({ engine, store, drivers: new DriverRegistry() });
  const server = await createSidecarHttpServer({
    host: '127.0.0.1',
    port: 0,
    instanceId: 'sc-w4-reload',
    profile: 'next',
    startedAt: new Date().toISOString(),
    driverIds: [],
    service,
    getActivityCounts: () => engine.getActivityCounts(),
    idleTimeoutMs: 0,
    onDrainShutdown: async () => {
      shutdownCalled += 1;
    },
  });

  try {
    engine.emitSegmentSignalAsync('case-slow.s1', 'case-slow', 'standby');
    await sigEntered.promise;

    const counts = engine.getActivityCounts();
    assert.equal(counts.activeRuns, 0);
    assert.equal(
      counts.inFlightTasks,
      0,
      '#pendingSignalPromises 绝不得计入 getActivityCounts().inFlightTasks',
    );

    const reloadRes = await httpPostJson(server.port, '/v1/admin/reload', {
      ifInstanceId: 'sc-w4-reload',
    });
    assert.equal(
      reloadRes.statusCode,
      202,
      'emitSegmentSignalAsync 慢写盘期间 /v1/admin/reload 必须放行 202 而非误报 409 BUSY',
    );
    assert.equal(reloadRes.body['accepted'], true);

    await waitUntil(() => shutdownCalled === 1);
    sigGate.resolve('ok');
    await engine.flushSignals(500);
  } finally {
    sigGate.resolve('cleanup');
    await engine.flushSignals(500);
    await server.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
