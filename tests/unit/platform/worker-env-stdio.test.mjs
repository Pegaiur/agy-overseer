// 平台层 worker 角色判定、黑名单环境清洗与 codex-stdio 无头交互告警单测（零真实 child_process）。
import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { buildCodexEnv, connectCodexStdio, rejectHeadlessServerRequest } from '../../../src/platform/codex-stdio.mjs';
import { buildWorkerEnv } from '../../../src/platform/fs-security.mjs';
import { hasWorkerRoleEnv } from '../../../src/shared/primitives.mjs';
import { delay } from '../../support/env.mjs';
import { createFakeChildProcess } from '../../support/fakes/acp-proc.mjs';

test('1. 空串/纯空白 AGY_OVERSEER_WORKER_ROLE 不误判，黑名单环境清洗保留代理/证书/工具链', () => {
  assert.equal(hasWorkerRoleEnv({}), false);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: '' }), false);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: '   \t  ' }), false);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: 'acp' }), true);
  assert.equal(hasWorkerRoleEnv({ AGY_OVERSEER_WORKER_ROLE: 'gpt' }), true);

  const rawEnv = {
    PATH: 'C:\\Tools',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: 'localhost,127.0.0.1',
    NODE_EXTRA_CA_CERTS: 'C:\\certs\\corp.pem',
    CARGO_HOME: 'C:\\cargo',
    GOPATH: 'C:\\go',
    OPENAI_API_KEY: 'sk-secret',
    ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9999',
    PLUGIN_ROOT: 'C:\\plugin',
    PLUGIN_DATA: 'C:\\plugin-data',
    PLUGIN_CUSTOM_TOKEN: 'secret-plugin',
    agy_overseer_worker_role: 'stale',
  };
  for (const [env, expectedRole] of [
    [buildWorkerEnv(rawEnv), 'acp'],
    [buildCodexEnv(rawEnv), 'gpt'],
  ]) {
    assert.equal(env.AGY_OVERSEER_WORKER_ROLE, expectedRole);
    assert.equal(env.agy_overseer_worker_role, undefined);
    assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7890');
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(env.NO_PROXY, 'localhost,127.0.0.1');
    assert.equal(env.NODE_EXTRA_CA_CERTS, 'C:\\certs\\corp.pem');
    assert.equal(env.CARGO_HOME, 'C:\\cargo');
    assert.equal(env.GOPATH, 'C:\\go');
    assert.equal(env.OPENAI_API_KEY, 'sk-secret');
    assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, undefined);
    assert.equal(env.ANTIGRAVITY_LS_ADDRESS, undefined);
    assert.equal(env.PLUGIN_ROOT, undefined);
    assert.equal(env.PLUGIN_DATA, undefined);
    assert.equal(env.PLUGIN_CUSTOM_TOKEN, undefined);
  }
});

test('2. codex-stdio 无头服务端交互请求返回 -32000 interaction_unavailable 并暴露告警', async () => {
  const reqRes = rejectHeadlessServerRequest({ method: 'item/commandExecution/requestApproval' });
  assert.equal(reqRes.error?.code, -32000);
  assert.match(reqRes.error?.message, /interaction_unavailable/);

  const seenWarnings = [];
  const fakeCodex = createFakeChildProcess({ pid: 3344, autoCloseOnExit: true });
  const sentReplies = [];
  fakeCodex.stdin.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) sentReplies.push(JSON.parse(line));
    }
  });
  const conn = connectCodexStdio({
    exe: 'codex.exe',
    cwd: os.tmpdir(),
    spawnFn: () => fakeCodex,
    onWarning: (code) => seenWarnings.push(code),
    closeGraceMs: 50,
    killWaitMs: 50,
  });
  fakeCodex.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'item/fileChange/requestApproval', params: {} })}\n`);
  await delay(20);
  assert.deepEqual(seenWarnings, ['interaction_unavailable']);
  assert.deepEqual(conn.getWarnings(), ['interaction_unavailable']);
  assert.equal(sentReplies[0].id, 77);
  assert.equal(sentReplies[0].error.code, -32000);
  fakeCodex.emitExit(0, null);
  const closeRes = await conn.close();
  assert.equal(closeRes.ok, true);
  assert.equal(closeRes.stopEvidence.exitSeen, true);
});

test('3. P1-3 回归：自定义 onRequest 接管异线程交互请求时不越权触发 onWarning，兜底携带 { method, params }', async () => {
  const seenWarnings = [];
  const fakeChild = createFakeChildProcess({ pid: 7373, autoCloseOnExit: true });
  fakeChild.stdin.on('end', () => setImmediate(() => fakeChild.emitExit(0, null)));
  const conn = await connectCodexStdio({
    exe: 'C:\\fake\\codex.exe',
    cwd: process.cwd(),
    closeGraceMs: 30,
    killWaitMs: 30,
    spawnFn: () => fakeChild,
    execFileFn: () => {
      throw new Error('单测严禁触发真实 taskkill');
    },
    onWarning: (code, detail) => seenWarnings.push({ code, detail }),
  });
  conn.onRequest((msg) => {
    if (msg.id === 42) {
      return { error: { code: -32000, message: 'interaction_unavailable: foreign thread' } };
    }
    return undefined;
  });
  fakeChild.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 42,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'other-thread', turnId: 'other-turn' },
    })}\n`,
  );
  await delay(20);
  assert.deepEqual(seenWarnings, [], '自定义 onRequest 已接管时传输层不得无条件触发 onWarning');

  fakeChild.stdout.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 43,
      method: 'item/fileChange/requestApproval',
      params: { threadId: 'thr-fallback', turnId: 'turn-fallback' },
    })}\n`,
  );
  await delay(20);
  assert.equal(seenWarnings.length, 1);
  assert.equal(seenWarnings[0].code, 'interaction_unavailable');
  assert.equal(seenWarnings[0].detail?.method, 'item/fileChange/requestApproval');
  assert.equal(seenWarnings[0].detail?.params?.threadId, 'thr-fallback');
  await conn.close();
});
