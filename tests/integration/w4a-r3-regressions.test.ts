// tests/integration/w4a-r3-regressions.test.ts — Wave 4A 三轮双盲审 7 项定向修复回归测试（零宿主进程、零 ~/.codex 触碰）

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  DriverRegistry,
  createCodexGptDriver,
  createFakeDriver,
  createHermesAcpDriver,
} from '@ovsr/drivers';

interface InProcessRpcChild {
  readonly proc: ChildProcess;
  readonly sendMessage: (msg: Record<string, unknown>) => void;
  readonly closeClean: () => void;
}

function createInProcessRpcChild(
  onMessage: (msg: Record<string, unknown>, api: InProcessRpcChild) => void,
): InProcessRpcChild {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const ee = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    pid: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
    kill: () => boolean;
  };
  ee.stdin = stdin;
  ee.stdout = stdout;
  ee.stderr = stderr;
  ee.pid = 99999;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.killed = false;

  let closed = false;
  const closeClean = () => {
    if (closed) return;
    closed = true;
    ee.exitCode = 0;
    stdout.end();
    stderr.end();
    queueMicrotask(() => {
      ee.emit('exit', 0, null);
      ee.emit('close', 0, null);
    });
  };
  ee.kill = () => {
    ee.killed = true;
    closeClean();
    return true;
  };

  const api: InProcessRpcChild = {
    proc: ee as unknown as ChildProcess,
    sendMessage(msg) {
      if (!closed) stdout.write(`${JSON.stringify(msg)}\n`);
    },
    closeClean,
  };

  let buf = '';
  stdin.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.length > 0) {
        onMessage(JSON.parse(line) as Record<string, unknown>, api);
      }
      nl = buf.indexOf('\n');
    }
  });
  stdin.on('end', () => closeClean());

  return api;
}

