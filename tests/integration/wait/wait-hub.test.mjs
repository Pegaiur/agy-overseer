// tests/integration/wait/wait-hub.test.mjs — wait-hub 共享监听中心、缺席/重建目录唤醒、符号链接过滤、stdio 取消与 512 KiB 降级集成测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createWaitHub } from '../../../src/mcp/wait-hub.mjs';
import { fitWaitResponseBudget, measureFullJsonRpcBytes } from '../../../src/mcp/wait-orchestrator.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { assertNoLeaks } from '../../support/asserts.mjs';
import { delay, withTempDir } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';
import { createMcpHarness, makeInitReq, makeTestHost } from '../../support/harness/mcp.mjs';

test('1. wait-hub 单飞 dirty 合并(禁 tick)、目录重建屏蔽旧回调、server.close() 终止在途与定点扫描零 readdirSync', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wh-core-');
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });

  await t.test('1a. 禁 tick 单飞 dirty 合并唤醒完成', async () => {
    const hubA = createWaitHub({ signalsDir });
    t.after(() => hubA.close());
    let inFlight = 0;
    let maxInFlight = 0;
    let checkCalls = 0;
    const firstGate = createGate();
    t.after(() => firstGate.release());
    const mcp = await createMcpHarness(t, {
      host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
      waitHub: hubA,
      waitSlowTickMs: 60_000,
      ipc: {
        async callWithMeta() {
          checkCalls += 1;
          const myCall = checkCalls;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            if (myCall === 1) {
              await firstGate.hold();
              return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-dirty', status: 'running', updatedAt: myCall } } };
            }
            return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-dirty', status: 'completed', updatedAt: myCall } } };
          } finally {
            inFlight -= 1;
          }
        },
      },
    });
    const wp = mcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: 'r-dirty' }], timeoutSec: 10 });
    await firstGate.entered;
    for (let i = 1; i <= 3; i += 1) {
      fs.writeFileSync(path.join(signalsDir, 'r-dirty.done'), JSON.stringify({ v: 1, runId: 'r-dirty', status: 'completed', endedAt: Date.now() + i }), 'utf8');
      await delay(15);
    }
    firstGate.release();
    const wResp = await wp;
    assert.equal(wResp.result.structuredContent.data.items[0].state, 'settled');
    assert.equal(maxInFlight, 1);
  });

  await t.test('1b. 目录重建(ino 变更)重建 watcher 并屏蔽旧回调', () => {
    const origWatch = fs.watch;
    const origLstat = fs.lstatSync;
    const fakeWatchers = [];
    const savedErrorHandlers = [];
    let fakeIno = 100n;
    const fakeHubDir = path.join(tmpDir, 'rebuilt-sig');
    fs.mkdirSync(fakeHubDir, { recursive: true });
    fs.lstatSync = (p, opts) => {
      if (String(p).toLowerCase() === fakeHubDir.toLowerCase()) {
        const real = origLstat(p, opts);
        return { ...real, isSymbolicLink: () => false, isDirectory: () => true, dev: 1n, ino: fakeIno, birthtimeMs: Number(fakeIno), birthtimeNs: fakeIno * 1000n };
      }
      return origLstat(p, opts);
    };
    fs.watch = (_dir, _opts, cb) => {
      const idx = fakeWatchers.length;
      const listeners = new Map();
      const fw = {
        cb,
        closed: false,
        on(ev, fn) { listeners.set(ev, fn); if (ev === 'error') savedErrorHandlers[idx] = fn; },
        removeAllListeners() { listeners.clear(); },
        close() { fw.closed = true; },
        unref() {},
      };
      fakeWatchers.push(fw);
      return fw;
    };
    try {
      const hubB = createWaitHub({ signalsDir: fakeHubDir });
      const events = [];
      const sub = hubB.subscribe({ getSignalIds: () => new Set(['sig-1']), onEvent: (e) => events.push(e) });
      fakeIno = 200n;
      hubB.ensureWatcher();
      assert.equal(fakeWatchers[0].closed, true);
      fakeWatchers[0].cb('rename', 'sig-1.done');
      savedErrorHandlers[0](new Error('stale'));
      assert.equal(events.length, 0);
      fakeWatchers[1].cb('rename', 'sig-1.done');
      assert.equal(events.length, 1);
      sub.unsubscribe();
      hubB.close();
    } finally {
      fs.watch = origWatch;
      fs.lstatSync = origLstat;
    }
  });

  await t.test('1c. server.close() 中止在途等待', async () => {
    const closeHub = createWaitHub({ signalsDir });
    t.after(() => closeHub.close());
    const closeMcp = await createMcpHarness(t, {
      host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
      waitHub: closeHub,
      waitSlowTickMs: 200,
      ipc: { async callWithMeta() { return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-close', status: 'running', updatedAt: 1 } } }; } },
    });
    const closeWaitP = closeMcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: 'r-close' }], timeoutSec: 30 });
    await delay(30);
    closeMcp.close();
    assert.equal(await closeWaitP, null);
    assert.equal(closeHub.getSubscriberCount(), 0);
  });

  await t.test('1d. scanSignals 定点检查不调用 fs.readdirSync、忽略目录外软链并兼容 waiting', () => {
    const outsideFile = path.join(tmpDir, 'outside.json');
    fs.writeFileSync(outsideFile, JSON.stringify({ v: 1, runId: 'run-sym', status: 'completed', endedAt: 123 }), 'utf8');
    const symPath = path.join(signalsDir, 'run-sym.done');
    let createdRealSymlink = false;
    try {
      fs.symlinkSync(outsideFile, symPath);
      createdRealSymlink = true;
    } catch {
      createdRealSymlink = false;
    }
    if (!createdRealSymlink) {
      fs.writeFileSync(symPath, JSON.stringify({ v: 1, runId: 'run-sym', status: 'completed', endedAt: 123 }), 'utf8');
    }

    const origReaddir = fs.readdirSync;
    const origRealpath = fs.realpathSync;
    const origRealpathNative = origRealpath.native;
    let readdirCalled = 0;
    const readdirMock = t.mock.method(fs, 'readdirSync', (...args) => {
      readdirCalled += 1;
      return origReaddir(...args);
    });
    const mapSymPath = (p) => (String(p).toLowerCase().endsWith('run-sym.done') ? outsideFile : null);
    const rpMock = createdRealSymlink
      ? null
      : t.mock.method(fs, 'realpathSync', (p, ...rest) => mapSymPath(p) ?? origRealpath.call(fs, p, ...rest));
    const rpNativeMock = createdRealSymlink || typeof origRealpathNative !== 'function'
      ? null
      : t.mock.method(origRealpath, 'native', (p, ...rest) => mapSymPath(p) ?? origRealpathNative.call(origRealpath, p, ...rest));
    try {
      const scanHub = createWaitHub({ signalsDir });
      fs.writeFileSync(
        path.join(signalsDir, 'targeted-1.done'),
        JSON.stringify({ v: 1, runId: 'targeted-1', status: 'completed', endedAt: 100, extra: 'secret' }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(signalsDir, 'case-wake.s1.done'),
        JSON.stringify({ v: 1, runId: 'case-wake.s1', status: 'waiting', endedAt: 200 }),
        'utf8',
      );
      const found = scanHub.scanSignals(new Set(['targeted-1', 'case-wake.s1', 'missing-2', 'run-sym']));
      assert.equal(readdirCalled, 0);
      assert.equal(found.has('missing-2'), false);
      assert.equal(found.has('run-sym'), false, '目录外符号链接 .done 必须被忽略');
      const targeted = found.get('targeted-1');
      assert.equal(targeted?.v, 1);
      assert.equal(targeted?.runId, 'targeted-1');
      assert.equal(targeted?.status, 'completed');
      assert.equal(targeted?.endedAt, 100);
      assert.deepEqual(found.get('case-wake.s1'), { v: 1, runId: 'case-wake.s1', status: 'waiting', endedAt: 200 });
      scanHub.close();
    } finally {
      readdirMock.mock.restore();
      rpNativeMock?.mock.restore();
      rpMock?.mock.restore();
    }
  });
});

