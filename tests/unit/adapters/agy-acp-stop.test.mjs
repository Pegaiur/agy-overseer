// AGY ACP 停稳、背压、写入竞态、共享截止与异常收尾单测（零真实 child_process）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createAgyAcp } from '../../../src/adapters/agy-acp.mjs';
import { delay, waitFor, withTempDir } from '../../support/env.mjs';
import { createAcpRecorder, createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';
import { createAcpHarness, directSpec, implementationSpec, makeFakeWorktrees } from './_agy-fixture.mjs';

test('1. P0-03 & P1-09：record(started) 抛错、stdin error、stdin 不可写与延迟 EPIPE 零未处理拒绝且不发 started', async (t) => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  const tmpDir = withTempDir(t, 'agy-acp-p0-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  try {
    const h1 = createAcpHarness(tmpDir, { server: { onPrompt() {} }, contextOpts: { recordErrorTypes: ['started'] }, rpcTimeoutMs: 300 });
    const out1 = await h1.run(implementationSpec(tmpDir, 'run-record-fail'));
    await delay(20);
    assert.equal(out1.status, 'blocked');
    assert.equal(out1.reason, 'start_record_failed');
    assert.deepEqual(unhandled, []);

    const h2 = createAcpHarness(tmpDir, { server: { onPrompt() {} }, rpcTimeoutMs: 300 });
    const handle2 = h2.start(implementationSpec(tmpDir, 'run-stdin-error'));
    await waitFor(() => h2.server.state.promptSeen);
    h2.lastJob.child.stdin.emit('error', new Error('broken stdin'));
    const out2 = await handle2.done;
    await delay(20);
    assert.equal(out2.status, 'failed');
    assert.equal(out2.reason, 'stdin_error');
    assert.deepEqual(unhandled, []);

    const hUnwritable = createAcpHarness(tmpDir, { rpcTimeoutMs: 300 });
    const origBs = hUnwritable.recorder.ctx.beforeSend;
    hUnwritable.recorder.ctx.beforeSend = async (binding) => {
      await origBs(binding);
      hUnwritable.lastJob.child.stdin.destroy();
    };
    const out3 = await hUnwritable.run({ ...directSpec(tmpDir, 'run-p109-unwritable'), runsDir });
    assert.equal(out3.status, 'failed');
    assert.equal(out3.reason, 'stdin_error');
    assert.equal(hUnwritable.recorder.records.some((ev) => ev.type === 'started'), false);

    const hDelayed = createAcpHarness(tmpDir, { rpcTimeoutMs: 300 });
    const origDelayedBs = hDelayed.recorder.ctx.beforeSend;
    hDelayed.recorder.ctx.beforeSend = async (binding) => {
      await origDelayedBs(binding);
      const origWrite = hDelayed.lastJob.child.stdin.write.bind(hDelayed.lastJob.child.stdin);
      hDelayed.lastJob.child.stdin.write = (chunk, cb) => {
        if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
          setTimeout(() => {
            const err = Object.assign(new Error('delayed EPIPE write failure'), { code: 'EPIPE' });
            if (typeof cb === 'function') cb(err);
            hDelayed.lastJob.child.stdin.destroy();
          }, 25);
          return true;
        }
        return origWrite(chunk, cb);
      };
    };
    const out4 = await hDelayed.run({ ...directSpec(tmpDir, 'run-p109-delayed'), runsDir });
    assert.equal(out4.status, 'failed');
    assert.equal(hDelayed.recorder.records.some((ev) => ev.type === 'started'), false);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('2. P1-06：准备超时后迟到完成补清理目录不启动进程；停稳证据不足保留 --gemini-dir 并记录提示', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-p106-');
  let resolvePrep;
  let createCount = 0;
  let spawnCount = 0;
  const cleaned = [];
  const recorder = createAcpRecorder();
  const adapter = createAgyAcp({
    resolveExe: () => 'fake-agy.exe',
    worktrees: {
      prepareWorktree: () => new Promise((resolve) => { resolvePrep = resolve; }),
      createIsolatedGeminiDir(runId) {
        createCount += 1;
        const dir = path.join(tmpDir, `gemini-${runId}`);
        fs.mkdirSync(dir, { recursive: true });
        return dir;
      },
      cleanupIsolatedGeminiDir(dir) {
        cleaned.push(dir);
        fs.rmSync(dir, { recursive: true, force: true });
      },
    },
    spawnProcess: () => {
      spawnCount += 1;
      throw new Error('不应启动子进程');
    },
    closeGraceMs: 20,
    totalStopBudgetMs: 400,
  });
  const handle = adapter.start(implementationSpec(tmpDir, 'run-late'), recorder.ctx);
  await waitFor(() => typeof resolvePrep === 'function');
  const stopping = handle.stop();
  const outLate = await handle.done;
  await stopping;
  assert.equal(outLate.status, 'unknown');
  assert.equal(outLate.reason, 'prepare_stop_timeout');
  assert.equal(createCount, 0);
  resolvePrep({ dirtyScopedFiles: [], worktreePath: path.join(tmpDir, 'wt-run-late'), baseline: { commitRef: 'abc', dirtyFiles: [] } });
  await waitFor(() => createCount === 1 && cleaned.length === 1);
  assert.equal(spawnCount, 0);
  assert.equal(fs.existsSync(path.join(tmpDir, 'gemini-run-late')), false);
  assert.equal(recorder.records.some((event) => event.type === 'bound'), false);

  const keepHarness = createAcpHarness(tmpDir, {
    server: { onPrompt() {} },
    finalEvidence: { childExited: false, runnerExited: true, queryOk: false, activeProcesses: null, forced: false },
    cancelGraceMs: 60,
    closeGraceMs: 40,
    totalStopBudgetMs: 300,
  });
  const keepHandle = keepHarness.start(implementationSpec(tmpDir, 'run-keep-dir'));
  await waitFor(() => keepHarness.server.state.promptSeen);
  await keepHandle.stop();
  const keepOut = await keepHandle.done;
  assert.equal(keepOut.status, 'unknown');
  assert.equal(keepOut.reason, 'stop_proof_incomplete');
  assert.equal(fs.existsSync(keepHarness.worktrees.createdGeminiDirs[0]), true);
  assert.match(keepOut.message, /保留隔离目录/);
  assert.ok(keepHarness.recorder.progresses.some((item) => item.kind === 'notice' && item.message.includes('保留隔离目录')));
});

test('3. sendJsonLine 背压不误判失败；权限回复写失败叠加迟到 end_turn 仍落 failed / stdin_error', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-bp-');
  const h1 = createAcpHarness(tmpDir, {
    procOpts: { backpressure: true },
    server: {
      sessionId: 'sess-bp',
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-bp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '背压正常完成' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: 950, method: 'session/request_permission', params: { sessionId: 'sess-bp', options: [{ kind: 'reject_once', optionId: 'deny-bp' }] } });
      },
    },
    onClientMsg(msg, io, { server }) {
      if (!msg.method && msg.id === 950) {
        io.sendToAdapter({ jsonrpc: '2.0', id: server.state.promptId, result: { stopReason: 'end_turn' } });
        return;
      }
      server.handler(msg, io);
    },
  });
  const out1 = await h1.run(directSpec(tmpDir, 'run-bp'));
  assert.equal(out1.status, 'completed');
  assert.deepEqual(out1.result.warnings, ['interaction_unavailable']);

  const h2 = createAcpHarness(tmpDir, {
    server: {
      sessionId: 'sess-race',
      onPrompt(msg, io) {
        setImmediate(() => {
          const origWrite = h2.lastJob.child.stdin.write.bind(h2.lastJob.child.stdin);
          h2.lastJob.child.stdin.write = (chunk, ...rest) => {
            if (String(chunk).includes('"id":951')) throw new Error('EPIPE broken pipe');
            return origWrite(chunk, ...rest);
          };
          io.sendToAdapter({ jsonrpc: '2.0', id: 951, method: 'session/request_permission', params: { sessionId: 'sess-race', options: [{ kind: 'reject_once', optionId: 'deny-race' }] } });
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-race', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '迟到报告' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        });
      },
    },
    rpcTimeoutMs: 300,
  });
  const out2 = await h2.run(directSpec(tmpDir, 'run-stdin-race'));
  assert.equal(out2.status, 'failed');
  assert.equal(out2.reason, 'stdin_error');
});

