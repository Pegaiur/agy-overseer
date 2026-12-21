// Hermes ACP 驱动核心单测：挂载通用与 ACP 契约，覆盖会话级隔离、memoryKey、显式 hermesHome、protocol stop、Gateway、死 stdin 与 fail-closed。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createHermesAcp } from '../../../src/adapters/hermes-acp.mjs';
import { buildHermesEnv } from '../../../src/platform/hermes-exe.mjs';
import { runAcpDriverContract } from '../../support/contracts/driver-acp.mjs';
import { runCommonDriverContract } from '../../support/contracts/driver-common.mjs';
import { delay, waitFor, withTempDir } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';
import { createAcpConfigServer, createAcpRecorder, createFakeAcpProcess } from '../../support/fakes/acp-proc.mjs';

const FAST_TIMEOUTS = {
  cancelGraceMs: 40,
  closeGraceMs: 40,
  forceKillBudgetMs: 80,
  cleanupBudgetMs: 40,
  totalStopBudgetMs: 220,
};

function makeHermesSpec(runsDir, projectRoot, runId, extra = {}) {
  return {
    runId,
    runsDir,
    project: { projectId: 'dev', root: projectRoot },
    input: { purpose: 'research', isolation: 'direct', prompt: 'hi', ...(extra.input || {}) },
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'input')),
  };
}

const okProbe = async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] });

runCommonDriverContract((scenario, h) => {
  if (scenario === 'missing-cli') {
    let spawned = 0;
    const drv = createHermesAcp({
      ...FAST_TIMEOUTS,
      probeExe: async () => ({ available: false, exe: null, reason: 'executable_not_found', warnings: ['hermes_not_installed'] }),
      spawnProcess: () => {
        spawned += 1;
        throw new Error('不应启动');
      },
    });
    return {
      probe: () => drv.probe(),
      start: (ctx) => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-cc-miss'), ctx),
      expectBlocked: true,
      expectedStartReason: 'executable_not_found',
      expectedMissingWarnings: ['hermes_not_installed'],
      getSpawnCount: () => spawned,
    };
  }
  if (scenario === 'capabilities') {
    return { capabilities: createHermesAcp({ probeExe: okProbe }).capabilities };
  }
  if (scenario === 'before-send-order') {
    const server = createAcpConfigServer({
      sessionId: 'h-cc-bs',
      options: [],
      onPrompt(msg, io) {
        h.markPromptSent();
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-cc-bs', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    });
    const drv = createHermesAcp({ ...FAST_TIMEOUTS, probeExe: okProbe, spawnProcess: () => createFakeAcpProcess(server.handler) });
    return { start: (ctx) => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-cc-bs'), ctx) };
  }
  if (scenario === 'source-changes-no-leak') {
    let capturedPrompt = '';
    const server = createAcpConfigServer({
      sessionId: 'h-cc-src',
      options: [],
      onPrompt(msg, io) {
        capturedPrompt = (msg.params?.prompt || []).map((b) => b.text || '').join('\n');
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-cc-src', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reviewed' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    });
    const drv = createHermesAcp({ ...FAST_TIMEOUTS, probeExe: okProbe, spawnProcess: () => createFakeAcpProcess(server.handler) });
    return {
      start: (ctx) => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-cc-src', {
        input: { purpose: 'review', isolation: 'direct', prompt: '盲审', sourceRunId: h.sourceRun.runId, sourceMode: 'changes' },
        sourceRun: h.sourceRun,
      }), ctx),
      startMissingSource: (ctx) => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-cc-src-miss', {
        input: { purpose: 'review', isolation: 'direct', prompt: '盲审', sourceRunId: 'missing-id', sourceMode: 'changes' },
        sourceRun: null,
      }), ctx),
      getCapturedPrompt: () => capturedPrompt,
    };
  }
  if (scenario === 'pre-send-failure') {
    let proc = null;
    const drv = createHermesAcp({
      ...FAST_TIMEOUTS,
      probeExe: okProbe,
      spawnProcess: () => {
        proc = createFakeAcpProcess((msg, io) => {
          if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-cc-fail' } });
        });
        return proc;
      },
    });
    return {
      start: (ctx) => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-cc-fail'), {
        ...ctx,
        async beforeSend(binding) {
          await ctx.beforeSend(binding);
          proc.child.stdin.destroy();
        },
      }),
    };
  }
  if (scenario === 'unverified-stop') {
    let promptSeen = false;
    const drv = createHermesAcp({
      ...FAST_TIMEOUTS,
      probeExe: okProbe,
      spawnProcess: () => createFakeAcpProcess((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: { gateway: true } } });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-cc-gw' } });
        else if (msg.method === 'session/prompt') promptSeen = true;
      }, { finalEvidence: { exitSeen: false, closeSeen: false, residualRisk: 'kill_timeout' } }),
    });
    return {
      start: (ctx) => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-cc-gw'), ctx),
      triggerStop: async (handle) => {
        await waitFor(() => promptSeen);
        await handle.stop();
      },
    };
  }
  if (scenario === 'idempotent-dispose') {
    let promptSeen = false;
    let promptId = null;
    let stopCalls = 0;
    let closeRpcCalls = 0;
    const drv = createHermesAcp({
      ...FAST_TIMEOUTS,
      probeExe: okProbe,
      spawnProcess: () => {
        const proc = createFakeAcpProcess((msg, io) => {
          if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-cc-disp' } });
          else if (msg.method === 'session/prompt') {
            promptSeen = true;
            promptId = msg.id;
          } else if (msg.method === 'session/cancel' && promptId !== null) {
            io.sendToAdapter({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'cancelled' } });
          } else if (msg.method === 'session/close') {
            closeRpcCalls += 1;
            io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
        const origStop = proc.stop.bind(proc);
        const origDispose = proc.dispose.bind(proc);
        proc.stop = (opts) => {
          stopCalls += 1;
          return origStop(opts);
        };
        proc.dispose = (opts) => {
          stopCalls += 1;
          return origDispose(opts);
        };
        return proc;
      },
    });
    return {
      start: (ctx) => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-cc-disp'), ctx),
      waitReady: () => waitFor(() => promptSeen),
      getTeardownCount: () => ({ procStop: stopCalls, closeRpc: closeRpcCalls }),
    };
  }
  throw new Error(`未知契约场景：${scenario}`);
}, { driverId: 'hermes-acp', name: 'hermes-acp', expectedStopMode: 'protocol' });