test('W4A-R3-1：Hermes 只读任务在模型部分回包下保留非 ask 策略并强制降级，且 assertCurrent 期间策略翻转在发前同步拦截', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4a-r3-hermes-'));
  try {
    // A. 模型切换回包仅返回 model（省略 edit_approval_policy），原 workspace_session 必须保留并触发降级，缺 ask 时必拦截
    const seenMethodsA: string[] = [];
    const drvPartial = createHermesAcpDriver({
      executable: '/mock/hermes',
      spawnFn: () =>
        createInProcessRpcChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          seenMethodsA.push(method);
          const id = msg['id'];
          if (method === 'initialize') {
            api.sendMessage({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (method === 'session/new') {
            api.sendMessage({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 'hs-partial',
                configOptions: [
                  { id: 'model', currentValue: 'openai:gpt-4', options: [{ value: 'openai:gpt-4' }, { value: 'openai:gpt-5' }] },
                  { id: 'edit_approval_policy', currentValue: 'workspace_session', options: [{ value: 'workspace_session' }] },
                ],
              },
            });
          } else if (method === 'session/set_config_option') {
            api.sendMessage({
              jsonrpc: '2.0',
              id,
              result: { configOptions: [{ id: 'model', currentValue: 'openai:gpt-5' }] },
            });
          } else if (method === 'session/close') {
            api.sendMessage({ jsonrpc: '2.0', id, result: {} });
            api.closeClean();
          }
        }).proc,
    });
    const outPartial = await (
      await drvPartial.start({
        runId: 'run-h-partial',
        instanceId: 'inst-r3',
        caseId: 'case-h-partial',
        segment: 1,
        memberId: 'rev',
        role: 'reviewer',
        adapter: 'hermes-acp',
        purpose: 'review',
        access: 'read',
        brief: 'readonly partial response check',
        ephemeralTriState: 'unspecified',
        cwd: dir,
        model: 'openai:gpt-5',
      })
    ).wait();
    assert.equal(outPartial.status, 'blocked');
    assert.equal(outPartial.reason, 'readonly_policy_downgrade_failed');
    assert.equal(outPartial.preStartBlocked, true);
    assert.equal(seenMethodsA.includes('session/prompt'), false, '只读策略未降级绝不可发送 session/prompt');

    // B. assertCurrent() 等待期间服务端推送 edit_approval_policy=workspace_session，beforePromptWrite 必须同步阻断
    let activeApi: InProcessRpcChild | null = null;
    const seenMethodsB: string[] = [];
    const drvRace = createHermesAcpDriver({
      executable: '/mock/hermes',
      spawnFn: () => {
        const created = createInProcessRpcChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          seenMethodsB.push(method);
          const id = msg['id'];
          if (method === 'initialize') {
            api.sendMessage({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (method === 'session/new') {
            api.sendMessage({
              jsonrpc: '2.0',
              id,
              result: {
                sessionId: 'hs-race',
                configOptions: [
                  { id: 'edit_approval_policy', currentValue: 'ask', options: [{ value: 'ask' }, { value: 'workspace_session' }] },
                ],
              },
            });
          } else if (method === 'session/close') {
            api.sendMessage({ jsonrpc: '2.0', id, result: {} });
            api.closeClean();
          }
        });
        activeApi = created;
        return created.proc;
      },
    });
    const outRace = await (
      await drvRace.start({
        runId: 'run-h-race',
        instanceId: 'inst-r3',
        caseId: 'case-h-race',
        segment: 1,
        memberId: 'rev',
        role: 'reviewer',
        adapter: 'hermes-acp',
        purpose: 'review',
        access: 'read',
        brief: 'readonly assertCurrent flip race',
        ephemeralTriState: 'unspecified',
        cwd: dir,
        hooks: {
          assertCurrent: async () => {
            activeApi?.sendMessage({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'hs-race',
                update: {
                  sessionUpdate: 'config_option_update',
                  configId: 'edit_approval_policy',
                  value: 'workspace_session',
                },
              },
            });
            await new Promise((r) => setTimeout(r, 20));
          },
        },
      })
    ).wait();
    assert.equal(outRace.status, 'blocked');
    assert.equal(outRace.reason, 'readonly_policy_downgrade_failed');
    assert.equal(seenMethodsB.includes('session/prompt'), false, 'assertCurrent 期间策略翻转必须拦截 prompt');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W4A-R3-3, R3-4 & R3-6：Codex 续聊首次忙碌/活跃写者归 blocked/busy、断线补读受 hardTimeoutMs 约束、显式 ephemeral=false 优先', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w4a-r3-codex-'));
  try {
    // A. 自动续聊首次 thread/read 报 hasActiveWriter:true -> 直接 blocked/busy，绝不调用 thread/resume 或 turn/start
    const methodsBusy1: string[] = [];
    const drvBusy1 = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      spawnFn: () =>
        createInProcessRpcChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          methodsBusy1.push(method);
          const id = msg['id'];
          if (method === 'initialize') api.sendMessage({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'thread/read') {
            api.sendMessage({
              jsonrpc: '2.0',
              id,
              result: {
                thread: {
                  id: 'thr-busy-1',
                  hasActiveWriter: true,
                  turns: [{ id: 'turn-prev', status: 'completed' }],
                },
              },
            });
          }
        }).proc,
    });
    const outBusy1 = await (
      await drvBusy1.start({
        runId: 'run-c-busy-1',
        instanceId: 'inst-r3',
        caseId: 'case-c-busy',
        segment: 1,
        memberId: 'm1',
        role: 'author',
        adapter: 'codex-gpt',
        purpose: 'consult',
        access: 'read',
        brief: 'busy check on first thread/read',
        ephemeralTriState: 'persistent',
        cwd: dir,
        threadId: 'thr-busy-1',
        expectedLastTurnId: 'turn-prev',
      })
    ).wait();
    assert.equal(outBusy1.status, 'blocked');
    assert.equal(outBusy1.reason, 'busy');
    assert.equal(outBusy1.preStartBlocked, true);
    assert.equal(methodsBusy1.includes('thread/resume'), false);
    assert.equal(methodsBusy1.includes('turn/start'), false);

    // B. thread/resume 明确报 active writer 拒绝 -> 归 blocked/busy（绝非 failed/resume_failed）
    const drvBusy2 = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      spawnFn: () =>
        createInProcessRpcChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') api.sendMessage({ jsonrpc: '2.0', id, result: {} });
          else if (method === 'thread/resume') {
            api.sendMessage({
              jsonrpc: '2.0',
              id,
              error: { code: -32001, message: 'thread already has an active writer' },
            });
          }
        }).proc,
    });
    const outBusy2 = await (
      await drvBusy2.start({
        runId: 'run-c-busy-2',
        instanceId: 'inst-r3',
        caseId: 'case-c-busy',
        segment: 1,
        memberId: 'm1',
        role: 'author',
        adapter: 'codex-gpt',
        purpose: 'consult',
        access: 'read',
        brief: 'resume active writer conflict',
        ephemeralTriState: 'persistent',
        cwd: dir,
        threadId: 'thr-busy-2',
      })
    ).wait();
    assert.equal(outBusy2.status, 'blocked');
    assert.equal(outBusy2.reason, 'busy');
    assert.equal(outBusy2.preStartBlocked, true);

    // C. 断线补读共享 hardTimeoutMs，延迟补读超硬截止时必须落 unknown/turn_timeout 绝不采纳迟到终稿；同时验证显式 ephemeral=false 覆盖残留 ephemeralTriState='ephemeral'
    let spawnCount = 0;
    let seenThreadStartEphemeral: unknown = null;
    const drvHard = createCodexGptDriver({
      executable: '/mock/codex',
      resolveExe: () => '/mock/codex',
      hardTimeoutMs: 60,
      rpcTimeoutMs: 500,
      spawnFn: () => {
        spawnCount += 1;
        const isMain = spawnCount === 1;
        return createInProcessRpcChild((msg, api) => {
          const method = String(msg['method'] ?? '');
          const id = msg['id'];
          if (method === 'initialize') {
            if (isMain) api.sendMessage({ jsonrpc: '2.0', id, result: {} });
            else setTimeout(() => api.sendMessage({ jsonrpc: '2.0', id, result: {} }), 120);
          } else if (method === 'project/list') {
            api.sendMessage({ jsonrpc: '2.0', id, result: { projects: [] } });
          } else if (method === 'thread/start') {
            seenThreadStartEphemeral = (msg['params'] as Record<string, unknown>)['ephemeral'];
            api.sendMessage({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-hard-1', ephemeral: false } } });
          } else if (method === 'thread/name/set') {
            api.sendMessage({ jsonrpc: '2.0', id, result: {} });
          } else if (method === 'thread/read') {
            if (isMain) {
              api.sendMessage({ jsonrpc: '2.0', id, result: { thread: { id: 'thr-hard-1', turns: [] } } });
            } else {
              api.sendMessage({
                jsonrpc: '2.0',
                id,
                result: { thread: { id: 'thr-hard-1', turns: [{ id: 'turn-h1', status: 'completed', outputText: 'LATE' }] } },
              });
            }
          } else if (method === 'turn/start') {
            api.sendMessage({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-h1' } } });
            setTimeout(() => api.closeClean(), 10);
          }
        }).proc;
      },
    });
    const outHard = await (
      await drvHard.start({
        runId: 'run-c-hard',
        instanceId: 'inst-r3',
        caseId: 'case-c-hard',
        segment: 1,
        memberId: 'm1',
        role: 'author',
        adapter: 'codex-gpt',
        purpose: 'consult',
        access: 'read',
        brief: 'hard timeout bounds disconnect readback',
        cwd: dir,
        ephemeral: false,
        ephemeralTriState: 'ephemeral',
      })
    ).wait();
    assert.equal(seenThreadStartEphemeral, false, '显式 context.ephemeral=false 必须优先于残留 ephemeralTriState');
    assert.equal(outHard.status, 'unknown');
    assert.equal(outHard.reason, 'turn_timeout');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('W4A-R3-5：Hermes 目录探测超时遵守失败缓存并作废迟到成功探测，绝不重复触发或迟到覆写', async () => {
  let probeCalls = 0;
  const reg = new DriverRegistry({ enableProbeCache: true });
  const slowHermes = Object.assign(createFakeDriver({ id: 'hermes-acp' }), {
    probe: async () => {
      probeCalls += 1;
      await new Promise((r) => setTimeout(r, 90));
      return { id: 'hermes-acp', available: true, reason: null, warnings: [] };
    },
  });
  reg.registerAdapter(slowHermes);

  const r1 = await reg.probeHermesForCatalog(['hermes-acp'], { timeoutMs: 20 });
  assert.equal(r1?.available, false);
  assert.equal(r1?.reason, 'ETIMEDOUT');
  assert.equal(probeCalls, 1);

  // 立即第二次目录探测必须命中失败缓存，不得重复发起第二次探测
  const r2 = await reg.probeHermesForCatalog(['hermes-acp'], { timeoutMs: 20 });
  assert.equal(r2?.available, false);
  assert.equal(r2?.reason, 'ETIMEDOUT');
  assert.equal(probeCalls, 1);

  // 等待首次慢探测（90ms）迟到返回后，缓存仍应保持失败结果绝不被迟到成功覆写
  await new Promise((r) => setTimeout(r, 120));
  const r3 = await reg.probeHermesForCatalog(['hermes-acp'], { timeoutMs: 20 });
  assert.equal(r3?.available, false);
  assert.equal(r3?.reason, 'ETIMEDOUT');
  assert.equal(probeCalls, 1);
});
