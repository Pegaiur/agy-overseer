// Codex GPT 模型配置与临时模式单测：ephemeral 语义、显式 model/effort 三态 patch、model/rerouted 缓冲与异常保留及 parseExecutionSnapshot。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCodexGpt } from '../../../src/adapters/codex-gpt.mjs';
import { parseExecutionSnapshot } from '../../../src/shared/workers.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createAcpRecorder } from '../../support/fakes/acp-proc.mjs';
import { DEFAULT_CODEX_POLICY, createCodexRpcMock } from '../../support/fakes/codex-rpc.mjs';

function applyBindingPatch(prev, patch) {
  const next = { ...prev };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v !== undefined) next[k] = v;
  }
  return next;
}

function completeTurnDelayed(turnId) {
  return (_params, { emit }) => {
    setTimeout(() => {
      emit('turn/completed', {
        turnId,
        turn: { id: turnId, status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'ok' }] },
      });
    }, 5);
    return { turn: { id: turnId } };
  };
}

test('ephemeral 模式跳过 project/list 与 thread/name/set、透传 ephemeral:true 并省略 codex:// 死链证据', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-eph-');
  const runsDir = path.join(tmpDir, 'runs');
  let connRef = null;
  const adapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      connRef = createCodexRpcMock({
        'project/list': new Error('ephemeral 模式严禁调用 project/list'),
        'thread/name/set': new Error('ephemeral 模式严禁调用 thread/name/set'),
        'thread/start': (params) => {
          assert.equal(params.ephemeral, true);
          assert.equal('projectId' in params, false);
          return {
            ...DEFAULT_CODEX_POLICY,
            thread: { id: 'th-ephemeral-001', cwd: tmpDir, ephemeral: true, projectId: 'should-ignore' },
          };
        },
        'turn/start': (_params, { emit }) => {
          queueMicrotask(() => {
            emit('item/completed', {
              threadId: 'th-ephemeral-001',
              turnId: 'turn-eph-1',
              item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'PROBE_OK' },
            });
            emit('turn/completed', { threadId: 'th-ephemeral-001', turnId: 'turn-eph-1', turn: { id: 'turn-eph-1', status: 'completed' } });
          });
          return { turn: { id: 'turn-eph-1' } };
        },
      }, { threadId: 'th-ephemeral-001' });
      return connRef;
    },
  });

  const rec = createAcpRecorder();
  const out = await adapter.start({
    runId: 'run-eph-1',
    runsDir,
    ephemeral: true,
    project: { projectId: 'dev', root: tmpDir, desktopProjectId: 'desk-dev' },
    input: { purpose: 'research', title: '烟测标题', prompt: 'Reply PROBE_OK', ephemeral: true },
  }, rec.ctx).done;

  assert.equal(out.status, 'completed');
  assert.equal(out.binding.ephemeral, true);
  assert.equal(out.binding.threadId, 'th-ephemeral-001');
  assert.equal(out.binding.desktopProjectId, undefined);
  assert.equal(out.result.warnings, undefined);
  assert.equal(out.result.evidence.some((e) => e.kind === 'thread' || String(e.locator || '').startsWith('codex://')), false);
  assert.equal(out.result.evidence.some((e) => e.kind === 'report'), true);
  assert.equal(connRef.sentRequests.some((r) => r.method === 'project/list'), false);
  assert.equal(connRef.sentRequests.some((r) => r.method === 'thread/name/set'), false);
  assert.equal(rec.records.find((r) => r.type === 'bound').binding.ephemeral, true);
  assert.equal(connRef.closeCalls, 1);
});

