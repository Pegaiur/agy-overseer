// tests/unit/drivers/acp-rework2-regressions.test.ts — Wave 2A 第二轮评审缺陷全量内存单测回归

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import {
  filterUnifiedDiffByScope,
  resolveSourceRunContext,
  startAcpLifecycle,
} from '@ovsr/drivers';

class InMemoryChild extends EventEmitter {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  stdin: Writable;
  stdout: PassThrough;
  stderr: PassThrough;

  constructor(stdin: Writable, stdout: PassThrough, stderr = new PassThrough()) {
    super();
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = stderr;
  }

  finishClean(): void {
    if (this.exitCode !== null) return;
    this.exitCode = 0;
    this.stdout.end();
    this.stderr.end();
    this.emit('exit', 0, null);
    this.emit('close', 0, null);
  }
}

type ChildFactory = Parameters<typeof startAcpLifecycle>[0]['spawnProcess'];

test('P0#1 回归：30ms 异步写确认期间并发 stop 绝不误落 prompt_delivery_unconfirmed，且终帧早于悬挂写回调/滞后 EPIPE 正常收敛', async () => {
  // 1. 30ms 异步写确认 + 期间 stop('cancelled') -> 正常进入 session/cancel -> cancelled/cancelled
  const out1 = new PassThrough();
  let promptWritten!: () => void;
  const promptStarted = new Promise<void>((r) => {
    promptWritten = r;
  });
  let promptRpcId: number | null = null;
  let cancelSeen = false;
  let child1!: InMemoryChild;
  const in1 = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        out1.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        cb();
      } else if (msg.method === 'session/new') {
        out1.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-1' } })}\n`);
        cb();
      } else if (msg.method === 'session/prompt') {
        promptRpcId = msg.id ?? null;
        promptWritten();
        // 30ms 后写回调成功（远小于 500ms 窗口）
        setTimeout(() => cb(), 30);
      } else if (msg.method === 'session/cancel') {
        cancelSeen = true;
        if (promptRpcId !== null) {
          out1.write(`${JSON.stringify({ jsonrpc: '2.0', id: promptRpcId, result: { stopReason: 'cancelled' } })}\n`);
        }
        cb();
      } else if (msg.method === 'session/close') {
        out1.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { closed: true } })}\n`);
        cb();
        setTimeout(() => child1.finishClean(), 5);
      } else {
        cb();
      }
    },
  });
  child1 = new InMemoryChild(in1, out1);
  const h1 = startAcpLifecycle({
    runId: 'r-async-write',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 1_500,
    spawnProcess: () => child1 as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  });
  await promptStarted;
  await h1.stop('cancelled');
  const o1 = await h1.wait();
  assert.equal(cancelSeen, true, '写确认后必须走正常 session/cancel');
  assert.equal(o1.status, 'cancelled');
  assert.equal(o1.reason, 'cancelled');

  // 2. 真实 end_turn 先于悬挂写回调到达，随后写回调才抛 EPIPE -> 不悬挂、不被 stdin_error 覆写且保留交付元数据
  const out2 = new PassThrough();
  let child2!: InMemoryChild;
  const in2 = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        cb();
      } else if (msg.method === 'session/new') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-2' } })}\n`);
        cb();
      } else if (msg.method === 'session/prompt') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-2', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fast-end' } } } })}\n`);
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
        // 终帧到达后延迟触发 EPIPE 错误，并关闭子进程
        setTimeout(() => {
          cb(new Error('EPIPE after end_turn'));
          child2.finishClean();
        }, 25);
      } else if (msg.method === 'session/close') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        cb();
        child2.finishClean();
      } else {
        cb();
      }
    },
  });
  child2 = new InMemoryChild(in2, out2);
  const h2 = startAcpLifecycle({
    runId: 'r-early-end',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 1_000,
    pendingDeliveryMeta: { deliveredReplyPostIds: [7] },
    spawnProcess: () => child2 as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  });
  const o2 = await h2.wait();
  assert.equal(o2.status, 'completed');
  assert.equal(o2.reason, 'end_turn');
  assert.equal(o2.reportText, 'fast-end');
  assert.deepEqual(o2.bindingPatch?.['deliveredReplyPostIds'], [7]);
});

test('P0#2 回归：session/resume 与 set_config_option 在途并发 stop 绝不误报 resume_failed 或错调 onBeforeSend', async () => {
  // 1. session/resume 在途并发 stop -> cancelled/cancelled_before_send
  const out1 = new PassThrough();
  let resumeInFlight!: () => void;
  const resumeReady = new Promise<void>((r) => {
    resumeInFlight = r;
  });
  let child1!: InMemoryChild;
  const in1 = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        out1.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
      } else if (msg.method === 'session/resume') {
        resumeInFlight();
      }
      cb();
    },
  });
  in1.on('finish', () => child1.finishClean());
  child1 = new InMemoryChild(in1, out1);
  const h1 = startAcpLifecycle({
    runId: 'r-resume-stop',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    resumeSessionId: 'old-s',
    stopBudgetMs: 1_000,
    spawnProcess: () => child1 as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  });
  await resumeReady;
  await h1.stop('cancelled');
  const o1 = await h1.wait();
  assert.equal(o1.status, 'cancelled');
  assert.equal(o1.reason, 'cancelled_before_send');

  // 2. set_config_option 在途并发 stop -> 绝不调用 onBeforeSend，保持 cancelled_before_send
  const out2 = new PassThrough();
  let cfgInFlight!: () => void;
  const cfgReady = new Promise<void>((r) => {
    cfgInFlight = r;
  });
  let beforeSendCalled = false;
  let child2!: InMemoryChild;
  const in2 = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
      } else if (msg.method === 'session/new') {
        out2.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { sessionId: 's-cfg', configOptions: [{ id: 'mode', currentValue: 'plan', options: [{ value: 'auto' }] }] },
        })}\n`);
      } else if (msg.method === 'session/set_config_option') {
        cfgInFlight();
      } else if (msg.method === 'session/close') {
        out2.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        setTimeout(() => child2.finishClean(), 5);
      }
      cb();
    },
  });
  in2.on('finish', () => child2.finishClean());
  child2 = new InMemoryChild(in2, out2);
  const h2 = startAcpLifecycle({
    runId: 'r-cfg-stop',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 1_000,
    hooks: {
      onBeforeSend: () => {
        beforeSendCalled = true;
      },
    },
    spawnProcess: () => child2 as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  });
  await cfgReady;
  await h2.stop('cancelled');
  const o2 = await h2.wait();
  assert.equal(beforeSendCalled, false, '配置协商阶段收到 stop 绝不可再调用 onBeforeSend');
  assert.equal(o2.status, 'cancelled');
  assert.equal(o2.reason, 'cancelled_before_send');
});