runAcpDriverContract((scenario, h) => {
  if (scenario === 'mcp-new' || scenario === 'mcp-default' || scenario === 'mcp-resume-ok' || scenario === 'mcp-resume-fail') {
    const server = createAcpConfigServer({
      sessionId: h.resumeSessionId || 'h-ac-mcp',
      options: [],
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: h.resumeSessionId || 'h-ac-mcp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    });
    const handler = scenario === 'mcp-resume-fail'
      ? (msg, io) => {
          server.state.methods.push(msg.method);
          if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          else if (msg.method === 'session/resume') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'expired' } });
        }
      : server.handler;
    const drv = createHermesAcp({ ...FAST_TIMEOUTS, probeExe: okProbe, spawnProcess: () => createFakeAcpProcess(handler) });
    return {
      start: () => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, `h-ac-${scenario}`, {
        ...(h.mcpServers !== undefined ? { mcpServers: h.mcpServers } : {}),
        ...(h.resumeSessionId ? { resumeSessionId: h.resumeSessionId } : {}),
      }), h.recorder.ctx),
      getSeenMcpServers: () => (h.resumeSessionId ? server.state.resumeMcpServers : server.state.newMcpServers),
      getMethods: () => server.state.methods,
    };
  }
  if (scenario === 'end-turn-latch') {
    const closeGate = createGate();
    const server = createAcpConfigServer({
      sessionId: 'h-ac-latch',
      options: [],
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-ac-latch', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '终稿已完' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
      onClose() {
        closeGate.enter();
      },
      onCancel() {},
    });
    const drv = createHermesAcp({
      ...FAST_TIMEOUTS,
      probeExe: okProbe,
      spawnProcess: () => createFakeAcpProcess(server.handler, { autoEndOnStdinEnd: false, closeOnExit: true }),
    });
    return {
      start: (ctx) => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-ac-latch'), ctx),
      waitCloseEntered: () => closeGate.entered,
      getCancelCount: () => server.state.cancelCount,
    };
  }
  if (scenario === 'stop-evidence-clean' || scenario === 'stop-evidence-incomplete') {
    let promptSeen = false;
    const isClean = scenario === 'stop-evidence-clean';
    const server = createAcpConfigServer({
      sessionId: `h-ac-ev-${isClean ? 'ok' : 'bad'}`,
      options: [],
      onPrompt(msg, io) {
        promptSeen = true;
        if (isClean) {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-ac-ev-ok', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      },
    });
    const drv = createHermesAcp({
      ...FAST_TIMEOUTS,
      probeExe: okProbe,
      spawnProcess: () => createFakeAcpProcess(
        server.handler,
        isClean ? {} : { autoEndOnStdinEnd: false, finalEvidence: { exitSeen: false, closeSeen: false, residualRisk: 'kill_timeout' } },
      ),
    });
    return {
      start: () => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, `h-ac-ev-${isClean ? 'ok' : 'bad'}`), h.recorder.ctx),
      waitPromptSeen: () => waitFor(() => promptSeen),
    };
  }
  if (scenario === 'permission-fail-closed') {
    let permissionOutcome = null;
    const drv = createHermesAcp({
      ...FAST_TIMEOUTS,
      probeExe: okProbe,
      spawnProcess: () => createFakeAcpProcess((msg, io) => {
        if (!msg.method && msg.id === 'h-perm-fc') {
          permissionOutcome = msg.result?.outcome;
          return;
        }
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-ac-perm' } });
        else if (msg.method === 'session/prompt') {
          setImmediate(() => {
            io.sendToAdapter({
              jsonrpc: '2.0',
              id: 'h-perm-fc',
              method: 'session/request_permission',
              params: { sessionId: 'h-ac-perm', options: [{ optionId: 'allow-1', kind: 'allow_once' }, { optionId: 'deny-1', kind: 'reject_once' }] },
            });
          });
        } else if (msg.method === 'session/cancel') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          io.finishExit(0);
        }
      }),
    });
    return {
      start: () => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-ac-perm'), h.recorder.ctx),
      getPermissionOutcome: () => permissionOutcome,
    };
  }
  if (scenario === 'requested-observed-split') {
    const server = createAcpConfigServer({
      sessionId: 'h-ac-ro',
      options: [{ id: 'model', currentValue: h.observedModel, options: [{ value: h.observedModel }] }],
      onPrompt(msg, io) {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-ac-ro', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      },
    });
    const drv = createHermesAcp({ ...FAST_TIMEOUTS, probeExe: okProbe, spawnProcess: () => createFakeAcpProcess(server.handler) });
    return {
      start: () => drv.start(makeHermesSpec(h.runsDir, h.projectRoot, 'h-ac-ro', {
        executionProfile: { workerId: 'custom-hermes', model: h.requestedModel, effort: h.requestedEffort },
      }), h.recorder.ctx),
    };
  }
  throw new Error(`未知 ACP 契约场景：${scenario}`);
}, { driverId: 'hermes-acp', name: 'hermes-acp' });

