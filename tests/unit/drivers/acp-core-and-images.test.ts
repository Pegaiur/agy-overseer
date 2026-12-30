// tests/unit/drivers/acp-core-and-images.test.ts — ACP 传输、会话握手、图片魔数校验与终态仲裁单元测试

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { resolveExecutable } from '@ovsr/platform';
import {
  AcpRpcError,
  AcpSessionError,
  AcpTransport,
  MAX_SINGLE_IMAGE_BYTES,
  applyAcpSessionConfig,
  arbitrateAcpOutcome,
  createAcpSessionState,
  createUnstartedStopEvidence,
  initializeAcpSession,
  matchNarrowPermissionApproval,
  openAcpSession,
  selectAcpSummarySource,
  startAcpLifecycle,
  validateAndLoadAgyImages,
} from '@ovsr/drivers';
import { createSwitchableDirLink } from '../../support/test-fs.ts';

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

test('AcpTransport 支持乱序匹配、背压非失败、ETIMEDOUT 忽略迟到包与 EOF 保留 prompt', async () => {
  const writtenLines: string[] = [];
  // 构造一个每次 write() 均返回 false（模拟内核背压）但异步成功回调的 Writable
  const stdin = new Writable({
    highWaterMark: 1,
    write(chunk, _enc, cb) {
      writtenLines.push(chunk.toString('utf8').trim());
      setTimeout(() => cb(), 5);
    },
  });
  const stdout = new PassThrough();
  const transport = new AcpTransport({ stdin, stdout, defaultTimeoutMs: 5_000 });

  // 1. 背压下 startRpc 写确认成功且乱序回包按 ID 精确匹配
  const rpc1 = transport.startRpc<{ v: number }>('ping', { n: 1 });
  const rpc2 = transport.startRpc<{ v: number }>('ping', { n: 2 });
  assert.equal(rpc1.id, 1);
  assert.equal(rpc2.id, 2);
  await Promise.all([rpc1.writePromise, rpc2.writePromise]);

  // 故意分片与乱序返回 id=2 再 id=1
  stdout.write('{"jsonrpc":"2.0","id":2,"re');
  stdout.write('sult":{"v":20}}\n{"jsonrpc":"2.0","id":1,"result":{"v":10}}\n');
  assert.deepEqual(await rpc2.promise, { v: 20 });
  assert.deepEqual(await rpc1.promise, { v: 10 });

  // 2. 超时拒绝 ETIMEDOUT，随后迟到回包被静默忽略
  const timedRpc = transport.startRpc('slow', {}, { timeoutMs: 30 });
  await assert.rejects(
    () => timedRpc.promise,
    (err: unknown) => err instanceof AcpRpcError && err.code === 'ETIMEDOUT',
  );
  stdout.write(`{"jsonrpc":"2.0","id":${timedRpc.id},"result":{"late":true}}\n`);

  // 3. stdout EOF 立即拒绝控制 RPC，但保留 prompt RPC
  const ctrlRpc = transport.startRpc('ctrl', {}, { timeoutMs: 5_000, isPrompt: false });
  const promptRpc = transport.startRpc('session/prompt', {}, { timeoutMs: null, isPrompt: true });
  await Promise.all([ctrlRpc.writePromise, promptRpc.writePromise]);

  let promptSettledOnEof = false;
  void promptRpc.promise.then(
    () => {
      promptSettledOnEof = true;
    },
    () => {
      promptSettledOnEof = true;
    },
  );
  stdout.end();
  await assert.rejects(
    () => ctrlRpc.promise,
    (err: unknown) => err instanceof AcpRpcError && err.code === 'STDOUT_EOF',
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(promptSettledOnEof, false, 'stdout EOF 严禁立刻拒绝 prompt RPC');

  transport.rejectPendingPrompts(new Error('drained_exit'));
  await assert.rejects(() => promptRpc.promise, /drained_exit/);
  transport.close();
});

test('AcpSession: session/resume 失败或不同 ID 落 resume_failed 绝不降级 session/new，配置分离记录 requested/observed', async () => {
  const methodsSeen: string[] = [];
  const stdin = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> };
      methodsSeen.push(msg.method);
      if (msg.method === 'initialize') {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: { promptCapabilities: { image: true } } } })}\n`);
      } else if (msg.method === 'session/resume') {
        const sid = String(msg.params?.['sessionId'] ?? '');
        if (sid === 'mismatch') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'other-id' } })}\n`);
        } else {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'gone' } })}\n`);
        }
      } else if (msg.method === 'session/new') {
        stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-new-1',
            configOptions: [
              { id: 'model', currentValue: 'base', options: [{ options: [{ value: 'base' }, { value: 'pro' }] }] },
              { id: 'thought_level', currentValue: 'medium', options: [{ value: 'low' }, { value: 'high' }] },
              { id: 'mode', currentValue: 'plan', options: [{ value: 'auto' }, { value: 'plan' }] },
            ],
          },
        })}\n`);
      } else if (msg.method === 'session/set_config_option') {
        if (msg.params?.['configId'] === 'thought_level') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'denied' } })}\n`);
        } else {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configId: msg.params?.['configId'], value: msg.params?.['value'] } })}\n`);
        }
      }
      cb();
    },
  });
  const stdout = new PassThrough();
  const transport = new AcpTransport({ stdin, stdout });

  try {
    const state1 = createAcpSessionState();
    await initializeAcpSession(transport, state1);
    await assert.rejects(
      () => openAcpSession(transport, state1, { cwd: '/repo', resumeSessionId: 'old-1' }),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'resume_failed',
    );
    assert.equal(methodsSeen.includes('session/new'), false, 'resume 失败绝不得降级 session/new');

    await assert.rejects(
      () => openAcpSession(transport, state1, { cwd: '/repo', resumeSessionId: 'mismatch' }),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'resume_failed',
    );
    assert.equal(methodsSeen.includes('session/new'), false, 'resume 返回不同 ID 绝不得降级 session/new');

    // 正常 session/new 与配置选项（thought_level 失败时不伪造 observed）
    const state2 = createAcpSessionState();
    await openAcpSession(transport, state2, { cwd: '/repo', mcpServers: [] });
    const cfg = await applyAcpSessionConfig(transport, state2, {
      model: 'pro',
      thoughtLevel: 'high',
    });
    assert.equal(cfg.requested['model'], 'pro');
    assert.equal(cfg.observed['model'], 'pro');
    assert.equal(cfg.requested['thought_level'], 'high');
    assert.equal(cfg.observed['thought_level'], 'medium', '设置失败严禁伪造 observed 为 high');
    assert.equal(cfg.requested['mode'], 'auto', 'mode 默认请求 auto');
    assert.equal(cfg.observed['mode'], 'auto');
  } finally {
    transport.close();
  }
});

