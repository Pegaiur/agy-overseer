// AGY ACP 会话与契约单测：挂载通用与 ACP 契约，覆盖环境变量清洗、worktree/direct 执行、并发隔离、session/resume 与缺基线提交。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildWorkerEnv, createAgyAcp } from '../../../src/adapters/agy-acp.mjs';
import { createDefaultDrivers, createDriverRegistry } from '../../../src/adapters/driver-registry.mjs';
import { OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { runAcpDriverContract } from '../../support/contracts/driver-acp.mjs';
import { runCommonDriverContract } from '../../support/contracts/driver-common.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';
import { createAcpConfigServer, createAcpRecorder, createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';
import { PNG, createAcpHarness, directSpec, implementationSpec, makeFakeWorktrees } from './_agy-fixture.mjs';

const FAST_TIMEOUTS = {
  cancelGraceMs: 40,
  closeGraceMs: 40,
  forceKillBudgetMs: 80,
  cleanupBudgetMs: 40,
  totalStopBudgetMs: 220,
};

runCommonDriverContract((scenario, h) => {
  if (scenario === 'missing-cli') {
    let spawned = 0;
    const worktrees = makeFakeWorktrees(h.tmpDir);
    const agyDrv = createAgyAcp({
      ...FAST_TIMEOUTS,
      worktrees,
      resolveExe: async () => {
        throw Object.assign(new Error('ENOENT agy'), { code: 'ENOENT' });
      },
      spawnProcess: () => {
        spawned += 1;
        throw new Error('不应启动');
      },
    });
    const reg = createDriverRegistry({
      defaultsOptions: {
        agyAcp: agyDrv,
        worktrees,
        resolveAgy: async () => null,
      },
    });
    return {
      probe: () => reg.probe('agy-acp'),
      start: (ctx) => agyDrv.start({ ...directSpec(h.projectRoot, 'a-cc-miss'), runsDir: h.runsDir }, ctx),
      expectedStartReason: 'ENOENT',
      expectedMissingWarnings: ['agy_not_installed'],
      getSpawnCount: () => spawned,
    };
  }
  if (scenario === 'capabilities') {
    const agyRaw = createDefaultDrivers({ worktrees: makeFakeWorktrees(h.tmpDir) }).find((d) => d.id === 'agy-acp');
    return { capabilities: agyRaw?.capabilities };
  }
  if (scenario === 'before-send-order') {
    const harness = createAcpHarness(h.tmpDir, {
      ...FAST_TIMEOUTS,
      recorder: h.recorder,
      server: {
        onPrompt(msg, io) {
          h.markPromptSent();
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
    });
    return { start: (ctx) => harness.start({ ...directSpec(h.projectRoot, 'a-cc-bs'), runsDir: h.runsDir }, ctx) };
  }
  if (scenario === 'source-changes-no-leak') {
    let capturedPrompt = '';
    const harness = createAcpHarness(h.tmpDir, {
      ...FAST_TIMEOUTS,
      server: {
        onPrompt(msg, io) {
          capturedPrompt = (msg.params?.prompt || []).map((b) => b.text || '').join('\n');
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reviewed' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
    });
    return {
      start: (ctx) => harness.start({
        ...directSpec(h.projectRoot, 'a-cc-src', { profile: 'worker', sourceRunId: h.sourceRun.runId, sourceMode: 'changes', prompt: '盲审' }),
        runsDir: h.runsDir,
        sourceRun: h.sourceRun,
      }, ctx),
      startMissingSource: (ctx) => harness.start({
        ...directSpec(h.projectRoot, 'a-cc-src-miss', { profile: 'worker', sourceRunId: 'missing-id', sourceMode: 'changes', prompt: '盲审' }),
        runsDir: h.runsDir,
        sourceRun: null,
      }, ctx),
      getCapturedPrompt: () => capturedPrompt,
    };
  }
  if (scenario === 'pre-send-failure') {
    const harness = createAcpHarness(h.tmpDir, { ...FAST_TIMEOUTS, recorder: h.recorder });
    const origBeforeSend = h.recorder.ctx.beforeSend;
    return {
      start: (ctx) => harness.start({ ...directSpec(h.projectRoot, 'a-cc-fail'), runsDir: h.runsDir }, {
        ...ctx,
        async beforeSend(binding) {
          await origBeforeSend(binding);
          harness.lastJob.child.stdin.destroy();
        },
      }),
    };
  }
  if (scenario === 'unverified-stop') {
    const harness = createAcpHarness(h.tmpDir, {
      ...FAST_TIMEOUTS,
      server: { onPrompt() {} },
      finalEvidence: { childExited: false, runnerExited: true, queryOk: false, activeProcesses: null, forced: false },
    });
    return {
      start: (ctx) => harness.start({ ...directSpec(h.projectRoot, 'a-cc-unver'), runsDir: h.runsDir }, ctx),
      triggerStop: async (handle) => {
        await waitFor(() => harness.server.state.promptSeen);
        await handle.stop();
      },
    };
  }
  if (scenario === 'idempotent-dispose') {
    let stopCalls = 0;
    let cleanupCalls = 0;
    const baseWorktrees = makeFakeWorktrees(h.tmpDir);
    const worktrees = {
      ...baseWorktrees,
      cleanupIsolatedGeminiDir(dir) {
        cleanupCalls += 1;
        baseWorktrees.cleanupIsolatedGeminiDir(dir);
      },
    };
    const harness = createAcpHarness(h.tmpDir, {
      ...FAST_TIMEOUTS,
      worktrees,
      server: { onPrompt() {} },
      decorateJob(fake) {
        const origStop = fake.stop.bind(fake);
        const origDispose = fake.dispose.bind(fake);
        fake.stop = (opts) => {
          stopCalls += 1;
          return origStop(opts);
        };
        fake.dispose = (opts) => {
          stopCalls += 1;
          return origDispose(opts);
        };
      },
    });
    return {
      start: (ctx) => harness.start({ ...directSpec(h.projectRoot, 'a-cc-disp'), runsDir: h.runsDir }, ctx),
      waitReady: () => waitFor(() => harness.server.state.promptSeen),
      getTeardownCount: () => ({
        procStop: stopCalls,
        cleanupDir: cleanupCalls,
        closeRpc: harness.server.state.closeCount,
      }),
    };
  }
  throw new Error(`未知契约场景：${scenario}`);
}, { driverId: 'agy-acp', name: 'agy-acp', expectedStopMode: 'process' });

runAcpDriverContract((scenario, h) => {
  if (scenario === 'mcp-new' || scenario === 'mcp-default' || scenario === 'mcp-resume-ok' || scenario === 'mcp-resume-fail') {
    const sessionDir = h.resumeSessionId ? path.join(h.tmpDir, 'gemini-contract-res') : null;
    if (sessionDir) fs.mkdirSync(sessionDir, { recursive: true });
    const harness = createAcpHarness(h.tmpDir, {
      ...FAST_TIMEOUTS,
      recorder: h.recorder,
      server: {
        sessionId: h.resumeSessionId || 'a-ac-mcp',
        onPrompt(msg, io) {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
      ...(scenario === 'mcp-resume-fail'
        ? {
            onClientMsg(msg, io, { server }) {
              server.state.methods.push(msg.method);
              if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
              else if (msg.method === 'session/resume') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'expired' } });
            },
          }
        : {}),
    });
    return {
      start: () => harness.start({
        ...directSpec(h.projectRoot, `a-ac-${scenario}`),
        runsDir: h.runsDir,
        ...(h.mcpServers !== undefined ? { mcpServers: h.mcpServers } : {}),
        ...(sessionDir ? { salonAcp: { geminiDir: sessionDir, sessionId: h.resumeSessionId, keepGeminiDir: true } } : {}),
      }),
      getSeenMcpServers: () => (h.resumeSessionId ? harness.server.state.resumeMcpServers : harness.server.state.newMcpServers),
      getMethods: () => harness.server.state.methods,
    };
  }
  if (scenario === 'end-turn-latch') {
    const closeGate = createGate();
    const harness = createAcpHarness(h.tmpDir, {
      ...FAST_TIMEOUTS,
      recorder: h.recorder,
      procOpts: { autoEndOnStdinEnd: false, autoEndOnStdinClose: false, closeOnExit: true },
      server: {
        sessionId: 'a-ac-latch',
        onPrompt(msg, io) {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'a-ac-latch', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '终稿已完' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
        onClose() {
          closeGate.enter();
        },
        onCancel() {},
      },
    });
    return {
      start: (ctx) => harness.start({ ...directSpec(h.projectRoot, 'a-ac-latch'), runsDir: h.runsDir }, ctx),
      waitCloseEntered: () => closeGate.entered,
      getCancelCount: () => harness.server.state.cancelCount,
    };
  }
  if (scenario === 'stop-evidence-clean' || scenario === 'stop-evidence-incomplete') {
    const isClean = scenario === 'stop-evidence-clean';
    const harness = createAcpHarness(h.tmpDir, {
      ...FAST_TIMEOUTS,
      recorder: h.recorder,
      procOpts: isClean ? {} : { autoEndOnStdinEnd: false, autoEndOnStdinClose: false },
      finalEvidence: isClean ? null : { exitSeen: false, closeSeen: false, residualRisk: 'kill_timeout' },
      server: {
        sessionId: `a-ac-ev-${isClean ? 'ok' : 'bad'}`,
        onPrompt(msg, io) {
          if (isClean) {
            io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
          }
        },
      },
    });
    return {
      start: () => harness.start({ ...directSpec(h.projectRoot, `a-ac-ev-${isClean ? 'ok' : 'bad'}`), runsDir: h.runsDir }),
      waitPromptSeen: () => waitFor(() => harness.server.state.promptSeen),
    };
  }
  if (scenario === 'permission-fail-closed') {
    let permissionOutcome = null;
    const harness = createAcpHarness(h.tmpDir, {
      ...FAST_TIMEOUTS,
      recorder: h.recorder,
      server: {
        sessionId: 'a-ac-perm',
        onPrompt() {
          setImmediate(() => {
            harness.lastJob.sendToAdapter({
              jsonrpc: '2.0',
              id: 'a-perm-fc',
              method: 'session/request_permission',
              params: { sessionId: 'a-ac-perm', options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }] },
            });
          });
        },
      },
      onClientMsg(msg, io, { server }) {
        if (!msg.method && msg.id === 'a-perm-fc') {
          permissionOutcome = msg.result?.outcome;
          return;
        }
        server.handler(msg, io);
      },
    });
    return {
      start: () => harness.start({ ...directSpec(h.projectRoot, 'a-ac-perm'), runsDir: h.runsDir }),
      getPermissionOutcome: () => permissionOutcome,
    };
  }
  if (scenario === 'requested-observed-split') {
    const harness = createAcpHarness(h.tmpDir, {
      ...FAST_TIMEOUTS,
      recorder: h.recorder,
      server: {
        sessionId: 'a-ac-ro',
        options: [{ id: 'model', currentValue: h.observedModel, options: [{ value: h.observedModel }] }],
        onPrompt(msg, io) {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        },
      },
    });
    return {
      start: () => harness.start({
        ...directSpec(h.projectRoot, 'a-ac-ro'),
        runsDir: h.runsDir,
        executionProfile: { adapter: 'agy-acp', role: 'acp', model: h.requestedModel, thoughtLevel: h.requestedEffort, mode: 'auto' },
      }),
    };
  }
  throw new Error(`未知 ACP 契约场景：${scenario}`);
}, { driverId: 'agy-acp', name: 'agy-acp' });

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

test('2. 正常 worktree 执行：clientInfo 对齐 OVERSEER_VERSION、精确回读配置、参考路径提示与完整产物冻结', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-normal-');
  let capturedPrompt = '';
  const harness = createAcpHarness(tmpDir, {
    resolveExe: async () => 'fake-agy.exe',
    server: {
      onPrompt(msg, io) {
        capturedPrompt = msg.params?.prompt?.find((block) => block.type === 'text')?.text || '';
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'node check.mjs', status: 'running' } } });
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' } } });
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已完成实现并验证。' } } } });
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
});

test('3. direct 模式直跑 project.root、零 Git 调用、空报告落 unknown/missing_report', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-direct-');
  const inputImage = path.join(tmpDir, 'ui.png');
  fs.writeFileSync(inputImage, PNG);
  let capturedPrompt = '';
  const harness = createAcpHarness(tmpDir, {
    server: {
      sessionId: 'sess-direct',
      onPrompt(msg, io) {
        capturedPrompt = msg.params?.prompt?.find((block) => block.type === 'text')?.text || '';
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '核心结论与证据定位。' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    },
  });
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
  assert.equal(harness.worktrees.prepareCalls, 0);
  assert.equal(harness.worktrees.inspectCalls, 0);
  assert.equal(spawnOptions.cwd.toLowerCase(), tmpDir.toLowerCase());
  assert.equal(spawnOptions.args.includes('--sandbox'), false);
  assert.ok(spawnOptions.args.includes('--include-default-customizations=false'));
  assert.equal(spawnOptions.args[spawnOptions.args.indexOf('--gemini-dir') + 1], harness.worktrees.createdGeminiDirs[0]);
  assert.equal(harness.server.state.cancelCount, 0);
  assert.deepEqual(harness.server.state.setCalls, [
    { id: 'model', value: 'gemini-4-neon' },
    { id: 'thought_level', value: 'xhigh' },
    { id: 'mode', value: 'auto' },
  ]);
  assert.equal(outcome.binding.model, 'gemini-4-neon');
  assert.equal(outcome.binding.thoughtLevel, 'xhigh');
  assert.equal(outcome.binding.mode, 'auto');
  assert.equal(Object.hasOwn(outcome.binding, 'worktree'), false);
  assert.equal(Object.hasOwn(harness.recorder.beforeSends[0], 'worktree'), false);
  const archivedFiles = fs.readdirSync(path.join(harness.worktrees.runsDir, 'run-direct')).sort();
  assert.equal(archivedFiles.includes('report.md'), true);
  assert.equal(archivedFiles.includes('diff.patch'), false);
  assert.equal(archivedFiles.includes('files.json'), false);
  assert.ok(archivedFiles.some((f) => f.startsWith('before-1-ui-shot')));
  assert.equal(outcome.result.diffPath, undefined);
  assert.equal(outcome.result.filesPath, undefined);
  assert.equal(outcome.result.changed, undefined);
  assert.equal(outcome.result.evidence.find((e) => e.kind === 'before').label, '输入图片 ui-shot');
  assert.match(outcome.result.preview, /核心结论/);
  assert.equal(fs.existsSync(harness.worktrees.createdGeminiDirs[0]), false);

  const emptyHarness = createAcpHarness(tmpDir, {
    server: {
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '  \n ' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    },
  });
  const emptyOut = await emptyHarness.run(directSpec(tmpDir, 'run-empty-report'));
  assert.equal(emptyOut.status, 'unknown');
  assert.equal(emptyOut.reason, 'missing_report');
  assert.equal(fs.existsSync(path.join(emptyHarness.worktrees.runsDir, 'run-empty-report')), false);
  assert.equal(fs.existsSync(emptyHarness.worktrees.createdGeminiDirs[0]), false);
});

test('4. 并发 Helium 与 Neon（worktree / direct）互不污染配置，direct 强停提示检查主工作区', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-concurrent-');
  const wtHarness = createAcpHarness(tmpDir, {
    createServer: (index) => createAcpConfigServer({ sessionId: `sess-${index}` }),
  });
  const heliumRec = createAcpRecorder();
  const neonRec = createAcpRecorder();
  const [heliumOut, neonOut] = await Promise.all([
    wtHarness.start(implementationSpec(tmpDir, 'run-helium', { profile: 'worker' }), heliumRec.ctx).done,
    wtHarness.start(implementationSpec(tmpDir, 'run-neon', { profile: 'agy-expert' }), neonRec.ctx).done,
  ]);
  assert.equal(heliumOut.status, 'completed');
  assert.equal(neonOut.status, 'completed');
  assert.equal(wtHarness.spawns.length, 2);
  assert.deepEqual(
    wtHarness.spawns.map(({ server }) => server.state.setCalls.map((item) => item.value).join('/')).sort(),
    ['gemini-4-neon/xhigh/auto', 'gemini-helium/high/auto'],
  );
  assert.deepEqual([heliumOut.binding.thoughtLevel, neonOut.binding.thoughtLevel], ['high', 'xhigh']);
  assert.ok(heliumRec.records.some((ev) => String(ev.activityText || '').includes('主力 Worker')));
  assert.ok(neonRec.records.some((ev) => String(ev.activityText || '').includes('AGY 专家')));
  assert.notEqual(wtHarness.spawns[0].options.cwd, wtHarness.spawns[1].options.cwd);

  const worktrees = makeFakeWorktrees(tmpDir);
  const dcHarness = createAcpHarness(tmpDir, {
    worktrees,
    createServer: (index) => createAcpConfigServer({
      sessionId: `sess-dc-${index}`,
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `直写结果-${index}` } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    }),
  });
  const hRec = createAcpRecorder();
  const [dhOut, dnOut] = await Promise.all([
    dcHarness.start(directSpec(tmpDir, 'run-dc-helium', { purpose: 'implement', profile: 'worker' }), hRec.ctx).done,
    dcHarness.start(directSpec(tmpDir, 'run-dc-neon', { purpose: 'implement', profile: 'agy-expert' }), createAcpRecorder().ctx).done,
  ]);
  assert.equal(dhOut.status, 'completed');
  assert.equal(dnOut.status, 'completed');
  assert.equal(worktrees.prepareCalls, 0);
  assert.equal(worktrees.inspectCalls, 0);
  assert.equal(dcHarness.spawns[0].options.cwd.toLowerCase(), dcHarness.spawns[1].options.cwd.toLowerCase());
  assert.equal(dhOut.binding.model, 'gemini-helium');
  assert.equal(dhOut.activityText, '主力 Worker 执行完成');
  assert.equal(dhOut.message, '主力 Worker 报告已冻结');
  assert.equal(dnOut.binding.thoughtLevel, 'xhigh');

  const forcedHarness = createAcpHarness(tmpDir, {
    ...FAST_TIMEOUTS,
    worktrees,
    procOpts: { autoEndOnStdinEnd: false, autoEndOnStdinClose: false },
    server: { onPrompt() {} },
    onClientMsg(msg, io, { server }) {
      if (msg.method === 'session/cancel') return;
      server.handler(msg, io);
    },
  });
  const forcedHandle = forcedHarness.start(directSpec(tmpDir, 'run-dc-forced'));
  await waitFor(() => forcedHarness.server.state.promptSeen);
  await forcedHandle.stop();
  const forcedOut = await forcedHandle.done;
  assert.equal(forcedOut.status, 'unknown');
  assert.equal(forcedOut.reason, 'forced_stop');
  assert.ok(forcedOut.activityText.includes('主工作区可能残留未完成改动'));
});

test('5. 跨进程 session/resume：强制重锁配置、keepGeminiDir 保留、resume 失败不降级与缺失持久目录拦截', async (t) => {
  const tmpDir = withTempDir(t, 'agy-overseer-acp-salon-');
  const projRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  const salonGeminiDir = path.join(tmpDir, 'gemini-salon-s1-a');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(salonGeminiDir, { recursive: true });
  fs.writeFileSync(path.join(salonGeminiDir, 'session-state.txt'), 'persisted', 'utf8');

  const cleanedDirs = [];
  const baseWorktrees = makeFakeWorktrees(tmpDir);
  const worktrees = {
    ...baseWorktrees,
    cleanupIsolatedGeminiDir(dir) {
      cleanedDirs.push(dir);
      baseWorktrees.cleanupIsolatedGeminiDir(dir);
    },
  };
  const seenPrompts = [];

  const h1 = createAcpHarness(tmpDir, {
    worktrees,
    resolveExe: async () => 'agy.exe',
    server: {
      sessionId: 'acp-sess-salon-1',
      initial: { model: 'gemini-helium', thought: 'high', mode: 'plan' },
      onPrompt(msg, io) {
        seenPrompts.push(msg.params.prompt[0].text);
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-salon-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '首轮沙龙盲写完成。' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    },
  });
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
  assert.equal(out1.binding.sessionResumed, false);
  assert.equal(out1.binding.sessionDir, salonGeminiDir);
  assert.equal(seenPrompts[0], 'RAW_SALON_PROMPT_TURN_1');
  assert.equal(cleanedDirs.length, 0);
  assert.equal(fs.existsSync(path.join(salonGeminiDir, 'session-state.txt')), true);
  assert.ok(h1.spawns[0].options.args.includes(salonGeminiDir));

  const resumeSetCalls = [];
  const resumeMethods = [];
  const h2 = createAcpHarness(tmpDir, {
    worktrees,
    resolveExe: async () => 'agy.exe',
    onClientMsg(msg, io) {
      resumeMethods.push(msg.method);
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } });
      else if (msg.method === 'session/resume') {
        assert.equal(msg.params.sessionId, 'acp-sess-salon-1');
        assert.deepEqual(msg.params.mcpServers, []);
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
      } else if (msg.method === 'session/set_config_option') {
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
      } else if (msg.method === 'session/prompt') {
        seenPrompts.push(msg.params.prompt[0].text);
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-salon-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '续轮记忆完整保留。' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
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
  assert.equal(out2.binding.mode, 'auto');
  assert.equal(out2.binding.thoughtLevel, 'xhigh');
  assert.equal(out2.binding.sessionResumed, true);
  assert.equal(out2.binding.sessionDir, salonGeminiDir);
  assert.equal(cleanedDirs.length, 0);

  const missingSalonDir = path.join(tmpDir, 'gemini-salon-missing-a');
  const missingNewSalonDir = path.join(tmpDir, 'gemini-salon-missing-new-a');
  let spawnedForMissing = false;
  const adapterMissing = createAgyAcp({
    worktrees,
    resolveExe: async () => 'agy.exe',
    spawnProcess: () => {
      spawnedForMissing = true;
      return createFakeAcpProcess(() => {});
    },
  });
  const outMissing = await adapterMissing.start({
    runId: 'run-salon-missing-dir',
    runsDir,
    project: { projectId: 'dev', root: projRoot },
    input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: 'ignored' },
    rawPrompt: 'RAW_MISSING_DIR_RESUME',
    salonAcp: { geminiDir: missingSalonDir, sessionId: 'acp-sess-salon-1', keepGeminiDir: true },
  }, createAcpRecorder().ctx).done;
  assert.equal(outMissing.status, 'blocked');
  assert.equal(outMissing.reason, 'resume_failed');
  assert.equal(outMissing.preStartBlocked, true);
  assert.equal(spawnedForMissing, false);
  assert.equal(fs.existsSync(missingSalonDir), false);

  const outMissingNew = await adapterMissing.start({
    runId: 'run-salon-missing-new-dir',
    runsDir,
    project: { projectId: 'dev', root: projRoot },
    input: { purpose: 'research', profile: 'agy-expert', isolation: 'direct', prompt: 'ignored' },
    rawPrompt: 'RAW_MISSING_NEW_DIR',
    salonAcp: { geminiDir: missingNewSalonDir, sessionId: null, keepGeminiDir: true },
  }, createAcpRecorder().ctx).done;
  assert.equal(outMissingNew.status, 'failed');
  assert.equal(outMissingNew.reason, 'INVALID_INPUT');
  assert.equal(spawnedForMissing, false);
  assert.equal(fs.existsSync(missingNewSalonDir), false);
});

test('6. 回归 P2-3：attachedWorkspace(kind=worktree) 缺少 baselineCommit 诚实落 unknown / missing_baseline_commit', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-nocommit-');
  const runsDir = path.join(tmpDir, 'runs');
  const wtDir = path.join(tmpDir, 'wt');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  const agyNoCommit = createAgyAcp({
    resolveExe: async () => 'fake-agy.exe',
    worktrees: {
      async attachExistingWorktree(opts) {
        return { attached: true, kind: 'worktree', worktreePath: opts.worktreePath, worktreeCwd: opts.worktreePath, cwdRel: '', checkoutRoot: tmpDir, baseline: { commitRef: null, worktreePath: opts.worktreePath } };
      },
      async freezeReport() {
        throw new Error('缺基线工作树不得静默降级为仅冻结报告');
      },
      cleanupIsolatedGeminiDir() {},
    },
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'a-nc', configOptions: [] } });
      else if (msg.method === 'session/prompt') {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'a-nc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    }),
  });
  const out = await agyNoCommit.start({
    runId: 'a-nc',
    runsDir,
    sessionDir: wtDir,
    keepSessionDir: true,
    project: { projectId: 'p1', root: tmpDir },
    input: { profile: 'worker', isolation: 'worktree', prompt: 'x' },
    workspaceAttach: { worktreePath: wtDir, expectedCheckoutRoot: tmpDir },
  }, createAcpRecorder().ctx).done;
  assert.equal(out.status, 'unknown');
  assert.equal(out.reason, 'missing_baseline_commit');
});