test('4. B2-04：exit/readline 排空仲裁不误判 unexpected_exit、崩溃诚实 failed 与停止预算不倒挂', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-b204-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const wtStub = makeFakeWorktrees(tmpDir);

  const raceHarness = createAcpHarness(tmpDir, {
    worktrees: wtStub,
    server: {
      sessionId: 'sess-b204-race',
      initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
      onPrompt(msg, { sendToAdapter, finishExit }) {
        sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-b204-race', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '竞态完成报告' } } } });
        sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        finishExit(0);
      },
    },
    closeGraceMs: 200,
  });
  const raceOut = await raceHarness.run({ ...directSpec(tmpDir, 'run-b204-exit-race'), runsDir });
  assert.equal(raceOut.status, 'completed');
  assert.equal(raceOut.reason, 'completed');

  const crashHarness = createAcpHarness(tmpDir, {
    worktrees: wtStub,
    server: {
      sessionId: 'sess-b204-crash',
      initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
      onPrompt(_msg, { finishExit }) {
        setTimeout(() => finishExit(1), 5);
      },
    },
    closeGraceMs: 200,
  });
  const crashOut = await crashHarness.run({ ...directSpec(tmpDir, 'run-b204-crash'), runsDir });
  assert.equal(crashOut.status, 'failed');
  assert.equal(crashOut.reason, 'unexpected_exit');

  const observedKillTimeouts = [];
  const observedWaitFinalTimeouts = [];
  const budgetHarness = createAcpHarness(tmpDir, {
    worktrees: wtStub,
    server: { sessionId: 'sess-b204-budget', initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' }, onPrompt() {} },
    onClientMsg(msg, io, { server }) {
      if (msg.method === 'session/cancel' || msg.method === 'session/close') return;
      server.handler(msg, io);
    },
    procOpts: { autoEndOnStdinEnd: false, autoEndOnStdinClose: false },
    decorateJob(fake) {
      const origStop = fake.stop.bind(fake);
      fake.stop = async (opts) => {
        observedKillTimeouts.push(opts.totalBudgetMs);
        observedWaitFinalTimeouts.push(opts.cleanupBudgetMs);
        return origStop(opts);
      };
    },
    cancelGraceMs: 40,
    closeGraceMs: 30,
    forceKillBudgetMs: 35,
    cleanupBudgetMs: 10,
    totalStopBudgetMs: 30,
  });
  const budgetHandle = budgetHarness.start({ ...directSpec(tmpDir, 'run-b204-budget'), runsDir });
  await waitFor(() => budgetHarness.recorder.records.some((r) => r.type === 'started'));
  await budgetHandle.stop();
  const budgetOut = await budgetHandle.done;
  assert.equal(budgetOut.status, 'unknown');
  assert.equal(budgetOut.reason, 'forced_stop');
  assert.equal(observedKillTimeouts.length, 1);
  assert.ok(observedKillTimeouts[0] > 0 && observedKillTimeouts[0] <= 35);
  assert.ok(observedWaitFinalTimeouts.every((ms) => ms > 0 && ms <= 35));
});

