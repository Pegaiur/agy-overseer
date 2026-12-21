// AGY ACP 与工作树管理器回归测试：档位隔离、目录所有权、精简判罚与 Git 健壮性。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { buildWorkerEnv, createAgyAcp, resolveAgyExe } from '../../src/adapters/agy-acp.mjs';
import { createWorktreeManager } from '../../src/adapters/worktrees.mjs';
import { spawnManagedProcess } from '../../src/platform/process-tree.mjs';
import { OVERSEER_VERSION } from '../../src/shared/contract.mjs';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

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

function createFakeJobProcess(onClientMsg, { finalEvidence = null } = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = () => {
    terminated = true;
    finishExit(1);
    return true;
  };

  let terminated = false;
  let exitResolver;
  const exitPromise = new Promise((resolve) => { exitResolver = resolve; });

  function finishExit(code = 0) {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.stdout.end();
    child.emit('exit', code, null);
    if (finalEvidence?.closeSeen !== false) {
      child.emit('close', code, null);
    }
    exitResolver(finalEvidence || {
      childExited: true,
      childExitCode: code,
      runnerExited: true,
      runnerExitCode: 0,
      queryOk: true,
      activeProcesses: 0,
      forced: terminated,
    });
  }

  function sendToAdapter(obj) {
    child.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  let input = '';
  child.stdin.on('data', (chunk) => {
    input += chunk.toString('utf8');
    const lines = input.split('\n');
    input = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      onClientMsg(JSON.parse(line), { sendToAdapter, finishExit });
    }
  });
  child.stdin.on('end', () => {
    if (!terminated) finishExit(0);
  });
  child.stdin.on('close', () => {
    if (!terminated && child.exitCode === null) finishExit(1);
  });

  const managed = spawnManagedProcess({
    exe: 'fake-agy.exe',
    platform: 'win32',
    spawnFn: () => child,
    execFileFn: (_file, _args, _opts, cb) => {
      terminated = true;
      finishExit(1);
      cb(null, '', '');
      return {};
    },
  });

  return {
    jobId: 'job-test-001',
    child,
    get pid() { return managed.pid; },
    hasSpawned: () => managed.hasSpawned(),
    isExitSeen: () => managed.isExitSeen(),
    isCloseSeen: () => managed.isCloseSeen(),
    markSending: () => managed.markSending(),
    markEndTurnReceived: () => managed.markEndTurnReceived(),
    markProtocolCancelled: () => managed.markProtocolCancelled(),
    getStopEvidence: () => managed.getStopEvidence(),
    async waitReady() {},
    async terminateJob() {
      terminated = true;
      finishExit(1);
    },
    async waitFinal() {
      return exitPromise;
    },
    stop(opts) {
      if (finalEvidence) {
        return managed.stop(opts).then((ev) => ({
          ...ev,
          ...(finalEvidence.forced !== undefined ? { forced: finalEvidence.forced } : {}),
          ...(finalEvidence.exitSeen !== undefined ? { exitSeen: finalEvidence.exitSeen } : {}),
          ...(finalEvidence.closeSeen !== undefined ? { closeSeen: finalEvidence.closeSeen } : {}),
          ...(finalEvidence.queryOk === false ? { residualRisk: 'stop_proof_incomplete' } : {}),
          ...(finalEvidence.residualRisk !== undefined ? { residualRisk: finalEvidence.residualRisk } : {}),
        }));
      }
      return managed.stop(opts);
    },
    dispose(opts) {
      return managed.dispose(opts);
    },
  };
}

function configOptions({ model = 'gemini-helium', thought = 'high', mode = 'auto' } = {}) {
  return [
    {
      id: 'model',
      currentValue: model,
      options: [{ value: 'gemini-helium' }, { value: 'gemini-4-neon' }],
    },
    {
      id: 'thought_level',
      currentValue: thought,
      options: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }],
    },
    {
      id: 'mode',
      currentValue: mode,
      options: [{ value: 'auto' }, { value: 'plan' }],
    },
  ];
}

function createConfigServer({
  sessionId = 'sess-test',
  initial = {},
  dropReadback = false,
  overrideReadback = null,
  onPrompt = null,
} = {}) {
  const state = {
    sessionId,
    options: configOptions(initial),
    model: initial.model || 'gemini-helium',
    thought: initial.thought || 'high',
    mode: initial.mode || 'auto',
    setCalls: [],
    promptSeen: false,
    promptId: null,
    cancelCount: 0,
  };

  function handler(msg, io) {
    if (msg.method === 'initialize') {
      state.initParams = msg.params;
      io.sendToAdapter({
        jsonrpc: '2.0',
        id: msg.id,
        result: { agentCapabilities: { promptCapabilities: { image: true } } },
      });
      return;
    }
    if (msg.method === 'session/new') {
      io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId, configOptions: state.options } });
      return;
    }
    if (msg.method === 'session/set_config_option') {
      state.setCalls.push({ id: msg.params.configId, value: msg.params.value });
      const opt = state.options.find((item) => item.id === msg.params.configId);
      if (opt) {
        opt.currentValue =
          overrideReadback && Object.hasOwn(overrideReadback, msg.params.configId)
            ? overrideReadback[msg.params.configId]
            : msg.params.value;
      }
      if (!dropReadback) {
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { configOptions: state.options } });
      } else {
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
      return;
    }
    if (msg.method === 'session/prompt') {
      state.promptSeen = true;
      state.promptId = msg.id;
      if (onPrompt) onPrompt(msg, io, state);
      else io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (msg.method === 'session/cancel') {
      state.cancelCount += 1;
      if (state.promptId !== null) {
        io.sendToAdapter({ jsonrpc: '2.0', id: state.promptId, result: { stopReason: 'cancelled' } });
      }
      return;
    }
    if (msg.method === 'session/close') {
      io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  }

  return { handler, state };
}

