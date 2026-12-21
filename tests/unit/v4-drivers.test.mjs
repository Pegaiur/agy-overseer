// v4 Batch 2 单元测试：公共 ACP 传输/会话、Hermes CLI 探测与记忆域、Hermes ACP 驱动、Driver Registry、rawPrompt 统一上下文装配与 AGY 重挂/会话目录。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  MAX_TOOL_EVENTS,
  attachAcpLineReader,
  createAcpLineHandler,
  createAcpTransport,
  snapshotToolEvents,
} from '../../src/adapters/acp-transport.mjs';
import { initializeAcpSession } from '../../src/adapters/acp-session.mjs';
import { approveInlinePeerAskPermission, createAgyAcp, hasValidInlinePeerMcpServer } from '../../src/adapters/agy-acp.mjs';
import { createCodexGpt } from '../../src/adapters/codex-gpt.mjs';
import {
  computeEffectiveCapabilities,
  createDriverRegistry,
} from '../../src/adapters/driver-registry.mjs';
import { createHermesAcp } from '../../src/adapters/hermes-acp.mjs';
import { prepareCaseContext } from '../../src/adapters/source-context.mjs';
import {
  buildHermesEnv,
  probeHermesExe,
  probeHermesExeSync,
  resolveHermesExe,
  resolveHermesExeSync,
  resolveHermesMemoryDir,
  resolveHermesMemoryKey,
} from '../../src/platform/hermes-exe.mjs';
import { spawnManagedProcess } from '../../src/platform/process-tree.mjs';

function delay(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await delay(5);
  }
}

function makeManagedFakeProc(onClientMsg, { pid = 7777, forceKillExit = 1, closeOnExit = true } = {}) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  let terminated = false;

  function finishExit(code = 0) {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.stdout.end();
    child.emit('exit', code, null);
    if (closeOnExit) child.emit('close', code, null);
  }

  child.kill = () => {
    terminated = true;
    finishExit(forceKillExit);
    return true;
  };

  function sendToAdapter(obj) {
    child.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  let buf = '';
  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      onClientMsg(JSON.parse(line), { sendToAdapter, finishExit });
    }
  });
  child.stdin.on('end', () => {
    if (!terminated) finishExit(0);
  });

  return spawnManagedProcess({
    exe: 'fake-acp.exe',
    platform: 'win32',
    spawnFn: () => child,
    execFileFn: (_file, _args, _opts, cb) => {
      terminated = true;
      finishExit(forceKillExit);
      cb(null, '', '');
      return {};
    },
  });
}

function makeRecorder() {
  const records = [];
  const beforeSends = [];
  const progresses = [];
  return {
    records,
    beforeSends,
    progresses,
    ctx: {
      async record(ev) { records.push(ev); },
      async beforeSend(binding) { beforeSends.push(binding); },
      assertCurrent() {},
      progress(activityText, message, kind) { progresses.push({ activityText, message, kind }); },
    },
  };
}

function makeFakeCodexConn(onRequest) {
  const eventListeners = new Set();
  const requestListeners = new Set();
  const closeListeners = new Set();
  let connected = true;
  return {
    async request(method, params = {}) {
      return onRequest(method, params, {
        emit(evMethod, evParams) {
          for (const fn of eventListeners) fn({ method: evMethod, params: evParams });
        },
      });
    },
    notify() {},
    onEvent(fn) { eventListeners.add(fn); return () => eventListeners.delete(fn); },
    onRequest(fn) { requestListeners.add(fn); return () => requestListeners.delete(fn); },
    onClose(fn) { closeListeners.add(fn); return () => closeListeners.delete(fn); },
    isConnected() { return connected; },
    async close() {
      connected = false;
      for (const fn of closeListeners) fn('closed');
      return { ok: true, exited: true, stopEvidence: null };
    },
  };
}

test('1. 公共 acp-transport：乱序回包、RPC 超时丢弃迟到响应、背压追踪、断连清理与权限取消', async () => {
  const sent = [];
  let forceBackpressure = false;
  const fakeStdin = {
    destroyed: false,
    writable: true,
    writableEnded: false,
    write(chunk, cb) {
      sent.push(JSON.parse(chunk));
      if (typeof cb === 'function') queueMicrotask(() => cb(null));
      return !forceBackpressure;
    },
  };
  const transport = createAcpTransport({
    getStdin: () => fakeStdin,
    rpcTimeoutMs: 60,
    label: 'test-acp',
  });

  // 背压写入仍成功送达并计数
  forceBackpressure = true;
  const req1 = transport.startRpc('alpha', { n: 1 }, 500);
  assert.equal(req1.sent, true);
  assert.equal(req1.backpressured, true);
  assert.equal(transport.getBackpressureCount(), 1);
  forceBackpressure = false;
  const req2 = transport.startRpc('beta', { n: 2 }, 500);
  assert.equal(req2.backpressured, false);
  await Promise.all([req1.writePromise, req2.writePromise]);

  // 乱序回包（先回 id=2 再回 id=1）
  assert.equal(transport.handleResponse({ jsonrpc: '2.0', id: sent[1].id, result: { v: 'second' } }), true);
  assert.equal(transport.handleResponse({ jsonrpc: '2.0', id: sent[0].id, result: { v: 'first' } }), true);
  assert.deepEqual(await req1.promise, { v: 'first' });
  assert.deepEqual(await req2.promise, { v: 'second' });

  // RPC 超时后迟到响应被安全忽略
  const timedReq = transport.rpc('slow', {}, 25);
  const slowId = sent.at(-1).id;
  await assert.rejects(timedReq, (err) => err.code === 'ETIMEDOUT');
  assert.equal(transport.handleResponse({ jsonrpc: '2.0', id: slowId, result: { late: true } }), false);

  // 断连统一拒绝全部在途请求
  const pendingA = transport.rpc('hangA', {}, 5_000);
  const pendingB = transport.rpc('hangB', {}, 5_000);
  assert.equal(transport.getPendingCount(), 2);
  transport.rejectAllPending(new Error('pipe closed'));
  assert.equal(transport.getPendingCount(), 0);
  await assert.rejects(pendingA, /pipe closed/);
  await assert.rejects(pendingB, /pipe closed/);

  // 流式文本/工具归并（超 64 裁剪）与无头 session/request_permission 取消
  const agentTextChunks = [];
  const toolEvents = [];
  const toolById = new Map();
  const warnings = [];
  const finalized = [];
  const state = { sessionId: 'sess-t1', settled: false, stopRequested: false, finalizePromise: null, afterToolIndex: null };
  const handleLine = createAcpLineHandler({
    state,
    rpcChannel: transport,
    agentTextChunks,
    toolEvents,
    toolById,
    reportProgress() {},
    addWarning: (w) => warnings.push(w),
    markPromptFinished() {},
    triggerFinalize: (args) => finalized.push(args),
  });

  handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'sess-t1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } } },
  }));
  handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'sess-other', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ignored' } } },
  }));
  handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'sess-t1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } } },
  }));
  for (let i = 0; i < 70; i += 1) {
    handleLine(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: 'sess-t1', update: { sessionUpdate: 'tool_call', toolCallId: `tc-${i}`, title: `t-${i}`, status: 'completed' } },
    }));
  }
  assert.equal(agentTextChunks.join(''), 'hello world');
  assert.equal(snapshotToolEvents(toolEvents).length, MAX_TOOL_EVENTS);
  assert.equal(snapshotToolEvents(toolEvents)[0].id, 'tc-6');

  const beforeSentLen = sent.length;
  handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 888,
    method: 'session/request_permission',
    params: { sessionId: 'sess-t1', options: [{ kind: 'allow_once', optionId: 'yes' }] },
  }));
  assert.deepEqual(sent[beforeSentLen], {
    jsonrpc: '2.0',
    id: 888,
    result: { outcome: { outcome: 'cancelled' } },
  });
  assert.deepEqual(warnings, ['interaction_unavailable']);
  assert.equal(finalized[0].cause, 'interaction_unavailable');
  assert.equal(finalized[0].sendCancel, true);
});

test('2. 公共 acp-session：mcpServers 显式透传给 session/new 与 session/resume（默认 []），resume 失败不降级', async () => {
  const peerServer = [{ name: 'peer-mcp', command: 'node', args: ['run-mcp.mjs', '--mode=peer'] }];
  const calls = [];
  const hookOrder = [];
  const stateNew = { sessionId: null, currentOptions: [] };

  const newRes = await initializeAcpSession({
    rpc: async (method, params) => {
      calls.push({ method, params });
      if (method === 'initialize') return { agentCapabilities: { ok: true } };
      if (method === 'session/new') return { sessionId: 's-new-1', configOptions: [{ id: 'model', currentValue: 'm1' }] };
      throw new Error(`unexpected ${method}`);
    },
    workspaceDir: 'W:\\repo',
    mcpServers: peerServer,
    state: stateNew,
    onInitialized: async () => { hookOrder.push('init'); return { imageBlocks: [] }; },
    onSessionOpened: async () => { hookOrder.push('opened'); return true; },
  });
  assert.equal(newRes.sessionId, 's-new-1');
  assert.equal(newRes.resumed, false);
  assert.deepEqual(hookOrder, ['init', 'opened']);
  assert.deepEqual(calls.find((c) => c.method === 'session/new').params.mcpServers, peerServer);

  const resumeCalls = [];
  const stateResume = { sessionId: null, currentOptions: [] };
  const resumeRes = await initializeAcpSession({
    rpc: async (method, params) => {
      resumeCalls.push({ method, params });
      if (method === 'initialize') return {};
      if (method === 'session/resume') return { sessionId: 's-old-1', configOptions: [] };
      throw new Error(`unexpected ${method}`);
    },
    workspaceDir: 'W:\\repo',
    resumeSessionId: 's-old-1',
    mcpServers: peerServer,
    state: stateResume,
  });
  assert.equal(resumeRes.resumed, true);
  assert.deepEqual(resumeCalls.find((c) => c.method === 'session/resume').params.mcpServers, peerServer);

  // 省略 mcpServers 时默认 []
  const defaultCalls = [];
  await initializeAcpSession({
    rpc: async (method, params) => {
      defaultCalls.push({ method, params });
      return method === 'session/new' ? { sessionId: 's-def' } : {};
    },
    workspaceDir: 'W:\\repo',
    state: { sessionId: null, currentOptions: [] },
  });
  assert.deepEqual(defaultCalls.find((c) => c.method === 'session/new').params.mcpServers, []);

  // resume 失败或 ID 不匹配绝不降级 session/new
  const failCalls = [];
  const stopped = [];
  const mismatchOut = await initializeAcpSession({
    rpc: async (method) => {
      failCalls.push(method);
      if (method === 'session/resume') return { sessionId: 'wrong-id' };
      return {};
    },
    workspaceDir: 'W:\\repo',
    resumeSessionId: 'expected-id',
    finalizeAndStop: async (args) => stopped.push(args),
    state: { sessionId: null, currentOptions: [] },
  });
  assert.equal(mismatchOut, null);
  assert.equal(failCalls.includes('session/new'), false);
  assert.equal(stopped[0].cause, 'resume_failed');
});