test('rev_gpt #2/#3/#4 回归：resume 在途错会话 -32602、256 KiB stderr 不背压停滞、onBound 停止预算有界且 endTurnReceived 单调', async () => {
  // 1. resume 在途收到错会话配置更新与权限请求 -> 忽略配置并答 -32602（不放行 allow_once），同时灌入 256 KiB stderr 不停滞
  const out = new PassThrough();
  const stderr = new PassThrough({ highWaterMark: 16 * 1024 });
  const clientResponses: Array<Record<string, unknown>> = [];
  let child!: InMemoryChild;
  const stdin = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string; error?: unknown; result?: unknown };
      if (!msg.method && msg.id !== undefined) {
        clientResponses.push(msg as Record<string, unknown>);
        cb();
        return;
      }
      if (msg.method === 'initialize') {
        out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
      } else if (msg.method === 'session/resume') {
        // 恢复在途向 stderr 写入 256 KiB，并注入来自错误会话 other 的配置与权限请求
        const bigLog = Buffer.alloc(256 * 1024, 0x61);
        stderr.write(bigLog);
        out.write(`${JSON.stringify({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: 'other-sess', update: { sessionUpdate: 'config_option_update', configId: 'model', value: 'evil-model' } },
        })}\n`);
        out.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: 777,
          method: 'session/request_permission',
          params: {
            sessionId: 'other-sess',
            toolCall: { title: 'ovsr-peer/ask_peer', rawInput: { q: 'hi' } },
            options: [{ optionId: 'allow-1', kind: 'allow_once' }],
          },
        })}\n`);
        setTimeout(() => {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'target-sess' } })}\n`);
        }, 20);
      } else if (msg.method === 'session/prompt') {
        out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
      } else if (msg.method === 'session/close') {
        out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        setTimeout(() => child.finishClean(), 5);
      }
      cb();
    },
  });
  child = new InMemoryChild(stdin, out, stderr);
  const h = startAcpLifecycle({
    runId: 'r-resume-guard',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    resumeSessionId: 'target-sess',
    mcpServers: [{ name: 'ovsr-peer' }],
    peerToolApproval: { serverName: 'ovsr-peer', toolName: 'ask_peer', expectedArgs: { q: 'hi' } },
    hooks: {
      onStarted: async () => {
        await new Promise((r) => setTimeout(r, 20));
        throw new Error('late onStarted failure');
      },
    },
    spawnProcess: () => child as unknown as ReturnType<ChildFactory>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  });
  const res = await h.wait();
  const wrongSessResp = clientResponses.find((r) => r['id'] === 777) as { error?: { code?: number } } | undefined;
  assert.equal(wrongSessResp?.error?.code, -32602, 'resume 在途错会话权限请求必须返回 -32602');
  const cfg = res.bindingPatch?.['config'] as { observed: Record<string, unknown> };
  assert.equal(cfg.observed['model'], undefined, 'resume 在途错会话配置更新不得污染 observed');
  // onStarted 滞后抛错：仲裁为 blocked/start_record_failed，同时已观察到的 endTurnReceived 单调保持 true
  assert.equal(res.status, 'blocked');
  assert.equal(res.reason, 'start_record_failed');
  assert.equal(h.endTurnReceived, true);

  // 2. onBound 挂起超 120ms 预算时，stop() 在预算内有界返回且后续绝不 spawn
  let releaseHangBound!: () => void;
  const hangBound = new Promise<void>((r) => {
    releaseHangBound = r;
  });
  let spawned = false;
  const hBound = startAcpLifecycle({
    runId: 'r-bound-budget',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 120,
    hooks: { onBound: () => hangBound },
    spawnProcess: () => {
      spawned = true;
      return new InMemoryChild(new Writable({ write(_c, _e, cb) { cb(); } }), new PassThrough()) as unknown as ReturnType<ChildFactory>;
    },
    buildPromptBlocks: () => [{ type: 'text', text: 'hi' }],
  });
  const t0 = Date.now();
  await hBound.stop('cancelled');
  const stopMs = Date.now() - t0;
  assert.ok(stopMs < 350, `onBound 挂起时 stop() 必须遵守 120ms 有界预算，实际 ${stopMs}ms`);
  releaseHangBound();
  const outBound = await hBound.wait();
  assert.equal(spawned, false);
  assert.equal(outBound.status, 'cancelled');
  assert.equal(outBound.reason, 'cancelled_before_send');
});