test('validateAndLoadAgyImages 校验图片能力、数量、魔数、MIME、5 MiB/12 MiB 上限与 raw base64 输出', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-img-test-'));
  try {
    const pngPath = path.join(dir, 'a.png');
    const jpgPath = path.join(dir, 'b.jpg');
    const badPath = path.join(dir, 'bad.png');
    const emptyPath = path.join(dir, 'empty.png');
    fs.writeFileSync(pngPath, VALID_PNG);
    fs.writeFileSync(jpgPath, VALID_JPG);
    fs.writeFileSync(badPath, Buffer.from('not an image'));
    fs.writeFileSync(emptyPath, Buffer.alloc(0));

    // 1. agent 不支持图片 -> image_unsupported
    assert.throws(
      () => validateAndLoadAgyImages([{ path: 'a.png' }], dir, { image: false }),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'image_unsupported',
    );

    // 2. 正常加载相对与绝对路径，raw base64 无 data: URI
    const ok = validateAndLoadAgyImages(
      [{ path: 'a.png', mimeType: 'image/png' }, { absPath: jpgPath, mimeType: 'image/jpeg' }],
      dir,
      { image: true },
    );
    assert.equal(ok.blocks.length, 2);
    assert.equal(ok.blocks[0]?.['type'], 'image');
    assert.equal(ok.blocks[0]?.['mimeType'], 'image/png');
    assert.equal(ok.blocks[0]?.['data'], VALID_PNG.toString('base64'));
    assert.equal(String(ok.blocks[0]?.['data']).startsWith('data:'), false);
    assert.equal(ok.beforeImages.length, 2);

    // 3. 魔数不合法、MIME 冲突、空文件、超 4 张、超 5 MiB 与超 12 MiB 均报 invalid_image
    assert.throws(
      () => validateAndLoadAgyImages([{ path: badPath }], dir, { image: true }),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'invalid_image',
    );
    assert.throws(
      () => validateAndLoadAgyImages([{ path: pngPath, mimeType: 'image/jpeg' }], dir, { image: true }),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'invalid_image',
    );
    assert.throws(
      () => validateAndLoadAgyImages([{ path: emptyPath }], dir, { image: true }),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'invalid_image',
    );
    assert.throws(
      () =>
        validateAndLoadAgyImages(
          [{ path: pngPath }, { path: pngPath }, { path: pngPath }, { path: pngPath }, { path: pngPath }],
          dir,
          { image: true },
        ),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'invalid_image',
    );

    const bigSingle = path.join(dir, 'big.png');
    const overSingleBuf = Buffer.concat([VALID_PNG, Buffer.alloc(MAX_SINGLE_IMAGE_BYTES)]);
    fs.writeFileSync(bigSingle, overSingleBuf);
    assert.throws(
      () => validateAndLoadAgyImages([{ path: bigSingle }], dir, { image: true }),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'invalid_image',
    );

    const fourMiB = path.join(dir, '4m.png');
    fs.writeFileSync(fourMiB, Buffer.concat([VALID_PNG, Buffer.alloc(4 * 1024 * 1024)]));
    assert.throws(
      () =>
        validateAndLoadAgyImages(
          [{ path: fourMiB }, { path: fourMiB }, { path: fourMiB }, { path: fourMiB }],
          dir,
          { image: true },
        ),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'invalid_image',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preStartBlocked 精确边界与权限窄放行判定', () => {
  const cleanEv = createUnstartedStopEvidence();

  // resume_failed 且未写 prompt -> preStartBlocked: true
  const preBlocked = arbitrateAcpOutcome({
    promptWriteState: 'not_called',
    firstStopCause: null,
    endTurnReceived: false,
    promptStopReason: null,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: 'resume_failed',
    stopEvidence: cleanEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(preBlocked.status, 'blocked');
  assert.equal(preBlocked.preStartBlocked, true);

  // start_record_failed 发生在 prompt 写确认后 -> 严禁误标 preStartBlocked: true
  const afterWriteBlocked = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: 'start_record_failed',
    endTurnReceived: false,
    promptStopReason: null,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: 'start_record_failed',
    stopEvidence: {
      protocolStop: true,
      forced: false,
      killExit: null,
      exitSeen: true,
      closeSeen: true,
      residualRisk: null,
    },
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(afterWriteBlocked.status, 'blocked');
  assert.equal(afterWriteBlocked.preStartBlocked, undefined);

  // 窄放行仅在有效注入 ovsr-peer MCP + 结构化名称严格匹配 ovsr-peer/ask_peer + expectedArgs + allow_once 时放行
  const peerServers = [{ name: 'ovsr-peer', command: 'node', args: [] }];
  const allowed = matchNarrowPermissionApproval(
    {
      toolCall: { name: 'ovsr-peer/ask_peer', title: 'ovsr-peer/ask_peer', rawInput: { target: 'rev' } },
      options: [{ optionId: 'o1', kind: 'allow_once' }],
    },
    { serverName: 'ovsr-peer', toolName: 'ask_peer', expectedArgs: { target: 'rev' } },
    peerServers,
  );
  assert.equal(allowed, 'o1');

  // 彻底禁止仅凭 title（含 title: 'ovsr-peer/ask_peer'）独立认证工具身份
  assert.equal(
    matchNarrowPermissionApproval(
      {
        toolCall: { title: 'ovsr-peer/ask_peer', rawInput: { target: 'rev' } },
        options: [{ optionId: 'o1', kind: 'allow_once' }],
      },
      { serverName: 'ovsr-peer', toolName: 'ask_peer', expectedArgs: { target: 'rev' } },
      peerServers,
    ),
    null,
  );

  // 未注入 ovsr-peer MCP、缺 expectedArgs、其他工具名、参数不一致均严格拒绝
  assert.equal(
    matchNarrowPermissionApproval(
      {
        toolCall: { name: 'ovsr-peer/ask_peer', rawInput: { target: 'rev' } },
        options: [{ optionId: 'o1', kind: 'allow_once' }],
      },
      { serverName: 'ovsr-peer', toolName: 'ask_peer', expectedArgs: { target: 'rev' } },
      [],
    ),
    null,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        toolCall: { name: 'ovsr-peer/ask_peer', rawInput: { target: 'rev' } },
        options: [{ optionId: 'o1', kind: 'allow_once' }],
      },
      { serverName: 'ovsr-peer', toolName: 'ask_peer' },
      peerServers,
    ),
    null,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        toolCall: { name: 'other/tool', rawInput: { a: 1 } },
        options: [{ optionId: 'o1', kind: 'allow_once' }],
      },
      { serverName: 'other', toolName: 'tool', expectedArgs: { a: 1 } },
      peerServers,
    ),
    null,
  );
  assert.equal(
    matchNarrowPermissionApproval(
      {
        toolCall: { name: 'ovsr-peer/ask_peer', rawInput: { target: 'other' } },
        options: [{ optionId: 'o1', kind: 'allow_once' }],
      },
      { serverName: 'ovsr-peer', toolName: 'ask_peer', expectedArgs: { target: 'rev' } },
      peerServers,
    ),
    null,
  );

  // 缺失 stopReason 与未请求停止的 cancelled 绝不伪造完成或取消
  const missingStop = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: false,
    promptStopReason: null,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: cleanEv,
    reportText: 'hi',
    bindingPatch: {},
  });
  assert.equal(missingStop.status, 'failed');
  assert.equal(missingStop.reason, 'missing_stop_reason');

  const unrequestedCancel = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: false,
    promptStopReason: 'cancelled',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: cleanEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(unrequestedCancel.status, 'failed');
  assert.equal(unrequestedCancel.reason, 'unexpected_cancelled');
});