test('1. Hermes 隔离环境（默认继承 HERMES_HOME + HERMES_IGNORE_RULES/ACCEPT_HOOKS=1）、显式 hermesHome 覆写、UNC 拒绝与 preStartBlocked', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-hermes-drv-');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  const emptyDataDir = path.join(tmpDir, 'never-created-data');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const srcFailOut = await createHermesAcp({
    ...FAST_TIMEOUTS,
    probeExe: okProbe,
    spawnProcess: () => { throw new Error('来源校验失败不得起进程'); },
  }).start(makeHermesSpec(runsDir, projRoot, 'h-src-fail', {
    sourceContext: { ok: false, reason: 'blind_review_pending', message: '来源处于盲审封存中' },
  }), createAcpRecorder().ctx).done;
  assert.equal(srcFailOut.status, 'blocked');
  assert.equal(srcFailOut.reason, 'blind_review_pending');
  assert.equal(srcFailOut.preStartBlocked, true);

  const preSpawnOut = await createHermesAcp({
    ...FAST_TIMEOUTS,
    probeExe: okProbe,
    spawnProcess: () => {
      const err = new Error('ENOENT fake-hermes');
      err.code = 'executable_not_found';
      throw err;
    },
  }).start(makeHermesSpec(runsDir, projRoot, 'h-prespawn-block'), createAcpRecorder().ctx).done;
  assert.equal(preSpawnOut.status, 'blocked');
  assert.equal(preSpawnOut.reason, 'executable_not_found');
  assert.equal(preSpawnOut.preStartBlocked, true);

  let seenEnv = null;
  let seenPrompt = '';
  const okDrv = createHermesAcp({
    ...FAST_TIMEOUTS,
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
    probeExe: okProbe,
    spawnProcess: (opts) => {
      seenEnv = opts.env;
      return createFakeAcpProcess((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } });
        else if (msg.method === 'session/new') {
          io.sendToAdapter({
            jsonrpc: '2.0',
            id: msg.id,
            result: { sessionId: 'h-sess-1', configOptions: [{ id: 'model', currentValue: 'hermes-other-model', options: [{ value: 'hermes-other-model' }] }] },
          });
        } else if (msg.method === 'session/prompt') {
          seenPrompt = msg.params.prompt[0].text;
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hermes 分析完成' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      });
    },
  });
  const okOut = await okDrv.start(makeHermesSpec(runsDir, projRoot, 'h-ok', {
    dataDir: emptyDataDir,
    caseId: 'case-1',
    memberId: 'hermes-1',
    executionProfile: { workerId: 'custom-hermes', label: 'Hermes 顾问', model: 'hermes-req-model', effort: 'high', memoryScope: 'case' },
    input: { purpose: 'research', isolation: 'direct', prompt: '分析架构' },
  }), createAcpRecorder().ctx).done;
  assert.equal(okOut.status, 'completed');
  assert.equal(seenEnv.AGY_OVERSEER_WORKER_ROLE, 'hermes');
  assert.equal(seenEnv.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(seenEnv.PLUGIN_DATA, undefined);
  assert.equal(seenEnv.HERMES_HOME, 'C:\\Users\\real\\.hermes');
  assert.equal(seenEnv.LOCALAPPDATA, 'C:\\Users\\real\\AppData\\Local');
  assert.equal(seenEnv.APPDATA, 'C:\\Users\\real\\AppData\\Roaming');
  assert.equal(seenEnv.USERPROFILE, 'C:\\Users\\real');
  assert.equal(seenEnv.HERMES_IGNORE_RULES, '1');
  assert.equal(seenEnv.HERMES_ACCEPT_HOOKS, '1');
  assert.equal(Object.hasOwn(seenEnv, 'hermes_ignore_rules'), false);
  assert.equal(fs.existsSync(path.join(emptyDataDir, 'hermes')), false);
  assert.ok(okOut.binding.memoryKey.startsWith('hermes:case:'));
  assert.equal(okOut.binding.memoryScope, 'case');
  assert.equal(Object.hasOwn(okOut.binding, 'hermesHome'), false);
  assert.equal(seenPrompt, '分析架构');
  assert.ok(okOut.result.warnings.includes('config_drift'));

  const explicitHome = path.join(tmpDir, 'explicit-hermes-home');
  let explicitEnv = null;
  const explicitDrv = createHermesAcp({
    ...FAST_TIMEOUTS,
    baseEnv: { hermes_home: 'C:\\Users\\real\\.hermes' },
    probeExe: okProbe,
    spawnProcess: (opts) => {
      explicitEnv = opts.env;
      return createFakeAcpProcess((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-exp' } });
        else if (msg.method === 'session/prompt') {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-exp', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      });
    },
  });
  const expOut = await explicitDrv.start(makeHermesSpec(runsDir, projRoot, 'h-exp', { hermesHome: explicitHome }), createAcpRecorder().ctx).done;
  assert.equal(expOut.status, 'completed');
  assert.equal(fs.existsSync(explicitHome), true);
  assert.equal(explicitEnv.HERMES_HOME.toLowerCase(), explicitHome.toLowerCase());
  assert.equal(Object.hasOwn(explicitEnv, 'hermes_home'), false);
  assert.equal(expOut.binding.hermesHome.toLowerCase(), explicitHome.toLowerCase());

  const badHomeOut = await explicitDrv.start(makeHermesSpec(runsDir, projRoot, 'h-bad-home', { hermesHome: '\\\\server\\share\\hermes' }), createAcpRecorder().ctx).done;
  assert.equal(badHomeOut.status, 'failed');
  assert.equal(badHomeOut.reason, 'INVALID_INPUT');

  const builtNoOverride = buildHermesEnv({ LOCALAPPDATA: 'L', HERMES_HOME: 'U', HERMES_IGNORE_RULES: '0' });
  assert.equal(builtNoOverride.HERMES_HOME, 'U');
  assert.equal(builtNoOverride.HERMES_IGNORE_RULES, '1');
  assert.equal(builtNoOverride.HERMES_ACCEPT_HOOKS, '1');
});

test('2. Hermes 干净取消、失联 unknown、Gateway 停稳不明、无 caseId 回落 run、prepare 有界等待与缺基线提交', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-hermes-life-');
  const dataDir = path.join(tmpDir, 'data');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  const wtDir = path.join(tmpDir, 'wt');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  // 干净取消 -> cancelled
  let cancelPromptId = null;
  const cancelDrv = createHermesAcp({
    ...FAST_TIMEOUTS,
    probeExe: okProbe,
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-c' } });
      else if (msg.method === 'session/prompt') cancelPromptId = msg.id;
      else if (msg.method === 'session/cancel' && cancelPromptId !== null) io.sendToAdapter({ jsonrpc: '2.0', id: cancelPromptId, result: { stopReason: 'cancelled' } });
      else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    }),
  });
  const cancelHandle = cancelDrv.start(makeHermesSpec(runsDir, projRoot, 'h-cancel', { input: { purpose: 'research', isolation: 'direct', prompt: 'wait' } }), createAcpRecorder().ctx);
  await waitFor(() => cancelPromptId !== null);
  await cancelHandle.stop();
  const cancelOut = await cancelHandle.done;
  assert.equal(cancelOut.status, 'cancelled');
  assert.equal(cancelOut.reason, 'cancelled');

  // 失联 -> honest unknown
  let dropPromptSeen = false;
  const dropOut = await createHermesAcp({
    ...FAST_TIMEOUTS,
    probeExe: okProbe,
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-drop' } });
      else if (msg.method === 'session/prompt') {
        dropPromptSeen = true;
        setTimeout(() => io.finishExit(1), 15);
      }
    }),
  }).start(makeHermesSpec(runsDir, projRoot, 'h-drop'), createAcpRecorder().ctx).done;
  assert.equal(dropPromptSeen, true);
  assert.equal(dropOut.status, 'unknown');

  // Gateway -> honest unknown / gateway_quiescence_unverified
  let gwPromptId = null;
  const gwHandle = createHermesAcp({
    ...FAST_TIMEOUTS,
    probeExe: okProbe,
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: { gateway: true } } });
      else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-gw' } });
      else if (msg.method === 'session/prompt') gwPromptId = msg.id;
      else if (msg.method === 'session/cancel' && gwPromptId !== null) io.sendToAdapter({ jsonrpc: '2.0', id: gwPromptId, result: { stopReason: 'cancelled' } });
      else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    }),
  }).start(makeHermesSpec(runsDir, projRoot, 'h-gw'), createAcpRecorder().ctx);
  await waitFor(() => gwPromptId !== null);
  await gwHandle.stop();
  const gwOut = await gwHandle.done;
  assert.equal(gwOut.status, 'unknown');
  assert.equal(gwOut.reason, 'gateway_quiescence_unverified');
  assert.ok(gwOut.result.warnings.includes('gateway_quiescence_unverified'));

  // 无 caseId 回落 'run'
  let seenScopeEnv = null;
  const scopeOut = await createHermesAcp({
    ...FAST_TIMEOUTS,
    dataDir,
    probeExe: okProbe,
    spawnProcess: (opts) => {
      seenScopeEnv = opts.env;
      return createFakeAcpProcess((msg, io) => {
        if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
        else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hs-run' } });
        else if (msg.method === 'session/prompt') {
          io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'hs-run', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      });
    },
  }).start(makeHermesSpec(runsDir, projRoot, 'h-no-case'), createAcpRecorder().ctx).done;
  assert.equal(scopeOut.status, 'completed');
  assert.equal(scopeOut.binding.memoryScope, 'run');
  assert.ok(scopeOut.binding.memoryKey.startsWith('hermes:run:'));
  assert.equal(Object.hasOwn(scopeOut.binding, 'hermesHome'), false);
  assert.equal(seenScopeEnv.HERMES_IGNORE_RULES, '1');
  assert.equal(seenScopeEnv.HERMES_ACCEPT_HOOKS, '1');
  assert.equal(fs.existsSync(path.join(dataDir, 'hermes')), false);

  // finalizeAndStop 有界等待在途 preparePromise
  let releasePrepare;
  const slowHandle = createHermesAcp({
    ...FAST_TIMEOUTS,
    probeExe: okProbe,
    worktrees: { prepareWorktree: () => new Promise((resolve) => { releasePrepare = resolve; }) },
    spawnProcess: () => { throw new Error('不应进入 spawn'); },
  }).start(makeHermesSpec(runsDir, projRoot, 'h-slow-prep', { input: { purpose: 'implement', isolation: 'worktree', prompt: 'slow prep' } }), createAcpRecorder().ctx);
  await waitFor(() => typeof releasePrepare === 'function');
  await slowHandle.stop();
  const slowOut = await slowHandle.done;
  assert.equal(slowOut.status, 'unknown');
  assert.equal(slowOut.reason, 'prepare_stop_timeout');
  releasePrepare({ worktreePath: wtDir, worktreeCwd: wtDir, baseline: { commitRef: 'abc' } });

  // attachedWorkspace(kind='worktree') 缺基线提交 -> honest unknown / missing_baseline_commit
  const noCommitOut = await createHermesAcp({
    ...FAST_TIMEOUTS,
    probeExe: okProbe,
    worktrees: {
      async attachExistingWorktree(opts) {
        return { attached: true, kind: 'worktree', worktreePath: opts.worktreePath, worktreeCwd: opts.worktreePath, cwdRel: '', checkoutRoot: projRoot, baseline: { commitRef: null, worktreePath: opts.worktreePath } };
      },
      async freezeReport() { throw new Error('缺基线工作树不得静默降级为仅冻结报告'); },
    },
    spawnProcess: () => createFakeAcpProcess((msg, io) => {
      if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-nc' } });
      else if (msg.method === 'session/prompt') {
        io.sendToAdapter({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'h-nc', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } });
        io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      } else if (msg.method === 'session/close') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
    }),
  }).start(makeHermesSpec(runsDir, projRoot, 'h-nc', {
    input: { purpose: 'implement', isolation: 'worktree', prompt: 'x' },
    workspaceAttach: { worktreePath: wtDir, expectedCheckoutRoot: projRoot },
  }), createAcpRecorder().ctx).done;
  assert.equal(noCommitOut.status, 'unknown');
  assert.equal(noCommitOut.reason, 'missing_baseline_commit');
});

