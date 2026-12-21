// Codex 显式目标投递前 thread/read 失败阻断回归与 parseExecutionSnapshot 回显披露（留待 Batch 3B 合入 codex-gpt.test.mjs）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexGpt } from '../../../src/adapters/codex-gpt.mjs';
import { parseExecutionSnapshot } from '../../../src/shared/workers.mjs';
import { withTempDir } from '../../support/env.mjs';

test('1. 回归 P0-3：Codex 显式目标投递前 thread/read 报错阻断且绝不发 turn/start', async (t) => {
  let turnStartCalled = false;
  let threadStartModel = null;
  const fakeConn = {
    onEvent() {},
    onRequest() {},
    onClose() {},
    async request(method, params) {
      if (method === 'initialize') return {};
      if (method === 'thread/start') {
        threadStartModel = params?.model ?? null;
        return { thread: { id: 'thr-p03' }, model: 'gpt-5', reasoningEffort: 'high' };
      }
      if (method === 'thread/read') throw new Error('ETIMEDOUT reading thread');
      if (method === 'turn/start') {
        turnStartCalled = true;
        return { turn: { id: 'turn-should-not-run' } };
      }
      return {};
    },
    notify() {},
    async close() {
      return { ok: true, exited: true };
    },
  };
  const gpt = createCodexGpt({
    resolveExe: async () => 'C:\\fake\\codex.exe',
    connect: async () => fakeConn,
  });
  const tmpDir = withTempDir(t, 'ovsr-b1-p03-');
  const out = await gpt.start(
    {
      runId: 'run-p03',
      project: { id: 'p', root: tmpDir },
      runsDir: tmpDir,
      purpose: 'research',
      executionProfile: { model: 'gpt-5', thoughtLevel: 'high' },
      input: { prompt: 'hello', title: 'p03' },
    },
    { assertCurrent() {}, async beforeSend() {}, async record() {}, progress() {} },
  ).done;
  assert.equal(threadStartModel, 'gpt-5', '必须走显式目标分支（hasExplicitTarget === true）');
  assert.equal(turnStartCalled, false, 'thread/read 真实报错时严禁绕过直接调用 turn/start');
  assert.equal(out.status, 'unknown');
  assert.equal(out.reason, 'pre_send_check_failed');
});

test('2. parseExecutionSnapshot：mode/access 可选 + requested/observed 披露 + 兼读旧 v2.6 快照', () => {
  const v3Snap = parseExecutionSnapshot({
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
  assert.ok(v3Snap);
  assert.equal(v3Snap.observed.model, 'gemini-helium');
  assert.equal(v3Snap.mode, undefined);
  assert.equal(v3Snap.access, undefined);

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