test('ephemeral 被服务端拒绝时阻断 turn/start、省略字段不误杀，异常文案不指引 Codex Desktop', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-eph-reject-');
  const runsDir = path.join(tmpDir, 'runs');

  let rejectConn = null;
  const rejectAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => {
      rejectConn = createCodexRpcMock({
        initialize: {},
        'thread/start': (params) => {
          assert.equal(params.ephemeral, true);
          return {
            ...DEFAULT_CODEX_POLICY,
            thread: { id: 'th-forced-persist-01', cwd: tmpDir, ephemeral: false, projectId: 'desk-proj-1' },
          };
        },
      }, { useDefaults: false, onUnexpected: (method) => { throw new Error('ephemeral 被服务端拒绝后严禁继续调用 ' + method); } });
      return rejectConn;
    },
  });
  const rejectOut = await rejectAdapter.start({
    runId: 'run-eph-rejected',
    runsDir,
    ephemeral: true,
    project: { projectId: 'dev', root: tmpDir },
    input: { purpose: 'research', title: '临时降级拦截', prompt: '不得投递', ephemeral: true },
  }, createAcpRecorder().ctx).done;
  assert.equal(rejectOut.status, 'failed');
  assert.equal(rejectOut.reason, 'ephemeral_unsupported');
  assert.equal(rejectOut.binding.threadId, 'th-forced-persist-01');
  assert.equal(rejectOut.binding.ephemeral, false);
  assert.equal(rejectOut.binding.desktopProjectId, 'desk-proj-1');
  assert.match(rejectOut.message, /ephemeral=false|持久线程/);
  assert.equal(rejectConn.sentRequests.some((r) => r.method === 'turn/start'), false);
  assert.equal(rejectConn.sentRequests.some((r) => r.method === 'mcpServerStatus/list'), false);
  assert.equal(rejectConn.closeCalls, 1);

  const omitAdapter = createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      'project/list': new Error('unexpected rpc project/list'),
      'thread/name/set': new Error('unexpected rpc thread/name/set'),
    }, { threadId: 'th-eph-omit', cwd: tmpDir, turnId: 'turn-omit-1', completeTurn: true, finalText: 'OMIT_OK' }),
  });
  const omitOut = await omitAdapter.start({
    runId: 'run-eph-omit',
    runsDir,
    ephemeral: true,
    project: { projectId: 'dev', root: tmpDir },
    input: { purpose: 'research', title: '省略ephemeral放行', prompt: '测试', ephemeral: true },
  }, createAcpRecorder().ctx).done;
  assert.equal(omitOut.status, 'completed');
  assert.equal(omitOut.binding.ephemeral, true);

  const dropEphOut = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    idleProbeMs: 5_000,
    maxRunMs: 10_000,
    connect: () => createCodexRpcMock({
      'project/list': new Error('unexpected rpc project/list'),
      'thread/name/set': new Error('unexpected rpc thread/name/set'),
      'thread/start': { ...DEFAULT_CODEX_POLICY, thread: { id: 'th-eph-drop', cwd: tmpDir, ephemeral: true } },
      'turn/start': (_params, { disconnect }) => {
        setTimeout(() => disconnect('eof'), 10);
        return { turn: { id: 'turn-eph-drop' } };
      },
    }, { threadId: 'th-eph-drop', cwd: tmpDir }),
  }).start({
    runId: 'run-eph-drop',
    runsDir,
    ephemeral: true,
    project: { projectId: 'dev', root: tmpDir },
    input: { purpose: 'research', title: '临时断线文案', prompt: '测试', ephemeral: true },
  }, createAcpRecorder().ctx).done;
  assert.equal(dropEphOut.status, 'unknown');
  assert.equal(dropEphOut.reason, 'connection_lost');
  assert.equal(dropEphOut.activityText.includes('请打开 Codex Desktop 核查'), false);
  assert.match(dropEphOut.activityText, /临时模式未持久化至 Codex Desktop，无持久现场可回看/);

  const timeoutEphOut = await createCodexGpt({
    resolveExe: () => 'fake-codex.exe',
    idleProbeMs: 25,
    maxSilentProbes: 0,
    maxRunMs: 500,
    connect: () => createCodexRpcMock({
      'project/list': new Error('unexpected rpc project/list'),
      'thread/name/set': new Error('unexpected rpc thread/name/set'),
      'thread/start': { ...DEFAULT_CODEX_POLICY, thread: { id: 'th-eph-to', cwd: tmpDir, ephemeral: true } },
    }, { threadId: 'th-eph-to', cwd: tmpDir, turnId: 'turn-eph-to' }),
  }).start({
    runId: 'run-eph-timeout',
    runsDir,
    ephemeral: true,
    project: { projectId: 'dev', root: tmpDir },
    input: { purpose: 'research', title: '临时超时文案', prompt: '测试', ephemeral: true },
  }, createAcpRecorder().ctx).done;
  assert.equal(timeoutEphOut.status, 'unknown');
  assert.equal(timeoutEphOut.reason, 'turn_timeout');
  assert.equal(timeoutEphOut.activityText.includes('请打开 Codex Desktop 核查'), false);
  assert.match(timeoutEphOut.activityText, /临时模式未持久化至 Codex Desktop，无持久现场可回看/);
});