test('3. 回归 P1-5 & Batch A #1a（短 DI 超时）：Hermes stdin 断开零未处理拒绝且注入 ovsr-peer 仍保持 fail-closed', async (t) => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  const tmpDir = withTempDir(t, 'ovsr-hermes-fast-');
  const runsDir = path.join(tmpDir, 'runs');
  const projRoot = path.join(tmpDir, 'proj');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(projRoot, { recursive: true });

  try {
    let deadProc = null;
    const deadStdinOut = await createHermesAcp({
      ...FAST_TIMEOUTS,
      probeExe: okProbe,
      spawnProcess: () => {
        deadProc = createFakeAcpProcess((msg, io) => {
          if (msg.method === 'initialize') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          else if (msg.method === 'session/new') io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'h-dead-stdin' } });
        });
        return deadProc;
      },
    }).start(makeHermesSpec(runsDir, projRoot, 'h-dead-stdin'), {
      ...createAcpRecorder().ctx,
      async beforeSend() {
        deadProc.child.stdin.destroy();
      },
    }).done;
    assert.equal(deadStdinOut.status, 'failed');
    assert.equal(deadStdinOut.reason, 'stdin_error');
    await delay(20);
    assert.equal(unhandled.length, 0);

    const validPeerMcp = [{ name: 'ovsr-peer', command: 'node', args: ['run-mcp.mjs', '--mode=peer', '--peer-port=45678', '--peer-instance-id=inst-1', '--peer-run-id=run-1', '--peer-token=deadbeef'], env: [] }];
    const validRawInput = { ServerName: 'ovsr-peer', ToolName: 'ask_peer', Arguments: { to: 'beta', question: 'ping', refs: ['1'] } };
    let hermesPermOutcome = null;
    const hermesOut = await createHermesAcp({
      ...FAST_TIMEOUTS,
      probeExe: okProbe,
      spawnProcess: () => createFakeAcpProcess((msg, io) => {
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
                options: [{ optionId: 'allow-1', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' }],
              },
            });
          });
        } else if (msg.method === 'session/cancel') {
          io.sendToAdapter({ jsonrpc: '2.0', id: msg.id, result: {} });
          io.finishExit(0);
        }
      }),
    }).start(makeHermesSpec(runsDir, projRoot, 'h-perm-run', { mcpServers: validPeerMcp }), createAcpRecorder().ctx).done;
    assert.deepEqual(hermesPermOutcome, { outcome: 'cancelled' });
    assert.equal(hermesOut.status, 'blocked');
    assert.equal(hermesOut.reason, 'interaction_unavailable');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