test('5. P1-02 回归：session/prompt 写入待确认期间收到 stop 矩阵（确认取消/超时不明/已回包/背压延迟确认）', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-p102-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const makeSpec = (runId, prompt) => ({ ...directSpec(tmpDir, runId, { prompt }), runsDir });

  await t.test('5a. 写入待确认期间 stop，写回调确认并响应 cancel 落 cancelled', async () => {
    let cancelSeen = false;
    let pendingPromptMsg = null;
    let pendingPromptIo = null;
    let pendingWriteCb = null;
    let writeStartedResolve;
    const writeStarted = new Promise((r) => { writeStartedResolve = r; });

    const harness = createAcpHarness(tmpDir, {
      server: {
        sessionId: 'sess-p102-a',
        initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
        onPrompt(msg, io) { pendingPromptMsg = msg; pendingPromptIo = io; },
      },
      onClientMsg(msg, io, { server }) {
        if (msg.method === 'session/cancel') {
          cancelSeen = true;
          if (pendingPromptMsg && pendingPromptIo) {
            pendingPromptIo.sendToAdapter({ jsonrpc: '2.0', id: pendingPromptMsg.id, result: { stopReason: 'cancelled' } });
          }
          return;
        }
        server.handler(msg, io);
      },
      cancelGraceMs: 250,
      closeGraceMs: 200,
      totalStopBudgetMs: 800,
    });
    const origBs = harness.recorder.ctx.beforeSend;
    harness.recorder.ctx.beforeSend = async (binding) => {
      await origBs(binding);
      const origWrite = harness.lastJob.child.stdin.write.bind(harness.lastJob.child.stdin);
      harness.lastJob.child.stdin.write = (chunk, cb) => {
        if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
          origWrite(chunk);
          pendingWriteCb = cb;
          writeStartedResolve();
          return true;
        }
        return origWrite(chunk, cb);
      };
    };
    const handle = harness.start(makeSpec('run-p102-confirm', '待确认写后取消'));
    await writeStarted;
    const stopPromise = handle.stop();
    await delay(15);
    pendingWriteCb(null);
    await stopPromise;
    const out = await handle.done;
    assert.equal(cancelSeen, true);
    assert.equal(out.status, 'cancelled');
    assert.equal(out.reason, 'cancelled');
    assert.equal(harness.recorder.records.some((r) => r.type === 'started'), false);
  });

  await t.test('5b. 写回调永不返回且无 RPC 结果落 unknown / prompt_delivery_unconfirmed', async () => {
    let writeStartedResolve;
    const writeStarted = new Promise((r) => { writeStartedResolve = r; });
    const harness = createAcpHarness(tmpDir, {
      server: { sessionId: 'sess-p102-b', initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' }, onPrompt() {} },
      finalEvidence: { childExited: true, childExitCode: 0, runnerExited: true, runnerExitCode: 0, queryOk: true, activeProcesses: 0, forced: false },
      cancelGraceMs: 40,
      closeGraceMs: 40,
      totalStopBudgetMs: 120,
    });
    const origBs = harness.recorder.ctx.beforeSend;
    harness.recorder.ctx.beforeSend = async (binding) => {
      await origBs(binding);
      const origWrite = harness.lastJob.child.stdin.write.bind(harness.lastJob.child.stdin);
      harness.lastJob.child.stdin.write = (chunk, cb) => {
        if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
          writeStartedResolve();
          return false;
        }
        return origWrite(chunk, cb);
      };
    };
    const handle = harness.start(makeSpec('run-p102-unconfirmed', '无法确认投递'));
    await writeStarted;
    await handle.stop();
    const out = await handle.done;
    assert.equal(out.status, 'unknown');
    assert.equal(out.reason, 'prompt_delivery_unconfirmed');
    assert.equal(harness.recorder.records.some((r) => r.type === 'started'), false);
  });

  await t.test('5c. 写入待确认期间收到真实 end_turn RPC 结果不被忽略', async () => {
    let writeStartedResolve;
    const writeStarted = new Promise((r) => { writeStartedResolve = r; });
    let promptMsg = null;
    let promptIo = null;
    const harness = createAcpHarness(tmpDir, {
      server: { sessionId: 'sess-p102-c', initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' }, onPrompt(msg, io) { promptMsg = msg; promptIo = io; } },
      cancelGraceMs: 250,
      closeGraceMs: 200,
      totalStopBudgetMs: 800,
    });
    const origBs = harness.recorder.ctx.beforeSend;
    harness.recorder.ctx.beforeSend = async (binding) => {
      await origBs(binding);
      const origWrite = harness.lastJob.child.stdin.write.bind(harness.lastJob.child.stdin);
      harness.lastJob.child.stdin.write = (chunk, cb) => {
        if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
          origWrite(chunk);
          writeStartedResolve();
          return true;
        }
        return origWrite(chunk, cb);
      };
    };
    const handle = harness.start(makeSpec('run-p102-rpc', '待确认期间已回包'));
    await writeStarted;
    await waitFor(() => Boolean(promptMsg));
    const stopPromise = handle.stop();
    await delay(10);
    promptIo.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-p102-c', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '真实终稿不应被忽略' } } } });
    promptIo.sendToAdapter({ jsonrpc: '2.0', id: promptMsg.id, result: { stopReason: 'end_turn' } });
    await stopPromise;
    const out = await handle.done;
    assert.equal(out.status, 'completed');
    assert.equal(out.reason, 'completed');
  });

  await t.test('5d. 背压 + 延迟写确认：started 严格在真实写回调确认后触发', async () => {
    let releaseWriteCb = null;
    let writeCalledResolve;
    const writeCalled = new Promise((r) => { writeCalledResolve = r; });
    const harness = createAcpHarness(tmpDir, {
      server: {
        sessionId: 'sess-p102-d',
        initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
        onPrompt(msg, io) {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-p102-d', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '背压完成报告' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
    });
    const origBs = harness.recorder.ctx.beforeSend;
    harness.recorder.ctx.beforeSend = async (binding) => {
      await origBs(binding);
      const origWrite = harness.lastJob.child.stdin.write.bind(harness.lastJob.child.stdin);
      harness.lastJob.child.stdin.write = (chunk, cb) => {
        if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
          releaseWriteCb = () => origWrite(chunk, cb);
          writeCalledResolve();
          return false;
        }
        return origWrite(chunk, cb);
      };
    };
    const handle = harness.start(makeSpec('run-p102-backpressure', '背压写入测试'));
    await writeCalled;
    await delay(20);
    assert.equal(harness.recorder.records.some((r) => r.type === 'started'), false);
    releaseWriteCb();
    const out = await handle.done;
    assert.equal(out.status, 'completed');
    assert.equal(harness.recorder.records.some((r) => r.type === 'started'), true);
  });
});