test('显式 model/effort 透传、resume 顺序与回读失配披露及连续性核验优先级', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-profile-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  await t.test('thread/start 透传 model、allowProviderModelFallback:false 与 config.model_reasoning_effort', async () => {
    let startParams = null;
    let readParams = null;
    let turnParams = null;
    const adapter = createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        'thread/start': (params) => {
          startParams = params;
          return { ...DEFAULT_CODEX_POLICY, model: 'gpt-5.4', reasoningEffort: 'xhigh', thread: { id: 'thr-start', cwd: 'W:\\dev' } };
        },
        'thread/read': (params) => {
          readParams = params;
          return { thread: { id: 'thr-start', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'xhigh' } };
        },
        'turn/start': (params, { emit }) => {
          turnParams = params;
          queueMicrotask(() => {
            emit('item/completed', { turnId: 'trn-1', item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'ok' } });
            emit('turn/completed', { turnId: 'trn-1', turn: { id: 'trn-1', status: 'completed' } });
          });
          return { turn: { id: 'trn-1' } };
        },
      }, { threadId: 'thr-start', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' }),
    });
    const out = await adapter.start({
      runId: 'run-start-prof',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', title: '显式配置启动', prompt: 'hi' },
    }, createAcpRecorder().ctx).done;
    assert.equal(out.status, 'completed');
    assert.equal(startParams.model, 'gpt-5.4');
    assert.equal(startParams.allowProviderModelFallback, false);
    assert.deepEqual(startParams.config, { model_reasoning_effort: 'xhigh' });
    assert.equal(readParams.includeTurns, false);
    assert.equal(turnParams.model, 'gpt-5.4');
    assert.equal(turnParams.effort, 'xhigh');
  });

  await t.test('thread/resume 缺 cwd/projectRoot 不阻断，且 assertCurrent 严格先于 thread/settings/update', async () => {
    let settingsCalled = false;
    const noDirOut = await createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        initialize: {},
        'thread/resume': { thread: { id: 'thr-no-dir' } },
        'thread/settings/update': () => { settingsCalled = true; return {}; },
        'thread/read': { thread: { id: 'thr-no-dir', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'high' } },
        'turn/start': completeTurnDelayed('t-nodir'),
      }, { useDefaults: false }),
    }).start({
      runId: 'run-no-dir-ok',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'high' },
      input: { purpose: 'review', title: '缺目录放行', prompt: 'hi', threadId: 'thr-no-dir' },
    }, createAcpRecorder().ctx).done;
    assert.equal(noDirOut.status, 'completed');
    assert.equal(settingsCalled, true);

    const resumeOrder = [];
    let settingsParams = null;
    const rec = createAcpRecorder();
    const orderOut = await createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        initialize: () => { resumeOrder.push('initialize'); return {}; },
        'thread/resume': () => {
          resumeOrder.push('thread/resume');
          return { model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-res', cwd: 'W:\\dev' } };
        },
        'thread/settings/update': (params) => { resumeOrder.push('thread/settings/update'); settingsParams = params; return {}; },
        'thread/read': (params) => {
          resumeOrder.push('thread/read');
          assert.equal(params.includeTurns, true);
          return { thread: { id: 'thr-res', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'xhigh', turns: [{ id: 'prev-t1', status: 'completed' }] } };
        },
        'turn/start': (_params, { emit }) => {
          resumeOrder.push('turn/start');
          queueMicrotask(() => {
            emit('item/completed', { turnId: 'trn-2', item: { id: 'm1', type: 'agentMessage', phase: 'final_answer', text: 'resumed' } });
            emit('turn/completed', { turnId: 'trn-2', turn: { id: 'trn-2', status: 'completed' } });
          });
          return { turn: { id: 'trn-2' } };
        },
      }, { useDefaults: false }),
    }).start({
      runId: 'run-res-order',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      expectedLastTurnId: 'prev-t1',
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', title: '顺序校验', prompt: 'hi', threadId: 'thr-res' },
    }, { ...rec.ctx, assertCurrent() { resumeOrder.push('assertCurrent'); } }).done;
    assert.equal(orderOut.status, 'completed');
    assert.deepEqual(settingsParams, { threadId: 'thr-res', effort: 'xhigh' });
    const assertIdx = resumeOrder.indexOf('assertCurrent');
    const updateIdx = resumeOrder.indexOf('thread/settings/update');
    assert.ok(assertIdx > 0 && updateIdx > assertIdx, `调用顺序异常：${resumeOrder.join(' -> ')}`);
  });

  await t.test('回读 -32601 与模型失配不硬阻断并诚实披露 requested/observed', async () => {
    const err32601 = Object.assign(new Error('Method not found'), { rpcError: { code: -32601, message: 'Method not found' } });
    const out32601 = await createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({ 'thread/read': err32601 }, { threadId: 'thr-32601', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh', completeTurn: true, finalText: 'ok-32601' }),
    }).start({
      runId: 'run-32601',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', title: '回读不支持', prompt: 'hi' },
    }, createAcpRecorder().ctx).done;
    assert.equal(out32601.status, 'completed');
    assert.equal(out32601.binding.requested.model, 'gpt-5.4');

    const outMismatch = await createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({ 'thread/read': { thread: { id: 'thr-mm', status: 'idle', model: 'gpt-5.3' } } }, { threadId: 'thr-mm', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh', completeTurn: true, finalText: 'ok-mm' }),
    }).start({
      runId: 'run-mm',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', title: '回读失配', prompt: 'hi' },
    }, createAcpRecorder().ctx).done;
    assert.equal(outMismatch.status, 'completed');
    assert.equal(outMismatch.binding.requested.model, 'gpt-5.4');
    assert.equal(outMismatch.binding.observed.model, 'gpt-5.3');
  });

  await t.test('连续性核验最终回读 -32601、外部活动保留与缺失 thread.id 阻断', async () => {
    let readCount32601 = 0;
    const out32601 = await createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        initialize: {},
        'mcpServerStatus/list': { data: [] },
        'thread/read': () => {
          readCount32601 += 1;
          if (readCount32601 === 1) return { thread: { id: 'thr-sal-32601', status: 'idle', cwd: 'W:\\dev', turns: [{ id: 'prev-1', status: 'completed' }] } };
          throw Object.assign(new Error('Method not found'), { rpcError: { code: -32601, message: 'Method not found' } });
        },
        'thread/resume': { ...DEFAULT_CODEX_POLICY, model: 'gpt-5.4', reasoningEffort: 'xhigh', thread: { id: 'thr-sal-32601', cwd: 'W:\\dev' } },
      }, { useDefaults: false }),
    }).start({
      runId: 'run-cont-32601',
      runsDir,
      expectedLastTurnId: 'prev-1',
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', threadId: 'thr-sal-32601', title: '连续性回读 -32601', prompt: 'hi' },
    }, createAcpRecorder().ctx).done;
    assert.equal(out32601.status, 'blocked');
    assert.equal(out32601.reason, 'external_thread_activity');

    let readCountExt = 0;
    const outExt = await createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        initialize: {},
        'mcpServerStatus/list': { data: [] },
        'thread/read': () => {
          readCountExt += 1;
          return {
            thread: {
              id: 'thr-sal-ext',
              status: 'idle',
              cwd: 'W:\\dev',
              model: 'gpt-5.4',
              reasoningEffort: 'xhigh',
              turns: readCountExt === 1
                ? [{ id: 'prev-1', status: 'completed' }]
                : [{ id: 'prev-1', status: 'completed' }, { id: 'ext-2', status: 'completed' }],
            },
          };
        },
        'thread/resume': { ...DEFAULT_CODEX_POLICY, model: 'gpt-5.4', reasoningEffort: 'xhigh', thread: { id: 'thr-sal-ext', cwd: 'W:\\dev' } },
      }, { useDefaults: false }),
    }).start({
      runId: 'run-cont-ext',
      runsDir,
      expectedLastTurnId: 'prev-1',
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', threadId: 'thr-sal-ext', title: '外部活动保留', prompt: 'hi' },
    }, createAcpRecorder().ctx).done;
    assert.equal(outExt.status, 'blocked');
    assert.equal(outExt.reason, 'external_thread_activity');
    assert.equal(outExt.preStartBlocked, true);

    const outMissingId = await createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        'thread/read': { thread: { status: 'idle', model: 'gpt-5.4', reasoningEffort: 'xhigh' } },
        'turn/start': new Error('缺失 thread.id 不得调用 turn/start'),
      }, { threadId: 'thr-miss-id', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' }),
    }).start({
      runId: 'run-miss-id',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', title: '配置回读缺 threadId', prompt: 'hi' },
    }, createAcpRecorder().ctx).done;
    assert.equal(outMissingId.status, 'unknown');
    assert.equal(outMissingId.reason, 'thread_mismatch');
  });
});