function makeFakeWorktrees(tmpDir, {
  dirtyScopedFiles = [],
  outOfScope = [],
  added = [],
  changed = ['src/app.mjs'],
  deleted = [],
  rawDiff = 'diff --git a/src/app.mjs b/src/app.mjs\n+fix\n',
  prepareFiles = [],
  prepareThrows = false,
  freezeThrows = false,
} = {}) {
  const runsDir = path.join(tmpDir, 'runs');
  const manager = createWorktreeManager({
    baseTempDir: tmpDir,
    runsDir,
    execGit: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  const createdGeminiDirs = [];
  const cleanedGeminiDirs = [];
  let prepareCalls = 0;
  let inspectCalls = 0;

  return {
    runsDir,
    createdGeminiDirs,
    cleanedGeminiDirs,
    get prepareCalls() { return prepareCalls; },
    get inspectCalls() { return inspectCalls; },
    createIsolatedGeminiDir(runId) {
      const dir = path.join(tmpDir, `gemini-${runId}`);
      fs.mkdirSync(dir);
      createdGeminiDirs.push(dir);
      return dir;
    },
    async prepareWorktree({ runId }) {
      prepareCalls += 1;
      if (prepareThrows) throw new Error('prepare failed');
      const worktreePath = path.join(tmpDir, `wt-${runId}`);
      fs.mkdirSync(worktreePath, { recursive: true });
      for (const file of prepareFiles) {
        const target = path.join(worktreePath, ...file.path.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, file.content);
      }
      return {
        dirtyScopedFiles,
        worktreePath,
        baseline: {
          projectRoot: tmpDir,
          commitRef: 'base1234',
          dirtyFiles: dirtyScopedFiles,
          worktreePath,
        },
      };
    },
    async inspectChanges() {
      inspectCalls += 1;
      return {
        changed,
        added,
        deleted,
        outOfScope,
        rawDiff,
      };
    },
    freezeArtifacts: freezeThrows
      ? async () => { throw new Error('freeze boom'); }
      : manager.freezeArtifacts,
    freezeReport: manager.freezeReport,
    cleanupIsolatedGeminiDir(dir) {
      manager.cleanupIsolatedGeminiDir(dir);
      cleanedGeminiDirs.push(dir);
    },
  };
}

function createContext({ recordErrorTypes = [] } = {}) {
  const records = [];
  const progresses = [];
  const beforeSends = [];
  return {
    records,
    progresses,
    beforeSends,
    ctx: {
      async record(event) {
        if (recordErrorTypes.includes(event.type)) throw new Error(`record ${event.type} failed`);
        records.push(event);
      },
      async beforeSend(binding) {
        beforeSends.push(binding);
        return { ok: true };
      },
      assertCurrent() {},
      progress(activityText, message, kind) {
        progresses.push({ activityText, message, kind });
      },
    },
  };
}

function implementationSpec(tmpDir, runId, extraInput = {}) {
  return {
    runId,
    project: { projectId: 'agy-overseer', root: tmpDir },
    input: {
      purpose: 'implement',
      isolation: 'worktree',
      title: '实现任务',
      prompt: '请修改 src/app.mjs',
      scope: ['src/app.mjs'],
      ...extraInput,
    },
  };
}

function directSpec(tmpDir, runId, extraInput = {}) {
  return {
    runId,
    project: { projectId: 'agy-overseer', root: tmpDir },
    input: {
      purpose: 'research',
      profile: 'agy-expert',
      isolation: 'direct',
      title: '主工作区任务',
      prompt: '请分析当前模块的核心风险',
      ...extraInput,
    },
  };
}

function createAcpHarness(tmpDir, {
  server: serverOpts = null,
  createServer = null,
  worktrees: customWorktrees = null,
  worktreeOpts = undefined,
  recorder: customRecorder = null,
  contextOpts = undefined,
  finalEvidence = null,
  onClientMsg = null,
  decorateJob = null,
  onSpawn = null,
  spawnInJob = null,
  spawnProcess = null,
  resolveExe = () => 'fake-agy.exe',
  ...adapterOpts
} = {}) {
  const worktrees = customWorktrees ?? makeFakeWorktrees(tmpDir, worktreeOpts);
  const recorder = customRecorder ?? createContext(contextOpts);
  const server = createServer ? null : createConfigServer(serverOpts || undefined);
  const spawns = [];
  let lastJob = null;

  const adapter = createAgyAcp({
    resolveExe,
    worktrees,
    spawnProcess: spawnProcess ?? spawnInJob ?? ((opts) => {
      const index = spawns.length;
      const activeServer = createServer ? createServer(index, opts) : server;
      const fakeJob = createFakeJobProcess((msg, io) => {
        if (onClientMsg) {
          onClientMsg(msg, io, { server: activeServer, job: fakeJob, index, opts });
          return;
        }
        activeServer.handler(msg, io);
      }, { finalEvidence });
      if (decorateJob) decorateJob(fakeJob, { server: activeServer, index, opts });
      lastJob = fakeJob;
      spawns.push({ options: opts, server: activeServer, job: fakeJob });
      if (onSpawn) onSpawn(opts, { server: activeServer, job: fakeJob, index });
      return fakeJob;
    }),
    ...adapterOpts,
  });

  return {
    adapter,
    server,
    recorder,
    worktrees,
    spawns,
    get lastJob() { return lastJob; },
    start(spec, ctx = recorder.ctx) {
      return adapter.start(spec, ctx);
    },
    run(spec, ctx = recorder.ctx) {
      return adapter.start(spec, ctx).done;
    },
  };
}

test('1. buildWorkerEnv 使用黑名单清洗（保留代理/证书/工具链与普通变量）并设置 AGY_OVERSEER_WORKER_ROLE=acp', () => {
  const env = buildWorkerEnv({
    PATH: 'C:\\Windows\\System32',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost',
    NODE_EXTRA_CA_CERTS: 'C:\\corp.pem',
    OPENAI_API_KEY: 'sk-secret',
    PLUGIN_DATA: 'C:\\secret',
    PLUGIN_ROOT: 'C:\\plugin',
    PLUGIN_CUSTOM: 'secret-plugin',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-token',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
    agy_overseer_worker_role: 'stale',
  });
  assert.equal(env.PATH, 'C:\\Windows\\System32');
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.NO_PROXY, 'localhost');
  assert.equal(env.NODE_EXTRA_CA_CERTS, 'C:\\corp.pem');
  assert.equal(env.OPENAI_API_KEY, 'sk-secret');
  assert.equal(env.AGY_OVERSEER_WORKER_ROLE, 'acp');
  assert.equal(env.agy_overseer_worker_role, undefined);
  assert.equal(env.PLUGIN_DATA, undefined);
  assert.equal(env.PLUGIN_ROOT, undefined);
  assert.equal(env.PLUGIN_CUSTOM, undefined);
  assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(env.ANTIGRAVITY_LS_ADDRESS, undefined);
});

test('2. 正常 worktree 执行：clientInfo 对齐 OVERSEER_VERSION、精确回读配置、参考路径提示与完整产物冻结', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-normal-'));
  try {
    let capturedPrompt = '';
    const harness = createAcpHarness(tmpDir, {
      resolveExe: async () => 'fake-agy.exe',
      server: {
        onPrompt(msg, io) {
          capturedPrompt = msg.params?.prompt?.find((block) => block.type === 'text')?.text || '';
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'node check.mjs', status: 'running' } },
          });
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } },
          });
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成实现并验证。' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
    });
    const { worktrees, recorder, server } = harness;

    const handle = harness.start(implementationSpec(tmpDir, 'run-normal'));
    assert.equal(worktrees.prepareCalls, 0, 'start 必须同步返回，准备 I/O 在后台启动');
    const outcome = await handle.done;
    const capturedSpawnArgs = harness.spawns[0]?.options.args || null;

    assert.equal(outcome.status, 'completed');
    assert.equal(capturedSpawnArgs[0], 'acp');
    assert.equal(capturedSpawnArgs.includes('--sandbox'), false);
    assert.equal(capturedSpawnArgs.includes('--model'), false);
    assert.equal(server.state.initParams.clientInfo.version, OVERSEER_VERSION);
    assert.ok(capturedPrompt.includes('[参考路径] src/app.mjs'));
    assert.equal(capturedPrompt.includes('[允许改动范围]'), false);
    assert.equal(capturedPrompt.includes('严禁'), false);
    assert.deepEqual(outcome.result.changed, ['src/app.mjs']);
    assert.deepEqual(outcome.result.warnings, []);
    assert.deepEqual(outcome.result.toolEvents, [{ id: 'tc-1', title: 'node check.mjs', status: 'completed' }]);
    assert.equal(outcome.binding.model, 'gemini-helium');
    assert.equal(outcome.binding.thoughtLevel, 'high');
    assert.equal(outcome.binding.mode, 'auto');
    assert.deepEqual(server.state.setCalls, [
      { id: 'model', value: 'gemini-helium' },
      { id: 'thought_level', value: 'high' },
      { id: 'mode', value: 'auto' },
    ]);
    assert.equal(recorder.beforeSends[0].model, 'gemini-helium');
    assert.equal(recorder.beforeSends[0].thoughtLevel, 'high');
    assert.ok(recorder.records.some((ev) => String(ev.activityText || '').includes('主力 Worker')));
    assert.ok(recorder.records.some((ev) => String(ev.message || '').includes('主力 Worker')));
    assert.ok(outcome.result.evidence.some((ev) => String(ev.label || '').includes('主力 Worker')));
    assert.equal(fs.readFileSync(outcome.result.reportPath, 'utf8'), '已完成实现并验证。');
    assert.ok(fs.existsSync(outcome.result.diffPath));
    assert.ok(recorder.progresses.some((item) => item.activityText.includes('node check.mjs')));
    assert.equal(fs.existsSync(worktrees.createdGeminiDirs[0]), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. best-effort 配置：缺 set_config_option 回读或回读强度偏差仅诚实披露 requested/observed，不触发 config_mismatch 硬阻断', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-readback-'));
  try {
    const h1 = createAcpHarness(tmpDir, {
      server: {
        dropReadback: true,
        onPrompt(msg, io) {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '无回读完成' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
      rpcTimeoutMs: 100,
    });
    const outcome = await h1.run(implementationSpec(tmpDir, 'run-readback'));
    assert.equal(outcome.status, 'completed');
    assert.equal(outcome.binding.requested.thoughtLevel, 'high');
    assert.ok(outcome.binding.observed);
    assert.equal(h1.server.state.promptSeen, true);

    const h2 = createAcpHarness(tmpDir, {
      server: {
        initial: { thought: 'medium' },
        overrideReadback: { thought_level: 'medium' },
        onPrompt(msg, io) {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '偏差披露完成' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
      rpcTimeoutMs: 100,
    });
    const downgradeOutcome = await h2.run(implementationSpec(tmpDir, 'run-readback-downgrade'));
    assert.equal(downgradeOutcome.status, 'completed');
    assert.equal(downgradeOutcome.binding.requested.thoughtLevel, 'high');
    assert.equal(downgradeOutcome.binding.observed.thoughtLevel, 'medium');
    assert.equal(h2.server.state.promptSeen, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. 脏基线仅发单次简洁提示并记录 dirty_baseline；取消 out_of_scope 与 missing_after_image 自动告警', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-warnings-'));
  try {
    const beforeImage = path.join(tmpDir, 'before.png');
    fs.writeFileSync(beforeImage, PNG);
    const harness = createAcpHarness(tmpDir, {
      server: {
        onPrompt(msg, io) {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '实现完成。' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
      worktreeOpts: {
        dirtyScopedFiles: ['src/app.mjs', 'src/very-long-hidden-path.mjs'],
        outOfScope: ['README.md'],
      },
    });
    const spec = implementationSpec(tmpDir, 'run-warnings');
    spec.images = [{ assetId: 'before-1', mimeType: 'image/png', absPath: beforeImage }];
    const outcome = await harness.run(spec);

    assert.equal(outcome.status, 'completed');
    assert.deepEqual(outcome.result.outOfScope, ['README.md']);
    assert.deepEqual(outcome.result.warnings, ['dirty_baseline']);
    const dirtyNotices = harness.recorder.progresses.filter((item) => item.kind === 'notice' && item.message.includes('脏基线'));
    assert.equal(dirtyNotices.length, 1);
    assert.equal(dirtyNotices[0].message.includes('very-long-hidden-path.mjs'), false, '脏基线提示不展开长路径列表');
    const beforeEv = outcome.result.evidence.find((e) => e.kind === 'before');
    assert.equal(beforeEv.label, '输入图片 before-1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. direct 模式直跑 project.root，零 Git 调用，冻结 report.md 与输入图片并写入精确回读配置', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-direct-'));
  try {
    const inputImage = path.join(tmpDir, 'ui.png');
    fs.writeFileSync(inputImage, PNG);
    let capturedPrompt = '';
    const harness = createAcpHarness(tmpDir, {
      server: {
        sessionId: 'sess-direct',
        onPrompt(msg, io) {
          capturedPrompt = msg.params?.prompt?.find((block) => block.type === 'text')?.text || '';
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '核心结论与证据定位。' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
    });
    const { worktrees, recorder, server } = harness;

    const spec = directSpec(tmpDir, 'run-direct');
    spec.images = [{ assetId: 'ui-shot', mimeType: 'image/png', absPath: inputImage }];
    const handle = harness.start(spec);
    assert.equal(typeof handle.done.then, 'function');
    assert.equal(typeof handle.stop, 'function');
    const outcome = await handle.done;
    const spawnOptions = harness.spawns[0]?.options || null;

    assert.equal(outcome.status, 'completed');
    assert.equal(capturedPrompt, '请分析当前模块的核心风险');
    assert.equal(capturedPrompt.includes('[参谋任务]'), false);
    assert.equal(worktrees.prepareCalls, 0);
    assert.equal(worktrees.inspectCalls, 0);
    assert.equal(spawnOptions.cwd.toLowerCase(), fs.realpathSync(tmpDir).toLowerCase());
    assert.equal(spawnOptions.args.includes('--sandbox'), false);
    assert.ok(spawnOptions.args.includes('--include-default-customizations=false'));
    assert.equal(spawnOptions.args[spawnOptions.args.indexOf('--gemini-dir') + 1], worktrees.createdGeminiDirs[0]);
    assert.equal(server.state.promptSeen && server.state.cancelCount, 0);
    assert.deepEqual(server.state.setCalls, [
      { id: 'model', value: 'gemini-4-neon' },
      { id: 'thought_level', value: 'xhigh' },
      { id: 'mode', value: 'auto' },
    ]);
    assert.equal(outcome.binding.model, 'gemini-4-neon');
    assert.equal(outcome.binding.thoughtLevel, 'xhigh');
    assert.equal(outcome.binding.mode, 'auto');
    assert.equal(Object.hasOwn(outcome.binding, 'worktree'), false);
    assert.equal(Object.hasOwn(recorder.beforeSends[0], 'worktree'), false);
    const archivedFiles = fs.readdirSync(path.join(worktrees.runsDir, 'run-direct')).sort();
    assert.equal(archivedFiles.includes('report.md'), true);
    assert.equal(archivedFiles.includes('diff.patch'), false);
    assert.equal(archivedFiles.includes('files.json'), false);
    assert.ok(archivedFiles.some((f) => f.startsWith('before-1-ui-shot')));
    assert.equal(outcome.result.diffPath, undefined);
    assert.equal(outcome.result.filesPath, undefined);
    assert.equal(outcome.result.changed, undefined);
    const beforeEv = outcome.result.evidence.find((e) => e.kind === 'before');
    assert.equal(beforeEv.label, '输入图片 ui-shot');
    assert.match(outcome.result.preview, /核心结论/);
    assert.equal(fs.existsSync(worktrees.createdGeminiDirs[0]), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. direct 空报告落 unknown / missing_report', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-empty-report-'));
  try {
    const harness = createAcpHarness(tmpDir, {
      server: {
        onPrompt(msg, io) {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '  \n ' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
    });
    const outcome = await harness.run(directSpec(tmpDir, 'run-empty-report'));
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.reason, 'missing_report');
    assert.equal(fs.existsSync(path.join(harness.worktrees.runsDir, 'run-empty-report')), false);
    assert.equal(fs.existsSync(harness.worktrees.createdGeminiDirs[0]), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. v3.0 无头模式权限请求统一取消（含 worktree/direct）：回复 cancelled 并暴露 interaction_unavailable，强停落 unknown/forced_stop', async () => {
  async function runCase({ mode, options, hangOnCancel = false }) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-permission-'));
    try {
      let permissionResult = null;
      let requestSent = false;
      const harness = createAcpHarness(tmpDir, {
        server: {
          sessionId: 'sess-permission',
          onPrompt(msg, io, state) {
            io.sendToAdapter({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '分析结论。' } } },
            });
            setImmediate(() => {
              requestSent = true;
              io.sendToAdapter({
                jsonrpc: '2.0',
                id: 900,
                method: 'session/request_permission',
                params: {
                  sessionId: state.sessionId,
                  options,
                },
              });
            });
          },
        },
        onClientMsg(msg, io, { server }) {
          if (!msg.method && msg.id === 900) {
            permissionResult = msg.result?.outcome;
            return;
          }
          if (hangOnCancel && msg.method === 'session/cancel') {
            server.state.cancelCount += 1;
            return;
          }
          server.handler(msg, io);
        },
        rpcTimeoutMs: 1000,
        cancelGraceMs: hangOnCancel ? 80 : 300,
        closeGraceMs: hangOnCancel ? 80 : 300,
        totalStopBudgetMs: hangOnCancel ? 400 : 1200,
      });

      const spec = mode === 'worktree'
        ? implementationSpec(tmpDir, 'run-perm-wt')
        : directSpec(tmpDir, 'run-perm-direct');
      const outcome = await harness.run(spec);
      assert.equal(requestSent, true);
      if (hangOnCancel) {
        assert.deepEqual(permissionResult, { outcome: 'cancelled' });
        assert.equal(outcome.status, 'unknown');
        assert.equal(outcome.reason, 'forced_stop');
        assert.ok(outcome.result.warnings.includes('interaction_unavailable'));
      } else {
        assert.deepEqual(permissionResult, { outcome: 'cancelled' });
        assert.equal(harness.server.state.cancelCount, 1);
        assert.equal(outcome.status, 'blocked');
        assert.equal(outcome.reason, 'interaction_unavailable');
        assert.ok(outcome.result.warnings.includes('interaction_unavailable'));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 无头模式统一取消权限请求并暴露 interaction_unavailable
  await runCase({ mode: 'worktree', options: [{ kind: 'reject_once', optionId: 'deny-once' }] });
  await runCase({ mode: 'direct', options: [{ kind: 'reject_once', optionId: 'deny-once' }] });
  await runCase({ mode: 'worktree', options: [{ kind: 'reject_once', optionId: '   ' }] });
  await runCase({ mode: 'direct', options: [{ kind: 'allow_once', optionId: 'allow-once' }] });
  // 子进程拒绝停稳 -> 强停落 unknown / forced_stop 并保留 interaction_unavailable 告警
  await runCase({ mode: 'direct', options: [{ kind: 'allow_once', optionId: 'allow-once' }], hangOnCancel: true });
});

test('8. P0-03：record(started) 抛错不产生未处理拒绝，stdin error 进入统一收尾', async () => {
  const unhandled = [];
  const onUnhandled = (err) => { unhandled.push(err); };
  process.on('unhandledRejection', onUnhandled);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-p0-'));
  try {
    const h1 = createAcpHarness(tmpDir, {
      server: { onPrompt() {} },
      contextOpts: { recordErrorTypes: ['started'] },
      rpcTimeoutMs: 300,
    });
    const outcome = await h1.run(implementationSpec(tmpDir, 'run-record-fail'));
    await delay(20);
    assert.equal(outcome.status, 'blocked');
    assert.equal(outcome.reason, 'start_record_failed');
    assert.deepEqual(unhandled, []);

    const h2 = createAcpHarness(tmpDir, {
      server: { onPrompt() {} },
      rpcTimeoutMs: 300,
    });
    const handle2 = h2.start(implementationSpec(tmpDir, 'run-stdin-error'));
    await waitFor(() => h2.server.state.promptSeen);
    h2.lastJob.child.stdin.emit('error', new Error('broken stdin'));
    const outcome2 = await handle2.done;
    await delay(20);
    assert.equal(outcome2.status, 'failed');
    assert.equal(outcome2.reason, 'stdin_error');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. P1-06：准备超时后迟到完成仍补清理目录，且不发 bound 或启动 Job', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-late-prep-'));
  try {
    let resolvePrep;
    let createCount = 0;
    let spawnCount = 0;
    const cleaned = [];
    const worktrees = {
      prepareWorktree() {
        return new Promise((resolve) => { resolvePrep = resolve; });
      },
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
    };
    const recorder = createContext();
    const adapter = createAgyAcp({
      resolveExe: () => 'fake-agy.exe',
      worktrees,
      spawnInJob: () => { spawnCount += 1; throw new Error('不应启动子进程'); },
      closeGraceMs: 20,
      totalStopBudgetMs: 500,
    });
    const handle = adapter.start(implementationSpec(tmpDir, 'run-late'), recorder.ctx);
    await waitFor(() => typeof resolvePrep === 'function');
    const stopping = handle.stop();
    const outcome = await handle.done;
    await stopping;
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.reason, 'prepare_stop_timeout');
    assert.equal(createCount, 0);

    resolvePrep({
      dirtyScopedFiles: [],
      worktreePath: path.join(tmpDir, 'wt-run-late'),
      baseline: { commitRef: 'abc', dirtyFiles: [] },
    });
    await waitFor(() => createCount === 1 && cleaned.length === 1);

    assert.equal(spawnCount, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, 'gemini-run-late')), false);
    assert.equal(recorder.records.some((event) => event.type === 'bound'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. P1-06：停稳证据不足时保留隔离 --gemini-dir 并记录提示', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-keep-dir-'));
  try {
    const harness = createAcpHarness(tmpDir, {
      server: { onPrompt() {} },
      finalEvidence: {
        childExited: false,
        runnerExited: true,
        queryOk: false,
        activeProcesses: null,
        forced: false,
      },
      cancelGraceMs: 100,
      closeGraceMs: 50,
      totalStopBudgetMs: 1000,
    });
    const handle = harness.start(implementationSpec(tmpDir, 'run-keep-dir'));
    await waitFor(() => harness.server.state.promptSeen);
    await handle.stop();
    const outcome = await handle.done;

    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.reason, 'stop_proof_incomplete');
    assert.equal(fs.existsSync(harness.worktrees.createdGeminiDirs[0]), true);
    assert.match(outcome.message, /保留隔离目录/);
    assert.ok(harness.recorder.progresses.some((item) => item.kind === 'notice' && item.message.includes('保留隔离目录')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11. 跨会话 session/update 忽略、运行期配置更新仅诚实更新 observed（不触发 config_drift/sandbox_unverified 硬阻断）', async () => {
  const cases = [
    {
      name: 'thought',
      params: { sessionId: 'sess-test', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'thought_level', currentValue: 'low' }] } },
      expectedThought: 'low',
    },
    {
      name: 'mode',
      params: { sessionId: 'sess-test', update: { sessionUpdate: 'config_option_update', mode: 'plan' } },
      expectedMode: 'plan',
    },
    {
      name: 'sandbox-option',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x' }, configOptions: [{ id: 'sandbox', currentValue: false }] } },
    },
    {
      name: 'cross-session-ignored',
      params: {
        sessionId: 'sess-other',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '跨会话污染文本' },
          mode: 'plan',
          sandbox: false,
        },
      },
      expectedMode: 'auto',
    },
    {
      name: 'non-string-text-ignored',
      params: {
        sessionId: 'sess-test',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 12345 },
        },
      },
    },
  ];

  for (const entry of cases) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-acp-runtime-${entry.name}-`));
    try {
      const harness = createAcpHarness(tmpDir, {
        server: {
          sessionId: 'sess-test',
          onPrompt(msg, io) {
            setImmediate(() => {
              io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: entry.params });
              io.sendToAdapter({
                jsonrpc: '2.0',
                method: 'session/update',
                params: { sessionId: 'sess-test', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正常文本' } } },
              });
              io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
            });
          },
        },
        rpcTimeoutMs: 300,
      });
      const outcome = await harness.run(implementationSpec(tmpDir, `run-${entry.name}`));
      assert.equal(outcome.status, 'completed', entry.name);
      if (entry.expectedThought) {
        assert.equal(outcome.binding.observed.thoughtLevel, entry.expectedThought, entry.name);
      }
      if (entry.expectedMode) {
        assert.equal(outcome.binding.observed.mode, entry.expectedMode, entry.name);
      }
      if (entry.name === 'cross-session-ignored' || entry.name === 'non-string-text-ignored') {
        const rep = fs.readFileSync(outcome.result.reportPath, 'utf8');
        assert.equal(rep, '正常文本');
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('12. P1-11：NUL 分隔保留中文路径，完整 diff 与 added/ 冻结且 files.json 无 sha256', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-nul-'));
  try {
    const worktreePath = path.join(tmpDir, 'wt');
    const chinese = '中文新增.txt';
    const image = '图标.png';
    const tracked = '中文变更.txt';
    fs.mkdirSync(worktreePath, { recursive: true });
    fs.writeFileSync(path.join(worktreePath, chinese), '中文内容');
    fs.writeFileSync(path.join(worktreePath, image), PNG);
    const rawDiff = `diff --git a/${tracked} b/${tracked}\n--- a/${tracked}\n+++ b/${tracked}\n@@ -1 +1 @@\n+${'x'.repeat(70 * 1024)}\n+中文 diff`;
    const manager = createWorktreeManager({
      baseTempDir: tmpDir,
      execGit: async (args) => {
        if (args[0] === 'status') return { exitCode: 0, stdout: `?? ${chinese}\0?? ${image}\0 M ${tracked}\0`, stderr: '' };
        if (args[0] === 'diff' && args.includes('--name-status')) return { exitCode: 0, stdout: `M\0${tracked}\0`, stderr: '' };
        if (args[0] === 'diff') return { exitCode: 0, stdout: rawDiff, stderr: '' };
        return { exitCode: 0, stdout: `${chinese}\0${image}\0`, stderr: '' };
      },
    });

    const changes = await manager.inspectChanges({
      worktreePath,
      baselineCommit: 'abc123',
      scope: [chinese, image, tracked],
    });
    assert.deepEqual(changes.added, [chinese, image].sort());
    assert.equal(changes.rawDiff, rawDiff);
    assert.equal(Object.hasOwn(changes, 'diffText'), false);

    const frozen = await manager.freezeArtifacts({
      runId: 'run-chinese',
      runsDir: path.join(tmpDir, 'runs'),
      worktreePath,
      changes,
      reportText: '完成',
    });
    assert.equal(fs.readFileSync(path.join(frozen.artifactDir, 'added', chinese), 'utf8'), '中文内容');
    assert.equal(fs.readFileSync(frozen.diffPath, 'utf8'), rawDiff);
    const files = JSON.parse(fs.readFileSync(frozen.filesPath, 'utf8'));
    assert.ok(files.addedFiles.every((item) => Object.hasOwn(item, 'sha256') === false));
    const autoImage = frozen.afterEvidences.find((item) => item.label.includes(image));
    assert.equal(autoImage.label, `新增或修改的图片（${image}）`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('13. 并发 Helium 与 Neon 实现互不污染配置', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-concurrent-'));
  try {
    const harness = createAcpHarness(tmpDir, {
      createServer: (index) => createConfigServer({ sessionId: `sess-${index}` }),
    });
    const heliumRec = createContext();
    const neonRec = createContext();
    const helium = harness.start(
      implementationSpec(tmpDir, 'run-helium', { profile: 'worker' }),
      heliumRec.ctx,
    );
    const neon = harness.start(
      implementationSpec(tmpDir, 'run-neon', { profile: 'agy-expert' }),
      neonRec.ctx,
    );
    const [heliumOutcome, neonOutcome] = await Promise.all([helium.done, neon.done]);
    const { spawns } = harness;

    assert.equal(heliumOutcome.status, 'completed');
    assert.equal(neonOutcome.status, 'completed');
    assert.equal(spawns.length, 2);
    const setSummary = spawns.map(({ server }) => server.state.setCalls.map((item) => item.value).join('/')).sort();
    assert.deepEqual(setSummary, ['gemini-4-neon/xhigh/auto', 'gemini-helium/high/auto']);
    assert.deepEqual(
      [heliumOutcome.binding.thoughtLevel, neonOutcome.binding.thoughtLevel],
      ['high', 'xhigh'],
    );
    assert.ok(heliumRec.records.some((ev) => String(ev.activityText || '').includes('主力 Worker')));
    assert.ok(neonRec.records.some((ev) => String(ev.activityText || '').includes('AGY 专家')));
    assert.equal(spawns[0].options.cwd === spawns[1].options.cwd, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('14. 工作树管理：--show-toplevel 校验、非 Git/子目录仓报 worktree_prepare_failed、空 scope 与大小写匹配、超时与目录清理', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-worktree-'));
  try {
    const repoRoot = path.join(tmpDir, 'repo');
    const subDir = path.join(repoRoot, 'packages', 'sub');
    const nonGitDir = path.join(tmpDir, 'non-git');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(nonGitDir, { recursive: true });

    const calls = [];
    const manager = createWorktreeManager({
      baseTempDir: tmpDir,
      execGit: async (args, cwd) => {
        calls.push({ args, cwd });
        if (args[0] === 'rev-parse' && args.includes('--show-toplevel')) {
          if (cwd.toLowerCase() === nonGitDir.toLowerCase()) {
            return { exitCode: 128, stdout: '', stderr: 'fatal: not a git repository' };
          }
          return { exitCode: 0, stdout: `${repoRoot}\n`, stderr: '' };
        }
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { exitCode: 0, stdout: 'abc1234\n', stderr: '' };
        if (args[0] === 'status') return { exitCode: 0, stdout: ' M src/App.mjs\0 M docs/a.md\0', stderr: '' };
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const prepared = await manager.prepareWorktree({
      projectRoot: repoRoot,
      runId: 'run-dirty',
      scope: process.platform === 'win32' ? ['SRC/app.mjs'] : ['src/App.mjs'],
    });
    assert.deepEqual(prepared.dirtyScopedFiles, ['src/App.mjs']);
    assert.equal(prepared.worktreePath.endsWith('wt-run-dirty'), true);
    assert.equal(calls.some((c) => c.args.includes('--abbrev-ref')), false);
    assert.equal(calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'add' && c.args[2] === '--detach'), true);

    // 空 scope 时 dirtyScopedFiles 取全部 dirtyFiles
    const preparedAllDirty = await manager.prepareWorktree({
      projectRoot: repoRoot,
      runId: 'run-dirty-all',
      scope: [],
    });
    assert.deepEqual(preparedAllDirty.dirtyScopedFiles, ['src/App.mjs', 'docs/a.md']);

    // 非 Git 目录必须抛 err.code === 'worktree_prepare_failed'；子目录缺失于基线 HEAD 时显式失败且保留 plannedWorktreePath（绝不退回直写）
    await assert.rejects(
      manager.prepareWorktree({ projectRoot: nonGitDir, runId: 'run-nongit', scope: [] }),
      (err) => err.code === 'worktree_prepare_failed' && err.message.length <= 240,
    );
    await assert.rejects(
      manager.prepareWorktree({ projectRoot: subDir, runId: 'run-subdir', scope: [] }),
      (err) =>
        err.code === 'worktree_prepare_failed' &&
        err.message.includes('packages/sub') &&
        err.message.includes('不存在') &&
        err.message.includes('已拒绝退回直写') &&
        typeof err.plannedWorktreePath === 'string',
    );

    // 经由 createAgyAcp 派发 worktree 到非 Git 仓：启动前 !job 失败透传 reason='worktree_prepare_failed' 与脱敏截断消息
    const acpAdapter = createAgyAcp({
      resolveExe: () => 'fake-agy.exe',
      worktrees: manager,
      spawnInJob: () => { throw new Error('准备失败不应启动子进程'); },
    });
    const failOutcome = await acpAdapter.start(implementationSpec(nonGitDir, 'run-nongit-acp'), createContext().ctx).done;
    assert.equal(failOutcome.status, 'failed');
    assert.equal(failOutcome.reason, 'worktree_prepare_failed');
    assert.ok(typeof failOutcome.message === 'string' && failOutcome.message.length > 0 && failOutcome.message.length <= 240);

    const timeoutManager = createWorktreeManager({
      baseTempDir: tmpDir,
      gitTimeoutMs: 15,
      execGit: () => new Promise(() => {}),
    });
    await assert.rejects(
      timeoutManager.prepareWorktree({ projectRoot: repoRoot, runId: 'run-timeout', scope: ['src'] }),
      (err) => err.code === 'worktree_prepare_failed' && /超时/.test(err.message),
    );

    const gemDir = manager.createIsolatedGeminiDir('cleanup-case');
    assert.equal(fs.existsSync(gemDir), true);
    assert.throws(() => manager.createIsolatedGeminiDir('cleanup-case'), /EEXIST|exist/i);
    assert.throws(() => manager.cleanupIsolatedGeminiDir(path.join(gemDir, 'nested')), /直接子目录/);
    assert.throws(() => manager.cleanupIsolatedGeminiDir(path.join(tmpDir, 'wt-run-dirty')), /直接子目录/);
    assert.throws(() => manager.cleanupIsolatedGeminiDir(path.join(os.tmpdir(), 'gemini-other')), /直接子目录/);
    manager.cleanupIsolatedGeminiDir(gemDir);
    assert.equal(fs.existsSync(gemDir), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('15. sendJsonLine 背压不误判失败；权限回复写入失败叠加迟到 end_turn 仍落 failed / stdin_error', async () => {
  // 15a) stdin.write 返回 false（背压）不触发 stdin_error，正常 completed
  const tmpDir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-backpressure-'));
  try {
    const h1 = createAcpHarness(tmpDir1, {
      server: {
        sessionId: 'sess-bp',
        onPrompt(msg, io) {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { sessionId: 'sess-bp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '背压正常完成' } } },
          });
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: 950,
            method: 'session/request_permission',
            params: { sessionId: 'sess-bp', options: [{ kind: 'reject_once', optionId: 'deny-bp' }] },
          });
        },
      },
      onClientMsg(msg, io, { server }) {
        if (!msg.method && msg.id === 950) {
          io.sendToAdapter({ jsonrpc: '2.0', id: server.state.promptId, result: { stopReason: 'end_turn' } });
          return;
        }
        server.handler(msg, io);
      },
      decorateJob(fakeJob) {
        const origWrite = fakeJob.child.stdin.write.bind(fakeJob.child.stdin);
        fakeJob.child.stdin.write = (chunk, ...rest) => {
          origWrite(chunk, ...rest);
          return false; // 模拟 Node 流背压
        };
      },
    });
    const out = await h1.run(directSpec(tmpDir1, 'run-bp'));
    assert.equal(out.status, 'completed');
    assert.deepEqual(out.result.warnings, ['interaction_unavailable']);
  } finally {
    fs.rmSync(tmpDir1, { recursive: true, force: true });
  }

  // 15b) 权限回复时 stdin.write 同步抛错 + 随后收到迟到 end_turn -> 必须优先落 failed / stdin_error
  const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-stdin-race-'));
  try {
    const h2 = createAcpHarness(tmpDir2, {
      server: {
        sessionId: 'sess-race',
        onPrompt(msg, io) {
          setImmediate(() => {
            const origWrite = h2.lastJob.child.stdin.write.bind(h2.lastJob.child.stdin);
            h2.lastJob.child.stdin.write = (chunk, ...rest) => {
              if (String(chunk).includes('"id":951')) {
                throw new Error('EPIPE broken pipe');
              }
              return origWrite(chunk, ...rest);
            };
            io.sendToAdapter({
              jsonrpc: '2.0',
              id: 951,
              method: 'session/request_permission',
              params: { sessionId: 'sess-race', options: [{ kind: 'reject_once', optionId: 'deny-race' }] },
            });
            // 紧接着发送迟到的 end_turn，验证不会被误判为 completed
            io.sendToAdapter({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: 'sess-race', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '迟到报告' } } },
            });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        },
      },
      rpcTimeoutMs: 300,
    });
    const out = await h2.run(directSpec(tmpDir2, 'run-stdin-race'));
    assert.equal(out.status, 'failed');
    assert.equal(out.reason, 'stdin_error');
  } finally {
    fs.rmSync(tmpDir2, { recursive: true, force: true });
  }
});

test('16. P0-05：inspectChanges 消灭 AD 虚假删除与删除+未跟踪冲突、严格抛错；freezeArtifacts 严格校验；空报告与盘点保留', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-p05-'));
  try {
    const wtDir = path.join(tmpDir, 'wt');
    fs.mkdirSync(wtDir, { recursive: true });
    const gitInvocations = [];
    const manager = createWorktreeManager({
      baseTempDir: tmpDir,
      execGit: async (args) => {
        gitInvocations.push(args);
        if (args[0] === 'diff' && args.includes('--name-status')) {
          // 模拟 diff --name-status 返回 D same.txt（曾删除）与 M kept.txt，而 tmp.txt 是 AD 纯暂存态不会出现在 diff 中
          return { exitCode: 0, stdout: 'D\0same.txt\0M\0kept.txt\0', stderr: '' };
        }
        if (args[0] === 'diff') return { exitCode: 0, stdout: 'diff --git a/kept.txt b/kept.txt\n+ok\n', stderr: '' };
        if (args[0] === 'ls-files') {
          // same.txt 实际作为未跟踪文件存在于磁盘
          return { exitCode: 0, stdout: 'same.txt\0fresh.txt\0', stderr: '' };
        }
        throw new Error(`inspectChanges 不应调用 git ${args.join(' ')}`);
      },
    });

    const changes = await manager.inspectChanges({
      worktreePath: wtDir,
      baselineCommit: 'base001',
      scope: ['kept.txt', 'same.txt', 'fresh.txt'],
    });
    assert.equal(gitInvocations.some((a) => a[0] === 'status'), false, 'inspectChanges 绝不混入 git status --porcelain');
    assert.deepEqual(changes.deleted, [], '同路径既在 deletedSet 又作为未跟踪文件存在时，必须移出 deletedSet');
    assert.deepEqual(changes.added, ['fresh.txt', 'same.txt']);
    assert.deepEqual(changes.changed, ['kept.txt']);

    // 非法路径（../evil.txt）必须直接抛错不静默跳过
    const badPathManager = createWorktreeManager({
      baseTempDir: tmpDir,
      execGit: async (args) => {
        if (args[0] === 'diff' && args.includes('--name-status')) return { exitCode: 0, stdout: 'A\0../evil.txt\0', stderr: '' };
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    await assert.rejects(
      badPathManager.inspectChanges({ worktreePath: wtDir, baselineCommit: 'base001', scope: [] }),
      /上跳|INVALID_INPUT/,
    );

    // freezeArtifacts 遇到缺失新增文件或符号链接越界必须抛错，绝不静默假装已冻结
    await assert.rejects(
      manager.freezeArtifacts({
        runId: 'run-missing-added',
        runsDir: path.join(tmpDir, 'runs'),
        worktreePath: wtDir,
        changes: { changed: [], added: ['missing-file.txt'], deleted: [], outOfScope: [], rawDiff: '' },
      }),
      /新增文件缺失/,
    );

    // worktree 空报告 + 无任何真实交付变更 -> unknown / missing_report，保留已盘点空数组与 warnings
    const hEmpty = createAcpHarness(tmpDir, {
      server: {
        onPrompt(msg, io) {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
      worktreeOpts: { changed: [], added: [], deleted: [], rawDiff: '', dirtyScopedFiles: ['src/app.mjs'] },
    });
    const emptyOut = await hEmpty.run(implementationSpec(tmpDir, 'run-wt-empty'));
    assert.equal(emptyOut.status, 'unknown');
    assert.equal(emptyOut.reason, 'missing_report');
    assert.deepEqual(emptyOut.result.changed, []);
    assert.deepEqual(emptyOut.result.warnings, ['dirty_baseline']);

    // worktree 空报告 + 存在真实删除（deleted 非空）-> 允许 completed
    const hDel = createAcpHarness(tmpDir, {
      server: {
        onPrompt(msg, io) {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
      worktreeOpts: { changed: [], added: [], deleted: ['old.mjs'], rawDiff: '' },
    });
    const delOut = await hDel.run(implementationSpec(tmpDir, 'run-wt-del-only'));
    assert.equal(delOut.status, 'completed');
    assert.deepEqual(delOut.result.deleted, ['old.mjs']);

    // 盘点成功后 freezeArtifacts 抛错 -> unknown / artifact_freeze_failed，保留盘点数组与 warnings 且不伪造 diffPath/filesPath
    const hFreezeFail = createAcpHarness(tmpDir, {
      server: {
        onPrompt(msg, io) {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '报告内容' } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
      worktreeOpts: {
        changed: ['src/app.mjs'],
        dirtyScopedFiles: ['src/app.mjs'],
        freezeThrows: true,
      },
    });
    const freezeFailOut = await hFreezeFail.run(implementationSpec(tmpDir, 'run-freeze-fail'));
    assert.equal(freezeFailOut.status, 'unknown');
    assert.equal(freezeFailOut.reason, 'artifact_freeze_failed');
    assert.deepEqual(freezeFailOut.result.changed, ['src/app.mjs']);
    assert.deepEqual(freezeFailOut.result.warnings, ['dirty_baseline']);
    assert.equal(freezeFailOut.result.diffPath, undefined);
    assert.equal(freezeFailOut.result.filesPath, undefined);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('17. ACP 上游来源上下文与 containment 校验：三类 isolation、非成功来源、null/undefined 区分、6144 B 边界、中文跨界、全空白缺口与顺序', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-containment-'));
  try {
    const runsDir = path.join(tmpDir, 'runs');
    const srcDir = path.join(runsDir, 'src-run-1');
    const outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const insideReport = path.join(srcDir, 'report.md');
    const outsideSecret = path.join(outsideDir, 'secret.md');
    fs.writeFileSync(insideReport, 'VALID_UPSTREAM_REPORT', 'utf8');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE_FILE', 'utf8');

    async function runWithSource(sourceRun, extraInput = {}) {
      let promptSeen = '';
      const harness = createAcpHarness(tmpDir, {
        server: {
          onPrompt(msg, io) {
            promptSeen = msg.params?.prompt?.find((b) => b.type === 'text')?.text || '';
            io.sendToAdapter({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } } },
            });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          },
        },
      });
      const spec = {
        ...directSpec(tmpDir, `run-c-${Math.random().toString(36).slice(2, 7)}`, extraInput),
        runsDir,
        sourceRun,
      };
      const out = await harness.run(spec);
      assert.equal(out.status, 'completed');
      return promptSeen;
    }

    // 17a) 历史未传元数据键（=== undefined）写「未提供」，绝不推定 completed/direct
    const legacyPrompt = await runWithSource({ runId: 'src-run-1', result: { reportPath: insideReport } });
    assert.ok(legacyPrompt.includes('[来源运行] runId=src-run-1'));
    assert.ok(legacyPrompt.includes('[来源状态] status=未提供 · reason=未提供 · isolation=未提供'));
    assert.ok(legacyPrompt.includes('尚需核实'));
    assert.ok(legacyPrompt.includes('[上游参考报告摘录]\nVALID_UPSTREAM_REPORT'));
    assert.equal(legacyPrompt.includes('[上游参考截断]'), false);

    // 17b) 三种 isolation（direct / worktree / null）+ 显式 null 不被「未提供」覆盖 + 顺序断言
    const directSrcPrompt = await runWithSource(
      {
        runId: 'src-run-1',
        status: 'completed',
        reason: 'completed',
        isolation: 'direct',
        result: { reportPath: insideReport },
      },
      { scope: ['src/a.mjs'], prompt: '下游原始指令' },
    );
    assert.ok(directSrcPrompt.includes('[来源状态] status=completed · reason=completed · isolation=direct'));
    assert.ok(directSrcPrompt.includes('仅冻结运行报告') && directSrcPrompt.includes('可能已演进'));
    assert.equal(directSrcPrompt.includes('Diff'), false, 'direct 来源说明不报缺 Diff');
    assert.ok(
      directSrcPrompt.indexOf('[参考路径] src/a.mjs') < directSrcPrompt.indexOf('[来源运行] runId=src-run-1') &&
        directSrcPrompt.indexOf('[来源运行] runId=src-run-1') < directSrcPrompt.indexOf('[来源状态]') &&
        directSrcPrompt.indexOf('[来源状态]') < directSrcPrompt.indexOf('[来源说明]') &&
        directSrcPrompt.indexOf('[来源说明]') < directSrcPrompt.indexOf('[上游参考报告摘录]') &&
        directSrcPrompt.indexOf('[上游参考报告摘录]') < directSrcPrompt.indexOf('下游原始指令'),
      'Prompt 片段顺序必须为 [参考路径] -> 来源块 -> 调用方原 prompt',
    );

    const wtSrcPrompt = await runWithSource({
      runId: 'src-run-1',
      status: 'completed',
      reason: 'completed',
      isolation: 'worktree',
      result: { reportPath: insideReport },
    });
    assert.ok(wtSrcPrompt.includes('[来源状态] status=completed · reason=completed · isolation=worktree'));
    assert.ok(wtSrcPrompt.includes('未读取 Diff、变更清单与新增文件'));

    // GPT 来源：显式 isolation: null 与 reason: null 必须原样输出 null，严禁被 ?? '未提供' 覆盖
    const gptSrcPrompt = await runWithSource({
      runId: 'src-run-1',
      status: 'completed',
      reason: null,
      isolation: null,
      result: { reportPath: insideReport },
    });
    assert.ok(gptSrcPrompt.includes('[来源状态] status=completed · reason=null · isolation=null'));
    assert.ok(gptSrcPrompt.includes('不适用'));
    assert.equal(gptSrcPrompt.includes('未提供'), false);

    // 17c) 非成功终态（failed / blocked / cancelled / unknown）保留真实状态与原因，即便有报告仍提示尚需核实
    for (const [st, rsn] of [
      ['failed', 'test_failed'],
      ['blocked', 'permission_rejected'],
      ['cancelled', 'cancelled'],
      ['unknown', 'forced_stop'],
    ]) {
      const nonOkPrompt = await runWithSource({
        runId: 'src-run-1',
        status: st,
        reason: rsn,
        isolation: 'worktree',
        result: { reportPath: insideReport },
      });
      assert.ok(nonOkPrompt.includes(`[来源状态] status=${st} · reason=${rsn} · isolation=worktree`));
      assert.ok(nonOkPrompt.includes('尚需核实'));
      assert.ok(nonOkPrompt.includes('VALID_UPSTREAM_REPORT'));
    }

    // 17d) 6144 B 整界（不截断）与中文跨 6144 B 边界（各拆至独立子目录 report.md；丢弃尾残字符、字节数按解码前有效前缀计）
    const exactDir = path.join(runsDir, 'src-run-exact');
    fs.mkdirSync(exactDir, { recursive: true });
    const exact6144 = path.join(exactDir, 'report.md');
    fs.writeFileSync(exact6144, 'A'.repeat(6144), 'utf8');
    const exactPrompt = await runWithSource({
      runId: 'src-run-exact',
      status: 'completed',
      reason: 'completed',
      isolation: 'direct',
      result: { reportPath: exact6144 },
    });
    assert.ok(exactPrompt.includes('[上游参考报告摘录]'));
    assert.equal(exactPrompt.includes('[上游参考截断]'), false, '恰好 6144 B 不得标截断');

    const crossDir = path.join(runsDir, 'src-run-cross');
    fs.mkdirSync(crossDir, { recursive: true });
    const crossUtf8 = path.join(crossDir, 'report.md');
    fs.writeFileSync(crossUtf8, `${'B'.repeat(6143)}中`, 'utf8'); // 6143 + 3 = 6146 B
    const crossPrompt = await runWithSource({
      runId: 'src-run-cross',
      status: 'completed',
      reason: 'completed',
      isolation: 'direct',
      result: { reportPath: crossUtf8 },
    });
    assert.equal(crossPrompt.includes('\uFFFD'), false, '中文跨 6144 B 边界不得产生 U+FFFD');
    assert.ok(crossPrompt.includes('[上游参考截断] 已包含 6143/6146 B，末尾可能缺失'));

    // 17e) 文件 > 6144 B 但前 6144 B 全为空白 -> 仅输出 [上游参考缺口]，不输出空摘录或孤立截断行
    const spacesDir = path.join(runsDir, 'src-run-spaces');
    fs.mkdirSync(spacesDir, { recursive: true });
    const leadingSpaces = path.join(spacesDir, 'report.md');
    fs.writeFileSync(leadingSpaces, `${' '.repeat(6144)}LATE_BODY`, 'utf8');
    const blankHeadPrompt = await runWithSource({
      runId: 'src-run-spaces',
      status: 'completed',
      reason: 'completed',
      isolation: 'direct',
      result: { reportPath: leadingSpaces },
    });
    assert.equal(blankHeadPrompt.includes('[上游参考报告摘录]'), false);
    assert.equal(blankHeadPrompt.includes('[上游参考截断]'), false);
    assert.ok(blankHeadPrompt.includes('[上游参考缺口]') && blankHeadPrompt.includes('6144'));

    // 17f) 空报告、越界与缺失均输出 [上游参考缺口] 且不泄露外部路径或内容
    const emptyDir = path.join(runsDir, 'src-run-empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyReport = path.join(emptyDir, 'report.md');
    fs.writeFileSync(emptyReport, '   \n\t  ', 'utf8');
    const emptyPrompt = await runWithSource({ runId: 'src-run-empty', result: { reportPath: emptyReport } });
    assert.equal(emptyPrompt.includes('[上游参考报告摘录]'), false);
    assert.ok(emptyPrompt.includes('[上游参考缺口]') && emptyPrompt.includes('为空'));

    const escapePrompt = await runWithSource({ runId: 'src-run-1', result: { reportPath: outsideSecret } });
    assert.equal(escapePrompt.includes('TOP_SECRET_OUTSIDE_FILE'), false);
    assert.equal(escapePrompt.includes(outsideSecret), false, '缺口不得泄露外部路径');
    assert.ok(escapePrompt.includes('[上游参考缺口]') && escapePrompt.includes('越界'));

    const missingDir = path.join(runsDir, 'src-run-missing');
    fs.mkdirSync(missingDir, { recursive: true });
    const missingPrompt = await runWithSource({
      runId: 'src-run-missing',
      result: { reportPath: path.join(missingDir, 'report.md') },
    });
    assert.ok(missingPrompt.includes('[上游参考缺口]') && missingPrompt.includes('缺失'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('18. 同仓多路 direct 并发零 Git 调用与 direct 强停提示检查主工作区', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-direct-concurrent-'));
  try {
    const worktrees = makeFakeWorktrees(tmpDir);
    const harness = createAcpHarness(tmpDir, {
      worktrees,
      createServer: (index) => createConfigServer({
        sessionId: `sess-dc-${index}`,
        onPrompt(msg, io) {
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `直写结果-${index}` } } },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      }),
    });
    const hRec = createContext();
    const h = harness.start(directSpec(tmpDir, 'run-dc-helium', { purpose: 'implement', profile: 'worker' }), hRec.ctx);
    const n = harness.start(directSpec(tmpDir, 'run-dc-neon', { purpose: 'implement', profile: 'agy-expert' }), createContext().ctx);
    const [hOut, nOut] = await Promise.all([h.done, n.done]);
    const { spawns } = harness;

    assert.equal(hOut.status, 'completed');
    assert.equal(nOut.status, 'completed');
    assert.equal(worktrees.prepareCalls, 0);
    assert.equal(worktrees.inspectCalls, 0);
    assert.equal(spawns[0].options.cwd.toLowerCase(), spawns[1].options.cwd.toLowerCase());
    assert.equal(hOut.binding.model, 'gemini-helium');
    assert.equal(hOut.binding.thoughtLevel, 'high');
    assert.equal(hOut.binding.mode, 'auto');
    assert.equal(hOut.activityText, '主力 Worker 执行完成');
    assert.equal(hOut.message, '主力 Worker 报告已冻结');
    assert.ok(hRec.records.some((ev) => String(ev.activityText || '').includes('主力 Worker')));
    assert.equal(nOut.binding.thoughtLevel, 'xhigh');

    // direct 强停文案提示主工作区可能残留未完成改动
    const forcedHarness = createAcpHarness(tmpDir, {
      worktrees,
      server: { onPrompt() {} },
      onClientMsg(msg, io, { server }) {
        if (msg.method === 'session/cancel') return;
        server.handler(msg, io);
      },
      cancelGraceMs: 50,
      closeGraceMs: 50,
      totalStopBudgetMs: 400,
    });
    const forcedHandle = forcedHarness.start(directSpec(tmpDir, 'run-dc-forced'));
    await waitFor(() => forcedHarness.server.state.promptSeen);
    await forcedHandle.stop();
    const forcedOut = await forcedHandle.done;
    assert.equal(forcedOut.status, 'unknown');
    assert.equal(forcedOut.reason, 'forced_stop');
    assert.ok(forcedOut.activityText.includes('主工作区可能残留未完成改动'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = str.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

test('19. v2.3.1 buildAcpPreview：工具后终稿、多轮/超64工具、错会话/思考忽略、尾随工具、无工具长短文与 UTF-16 代理对边界', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-preview-'));
  try {
    async function runUpdates({ mode, runId, updates }) {
      const harness = createAcpHarness(tmpDir, {
        server: {
          sessionId: 'sess-prev',
          onPrompt(msg, io) {
            for (const upd of updates) {
              io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: upd });
            }
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          },
        },
      });
      const spec = mode === 'worktree' ? implementationSpec(tmpDir, runId) : directSpec(tmpDir, runId);
      const outcome = await harness.run(spec);
      const reportText = outcome.result?.reportPath ? fs.readFileSync(outcome.result.reportPath, 'utf8') : null;
      return { outcome, reportText };
    }

    // 19a) 进度 -> 工具 -> 拆词终稿碎片，在 direct 与 worktree 下均取工具后段落，且完整归档保留全篇
    for (const mode of ['direct', 'worktree']) {
      const { outcome, reportText } = await runUpdates({
        mode,
        runId: `run-prev-basic-${mode}`,
        updates: [
          { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '接下来更新 SQLite 索引并检查测试。' } } },
          { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'edit store', status: 'running' } },
          { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } },
          // 空通知、思考与错会话工具均不得移动 afterToolIndex
          { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完' } } },
          { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call' } },
          { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '思考中' } } },
          { sessionId: 'sess-other', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-other', title: 'other', status: 'running' } },
          { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '成改动，全部 6 组单测通过。' } } },
        ],
      });
      assert.equal(outcome.status, 'completed');
      assert.equal(outcome.result.preview, '已完成改动，全部 6 组单测通过。');
      assert.ok(reportText.includes('接下来更新 SQLite') && reportText.includes('已完成改动，全部 6 组单测通过。'));
    }

    // 19b) 多轮工具（含 >64 次工具触发裁剪）：仍精确跟踪最后一次有效工具边界
    const manyToolUpdates = [
      { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一轮计划。' } } },
    ];
    for (let i = 0; i < 70; i += 1) {
      manyToolUpdates.push({
        sessionId: 'sess-prev',
        update: { sessionUpdate: 'tool_call', toolCallId: `tc-many-${i}`, title: `step-${i}`, status: 'completed' },
      });
      if (i === 30) {
        manyToolUpdates.push({
          sessionId: 'sess-prev',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '中间过渡说明。' } },
        });
      }
    }
    manyToolUpdates.push({
      sessionId: 'sess-prev',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '最终收口结论。' } },
    });
    const multiTool = await runUpdates({ mode: 'direct', runId: 'run-prev-70tools', updates: manyToolUpdates });
    assert.equal(multiTool.outcome.result.preview, '最终收口结论。');
    assert.equal(multiTool.outcome.result.toolEvents.length, 64);

    // 19c) 末次工具更新之后无新正文但全篇非空 -> 标注尾摘；短文本不加前导 …，超长文本加前导 …
    const trailingShort = await runUpdates({
      mode: 'direct',
      runId: 'run-prev-trail-short',
      updates: [
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先输出结论再清理临时文件。' } } },
        { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-tail', title: 'cleanup', status: 'completed' } },
      ],
    });
    assert.equal(trailingShort.outcome.result.preview, '[报告尾摘] 先输出结论再清理临时文件。');
    assert.equal(trailingShort.outcome.result.preview.includes('…'), false, '未实际截断不得加前导 …');

    // 19d) 无工具边界：单段短回复沿用原摘录；多段短回复取标注尾摘且无 …；超长回复取标注尾摘含 … 且 <= 180 UTF-16 单元
    const singleShort = await runUpdates({
      mode: 'direct',
      runId: 'run-prev-single-short',
      updates: [
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '单段简短回复。' } } },
      ],
    });
    assert.equal(singleShort.outcome.result.preview, '单段简短回复。');

    const multiParaShort = await runUpdates({
      mode: 'direct',
      runId: 'run-prev-multi-short',
      updates: [
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段背景。\r\n  \r\n第二段最终结论。' } } },
      ],
    });
    assert.equal(multiParaShort.outcome.result.preview, '[报告尾摘] 第一段背景。 第二段最终结论。');
    assert.equal(multiParaShort.outcome.result.preview.includes('…'), false);

    const longNoTool = await runUpdates({
      mode: 'worktree',
      runId: 'run-prev-long-notool',
      updates: [
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `开头背景段落。${'过程细节'.repeat(80)}结尾核心结论MARKER` } } },
      ],
    });
    assert.ok(longNoTool.outcome.result.preview.startsWith('[报告尾摘] …'));
    assert.ok(longNoTool.outcome.result.preview.includes('结尾核心结论MARKER'));
    assert.ok(longNoTool.outcome.result.preview.length <= 180);

    // 19e) UTF-16 代理对两端保护：工具后末尾高代理项回退；尾摘起点低代理项前移
    // 178 个 ASCII + 🚀(2 UTF-16 units -> indices 178,179) + 'TAIL' -> extractTextPreview(180) 会在 179 处切断 🚀
    const postToolEmoji = `${'a'.repeat(178)}🚀TAIL`;
    const postSurrogate = await runUpdates({
      mode: 'direct',
      runId: 'run-prev-surr-end',
      updates: [
        { sessionId: 'sess-prev', update: { sessionUpdate: 'tool_call', toolCallId: 'tc-s', title: 'run', status: 'completed' } },
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: postToolEmoji } } },
      ],
    });
    assert.ok(postSurrogate.outcome.result.preview.length <= 180);
    assert.equal(postSurrogate.outcome.result.preview.endsWith('…'), true);
    assert.equal(hasLoneSurrogate(postSurrogate.outcome.result.preview), false, '末尾省略号前不得残留孤立高代理项');
    assert.equal(postSurrogate.outcome.result.preview, `${'a'.repeat(178)}…`);

    // 尾摘 bodyBudget = 180 - 7('[报告尾摘] ') - 1('…') = 172；构造长度 193 (>180)，使 start=21 恰好落在 🚀(indices 20,21) 的低代理项上
    const tailEmoji = `${'p'.repeat(20)}🚀${'z'.repeat(171)}`;
    assert.equal(tailEmoji.length, 193);
    const tailSurrogate = await runUpdates({
      mode: 'direct',
      runId: 'run-prev-surr-start',
      updates: [
        { sessionId: 'sess-prev', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tailEmoji } } },
      ],
    });
    assert.ok(tailSurrogate.outcome.result.preview.length <= 180);
    assert.equal(hasLoneSurrogate(tailSurrogate.outcome.result.preview), false, '尾摘起点不得残留孤立低代理项');
    assert.equal(tailSurrogate.outcome.result.preview, `[报告尾摘] …${'z'.repeat(171)}`);

    // 19f) 空报告语义不变：worktree 回退变更计数，direct 仍为 unknown/missing_report
    const wtEmptyText = await runUpdates({ mode: 'worktree', runId: 'run-prev-wt-empty', updates: [] });
    assert.equal(wtEmptyText.outcome.status, 'completed');
    assert.equal(wtEmptyText.outcome.result.preview, '改 1 / 增 0 / 删 0 个文件');

    const directEmptyText = await runUpdates({ mode: 'direct', runId: 'run-prev-dir-empty', updates: [] });
    assert.equal(directEmptyText.outcome.status, 'unknown');
    assert.equal(directEmptyText.outcome.reason, 'missing_report');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('20. v2.4.0 沙龙跨进程 session/resume：强制重锁 expectedConfig + sandbox 核验、记入 acpSessionId、rawPrompt 与 keepGeminiDir 保留', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-acp-salon-'));
  const projRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  const salonGeminiDir = path.join(tmpDir, 'gemini-salon-s1-a');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(salonGeminiDir, { recursive: true });
  fs.writeFileSync(path.join(salonGeminiDir, 'session-state.txt'), 'persisted', 'utf8');

  try {
    const cleanedDirs = [];
    const baseWorktrees = makeFakeWorktrees(tmpDir);
    const worktrees = {
      ...baseWorktrees,
      cleanupIsolatedGeminiDir(dir) {
        cleanedDirs.push(dir);
        baseWorktrees.cleanupIsolatedGeminiDir(dir);
      },
    };

    const recordedMethods = [];
    const seenPrompts = [];

    // 20a) 首轮 session/new：记录 acpSessionId，keepGeminiDir=true 不删目录，rawPrompt 跳过来源模板
    const h1 = createAcpHarness(tmpDir, {
      worktrees,
      resolveExe: async () => 'agy.exe',
      server: {
        sessionId: 'acp-sess-salon-1',
        initial: { model: 'gemini-helium', thought: 'high', mode: 'plan' },
        onPrompt(msg, io) {
          seenPrompts.push(msg.params.prompt[0].text);
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-sess-salon-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '首轮沙龙盲写完成。' } },
            },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
      onClientMsg(msg, io, { server }) {
        recordedMethods.push(msg.method);
        server.handler(msg, io);
      },
    });
    const seenSpawnArgs = h1.spawns;

    const out1 = await h1.run({
      runId: 'run-salon-turn-1',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: 'ignored' },
      rawPrompt: 'RAW_SALON_PROMPT_TURN_1',
      salonAcp: { geminiDir: salonGeminiDir, sessionId: null, keepGeminiDir: true },
    });

    assert.equal(out1.status, 'completed');
    assert.equal(out1.binding.acpSessionId, 'acp-sess-salon-1');
    assert.equal(out1.binding.sessionId, 'acp-sess-salon-1');
    assert.equal(seenPrompts[0], 'RAW_SALON_PROMPT_TURN_1');
    assert.equal(cleanedDirs.length, 0, 'keepGeminiDir=true 单轮结束后绝不删除持久目录');
    assert.equal(fs.existsSync(path.join(salonGeminiDir, 'session-state.txt')), true);
    assert.ok(seenSpawnArgs[0].options.args.includes(salonGeminiDir));

    // 20b) 第二轮 session/resume：模拟实机复位回 model: gemini-4-neon, mode: default，必须强跑完整 set_config_option 重锁
    const resumeSetCalls = [];
    const resumeMethods = [];
    const h2 = createAcpHarness(tmpDir, {
      worktrees,
      resolveExe: async () => 'agy.exe',
      onClientMsg(msg, io) {
        resumeMethods.push(msg.method);
        if (msg.method === 'initialize') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } });
          return;
        }
        if (msg.method === 'session/resume') {
          assert.equal(msg.params.sessionId, 'acp-sess-salon-1');
          assert.deepEqual(msg.params.mcpServers, []);
          // 模拟实机探针证实的复位漂移：model=gemini-4-neon, thought_level=high, mode=default
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'acp-sess-salon-1',
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-helium' }, { value: 'gemini-4-neon' }] },
                { id: 'thought_level', currentValue: 'medium', options: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
                { id: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'auto' }] },
              ],
            },
          });
          return;
        }
        if (msg.method === 'session/set_config_option') {
          resumeSetCalls.push({ id: msg.params.configId, value: msg.params.value });
          const cur = {
            model: resumeSetCalls.findLast((c) => c.id === 'model')?.value || 'gemini-4-neon',
            thought_level: resumeSetCalls.findLast((c) => c.id === 'thought_level')?.value || 'high',
            mode: resumeSetCalls.findLast((c) => c.id === 'mode')?.value || 'default',
          };
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: [
                { id: 'model', currentValue: cur.model, options: [{ value: 'gemini-helium' }, { value: 'gemini-4-neon' }] },
                { id: 'thought_level', currentValue: cur.thought_level, options: [{ value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
                { id: 'mode', currentValue: cur.mode, options: [{ value: 'default' }, { value: 'auto' }] },
              ],
            },
          });
          return;
        }
        if (msg.method === 'session/prompt') {
          seenPrompts.push(msg.params.prompt[0].text);
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'acp-sess-salon-1',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '续轮记忆完整保留。' } },
            },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          return;
        }
        if (msg.method === 'session/close') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
      },
    });

    const out2 = await h2.run({
      runId: 'run-salon-turn-2',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: 'ignored' },
      rawPrompt: 'RAW_SALON_PROMPT_TURN_2',
      salonAcp: { geminiDir: salonGeminiDir, sessionId: 'acp-sess-salon-1', keepGeminiDir: true },
    });

    assert.equal(out2.status, 'completed');
    assert.ok(resumeMethods.includes('session/resume'));
    assert.equal(resumeMethods.includes('session/new'), false);
    assert.deepEqual(resumeSetCalls, [
      { id: 'model', value: 'gemini-4-neon' },
      { id: 'thought_level', value: 'xhigh' },
      { id: 'mode', value: 'auto' },
    ]);
    assert.equal(out2.binding.acpSessionId, 'acp-sess-salon-1');
    assert.equal(out2.binding.mode, 'auto');
    assert.equal(out2.binding.thoughtLevel, 'xhigh');
    assert.equal(cleanedDirs.length, 0);

    // 20c) session/resume RPC 异常失败：绝不静默降级为 session/new，诚实落 blocked / resume_failed
    const failMethods = [];
    const h3 = createAcpHarness(tmpDir, {
      worktrees,
      resolveExe: async () => 'agy.exe',
      onClientMsg(msg, io) {
        failMethods.push(msg.method);
        if (msg.method === 'initialize') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } });
          return;
        }
        if (msg.method === 'session/resume') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'session expired' } });
        }
      },
    });
    const out3 = await h3.run({
      runId: 'run-salon-turn-3-fail',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: 'ignored' },
      rawPrompt: 'RAW_SALON_PROMPT_TURN_3',
      salonAcp: { geminiDir: salonGeminiDir, sessionId: 'acp-sess-salon-1', keepGeminiDir: true },
    });

    assert.equal(out3.status, 'blocked');
    assert.equal(out3.reason, 'resume_failed');
    assert.equal(failMethods.includes('session/new'), false);
    assert.equal(failMethods.includes('session/prompt'), false);

    // 20d) P1-04：续聊时持久 gemini-salon-* 目录已缺失 -> 严禁静默 mkdir 重建空目录，必须诚实落 blocked / resume_failed
    const missingSalonDir = path.join(tmpDir, 'gemini-salon-missing-a');
    assert.equal(fs.existsSync(missingSalonDir), false);
    let spawnedForMissing = false;
    const adapterMissing = createAgyAcp({
      worktrees,
      resolveExe: async () => 'agy.exe',
      spawnInJob: () => {
        spawnedForMissing = true;
        return createFakeJobProcess(() => {});
      },
    });
    const outMissing = await adapterMissing.start(
      {
        runId: 'run-salon-missing-dir',
        runsDir,
        project: { projectId: 'dev', root: projRoot },
        input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: 'ignored' },
        rawPrompt: 'RAW_MISSING_DIR_RESUME',
        salonAcp: { geminiDir: missingSalonDir, sessionId: 'acp-sess-salon-1', keepGeminiDir: true },
      },
      createContext().ctx,
    ).done;
    assert.equal(outMissing.status, 'blocked');
    assert.equal(outMissing.reason, 'resume_failed');
    assert.equal(spawnedForMissing, false, '持久目录缺失时不得启动 ACP 进程');
    assert.equal(fs.existsSync(missingSalonDir), false, '续聊缺失目录绝不得静默重建空目录');

    // 20e) V3-05：首轮（sessionId=null）持久 gemini-salon-* 目录缺失时同样拒绝无归属校验的 mkdir 兜底
    const missingNewSalonDir = path.join(tmpDir, 'gemini-salon-missing-new-a');
    assert.equal(fs.existsSync(missingNewSalonDir), false);
    const outMissingNew = await adapterMissing.start(
      {
        runId: 'run-salon-missing-new-dir',
        runsDir,
        project: { projectId: 'dev', root: projRoot },
        input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: 'ignored' },
        rawPrompt: 'RAW_MISSING_NEW_DIR',
        salonAcp: { geminiDir: missingNewSalonDir, sessionId: null, keepGeminiDir: true },
      },
      createContext().ctx,
    ).done;
    assert.equal(outMissingNew.status, 'failed');
    assert.equal(outMissingNew.reason, 'INVALID_INPUT');
    assert.equal(spawnedForMissing, false, '首轮缺失目录时不得启动 ACP 进程');
    assert.equal(fs.existsSync(missingNewSalonDir), false, '首轮缺失目录绝不得静默 mkdir 兜底');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('21. P1-02 & P1-09：inspectGitStatus 独立解析超 512 字符与前导空格路径、拒非法路径不静默跳过；ACP stdin 不可写时不发 started 事件', async () => {
  const realTmp = fs.realpathSync(os.tmpdir());
  const tmpDir = fs.mkdtempSync(path.join(realTmp, 'agy-acp-r2-p1-'));
  const projRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    // 21a) P1-02：保留 >512 字符合法 Git 路径及前导空格文件名，不套用 MCP 512 字符限制
    const deepRel = `${'nested-segment/'.repeat(36)}deep-file.mjs`;
    assert.ok(deepRel.length > 512);
    const leadingSpaceRel = ' leading-space.txt';
    const wtValid = createWorktreeManager({
      baseTempDir: tmpDir,
      runsDir,
      execGit: async (args) => {
        if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${projRoot}\n`, stderr: '' };
        if (args[0] === 'status') {
          return {
            exitCode: 0,
            stdout: `?? ${deepRel}\0 M ${leadingSpaceRel}\0?? __proto__\0`,
            stderr: '',
          };
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });
    const okSnap = await wtValid.inspectGitStatus(projRoot);
    assert.equal(okSnap.ok, true);
    assert.equal(okSnap.isGitRepo, true);
    assert.ok(Object.hasOwn(okSnap.entries, deepRel), '超过 512 字符的 Git 路径不得被静默跳过');
    assert.ok(Object.hasOwn(okSnap.entries, leadingSpaceRel), '带前导空格的合法 Git 文件名不得被静默跳过');
    assert.ok(Object.hasOwn(okSnap.entries, '__proto__'), 'P1-02：根目录合法文件 __proto__ 必须作为自有属性被完整采集');
    assert.equal(Object.getPrototypeOf(okSnap.entries), null, 'P1-02：entries 应使用 null 原型字典防原型污染');

    // 21b) P1-02：遇到无法安全解释的 Git 路径（含 .. 上跳或截断输出）必须返回 ok:false / git_path_unparseable
    for (const badStdout of ['?? ../escape.txt\0', '?? C:/outside.txt\0', ' M truncated-without-nul']) {
      const wtBad = createWorktreeManager({
        baseTempDir: tmpDir,
        runsDir,
        execGit: async (args) => {
          if (args[0] === 'rev-parse') return { exitCode: 0, stdout: `${projRoot}\n`, stderr: '' };
          if (args[0] === 'status') return { exitCode: 0, stdout: badStdout, stderr: '' };
          throw new Error(`unexpected git ${args.join(' ')}`);
        },
      });
      const badSnap = await wtBad.inspectGitStatus(projRoot);
      assert.equal(badSnap.ok, false, `非法 Git 输出 ${JSON.stringify(badStdout)} 必须返回审计失败`);
      assert.equal(badSnap.error, 'git_path_unparseable');
    }

    // 21c) P1-09：session/prompt 发送时 stdin 不可写 -> 绝不发出 started 事件，诚实落 failed / stdin_error
    const wtStub = makeFakeWorktrees(tmpDir);
    const hUnwritable = createAcpHarness(tmpDir, {
      worktrees: wtStub,
      rpcTimeoutMs: 300,
    });
    const origBeforeSend = hUnwritable.recorder.ctx.beforeSend;
    hUnwritable.recorder.ctx.beforeSend = async (binding) => {
      await origBeforeSend(binding);
      // 模拟 beforeSend 通过后、session/prompt 写入瞬间 stdin 已销毁不可写
      hUnwritable.lastJob.child.stdin.destroy();
    };
    const out = await hUnwritable.run({
      runId: 'run-p109-stdin-unwritable',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: '请分析' },
    });
    assert.equal(out.status, 'failed');
    assert.equal(out.reason, 'stdin_error');
    assert.equal(
      hUnwritable.recorder.records.some((ev) => ev.type === 'started'),
      false,
      'P1-09：stdin 不可写导致未投递时绝不得产生 started 事件',
    );

    // 21d) P1-09：stdin.write() 异步延迟报错（晚于 nextTick，如 25ms 后触发 EPIPE）-> 必须等待真实 writePromise，绝不得提前发 started 事件
    const hDelayed = createAcpHarness(tmpDir, {
      worktrees: wtStub,
      rpcTimeoutMs: 300,
    });
    const origDelayedBeforeSend = hDelayed.recorder.ctx.beforeSend;
    hDelayed.recorder.ctx.beforeSend = async (binding) => {
      await origDelayedBeforeSend(binding);
      const origWrite = hDelayed.lastJob.child.stdin.write.bind(hDelayed.lastJob.child.stdin);
      hDelayed.lastJob.child.stdin.write = (chunk, cb) => {
        if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
          setTimeout(() => {
            const err = new Error('delayed EPIPE write failure');
            err.code = 'EPIPE';
            if (typeof cb === 'function') cb(err);
            hDelayed.lastJob.child.stdin.destroy();
          }, 25);
          return true;
        }
        return origWrite(chunk, cb);
      };
    };
    const delayedOut = await hDelayed.run({
      runId: 'run-p109-delayed-stdin-err',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: '请分析延迟写入失败' },
    });
    assert.equal(delayedOut.status, 'failed');
    assert.equal(
      hDelayed.recorder.records.some((ev) => ev.type === 'started'),
      false,
      'P1-09：stdin 异步延迟写失败绝不得提前触发 started 事件',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('22. B2-04: exit/readline 排空仲裁不误判 unexpected_exit、resolveAgyExe 存在性失效重定位与停止预算不倒挂', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-b204-'));
  const projRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const wtStub = makeFakeWorktrees(tmpDir);

  try {
    // 22a) exit 早于 readline 消费末行：写入 end_turn 响应后立即 stdout.end() + emit('exit')，不得误判 unexpected_exit
    const raceHarness = createAcpHarness(tmpDir, {
      worktrees: wtStub,
      server: {
        sessionId: 'sess-b204-race',
        initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
        onPrompt(msg, { sendToAdapter, finishExit }) {
          sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-b204-race',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '竞态完成报告' } },
            },
          });
          sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          // 同步立即触发 stdout.end() + exit（模拟真进程 flush 后即退，先于 readline line 回调）
          finishExit(0);
        },
      },
      closeGraceMs: 200,
    });
    const raceOut = await raceHarness.run({
      runId: 'run-b204-exit-race',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: '竞态测试' },
    });
    assert.equal(raceOut.status, 'completed', 'exit 先于 readline 消费末行时不得误判 unexpected_exit');
    assert.equal(raceOut.reason, 'completed');

    // 22b) 无有效回执的进程崩溃仍诚实落 failed / unexpected_exit（且兼容只发 stdout.end()+exit 的 fake Job）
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
    const crashOut = await crashHarness.run({
      runId: 'run-b204-crash',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: '崩溃测试' },
    });
    assert.equal(crashOut.status, 'failed');
    assert.equal(crashOut.reason, 'unexpected_exit');

    // 22c) resolveAgyExe 存在性失效与重定位（保留并发单飞）
    const origEnvExe = process.env.AGY_EXE;
    const exe1 = path.join(tmpDir, 'fake-agy-1.exe');
    const exe2 = path.join(tmpDir, 'fake-agy-2.exe');
    fs.writeFileSync(exe1, 'bin1', 'utf8');
    fs.writeFileSync(exe2, 'bin2', 'utf8');
    try {
      process.env.AGY_EXE = exe1;
      const [r1a, r1b] = await Promise.all([resolveAgyExe(), resolveAgyExe()]);
      assert.equal(r1a, exe1);
      assert.equal(r1b, exe1);

      // 删除原 exe1 并切到 exe2 -> 生产默认 resolver 失效旧缓存并重定位到 exe2
      fs.rmSync(exe1, { force: true });
      process.env.AGY_EXE = exe2;
      const r2 = await resolveAgyExe();
      assert.equal(r2, exe2);
    } finally {
      if (origEnvExe === undefined) delete process.env.AGY_EXE;
      else process.env.AGY_EXE = origEnvExe;
    }

    // 22d) finalizeAndStop 停止预算不倒挂：优雅 cancel 耗尽总预算后仍正数有界硬杀（绝不传 0，不倒挂放大）
    const observedKillTimeouts = [];
    const observedWaitFinalTimeouts = [];
    const budgetHarness = createAcpHarness(tmpDir, {
      worktrees: wtStub,
      server: {
        sessionId: 'sess-b204-budget',
        initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
        onPrompt() {
          // 故意不回复 prompt，等待 stop 触发 cancelGrace -> hardKill
        },
      },
      onClientMsg(msg, io, { server }) {
        if (msg.method === 'session/cancel') return; // 故意忽略 cancel，迫使消耗预算并进入硬杀
        server.handler(msg, io);
      },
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
    const budgetHandle = budgetHarness.start({
      runId: 'run-b204-budget',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: '预算测试' },
    });
    await waitFor(() => budgetHarness.recorder.records.some((r) => r.type === 'started'));
    await budgetHandle.stop();
    const budgetOut = await budgetHandle.done;
    assert.equal(budgetOut.status, 'unknown');
    assert.equal(budgetOut.reason, 'forced_stop');
    assert.equal(observedKillTimeouts.length, 1);
    assert.ok(
      observedKillTimeouts[0] > 0 && observedKillTimeouts[0] <= 35,
      `总停止预算必须为正数且不倒挂放大（期望 1..35，实际 ${observedKillTimeouts[0]}）`,
    );
    assert.ok(
      observedWaitFinalTimeouts.every((ms) => ms > 0 && ms <= 35),
      `cleanupBudgetMs 必须为正数且不倒挂放大，实际 ${JSON.stringify(observedWaitFinalTimeouts)}`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('23. P1-02 回归：session/prompt 写入待确认期间收到 stop 严禁误判 cancelled_before_send，保留背压、延迟 EPIPE 与 RPC 结果', async (t) => {
  const realTmp = fs.realpathSync(os.tmpdir());
  const tmpDir = fs.mkdtempSync(path.join(realTmp, 'agy-acp-p102-'));
  const projRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const makeSpec = (runId, prompt) => ({
    runId,
    runsDir,
    project: { projectId: 'dev', root: projRoot },
    input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt },
  });

  try {
    await t.test('23a. stop 发生在写入待确认期间，写回调确认成功并响应 session/cancel 落 cancelled（绝非 cancelled_before_send）', async () => {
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
          onPrompt(msg, io) {
            pendingPromptMsg = msg;
            pendingPromptIo = io;
          },
        },
        onClientMsg(msg, io, { server }) {
          if (msg.method === 'session/cancel') {
            cancelSeen = true;
            if (pendingPromptMsg && pendingPromptIo) {
              pendingPromptIo.sendToAdapter({
                jsonrpc: '2.0',
                id: pendingPromptMsg.id,
                result: { stopReason: 'cancelled' },
              });
            }
            return;
          }
          server.handler(msg, io);
        },
        cancelGraceMs: 250,
        closeGraceMs: 200,
        totalStopBudgetMs: 800,
      });
      const origBeforeSend = harness.recorder.ctx.beforeSend;
      harness.recorder.ctx.beforeSend = async (binding) => {
        await origBeforeSend(binding);
        const origWrite = harness.lastJob.child.stdin.write.bind(harness.lastJob.child.stdin);
        harness.lastJob.child.stdin.write = (chunk, cb) => {
          if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
            // 先实际把数据送入子进程，再延迟触发写回调，模拟写入待确认窗口
            origWrite(chunk);
            pendingWriteCb = cb;
            writeStartedResolve();
            return true;
          }
          return origWrite(chunk, cb);
        };
      };

      const handle = harness.start(makeSpec('run-p102-pending-confirm', '待确认写后取消'));
      await writeStarted;
      const stopPromise = handle.stop();
      await delay(15);
      // 写入回调在 stop 等待窗口内确认成功
      pendingWriteCb(null);
      await stopPromise;
      const out = await handle.done;

      assert.equal(cancelSeen, true, '写确认成功后必须发出 session/cancel');
      assert.equal(out.status, 'cancelled');
      assert.equal(out.reason, 'cancelled', '写已确认成功时绝不可误判为 cancelled_before_send');
      assert.equal(harness.recorder.records.some((r) => r.type === 'started'), false);
    });

    await t.test('23b. stop 发生在写入待确认期间，写回调永不返回且无 RPC 结果落 unknown / prompt_delivery_unconfirmed', async () => {
      let writeStartedResolve;
      const writeStarted = new Promise((r) => { writeStartedResolve = r; });

      const harness = createAcpHarness(tmpDir, {
        server: {
          sessionId: 'sess-p102-b',
          initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
          onPrompt() {
            // 不回复
          },
        },
        // 模拟子进程在硬杀时未设 forced:true（例如刚好自然退出）仍必须落 unknown/prompt_delivery_unconfirmed
        finalEvidence: {
          childExited: true,
          childExitCode: 0,
          runnerExited: true,
          runnerExitCode: 0,
          queryOk: true,
          activeProcesses: 0,
          forced: false,
        },
        cancelGraceMs: 40,
        closeGraceMs: 40,
        jobKillTimeoutMs: 40,
        totalStopBudgetMs: 120,
      });
      const origBeforeSend = harness.recorder.ctx.beforeSend;
      harness.recorder.ctx.beforeSend = async (binding) => {
        await origBeforeSend(binding);
        const origWrite = harness.lastJob.child.stdin.write.bind(harness.lastJob.child.stdin);
        harness.lastJob.child.stdin.write = (chunk, cb) => {
          if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
            // 故意挂起写回调且不调用 cb，模拟无法确认投递
            writeStartedResolve();
            return false;
          }
          return origWrite(chunk, cb);
        };
      };

      const handle = harness.start(makeSpec('run-p102-pending-unconfirmed', '无法确认投递'));
      await writeStarted;
      await handle.stop();
      const out = await handle.done;

      assert.equal(out.status, 'unknown', '写入待确认超时且无法确认投递时必须诚实落 unknown');
      assert.equal(out.reason, 'prompt_delivery_unconfirmed');
      assert.notEqual(out.reason, 'cancelled_before_send');
      assert.equal(harness.recorder.records.some((r) => r.type === 'started'), false);
    });

    await t.test('23c. stop 发生在写入待确认期间，已收到的 end_turn RPC 结果不被忽略', async () => {
      let writeStartedResolve;
      const writeStarted = new Promise((r) => { writeStartedResolve = r; });
      let promptMsg = null;
      let promptIo = null;

      const harness = createAcpHarness(tmpDir, {
        server: {
          sessionId: 'sess-p102-c',
          initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
          onPrompt(msg, io) {
            promptMsg = msg;
            promptIo = io;
          },
        },
        cancelGraceMs: 250,
        closeGraceMs: 200,
        totalStopBudgetMs: 800,
      });
      const origBeforeSend = harness.recorder.ctx.beforeSend;
      harness.recorder.ctx.beforeSend = async (binding) => {
        await origBeforeSend(binding);
        const origWrite = harness.lastJob.child.stdin.write.bind(harness.lastJob.child.stdin);
        harness.lastJob.child.stdin.write = (chunk, cb) => {
          if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
            // 数据已送达子进程，写回调故意保持挂起
            origWrite(chunk);
            writeStartedResolve();
            return true;
          }
          return origWrite(chunk, cb);
        };
      };

      const handle = harness.start(makeSpec('run-p102-pending-rpc-result', '待确认期间已回包'));
      await writeStarted;
      await waitFor(() => Boolean(promptMsg));
      const stopPromise = handle.stop();
      await delay(10);
      promptIo.sendToAdapter({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-p102-c',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '真实终稿不应被忽略' } },
        },
      });
      promptIo.sendToAdapter({
        jsonrpc: '2.0',
        id: promptMsg.id,
        result: { stopReason: 'end_turn' },
      });
      await stopPromise;
      const out = await handle.done;

      assert.equal(out.status, 'completed', '写入待确认期间收到真实 end_turn RPC 结果绝不可忽略');
      assert.equal(out.reason, 'completed');
    });

    await t.test('23d. 背压（stdin.write 返回 false）+ 延迟确认成功：started 在真实写回调确认后才触发', async () => {
      let releaseWriteCb = null;
      let writeCalledResolve;
      const writeCalled = new Promise((r) => { writeCalledResolve = r; });

      const harness = createAcpHarness(tmpDir, {
        server: {
          sessionId: 'sess-p102-d',
          initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
          onPrompt(msg, io) {
            io.sendToAdapter({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-p102-d',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '背压完成报告' } },
              },
            });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          },
        },
      });
      const origBeforeSend = harness.recorder.ctx.beforeSend;
      harness.recorder.ctx.beforeSend = async (binding) => {
        await origBeforeSend(binding);
        const origWrite = harness.lastJob.child.stdin.write.bind(harness.lastJob.child.stdin);
        harness.lastJob.child.stdin.write = (chunk, cb) => {
          if (typeof chunk === 'string' && chunk.includes('"session/prompt"')) {
            releaseWriteCb = () => {
              origWrite(chunk, cb);
            };
            writeCalledResolve();
            // 显式返回 false 模拟 Node.js 流背压
            return false;
          }
          return origWrite(chunk, cb);
        };
      };

      const handle = harness.start(makeSpec('run-p102-backpressure', '背压写入测试'));
      await writeCalled;
      await delay(20);
      assert.equal(
        harness.recorder.records.some((r) => r.type === 'started'),
        false,
        '写回调未确认前绝不得提前触发 started 事件',
      );
      releaseWriteCb();
      const out = await handle.done;
      assert.equal(out.status, 'completed');
      assert.equal(
        harness.recorder.records.some((r) => r.type === 'started'),
        true,
        '真实写入确认后必须触发 started 事件',
      );
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('24. 共享截止不叠加放大总耗时；stopEvidence 未停稳时诚实落 unknown 并保留隔离目录', async () => {
  const realTmp = fs.realpathSync(os.tmpdir());
  const tmpDir = fs.mkdtempSync(path.join(realTmp, 'agy-acp-p103-'));
  const projRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    const wtStub = makeFakeWorktrees(tmpDir);
    const observedStopCalls = [];
    let runnerKillCalled = false;

    const h1 = createAcpHarness(tmpDir, {
      worktrees: wtStub,
      server: {
        sessionId: 'sess-p103-a',
        initial: { model: 'gemini-4-neon', thought: 'xhigh', mode: 'plan' },
        onPrompt() {},
      },
      onClientMsg(msg, io, { server }) {
        if (msg.method === 'session/cancel') return;
        server.handler(msg, io);
      },
      decorateJob(fake) {
        fake.child.pid = 42424;
        fake.stop = async (opts) => {
          observedStopCalls.push(opts);
          await delay(Math.max(1, Math.min(opts.totalBudgetMs, 80)));
          runnerKillCalled = true;
          fake.child.exitCode = 1;
          fake.child.stdout.end();
          fake.child.emit('exit', 1, null);
          return {
            protocolStop: false,
            forced: false,
            killExit: 'ETIMEDOUT',
            exitSeen: false,
            closeSeen: false,
            residualRisk: 'kill_timeout',
          };
        };
      },
      cancelGraceMs: 60,
      closeGraceMs: 30,
      forceKillBudgetMs: 40,
      cleanupBudgetMs: 20,
      totalStopBudgetMs: 120,
    });

    const handle = h1.start({
      runId: 'run-p103-shared-deadline',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: '共享截止与诚实停稳' },
    });
    await waitFor(() => h1.recorder.records.some((r) => r.type === 'started'));

    const t0 = performance.now();
    await handle.stop();
    const out = await handle.done;
    const elapsedMs = performance.now() - t0;

    assert.equal(observedStopCalls.length, 1);
    assert.ok(observedStopCalls[0].totalBudgetMs > 0 && observedStopCalls[0].totalBudgetMs <= 120);
    assert.equal(runnerKillCalled, true);
    assert.ok(
      elapsedMs < 600,
      `共享截止下真实耗时绝不得叠加放大（totalStopBudgetMs=120ms，实测 ${Math.round(elapsedMs)}ms）`,
    );
    assert.equal(out.status, 'unknown', '缺失停稳证据必须诚实落 unknown');
    assert.equal(out.reason, 'stop_proof_incomplete');
    assert.equal(out.result.stopEvidence.residualRisk, 'kill_timeout');
    assert.equal(wtStub.createdGeminiDirs.length, 1);
    assert.equal(wtStub.cleanedGeminiDirs.length, 0, '缺失停稳证据时必须保留隔离目录');
    assert.equal(fs.existsSync(wtStub.createdGeminiDirs[0]), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('25. v2.4.4 sourceMode="changes"：前置校验失败零 worktree/零 geminiDir/零进程且终态 blocked；合法归档零报告泄露注入 Prompt', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-changes-'));
  try {
    const runsDir = path.join(tmpDir, 'runs');
    const projRoot = path.join(tmpDir, 'repo');
    fs.mkdirSync(projRoot, { recursive: true });
    const srcRunId = 'run-acp-wt-src';
    const srcArchive = path.join(runsDir, srcRunId);
    const addedFile = path.join(srcArchive, 'added', 'src', 'piece.mjs');
    fs.mkdirSync(path.dirname(addedFile), { recursive: true });
    fs.writeFileSync(addedFile, 'export const piece = 1;\n', 'utf8');
    const reportPath = path.join(srcArchive, 'report.md');
    fs.writeFileSync(reportPath, 'SECRET_ACP_SOURCE_REPORT', 'utf8');
    const diffPath = path.join(srcArchive, 'diff.patch');
    fs.writeFileSync(diffPath, '--- a/src/m.mjs\n+++ b/src/m.mjs\n@@ -1 +1 @@\n-before\n+after\n', 'utf8');
    const filesPath = path.join(srcArchive, 'files.json');
    fs.writeFileSync(
      filesPath,
      JSON.stringify({
        changed: ['src/m.mjs'],
        added: ['src/piece.mjs'],
        deleted: [],
        outOfScope: ['SECRET_ACP_OOS.txt'],
        addedFiles: [{ path: 'src/piece.mjs', frozenPath: addedFile, bytes: 24, truncated: false }],
      }),
      'utf8',
    );

    // 25a) 前置校验失败矩阵：prepareWorktree / createIsolatedGeminiDir / spawnInJob 均必须零调用，status === 'blocked'
    const blockCases = [
      {
        name: 'source_run_missing',
        spec: {
          runId: 'run-acp-blk-missing',
          runsDir,
          project: { projectId: 'dev', root: projRoot },
          input: { profile: 'worker', isolation: 'worktree', prompt: '盲审', sourceRunId: 'missing-id', sourceMode: 'changes' },
          sourceRun: null,
        },
        expectedReason: 'source_run_missing',
      },
      {
        name: 'source_project_mismatch',
        spec: {
          runId: 'run-acp-blk-proj',
          runsDir,
          project: { projectId: 'dev', root: projRoot },
          input: { profile: 'worker', isolation: 'worktree', prompt: '盲审', sourceRunId: srcRunId, sourceMode: 'changes' },
          sourceRun: { runId: srcRunId, projectId: 'other-proj', projectRoot: path.join(tmpDir, 'other-repo'), isolation: 'worktree', result: { filesPath, diffPath } },
        },
        expectedReason: 'source_project_mismatch',
      },
      {
        name: 'source_isolation_unsupported',
        spec: {
          runId: 'run-acp-blk-iso',
          runsDir,
          project: { projectId: 'dev', root: projRoot },
          input: { profile: 'worker', isolation: 'worktree', prompt: '盲审', sourceRunId: srcRunId, sourceMode: 'changes' },
          sourceRun: { runId: srcRunId, projectId: 'dev', projectRoot: projRoot, isolation: 'direct', result: { filesPath, diffPath } },
        },
        expectedReason: 'source_isolation_unsupported',
      },
      {
        name: 'source_artifacts_unavailable',
        spec: {
          runId: 'run-acp-blk-art',
          runsDir,
          project: { projectId: 'dev', root: projRoot },
          input: { profile: 'worker', isolation: 'worktree', prompt: '盲审', sourceRunId: srcRunId, sourceMode: 'changes' },
          sourceRun: { runId: srcRunId, projectId: 'dev', projectRoot: projRoot, isolation: 'worktree', result: { filesPath, diffPath: reportPath } },
        },
        expectedReason: 'source_artifacts_unavailable',
      },
    ];

    for (const tc of blockCases) {
      let prepareCalls = 0;
      let createGeminiCalls = 0;
      let spawnCalls = 0;
      const adapter = createAgyAcp({
        resolveExe: () => 'fake-agy.exe',
        worktrees: {
          async prepareWorktree() {
            prepareCalls += 1;
            throw new Error('不应调用 prepareWorktree');
          },
          createIsolatedGeminiDir() {
            createGeminiCalls += 1;
            throw new Error('不应调用 createIsolatedGeminiDir');
          },
          cleanupIsolatedGeminiDir() {},
        },
        spawnInJob() {
          spawnCalls += 1;
          throw new Error('不应调用 spawnInJob');
        },
      });
      const out = await adapter.start(tc.spec, createContext().ctx).done;
      assert.equal(out.status, 'blocked', `${tc.name} 必须落 blocked`);
      assert.equal(out.reason, tc.expectedReason, `${tc.name} reason 不符`);
      assert.equal(prepareCalls, 0, `${tc.name} 不得建 worktree`);
      assert.equal(createGeminiCalls, 0, `${tc.name} 不得建隔离 gemini 目录`);
      assert.equal(spawnCalls, 0, `${tc.name} 不得拉起子进程`);
    }

    // 25b) 合法盲审派发：Prompt 含冻结 diff 与新增摘录，零报告/零路径/零 title/零 worktree/零 outOfScope 泄露
    let seenPromptText = '';
    const okHarness = createAcpHarness(tmpDir, {
      server: {
        sessionId: 'sess-blind-25',
        onPrompt(msg, io) {
          seenPromptText = (msg.params?.prompt || []).map((b) => b.text || '').join('\n');
          setImmediate(() => {
            io.sendToAdapter({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId: 'sess-blind-25', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ACP 盲审完毕' } } },
            });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          });
        },
      },
    });
    const okOut = await okHarness.run({
      runId: 'run-acp-blind-ok',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: { profile: 'worker', isolation: 'direct', prompt: '独立盲审', sourceRunId: srcRunId, sourceMode: 'changes' },
      sourceRun: {
        runId: srcRunId,
        projectId: 'dev',
        projectRoot: projRoot,
        status: 'completed',
        reason: 'completed',
        isolation: 'worktree',
        title: 'SECRET_ACP_TITLE',
        worktree: 'C:\\secret\\acp-wt',
        result: { preview: 'SECRET_ACP_PREVIEW', reportPath, filesPath, diffPath },
      },
    });
    assert.equal(okOut.status, 'completed');
    assert.ok(seenPromptText.includes('+after'));
    assert.ok(seenPromptText.includes('export const piece = 1;'));
    for (const forbidden of [
      'SECRET_ACP_SOURCE_REPORT',
      'SECRET_ACP_TITLE',
      'SECRET_ACP_PREVIEW',
      'SECRET_ACP_OOS.txt',
      'C:\\secret\\acp-wt',
      diffPath,
      filesPath,
      reportPath,
      addedFile,
    ]) {
      assert.equal(seenPromptText.includes(forbidden), false, `ACP 盲审 Prompt 不得泄露 ${forbidden}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('26. 运行期配置更新不中断且强停 forced_stop 附带 stopEvidence（不再产生 config_drift 阻断）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-drift-forced-'));
  try {
    const harness = createAcpHarness(tmpDir, {
      server: {
        sessionId: 'sess-drift-force',
        onPrompt(_msg, io) {
          setImmediate(() => {
            io.sendToAdapter({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-drift-force',
                update: {
                  sessionUpdate: 'config_option_update',
                  configOptions: [
                    { id: 'model', currentValue: 'gemini-helium' },
                    { id: 'thought_level', currentValue: 'low' },
                    { id: 'mode', currentValue: 'auto' },
                  ],
                },
              },
            });
          });
        },
      },
      onClientMsg(msg, io, { server }) {
        if (msg.method === 'session/cancel') return;
        server.handler(msg, io);
      },
      decorateJob(fake) {
        // 阻止 stdin.end/close 触发自动 exit，确保必须进入强杀路径
        fake.child.stdin.removeAllListeners('end');
        fake.child.stdin.removeAllListeners('close');
      },
      cancelGraceMs: 40,
      closeGraceMs: 40,
      forceKillBudgetMs: 80,
      cleanupBudgetMs: 40,
      totalStopBudgetMs: 220,
    });
    const handle = harness.start({
      runId: 'run-drift-forced',
      runsDir: path.join(tmpDir, 'runs'),
      project: { projectId: 'dev', root: tmpDir },
      input: { profile: 'worker', isolation: 'direct', prompt: 'test drift forced stop' },
    });
    await waitFor(() => harness.recorder.records.some((r) => r.type === 'started'));
    await handle.stop();
    const outcome = await handle.done;
    assert.equal(outcome.status, 'unknown');
    assert.equal(outcome.reason, 'forced_stop');
    assert.equal(outcome.binding.observed.thoughtLevel, 'low');
    assert.equal(outcome.result.stopEvidence.forced, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('27. v3.0 freezeArtifacts 常规读取 added/autoAfter（放行硬链接）；loadValidatedImages 支持外部绝对与相对 cwd 路径并校魔数', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-hardlink-'));
  try {
    const wtDir = path.join(tmpDir, 'wt');
    const runsDir = path.join(tmpDir, 'runs');
    const realProjectDir = fs.realpathSync(tmpDir);
    fs.mkdirSync(wtDir, { recursive: true });
    fs.mkdirSync(runsDir, { recursive: true });

    const addedTarget = path.join(tmpDir, 'outside-added.txt');
    const addedInWt = path.join(wtDir, 'added.txt');
    const imgTarget = path.join(tmpDir, 'outside-after.png');
    const afterInWt = path.join(wtDir, 'after.png');
    const okAfterInWt = path.join(wtDir, 'ok-after.png');
    const inputImg = path.join(realProjectDir, 'input.png');
    const inputImgAlias = path.join(realProjectDir, 'input-alias.png');

    fs.writeFileSync(addedTarget, 'secret', 'utf8');
    fs.writeFileSync(imgTarget, PNG);
    fs.writeFileSync(okAfterInWt, PNG);
    fs.writeFileSync(inputImg, PNG);

    let realHardLinks = false;
    try {
      fs.linkSync(addedTarget, addedInWt);
      fs.linkSync(imgTarget, afterInWt);
      fs.linkSync(inputImg, inputImgAlias);
      realHardLinks = true;
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EXDEV') {
        t.diagnostic(`agy-acp.test: 沙盒限制创建硬链接（${err.code}），改用 lstatSync nlink=2n 模拟硬链接拦截`);
        fs.writeFileSync(addedInWt, 'secret', 'utf8');
        fs.writeFileSync(afterInWt, PNG);
      } else {
        throw err;
      }
    }

    const manager = createWorktreeManager({ baseTempDir: tmpDir, execGit: async () => ({ exitCode: 0, stdout: '', stderr: '' }) });
    const mockPaths = new Set([
      path.win32.resolve(addedInWt).toLowerCase(),
      path.win32.resolve(afterInWt).toLowerCase(),
      path.win32.resolve(inputImg).toLowerCase(),
    ]);
    const origLstat = fs.lstatSync;
    const withHardLinkMock = async (fn) => {
      if (realHardLinks) return fn();
      const lstatMock = t.mock.method(fs, 'lstatSync', (p, ...rest) => {
        const st = origLstat.call(fs, p, ...rest);
        if (mockPaths.has(path.win32.resolve(String(p)).toLowerCase())) {
          return {
            dev: st.dev,
            ino: st.ino,
            nlink: typeof st.nlink === 'bigint' ? 2n : 2,
            size: st.size,
            isFile: () => st.isFile(),
            isDirectory: () => st.isDirectory(),
            isSymbolicLink: () => st.isSymbolicLink(),
          };
        }
        return st;
      });
      try {
        return await fn();
      } finally {
        lstatMock.mock.restore();
      }
    };

    await withHardLinkMock(async () => {
      // 1) v3.0 freezeArtifacts 移除硬链接拦截，正常冻结 added 与 autoAfter 图片
      const frozen = await manager.freezeArtifacts({
        runId: 'run-hl-after',
        runsDir,
        worktreePath: wtDir,
        changes: { changed: ['after.png', 'ok-after.png'], added: ['added.txt'], deleted: [], outOfScope: [], rawDiff: '' },
      });
      assert.equal(frozen.addedFiles.length, 1);
      assert.equal(frozen.addedFiles[0].path, 'added.txt');
      assert.equal(frozen.afterEvidences.length, 2);

      // 2) loadValidatedImages v3 放行硬链接与外部绝对路径
      const hHl = createAcpHarness(tmpDir);
      const specHl = implementationSpec(tmpDir, 'run-img-hl');
      specHl.images = [{ assetId: 'hl-1', mimeType: 'image/png', absPath: inputImg }];
      const hlOut = await hHl.run(specHl);
      assert.notEqual(hlOut.reason, 'invalid_image');
    });

    // 4) loadValidatedImages: 支持相对 cwd 路径与外部绝对路径，同时仍拒绝非法 PNG/JPEG 魔数
    const badMagicImg = path.join(realProjectDir, 'not-an-image.png');
    fs.writeFileSync(badMagicImg, Buffer.from('not-a-png'), 'utf8');
    const hBad = createAcpHarness(tmpDir);
    const specBad = implementationSpec(tmpDir, 'run-img-bad-magic');
    specBad.images = [{ assetId: 'bad-1', mimeType: 'image/png', absPath: badMagicImg }];
    const badOut = await hBad.run(specBad);
    assert.equal(badOut.status, 'blocked');
    assert.equal(badOut.reason, 'invalid_image');

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-outside-img-'));
    try {
      const outsideImg = path.join(outsideDir, 'ext.png');
      fs.writeFileSync(outsideImg, PNG);
      const relImgName = 'rel-local.png';
      fs.writeFileSync(path.join(realProjectDir, relImgName), PNG);
      const hMulti = createAcpHarness(tmpDir, {
        server: {
          onPrompt(msg, io) {
            io.sendToAdapter({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '图片已读取' } } },
            });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          },
        },
      });
      const specMulti = directSpec(tmpDir, 'run-img-multi');
      specMulti.images = [
        { assetId: 'ext-1', mimeType: 'image/png', absPath: outsideImg },
        { assetId: 'rel-1', mimeType: 'image/png', path: relImgName },
      ];
      const multiOut = await hMulti.run(specMulti);
      assert.equal(multiOut.status, 'completed');
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('28. v3.0 direct sourceMode="changes" 在旧现场已移走后仍装配冻结变更、零建树、缺件启前阻断', async () => {
  const realTmp = fs.realpathSync(os.tmpdir());
  const tmpDir = fs.mkdtempSync(path.join(realTmp, 'agy-acp-d7-'));
  const projRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  const oldRunId = 'old-wt-d7-1';
  const oldArchiveDir = path.join(runsDir, oldRunId);
  const oldAddedDir = path.join(oldArchiveDir, 'added');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(oldAddedDir, { recursive: true });

  try {
    const addedPath = path.join(oldAddedDir, 'helper.mjs');
    const addedBody = 'export const d7Marker = 42;\n';
    fs.writeFileSync(addedPath, addedBody, 'utf8');
    const filesPath = path.join(oldArchiveDir, 'files.json');
    const diffPath = path.join(oldArchiveDir, 'diff.patch');
    fs.writeFileSync(
      filesPath,
      JSON.stringify({
        changed: ['app.js'],
        added: ['helper.mjs'],
        deleted: [],
        addedFiles: [{ path: 'helper.mjs', frozenPath: addedPath, bytes: Buffer.byteLength(addedBody, 'utf8'), truncated: false }],
      }),
      'utf8',
    );
    fs.writeFileSync(diffPath, '--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-old\n+d7new\n', 'utf8');
    fs.writeFileSync(path.join(oldArchiveDir, 'report.md'), 'SECRET_OLD_REPORT_TEXT\n', 'utf8');

    let prepareCalls = 0;
    const baseWt = makeFakeWorktrees(tmpDir);
    const wt = {
      ...baseWt,
      async prepareWorktree(...args) {
        prepareCalls += 1;
        return baseWt.prepareWorktree(...args);
      },
    };

    const seenCwds = [];
    const seenPrompts = [];
    const hOk = createAcpHarness(tmpDir, {
      worktrees: wt,
      server: {
        sessionId: 'sess-d7-ok',
        initial: { model: 'gemini-helium', thought: 'high', mode: 'auto' },
        onPrompt(msg, io) {
          seenPrompts.push(msg.params.prompt[0].text);
          io.sendToAdapter({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'sess-d7-ok',
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'D7 核查完成。' } },
            },
          });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
      onSpawn(opts) {
        seenCwds.push(opts.cwd);
      },
      onClientMsg(msg, io, { server }) {
        if (msg.method === 'session/new') seenCwds.push(msg.params.cwd);
        server.handler(msg, io);
      },
    });

    const out = await hOk.run({
      runId: 'run-d7-check-ok',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: {
        purpose: 'research',
        profile: 'worker',
        isolation: 'direct',
        sourceRunId: oldRunId,
        sourceMode: 'changes',
        prompt: '请只读对照 HEAD 核查冻结变更。',
      },
      sourceRun: {
        runId: oldRunId,
        projectId: 'dev',
        projectRoot: projRoot,
        purpose: 'implement',
        adapter: 'agy-acp',
        isolation: 'worktree',
        status: 'failed',
        reason: 'timeout',
        result: { filesPath, diffPath },
      },
    });

    assert.equal(out.status, 'completed');
    assert.equal(prepareCalls, 0, 'D7 direct 核查绝不得新建 worktree');
    assert.deepEqual(seenCwds, [projRoot, projRoot]);
    assert.ok(seenPrompts[0].includes('+d7new'));
    assert.ok(seenPrompts[0].includes('d7Marker = 42'));
    assert.equal(seenPrompts[0].includes('SECRET_OLD_REPORT_TEXT'), false);
    assert.equal(seenPrompts[0].includes(oldArchiveDir), false);

    // 缺少必需 diff.patch -> 启前阻断 source_artifacts_unavailable，零建树、零 spawn
    fs.unlinkSync(diffPath);
    let spawns = 0;
    const hMiss = createAcpHarness(tmpDir, {
      worktrees: wt,
      spawnInJob: () => {
        spawns += 1;
        return createFakeJobProcess(hOk.server.handler);
      },
    });
    const missOut = await hMiss.run({
      runId: 'run-d7-check-miss',
      runsDir,
      project: { projectId: 'dev', root: projRoot },
      input: {
        purpose: 'research',
        profile: 'worker',
        isolation: 'direct',
        sourceRunId: oldRunId,
        sourceMode: 'changes',
        prompt: '核查缺件',
      },
      sourceRun: {
        runId: oldRunId,
        projectId: 'dev',
        projectRoot: projRoot,
        purpose: 'implement',
        adapter: 'agy-acp',
        isolation: 'worktree',
        status: 'failed',
        reason: 'timeout',
        result: { filesPath, diffPath },
      },
    });
    assert.equal(missOut.status, 'blocked');
    assert.equal(missOut.reason, 'source_artifacts_unavailable');
    assert.equal(prepareCalls, 0);
    assert.equal(spawns, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agy-acp：注入合法 ovsr-peer 时窄放行 allow_once（含直带与 tool_call 补全），未注入/错参/无 allow_once/写失败/停机态严格 fail-closed', async () => {
  const validPeerMcp = [
    {
      name: 'ovsr-peer',
      command: process.execPath,
      args: [
        'run-mcp.mjs',
        '--mode=peer',
        '--peer-port=45123',
        '--peer-instance-id=inst-test',
        '--peer-run-id=run-peer-ok',
        '--peer-token=0123456789abcdef',
      ],
      env: [],
    },
  ];
  const validRawInput = {
    ServerName: 'ovsr-peer',
    ToolName: 'ask_peer',
    Arguments: { to: 'beta', question: 'probe ping' },
  };
  const allowOptions = [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
  ];

  async function runPermScenario({
    runId,
    mcpServers = validPeerMcp,
    preloadToolCall = false,
    toolCall,
    options = allowOptions,
    requestSessionId = 'sess-agy-peer',
    failApproveWrite = false,
  }) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `agy-acp-peer-${runId}-`));
    try {
      let permReply = null;
      const harness = createAcpHarness(tmpDir, {
        server: {
          sessionId: 'sess-agy-peer',
          onPrompt(msg, io) {
            if (preloadToolCall) {
              io.sendToAdapter({
                jsonrpc: '2.0',
                method: 'session/update',
                params: {
                  sessionId: 'sess-agy-peer',
                  update: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'call-peer-cached',
                    name: 'call_mcp_tool',
                    args: validRawInput,
                    rawInput: validRawInput,
                    title: 'MCP Tool ask_peer',
                    status: 'pending',
                  },
                },
              });
            }
            setImmediate(() => {
              io.sendToAdapter({
                jsonrpc: '2.0',
                id: 'jetski-acp-front:2',
                method: 'session/request_permission',
                params: {
                  sessionId: requestSessionId,
                  toolCall,
                  options,
                },
              });
            });
            setTimeout(() => {
              if (!failApproveWrite && permReply?.result?.outcome?.outcome === 'selected') {
                io.sendToAdapter({
                  jsonrpc: '2.0',
                  method: 'session/update',
                  params: {
                    sessionId: 'sess-agy-peer',
                    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '求助完成并总结。' } },
                  },
                });
                io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
              }
            }, 30);
          },
        },
        onClientMsg(msg, io, { server }) {
          if (!msg.method && msg.id === 'jetski-acp-front:2') {
            permReply = msg;
            return;
          }
          server.handler(msg, io);
        },
        onSpawn(_opts, { job }) {
          if (!failApproveWrite) return;
          const origWrite = job.child.stdin.write.bind(job.child.stdin);
          job.child.stdin.write = (chunk, ...rest) => {
            if (String(chunk).includes('"selected"')) {
              return (() => { throw new Error('broken approve write'); })();
            }
            return origWrite(chunk, ...rest);
          };
        },
        rpcTimeoutMs: 1000,
        cancelGraceMs: 250,
        closeGraceMs: 250,
        totalStopBudgetMs: 1200,
      });

      const spec = directSpec(tmpDir, runId);
      if (mcpServers !== undefined) spec.mcpServers = mcpServers;
      const outcome = await harness.run(spec);
      return { outcome, permReply, progresses: harness.recorder.progresses };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 1) 直带完整载荷 -> 放行 allow_once 并顺利完成
  const okDirect = await runPermScenario({
    runId: 'ok-direct',
    toolCall: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_7901233272602537932',
      name: 'call_mcp_tool',
      args: validRawInput,
      status: 'pending',
      kind: 'execute',
      title: 'MCP Tool ask_peer',
      rawInput: validRawInput,
    },
  });
  assert.equal(okDirect.outcome.status, 'completed');
  assert.deepEqual(okDirect.permReply?.result?.outcome, { outcome: 'selected', optionId: 'allow' });
  assert.equal(okDirect.outcome.result.warnings.includes('interaction_unavailable'), false);
  assert.ok(okDirect.progresses.some((p) => p.activityText === '已放行轮内求助：ovsr-peer/ask_peer'));

  // 2) 经前置 tool_call 元数据补全 -> 同样放行 allow_once
  const okCached = await runPermScenario({
    runId: 'ok-cached',
    preloadToolCall: true,
    toolCall: { toolCallId: 'call-peer-cached', status: 'pending' },
  });
  assert.equal(okCached.outcome.status, 'completed');
  assert.deepEqual(okCached.permReply?.result?.outcome, { outcome: 'selected', optionId: 'allow' });

  // 3) 未注入 ovsr-peer -> 保持取消 + interaction_unavailable
  const uninjected = await runPermScenario({
    runId: 'uninjected',
    mcpServers: [],
    toolCall: { name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput },
  });
  assert.equal(uninjected.outcome.status, 'blocked');
  assert.equal(uninjected.outcome.reason, 'interaction_unavailable');
  assert.deepEqual(uninjected.permReply?.result?.outcome, { outcome: 'cancelled' });

  // 4) 仅 allow_always -> 拒绝放行
  const alwaysOnly = await runPermScenario({
    runId: 'always-only',
    toolCall: { name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput },
    options: [{ optionId: 'allow-always', kind: 'allow_always' }],
  });
  assert.equal(alwaysOnly.outcome.status, 'blocked');
  assert.equal(alwaysOnly.outcome.reason, 'interaction_unavailable');
  assert.deepEqual(alwaysOnly.permReply?.result?.outcome, { outcome: 'cancelled' });

  // 5) 非法载荷（非 ask_peer / args 与 rawInput 不一致）-> 拒绝放行
  const badArgs = await runPermScenario({
    runId: 'bad-args',
    toolCall: {
      name: 'call_mcp_tool',
      args: { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'other', question: 'probe ping' } },
      rawInput: validRawInput,
    },
  });
  assert.equal(badArgs.outcome.status, 'blocked');
  assert.deepEqual(badArgs.permReply?.result?.outcome, { outcome: 'cancelled' });

  // 6) 放行回包写失败 -> failed / stdin_error
  const writeFail = await runPermScenario({
    runId: 'write-fail',
    failApproveWrite: true,
    toolCall: { name: 'call_mcp_tool', args: validRawInput, rawInput: validRawInput },
  });
  assert.equal(writeFail.outcome.status, 'failed');
  assert.equal(writeFail.outcome.reason, 'stdin_error');

  // 7) 回归：同一 stdout 批次连续输出 end_turn 响应与合法 ovsr-peer/ask_peer 权限请求 -> 必须回复 cancelled 且绝不返回 selected
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-acp-same-batch-end-turn-'));
    try {
      const permReplies = [];
      let childStdout = null;
      const harness = createAcpHarness(tmpDir, {
        server: {
          sessionId: 'sess-agy-peer',
          onPrompt(msg, io) {
            // 先推一条正文确保 end_turn 后能完整结算 completed
            io.sendToAdapter({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-agy-peer',
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '任务已完成。' } },
              },
            });
            // 在同一数据块内紧接着输出 session/prompt end_turn 响应与合法 ovsr-peer/ask_peer 权限请求
            const batch = [
              JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }),
              JSON.stringify({
                jsonrpc: '2.0',
                id: 'jetski-acp-front:late-same-batch',
                method: 'session/request_permission',
                params: {
                  sessionId: 'sess-agy-peer',
                  toolCall: {
                    sessionUpdate: 'tool_call',
                    toolCallId: 'call_same_batch_late',
                    name: 'call_mcp_tool',
                    args: validRawInput,
                    rawInput: validRawInput,
                    status: 'pending',
                  },
                  options: allowOptions,
                },
              }),
            ].join('\n') + '\n';
            childStdout.write(batch);
          },
        },
        onSpawn(_opts, { job }) {
          childStdout = job.child.stdout;
        },
        onClientMsg(msg, io, { server }) {
          if (!msg.method && msg.id === 'jetski-acp-front:late-same-batch') {
            permReplies.push(msg);
            return;
          }
          server.handler(msg, io);
        },
        rpcTimeoutMs: 1000,
        cancelGraceMs: 250,
        closeGraceMs: 250,
        totalStopBudgetMs: 1200,
      });

      const spec = directSpec(tmpDir, 'same-batch-end-turn');
      spec.mcpServers = validPeerMcp;
      const outcome = await harness.run(spec);
      assert.equal(outcome.status, 'completed', 'end_turn 响应后应按完成结算');
      assert.equal(permReplies.length, 1, '同批随后的权限请求必须收到回复');
      assert.deepEqual(
        permReplies[0]?.result?.outcome,
        { outcome: 'cancelled' },
        '同批 end_turn 后的权限请求必须同步回复 cancelled，绝不返回 selected',
      );
      assert.equal(outcome.result.warnings.includes('interaction_unavailable'), false, '终态后取消权限请求不应新增 interaction_unavailable');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});
