// 真实 Sidecar 进程系统测试：并发冷启单飞、优雅重载轮换退出与 SIGKILL 崩溃残留自动恢复。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createIpcClient } from '../../src/mcp/ipc-client.mjs';
import { IPC_MAJOR } from '../../src/shared/contract.mjs';
import { REPO_ROOT, buildCleanEnv, removeDirWithRetry, waitFor, withTempDir } from '../support/env.mjs';

const SIDECAR_ENTRY_PATH = path.join(REPO_ROOT, 'src', 'sidecar', 'entry.mjs');

function rawHttpRequest({ port, method, reqPath, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function waitForExit(child, timeoutMs = 3_000) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`等待 Sidecar 进程退出超时（${timeoutMs}ms，pid=${child.pid ?? 'unknown'}）`));
    }, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function killSafe(pid) {
  if (!pid) return;
  try { process.kill(pid, 'SIGKILL'); } catch {}
}

/**
 * 统一在单一 t.after() 内有序清理（node:test t.after 为 FIFO）：先优雅 reload 退出全部子进程，再删临时目录。
 */
function setupSidecarSandbox(t, prefix) {
  const dataDir = withTempDir(null, prefix);
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  const trackedChildren = new Map();

  t.after(async () => {
    try {
      if (fs.existsSync(descPath)) {
        const desc = JSON.parse(fs.readFileSync(descPath, 'utf8'));
        await rawHttpRequest({
          port: desc.port,
          method: 'POST',
          reqPath: '/v1/admin/reload',
          headers: { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': desc.instanceId },
          body: JSON.stringify({ ifInstanceId: desc.instanceId }),
        });
      }
    } catch {}
    await waitFor(() => !fs.existsSync(descPath), { timeoutMs: 2_000, intervalMs: 25, label: 'sidecar desc removed' }).catch(() => {});
    for (const child of trackedChildren.values()) {
      if (child.exitCode === null && child.signalCode === null) {
        killSafe(child.pid);
      }
      await waitForExit(child, 2_000).catch(() => {});
    }
    await removeDirWithRetry(dataDir);
  });

  return { dataDir, descPath, trackedChildren };
}

test('1. 真实 Sidecar 并发冷启单飞仅拉起 1 进程，优雅 reload 退出清理描述文件并可轮换新实例', async (t) => {
  const { dataDir, descPath, trackedChildren } = setupSidecarSandbox(t, 'ovsr-sys-proc-sf-');
  const spawnedChildren = [];

  const clientEnv = buildCleanEnv(dataDir);
  const makeClient = () =>
    createIpcClient({
      dataDir,
      sidecarEntryPath: SIDECAR_ENTRY_PATH,
      env: clientEnv,
      lazyStart: true,
      coldStartTimeoutMs: 4_000,
      pollIntervalMs: 30,
      connectTimeoutMs: 500,
      callTimeoutMs: 1_500,
      spawnImpl: (...args) => {
        const child = spawn(...args);
        trackedChildren.set(child.pid, child);
        spawnedChildren.push(child);
        return child;
      },
    });

  const clients = [makeClient(), makeClient(), makeClient()];
  const results = await Promise.all(
    clients.map((c) => c.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })),
  );
  assert.ok(results.every((r) => r.ok === true));
  assert.equal(spawnedChildren.length, 1, '并发冷启必须单飞合并为 1 个真实 Sidecar 进程');
  assert.equal(fs.existsSync(descPath), true);

  const desc1 = JSON.parse(fs.readFileSync(descPath, 'utf8'));
  assert.equal(desc1.ipcMajor, IPC_MAJOR);

  // 优雅 reload 退出，等待旧进程真实退出并清理描述文件，避免撞入迟放锁重试窗口
  const firstChild = spawnedChildren[0];
  const reloadRes = await rawHttpRequest({
    port: desc1.port,
    method: 'POST',
    reqPath: '/v1/admin/reload',
    headers: { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': desc1.instanceId },
    body: JSON.stringify({ ifInstanceId: desc1.instanceId }),
  });
  assert.equal(reloadRes.status, 202);
  await Promise.all([
    waitFor(() => !fs.existsSync(descPath), { timeoutMs: 3_000, intervalMs: 25, label: 'old sidecar removed desc' }),
    waitForExit(firstChild, 3_000),
  ]);
  assert.notEqual(firstChild.exitCode, null, '优雅 reload 后旧 Sidecar 进程应已真实退出');

  // 下次调用重新拉起全新 instanceId
  const afterRotate = await makeClient().call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
  assert.equal(afterRotate.ok, true);
  const desc2 = JSON.parse(fs.readFileSync(descPath, 'utf8'));
  assert.notEqual(desc2.instanceId, desc1.instanceId, '轮换后必须生成全新 instanceId');
  assert.equal(spawnedChildren.length, 2);
});

test('2. 真实 Sidecar 意外崩溃/被杀残留过期描述后，下次调用自动探测离线并重拉起自愈', async (t) => {
  const { dataDir, descPath, trackedChildren } = setupSidecarSandbox(t, 'ovsr-sys-proc-crash-');

  const child1 = spawn(process.execPath, [SIDECAR_ENTRY_PATH], {
    env: buildCleanEnv(dataDir, { PLUGIN_DATA: dataDir }),
    stdio: 'ignore',
    windowsHide: true,
  });
  trackedChildren.set(child1.pid, child1);

  await waitFor(() => fs.existsSync(descPath), { timeoutMs: 4_000, intervalMs: 25, label: 'initial sidecar descriptor created' });
  const desc1 = JSON.parse(fs.readFileSync(descPath, 'utf8'));
  assert.equal(desc1.ipcMajor, IPC_MAJOR);

  // 强制杀死 Sidecar（模拟崩溃，磁盘残留过期 sidecar-ipc.json）
  const exited = waitForExit(child1, 3_000);
  process.kill(child1.pid, 'SIGKILL');
  await exited;
  assert.ok(child1.exitCode !== null || child1.signalCode !== null, 'SIGKILL 后必须观测到真实进程退出状态');
  trackedChildren.delete(child1.pid);

  const client = createIpcClient({
    dataDir,
    sidecarEntryPath: SIDECAR_ENTRY_PATH,
    env: buildCleanEnv(dataDir),
    lazyStart: true,
    coldStartTimeoutMs: 4_000,
    pollIntervalMs: 30,
    connectTimeoutMs: 500,
    callTimeoutMs: 1_500,
    spawnImpl: (...args) => {
      const child = spawn(...args);
      trackedChildren.set(child.pid, child);
      return child;
    },
  });

  const res = await client.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
  assert.equal(res.ok, true, `Sidecar 被杀后下次调用应自动重拉起自愈，实际返回：${JSON.stringify(res)}`);
  const desc2 = JSON.parse(fs.readFileSync(descPath, 'utf8'));
  assert.notEqual(desc2.instanceId, desc1.instanceId, '自愈后的 Sidecar 应具有全新 instanceId');
});