test('三态 model/effort 单设、省略强度与缺失模型回读清除旧绑定', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-tristate-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  const cases = [
    {
      name: '模型单设且回读 reasoningEffort:null 显式清除旧强度',
      id: 'thr-m-only',
      resume: { ...DEFAULT_CODEX_POLICY, model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-m-only', cwd: 'W:\\dev' } },
      read: { thread: { id: 'thr-m-only', status: 'idle', model: 'gpt-5.5', reasoningEffort: null } },
      profile: { adapter: 'codex-gpt', model: 'gpt-5.5', thoughtLevel: null },
      expectedPatch: { threadId: 'thr-m-only', model: 'gpt-5.5' },
      expectedModel: 'gpt-5.5',
      expectedEffort: null,
      checkMerged: true,
    },
    {
      name: 'effort 单设仅 patch effort',
      id: 'thr-e-only',
      resume: { ...DEFAULT_CODEX_POLICY, model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-e-only', cwd: 'W:\\dev' } },
      read: { thread: { id: 'thr-e-only', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'low' } },
      profile: { adapter: 'codex-gpt', model: null, thoughtLevel: 'low' },
      expectedPatch: { threadId: 'thr-e-only', effort: 'low' },
      expectedModel: 'gpt-5.4',
      expectedEffort: 'low',
    },
    {
      name: '模型变更且最终回读省略 reasoningEffort 同样清除旧强度',
      id: 'thr-m-omit',
      resume: { ...DEFAULT_CODEX_POLICY, model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-m-omit', cwd: 'W:\\dev' } },
      read: { thread: { id: 'thr-m-omit', status: 'idle', model: 'gpt-5.5' } },
      profile: { adapter: 'codex-gpt', model: 'gpt-5.5', thoughtLevel: null },
      expectedModel: 'gpt-5.5',
      expectedEffort: null,
    },
    {
      name: '显式模型回读缺失保留真实回读与 requested',
      id: 'thr-m-miss',
      useDefaults: false,
      resume: { model: 'gpt-5.4', reasoningEffort: 'high', thread: { id: 'thr-m-miss', cwd: 'W:\\dev' } },
      read: { thread: { id: 'thr-m-miss', status: 'idle' } },
      profile: { adapter: 'codex-gpt', model: 'gpt-5.5', thoughtLevel: null },
      expectedRequestedModel: 'gpt-5.5',
      expectedEffort: null,
    },
    {
      name: '恢复时模型未知但带旧 high 强度，切换新模型且回读省略强度清除旧 high',
      id: 'thr-unk-m',
      resume: { ...DEFAULT_CODEX_POLICY, reasoningEffort: 'high', thread: { id: 'thr-unk-m', cwd: 'W:\\dev' } },
      read: { thread: { id: 'thr-unk-m', status: 'idle', model: 'gpt-5.5' } },
      profile: { adapter: 'codex-gpt', model: 'gpt-5.5', thoughtLevel: null },
      expectedModel: 'gpt-5.5',
      expectedEffort: null,
      checkMerged: true,
    },
  ];

  for (const tc of cases) {
    let seenPatch = null;
    const rec = createAcpRecorder();
    const out = await createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        ...(tc.useDefaults === false ? { initialize: {} } : {}),
        'thread/resume': tc.resume,
        'thread/settings/update': (params) => { seenPatch = params; return {}; },
        'thread/read': tc.read,
        'turn/start': completeTurnDelayed(`t-${tc.id}`),
      }, tc.useDefaults === false ? { useDefaults: false } : { threadId: tc.id }),
    }).start({
      runId: `run-${tc.id}`,
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: tc.profile,
      input: { purpose: 'review', threadId: tc.id, title: tc.name, prompt: 'hi' },
    }, rec.ctx).done;
    assert.equal(out.status, 'completed', tc.name);
    if (tc.expectedPatch) assert.deepEqual(seenPatch, tc.expectedPatch, tc.name);
    if (tc.expectedModel) assert.equal(out.binding.model, tc.expectedModel, tc.name);
    if (tc.expectedRequestedModel) assert.equal(out.binding.requested.model, tc.expectedRequestedModel, tc.name);
    assert.equal(Object.hasOwn(out.binding, 'reasoningEffort'), true, tc.name);
    assert.equal(out.binding.reasoningEffort, tc.expectedEffort, tc.name);
    if (tc.checkMerged) {
      const merged = applyBindingPatch(rec.records.find((e) => e.type === 'bound').binding, out.binding);
      assert.equal(merged.reasoningEffort, null, tc.name);
    }
  }
});