test('回归：AcpTransport UTF-8 跨块解码无损、Windows resolveExecutable 跳过无扩展名 shim、悬挂写回调共享预算收敛', async () => {
  // 1. UTF-8 跨块拆分 "中文" 不损坏
  const receivedTexts: string[] = [];
  const stdin = new Writable({
    write(_c, _e, cb) {
      cb();
    },
  });
  const stdout = new PassThrough();
  const transport = new AcpTransport({
    stdin,
    stdout,
    onNotification: (msg) => {
      const p = msg.params as { text?: string };
      if (p.text) receivedTexts.push(p.text);
    },
  });
  const fullBuf = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method: 'note', params: { text: '中文😀' } })}\n`, 'utf8');
  const splitAt = fullBuf.indexOf(0xe4) + 1; // 故意切在“中”字第 1 与第 2 字节之间
  stdout.write(fullBuf.subarray(0, splitAt));
  stdout.write(fullBuf.subarray(splitAt));
  assert.deepEqual(receivedTexts, ['中文😀']);
  transport.close();

  // 2. Windows resolveExecutable 在 POSIX 无扩展名 agy 与 agy.cmd 并存时优先返回 agy.cmd
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-win-exe-'));
  try {
    fs.writeFileSync(path.join(binDir, 'agy'), '#!/bin/sh\necho posix\n', 'utf8');
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), '@echo off\r\n', 'utf8');
    const found = resolveExecutable('agy', {
      platform: 'win32',
      env: { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
    });
    assert.ok(found && found.toLowerCase().endsWith('agy.cmd'), `应命中 agy.cmd 而非无扩展名 shim，实际：${String(found)}`);
  } finally {
    fs.rmSync(binDir, { recursive: true, force: true });
  }

  // 3. 写回调永久悬挂 + 200ms 共享单调预算：stop() 与 wait() 均在预算内收敛且跳过优雅等待
  class MockChild extends EventEmitter {
    pid: number | undefined = undefined;
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    stdin: Writable;
    stdout: PassThrough;
    stderr: PassThrough;
    constructor(stIn: Writable, stOut: PassThrough) {
      super();
      this.stdin = stIn;
      this.stdout = stOut;
      this.stderr = new PassThrough();
    }
  }
  const mockOut = new PassThrough();
  let promptWritten = false;
  let promptHangingResolve!: () => void;
  const promptHanging = new Promise<void>((r) => {
    promptHangingResolve = r;
  });
  const mockIn = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        mockOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
        cb();
      } else if (msg.method === 'session/new') {
        mockOut.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-hang' } })}\n`);
        cb();
      } else if (msg.method === 'session/prompt') {
        promptWritten = true;
        promptHangingResolve();
        // 刻意不调 cb() 模拟内核写悬挂
      } else {
        cb();
      }
    },
  });
  const mockChild = new MockChild(mockIn, mockOut);
  const handle = startAcpLifecycle({
    runId: 'run-hang-write',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    stopBudgetMs: 200,
    spawnProcess: () => mockChild as unknown as ReturnType<Parameters<typeof startAcpLifecycle>[0]['spawnProcess']>,
    buildPromptBlocks: () => [{ type: 'text', text: 'hello' }],
  });

  await promptHanging;
  assert.equal(promptWritten, true);
  const t0 = Date.now();
  await handle.stop('cancelled');
  const outcome = await handle.wait();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1500, `共享单调 200ms 预算下 stop+wait 不得超额空等，实际 ${elapsed}ms`);
  assert.equal(outcome.status, 'unknown');
  assert.equal(outcome.reason, 'process_still_alive');
  assert.equal(outcome.result?.['originalReason'], 'prompt_delivery_unconfirmed');
});