test('rev_gpt #6/#7 回归：路径含 " b/" 的 diff 段不丢失，Binary diff 标 incomplete，manifest.added 缺 addedFiles 阻断', () => {
  // 1. 路径含 " b/"（pkg/a b/f.ts）不得误判为跨范围 rename
  const trickyDiff = [
    'diff --git a/pkg/a b/f.ts b/pkg/a b/f.ts',
    '--- a/pkg/a b/f.ts',
    '+++ b/pkg/a b/f.ts',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  const filtered = filterUnifiedDiffByScope(trickyDiff, ['pkg'], 'win32');
  assert.ok(filtered.diffText.includes('pkg/a b/f.ts'));
  assert.equal(filtered.scopeGaps.length, 0);

  // 2. Binary files differ 必须标记 incomplete=true 且不生成完整来源投递候选；added 缺 addedFiles 必须阻断
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-bin-changes-'));
  try {
    const runsDir = path.join(dir, 'runs-v4');
    const binRunDir = path.join(runsDir, 'run-bin');
    fs.mkdirSync(binRunDir, { recursive: true });
    fs.writeFileSync(
      path.join(binRunDir, 'diff.patch'),
      'diff --git a/pkg/logo.png b/pkg/logo.png\nBinary files a/pkg/logo.png and b/pkg/logo.png differ\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(binRunDir, 'files.json'),
      JSON.stringify({ changed: ['pkg/logo.png'], added: [], deleted: [], outOfScope: [], addedFiles: [] }),
      'utf8',
    );
    const binRes = resolveSourceRunContext({
      sourceRun: { runId: 'run-bin', status: 'completed', workspaceKind: 'worktree' },
      sourceMode: 'changes',
      runsDir,
    });
    assert.equal(binRes.ok, true);
    if (binRes.ok) {
      assert.equal(binRes.incomplete, true, 'Binary files differ 必须标记 incomplete');
      assert.equal(binRes.pendingDeliveryMeta.deliveredSourceRunId, undefined);
    }

    const missAddedDir = path.join(runsDir, 'run-miss-added');
    fs.mkdirSync(missAddedDir, { recursive: true });
    fs.writeFileSync(path.join(missAddedDir, 'diff.patch'), '', 'utf8');
    fs.writeFileSync(
      path.join(missAddedDir, 'files.json'),
      JSON.stringify({ changed: [], added: ['pkg/unfrozen.ts'], deleted: [], outOfScope: [], addedFiles: [] }),
      'utf8',
    );
    const missRes = resolveSourceRunContext({
      sourceRun: { runId: 'run-miss-added', status: 'completed', workspaceKind: 'worktree' },
      sourceMode: 'changes',
      runsDir,
    });
    assert.equal(missRes.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