test('2. 迁自 signals 语义：缺席目录不建目录有界超时、目录创建/重建恢复、信号附加字段零外泄与超时前最终扫描', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wh-dirlife-');
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));

  // 2a) 目录始终不存在：不自动创建目录，按超时有界返回 timedOut:true
  const neverDir = path.join(tmpDir, 'never-exists');
  const neverHub = createWaitHub({ signalsDir: neverDir });
  t.after(() => neverHub.close());
  const neverMcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
    waitHub: neverHub,
    waitSlowTickMs: 50,
    ipc: { async callWithMeta() { return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-miss', status: 'running', updatedAt: 1 } } }; } },
  });
  const missResp = await neverMcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: 'r-miss' }], timeoutSec: 1 });
  assert.equal(fs.existsSync(neverDir), false);
  assert.equal(missResp.result.structuredContent.data.timedOut, true);
  assert.equal(missResp.result.structuredContent.data.items[0].state, 'pending');

  // 2b) 挂载时目录缺失，稍后创建并落盘信号（配合慢速兜底与 watcher 重绑恢复唤醒）
  const appearDir = path.join(tmpDir, 'appear-later');
  const appearHub = createWaitHub({ signalsDir: appearDir });
  t.after(() => appearHub.close());
  let appeared = false;
  const appearMcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
    waitHub: appearHub,
    waitSlowTickMs: 40,
    ipc: {
      async callWithMeta() {
        return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-appear', status: appeared ? 'completed' : 'running', updatedAt: appeared ? 2 : 1 } } };
      },
    },
  });
  const appearP = appearMcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: 'r-appear' }], timeoutSec: 5 });
  await delay(50);
  appeared = true;
  fs.mkdirSync(appearDir, { recursive: true });
  fs.writeFileSync(
    path.join(appearDir, 'r-appear.done'),
    JSON.stringify({ v: 1, runId: 'r-appear', status: 'completed', endedAt: 111, extra: 'SIGNAL_EXTRA_SECRET' }),
    'utf8',
  );
  const appearResp = await appearP;
  assert.equal(appearResp.result.structuredContent.data.timedOut, false);
  assert.equal(appearResp.result.structuredContent.data.items[0].state, 'settled');
  assertNoLeaks(appearResp, ['SIGNAL_EXTRA_SECRET'], 'overseer_wait 回包');

  // 2c) 目录删除后重建（真实 FS）：watcher 重绑并捕获重建后的唤醒完成
  const recreateDir = path.join(tmpDir, 'recreate-dir');
  fs.mkdirSync(recreateDir, { recursive: true });
  const recreateHub = createWaitHub({ signalsDir: recreateDir });
  t.after(() => recreateHub.close());
  let recreatedDone = false;
  const recreateMcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
    waitHub: recreateHub,
    waitSlowTickMs: 40,
    ipc: {
      async callWithMeta() {
        return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-recreate', status: recreatedDone ? 'failed' : 'running', updatedAt: recreatedDone ? 2 : 1 } } };
      },
    },
  });
  const recreateP = recreateMcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: 'r-recreate' }], timeoutSec: 5 });
  await delay(30);
  fs.rmSync(recreateDir, { recursive: true, force: true });
  await delay(30);
  recreatedDone = true;
  fs.mkdirSync(recreateDir, { recursive: true });
  fs.writeFileSync(path.join(recreateDir, 'r-recreate.done'), JSON.stringify({ v: 1, runId: 'r-recreate', status: 'failed', endedAt: 222 }), 'utf8');
  const recreateResp = await recreateP;
  assert.equal(recreateResp.result.structuredContent.data.timedOut, false);
  assert.equal(recreateResp.result.structuredContent.data.items[0].state, 'settled');

  // 2d) 超时前最终同步核验：waitSlowTickMs 远大于 timeoutSec，等待窗过期后仍通过 useCache:false 终核返回 settled
  const finalDir = path.join(tmpDir, 'final-check');
  const finalHub = createWaitHub({ signalsDir: finalDir });
  t.after(() => finalHub.close());
  let checkCount = 0;
  let sawFinalVerify = false;
  const finalMcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
    waitHub: finalHub,
    waitSlowTickMs: 60_000,
    ipc: {
      async callWithMeta(_req, opts) {
        checkCount += 1;
        if (opts?.useCache === false) sawFinalVerify = true;
        return {
          writeDispatched: true,
          aborted: false,
          result: { ok: true, data: { runId: 'r-last', status: opts?.useCache === false ? 'completed' : 'running', updatedAt: checkCount } },
        };
      },
    },
  });
  const finalResp = await finalMcp.callTool('overseer_wait', { targets: [{ kind: 'run', runId: 'r-last' }], timeoutSec: 1 });
  assert.equal(sawFinalVerify, true);
  assert.equal(finalResp.result.structuredContent.data.items[0].state, 'settled');
  assert.equal(finalResp.result.structuredContent.data.timedOut, true);
  assert.equal(finalResp.result.structuredContent.data.nextWait, null);
});