test('AcpSession requireModelReady 最小止血矩阵：new 缺模型/空观察/设模失败阻断，resume 省略与 thought_level 降级放行', async () => {
  const runCase = async (cfg: {
    readonly openMethod: 'session/new' | 'session/resume';
    readonly openResult: Record<string, unknown>;
    readonly replayedObservedModel?: string;
    readonly setConfigBehavior?: 'ok_update' | 'ok_empty' | 'rpc_error_model' | 'rpc_error_thought';
    readonly input: { readonly model?: string; readonly thoughtLevel?: string; readonly requireModelReady?: boolean };
  }) => {
    const stdout = new PassThrough();
    const stdin = new Writable({
      write(chunk, _enc, cb) {
        const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (msg.method === cfg.openMethod) {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: cfg.openResult })}\n`);
        } else if (msg.method === 'session/set_config_option') {
          const cid = String(msg.params?.['configId'] ?? '');
          const val = String(msg.params?.['value'] ?? '');
          if (cfg.setConfigBehavior === 'rpc_error_model' && cid === 'model') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'model backend unavailable' } })}\n`);
          } else if (cfg.setConfigBehavior === 'rpc_error_thought' && cid === 'thought_level') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'thought unsupported' } })}\n`);
          } else if (cfg.setConfigBehavior === 'ok_empty' && cid === 'model') {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
          } else {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { value: val } })}\n`);
          }
        }
        cb();
      },
    });
    const transport = new AcpTransport({ stdin, stdout, defaultTimeoutMs: 5_000 });
    const state = createAcpSessionState();
    if (cfg.replayedObservedModel) {
      state.configObserved['model'] = cfg.replayedObservedModel;
    }
    try {
      await openAcpSession(transport, state, {
        cwd: process.cwd(),
        ...(cfg.openMethod === 'session/resume' ? { resumeSessionId: 's-prev' } : {}),
      });
      await applyAcpSessionConfig(transport, state, cfg.input);
      return { ok: true as const, state };
    } catch (err) {
      return { ok: false as const, err, state };
    } finally {
      transport.close();
    }
  };

  // 1. session/new 仅返回 mode（显式传 model 与省略 model 均必阻断）；默认 requireModelReady=false 保持兼容
  for (const model of ['claude-opus-5-5', undefined]) {
    const blocked = await runCase({
      openMethod: 'session/new',
      openResult: { sessionId: 's-1', configOptions: [{ id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] }] },
      input: { model, requireModelReady: true },
    });
    assert.equal(blocked.ok, false);
    assert.ok(blocked.err instanceof AcpSessionError && blocked.err.reason === 'model_unavailable');
    assert.ok(blocked.state.configWarnings.includes('config_option_missing:model'));

    const compat = await runCase({
      openMethod: 'session/new',
      openResult: { sessionId: 's-1', configOptions: [{ id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] }] },
      input: { model },
    });
    assert.equal(compat.ok, true);
  }

  // 2. session/new 含 model 选项但 currentValue 为空：未传 model 或设模后仍空 observed -> 阻断；设模成功补齐 -> 放行
  const emptyDefault = await runCase({
    openMethod: 'session/new',
    openResult: { sessionId: 's-2', configOptions: [{ id: 'model', currentValue: '', options: [{ value: 'gemini-pro' }] }] },
    input: { requireModelReady: true },
  });
  assert.equal(emptyDefault.ok, false);
  assert.ok(emptyDefault.err instanceof AcpSessionError && emptyDefault.err.reason === 'model_unavailable');
  assert.ok(emptyDefault.state.configWarnings.includes('config_observed_missing:model'));

  const filledBySet = await runCase({
    openMethod: 'session/new',
    openResult: { sessionId: 's-2', configOptions: [{ id: 'model', currentValue: '', options: [{ value: 'gemini-pro' }] }] },
    setConfigBehavior: 'ok_update',
    input: { model: 'gemini-pro', requireModelReady: true },
  });
  assert.equal(filledBySet.ok, true);
  assert.equal(filledBySet.state.configObserved['model'], 'gemini-pro');

  const stillEmptyAfterSet = await runCase({
    openMethod: 'session/new',
    openResult: { sessionId: 's-2', configOptions: [{ id: 'model', currentValue: '', options: [{ value: 'gemini-pro' }] }] },
    setConfigBehavior: 'ok_empty',
    input: { model: 'gemini-pro', requireModelReady: true },
  });
  assert.equal(stillEmptyAfterSet.ok, false);
  assert.ok(stillEmptyAfterSet.err instanceof AcpSessionError && stillEmptyAfterSet.err.reason === 'model_unavailable');

  // 3. session/resume：省略 configOptions 放行；显式返回缺 model 且无回放 observed 阻断；有回放 observed 放行
  const resumeOmit = await runCase({
    openMethod: 'session/resume',
    openResult: { sessionId: 's-prev' },
    input: { model: 'gemini-pro', requireModelReady: true },
  });
  assert.equal(resumeOmit.ok, true);

  const resumeMissing = await runCase({
    openMethod: 'session/resume',
    openResult: { sessionId: 's-prev', configOptions: [{ id: 'mode', currentValue: 'auto' }] },
    input: { requireModelReady: true },
  });
  assert.equal(resumeMissing.ok, false);
  assert.ok(resumeMissing.err instanceof AcpSessionError && resumeMissing.err.reason === 'model_unavailable');

  const resumeReplayed = await runCase({
    openMethod: 'session/resume',
    openResult: { sessionId: 's-prev', configOptions: [{ id: 'mode', currentValue: 'auto' }] },
    replayedObservedModel: 'gemini-pro',
    input: { requireModelReady: true },
  });
  assert.equal(resumeReplayed.ok, true);

  // 4. set_config_option(model) RPC 失败或未知模型 slug -> 均严格阻断 model_unavailable；thought_level 失败仍 best-effort 放行
  const rpcErrModel = await runCase({
    openMethod: 'session/new',
    openResult: { sessionId: 's-4', configOptions: [{ id: 'model', currentValue: 'default-model', options: [{ value: 'gemini-pro' }] }] },
    setConfigBehavior: 'rpc_error_model',
    input: { model: 'gemini-pro', requireModelReady: true },
  });
  assert.equal(rpcErrModel.ok, false);
  assert.ok(rpcErrModel.err instanceof AcpSessionError && rpcErrModel.err.reason === 'model_unavailable');
  assert.ok(rpcErrModel.state.configWarnings.some((w) => w.startsWith('config_set_failed:model:')));

  const unlistedBlocked = await runCase({
    openMethod: 'session/new',
    openResult: { sessionId: 's-5', configOptions: [{ id: 'model', currentValue: 'default-model', options: [{ value: 'default-model' }] }] },
    input: { model: 'unlisted-slug', requireModelReady: true },
  });
  assert.equal(unlistedBlocked.ok, false);
  assert.ok(unlistedBlocked.err instanceof AcpSessionError && unlistedBlocked.err.reason === 'model_unavailable');
  assert.ok(unlistedBlocked.state.configWarnings.includes('config_value_unsupported:model=unlisted-slug'));

  const thoughtBestEffort = await runCase({
    openMethod: 'session/new',
    openResult: {
      sessionId: 's-6',
      configOptions: [
        { id: 'model', currentValue: 'default-model', options: [{ value: 'default-model' }] },
        { id: 'thought_level', currentValue: 'medium', options: [{ value: 'high' }] },
      ],
    },
    setConfigBehavior: 'rpc_error_thought',
    input: { model: 'default-model', thoughtLevel: 'high', requireModelReady: true },
  });
  assert.equal(thoughtBestEffort.ok, true);
  assert.ok(thoughtBestEffort.state.configWarnings.some((w) => w.startsWith('config_set_failed:thought_level:')));

  // 5. arbitrateAcpOutcome 对 model_unavailable 仅在未发 prompt + 干净停稳时标 preStartBlocked: true；未停稳降 unknown
  const settledEv = { protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: null };
  const blockedPre = arbitrateAcpOutcome({
    promptWriteState: 'not_called',
    firstStopCause: null,
    endTurnReceived: false,
    promptStopReason: null,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: 'model_unavailable',
    stopEvidence: settledEv,
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(blockedPre.status, 'blocked');
  assert.equal(blockedPre.reason, 'model_unavailable');
  assert.equal(blockedPre.preStartBlocked, true);

  const unsettledPre = arbitrateAcpOutcome({
    promptWriteState: 'not_called',
    firstStopCause: null,
    endTurnReceived: false,
    promptStopReason: null,
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: 'model_unavailable',
    stopEvidence: { protocolStop: false, forced: true, killExit: 1, exitSeen: false, closeSeen: false, residualRisk: 'kill_timeout' },
    reportText: '',
    bindingPatch: {},
  });
  assert.equal(unsettledPre.status, 'unknown');
  assert.equal(unsettledPre.preStartBlocked, undefined);
});

