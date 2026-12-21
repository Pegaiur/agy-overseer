// 系统层 OS 实测：真实子孙进程在 Windows taskkill /T /F 或 POSIX 进程组下的停稳验证。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spawnManagedProcess } from '../../src/platform/process-tree.mjs';
import { withTempDir } from '../support/env.mjs';

test('真实子孙进程停稳实测（Windows taskkill /T /F 或 POSIX 进程组）', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-proc-tree-real-');
  const pidFile = path.join(tmpDir, 'grandchild.pid');
  const childScript = `
    const fs = require('node:fs');
    const { spawn } = require('node:child_process');
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid), 'utf8');
    process.stdout.write('READY\\n');
    setInterval(() => {}, 10000);
  `;
  const proc = spawnManagedProcess({
    exe: process.execPath,
    args: ['-e', childScript],
    cwd: tmpDir,
  });
  let ready = false;
  proc.child.stdout.on('data', (chunk) => {
    if (chunk.toString('utf8').includes('READY')) ready = true;
  });
  const deadline = Date.now() + 5_000;
  while (!ready && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  if (!ready) {
    await proc.stop({ totalBudgetMs: 2_000 });
    t.skip('沙盒环境未能按时启动真实孙进程');
    return;
  }
  const ev = await proc.stop({
    cause: 'cancelled',
    totalBudgetMs: 4_000,
    gracefulBudgetMs: 200,
    forceKillBudgetMs: 3_000,
    cleanupBudgetMs: 800,
  });
  assert.equal(ev.forced, true);
  assert.equal(ev.exitSeen, true);
  const grandPid = Number.parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
  assert.ok(Number.isInteger(grandPid) && grandPid > 0);
  await new Promise((r) => setTimeout(r, 100));
  let grandAlive = false;
  try {
    process.kill(grandPid, 0);
    grandAlive = true;
  } catch {
    grandAlive = false;
  }
  assert.equal(grandAlive, false, '孙进程应已随进程树终止');
});