test('3. attachStdio 取消生命周期与 512 KiB 分级降级', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wh-stdio-');
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const waitHub = createWaitHub({ signalsDir });
  t.after(() => waitHub.close());

  const mcp = await createMcpHarness(t, {
    init: false,
    host: makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir }),
    waitHub,
    waitSlowTickMs: 200,
    ipc: { async callWithMeta() { return { writeDispatched: true, aborted: false, result: { ok: true, data: { runId: 'r-hang', status: 'running', updatedAt: 1 } } }; } },
  });
  const h = mcp.attachStdio();
  h.send(makeInitReq(1));
  h.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });
  h.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 999 } });
  await h.transport.waitIdle();
  assert.equal(h.allFrames.length, 1);

  h.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'r-hang' }], timeoutSec: 30 } } });
  h.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } });
  await h.transport.waitIdle();
  assert.equal(h.allFrames.length, 1);
  assert.equal(waitHub.getSubscriberCount(), 0);
  h.close();
  h.close();

  const giantPayload = {
    ok: true,
    data: {
      tool: 'overseer_wait',
      mode: 'any',
      timedOut: false,
      cancelled: false,
      items: [{ ref: 'r1', kind: 'run', state: 'pending', summary: 'x'.repeat(10_000) }],
      aliases: [{ ref: 'r1', targetKey: 'run:r1', runId: 'r1' }],
      counts: { total: 1, settled: 0, awaiting_human: 0, superseded: 0, pending: 1, error: 0 },
      nextWait: { tool: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'r1' }], mode: 'any', timeoutSec: 10 } },
    },
  };
  const compressed = fitWaitResponseBudget({ rpcId: 1, payload: giantPayload, isSubmitWait: false, maxResponseBytes: 1500 });
  assert.equal(compressed.ok, true);
  assert.equal(compressed.data.truncated, true);
  assert.ok(compressed.data.items[0].summary.length <= 120);

  const tooLargeWait = fitWaitResponseBudget({ rpcId: 1, payload: giantPayload, isSubmitWait: false, maxResponseBytes: 560 });
  assert.equal(tooLargeWait.ok, false);
  assert.equal(tooLargeWait.error.code, ERROR_CODES.TOO_LARGE);
  assert.ok(measureFullJsonRpcBytes(1, tooLargeWait) <= 560);

  const minSubmitExpected = {
    ok: true,
    data: {
      tool: 'overseer_submit_wait',
      mode: 'any',
      timedOut: false,
      cancelled: false,
      items: [],
      aliases: [],
      counts: { total: 0, settled: 0, awaiting_human: 0, superseded: 0, pending: 0, error: 0 },
      nextWait: null,
      receipt: { requestId: 'req-min', caseId: 'c1', runId: 'r1' },
      truncated: true,
    },
  };
  const minCap = measureFullJsonRpcBytes(1, minSubmitExpected);
  const minSubmit = fitWaitResponseBudget({
    rpcId: 1,
    payload: { ok: true, data: { ...giantPayload.data, tool: 'overseer_submit_wait', receipt: { requestId: 'req-min', caseId: 'c1', runId: 'r1' } } },
    isSubmitWait: true,
    submittedRequestId: 'req-min',
    minimalReceipt: { requestId: 'req-min', caseId: 'c1', runId: 'r1' },
    maxResponseBytes: minCap,
  });
  assert.equal(minSubmit.ok, true);
  assert.deepEqual(minSubmit.data.receipt, { requestId: 'req-min', caseId: 'c1', runId: 'r1' });
  assert.ok(measureFullJsonRpcBytes(1, minSubmit) <= minCap);
});