test('model/rerouted 缓冲、多次改道、严格身份拦截以及超时/断连/落盘失败下保留改道结果', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-reroute-');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });

  await t.test('缓冲回放、多次改道、不拿 fromModel 冒充且超时不被旧 startedBinding 覆盖', async () => {
    const rec = createAcpRecorder();
    const out = await createCodexGpt({
      resolveExe: () => 'fake-codex.exe',
      idleProbeMs: 50,
      maxSilentProbes: 0,
      connect: () => createCodexRpcMock({
        'turn/start': (_params, { emit }) => {
          emit('model/rerouted', { threadId: 'thr-rr', turnId: 'other-turn', fromModel: 'gpt-5.4', toModel: 'wrong-turn-model' });
          emit('model/rerouted', { threadId: 'thr-rr', turnId: 'trn-rr', fromModel: 'gpt-5.4', toModel: 'gpt-5-mini' });
          setTimeout(() => {
            emit('model/rerouted', { threadId: 'thr-rr', turnId: 'trn-rr', fromModel: 'gpt-5.4', toModel: '   ' });
            emit('model/rerouted', { threadId: 'thr-rr', turnId: 'trn-rr', fromModel: 'gpt-5.4', toModel: 'gpt-5-nano' });
          }, 10);
          return { turn: { id: 'trn-rr' } };
        },
      }, { threadId: 'thr-rr', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' }),
    }).start({
      runId: 'run-rr-timeout',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', title: '改道抗超时覆盖', prompt: 'hi' },
    }, rec.ctx).done;
    assert.equal(out.status, 'unknown');
    assert.equal(out.reason, 'turn_timeout');
    assert.equal(out.binding.model, 'gpt-5-nano');
    assert.equal(out.binding.reasoningEffort, null);
    assert.deepEqual(out.result.warnings, ['model_rerouted']);
    const liveBound = rec.records.filter((e) => e.type === 'bound' && Array.isArray(e.warnings) && e.warnings.includes('model_rerouted'));
    assert.equal(liveBound.length, 3);
    assert.equal(liveBound[0].binding.model, 'gpt-5-mini');
    assert.equal(liveBound[1].binding.model, 'gpt-5-mini');
    assert.equal(liveBound[2].binding.model, 'gpt-5-nano');
  });

  await t.test('发送前通知与缺失/空串/null/错误 threadId 或缺失/空白 turnId 改道一律拦截且不刷新活跃时间', async () => {
    const rec = createAcpRecorder();
    let fakeNow = 10_000;
    let probeReadAt = null;
    const strictTimers = [];
    const out = await createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      clock: () => fakeNow,
      idleProbeMs: 60,
      maxSilentProbes: 0,
      maxRunMs: 500,
      connect: () => createCodexRpcMock({
        'thread/name/set': (_params, { emit }) => {
          emit('model/rerouted', { threadId: 'thr-strict', turnId: 'trn-strict', toModel: 'pre-send-bad' });
          return {};
        },
        'thread/read': (params) => {
          if (params?.includeTurns) probeReadAt = fakeNow;
          return { thread: { id: 'thr-strict', status: 'idle', model: 'gpt-5.4', reasoningEffort: 'xhigh' } };
        },
        'turn/start': (_params, { emit }) => {
          strictTimers.push(setTimeout(() => {
            fakeNow = 10_050;
            emit('model/rerouted', { turnId: 'trn-strict', toModel: 'missing-thread' });
            emit('model/rerouted', { threadId: '', turnId: 'trn-strict', toModel: 'empty-thread' });
            emit('model/rerouted', { threadId: null, turnId: 'trn-strict', toModel: 'null-thread' });
            emit('model/rerouted', { threadId: 'other-thread', turnId: 'trn-strict', toModel: 'wrong-thread' });
            emit('model/rerouted', { threadId: 'thr-strict', toModel: 'missing-turn' });
            emit('model/rerouted', { threadId: 'thr-strict', turnId: '   ', toModel: 'blank-turn' });
          }, 5));
          strictTimers.push(setTimeout(() => { fakeNow = 10_065; }, 25));
          return { turn: { id: 'trn-strict' } };
        },
      }, { threadId: 'thr-strict', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' }),
    }).start({
      runId: 'run-rr-strict',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', title: '严格改道拦截', prompt: 'hi' },
    }, rec.ctx).done;
    for (const timer of strictTimers) clearTimeout(timer);
    assert.equal(out.status, 'unknown');
    assert.equal(out.reason, 'turn_timeout');
    assert.equal(probeReadAt, 10_065);
    assert.equal(out.binding.model, 'gpt-5.4');
    assert.equal(out.binding.reasoningEffort, 'xhigh');
    assert.equal(out.result?.warnings, undefined);
    assert.equal(rec.records.some((e) => Array.isArray(e.warnings) && e.warnings.includes('model_rerouted')), false);
  });

  await t.test('断连与 report 落盘失败均保留已改道模型、reasoningEffort:null 与告警', async () => {
    const discOut = await createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      idleProbeMs: 200,
      maxSilentProbes: 0,
      connect: () => createCodexRpcMock({
        'turn/start': (_params, { emit, disconnect }) => {
          setTimeout(() => {
            emit('model/rerouted', { threadId: 'thr-disc-rr', turnId: 'trn-disc-rr', toModel: 'gpt-5-mini' });
            disconnect('eof');
          }, 10);
          return { turn: { id: 'trn-disc-rr' } };
        },
      }, { threadId: 'thr-disc-rr', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' }),
    }).start({
      runId: 'run-disc-rr',
      runsDir,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', title: '断连保改道', prompt: 'hi' },
    }, createAcpRecorder().ctx).done;
    assert.equal(discOut.status, 'unknown');
    assert.equal(discOut.reason, 'connection_lost');
    assert.equal(discOut.binding.model, 'gpt-5-mini');
    assert.equal(discOut.binding.reasoningEffort, null);
    assert.deepEqual(discOut.result.warnings, ['model_rerouted']);

    const badRunsFile = path.join(tmpDir, 'runs-is-a-file');
    fs.writeFileSync(badRunsFile, 'not a dir', 'utf8');
    const writeErrOut = await createCodexGpt({
      resolveExe: async () => 'fake-codex.exe',
      connect: () => createCodexRpcMock({
        'turn/start': (_params, { emit }) => {
          emit('model/rerouted', { threadId: 'thr-werr-rr', turnId: 'trn-werr-rr', toModel: 'gpt-5-nano' });
          setTimeout(() => {
            emit('turn/completed', {
              turnId: 'trn-werr-rr',
              turn: { id: 'trn-werr-rr', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'final' }] },
            });
          }, 10);
          return { turn: { id: 'trn-werr-rr' } };
        },
      }, { threadId: 'thr-werr-rr', cwd: 'W:\\dev', model: 'gpt-5.4', reasoningEffort: 'xhigh' }),
    }).start({
      runId: 'run-werr-rr',
      runsDir: badRunsFile,
      project: { projectId: 'dev', root: 'W:\\dev' },
      executionProfile: { adapter: 'codex-gpt', model: 'gpt-5.4', thoughtLevel: 'xhigh' },
      input: { purpose: 'review', title: '异常结算保改道', prompt: 'hi' },
    }, createAcpRecorder().ctx).done;
    assert.equal(writeErrOut.status, 'unknown');
    assert.equal(writeErrOut.reason, 'report_write_failed');
    assert.equal(writeErrOut.binding.model, 'gpt-5-nano');
    assert.equal(writeErrOut.binding.reasoningEffort, null);
    assert.deepEqual(writeErrOut.result.warnings, ['model_rerouted']);
  });
});