test('7. P0-1 回归：sessionKey 仅与 acpSessionId 成对回显，握手后中途停止亦不丢锁键', async (t) => {
  const tmpDir = withTempDir(t, 'agy-acp-p01-');
  const projRoot = path.join(tmpDir, 'proj');
  const runsDir = path.join(tmpDir, 'runs');
  const sessDir = path.join(tmpDir, 'gemini-case-c1-m1');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(sessDir, { recursive: true });

  const preHandshakeBindings = [];
  let stopNow = null;
  const adapter = createAgyAcp({
    worktrees: makeFakeWorktrees(tmpDir),
    resolveExe: async () => 'agy.exe',
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/new') {
        io.sendToAdapter({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'acp-sess-mid',
            configOptions: [{ id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-helium' }] }],
          },
        });
      } else if (msg.method === 'session/set_config_option') {
        void stopNow?.();
      } else if (msg.method === 'session/close') {
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }),
  });
  const baseRec = createAcpRecorder();
  const handle = adapter.start({
    runId: 'run-p01',
    runsDir,
    project: { projectId: 'dev', root: projRoot },
    input: { purpose: 'research', profile: 'worker', isolation: 'direct', prompt: 'x' },
    sessionDir: sessDir,
    keepSessionDir: true,
    sessionKey: 'agy-dir:case-1:m1',
    sessionMeta: { sessionMode: 'persistent', contextMode: 'full', sessionKey: 'forged-ignored' },
  }, {
    ...baseRec.ctx,
    async record(ev) {
      if (ev?.type === 'bound') preHandshakeBindings.push(ev.binding);
      return baseRec.ctx.record(ev);
    },
  });
  stopNow = () => handle.stop();
  const out = await handle.done;
  assert.ok(preHandshakeBindings.length >= 2);
  for (const b of preHandshakeBindings) {
    assert.equal(b.sessionKey, undefined, '握手前 bound 事件不得提前写入 sessionKey');
    assert.equal(b.acpSessionId, undefined);
    assert.equal(b.sessionMode, 'persistent');
  }
  assert.equal(out.binding.acpSessionId, 'acp-sess-mid');
  assert.equal(out.binding.sessionKey, 'agy-dir:case-1:m1');
  assert.equal(out.binding.sessionResumed, false);
  assert.equal(out.binding.sessionDir, sessDir);
  assert.equal(out.binding.sessionMode, 'persistent');
});