test('3. platform/hermes-exe：缺 CLI 诚实返回、HERMES_CLI_PATH/PATH 探测与四档 memoryScope 隔离（不复制 ~/.hermes）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-hermes-exe-'));
  try {
    const emptyEnv = { PATH: '', USERPROFILE: path.join(tmpDir, 'user'), LOCALAPPDATA: path.join(tmpDir, 'local') };
    const missingAsync = await probeHermesExe({ env: emptyEnv, spawnSyncFn: () => ({ status: 1, stdout: '' }) });
    assert.deepEqual(missingAsync, {
      available: false,
      exe: null,
      reason: 'executable_not_found',
      warnings: ['hermes_not_installed'],
    });
    const missingSync = probeHermesExeSync({ env: emptyEnv, spawnSyncFn: () => ({ status: 1, stdout: '' }) });
    assert.deepEqual(missingSync, missingAsync);

    // HERMES_CLI_PATH 与 PATH 发现
    const binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const fakeExe = path.join(binDir, process.platform === 'win32' ? 'hermes.cmd' : 'hermes');
    fs.writeFileSync(fakeExe, '@echo off\r\n', 'utf8');
    if (process.platform !== 'win32') fs.chmodSync(fakeExe, 0o755);

    const viaEnv = await resolveHermesExe({ env: { HERMES_CLI_PATH: fakeExe, PATH: '' } });
    assert.equal(viaEnv, fakeExe);
    const viaPath = resolveHermesExeSync({ env: { PATH: binDir, PATHEXT: '.CMD;.EXE' } });
    assert.equal(viaPath.toLowerCase(), fakeExe.toLowerCase());

    // memoryScope 隔离（run / case+member / project / worker）与防碰撞
    const dataDir = path.join(tmpDir, 'plugin-data');
    const rRun1 = resolveHermesMemoryDir({ dataDir, memoryScope: 'run', runId: 'r1', ensureDir: true });
    const rRun2 = resolveHermesMemoryDir({ dataDir, memoryScope: 'run', runId: 'r2' });
    const rCaseA = resolveHermesMemoryDir({ dataDir, memoryScope: 'case', caseId: 'c1', memberId: 'm1' });
    const rCaseB = resolveHermesMemoryDir({ dataDir, memoryScope: 'case', caseId: 'c1', memberId: 'm2' });
    const rProj1 = resolveHermesMemoryDir({ dataDir, memoryScope: 'project', projectKey: 'a/b' });
    const rProj2 = resolveHermesMemoryDir({ dataDir, memoryScope: 'project', projectKey: 'a_b' });
    const rWorker = resolveHermesMemoryDir({ dataDir, memoryScope: 'worker', workerId: 'custom-hermes-1' });

    assert.equal(fs.existsSync(rRun1.hermesHome), true);
    const kCaseA = resolveHermesMemoryKey({ memoryScope: 'case', caseId: 'c1', memberId: 'm1' });
    assert.equal(kCaseA.memoryKey, rCaseA.memoryKey);
    assert.equal(kCaseA.memoryScope, 'case');
    assert.equal(fs.existsSync(rCaseA.hermesHome), false);
    const allHomes = [rRun1, rRun2, rCaseA, rCaseB, rProj1, rProj2, rWorker].map((x) => x.hermesHome.toLowerCase());
    assert.equal(new Set(allHomes).size, allHomes.length, '全部隔离目录必须互不重叠');
    const allKeys = [rRun1, rRun2, rCaseA, rCaseB, rProj1, rProj2, rWorker].map((x) => x.memoryKey);
    assert.equal(new Set(allKeys).size, allKeys.length, '全部 memoryKey 必须互不重叠');
    assert.ok(allHomes.every((h) => h.startsWith(path.join(dataDir, 'hermes').toLowerCase())));
    assert.throws(() => resolveHermesMemoryDir({ dataDir, memoryScope: 'invalid' }), /memoryScope/);
    assert.throws(() => resolveHermesMemoryKey({ memoryScope: 'invalid' }), /memoryScope/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. adapters/hermes-acp：缺 CLI、成功+隔离环境+requested/observed 严格分离+配置偏差、干净取消、失联与 Gateway 停稳不明', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-hermes-drv-'));
  const dataDir = path.join(tmpDir, 'data');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    // 4a) 缺 CLI -> probe 与 start 均诚实披露，零子进程启动
    let spawned = 0;
    const missingDrv = createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: false, exe: null, reason: 'executable_not_found', warnings: ['hermes_not_installed'] }),
      spawnProcess: () => { spawned += 1; throw new Error('不应启动'); },
    });
    const probeMissing = await missingDrv.probe();
    assert.equal(probeMissing.available, false);
    assert.equal(probeMissing.reason, 'executable_not_found');
    assert.deepEqual(probeMissing.warnings, ['hermes_not_installed']);
    const missOut = await missingDrv.start({
      runId: 'h-miss',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'hi' },
    }, makeRecorder().ctx).done;
    assert.equal(missOut.status, 'blocked');
    assert.equal(missOut.reason, 'executable_not_found');
    assert.equal(missOut.preStartBlocked, true);
    assert.deepEqual(missOut.result.warnings, ['hermes_not_installed']);
    assert.equal(spawned, 0);

    // 4a-2) P1-11 & H-01：来源材料校验失败与启前（!state.proc）抛 BLOCKED_REASONS 均返回 preStartBlocked: true
    const srcFailOut = await createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => { throw new Error('来源校验失败不得起进程'); },
    }).start({
      runId: 'h-src-fail',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'x' },
      sourceContext: { ok: false, reason: 'blind_review_pending', message: '来源处于盲审封存中' },
    }, makeRecorder().ctx).done;
    assert.equal(srcFailOut.status, 'blocked');
    assert.equal(srcFailOut.reason, 'blind_review_pending');
    assert.equal(srcFailOut.preStartBlocked, true);

    const preSpawnOut = await createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => {
        const err = new Error('ENOENT fake-hermes');
        err.code = 'executable_not_found';
        throw err;
      },
    }).start({
      runId: 'h-prespawn-block',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'x' },
    }, makeRecorder().ctx).done;
    assert.equal(preSpawnOut.status, 'blocked');
    assert.equal(preSpawnOut.reason, 'executable_not_found');
    assert.equal(preSpawnOut.preStartBlocked, true);

    // 4b) 成功执行（H1）：默认继承用户 HERMES_HOME + 保留 LOCALAPPDATA/APPDATA/USERPROFILE + 强制注入会话级隔离变量，保留逻辑 memoryKey 且不建空目录
    let seenEnv = null;
    let seenMcpServers = null;
    let seenPrompt = '';
    const emptyDataDir = path.join(tmpDir, 'never-created-data');
    const okDrv = createHermesAcp({
      baseEnv: {
        PATH: 'C:\\Windows\\System32',
        LOCALAPPDATA: 'C:\\Users\\real\\AppData\\Local',
        APPDATA: 'C:\\Users\\real\\AppData\\Roaming',
        USERPROFILE: 'C:\\Users\\real',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
        PLUGIN_DATA: 'secret-plugin-data',
        HERMES_HOME: 'C:\\Users\\real\\.hermes',
        hermes_ignore_rules: '0',
        HERMES_ACCEPT_HOOKS: '0',
      },
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: (opts) => {
        seenEnv = opts.env;
        return makeManagedFakeProc((msg, io) => {
          if (msg.method === 'initialize') {
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } });
            return;
          }
          if (msg.method === 'session/new') {
            seenMcpServers = msg.params.mcpServers;
            // 仅返回 model，故意不返回 thought_level 与 mode，断言未观察字段为 null
            io.sendToAdapter({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'h-sess-1',
                configOptions: [{ id: 'model', currentValue: 'hermes-other-model', options: [{ value: 'hermes-other-model' }] }],
              },
            });
            return;
          }
          if (msg.method === 'session/prompt') {
            seenPrompt = msg.params.prompt[0].text;
            io.sendToAdapter({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: 'h-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hermes 分析完成' } } },
            });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            return;
          }
          if (msg.method === 'session/close') {
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
      },
    });
    const peerMcp = [{ name: 'peer-mcp', command: 'node', args: ['--mode=peer'] }];
    const okOut = await okDrv.start({
      runId: 'h-ok',
      dataDir: emptyDataDir,
      runsDir,
      caseId: 'case-1',
      memberId: 'hermes-1',
      mcpServers: peerMcp,
      executionProfile: { workerId: 'custom-hermes', label: 'Hermes 顾问', model: 'hermes-req-model', effort: 'high', memoryScope: 'case' },
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: '分析架构' },
    }, makeRecorder().ctx).done;

    assert.equal(okOut.status, 'completed');
    assert.equal(seenEnv.AGY_OVERSEER_WORKER_ROLE, 'hermes');
    assert.equal(seenEnv.ANTIGRAVITY_CSRF_TOKEN, undefined);
    assert.equal(seenEnv.PLUGIN_DATA, undefined);
    assert.equal(seenEnv.HERMES_HOME, 'C:\\Users\\real\\.hermes', '默认应原样继承用户 HERMES_HOME');
    assert.equal(seenEnv.LOCALAPPDATA, 'C:\\Users\\real\\AppData\\Local');
    assert.equal(seenEnv.APPDATA, 'C:\\Users\\real\\AppData\\Roaming');
    assert.equal(seenEnv.USERPROFILE, 'C:\\Users\\real');
    assert.equal(seenEnv.HERMES_IGNORE_RULES, '1');
    assert.equal(seenEnv.HERMES_ACCEPT_HOOKS, '1');
    assert.equal(Object.hasOwn(seenEnv, 'hermes_ignore_rules'), false, '应大小写不敏感移除旧变量');
    assert.equal(fs.existsSync(path.join(emptyDataDir, 'hermes')), false, '默认不得创建空 HERMES_HOME 目录');
    assert.ok(okOut.binding.memoryKey.startsWith('hermes:case:'));
    assert.equal(okOut.binding.memoryScope, 'case');
    assert.equal(Object.hasOwn(okOut.binding, 'hermesHome'), false, '未显式传 hermesHome 时 binding 不输出该字段');
    assert.deepEqual(seenMcpServers, peerMcp);
    assert.equal(seenPrompt, '分析架构');
    assert.equal(okOut.binding.requested.model, 'hermes-req-model');
    assert.equal(okOut.binding.requested.thoughtLevel, 'high');
    assert.equal(okOut.binding.observed.model, 'hermes-other-model');
    assert.equal(okOut.binding.observed.thoughtLevel, null, '未观察字段必须保持 null，绝不复制 requested');
    assert.equal(okOut.binding.observed.mode, null);
    assert.ok(okOut.result.warnings.includes('config_drift'), '请求与实测模型不一致应记录 config_drift');

    // 4b-2) 显式 spec.hermesHome 覆写（并创建本地目录；拒绝网络路径）
    const explicitHome = path.join(tmpDir, 'explicit-hermes-home');
    let explicitEnv = null;
    const explicitDrv = createHermesAcp({
      baseEnv: { hermes_home: 'C:\\Users\\real\\.hermes' },
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: (opts) => {
        explicitEnv = opts.env;
        return makeManagedFakeProc((msg, io) => {
          if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-exp' } });
          else if (msg.method === 'session/prompt') {
            io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-exp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        });
      },
    });
    const expOut = await explicitDrv.start({
      runId: 'h-exp',
      runsDir,
      hermesHome: explicitHome,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'hi' },
    }, makeRecorder().ctx).done;
    assert.equal(expOut.status, 'completed');
    assert.equal(fs.existsSync(explicitHome), true);
    assert.equal(explicitEnv.HERMES_HOME.toLowerCase(), explicitHome.toLowerCase());
    assert.equal(Object.hasOwn(explicitEnv, 'hermes_home'), false);
    assert.equal(expOut.binding.hermesHome.toLowerCase(), explicitHome.toLowerCase());

    const badHomeOut = await explicitDrv.start({
      runId: 'h-bad-home',
      runsDir,
      hermesHome: '\\\\server\\share\\hermes',
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'hi' },
    }, makeRecorder().ctx).done;
    assert.equal(badHomeOut.status, 'failed');
    assert.equal(badHomeOut.reason, 'INVALID_INPUT');

    const builtNoOverride = buildHermesEnv({ LOCALAPPDATA: 'L', HERMES_HOME: 'U', HERMES_IGNORE_RULES: '0' });
    assert.equal(builtNoOverride.HERMES_HOME, 'U');
    assert.equal(builtNoOverride.HERMES_IGNORE_RULES, '1');
    assert.equal(builtNoOverride.HERMES_ACCEPT_HOOKS, '1');

    // 4c) 干净取消 -> cancelled
    let cancelPromptId = null;
    const cancelDrv = createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-c' } });
        else if (msg.method === 'session/prompt') cancelPromptId = msg.id;
        else if (msg.method === 'session/cancel' && cancelPromptId !== null) {
          io.sendToAdapter({ jsonrpc: '2.0', id: cancelPromptId, result: { stopReason: 'cancelled' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    });
    const cancelHandle = cancelDrv.start({
      runId: 'h-cancel',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'wait' },
    }, makeRecorder().ctx);
    await waitFor(() => cancelPromptId !== null);
    await cancelHandle.stop();
    const cancelOut = await cancelHandle.done;
    assert.equal(cancelOut.status, 'cancelled');
    assert.equal(cancelOut.reason, 'cancelled');

    // 4d) 失联（提示词送达后进程退出无终帧）-> honest unknown
    let dropPromptSeen = false;
    const dropDrv = createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-drop' } });
        else if (msg.method === 'session/prompt') {
          dropPromptSeen = true;
          setTimeout(() => io.finishExit(1), 15);
        }
      }),
    });
    const dropOut = await dropDrv.start({
      runId: 'h-drop',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'boom' },
    }, makeRecorder().ctx).done;
    assert.equal(dropPromptSeen, true);
    assert.equal(dropOut.status, 'unknown');

    // 4e) Gateway / 后台停稳不明：即便收到 session/cancel 且本地 stdio 自然退出，仍诚实落 unknown / gateway_quiescence_unverified
    let gwPromptId = null;
    const gwDrv = createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: { gateway: true } } });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-gw' } });
        else if (msg.method === 'session/prompt') gwPromptId = msg.id;
        else if (msg.method === 'session/cancel' && gwPromptId !== null) {
          io.sendToAdapter({ jsonrpc: '2.0', id: gwPromptId, result: { stopReason: 'cancelled' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    });
    const gwHandle = gwDrv.start({
      runId: 'h-gw',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'gw task' },
    }, makeRecorder().ctx);
    await waitFor(() => gwPromptId !== null);
    await gwHandle.stop();
    const gwOut = await gwHandle.done;
    assert.equal(gwOut.status, 'unknown');
    assert.equal(gwOut.reason, 'gateway_quiescence_unverified');
    assert.ok(gwOut.result.warnings.includes('gateway_quiescence_unverified'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. driver-registry：默认三驱动平级注册、静态×探测×请求交集计算、不可用绝不静默替换驱动或模型', async () => {
  const defaultReg = createDriverRegistry({
    defaultsOptions: {
      resolveAgy: async () => 'fake-agy.exe',
      probeCodex: async () => ({ exe: 'fake-codex.exe' }),
      probeHermes: async () => ({ available: false, exe: null, reason: 'executable_not_found', warnings: ['hermes_not_installed'] }),
    },
  });
  assert.deepEqual(
    defaultReg.list().map((d) => d.id),
    ['agy-acp', 'codex-gpt', 'hermes-acp'],
  );

  const probes = await defaultReg.probeAll();
  assert.equal(probes['agy-acp'].available, true);
  assert.equal(probes['codex-gpt'].available, true);
  assert.equal(probes['hermes-acp'].available, false);
  assert.equal(probes['hermes-acp'].reason, 'executable_not_found');

  // 不可用驱动绝不静默替换为 agy-acp 或 codex-gpt
  const hermesEff = await defaultReg.resolveEffectiveCapabilities({
    driverId: 'hermes-acp',
    probeResult: probes['hermes-acp'],
    request: { inlinePeer: true },
  });
  assert.equal(hermesEff.ok, false);
  assert.equal(hermesEff.driverId, 'hermes-acp');
  assert.equal(hermesEff.reason, 'executable_not_found');
  assert.deepEqual(hermesEff.warnings, ['hermes_not_installed']);

  // codex-gpt 请求 inlinePeer 或 supportsImages -> 诚实报告不支持，绝不降级
  const codexEff = await defaultReg.resolveEffectiveCapabilities({
    driverId: 'codex-gpt',
    probeResult: probes['codex-gpt'],
    request: { inlinePeer: true, supportsImages: true },
  });
  assert.equal(codexEff.ok, false);
  assert.equal(codexEff.driverId, 'codex-gpt');
  assert.equal(codexEff.reason, 'capability_unsupported');
  assert.deepEqual(codexEff.unsatisfied, ['inlinePeer', 'supportsImages']);

  // 实时探测收窄静态能力交集
  const narrowed = computeEffectiveCapabilities({
    driverId: 'agy-acp',
    staticCapabilities: { adapter: 'agy-acp', role: 'acp', stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true, memoryIsolation: 'none' },
    probeResult: { available: true, capabilities: { inlinePeer: false } },
    request: { inlinePeer: true },
  });
  assert.equal(narrowed.ok, false);
  assert.equal(narrowed.effective.inlinePeer, false);
  assert.ok(narrowed.warnings.includes('inline_peer_unsupported'));
});

test('6. rawPrompt 统一上下文装配（AGY / Codex / Hermes）+ 同一份冻结材料独立投喂两类不同驱动', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-unified-ctx-'));
  const dataDir = path.join(tmpDir, 'data');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  const sessionDir = path.join(tmpDir, 'gemini-case-c1-m1');
  const wtPath = path.join(tmpDir, 'wt-existing');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(wtPath, { recursive: true });

  try {
    const sharedCaseCtx = prepareCaseContext({
      caseRecord: { caseId: 'case-blind-1', template: 'review_loop', segment: 2 },
      neutralBrief: '中性任务简报：审查裁剪补丁',
      staticGuides: ['保持客观证据引用'],
      scope: ['src/core.mjs'],
      delivery: {
        postId: 10,
        changed: ['src/core.mjs'],
        added: [],
        deleted: [],
        outOfScope: ['secret/ignored.txt'],
        diffText: 'diff --git a/src/core.mjs b/src/core.mjs\n+export const x = 42;\n',
      },
      replies: [
        { id: 11, fromMember: 'peer-1', payload: { text: '公开答卷 A 的原文结论' } },
        { id: 12, fromMember: 'peer-2', hidden: true, payload: { text: 'SECRET_HIDDEN_REPLY' } },
      ],
      runsDir,
    });

    // 6a) AGY ACP：验证 rawPrompt 不跳过 caseContext，同时验证 workspaceAttach（不调 prepareWorktree）、sessionDir/keepSessionDir 与 mcpServers 透传
    let agyPrompt = '';
    let agyNewMcp = null;
    let attachCalls = 0;
    let prepareCalls = 0;
    const cleaned = [];
    const agyDrv = createAgyAcp({
      resolveExe: async () => 'fake-agy.exe',
      worktrees: {
        async attachExistingWorktree(opts) {
          attachCalls += 1;
          return {
            attached: true,
            worktreePath: opts.worktreePath,
            worktreeCwd: opts.worktreePath,
            cwdRel: '',
            checkoutRoot: projRoot,
            baseline: { commitRef: 'base-sha', worktreePath: opts.worktreePath },
          };
        },
        async prepareWorktree() {
          prepareCalls += 1;
          throw new Error('workspaceAttach 不得调用 prepareWorktree');
        },
        async inspectChanges() {
          return { changed: ['src/core.mjs'], added: [], deleted: [], outOfScope: [], rawDiff: '' };
        },
        async freezeArtifacts() {
          return { reportPath: path.join(runsDir, 'r-agy', 'report.md'), reportBytes: 6, diffPath: path.join(runsDir, 'r-agy', 'diff.patch'), filesPath: path.join(runsDir, 'r-agy', 'files.json'), addedFiles: [], beforeEvidences: [], afterEvidences: [] };
        },
        async freezeReport({ reportText }) {
          const reportPath = path.join(runsDir, 'r-agy-report.md');
          fs.writeFileSync(reportPath, reportText, 'utf8');
          return { reportPath, reportBytes: Buffer.byteLength(reportText, 'utf8'), beforeEvidences: [] };
        },
        cleanupIsolatedGeminiDir(dir) { cleaned.push(dir); },
      },
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') {
          agyNewMcp = msg.params.mcpServers;
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-s1', configOptions: [] } });
        } else if (msg.method === 'session/prompt') {
          agyPrompt = msg.params.prompt[0].text;
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-s1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY 审阅完成' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    });

    const agyPeerMcp = [{ name: 'peer-mcp', command: 'node', args: ['run-mcp.mjs', '--mode=peer'] }];
    const agyOut = await agyDrv.start({
      runId: 'r-agy-raw',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { profile: 'worker', isolation: 'direct', prompt: 'ignored' },
      rawPrompt: 'RAW_AGY_TURN_INSTRUCTION',
      caseContext: sharedCaseCtx,
      workspaceAttach: { worktreePath: wtPath, expectedCheckoutRoot: projRoot, cwdRel: '' },
      sessionDir,
      keepSessionDir: true,
      mcpServers: agyPeerMcp,
    }, makeRecorder().ctx).done;

    assert.equal(agyOut.status, 'completed');
    assert.equal(attachCalls, 1);
    assert.equal(prepareCalls, 0);
    assert.equal(cleaned.length, 0, 'keepSessionDir=true 不得删除 sessionDir');
    assert.deepEqual(agyNewMcp, agyPeerMcp);
    assert.ok(agyPrompt.includes('RAW_AGY_TURN_INSTRUCTION'));
    assert.ok(agyPrompt.includes('export const x = 42;'));
    assert.ok(agyPrompt.includes('公开答卷 A 的原文结论'));
    assert.equal(agyPrompt.includes('SECRET_HIDDEN_REPLY'), false);

    // 6b) Codex GPT：rawPrompt 同样不跳过同一份 caseContext
    let codexPrompt = '';
    const codexDrv = createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      connect: () => makeFakeCodexConn((method, params, io) => {
        if (method === 'initialize') return {};
        if (method === 'project/list') return { data: [] };
        if (method === 'thread/start') return { thread: { id: 'ct-1', cwd: projRoot } };
        if (method === 'thread/name/set') return {};
        if (method === 'thread/read') return { thread: { id: 'ct-1', status: 'idle' } };
        if (method === 'turn/start') {
          codexPrompt = params.input[0].text;
          queueMicrotask(() => {
            io.emit('turn/completed', {
              turnId: 'turn-1',
              turn: { id: 'turn-1', status: 'completed', items: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'Codex 审阅完成' }] },
            });
          });
          return { turn: { id: 'turn-1' } };
        }
        return {};
      }),
    });
    const codexOut = await codexDrv.start({
      runId: 'r-codex-raw',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'review', title: 'blind', prompt: 'ignored' },
      rawPrompt: 'RAW_CODEX_TURN_INSTRUCTION',
      caseContext: sharedCaseCtx,
    }, makeRecorder().ctx).done;

    assert.equal(codexOut.status, 'completed');
    assert.ok(codexPrompt.includes('RAW_CODEX_TURN_INSTRUCTION'));
    assert.ok(codexPrompt.includes('export const x = 42;'));
    assert.ok(codexPrompt.includes('公开答卷 A 的原文结论'));
    assert.equal(codexPrompt.includes('SECRET_HIDDEN_REPLY'), false);

    // 同一份冻结材料的上下文段在两类驱动中完全一致
    const agyCtxPart = agyPrompt.slice(0, agyPrompt.indexOf('=== 参考材料结束；以下为本次任务指令 ==='));
    const codexCtxPart = codexPrompt.slice(0, codexPrompt.indexOf('=== 参考材料结束；以下为本次任务指令 ==='));
    assert.equal(agyCtxPart, codexCtxPart, '同一份冻结材料独立投喂两类不同驱动时上下文前缀必须完全一致');

    // 6c) Hermes ACP：rawPrompt 同样不跳过同一份 caseContext，且 session/resume 透传 mcpServers
    let hermesPrompt = '';
    let hermesResumeMcp = null;
    const hermesDrv = createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/resume') {
          hermesResumeMcp = msg.params.mcpServers;
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-res-1' } });
        } else if (msg.method === 'session/prompt') {
          hermesPrompt = msg.params.prompt[0].text;
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-res-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hermes 续聊审阅完成' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    });
    const hermesOut = await hermesDrv.start({
      runId: 'r-hermes-raw',
      runsDir,
      caseId: 'case-blind-1',
      memberId: 'hermes-r',
      resumeSessionId: 'h-res-1',
      mcpServers: agyPeerMcp,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'review', isolation: 'direct', prompt: 'ignored' },
      rawPrompt: 'RAW_HERMES_TURN_INSTRUCTION',
      caseContext: sharedCaseCtx,
    }, makeRecorder().ctx).done;

    assert.equal(hermesOut.status, 'completed');
    assert.deepEqual(hermesResumeMcp, agyPeerMcp);
    assert.ok(hermesPrompt.includes('RAW_HERMES_TURN_INSTRUCTION'));
    assert.equal(hermesPrompt.includes('SECRET_HIDDEN_REPLY'), false);
    const hermesCtxPart = hermesPrompt.slice(0, hermesPrompt.indexOf('=== 参考材料结束；以下为本次任务指令 ==='));
    assert.equal(hermesCtxPart, agyCtxPart, '三类驱动共享完全一致的中性材料前缀');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. 回归 P1-5/P2-1/P2-3/P2-4：stdin 不可写零未处理拒绝、EOF 清挂起 RPC、preparePromise 有界等待、无 caseId 回落 run 与缺基线诚实 unknown', async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v4-drv-reg-'));
  const dataDir = path.join(tmpDir, 'data');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  const wtDir = path.join(tmpDir, 'wt');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  try {
    // P1-5: stdin 不可写时 startRpc 不再产生未处理 Promise 拒绝
    const deadTransport = createAcpTransport({
      getStdin: () => ({ destroyed: true, writable: false, writableEnded: true }),
      rpcTimeoutMs: 500,
      label: 'dead-test',
    });
    const res = deadTransport.startRpc('session/prompt', { prompt: [] });
    assert.equal(res.sent, false);
    assert.equal(res.error.code, 'stdin_error');
    await delay(20);
    assert.equal(unhandled.length, 0, '不调用 catch 也不得泄漏 unhandledRejection');
    await assert.rejects(res.promise, (err) => err.code === 'stdin_error');
    await assert.rejects(res.writePromise, (err) => err.code === 'stdin_error');

    // P2-4: stdout 提前 EOF 立即拒绝挂起 RPC
    const eofStdout = new PassThrough();
    const eofTransport = createAcpTransport({
      getStdin: () => ({
        destroyed: false,
        writable: true,
        writableEnded: false,
        write(_chunk, cb) { if (cb) queueMicrotask(() => cb(null)); return true; },
      }),
      rpcTimeoutMs: 10_000,
      label: 'eof-test',
    });
    const reader = attachAcpLineReader({ stdout: eofStdout, onLine() {}, rpcChannel: eofTransport });
    const pendingRpc = eofTransport.rpc('session/prompt', {}, 10_000);
    eofStdout.end();
    await reader.closedPromise;
    await assert.rejects(pendingRpc, /EOF/);

    // P2-1: hermes-acp 无 caseId 且未传 memoryScope 时回落 'run'
    let seenHermesEnv = null;
    const scopeDrv = createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: (opts) => {
        seenHermesEnv = opts.env;
        return makeManagedFakeProc((msg, io) => {
          if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hs-run' } });
          else if (msg.method === 'session/prompt') {
            io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'hs-run', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        });
      },
    });
    const scopeOut = await scopeDrv.start({
      runId: 'h-no-case',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'run scope' },
    }, makeRecorder().ctx).done;
    assert.equal(scopeOut.status, 'completed');
    assert.equal(scopeOut.binding.memoryScope, 'run');
    assert.ok(scopeOut.binding.memoryKey.startsWith('hermes:run:'));
    assert.equal(Object.hasOwn(scopeOut.binding, 'hermesHome'), false);
    assert.equal(seenHermesEnv.HERMES_IGNORE_RULES, '1');
    assert.equal(seenHermesEnv.HERMES_ACCEPT_HOOKS, '1');
    assert.equal(fs.existsSync(path.join(dataDir, 'hermes')), false);

    // P2-1: hermes-acp finalizeAndStop 有界等待在途 preparePromise
    let releasePrepare;
    const slowPrepDrv = createHermesAcp({
      dataDir,
      closeGraceMs: 40,
      totalStopBudgetMs: 120,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      worktrees: {
        prepareWorktree: () => new Promise((resolve) => { releasePrepare = resolve; }),
      },
      spawnProcess: () => { throw new Error('不应进入 spawn'); },
    });
    const slowHandle = slowPrepDrv.start({
      runId: 'h-slow-prep',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'implement', isolation: 'worktree', prompt: 'slow prep' },
    }, makeRecorder().ctx);
    await waitFor(() => typeof releasePrepare === 'function');
    await slowHandle.stop();
    const slowOut = await slowHandle.done;
    assert.equal(slowOut.status, 'unknown');
    assert.equal(slowOut.reason, 'prepare_stop_timeout');
    releasePrepare({ worktreePath: wtDir, worktreeCwd: wtDir, baseline: { commitRef: 'abc' } });

    // P2-3: attachedWorkspace(kind='worktree') && !isDirect && 缺 commitRef -> unknown / missing_baseline_commit
    const mockWorktreesNoCommit = {
      async attachExistingWorktree(opts) {
        return {
          attached: true,
          kind: 'worktree',
          worktreePath: opts.worktreePath,
          worktreeCwd: opts.worktreePath,
          cwdRel: '',
          checkoutRoot: projRoot,
          baseline: { commitRef: null, worktreePath: opts.worktreePath },
        };
      },
      async freezeReport() { throw new Error('缺基线工作树不得静默降级为仅冻结报告'); },
      cleanupIsolatedGeminiDir() {},
    };
    const agyNoCommit = createAgyAcp({
      resolveExe: async () => 'fake-agy.exe',
      worktrees: mockWorktreesNoCommit,
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'a-nc', configOptions: [] } });
        else if (msg.method === 'session/prompt') {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'a-nc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    });
    const agyNoCommitOut = await agyNoCommit.start({
      runId: 'a-nc',
      runsDir,
      sessionDir: wtDir,
      keepSessionDir: true,
      project: { projectId: 'p1', root: projRoot },
      input: { profile: 'worker', isolation: 'worktree', prompt: 'x' },
      workspaceAttach: { worktreePath: wtDir, expectedCheckoutRoot: projRoot },
    }, makeRecorder().ctx).done;
    assert.equal(agyNoCommitOut.status, 'unknown');
    assert.equal(agyNoCommitOut.reason, 'missing_baseline_commit');

    const hermesNoCommit = createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      worktrees: mockWorktreesNoCommit,
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-nc' } });
        else if (msg.method === 'session/prompt') {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-nc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    });
    const hermesNoCommitOut = await hermesNoCommit.start({
      runId: 'h-nc',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'implement', isolation: 'worktree', prompt: 'x' },
      workspaceAttach: { worktreePath: wtDir, expectedCheckoutRoot: projRoot },
    }, makeRecorder().ctx).done;
    assert.equal(hermesNoCommitOut.status, 'unknown');
    assert.equal(hermesNoCommitOut.reason, 'missing_baseline_commit');

    // P1-5: hermes-acp 调用 startAcpPrompt 前 stdin 已断开，不产生未处理 Promise 拒绝
    let deadProc = null;
    const hermesDeadStdin = createHermesAcp({
      dataDir,
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => {
        deadProc = makeManagedFakeProc((msg, io) => {
          if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-dead-stdin' } });
        });
        return deadProc;
      },
    });
    const deadStdinOut = await hermesDeadStdin.start({
      runId: 'h-dead-stdin',
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', isolation: 'direct', prompt: 'x' },
    }, {
      ...makeRecorder().ctx,
      async beforeSend() {
        deadProc.child.stdin.destroy();
      },
    }).done;
    assert.equal(deadStdinOut.status, 'failed');
    assert.equal(deadStdinOut.reason, 'stdin_error');
    await delay(20);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. 回归 Batch A #1a：createAcpLineHandler 窄放行与元数据补全/同步淘汰 + hermes-acp 保持 fail-closed', async () => {
  const validPeerMcp = [
    {
      name: 'ovsr-peer',
      command: 'node',
      args: ['run-mcp.mjs', '--mode=peer', '--peer-port=45678', '--peer-instance-id=inst-1', '--peer-run-id=run-1', '--peer-token=deadbeef'],
      env: [],
    },
  ];
  assert.equal(hasValidInlinePeerMcpServer(validPeerMcp), true);
  assert.equal(hasValidInlinePeerMcpServer([
    { name: 'ovsr-peer', command: 'node', args: ['run-mcp.mjs', '--mode', 'peer', '--peer-run-id', 'r1', '--peer-token', 't1'] },
  ]), true);
  assert.equal(hasValidInlinePeerMcpServer([]), false);
  assert.equal(hasValidInlinePeerMcpServer([{ name: 'other', args: ['--mode=peer', '--peer-run-id=r1', '--peer-token=t1'] }]), false);
  assert.equal(hasValidInlinePeerMcpServer([{ name: 'ovsr-peer', args: ['--mode=peer', '--peer-run-id=r1'] }]), false);
  assert.equal(hasValidInlinePeerMcpServer([{ name: 'ovsr-peer', args: ['--peer-run-id=r1', '--peer-token=t1'] }]), false);
  assert.equal(hasValidInlinePeerMcpServer([{ name: 'ovsr-peer', args: ['--mode=peer', '--peer-run-id=', '--peer-token=t1'] }]), false);

  const makeHandlerHarness = ({ approvePermission = approveInlinePeerAskPermission, sendOk = true, initialState = {} } = {}) => {
    const sent = [];
    const warnings = [];
    const progresses = [];
    const finalized = [];
    const markFinishedCalls = [];
    const toolEvents = [];
    const toolById = new Map();
    const state = {
      sessionId: 'sess-peer-1',
      settled: false,
      stopRequested: false,
      finalizePromise: null,
      endTurnReceived: false,
      promptInFlight: true,
      promptSettled: false,
      firstCause: null,
      afterToolIndex: null,
      ...initialState,
    };
    const transport = {
      sendJsonLine(payload) {
        sent.push(payload);
        return sendOk;
      },
      handleResponse() { return false; },
    };
    const handleLine = createAcpLineHandler({
      state,
      rpcChannel: transport,
      agentTextChunks: [],
      toolEvents,
      toolById,
      reportProgress(activityText, message, kind) { progresses.push({ activityText, message, kind }); },
      addWarning(code) { warnings.push(code); },
      markPromptFinished(res, err) { markFinishedCalls.push({ res, err }); },
      triggerFinalize(args) { finalized.push(args); },
      approvePermission,
    });
    return { state, sent, warnings, progresses, finalized, markFinishedCalls, toolEvents, toolById, handleLine };
  };

  const validRawInput = { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'beta', question: 'ping', refs: ['1'] } };
  const allowOptions = [
    { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
  ];

  // 正例 1：直带完整载荷 -> 放行 allow_once，不写 interaction_unavailable，不 finalize
  const okDirect = makeHandlerHarness();
  okDirect.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'perm-1',
    method: 'session/request_permission',
    params: {
      sessionId: 'sess-peer-1',
      toolCall: {
        toolCallId: 'tc-direct',
        name: 'call_mcp_tool',
        args: validRawInput,
        rawInput: validRawInput,
        title: 'MCP Tool ask_peer',
        kind: 'execute',
      },
      options: allowOptions,
    },
  }));
  assert.deepEqual(okDirect.sent, [{
    jsonrpc: '2.0',
    id: 'perm-1',
    result: { outcome: { outcome: 'selected', optionId: 'allow-1' } },
  }]);
  assert.deepEqual(okDirect.warnings, []);
  assert.deepEqual(okDirect.finalized, []);
  assert.equal(okDirect.progresses[0].activityText, '已放行轮内求助：ovsr-peer/ask_peer');

  // 正例 2：经前置 tool_call 缓存补全（私域缓存绝不暴露到 snapshotToolEvents），并测试淘汰后不再补全
  const okCached = makeHandlerHarness();
  okCached.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess-peer-1',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-cached',
        name: 'call_mcp_tool',
        args: validRawInput,
        rawInput: validRawInput,
        title: 'MCP Tool ask_peer',
        status: 'pending',
      },
    },
  }));
  // tool_call_update 缺字段不得覆盖已缓存的 name/args/rawInput
  okCached.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess-peer-1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-cached', status: 'in_progress' },
    },
  }));
  assert.deepEqual(Object.keys(snapshotToolEvents(okCached.toolEvents)[0]).sort(), ['id', 'status', 'title']);
  okCached.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'perm-2',
    method: 'session/request_permission',
    params: {
      sessionId: 'sess-peer-1',
      toolCall: { toolCallId: 'tc-cached', status: 'pending' },
      options: allowOptions,
    },
  }));
  assert.deepEqual(okCached.sent[0].result, { outcome: { outcome: 'selected', optionId: 'allow-1' } });
  assert.deepEqual(okCached.warnings, []);

  // 超出 MAX_TOOL_EVENTS 淘汰后，toolCallMetaById 同步清除 -> fail-closed cancelled
  for (let i = 0; i < MAX_TOOL_EVENTS; i += 1) {
    okCached.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-peer-1',
        update: { sessionUpdate: 'tool_call', toolCallId: `evict-${i}`, title: `e-${i}`, status: 'completed' },
      },
    }));
  }
  okCached.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'perm-evicted',
    method: 'session/request_permission',
    params: {
      sessionId: 'sess-peer-1',
      toolCall: { toolCallId: 'tc-cached', status: 'pending' },
      options: allowOptions,
    },
  }));
  assert.deepEqual(okCached.sent[1].result, { outcome: { outcome: 'cancelled' } });
  assert.deepEqual(okCached.warnings, ['interaction_unavailable']);

  // 负例矩阵：未注入、非 ovsr-peer、非 ask_peer、多余参数键、title 伪装、args/rawInput 不一致、仅 allow_always
  const negativeCases = [
    { name: 'uninjected', approvePermission: null, toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: allowOptions },
    { name: 'non_ovsr_peer', toolCall: { name: 'call_mcp_tool', rawInput: { ...validRawInput, ServerName: 'evil-mcp' }, args: { ...validRawInput, ServerName: 'evil-mcp' } }, options: allowOptions },
    { name: 'non_ask_peer', toolCall: { name: 'call_mcp_tool', rawInput: { ...validRawInput, ToolName: 'exec_shell' }, args: { ...validRawInput, ToolName: 'exec_shell' } }, options: allowOptions },
    { name: 'extra_arg_key', toolCall: { name: 'call_mcp_tool', rawInput: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'beta', question: 'hi', cmd: 'id' } } }, options: allowOptions },
    { name: 'title_spoof', toolCall: { name: 'run_command', title: 'MCP Tool ovsr-peer ask_peer', rawInput: validRawInput, args: validRawInput }, options: allowOptions },
    { name: 'args_rawInput_mismatch_server', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: { ServerName: 'other', ToolName: 'ask_peer' } }, options: allowOptions },
    { name: 'args_rawInput_mismatch_arguments', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: { ...validRawInput, Arguments: { to: 'evil', question: 'ping', refs: ['1'] } } }, options: allowOptions },
    { name: 'only_allow_always', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: [{ optionId: 'always-1', kind: 'allow_always' }] },
    { name: 'blank_allow_once_id', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: [{ optionId: '   ', kind: 'allow_once' }] },
    { name: 'transport_blocks_allow_always_even_if_callback_true', approvePermission: () => true, toolCall: {}, options: [{ optionId: 'always-1', kind: 'allow_always' }] },
  ];
  for (const nc of negativeCases) {
    const h = makeHandlerHarness({
      approvePermission: Object.hasOwn(nc, 'approvePermission') ? nc.approvePermission : approveInlinePeerAskPermission,
    });
    h.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: `neg-${nc.name}`,
      method: 'session/request_permission',
      params: { sessionId: 'sess-peer-1', toolCall: nc.toolCall, options: nc.options },
    }));
    assert.deepEqual(h.sent[0].result, { outcome: { outcome: 'cancelled' } }, `负例 ${nc.name} 必须取消`);
    assert.deepEqual(h.warnings, ['interaction_unavailable'], `负例 ${nc.name} 必须记录 interaction_unavailable`);
    assert.equal(h.finalized[0]?.cause, 'interaction_unavailable', `负例 ${nc.name} 必须触发 finalize`);
  }

  // sessionId 不匹配 -> -32602
  const badSess = makeHandlerHarness();
  badSess.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'bad-sess',
    method: 'session/request_permission',
    params: { sessionId: 'wrong-session', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput }, options: allowOptions },
  }));
  assert.equal(badSess.sent[0].error.code, -32602);
  assert.deepEqual(badSess.finalized, []);

  // 停机态（stopRequested / endTurnReceived / settled / finalizePromise）严禁放行
  for (const flag of ['stopRequested', 'endTurnReceived', 'settled']) {
    const ending = makeHandlerHarness({ initialState: { [flag]: true } });
    ending.handleLine(JSON.stringify({
      jsonrpc: '2.0',
      id: `end-${flag}`,
      method: 'session/request_permission',
      params: { sessionId: 'sess-peer-1', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: allowOptions },
    }));
    assert.deepEqual(ending.sent[0].result, { outcome: { outcome: 'cancelled' } }, `${flag} 态必须取消`);
    assert.deepEqual(ending.warnings, [], `${flag} 态直接返回不追加告警`);
    assert.deepEqual(ending.finalized, [], `${flag} 态不重复触发 finalize`);
  }

  // 放行写失败 -> markPromptFinished + triggerFinalize(stdin_error)
  const writeFail = makeHandlerHarness({ sendOk: false });
  writeFail.handleLine(JSON.stringify({
    jsonrpc: '2.0',
    id: 'write-fail',
    method: 'session/request_permission',
    params: { sessionId: 'sess-peer-1', toolCall: { name: 'call_mcp_tool', rawInput: validRawInput, args: validRawInput }, options: allowOptions },
  }));
  assert.equal(writeFail.markFinishedCalls.length, 1);
  assert.deepEqual(writeFail.finalized, [{ cause: 'stdin_error', sendCancel: false, errorCode: 'stdin_error' }]);
  assert.deepEqual(writeFail.warnings, []);

  // hermes-acp 即使传入合法 ovsr-peer mcpServers 也必须保持 fail-closed
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-hermes-perm-'));
  try {
    let hermesPermOutcome = null;
    const hermesDrv = createHermesAcp({
      dataDir: path.join(tmpDir, 'data'),
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (!msg.method && msg.id === 'h-perm-1') {
          hermesPermOutcome = msg.result?.outcome;
          return;
        }
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-perm-sess' } });
        else if (msg.method === 'session/prompt') {
          setImmediate(() => {
            io.sendToAdapter({
              jsonrpc: '2.0',
              id: 'h-perm-1',
              method: 'session/request_permission',
              params: {
                sessionId: 'h-perm-sess',
                toolCall: { toolCallId: 'htc-1', name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput, title: 'MCP Tool ask_peer' },
                options: allowOptions,
              },
            });
          });
        } else if (msg.method === 'session/cancel') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          io.finishExit(0);
        }
      }),
    });
    const hermesOut = await hermesDrv.start({
      runId: 'h-perm-run',
      runsDir: path.join(tmpDir, 'runs'),
      mcpServers: validPeerMcp,
      project: { projectId: 'p1', root: tmpDir },
      input: { purpose: 'research', isolation: 'direct', prompt: 'ask peer' },
    }, makeRecorder().ctx).done;
    assert.deepEqual(hermesPermOutcome, { outcome: 'cancelled' });
    assert.equal(hermesOut.status, 'blocked');
    assert.equal(hermesOut.reason, 'interaction_unavailable');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. 回归 H2：Hermes 模型精确匹配、唯一后缀匹配零 config_drift、跨 provider 歧义告警与显式不匹配绝不换源', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-hermes-h2-'));
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(projRoot, { recursive: true });

  async function runScenario({ runId, requestedModel, choices, initialValue = 'init:model', ignoreSet = false }) {
    const setCalls = [];
    let currentModel = initialValue;
    const drv = createHermesAcp({
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/new') {
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: `s-${runId}`,
              configOptions: [{ id: 'model', currentValue: currentModel, options: choices.map((value) => ({ value })) }],
            },
          });
        } else if (msg.method === 'session/set_config_option') {
          setCalls.push(msg.params);
          if (!ignoreSet) currentModel = msg.params.value;
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: [{ id: 'model', currentValue: currentModel, options: choices.map((value) => ({ value })) }],
            },
          });
        } else if (msg.method === 'session/prompt') {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: `s-${runId}`, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }),
    });
    const out = await drv.start({
      runId,
      runsDir,
      project: { projectId: 'p1', root: projRoot },
      executionProfile: { workerId: 'custom-hermes', model: requestedModel },
      input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'check model' },
    }, makeRecorder().ctx).done;
    return { out, setCalls };
  }

  try {
    // 1) 精确匹配 deepseek:deepseek-flash
    const exact = await runScenario({
      runId: 'h2-exact',
      requestedModel: 'deepseek:deepseek-flash',
      choices: ['deepseek:deepseek-flash', 'gemini:gemini-3.1-pro-preview'],
    });
    assert.equal(exact.out.status, 'completed');
    assert.equal(exact.setCalls.length, 1);
    assert.equal(exact.setCalls[0].value, 'deepseek:deepseek-flash');
    assert.equal(exact.out.binding.observed.model, 'deepseek:deepseek-flash');
    assert.equal(exact.out.result.warnings.includes('config_drift'), false);
    assert.equal(exact.out.result.warnings.includes('model_ambiguous'), false);

    // 2) 裸名唯一后缀匹配零 config_drift
    const uniqueSuffix = await runScenario({
      runId: 'h2-suffix',
      requestedModel: 'deepseek-flash',
      choices: ['deepseek:deepseek-flash', 'gemini:gemini-3.1-pro-preview'],
    });
    assert.equal(uniqueSuffix.out.status, 'completed');
    assert.equal(uniqueSuffix.setCalls.length, 1);
    assert.equal(uniqueSuffix.setCalls[0].value, 'deepseek:deepseek-flash');
    assert.equal(uniqueSuffix.out.binding.observed.model, 'deepseek:deepseek-flash');
    assert.equal(uniqueSuffix.out.result.warnings.includes('config_drift'), false);
    assert.equal(uniqueSuffix.out.result.warnings.includes('model_ambiguous'), false);

    // 2b) 唯一后缀匹配但服务端忽略仍诚实报 config_drift
    const ignoredSuffix = await runScenario({
      runId: 'h2-suffix-ignored',
      requestedModel: 'deepseek-flash',
      choices: ['deepseek:deepseek-flash', 'other:other-model'],
      initialValue: 'other:other-model',
      ignoreSet: true,
    });
    assert.equal(ignoredSuffix.setCalls.length, 1);
    assert.equal(ignoredSuffix.out.result.warnings.includes('config_drift'), true);

    // 3) 跨 provider 歧义 -> 跳过设置并报 model_ambiguous + config_drift
    const ambiguous = await runScenario({
      runId: 'h2-ambig',
      requestedModel: 'deepseek-flash',
      choices: ['deepseek:deepseek-flash', 'openrouter:deepseek-flash'],
      initialValue: 'deepseek:deepseek-flash',
    });
    assert.equal(ambiguous.setCalls.length, 0);
    assert.equal(ambiguous.out.result.warnings.includes('model_ambiguous'), true);
    assert.equal(ambiguous.out.result.warnings.includes('config_drift'), true);

    // 4) 显式不匹配 provider -> 绝不跨源替换，无 model_ambiguous，报 config_drift
    const wrongProvider = await runScenario({
      runId: 'h2-wrong-prov',
      requestedModel: 'deepseek:deepseek-flash',
      choices: ['openrouter:deepseek-flash'],
      initialValue: 'openrouter:deepseek-flash',
    });
    assert.equal(wrongProvider.setCalls.length, 0);
    assert.equal(wrongProvider.out.result.warnings.includes('model_ambiguous'), false);
    assert.equal(wrongProvider.out.result.warnings.includes('config_drift'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. 回归 H3：session/resume 历史回放完全隔离不污染 report.md / toolEvents，但保留 config_option_update', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-hermes-h3-'));
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(projRoot, { recursive: true });

  try {
    const drv = createHermesAcp({
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/resume') {
          // 模拟 session/resume 期间的历史回放（旧文本 + 旧 ovsr-action + 旧 tool_call + 配置更新）
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'h3-res', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_HISTORY_REPLY\n```ovsr-action\n{"action":"ask_human","question":"OLD"}\n```' } } },
          });
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'h3-res', update: { sessionUpdate: 'tool_call', toolCallId: 'old-tc-1', title: 'OLD_TOOL', status: 'completed' } },
          });
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'h3-res',
              configOptions: [{ id: 'reasoning_effort', currentValue: 'medium', options: [{ value: 'medium' }, { value: 'high' }] }],
            },
          });
        } else if (msg.method === 'session/set_config_option') {
          // 模拟 handshake/set_config_option 期间（state.sessionId 已就绪且 promptAcceptingUpdates === false）的回放与配置更新
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'h3-res', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_BETWEEN_RPC_REPLY' } } },
          });
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'h3-res', update: { sessionUpdate: 'tool_call', toolCallId: 'old-tc-2', title: 'OLD_TOOL_2', status: 'completed' } },
          });
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'h3-res',
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: [
                  { id: 'model', currentValue: 'deepseek:deepseek-v4-pro', options: [{ value: 'deepseek:deepseek-v4-pro' }] },
                  { id: 'reasoning_effort', currentValue: 'high', options: [{ value: 'high' }] },
                ],
              },
            },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/prompt') {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'h3-res', update: { sessionUpdate: 'tool_call', toolCallId: 'new-tc-1', title: 'NEW_TOOL', status: 'completed' } },
          });
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'h3-res', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'FRESH_CURRENT_REPLY' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }),
    });

    const out = await drv.start({
      runId: 'h3-run',
      runsDir,
      resumeSessionId: 'h3-res',
      executionProfile: { workerId: 'custom-hermes', effort: 'high' },
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'new turn' },
    }, makeRecorder().ctx).done;

    assert.equal(out.status, 'completed');
    const reportText = fs.readFileSync(out.result.reportPath, 'utf8');
    assert.equal(reportText, 'FRESH_CURRENT_REPLY');
    assert.equal(reportText.includes('OLD_HISTORY_REPLY'), false);
    assert.equal(reportText.includes('OLD_BETWEEN_RPC_REPLY'), false);
    assert.equal(reportText.includes('ovsr-action'), false);
    assert.deepEqual(out.result.toolEvents.map((t) => t.id), ['new-tc-1']);
    assert.equal(out.binding.observed.model, 'deepseek:deepseek-v4-pro');
    assert.equal(out.binding.observed.thoughtLevel, 'high');

    // M1 回归：session/resume 响应抵达前通过 config_option_update 下发配置且 resume 响应省略 configOptions 时，不丢配置候选且仍隔离历史文本
    const preResumeSetCalls = [];
    let preModel = 'deepseek:deepseek-flash';
    let prePolicy = 'workspace_session';
    const makePreOpts = () => [
      { id: 'model', currentValue: preModel, options: [{ value: 'deepseek:deepseek-flash' }, { value: 'deepseek:deepseek-v4-pro' }] },
      { id: 'edit_approval_policy', currentValue: prePolicy, options: [{ value: 'ask' }, { value: 'workspace_session' }] },
    ];
    const drvPre = createHermesAcp({
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else if (msg.method === 'session/resume') {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'h3-pre', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PRE_RESUME_HISTORY' } } },
          });
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'h3-pre',
              update: {
                sessionUpdate: 'config_option_update',
                configOptions: makePreOpts(),
              },
            },
          });
          // 刻意不带 configOptions，验证恢复期间已收到的候选不被清空
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h3-pre' } });
        } else if (msg.method === 'session/set_config_option') {
          preResumeSetCalls.push(msg.params);
          if (msg.params.configId === 'model') preModel = msg.params.value;
          if (msg.params.configId === 'edit_approval_policy') prePolicy = msg.params.value;
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: makePreOpts(),
            },
          });
        } else if (msg.method === 'session/prompt') {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'h3-pre', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PRE_RESUME_OK' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      }),
    });
    const outPre = await drvPre.start({
      runId: 'h3-pre-run',
      runsDir,
      resumeSessionId: 'h3-pre',
      executionProfile: { workerId: 'custom-hermes', model: 'deepseek-v4-pro' },
      project: { projectId: 'p1', root: projRoot },
      input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'verify pre-resume config' },
    }, makeRecorder().ctx).done;
    assert.equal(outPre.status, 'completed');
    assert.equal(fs.readFileSync(outPre.result.reportPath, 'utf8'), 'PRE_RESUME_OK');
    assert.deepEqual(
      preResumeSetCalls.map((c) => [c.configId, c.value]),
      [
        ['model', 'deepseek:deepseek-v4-pro'],
        ['edit_approval_policy', 'ask'],
      ],
    );
    assert.equal(outPre.binding.observed.model, 'deepseek:deepseek-v4-pro');
    assert.equal(outPre.binding.observed.mode, 'ask');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11. 回归 H4：Hermes edit_approval_policy 与 reasoning_effort 五场景', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-hermes-h4-'));
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(projRoot, { recursive: true });

  async function runPolicyScenario({
    runId,
    resumeSessionId = null,
    initialPolicy = 'ask',
    initialEffort = 'medium',
    policyOptionValues = ['ask', 'workspace_session'],
    downgradeBehavior = 'apply',
    spec,
  }) {
    const setCalls = [];
    let promptCalled = false;
    let policy = initialPolicy;
    let effort = initialEffort;
    const makeOpts = () => [
      { id: 'reasoning_effort', currentValue: effort, options: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
      { id: 'edit_approval_policy', currentValue: policy, options: policyOptionValues.map((value) => ({ value })) },
    ];
    const drv = createHermesAcp({
      probeExe: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
      spawnProcess: () => makeManagedFakeProc((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new' || msg.method === 'session/resume') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `s-${runId}`, configOptions: makeOpts() } });
        } else if (msg.method === 'session/set_config_option') {
          setCalls.push(msg.params);
          if (msg.params.configId === 'edit_approval_policy' && msg.params.value === 'ask') {
            if (downgradeBehavior === 'rpc_error') {
              io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'policy locked' } });
              return;
            }
            if (downgradeBehavior === 'ignore') {
              io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeOpts() } });
              return;
            }
          }
          if (msg.params.configId === 'edit_approval_policy') policy = msg.params.value;
          if (msg.params.configId === 'reasoning_effort') effort = msg.params.value;
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeOpts() } });
        } else if (msg.method === 'session/prompt') {
          promptCalled = true;
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: `s-${runId}`, update: { sessionUpdate: 'config_option_update', reasoning_effort: effort, edit_approval_policy: policy } } });
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: `s-${runId}`, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }),
    });
    const out = await drv.start({
      runId,
      runsDir,
      resumeSessionId: resumeSessionId ? `s-${runId}` : null,
      project: { projectId: 'p1', root: projRoot },
      ...spec,
    }, makeRecorder().ctx).done;
    return { out, setCalls, promptCalled };
  }

  try {
    // 1) 写任务默认 edit_approval_policy='workspace_session'
    const s1 = await runPolicyScenario({
      runId: 'h4-write',
      spec: { input: { purpose: 'implement', access: 'write', isolation: 'direct', prompt: 'edit' } },
    });
    assert.equal(s1.out.status, 'completed');
    assert.deepEqual(s1.setCalls.map((c) => [c.configId, c.value]), [['edit_approval_policy', 'workspace_session']]);
    assert.equal(s1.out.binding.observed.mode, 'workspace_session');
    assert.equal(s1.out.result.warnings.includes('config_drift'), false);

    // 2) 只读任务即使 executionProfile.access='workspace-write' 仍保持 'ask'
    const s2 = await runPolicyScenario({
      runId: 'h4-read-static-write',
      spec: {
        executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' },
        input: { purpose: 'review', access: 'read', isolation: 'direct', prompt: 'review' },
      },
    });
    assert.equal(s2.setCalls.length, 0);
    assert.equal(s2.out.binding.requested.mode, null);
    assert.equal(s2.out.binding.observed.mode, 'ask');
    assert.equal(s2.out.result.warnings.includes('config_drift'), false);

    // 3) 只读任务 session/resume 从 'workspace_session' 主动降回 'ask'
    const s3 = await runPolicyScenario({
      runId: 'h4-resume-downgrade',
      resumeSessionId: true,
      initialPolicy: 'workspace_session',
      spec: {
        executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' },
        input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'check' },
      },
    });
    assert.deepEqual(s3.setCalls.map((c) => [c.configId, c.value]), [['edit_approval_policy', 'ask']]);
    assert.equal(s3.out.binding.observed.mode, 'ask');
    assert.equal(s3.out.result.warnings.includes('config_drift'), false);

    // 4) 显式 mode='ask' 不被写任务覆盖
    const s4 = await runPolicyScenario({
      runId: 'h4-explicit-ask',
      initialPolicy: 'workspace_session',
      spec: {
        mode: 'ask',
        input: { purpose: 'implement', access: 'write', isolation: 'direct', prompt: 'edit carefully' },
      },
    });
    assert.deepEqual(s4.setCalls.map((c) => [c.configId, c.value]), [['edit_approval_policy', 'ask']]);
    assert.equal(s4.out.binding.requested.mode, 'ask');
    assert.equal(s4.out.binding.observed.mode, 'ask');
    assert.equal(s4.out.result.warnings.includes('config_drift'), false);

    // 5) reasoning_effort 读写回读
    const s5 = await runPolicyScenario({
      runId: 'h4-effort',
      spec: {
        executionProfile: { workerId: 'custom-hermes', effort: 'xhigh' },
        input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'think' },
      },
    });
    assert.deepEqual(s5.setCalls.map((c) => [c.configId, c.value]), [['reasoning_effort', 'xhigh']]);
    assert.equal(s5.out.binding.observed.thoughtLevel, 'xhigh');
    assert.equal(s5.out.result.warnings.includes('config_drift'), false);

    // 6) B1 回归：只读任务降回 ask 时 RPC 拒绝 -> 必须阻断派发且绝不发送 session/prompt
    const s6 = await runPolicyScenario({
      runId: 'h4-downgrade-rpc-err',
      resumeSessionId: true,
      initialPolicy: 'workspace_session',
      downgradeBehavior: 'rpc_error',
      spec: {
        executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' },
        input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'should block' },
      },
    });
    assert.equal(s6.out.status, 'blocked');
    assert.equal(s6.out.reason, 'readonly_policy_downgrade_failed');
    assert.equal(s6.promptCalled, false);
    assert.ok(String(s6.out.message || '').includes('policy locked'));

    // 7) B1 回归：只读任务降回 ask 被服务端忽略（回读仍 workspace_session） -> 必须阻断派发
    const s7 = await runPolicyScenario({
      runId: 'h4-downgrade-ignored',
      resumeSessionId: true,
      initialPolicy: 'workspace_session',
      downgradeBehavior: 'ignore',
      spec: {
        executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' },
        input: { purpose: 'review', access: 'read', isolation: 'direct', prompt: 'should block' },
      },
    });
    assert.equal(s7.out.status, 'blocked');
    assert.equal(s7.out.reason, 'readonly_policy_downgrade_failed');
    assert.equal(s7.promptCalled, false);

    // 8) B1 回归：只读任务观测到 workspace_session 但服务端缺少 ask 选项 -> 必须阻断派发
    const s8 = await runPolicyScenario({
      runId: 'h4-downgrade-no-ask',
      resumeSessionId: true,
      initialPolicy: 'workspace_session',
      policyOptionValues: ['workspace_session'],
      spec: {
        executionProfile: { workerId: 'custom-hermes', access: 'workspace-write' },
        input: { purpose: 'research', access: 'read', isolation: 'direct', prompt: 'should block' },
      },
    });
    assert.equal(s8.out.status, 'blocked');
    assert.equal(s8.out.reason, 'readonly_policy_downgrade_failed');
    assert.equal(s8.promptCalled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('hermes-exe：大小写不敏感读取 APPDATA/HOME 并下传 totalTimeoutMs/signal 中止 where.exe', async () => {
  const { buildHermesExtraCandidates } = await import('../../src/platform/hermes-exe.mjs');
  const winCands = buildHermesExtraCandidates({ appdata: 'D:\\RoamingDemo', userprofile: 'D:\\UserDemo' }, { platform: 'win32' });
  assert.ok(winCands.some((p) => p.toLowerCase() === 'd:\\roamingdemo\\npm\\hermes.cmd'));

  const posixCands = buildHermesExtraCandidates({ home: '/opt/demo-home' }, { platform: 'linux' });
  assert.ok(posixCands.includes(path.join('/opt/demo-home', '.hermes', 'bin', 'hermes')));
  assert.ok(posixCands.includes(path.join('/opt/demo-home', '.local', 'bin', 'hermes')));

  let killed = 0;
  const fakeWinFs = {
    promises: {
      stat: async (p) => {
        if (String(p).toLowerCase().endsWith('\\system32\\where.exe')) {
          return { isFile: () => true, isDirectory: () => false };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      lstat: async (p) => fakeWinFs.promises.stat(p),
      realpath: async (p) => p,
    },
  };
  const res = await probeHermesExe({
    env: { PATH: '', USERPROFILE: '', LOCALAPPDATA: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: fakeWinFs,
    totalTimeoutMs: 50,
    execFileFn: () => ({
      kill() {
        killed += 1;
        return true;
      },
    }),
  });
  assert.deepEqual(res, {
    available: false,
    exe: null,
    reason: 'ETIMEDOUT',
    warnings: ['hermes_probe_failed'],
  });
  assert.equal(killed, 1);

  // 正常未命中（exit 1）仍返回 executable_not_found / hermes_not_installed
  const missRes = await probeHermesExe({
    env: { PATH: '', USERPROFILE: '', LOCALAPPDATA: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: fakeWinFs,
    totalTimeoutMs: 500,
    execFileFn: (_exe, _args, _opts, cb) => {
      queueMicrotask(() => cb(Object.assign(new Error('not found'), { code: 1 }), ''));
      return { kill() {} };
    },
  });
  assert.deepEqual(missRes, {
    available: false,
    exe: null,
    reason: 'executable_not_found',
    warnings: ['hermes_not_installed'],
  });

  // 慢 stat 遇到 25ms 预算时及时返回 ETIMEDOUT，不等待 250ms 也不误报未安装
  const slowStatFs = {
    promises: {
      stat: () => new Promise((resolve) => setTimeout(() => resolve({ isFile: () => true }), 250)),
      lstat: () => new Promise((resolve) => setTimeout(() => resolve({ isFile: () => true }), 250)),
      realpath: async (p) => p,
    },
  };
  const slowStart = Date.now();
  const slowStatRes = await probeHermesExe({
    env: { PATH: 'C:\\SlowBin', USERPROFILE: '', LOCALAPPDATA: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: slowStatFs,
    totalTimeoutMs: 25,
  });
  const slowElapsed = Date.now() - slowStart;
  assert.deepEqual(slowStatRes, {
    available: false,
    exe: null,
    reason: 'ETIMEDOUT',
    warnings: ['hermes_probe_failed'],
  });
  assert.ok(slowElapsed < 150, `probeHermesExe 慢 stat 超出预算：${slowElapsed}ms`);

  // 经真实 createHermesProbeCache 反复注入挂起 where.exe：绝不把超时误判为 executable_not_found
  const { createHermesProbeCache } = await import('../../src/sidecar/workers.mjs');
  for (let i = 0; i < 12; i += 1) {
    let runKills = 0;
    const cache = createHermesProbeCache({
      env: { PATH: '', USERPROFILE: '', LOCALAPPDATA: '', SYSTEMROOT: 'C:\\Windows' },
      probeTimeoutMs: 20,
      probeHermes: (opts) => probeHermesExe({
        ...opts,
        platform: 'win32',
        fsImpl: fakeWinFs,
        execFileFn: () => ({
          kill() {
            runKills += 1;
            return true;
          },
        }),
      }),
    });
    const cachedRes = await cache.probe();
    assert.deepEqual(cachedRes, {
      hermesAvailable: false,
      hermesReason: 'ETIMEDOUT',
      hermesWarnings: ['hermes_probe_failed'],
    });
    assert.equal(runKills, 1);
  }
});
