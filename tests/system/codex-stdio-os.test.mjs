// 系统层 OS 实测：Codex stdio 真实子进程通信、环境清洗、stderr 脱敏截断、不可写快拒与归档关闭预算透传。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createCodexGpt, defaultConnect } from '../../src/adapters/codex-gpt.mjs';
import { withTempDir } from '../support/env.mjs';

test('defaultConnect 固定无 -c 参数、清洗敏感环境变量、排空脱敏 4KB stderr、异步 onRequest 抛错回 -32603', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-stdio-');
  const fakeAppServer = path.join(tmpDir, 'app-server');
  const scriptBody = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const receivedResponses = {};
let waitRes = null;

// 持续写入 > 8KB stderr（含敏感凭据），验证排空不阻塞 + 4KB 脱敏尾部
process.stderr.write('HEAD_NOISE '.repeat(600) + '\\n');
process.stderr.write('Authorization: Bearer super_secret_token_999 sk-secretkey1234567890 AIzaSyTestFakeKey1234567890 ANTIGRAVITY_CSRF_TOKEN=leak123 ANTIGRAVITY_COLON_SECRET: colon_leak_999\\n');
process.stderr.write('TAIL_MARKER_OK\\n');

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'inspect') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        argv: process.argv.slice(2),
        role: process.env.AGY_OVERSEER_WORKER_ROLE || null,
        hasCsrf: 'ANTIGRAVITY_CSRF_TOKEN' in process.env,
        hasPluginData: 'PLUGIN_DATA' in process.env,
        hasPluginRoot: 'PLUGIN_ROOT' in process.env,
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'trigger_server_requests') {
    waitRes = msg.id;
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'srv-throw', method: 'boom/async', params: {} }) + '\\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'srv-unhandled', method: 'unknown/method', params: {} }) + '\\n');
    return;
  }
  if (msg.id === 'srv-throw' || msg.id === 'srv-unhandled') {
    receivedResponses[msg.id] = msg;
    if (receivedResponses['srv-throw'] && receivedResponses['srv-unhandled'] && waitRes !== null) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: waitRes, result: receivedResponses }) + '\\n');
      waitRes = null;
    }
  }
});
`;
  fs.writeFileSync(fakeAppServer, scriptBody, 'utf8');

  const conn = defaultConnect({
    exe: process.execPath,
    cwd: tmpDir,
    env: {
      ...process.env,
      ANTIGRAVITY_CSRF_TOKEN: 'must-strip',
      PLUGIN_DATA: 'must-strip',
      PLUGIN_ROOT: 'must-strip',
    },
    rpcTimeoutMs: 5_000,
  });

  try {
    conn.onRequest((req) => {
      if (req.method === 'boom/async') {
        return Promise.reject(new Error('handler exploded asynchronously'));
      }
      return undefined;
    });

    const info = await conn.request('inspect', {});
    assert.deepEqual(info.argv, ['--listen', 'stdio://'], 'defaultConnect 必须固定传 [app-server, --listen, stdio://]，无 -c 参数');
    assert.equal(info.role, 'gpt');
    assert.equal(info.hasCsrf, false);
    assert.equal(info.hasPluginData, false);
    assert.equal(info.hasPluginRoot, false);

    const srvReplies = await conn.request('trigger_server_requests', {});
    assert.equal(srvReplies['srv-throw'].error.code, -32603, '异步 onRequest 抛错必须返回 -32603');
    assert.ok(srvReplies['srv-throw'].error.message.includes('handler exploded'));
    assert.equal(srvReplies['srv-unhandled'].error.code, -32601, '未处理 serverRequest 必须返回 -32601');

    const tail = conn.getStderrTail();
    assert.ok(Buffer.byteLength(tail, 'utf8') <= 4096, 'stderr 尾部必须限制在 4 KB 以内');
    assert.ok(tail.includes('TAIL_MARKER_OK'));
    assert.ok(!tail.includes('super_secret_token_999'), 'Bearer 令牌必须脱敏');
    assert.ok(!tail.includes('sk-secretkey1234567890'), 'API key 必须脱敏');
    assert.ok(!tail.includes('AIzaSyTestFakeKey1234567890'), 'AIza key 必须脱敏');
    assert.ok(!tail.includes('leak123'), 'ANTIGRAVITY_*= 值必须脱敏');
    assert.ok(!tail.includes('colon_leak_999'), 'ANTIGRAVITY_*: 值必须脱敏');
  } finally {
    await conn.close();
    assert.doesNotThrow(() => conn.notify('after/close', {}));
  }
});

test('defaultConnect.request 在子进程已退出或 stdin 不可写时立即 reject，不等待 rpcTimeoutMs', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-quick-exit-');
  fs.writeFileSync(path.join(tmpDir, 'app-server'), 'process.exit(0);\n', 'utf8');
  const connQuickExit = defaultConnect({
    exe: process.execPath,
    cwd: tmpDir,
    rpcTimeoutMs: 5_000,
  });
  const startedAt = Date.now();
  await assert.rejects(
    () => connQuickExit.request('initialize', {}, 5_000),
    /连接已断开|连接已关闭|stdin 不可写|写入失败/,
  );
  assert.ok(Date.now() - startedAt < 1_500, '不可写或断连时必须立即清除定时器并 reject，不得苦等 rpcTimeoutMs');
  await connQuickExit.close();
});

test('archiveThread 默认连接包装器不得覆盖归档传入的短 closeGraceMs 与 killWaitMs', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-codex-arch-wrap-');
  fs.writeFileSync(
    path.join(tmpDir, 'app-server'),
    [
      "const rl = require('node:readline').createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      '  const m = JSON.parse(line);',
      '  if (m.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");',
      '  if (m.method === "thread/archive") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\\n");',
      '});',
      'setInterval(() => {}, 10000);',
    ].join('\n'),
    'utf8',
  );
  const prodAdapter = createCodexGpt({
    resolveExe: () => process.execPath,
    closeGraceMs: 5_000,
    killWaitMs: 5_000,
  });
  const startedAt = Date.now();
  const prodRes = await prodAdapter.archiveThread('th-prod-wrapper', {
    cwd: tmpDir,
    timeoutMs: 600,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(prodRes.ok, true, `生产包装器归档应成功，实际：${JSON.stringify(prodRes)}`);
  assert.equal(prodRes.warning, undefined, `归档自定义短 closeGraceMs 生效时应在预算内干净退出，实际告警：${prodRes.warning}`);
  assert.ok(elapsed < 2_000, `不得被适配器默认 5000ms closeGraceMs 覆盖，实际耗时 ${elapsed}ms`);
});