test('6. 共享截止不放大耗时、运行期配置更新强停附 stopEvidence 与缺终帧/dispose/超时/异步 spawn 错误回归', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-p103-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  const wtStub = makeFakeWorktrees(tmpDir);
  const observedStopCalls = [];
  let runnerKillCalled = false;

  const hDeadline = createAcpHarness(tmpDir, {
    worktrees: wtStub,
    server: { sessionId: 'sess-p103-a', initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' }, onPrompt() {} },
    onClientMsg(msg, io, { server }) {
      if (msg.method === 'session/cancel' || msg.method === 'session/close') return;
      server.handler(msg, io);
    },
    procOpts: { autoEndOnStdinEnd: false, autoEndOnStdinClose: false },
    decorateJob(fake) {
      fake.child.pid = 42424;
      fake.stop = async (opts) => {
        observedStopCalls.push(opts);
        await delay(Math.max(1, Math.min(opts.totalBudgetMs, 80)));
        runnerKillCalled = true;
        fake.child.exitCode = 1;
        fake.child.stdout.end();
        fake.child.emit('exit', 1, null);
        return { protocolStop: false, forced: false, killExit: 'ETIMEDOUT', exitSeen: false, closeSeen: false, residualRisk: 'kill_timeout' };
      };
    },
    cancelGraceMs: 60,
    closeGraceMs: 30,
    forceKillBudgetMs: 40,
    cleanupBudgetMs: 20,
    totalStopBudgetMs: 120,
  });
  const handle = hDeadline.start({ ...directSpec(tmpDir, 'run-p103-deadline'), runsDir });
  await waitFor(() => hDeadline.recorder.records.some((r) => r.type === 'started'));
  const t0 = performance.now();
  await handle.stop();
  const out = await handle.done;
  const elapsedMs = performance.now() - t0;
  assert.equal(observedStopCalls.length, 1);
  assert.ok(observedStopCalls[0].totalBudgetMs > 0 && observedStopCalls[0].totalBudgetMs <= 120);
  assert.equal(runnerKillCalled, true);
  assert.ok(elapsedMs < 600);
  assert.equal(out.status, 'unknown');
  assert.equal(out.reason, 'stop_proof_incomplete');
  assert.equal(out.result.stopEvidence.residualRisk, 'kill_timeout');
  assert.equal(wtStub.cleanedGeminiDirs.length, 0);
  assert.equal(fs.existsSync(wtStub.createdGeminiDirs[0]), true);

  // 运行期配置更新不中断且强停 forced_stop 附带 stopEvidence
  const driftHarness = createAcpHarness(tmpDir, {
    procOpts: { autoEndOnStdinEnd: false, autoEndOnStdinClose: false },
    server: {
      sessionId: 'sess-drift-force',
      onPrompt(_msg, io) {
        setImmediate(() => {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-drift-force', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'model', currentValue: 'gemini-helium' }, { id: 'thought_level', currentValue: 'low' }, { id: 'mode', currentValue: 'auto' }] } },
          });
        });
      },
    },
    onClientMsg(msg, io, { server }) {
      if (msg.method === 'session/cancel') return;
      server.handler(msg, io);
    },
    cancelGraceMs: 40,
    closeGraceMs: 40,
    forceKillBudgetMs: 80,
    cleanupBudgetMs: 40,
    totalStopBudgetMs: 220,
  });
  const driftHandle = driftHarness.start({ ...directSpec(tmpDir, 'run-drift-forced', { profile: 'worker' }), runsDir });
  await waitFor(() => driftHarness.recorder.records.some((r) => r.type === 'started'));
  await driftHandle.stop();
  const driftOut = await driftHandle.done;
  assert.equal(driftOut.status, 'unknown');
  assert.equal(driftOut.reason, 'forced_stop');
  assert.equal(driftOut.binding.observed.thoughtLevel, 'low');
  assert.equal(driftOut.result.stopEvidence.forced, true);

  // P0-1 / P1-1 场景矩阵（原 process-tree.test.mjs 用例 10）
  async function runScenario(mode) {
    let promptSentResolve;
    const promptSent = new Promise((r) => { promptSentResolve = r; });
    const adapter = createAgyAcp({
      resolveExe: async () => 'C:\\fake\\agy.exe',
      worktrees: {
        createIsolatedGeminiDir: () => {
          const d = path.join(tmpDir, `gemini-p01-${mode}`);
          fs.mkdirSync(d, { recursive: true });
          return d;
        },
        cleanupIsolatedGeminiDir: () => {},
        freezeReport: async ({ runId, reportText }) => ({ reportPath: path.join(tmpDir, `${runId}-report.md`), reportBytes: Buffer.byteLength(reportText, 'utf8'), beforeEvidences: [] }),
      },
      spawnProcess: () => createFakeAcpProcess(
        (msg, io) => {
          if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-reg' } });
          else if (msg.method === 'session/set_config_option') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [] } });
          else if (msg.method === 'session/prompt') {
            promptSentResolve(msg.id);
            if (mode === 'non_end_turn') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'max_tokens' } });
          } else if (msg.method === 'session/close') {
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
            setImmediate(() => io.finishExit(0, null));
          }
        },
        {
          exe: 'C:\\fake\\agy.exe',
          asyncSpawnError: mode === 'async_spawn_error' ? Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) : null,
        },
      ),
      cancelGraceMs: 60,
      closeGraceMs: 40,
      forceKillBudgetMs: 100,
      cleanupBudgetMs: 40,
      totalStopBudgetMs: 300,
      rpcTimeoutMs: 500,
    });
    const h = adapter.start(
      { ...directSpec(tmpDir, `run-p01-${mode}`, { profile: 'worker', title: mode, prompt: 'test' }), runsDir, ...(mode === 'deadline' ? { deadlineAt: Date.now() + 80 } : {}) },
      {
        assertCurrent() {},
        async beforeSend() {},
        async record(ev) { if (mode === 'dispose_before_send' && ev.type === 'bound') void h.dispose(); },
        progress() {},
      },
    );
    if (mode === 'stop_no_cancel_frame') { await promptSent; await h.stop(); }
    else if (mode === 'dispose_after_send') { await promptSent; await h.dispose(); }
    return h.done;
  }

  const s1 = await runScenario('stop_no_cancel_frame');
  assert.equal(s1.status, 'unknown');
  assert.equal(s1.reason, 'stop_without_terminal_frame');
  const s2 = await runScenario('dispose_after_send');
  assert.equal(s2.status, 'unknown');
  assert.equal(s2.reason, 'disposed');
  const s3 = await runScenario('dispose_before_send');
  assert.equal(s3.status, 'cancelled');
  assert.equal(s3.reason, 'cancelled_before_send');
  const s4 = await runScenario('non_end_turn');
  assert.equal(s4.status, 'unknown');
  assert.equal(s4.reason, 'missing_terminal_frame');
  const s5 = await runScenario('deadline');
  assert.equal(s5.status, 'unknown');
  assert.equal(s5.reason, 'deadline_exceeded');
  const spawnT0 = Date.now();
  const s6 = await runScenario('async_spawn_error');
  assert.equal(s6.status, 'failed');
  assert.equal(s6.reason, 'ENOENT');
  assert.ok(Date.now() - spawnT0 < 400);
});
