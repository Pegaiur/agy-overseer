// tests/unit/mcp/peer-server.test.mjs — --mode=peer 内存协议分流、参数解析与隔离单测（零子进程/HTTP）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { startMcpEntry } from '../../../src/mcp/entry.mjs';
import { parsePeerServerArgs, parseStrictPeerModeArgs } from '../../../src/mcp/peer-server.mjs';
import { waitFor } from '../../support/env.mjs';

test('1. --mode=peer 完整参数 + 非空 worker 标记仅暴露 ask_peer 并拒绝宿主工具', async (t) => {
  const peerIn = new PassThrough();
  const peerOut = new PassThrough();
  const peerLines = [];
  const rl = readline.createInterface({ input: peerOut, crlfDelay: Infinity });
  rl.on('line', (l) => peerLines.push(JSON.parse(l)));
  const entry = startMcpEntry({
    argv: [
      '--mode=peer',
      '--peer-run-id=run-peer-1',
      '--peer-token=tok-peer-1',
      '--peer-port=45123',
      '--peer-instance-id=inst-peer-1',
    ],
    env: { AGY_OVERSEER_WORKER_ROLE: 'acp' },
    input: peerIn,
    output: peerOut,
    peerHttpPost: async ({ body }) => ({ ok: true, data: { from: 'peer-b', answer: `echo:${body.question}` } }),
  });
  t.after(() => {
    rl.close();
    entry.transport.close();
  });

  assert.equal(entry.mode, 'peer');
  peerIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })}\n`);
  peerIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  peerIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'overseer_dispatch', arguments: {} } })}\n`);
  peerIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'ask_peer', arguments: { to: 'b', question: 'hi?' } } })}\n`);
  await waitFor(() => peerLines.length >= 4, { timeoutMs: 2000, label: 'peer-server 4 帧回包' });

  assert.deepEqual(peerLines.find((m) => m.id === 2).result.tools.map((item) => item.name), ['ask_peer']);
  const deniedFrame = peerLines.find((m) => m.id === 3);
  assert.equal(deniedFrame.result.isError, true);
  assert.equal(deniedFrame.result.structuredContent.error.code, 'UNSUPPORTED_TOOL');
  const askFrame = peerLines.find((m) => m.id === 4);
  assert.equal(askFrame.result.isError, false);
  assert.equal(askFrame.result.structuredContent.data.answer, 'echo:hi?');
});

test('2. 残缺 peer 参数回落防递归/报 PEER_CONFIG_INVALID、--timeout-ms 校验、前导 -- token 解析与依赖隔离', async (t) => {
  assert.throws(
    () => startMcpEntry({ argv: ['--mode=peer', '--peer-run-id=r1', '--peer-token=t1'], env: { AGY_OVERSEER_WORKER_ROLE: '' } }),
    (err) => err?.code === 'PEER_CONFIG_INVALID',
  );

  for (const badTimeoutArg of [['--timeout-ms=abc'], ['--timeout-ms=50'], ['--timeout-ms']]) {
    assert.throws(
      () => startMcpEntry({
        argv: ['--mode=peer', '--peer-run-id=r1', '--peer-token=t1', '--peer-port=45123', '--peer-instance-id=i1', ...badTimeoutArg],
        env: { AGY_OVERSEER_WORKER_ROLE: '' },
      }),
      (err) => err?.code === 'PEER_CONFIG_INVALID',
    );
    assert.throws(
      () => parsePeerServerArgs(['--run-id=r1', '--peer-token=t1', '--port=45123', '--instance-id=i1', ...badTimeoutArg]),
      (err) => err?.code === 'PEER_CONFIG_INVALID',
    );
  }
  assert.equal(
    parsePeerServerArgs(['--run-id=r1', '--peer-token=t1', '--port=45123', '--instance-id=i1']).timeoutMs,
    95_000,
  );

  // 非空 worker 环境 + 残缺 peer 参数：维持防递归拦截
  const workerFallback = startMcpEntry({
    argv: ['--mode=peer', '--run-id=r1', '--peer-token=t1', '--port=45123', '--instance-id=i1'],
    env: { AGY_OVERSEER_WORKER_ROLE: 'acp' },
    input: new PassThrough(),
    output: new PassThrough(),
  });
  t.after(() => {
    workerFallback.transport.close();
    workerFallback.server.close();
  });
  assert.equal(workerFallback.host.isWorkerEnv, true);
  const blocked = await workerFallback.server.handleMessage({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'overseer_query', arguments: { view: 'list' } },
  });
  assert.equal(blocked.error.code, -32001);

  // 以 -- 开头的等号参数值（--peer-token=--leading-dash-token）解析完整无截断
  const strictDashTok = parseStrictPeerModeArgs([
    '--mode=peer',
    '--peer-port=45678',
    '--peer-instance-id=inst-dash',
    '--peer-run-id=run-dash',
    '--peer-token=--leading-dash-token',
  ]);
  assert.equal(strictDashTok.valid, true);
  assert.equal(strictDashTok.port, 45678);
  assert.equal(strictDashTok.instanceId, 'inst-dash');
  assert.equal(strictDashTok.runId, 'run-dash');
  assert.equal(strictDashTok.peerToken, '--leading-dash-token');

  const looseDashTok = parsePeerServerArgs([
    '--peer-port=45678',
    '--peer-instance-id=inst-dash',
    '--peer-run-id=run-dash',
    '--peer-token=--leading-dash-token',
  ]);
  assert.equal(looseDashTok.peerToken, '--leading-dash-token');

  // 隔离检查：peer-server.mjs 严禁引入 tool-defs.mjs 或 contract.mjs
  const peerServerSrc = fs.readFileSync(new URL('../../../src/mcp/peer-server.mjs', import.meta.url), 'utf8');
  assert.equal(/tool-defs\.mjs|contract\.mjs/.test(peerServerSrc), false);
});