test('parseExecutionSnapshot：mode/access 可选、requested/observed 披露与旧快照兼读', () => {
  const modernSnap = parseExecutionSnapshot({
    snapshotVersion: 1,
    workerId: 'worker',
    label: 'Carbon 主力',
    registryRevision: 2,
    adapter: 'agy-acp',
    role: 'acp',
    model: 'gemini-4-carbon',
    thoughtLevel: 'high',
    requested: { model: 'gemini-4-carbon', effort: 'high', mode: 'auto' },
    observed: { model: 'gemini-helium', effort: 'medium', mode: 'default' },
  });
  assert.ok(modernSnap);
  assert.equal(modernSnap.observed.model, 'gemini-helium');
  assert.equal(modernSnap.mode, undefined);
  assert.equal(modernSnap.access, undefined);

  const legacySnap = parseExecutionSnapshot({
    snapshotVersion: 1,
    workerId: 'worker',
    label: 'Carbon 主力',
    registryRevision: 1,
    adapter: 'agy-acp',
    role: 'acp',
    model: 'gemini-4-carbon',
    thoughtLevel: 'high',
    mode: 'auto',
    access: 'workspace-write',
  });
  assert.ok(legacySnap);
  assert.equal(legacySnap.mode, 'auto');
  assert.equal(legacySnap.access, 'workspace-write');
});