test('ACP 多步工具调用：summary/preview 优先取末次工具后收尾正文，同时无损保留完整 reportText', async () => {
  const preText = '全量离线测试套件正在后台运行，等待执行完成后提交返工结果。\n\n';
  const finalBody = '两项阻塞缺陷已按边界修复，全量测试 675/676 通过。';
  const finalText = `${finalBody}\n\n\`\`\`ovsr-action\n{"action":"complete","outcome":"changed"}\n\`\`\``;
  const tildeFence = '~~~ovsr-action\n{"action":"complete"}\n~~~';
  const fourBacktickFence = ' ```` OVSR-ACTION\n{"action":"complete"}\n````';

  // 1. selectAcpSummarySource 边界：实质末段优先并剥离动作围栏；空末段及波浪号/四反引号/大小写纯围栏回落全文
  assert.equal(selectAcpSummarySource(`${preText}${finalText}`, finalText), finalBody);
  assert.equal(selectAcpSummarySource(`${preText}${finalText}`, '   \n'), `${preText}${finalBody}`);
  assert.equal(selectAcpSummarySource(`${preText}正文内容\n\n${tildeFence}`, tildeFence), `${preText}正文内容`);
  assert.equal(
    selectAcpSummarySource(`${preText}正文内容\n\n${fourBacktickFence}`, fourBacktickFence),
    `${preText}正文内容`,
  );

  // 2. arbitrateAcpOutcome：单步纯正文不额外产出 preview；多步长尾不提前按 401 截断（由 Sidecar 统一截断保留省略号）
  const cleanEv = { protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: null };
  const singlePlain = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: cleanEv,
    reportText: '单步纯正文结论',
    bindingPatch: {},
  });
  assert.equal(singlePlain.summary, '单步纯正文结论');
  assert.equal(singlePlain.preview, undefined);

  const longFinal = `${'甲'.repeat(400)} 后续正文不应丢失省略号`;
  const multiLong = arbitrateAcpOutcome({
    promptWriteState: 'confirmed',
    firstStopCause: null,
    endTurnReceived: true,
    promptStopReason: 'end_turn',
    promptError: null,
    deliveryUnconfirmed: false,
    blockedReason: null,
    stopEvidence: cleanEv,
    reportText: `${preText}${longFinal}`,
    finalSegmentText: longFinal,
    bindingPatch: {},
  });
  assert.equal(multiLong.preview, longFinal);

  // 3. startAcpLifecycle 真实流式通知：tool_call_update 后收尾段作为 summary/preview，完整 reportText 无损
  class StreamChild extends EventEmitter {
    pid: number | undefined = undefined;
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    stdin: Writable;
    stdout: PassThrough;
    stderr: PassThrough;
    constructor(stIn: Writable, stOut: PassThrough) {
      super();
      this.stdin = stIn;
      this.stdout = stOut;
      this.stderr = new PassThrough();
    }
  }
  const out = new PassThrough();
  const childRef: { current: StreamChild | null } = { current: null };
  const input = new Writable({
    write(chunk, _enc, cb) {
      const msg = JSON.parse(chunk.toString('utf8')) as { id?: number; method?: string };
      if (msg.method === 'initialize') {
        out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: {} } })}\n`);
      } else if (msg.method === 'session/new') {
        out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-seg' } })}\n`);
      } else if (msg.method === 'session/prompt') {
        const pushUpdate = (update: Record<string, unknown>) => {
          out.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-seg', update } })}\n`);
        };
        pushUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'run_command', status: 'in_progress' });
        pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: preText } });
        pushUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', title: 'run_command', status: 'completed' });
        pushUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: finalText } });
        out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`);
      } else if (msg.method === 'session/close') {
        out.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
        setImmediate(() => {
          if (childRef.current) {
            childRef.current.exitCode = 0;
            childRef.current.emit('exit', 0, null);
            childRef.current.emit('close', 0, null);
          }
        });
      }
      cb();
    },
  });
  const child = new StreamChild(input, out);
  childRef.current = child;

  const handle = startAcpLifecycle({
    runId: 'run-seg-preview',
    cwd: process.cwd(),
    capabilities: { stop: 'process' },
    spawnProcess: () => child as unknown as ReturnType<Parameters<typeof startAcpLifecycle>[0]['spawnProcess']>,
    buildPromptBlocks: () => [{ type: 'text', text: 'fix' }],
  });

  const outcome = await handle.wait();
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.reportText, `${preText}${finalText}`);
  assert.equal(outcome.summary, finalBody);
  assert.equal(outcome.preview, finalBody);
});

test('validateAndLoadAgyImages 守卫：拒收 UNC / 设备路径 / NTFS ADS 与越界 realpath，锚定 realpathSafe(workspaceDir) 并放行外部/符号链接/硬链接', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-img-guard-'));
  const realParent = path.join(root, 'deep', 'parent');
  const realWs = path.join(realParent, 'ws');
  const extDir = path.join(root, 'external');
  const linkWs = path.join(root, 'ws-link');
  fs.mkdirSync(realWs, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });

  const wsPng = path.join(realWs, 'inside.png');
  const parentSharedPng = path.join(realParent, 'shared.png');
  const extPng = path.join(extDir, 'ext.png');
  const hardLinkPng = path.join(realWs, 'hard.png');
  const fileSymPng = path.join(realWs, 'sym.png');
  fs.writeFileSync(wsPng, VALID_PNG);
  fs.writeFileSync(parentSharedPng, VALID_PNG);
  fs.writeFileSync(extPng, VALID_PNG);

  let dirLink: ReturnType<typeof createSwitchableDirLink> | null = null;
  try {
    dirLink = createSwitchableDirLink(realWs, linkWs);

    // 1. 原始路径 UNC / 设备路径 / NTFS ADS 一律在打开文件前拒收为 invalid_image（校验 cause.reason 精确命中路径守卫）
    for (const [unsafe, expectedCauseReason] of [
      ['\\\\server\\share\\img.png', 'unc_or_network_path'],
      ['//server/share/img.png', 'unc_or_network_path'],
      ['\\\\?\\UNC\\server\\share\\img.png', 'unc_or_network_path'],
      ['file:////server/share/img.png', 'unc_or_network_path'],
      ['file://server/share/img.png', 'unc_or_network_path'],
      ['\\\\.\\pipe\\img.png', 'device_path'],
      ['\\\\.\\C:\\a\\img.png', 'device_path'],
      ['\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\img.png', 'device_path'],
      ['\\\\?\\C:img.png', 'device_path'],
      ['C:\\a\\img.png:ads', 'ntfs_ads'],
      ['\\\\?\\C:\\a\\img.png:$DATA', 'ntfs_ads'],
      ['file:///C:/a/img.png%3Aads', 'ntfs_ads'],
    ] as const) {
      assert.throws(
        () => validateAndLoadAgyImages([{ path: unsafe }], realWs, { image: true }),
        (err: unknown) =>
          err instanceof AcpSessionError &&
          err.reason === 'invalid_image' &&
          err.cause instanceof ContractError &&
          err.cause.code === ERROR_CODES.INVALID_INPUT &&
          err.cause.reason === expectedCauseReason,
        `必须由路径守卫拒收（${expectedCauseReason}）：${unsafe}`,
      );
    }

    // 2. realpathSafe 之后命中 UNC / 设备路径 / NTFS ADS 也必须由路径守卫拒收（绝不调用 openSync）
    const canonicalWsPng = fs.realpathSync.native(wsPng);
    for (const [realTarget, expectedCauseReason] of [
      ['\\\\server\\share\\target.png', 'unc_or_network_path'],
      ['\\\\.\\pipe\\target.png', 'device_path'],
      ['\\\\?\\C:\\a\\target.png:$DATA', 'ntfs_ads'],
    ] as const) {
      assert.throws(
        () =>
          validateAndLoadAgyImages([{ path: 'inside.png' }], realWs, { image: true }, {
            resolveReal: (p) => {
              const isTarget =
                process.platform === 'win32'
                  ? p.toLowerCase() === canonicalWsPng.toLowerCase()
                  : p === canonicalWsPng;
              return isTarget ? realTarget : fs.realpathSync.native(p);
            },
          }),
        (err: unknown) =>
          err instanceof AcpSessionError &&
          err.reason === 'invalid_image' &&
          err.cause instanceof ContractError &&
          err.cause.code === ERROR_CODES.INVALID_INPUT &&
          err.cause.reason === expectedCauseReason,
        `realpath 后命中不安全目标必须由路径守卫拒收（${expectedCauseReason}）：${realTarget}`,
      );
    }

    // 2b. Windows 跨盘/驱动器相对路径（如 C:shot.png）必须报 invalid_image，合法外部绝对路径继续放行
    assert.throws(
      () => validateAndLoadAgyImages([{ path: 'C:shot.png' }], realWs, { image: true }),
      (err: unknown) => err instanceof AcpSessionError && err.reason === 'invalid_image',
      '跨盘驱动器相对路径 C:shot.png 必须报 invalid_image 拒收',
    );
    const extAbsStillAllowed = validateAndLoadAgyImages([{ path: extPng }], realWs, { image: true });
    assert.equal(extAbsStillAllowed.blocks.length, 1, '合法外部绝对路径图片必须继续放行');

    // 3. 不安全 workspaceDir 拦截相对图片，但不误拦合法外部绝对路径
    assert.throws(
      () => validateAndLoadAgyImages([{ path: 'inside.png' }], '\\\\server\\share\\ws', { image: true }),
      (err: unknown) =>
        err instanceof AcpSessionError &&
        err.reason === 'invalid_image' &&
        err.cause instanceof ContractError &&
        err.cause.reason === 'unc_or_network_path',
    );
    assert.throws(
      () =>
        validateAndLoadAgyImages([{ path: 'inside.png' }], realWs, { image: true }, {
          resolveReal: () => '\\\\server\\share\\ws',
        }),
      (err: unknown) =>
        err instanceof AcpSessionError &&
        err.reason === 'invalid_image' &&
        err.cause instanceof ContractError &&
        err.cause.reason === 'unc_or_network_path',
    );
    const extWithUnsafeWs = validateAndLoadAgyImages(
      [{ absPath: extPng }],
      '\\\\server\\share\\ws',
      { image: true },
    );
    assert.equal(extWithUnsafeWs.blocks.length, 1);

    // 4. 相对路径锚定 realpathSafe(workspaceDir)：../shared.png 必须解析至 deep/parent/shared.png 而非 root/shared.png
    const anchored = validateAndLoadAgyImages([{ path: '../shared.png' }], linkWs, { image: true });
    assert.equal(anchored.blocks.length, 1);
    assert.equal(
      anchored.beforeImages[0]?.path.toLowerCase(),
      fs.realpathSync.native(parentSharedPng).toLowerCase(),
    );

    // 5. 合法外部绝对路径以及（宿主允许时的）硬链接与本地符号链接正常放行
    const extLoaded = validateAndLoadAgyImages([{ absPath: extPng }], realWs, { image: true });
    assert.equal(extLoaded.blocks.length, 1);
    assert.equal(extLoaded.blocks[0]?.['data'], VALID_PNG.toString('base64'));

    let hardCreated = false;
    try {
      fs.linkSync(extPng, hardLinkPng);
      hardCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EPERM' && code !== 'EACCES') throw err;
    }
    if (hardCreated) {
      const hardLoaded = validateAndLoadAgyImages([{ path: 'hard.png' }], realWs, { image: true });
      assert.equal(hardLoaded.blocks.length, 1);
      assert.equal(hardLoaded.beforeImages[0]?.bytes, VALID_PNG.length);
    }

    let symCreated = false;
    try {
      fs.symlinkSync(extPng, fileSymPng, 'file');
      symCreated = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EPERM' && code !== 'EACCES') throw err;
    }
    if (symCreated) {
      const symLoaded = validateAndLoadAgyImages([{ path: 'sym.png' }], realWs, { image: true });
      assert.equal(symLoaded.blocks.length, 1);
      assert.equal(
        symLoaded.beforeImages[0]?.path.toLowerCase(),
        fs.realpathSync.native(extPng).toLowerCase(),
      );
    }

    // 6. Windows 合法扩展本地路径 \\?\C:\... 放行
    if (process.platform === 'win32') {
      const realExt = fs.realpathSync.native(extPng);
      const extendedExt = realExt.startsWith('\\\\?\\') ? realExt : `\\\\?\\${realExt}`;
      const extPrefixed = validateAndLoadAgyImages([{ absPath: extendedExt }], realWs, { image: true });
      assert.equal(extPrefixed.blocks.length, 1);
    }
  } finally {
    dirLink?.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
