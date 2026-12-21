// tests/system/mcp-entry-os.test.mjs — plugin/runtime/run-mcp.mjs 真实入口子进程防递归与 --mode=peer 守卫系统测试。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { REPO_ROOT } from '../support/env.mjs';

const RUN_MCP_PATH = path.join(REPO_ROOT, 'plugin', 'runtime', 'run-mcp.mjs');

function spawnRunMcp(args, extraEnv, stdinLines = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUN_MCP_PATH, ...args], {
      env: { ...process.env, ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    for (const line of stdinLines) child.stdin.write(`${JSON.stringify(line)}\n`);
    child.stdin.end();
  });
}

test('run-mcp.mjs 真实子进程守卫：普通 Worker 拒启、残缺 peer 参数拒启、完整 peer 参数仅暴露 ask_peer', async () => {
  const normalBlocked = await spawnRunMcp([], { AGY_OVERSEER_WORKER_ROLE: 'acp' });
  assert.equal(normalBlocked.code, 1);
  assert.ok(normalBlocked.stderr.includes('WORKER_CONTEXT'));

  const incompletePeerBlocked = await spawnRunMcp(['--mode=peer', '--peer-run-id=r1'], { AGY_OVERSEER_WORKER_ROLE: 'acp' });
  assert.equal(incompletePeerBlocked.code, 1);
  assert.ok(incompletePeerBlocked.stderr.includes('WORKER_CONTEXT'));

  const incompletePeerNoWorker = await spawnRunMcp(['--mode=peer', '--peer-run-id=r1'], { AGY_OVERSEER_WORKER_ROLE: '' });
  assert.equal(incompletePeerNoWorker.code, 1);
  assert.ok(incompletePeerNoWorker.stderr.includes('PEER_CONFIG_INVALID'));

  const validPeerProc = await spawnRunMcp(
    ['--mode=peer', '--peer-run-id=r1', '--peer-token=t1', '--peer-port=45123', '--peer-instance-id=i1'],
    { AGY_OVERSEER_WORKER_ROLE: 'acp' },
    [{ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }],
  );
  assert.equal(validPeerProc.code, 0, validPeerProc.stderr);
  const procFrames = validPeerProc.stdout.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.deepEqual(procFrames[0].result.tools.map((item) => item.name), ['ask_peer']);
});