test('currentBinding 透传 sessionMeta 并严格过滤全部保留键', async () => {
  const rec = createAcpRecorder();
  const adapter = createCodexGpt({
    resolveExe: async () => 'fake-codex.exe',
    connect: () => createCodexRpcMock({
      initialize: {},
      'thread/start': { thread: { id: 'thr-meta-1', model: 'gpt-5.4', reasoningEffort: 'high' } },
      'turn/start': completeTurnDelayed('turn-meta-1'),
      'thread/read': { thread: { id: 'thr-meta-1', status: 'idle', turns: [{ id: 'turn-meta-1', status: 'completed', items: [{ type: 'agentMessage', phase: 'final_answer', text: 'ok' }] }] } },
    }),
  });
  const out = await adapter.start({
    runId: 'run-meta-1',
    project: { projectId: 'dev', root: 'W:\\dev' },
    input: { purpose: 'research', title: 'meta 透传', prompt: 'hi' },
    sessionMeta: {
      sessionMode: 'persistent',
      sessionFingerprint: { adapter: 'codex-gpt', model: 'gpt-5.4' },
      resumedFromRunId: 'run-prev-0',
      contextMode: 'delta',
      deliveredReplyPostIds: [11, 12],
      sessionResetReason: 'fingerprint_changed',
      sessionKey: 'spoof-key',
      threadId: 'spoof-thr',
      turnId: 'spoof-turn',
      ephemeral: true,
      requested: { model: 'spoof' },
      observed: { model: 'spoof' },
      model: 'spoof-model',
      reasoningEffort: 'low',
      desktopProjectId: 'spoof-proj',
    },
  }, rec.ctx).done;
  assert.equal(out.status, 'completed');
  assert.equal(out.binding.sessionMode, 'persistent');
  assert.equal(out.binding.resumedFromRunId, 'run-prev-0');
  assert.equal(out.binding.contextMode, 'delta');
  assert.deepEqual(out.binding.deliveredReplyPostIds, [11, 12]);
  assert.equal(out.binding.sessionResetReason, 'fingerprint_changed');
  assert.equal(out.binding.threadId, 'thr-meta-1');
  assert.equal(out.binding.turnId, 'turn-meta-1');
  assert.equal(out.binding.model, 'gpt-5.4');
  assert.equal(out.binding.reasoningEffort, 'high');
  assert.equal(out.binding.ephemeral, undefined);
  assert.equal(out.binding.sessionKey, undefined);
  assert.equal(out.binding.desktopProjectId, undefined);
  assert.deepEqual(out.binding.requested, { model: null, effort: null });
  assert.equal(out.binding.observed.model, 'gpt-5.4');
});
