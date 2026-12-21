// Batch 4 Sidecar 生命周期、短退避单写锁、跨代接管、原子排空与 workers/Codex 按需热读集成测试。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  IPC_FEATURES,
  IPC_MAJOR,
  OVERSEER_VERSION,
  parseInput,
} from '../../src/shared/contract.mjs';
import { makeExecutionSnapshot } from '../../src/shared/workers.mjs';
import { createIpcClient } from '../../src/mcp/ipc-client.mjs';
import { createMcpServer } from '../../src/mcp/server.mjs';
import { createDriverRegistry } from '../../src/adapters/driver-registry.mjs';
import { createCaseEngine } from '../../src/sidecar/case-engine.mjs';
import { acquireSidecarLock } from '../../src/sidecar/lock.mjs';
import { startIpc } from '../../src/sidecar/ipc.mjs';
import { createService } from '../../src/sidecar/service.mjs';
import { createWorkersHotLoader, createCodexProbeCache } from '../../src/sidecar/workers.mjs';
import { createSceneOpener } from '../../src/sidecar/scene.mjs';
import { openStore } from '../../src/store/index.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SIDECAR_ENTRY_PATH = path.join(REPO_ROOT, 'src', 'sidecar', 'entry.mjs');
const REAL_TMP = fs.realpathSync(os.tmpdir());

function mkTmp(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(REAL_TMP, prefix)));
}

function makeV4Desc({ port, instanceId, version = OVERSEER_VERSION, features = [...IPC_FEATURES] }) {
  return { ipcMajor: IPC_MAJOR, features, version, instanceId, port };
}

function makeV4Health({
  port,
  instanceId,
  version = OVERSEER_VERSION,
  ready = true,
  draining = false,
  activeRuns = 0,
  activeCases = 0,
  waitingCases = 0,
  features = [...IPC_FEATURES],
  workersRevision = 0,
  workerWarnings = [],
}) {
  return {
    ok: true,
    ipcMajor: IPC_MAJOR,
    features,
    version,
    instanceId,
    port,
    ready,
    draining,
    activeRuns,
    activeCases,
    waitingCases,
    workersRevision,
    workersStatus: 'ok',
    workerWarnings,
  };
}

function makeV3Desc(opts) {
  return makeV4Desc(opts);
}

function makeV3Health(opts) {
  return makeV4Health(opts);
}

function makeJsonResp(status, body, headers = {}) {
  const hdrs = new Headers(headers);
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: hdrs,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
    async json() {
      return typeof body === 'string' ? JSON.parse(body) : body;
    },
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForFile(filePath, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await sleep(25);
  }
  return false;
}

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

test('1. 多路并发 MCP 冷启单飞懒拉起与 lock.mjs 异步退避单写者胜出（败者静默退出不删锁）', async () => {
  const dataDir = mkTmp('ovsr-b4-singleflight-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    // 1a) lock.mjs 并发异步竞争：5 路同时争抢，恰好 1 路胜出，其余 4 路退避耗尽静默返回 busy 且释放为空操作不删锁
    const contenders = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        acquireSidecarLock(dataDir, {
          instanceId: `c-${i}`,
          pid: 5000 + i,
          busyTimeoutMs: 10,
          backoffDelaysMs: [10, 15, 20],
          maxWaitMs: 70,
          jitterMaxMs: 5,
        }),
      ),
    );
    const winners = contenders.filter((c) => c.acquired);
    const losers = contenders.filter((c) => !c.acquired);
    assert.equal(winners.length, 1, '并发争抢只允许唯一写者胜出');
    assert.equal(losers.length, 4);
    for (const loser of losers) {
      assert.equal(loser.reason, 'busy');
      assert.ok(loser.attempts >= 1);
      loser.release(); // 败者释放为空操作
    }
    const lockPath = winners[0].lockPath;
    assert.equal(fs.existsSync(lockPath), true);
    // 胜者仍持锁时，新竞争者依然拿不到锁（证明败者 release 未破坏锁）
    const stillLocked = await acquireSidecarLock(dataDir, {
      instanceId: 'after-loser-release',
      busyTimeoutMs: 5,
      backoffDelaysMs: [5],
      maxWaitMs: 20,
      jitterMaxMs: 0,
    });
    assert.equal(stillLocked.acquired, false);
    winners[0].release();

    // 1b) 多路并发 MCP 客户端冷启单飞合并：仅 spawn 1 次，均拿到同一就绪 v3 实例
    let spawnCount = 0;
    const desc = makeV3Desc({ port: 44101, instanceId: 'inst-sf-1' });
    const fakeSpawn = () => {
      spawnCount += 1;
      setTimeout(() => {
        fs.writeFileSync(descPath, JSON.stringify(desc), 'utf8');
      }, 40);
      return { pid: 99991, on() {}, unref() {} };
    };
    const fakeFetch = async (url) => {
      if (url.endsWith('/v1/health')) {
        return makeJsonResp(200, makeV3Health({ port: 44101, instanceId: 'inst-sf-1' }), {
          'X-Overseer-Version': OVERSEER_VERSION,
          'X-Overseer-Instance-Id': 'inst-sf-1',
        });
      }
      return makeJsonResp(200, { ok: true, data: { workspaces: [], projects: [] } }, {
        'X-Overseer-Version': OVERSEER_VERSION,
        'X-Overseer-Instance-Id': 'inst-sf-1',
      });
    };

    const clients = Array.from({ length: 4 }, () =>
      createIpcClient({
        dataDir,
        sidecarEntryPath: path.join(dataDir, 'fake-run-sidecar.mjs'),
        lazyStart: true,
        coldStartTimeoutMs: 2000,
        pollIntervalMs: 20,
        spawnImpl: fakeSpawn,
        fetchImpl: fakeFetch,
      }),
    );

    const results = await Promise.all(
      clients.map((c) => c.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })),
    );
    assert.equal(spawnCount, 1, '同 dataDir 并发冷启必须单飞合并为 1 次 spawn');
    assert.ok(results.every((r) => r.ok === true));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('2. tools/list 与 resources/read（ui://）绝不触发 Sidecar 懒拉起', async () => {
  const dataDir = mkTmp('ovsr-b4-nolazy-');
  try {
    let spawnCount = 0;
    let fetchCount = 0;
    const ipc = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-sidecar.mjs'),
      lazyStart: true,
      spawnImpl: () => {
        spawnCount += 1;
        return { pid: 1234, on() {}, unref() {} };
      },
      fetchImpl: async () => {
        fetchCount += 1;
        throw new Error('不应触发 fetch');
      },
    });
    const server = createMcpServer({
      host: { pluginRoot: 'C:\\plug', pluginData: dataDir, hasPluginData: true, isWorkerEnv: false },
      ipc,
      readBoard: async () => '<html><body>board</body></html>',
    });

    const initRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    });
    assert.equal(initRes.result.serverInfo.name, 'agy-overseer');

    const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(listRes.result.tools.length, 10);

    const resList = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} });
    const uiUri = resList.result.resources[0].uri;
    const readRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: uiUri },
    });
    assert.ok(readRes.result.contents[0].text.includes('board'));
    assert.equal(spawnCount, 0, 'tools/list 与 resources/read 严禁触发 Sidecar 懒拉起');
    assert.equal(fetchCount, 0, 'tools/list 与 resources/read 严禁发起 IPC HTTP 请求');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('3. readJsonBody 挂起期间，空闲退出与 /v1/admin/reload 均因 activeHttpRequests 原子回滚 draining=false，绝不误杀并发请求', async () => {
  const dataDir = mkTmp('ovsr-b4-drain-race-');
  let drainCalls = 0;
  let onDrainCompleteCount = 0;
  const ipc = await startIpc({
    dataDir,
    instanceId: 'inst-drain-race',
    idleTimeoutMs: 60_000,
    service: {
      async call({ op }) {
        return { ok: true, data: { op } };
      },
      async drain({ ifInstanceId }) {
        drainCalls += 1;
        return { draining: true, instanceId: ifInstanceId };
      },
    },
    onDrainComplete: () => {
      onDrainCompleteCount += 1;
    },
  });

  try {
    // 发起一个只发了 HTTP 头、正文尚未发完（挂起在 readJsonBody）的合法 POST /v1/call
    const payload = JSON.stringify({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    const reqHeaders = {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(payload, 'utf8')),
      'X-Overseer-Instance-Id': 'inst-drain-race',
    };

    const callPromise = new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: ipc.port, method: 'POST', path: '/v1/call', headers: reqHeaders }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
      });
      req.on('error', reject);
      // 仅发送前 10 字节，使服务端停在 readJsonBody 等待
      req.write(payload.slice(0, 10));
      setTimeout(() => {
        req.end(payload.slice(10));
      }, 150);
    });

    // 等服务端接收到头并递增 activeHttpRequests
    const waitActive = Date.now() + 1000;
    while (ipc.getActiveHttpRequests() < 1 && Date.now() < waitActive) {
      await sleep(5);
    }
    assert.equal(ipc.getActiveHttpRequests(), 1, 'readJsonBody 挂起期间 activeHttpRequests 必须 >= 1');

    // 3a) 空闲退出尝试排空 -> 原子拒绝并回滚 draining=false
    const idleAttempt = await ipc.tryBeginDrain({ excludeCurrentRequest: false });
    assert.equal(idleAttempt.ok, false);
    assert.equal(idleAttempt.code, ERROR_CODES.BUSY);
    assert.equal(ipc.isDraining(), false);
    assert.equal(drainCalls, 0);

    // 3b) /v1/admin/reload 并发尝试排空 -> 409 BUSY 且回滚 draining=false
    const reloadAttempt = await rawHttpRequest({
      port: ipc.port,
      method: 'POST',
      reqPath: '/v1/admin/reload',
      headers: { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': 'inst-drain-race' },
      body: JSON.stringify({ ifInstanceId: 'inst-drain-race' }),
    });
    assert.equal(reloadAttempt.status, 409);
    assert.equal(reloadAttempt.json.error.code, ERROR_CODES.BUSY);
    assert.equal(ipc.isDraining(), false);
    assert.equal(onDrainCompleteCount, 0);
    assert.equal(fs.existsSync(ipc.descriptorPath), true, '未排空成功不得撤除描述文件');

    // 挂起的并发请求最终正常完成
    const callRes = await callPromise;
    assert.equal(callRes.status, 200);
    assert.equal(callRes.json.ok, true);
  } finally {
    await ipc.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('4. ifInstanceId 失配返 409 STALE_CONTROL 不误杀，旧 instanceId 慢响应不污染新实例缓存', async () => {
  const dataDir = mkTmp('ovsr-b4-stale-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  const ipc = await startIpc({
    dataDir,
    instanceId: 'inst-current',
    service: {
      async call() { return { ok: true, data: {} }; },
      async drain() { throw new Error('不应进入 drain'); },
    },
  });

  try {
    // 4a) ifInstanceId 不匹配返回 409 STALE_CONTROL 且实例继续存活
    const mismatchRes = await rawHttpRequest({
      port: ipc.port,
      method: 'POST',
      reqPath: '/v1/admin/reload',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ifInstanceId: 'inst-other' }),
    });
    assert.equal(mismatchRes.status, 409);
    assert.equal(mismatchRes.json.error.code, ERROR_CODES.STALE_CONTROL);
    assert.equal(mismatchRes.json.error.instanceMismatch, true);
    assert.equal(ipc.isDraining(), false);
    assert.equal(fs.existsSync(ipc.descriptorPath), true);

    // 4b) 旧实例慢响应回来后不污染已切换到新实例的缓存
    const descOld = makeV3Desc({ port: 44201, instanceId: 'inst-old' });
    const descNew = makeV3Desc({ port: 44202, instanceId: 'inst-new' });
    fs.writeFileSync(descPath, JSON.stringify(descOld), 'utf8');

    let releaseOld;
    const oldGate = new Promise((r) => { releaseOld = r; });
    const seenInst = [];
    const client = createIpcClient({
      dataDir,
      lazyStart: false,
      callTimeoutMs: 2000,
      fetchImpl: async (url, opts) => {
        const targetInst = opts.headers['X-Overseer-Instance-Id'];
        seenInst.push(targetInst);
        if (targetInst === 'inst-old') {
          await oldGate;
          // 旧实例迟到且返回错配响应头/503，绝不得清掉新实例缓存
          return makeJsonResp(503, { ok: false, error: { code: 'SIDECAR_OFFLINE', message: 'draining', next: 'refresh' } }, {
            'X-Overseer-Instance-Id': 'inst-old',
          });
        }
        return makeJsonResp(200, { ok: true, data: { active: 'new' } }, {
          'X-Overseer-Instance-Id': 'inst-new',
          'X-Overseer-Version': OVERSEER_VERSION,
        });
      },
    });

    // 发起旧实例调用（挂起）
    const slowOldCall = client.call(
      { actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } },
      { suppressRetry: true },
    );
    await sleep(15);

    // 磁盘切换到新实例并完成一次调用建立新缓存
    fs.writeFileSync(descPath, JSON.stringify(descNew), 'utf8');
    const newCall1 = await client.call(
      { actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } },
      { useCache: false },
    );
    assert.equal(newCall1.ok, true);

    // 释放旧实例慢响应
    releaseOld();
    const oldRes = await slowOldCall;
    assert.equal(oldRes.ok, false);

    // 监视 descriptor 文件打开次数：若新实例缓存未被旧响应污染，useCache:true 调用应复用新缓存
    let descOpens = 0;
    const origOpen = fs.openSync;
    fs.openSync = (p, ...rest) => {
      if (String(p).toLowerCase().endsWith('sidecar-ipc.json')) descOpens += 1;
      return origOpen.call(fs, p, ...rest);
    };
    try {
      const newCall2 = await client.call(
        { actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } },
        { useCache: true },
      );
      assert.equal(newCall2.ok, true);
      assert.equal(descOpens, 0, '旧实例慢响应不得清除或污染新实例缓存');
    } finally {
      fs.openSync = origOpen;
    }
  } finally {
    await ipc.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('5. v3.x 同代兼容轮换：旧版忙时续服、空闲自动换代，新版绝不被旧 MCP 降级', async () => {
  const dataDir = mkTmp('ovsr-b4-samegen-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    // 5a) 旧版 v3.0.0 忙时兼容续服（不发 reload）
    fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44301, instanceId: 'v300-busy', version: '3.0.0' })), 'utf8');
    let reloadHits = 0;
    let callHits = 0;
    const busyClient = createIpcClient({
      dataDir,
      expectedVersion: '3.1.0',
      lazyStart: false,
      fetchImpl: async (url) => {
        if (url.endsWith('/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44301, instanceId: 'v300-busy', version: '3.0.0', activeRuns: 1 }));
        }
        if (url.endsWith('/v1/admin/reload')) {
          reloadHits += 1;
          throw new Error('忙时同代不应发 reload');
        }
        callHits += 1;
        return makeJsonResp(200, { ok: true, data: { continued: true } });
      },
    });
    const rBusy = await busyClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    assert.equal(rBusy.ok, true);
    assert.equal(reloadHits, 0);
    assert.equal(callHits, 1);

    // 5b) 旧版 v3.0.0 空闲时自动 reload 并换代至 v3.1.0
    fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44302, instanceId: 'v300-idle', version: '3.0.0' })), 'utf8');
    let idleReloads = 0;
    let rotatedSpawn = 0;
    const idleClient = createIpcClient({
      dataDir,
      expectedVersion: '3.1.0',
      sidecarEntryPath: path.join(dataDir, 'fake-v310.mjs'),
      lazyStart: true,
      takeoverTimeoutMs: 2000,
      takeoverBackoffMs: [20, 30],
      spawnImpl: () => {
        rotatedSpawn += 1;
        fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44303, instanceId: 'v310-new', version: '3.1.0' })), 'utf8');
        return { pid: 888, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44302/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44302, instanceId: 'v300-idle', version: '3.0.0', activeRuns: 0 }));
        }
        if (url.includes(':44302/v1/admin/reload')) {
          idleReloads += 1;
          fs.unlinkSync(descPath);
          return makeJsonResp(202, { ok: true, draining: true, instanceId: 'v300-idle' });
        }
        if (url.includes(':44303/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44303, instanceId: 'v310-new', version: '3.1.0', activeRuns: 0 }));
        }
        return makeJsonResp(200, { ok: true, data: { servedBy: 'v310-new' } });
      },
    });
    const rIdle = await idleClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    assert.equal(rIdle.ok, true);
    assert.equal(rIdle.data.servedBy, 'v310-new');
    assert.equal(idleReloads, 1);
    assert.equal(rotatedSpawn, 1);

    // 5c) 新版 v3.2.0 绝不被旧 MCP (v3.1.0) 降级
    fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44304, instanceId: 'v320-newer', version: '3.2.0' })), 'utf8');
    let downgradeReloads = 0;
    const oldMcpClient = createIpcClient({
      dataDir,
      expectedVersion: '3.1.0',
      lazyStart: false,
      fetchImpl: async (url) => {
        if (url.endsWith('/v1/admin/reload')) {
          downgradeReloads += 1;
          throw new Error('旧 MCP 绝不可降级新版 Sidecar');
        }
        return makeJsonResp(200, { ok: true, data: { servedBy: 'v320-newer' } });
      },
    });
    const rNoDown = await oldMcpClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    assert.equal(rNoDown.ok, true);
    assert.equal(rNoDown.data.servedBy, 'v320-newer');
    assert.equal(downgradeReloads, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('6. v2.6（v:1 + token）跨代接管：忙态直接 BUSY、空闲 202 撤描述迟放锁循环重拉起接管、连续复活旧实例抛 STALE_CONTROL', async () => {
  const dataDir = mkTmp('ovsr-b4-takeover-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    const legacyA = { v: 1, version: '2.6.0', pid: 1001, port: 44401, instanceId: 'legacy-A', token: 'tok-A' };

    // 6a) 忙态直接返 BUSY（零 /v1/call 透传）
    fs.writeFileSync(descPath, JSON.stringify(legacyA), 'utf8');
    let legacyCalls = 0;
    const busyClient = createIpcClient({
      dataDir,
      lazyStart: false,
      takeoverTimeoutMs: 500,
      fetchImpl: async (url) => {
        if (url.endsWith('/v1/health')) {
          return makeJsonResp(200, { v: 1, version: '2.6.0', instanceId: 'legacy-A', ready: true, draining: false, activeRuns: 0, activeSalons: 1 });
        }
        legacyCalls += 1;
        throw new Error('严禁向旧 v2.6 /v1/call 透传');
      },
    });
    await assert.rejects(
      () => busyClient.call({ actor: { subject: 'desktop:1' }, op: 'dispatch', input: { requestId: 'r-1', projectId: 'dev', profile: 'worker', prompt: 'hi' } }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.details?.reason === 'legacy_busy',
    );
    assert.equal(legacyCalls, 0);

    // 6b) 空闲 202 撤描述迟放锁：前两次拉起无新描述，第 3 次拉起成功切换至 v3
    fs.writeFileSync(descPath, JSON.stringify(legacyA), 'utf8');
    let spawnAttempts = 0;
    const takeClient = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-v3.mjs'),
      lazyStart: true,
      takeoverTimeoutMs: 2000,
      takeoverBackoffMs: [15, 20, 25],
      spawnImpl: () => {
        spawnAttempts += 1;
        if (spawnAttempts >= 3) {
          fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44402, instanceId: 'v3-taken' })), 'utf8');
        }
        return { pid: 7000 + spawnAttempts, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44401/v1/health')) {
          return makeJsonResp(200, { v: 1, version: '2.6.0', instanceId: 'legacy-A', ready: true, draining: false, activeRuns: 0, activeSalons: 0, awaitingSalons: 0 });
        }
        if (url.includes(':44401/v1/admin/reload')) {
          fs.unlinkSync(descPath);
          return makeJsonResp(202, { ok: true, draining: true, instanceId: 'legacy-A' });
        }
        if (url.includes(':44402/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44402, instanceId: 'v3-taken' }));
        }
        return makeJsonResp(200, { ok: true, data: { taken: true } });
      },
    });
    const rTaken = await takeClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    assert.equal(rTaken.ok, true);
    assert.equal(rTaken.data.taken, true);
    assert.equal(spawnAttempts, 3, '迟放锁场景应有界重拉起直至 v3 就绪');

    // 6c) 旧托管连续复活不同旧 instanceId：停止争抢如实抛 STALE_CONTROL
    fs.writeFileSync(descPath, JSON.stringify(legacyA), 'utf8');
    let resSpawn = 0;
    const loopClient = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-v3.mjs'),
      lazyStart: true,
      takeoverTimeoutMs: 2000,
      takeoverBackoffMs: [10, 15],
      maxLegacyResurrections: 2,
      spawnImpl: () => {
        resSpawn += 1;
        return { pid: 8000, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44401/v1/health')) {
          return makeJsonResp(200, { v: 1, version: '2.6.0', instanceId: 'legacy-A', ready: true, draining: false, activeRuns: 0, activeSalons: 0, awaitingSalons: 0 });
        }
        if (url.includes(':44401/v1/admin/reload')) {
          // 模拟旧托管立即复活了一个新的不同旧 v2.6 实例
          fs.writeFileSync(descPath, JSON.stringify({ ...legacyA, instanceId: 'legacy-B', port: 44409 }), 'utf8');
          return makeJsonResp(202, { ok: true, draining: true, instanceId: 'legacy-A' });
        }
        throw new Error('不应继续请求');
      },
    });
    await assert.rejects(
      () => loopClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.details?.reason === 'legacy_resurrection_loop',
    );
    assert.equal(resSpawn, 0, '检测到旧托管连续复活后应立即停止争抢拉起');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('7. Sidecar 意外崩溃/进程被杀后下次调用自动探测离线并重拉起自愈', async () => {
  const dataDir = mkTmp('ovsr-b4-crash-heal-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  let child1Pid = null;
  let child2Pid = null;
  const killSafe = (pid) => {
    if (!pid) return;
    try { process.kill(pid, 'SIGKILL'); } catch {}
  };

  try {
    // 7a) 启动真实 Sidecar 进程并确认健康
    const child1 = spawn(process.execPath, [SIDECAR_ENTRY_PATH], {
      env: { ...process.env, PLUGIN_DATA: dataDir, AGY_OVERSEER_WORKER_ROLE: '' },
      stdio: 'ignore',
      windowsHide: true,
    });
    child1Pid = child1.pid;
    assert.equal(await waitForFile(descPath, 4000), true, '真实 Sidecar 应生成 sidecar-ipc.json');
    const desc1 = JSON.parse(fs.readFileSync(descPath, 'utf8'));
    assert.equal(desc1.ipcMajor, IPC_MAJOR);

    // 7b) 强制杀死 Sidecar（模拟崩溃，磁盘残留过期 sidecar-ipc.json）
    const exited = new Promise((resolve) => child1.once('exit', resolve));
    process.kill(child1.pid, 'SIGKILL');
    await exited;
    child1Pid = null;

    // 7c) 下次 MCP 调用应自动探测残留描述失联、单飞重拉起新 Sidecar 并自愈返回
    const client = createIpcClient({
      dataDir,
      sidecarEntryPath: SIDECAR_ENTRY_PATH,
      env: { ...process.env, AGY_OVERSEER_WORKER_ROLE: '' },
      lazyStart: true,
      coldStartTimeoutMs: 4000,
      pollIntervalMs: 50,
      connectTimeoutMs: 500,
      callTimeoutMs: 1000,
      spawnImpl: (...args) => {
        const c = spawn(...args);
        child2Pid = c.pid;
        return c;
      },
    });
    const res = await client.call({
      actor: { subject: 'desktop:1' },
      op: 'query',
      input: { view: 'projects' },
    });
    assert.equal(res.ok, true, `Sidecar 被杀后下次调用应自动重拉起自愈，实际返回：${JSON.stringify(res)}`);
    const desc2 = JSON.parse(fs.readFileSync(descPath, 'utf8'));
    assert.notEqual(desc2.instanceId, desc1.instanceId, '自愈后的 Sidecar 应具有全新 instanceId');
  } finally {
    killSafe(child1Pid);
    killSafe(child2Pid);
    // 尝试优雅关闭可能仍在后台运行的新实例
    try {
      if (fs.existsSync(descPath)) {
        const d = JSON.parse(fs.readFileSync(descPath, 'utf8'));
        await rawHttpRequest({
          port: d.port,
          method: 'POST',
          reqPath: '/v1/admin/reload',
          headers: { 'Content-Type': 'application/json', 'X-Overseer-Instance-Id': d.instanceId },
          body: JSON.stringify({ ifInstanceId: d.instanceId }),
        });
      }
    } catch {}
    await sleep(100);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('8. writeDispatched === true 断连（dispatch 与 open_scene）绝不自动重发', async () => {
  const dataDir = mkTmp('ovsr-b4-nowriteretry-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44501, instanceId: 'inst-wr' })), 'utf8');
    let dispatchHits = 0;
    let sceneHits = 0;
    const client = createIpcClient({
      dataDir,
      lazyStart: false,
      callTimeoutMs: 100,
      fetchImpl: async (_url, opts) => {
        const body = JSON.parse(opts.body);
        if (body.op === 'dispatch') {
          dispatchHits += 1;
          throw new TypeError('connection reset after write');
        }
        if (body.op === 'open_scene') {
          sceneHits += 1;
          throw new TypeError('connection reset after open_scene');
        }
        throw new Error('unexpected op');
      },
    });

    const dRes = await client.callWithMeta({
      actor: { subject: 'desktop:1' },
      op: 'dispatch',
      input: { requestId: 'req-nodup-1', projectId: 'dev', profile: 'worker', prompt: 'hi' },
    });
    assert.equal(dRes.writeDispatched, true);
    assert.equal(dRes.result.ok, false);
    assert.equal(dispatchHits, 1, 'dispatch 发出后断连绝不得重发');

    const sRes = await client.callWithMeta({
      actor: { subject: 'desktop:1' },
      op: 'open_scene',
      input: { runId: 'run-1' },
    });
    assert.equal(sRes.writeDispatched, true);
    assert.equal(sRes.result.ok, false);
    assert.equal(sceneHits, 1, 'open_scene 发出后断连绝不得重发');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('9. workers.json 按需单飞热读、局部坏预设隔离、Codex 60s/5s 缓存失效与后装发现、历史/在途快照不漂移', async () => {
  const dataDir = mkTmp('ovsr-b4-workers-hot-');
  const projRoot = path.join(dataDir, 'proj');
  const runsDir = path.join(dataDir, 'runs');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  // 9a) createWorkersHotLoader 单飞合并 + 局部坏预设隔离
  const workersPath = path.join(dataDir, 'workers.json');
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      presets: [
        { id: 'custom-fast', label: '快槽', adapter: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'low', enabled: true },
        { id: 'custom-bad-model', label: '坏槽', adapter: 'agy-acp', model: '', effort: 'bad' },
        { id: 'custom-dup-case', label: '重1', adapter: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'low' },
        { id: 'CUSTOM-DUP-CASE', label: '重2', adapter: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'low' },
      ],
    }),
    'utf8',
  );
  let readFileCalls = 0;
  const wrappedFs = {
    ...fs,
    promises: {
      stat: (p) => fs.promises.stat(p),
      readFile: async (p, enc) => {
        readFileCalls += 1;
        await sleep(25);
        return fs.promises.readFile(p, enc);
      },
    },
  };
  const hotLoader = createWorkersHotLoader({ dataDir, fsImpl: wrappedFs });
  const [st1, st2, st3] = await Promise.all([hotLoader.refresh(), hotLoader.refresh(), hotLoader.refresh()]);
  assert.equal(readFileCalls, 1, '同轮并发 refresh 应单飞合并为 1 次文件读取');
  assert.equal(st1, st2);
  assert.equal(st2, st3);
  assert.equal(st1.byId['custom-fast']?.label, '快槽');
  assert.equal(st1.byId['custom-bad-model'], undefined, '坏预设应被隔离禁用');
  assert.equal(st1.byId['custom-dup-case'], undefined, '大小写重名预设应整组禁用');
  assert.ok(st1.warnings.length >= 2);
  assert.equal(st1.byId.worker?.enabled, true, '内置槽位不得被局部坏预设连坐');

  // 9b) Codex 60s/5s 缓存 + 执行失败即时失效 + 后装发现
  let clockMs = 1_000_000;
  let probeCalls = 0;
  let codexInstalled = false;
  const codexCache = createCodexProbeCache({
    now: () => clockMs,
    probeCodex: async () => {
      probeCalls += 1;
      return codexInstalled ? { exe: 'C:\\codex.exe' } : { exe: null };
    },
  });
  // 初始缺失：失败缓存 5s + 单飞合并
  const [p1, p2] = await Promise.all([codexCache.probe(), codexCache.probe()]);
  assert.equal(p1.codexAvailable, false);
  assert.equal(p2.codexAvailable, false);
  assert.equal(probeCalls, 1);

  clockMs += 4_000;
  assert.equal((await codexCache.probe()).codexAvailable, false);
  assert.equal(probeCalls, 1, '失败缓存 5s 内命中');

  // 后装发现：过 5s 后自动发现新安装的 codex
  codexInstalled = true;
  clockMs += 2_000;
  assert.equal((await codexCache.probe()).codexAvailable, true);
  assert.equal(probeCalls, 2);

  clockMs += 50_000;
  assert.equal((await codexCache.probe()).codexAvailable, true);
  assert.equal(probeCalls, 2, '成功缓存 60s 内命中');

  // 模拟执行失败即刻失效
  codexCache.invalidate();
  codexInstalled = false;
  assert.equal((await codexCache.probe()).codexAvailable, false);
  assert.equal(probeCalls, 3, 'invalidate 后应立即重新探测');

  // 9c) service 运行期热读生效且历史/在途 Run 与 Case 冻结快照绝不漂移
  const store = openStore({ dbPath: path.join(dataDir, 'overseer-v4.sqlite'), runsDir });
  store.recover({ instanceId: 'inst-hot-svc' });
  let resolveAcpRun;
  const acpHold = new Promise((r) => { resolveAcpRun = r; });
  const driverRegistry = createDriverRegistry({
    defaultsOptions: {
      resolveAgy: () => 'fake-agy.exe',
      probeCodex: async () => ({ exe: 'fake-codex.exe' }),
      codexGpt: {
        start: () => ({ done: Promise.resolve({ status: 'completed', reason: 'completed', binding: { threadId: 't-1' } }), async dispose() {} }),
      },
      agyAcp: {
        start: () => ({
          done: acpHold.then(() => ({ status: 'completed', reason: 'completed', binding: { acpSessionId: 's-1' } })),
          async stop() {},
          async dispose() {},
        }),
      },
    },
  });
  let serviceRef = null;
  const liveWorkersView = new Proxy(
    {},
    {
      get(_target, prop) {
        const st = serviceRef ? serviceRef.getWorkersState() : null;
        return st ? Reflect.get(st, prop, st) : undefined;
      },
      has(_target, prop) {
        const st = serviceRef ? serviceRef.getWorkersState() : null;
        return st ? Reflect.has(st, prop) : false;
      },
    },
  );
  const caseEngine = createCaseEngine({
    store,
    driverRegistry,
    runsDir,
    dataDir,
    instanceId: 'inst-hot-svc',
    workersState: liveWorkersView,
  });
  const service = createService({
    store,
    caseEngine,
    driverRegistry,
    dataDir,
    runsDir,
    instanceId: 'inst-hot-svc',
    openScene: createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }),
  });
  serviceRef = service;

  try {
    const actor = { subject: 'desktop:1', conversationId: 'conv-hot' };
    // 使用 revision=1 的 custom-fast 派发在途 Run 与 Case(salon)
    const d1 = await service.call({
      actor,
      op: 'dispatch',
      input: {
        requestId: 'req-hot-r1',
        projectPath: projRoot,
        purpose: 'research',
        profile: 'custom-fast',
        prompt: 'first',
      },
    });
    assert.equal(d1.ok, true);

    const c1 = await service.call({
      actor,
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-hot-c1',
        projectPath: projRoot,
        template: 'salon',
        title: '热更测试委托',
        brief: '测试冻结快照',
        startMode: 'blind_parallel',
        maxRuns: 4,
        members: [
          { id: 'alpha', alias: 'Alpha', profile: 'custom-fast', purpose: 'research', access: 'read' },
          { id: 'beta', alias: 'Beta', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    assert.equal(c1.ok, true);

    // 无需重启 Sidecar，热改 workers.json：升级 revision=2 并修改 custom-fast label/model
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 1,
        revision: 2,
        presets: [
          { id: 'custom-fast', label: '新快槽', adapter: 'agy-acp', model: 'gemini-4-carbon', effort: 'high', enabled: true },
        ],
      }),
      'utf8',
    );

    const qWorkers = await service.call({
      actor,
      op: 'query',
      input: { view: 'projects', includeWorkers: true },
    });
    assert.equal(qWorkers.ok, true);
    assert.equal(qWorkers.data.workersRevision, 2, '查询应按需热读到最新 revision=2');
    assert.equal(qWorkers.data.workers.find((w) => w.id === 'custom-fast')?.label, '新快槽');

    // 验证旧在途 Run 冻结快照未漂移（核对 SQLite 权威冻结字段）
    const frozenRun = store.getRun(d1.data.runId);
    assert.ok(frozenRun, '应能查到在途 Run');
    assert.equal(frozenRun.execution?.label, '快槽', '历史/在途 Run 快照绝不得随热读漂移');
    assert.equal(frozenRun.execution?.model, 'gemini-4-hydrogen');
    assert.equal(frozenRun.execution?.registryRevision, 1);

    const frozenCase = store.getCase(c1.data.caseId);
    assert.ok(frozenCase, '应能查到在途 Case');
    const alphaRun = frozenCase.runs.find((r) => r.memberId === 'alpha');
    assert.ok(alphaRun, '应能查到 alpha 成员 Run');
    assert.equal(alphaRun.execution?.label, '快槽', '在途委托成员快照绝不得随热读漂移');
    assert.equal(alphaRun.execution?.model, 'gemini-4-hydrogen');
    assert.equal(alphaRun.execution?.registryRevision, 1);
  } finally {
    resolveAcpRun();
    await service.disposeAll();
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('10. P0-1 回归：残留死 v2.6 描述与同代轮换 202 后旧 v3 离线残留均按退避拉起新 v3', async () => {
  const dataDir = mkTmp('ovsr-b4-stale-dead-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    // 10a) 磁盘残留已死 v2.6 描述（readHealth 返 SIDECAR_OFFLINE）→ 仍须按退避拉起 v3 并接管
    const deadLegacy = { v: 1, version: '2.6.0', pid: 99999, port: 44601, instanceId: 'legacy-dead-1', token: 'tok-dead' };
    fs.writeFileSync(descPath, JSON.stringify(deadLegacy), 'utf8');
    let spawnCount = 0;
    const clientA = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-v3.mjs'),
      lazyStart: true,
      takeoverTimeoutMs: 2000,
      takeoverBackoffMs: [15, 20],
      spawnImpl: () => {
        spawnCount += 1;
        if (spawnCount >= 2) {
          fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44602, instanceId: 'v3-overtook' })), 'utf8');
        }
        return { pid: 9100 + spawnCount, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44601/')) {
          throw new TypeError('connect ECONNREFUSED');
        }
        if (url.includes(':44602/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44602, instanceId: 'v3-overtook' }));
        }
        return makeJsonResp(200, { ok: true, data: { overtookDeadLegacy: true } });
      },
    });
    const resA = await clientA.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    assert.equal(resA.ok, true);
    assert.equal(resA.data.overtookDeadLegacy, true);
    assert.equal(spawnCount, 2, '残留死 v2.6 描述必须按退避触发重拉起直至 v3 覆写');

    // 10b) 同代轮换 reload 返回 202 后旧 v3 崩溃未删描述（仍残留同一 oldInstanceId 且不可达）→ 按退避拉起新 v3
    fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44603, instanceId: 'v3-old-dead', version: '3.0.0' })), 'utf8');
    let oldReloaded = false;
    let rotSpawn = 0;
    const clientB = createIpcClient({
      dataDir,
      expectedVersion: '3.1.0',
      sidecarEntryPath: path.join(dataDir, 'fake-v31.mjs'),
      lazyStart: true,
      takeoverTimeoutMs: 2000,
      takeoverBackoffMs: [15, 20],
      spawnImpl: () => {
        rotSpawn += 1;
        fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44604, instanceId: 'v3-new-ok', version: '3.1.0' })), 'utf8');
        return { pid: 9200, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44603/v1/health')) {
          if (!oldReloaded) {
            return makeJsonResp(200, makeV3Health({ port: 44603, instanceId: 'v3-old-dead', version: '3.0.0', activeRuns: 0 }));
          }
          throw new TypeError('connect ECONNREFUSED after 202');
        }
        if (url.includes(':44603/v1/admin/reload')) {
          oldReloaded = true;
          // 刻意不删除 descPath，模拟旧实例崩溃残留同一 oldInstanceId
          return makeJsonResp(202, { ok: true, draining: true, instanceId: 'v3-old-dead' });
        }
        if (url.includes(':44604/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44604, instanceId: 'v3-new-ok', version: '3.1.0', activeRuns: 0 }));
        }
        return makeJsonResp(200, { ok: true, data: { rotatedOverDeadV3: true } });
      },
    });
    const resB = await clientB.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    assert.equal(resB.ok, true);
    assert.equal(resB.data.rotatedOverDeadV3, true);
    assert.equal(rotSpawn, 1);

    // 10c) 旧 v2.6 初期离线后若又出现不同旧 v2.6 instanceId（>=2），仍须停抢抛 STALE_CONTROL
    fs.writeFileSync(descPath, JSON.stringify(deadLegacy), 'utf8');
    let resSpawn = 0;
    let firstDeadProbe = true;
    const clientC = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-v3.mjs'),
      lazyStart: true,
      takeoverTimeoutMs: 2000,
      takeoverBackoffMs: [10, 15],
      maxLegacyResurrections: 2,
      spawnImpl: () => {
        resSpawn += 1;
        return { pid: 9300, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44601/') && firstDeadProbe) {
          firstDeadProbe = false;
          fs.writeFileSync(descPath, JSON.stringify({ ...deadLegacy, instanceId: 'legacy-revived-2', port: 44609 }), 'utf8');
          throw new TypeError('connect ECONNREFUSED');
        }
        throw new Error('不应继续请求');
      },
    });
    await assert.rejects(
      () => clientC.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.details?.reason === 'legacy_resurrection_loop',
    );
    assert.equal(resSpawn, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('11. P1-1 & P2-4 回归：热客户端遇 SIGKILL 后 dispatch 自愈无误报，冷启轮询跳过已确认离线 staleInstanceId 重复 health', async () => {
  const dataDir = mkTmp('ovsr-b4-hot-kill-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    // 11a) 先建立热连接，再模拟 Sidecar SIGKILL（端口拒绝连接但描述文件残留）
    fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44701, instanceId: 'inst-hot-1' })), 'utf8');
    let inst1Alive = true;
    let inst1CallAfterKill = 0;
    let inst1HealthProbes = 0;
    let spawnCount = 0;
    const client = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-sidecar.mjs'),
      lazyStart: true,
      coldStartTimeoutMs: 1000,
      pollIntervalMs: 15,
      spawnImpl: () => {
        spawnCount += 1;
        setTimeout(() => {
          fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44702, instanceId: 'inst-hot-2' })), 'utf8');
        }, 60);
        return { pid: 9400 + spawnCount, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44701/v1/health')) {
          inst1HealthProbes += 1;
          if (inst1Alive) {
            return makeJsonResp(200, makeV3Health({ port: 44701, instanceId: 'inst-hot-1' }));
          }
          throw new TypeError('connect ECONNREFUSED');
        }
        if (url.includes(':44701/v1/call')) {
          if (!inst1Alive) {
            inst1CallAfterKill += 1;
            throw new TypeError('不应向已死端口发 POST /v1/call');
          }
          return makeJsonResp(200, { ok: true, data: { workspaces: [], projects: [] } });
        }
        if (url.includes(':44702/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44702, instanceId: 'inst-hot-2' }));
        }
        return makeJsonResp(200, {
          ok: true,
          data: { runId: 'r-healed', requestId: 'req-heal-1', projectId: 'dev', status: 'running', profile: 'worker', isolation: 'direct' },
        });
      },
    });

    const warmRes = await client.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    assert.equal(warmRes.ok, true);
    inst1Alive = false;
    inst1HealthProbes = 0;

    // 写操作 dispatch 在发 POST /v1/call 前探 health，识别 SIGKILL 并自动冷启切至 inst-hot-2
    const dispRes = await client.callWithMeta({
      actor: { subject: 'desktop:1' },
      op: 'dispatch',
      input: { requestId: 'req-heal-1', projectId: 'dev', profile: 'worker', prompt: 'heal' },
    });
    assert.equal(dispRes.result.ok, true);
    assert.equal(dispRes.result.data.runId, 'r-healed');
    assert.equal(dispRes.writeDispatched, true);
    assert.equal(inst1CallAfterKill, 0, 'SIGKILL 后绝不得向死端口发出写请求');
    assert.equal(spawnCount, 1);
    // P2-4：ensureReadySidecar 1 次 + ensureColdStart 二次核验 1 次，后续轮询期间绝不再重复打 inst-hot-1/v1/health
    assert.equal(inst1HealthProbes, 2, `轮询期间应跳过 staleInstanceId 重复 health，实际探测 ${inst1HealthProbes} 次`);

    // 11b) 冷启失败时写操作必须诚实返回 writeDispatched: false
    let failInstAlive = false;
    const failClient = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-fail.mjs'),
      lazyStart: true,
      coldStartTimeoutMs: 60,
      pollIntervalMs: 15,
      spawnImpl: () => ({ pid: 9499, on() {}, unref() {} }),
      fetchImpl: async () => {
        if (!failInstAlive) throw new TypeError('ECONNREFUSED');
        return makeJsonResp(200, {});
      },
    });
    const failedWrite = await failClient.callWithMeta({
      actor: { subject: 'desktop:1' },
      op: 'dispatch',
      input: { requestId: 'req-heal-fail', projectId: 'dev', profile: 'worker', prompt: 'fail' },
    });
    assert.equal(failedWrite.result.ok, false);
    assert.equal(failedWrite.result.error.code, ERROR_CODES.SIDECAR_OFFLINE);
    assert.equal(failedWrite.writeDispatched, false, '发包前探测离线且冷启失败时 writeDispatched 必须为 false');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('12. P1-2 回归：HTTP POST /v1/admin/reload 缺省 ifInstanceId 返 409 STALE_CONTROL（内部空闲退出仍允许省略）', async () => {
  const dataDir = mkTmp('ovsr-b4-reload-no-id-');
  let drained = 0;
  const ipc = await startIpc({
    dataDir,
    instanceId: 'inst-req-ifid',
    idleTimeoutMs: 60_000,
    service: {
      async call() { return { ok: true, data: {} }; },
      async drain({ ifInstanceId }) {
        drained += 1;
        return { draining: true, instanceId: ifInstanceId };
      },
    },
  });
  try {
    const emptyBodyRes = await rawHttpRequest({
      port: ipc.port,
      method: 'POST',
      reqPath: '/v1/admin/reload',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(emptyBodyRes.status, 409);
    assert.equal(emptyBodyRes.json.error.code, ERROR_CODES.STALE_CONTROL);
    assert.equal(emptyBodyRes.json.error.instanceMismatch, true);
    assert.equal(drained, 0);
    assert.equal(ipc.isDraining(), false);
    assert.equal(fs.existsSync(ipc.descriptorPath), true);

    const nullIdRes = await rawHttpRequest({
      port: ipc.port,
      method: 'POST',
      reqPath: '/v1/admin/reload',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ifInstanceId: null }),
    });
    assert.equal(nullIdRes.status, 409);
    assert.equal(nullIdRes.json.error.code, ERROR_CODES.STALE_CONTROL);
    assert.equal(nullIdRes.json.error.instanceMismatch, true);

    // 内部空闲退出调用 tryBeginDrain({ excludeCurrentRequest: false }) 仍允许省略 ifInstanceId
    const idleRes = await ipc.tryBeginDrain({ excludeCurrentRequest: false });
    assert.equal(idleRes.ok, true);
    assert.equal(drained, 1);
  } finally {
    await ipc.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('13. P1-3 回归：单飞冷启调用方 A 取消或短超时不污染并发调用方 B；全员离开后取消内部任务', async () => {
  const dataDir = mkTmp('ovsr-b4-sf-isolate-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    let spawnCount = 0;
    const fakeSpawn = () => {
      spawnCount += 1;
      setTimeout(() => {
        fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44801, instanceId: 'inst-sf-iso' })), 'utf8');
      }, 120);
      return { pid: 9500 + spawnCount, on() {}, unref() {} };
    };
    const fakeFetch = async (url) => {
      if (url.endsWith('/v1/health')) {
        return makeJsonResp(200, makeV3Health({ port: 44801, instanceId: 'inst-sf-iso' }));
      }
      return makeJsonResp(200, { ok: true, data: { workspaces: [], projects: [] } });
    };
    const clientA = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-sf.mjs'),
      lazyStart: true,
      coldStartTimeoutMs: 2000,
      pollIntervalMs: 20,
      spawnImpl: fakeSpawn,
      fetchImpl: fakeFetch,
    });
    const clientB = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-sf.mjs'),
      lazyStart: true,
      coldStartTimeoutMs: 2000,
      pollIntervalMs: 20,
      spawnImpl: fakeSpawn,
      fetchImpl: fakeFetch,
    });

    // 13a) 调用方 A 短预算 + 外部 AbortSignal 取消，调用方 B 仍顺利共享单飞成功
    const ctlA = new AbortController();
    const pA = clientA.callWithMeta(
      { actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } },
      { deadlineMs: performance.now() + 30, signal: ctlA.signal, respectExternalAbort: true },
    );
    const pB = clientB.callWithMeta(
      { actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } },
      { deadlineMs: performance.now() + 2000, respectExternalAbort: true },
    );
    setTimeout(() => ctlA.abort(new Error('caller_a_abort')), 10);

    const [resA, resB] = await Promise.all([pA, pB]);
    assert.equal(resA.result.ok, false);
    assert.equal(resA.aborted, true);
    assert.equal(resB.result.ok, true, `调用方 A 取消不得污染调用方 B，实际返回：${JSON.stringify(resB)}`);
    assert.equal(spawnCount, 1);

    // 13b) 若全部等待方均离开，后续新调用不得卡在已取消的旧单飞任务上，应正常重新冷启
    fs.rmSync(descPath, { force: true });
    let spawn2 = 0;
    const soloClient = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-sf2.mjs'),
      lazyStart: true,
      coldStartTimeoutMs: 2000,
      pollIntervalMs: 20,
      spawnImpl: () => {
        spawn2 += 1;
        if (spawn2 === 2) {
          setTimeout(() => {
            fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44802, instanceId: 'inst-sf-iso-2' })), 'utf8');
          }, 30);
        }
        return { pid: 9600 + spawn2, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44802/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44802, instanceId: 'inst-sf-iso-2' }));
        }
        return makeJsonResp(200, { ok: true, data: { workspaces: [], projects: [] } });
      },
    });
    const ctlSolo = new AbortController();
    const pSolo1 = soloClient.callWithMeta(
      { actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } },
      { signal: ctlSolo.signal, respectExternalAbort: true },
    );
    await sleep(5);
    ctlSolo.abort(new Error('solo_left'));
    const rSolo1 = await pSolo1;
    assert.equal(rSolo1.aborted, true);

    const rSolo2 = await soloClient.callWithMeta(
      { actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } },
      { deadlineMs: performance.now() + 2000 },
    );
    assert.equal(rSolo2.result.ok, true);
    assert.equal(spawn2, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('14. P1-4 回归：overseer_wait 遇忙 v2.6 保留 BUSY 错误码，server.mjs 完整透传 ContractError 结构化字段', async () => {
  const dataDir = mkTmp('ovsr-b4-wait-busy-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    const busyLegacy = { v: 1, version: '2.6.0', pid: 1001, port: 44901, instanceId: 'legacy-busy-1', token: 'tok-b' };
    fs.writeFileSync(descPath, JSON.stringify(busyLegacy), 'utf8');
    const ipc = createIpcClient({
      dataDir,
      lazyStart: false,
      fetchImpl: async (url) => {
        if (url.endsWith('/v1/health')) {
          return makeJsonResp(200, { v: 1, version: '2.6.0', instanceId: 'legacy-busy-1', ready: true, draining: false, activeRuns: 1, activeSalons: 0 });
        }
        throw new Error('严禁透传 /v1/call');
      },
    });
    const server = createMcpServer({
      host: { pluginRoot: dataDir, pluginData: dataDir, hasPluginData: true, isWorkerEnv: false },
      ipc,
      readBoard: async () => '<html></html>',
      waitSlowTickMs: 50,
    });
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {} },
    });

    // 14a) overseer_wait 遇忙 v2.6 → items[0].errorCode 必须保留 BUSY，不得覆写成 SIDECAR_OFFLINE
    const waitRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'run-busy-1' }], timeoutSec: 5 } },
    });
    const item = waitRes.result.structuredContent.data.items[0];
    assert.equal(item.state, 'error');
    assert.equal(item.errorCode, ERROR_CODES.BUSY);
    assert.match(item.reason, /v2\.6/);

    // 14b) 普通工具 dispatch 遇忙 v2.6 → server.mjs 透传 reason / accepted
    const dispRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'overseer_dispatch', arguments: { requestId: 'req-b1', projectId: 'dev', profile: 'worker', prompt: 'hi' } },
    });
    assert.equal(dispRes.result.isError, true);
    assert.equal(dispRes.result.structuredContent.error.code, ERROR_CODES.BUSY);
    assert.equal(dispRes.result.structuredContent.error.reason, 'legacy_busy');
    assert.equal(dispRes.result.structuredContent.error.accepted, false);

    // 14c) overseer_submit_wait 遇忙 v2.6 → 同样透传 reason / accepted
    const subRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'overseer_submit_wait', arguments: { requestId: 'req-b2', projectId: 'dev', profile: 'worker', prompt: 'hi' } },
    });
    assert.equal(subRes.result.isError, true);
    assert.equal(subRes.result.structuredContent.error.code, ERROR_CODES.BUSY);
    assert.equal(subRes.result.structuredContent.error.reason, 'legacy_busy');
    assert.equal(subRes.result.structuredContent.error.accepted, false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('15. P2-5 回归：case(resume) 调用前热读刷新 workers.json（无需重启即可更新生效版本）', async () => {
  const dataDir = mkTmp('ovsr-b4-case-resume-hot-');
  const projRoot = path.join(dataDir, 'proj');
  const runsDir = path.join(dataDir, 'runs');
  const workersPath = path.join(dataDir, 'workers.json');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      presets: [
        { id: 'custom-sal', label: '委托席', adapter: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'low', enabled: true },
      ],
    }),
    'utf8',
  );
  const store = openStore({ dbPath: path.join(dataDir, 'overseer-v4.sqlite'), runsDir });
  store.recover({ instanceId: 'inst-sal-hot' });
  const pendingHandles = [];
  const driverRegistry = createDriverRegistry({
    defaultsOptions: {
      resolveAgy: () => 'fake-agy.exe',
      probeCodex: async () => ({ exe: 'fake-codex.exe' }),
      codexGpt: { start: () => ({ done: new Promise(() => {}), async dispose() {} }) },
      agyAcp: {
        start: () => {
          let finish;
          const done = new Promise((r) => { finish = r; });
          pendingHandles.push(finish);
          return { done, async stop() { finish({ status: 'cancelled', reason: 'stop' }); }, async dispose() {} };
        },
      },
    },
  });
  let serviceRef = null;
  const liveWorkersView = new Proxy(
    {},
    {
      get(_target, prop) {
        const st = serviceRef ? serviceRef.getWorkersState() : null;
        return st ? Reflect.get(st, prop, st) : undefined;
      },
      has(_target, prop) {
        const st = serviceRef ? serviceRef.getWorkersState() : null;
        return st ? Reflect.has(st, prop) : false;
      },
    },
  );
  const caseEngine = createCaseEngine({
    store,
    driverRegistry,
    runsDir,
    dataDir,
    instanceId: 'inst-sal-hot',
    workersState: liveWorkersView,
  });
  const service = createService({
    store,
    caseEngine,
    driverRegistry,
    dataDir,
    runsDir,
    instanceId: 'inst-sal-hot',
    openScene: createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }),
  });
  serviceRef = service;
  try {
    const actor = { subject: 'desktop:1', conversationId: 'conv-sal-hot' };
    const started = await service.call({
      actor,
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-sal-hot-start',
        projectPath: projRoot,
        template: 'salon',
        brief: '热读 resume 回归',
        members: [
          { id: 'alpha', alias: 'Alpha', profile: 'custom-sal', purpose: 'research', access: 'read' },
          { id: 'beta', alias: 'Beta', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    assert.equal(started.ok, true);
    const paused = await service.call({
      actor,
      op: 'case',
      input: {
        action: 'pause',
        requestId: 'req-sal-hot-pause',
        caseId: started.data.caseId,
        expectedRevision: 1,
        reason: 'ask_human',
      },
    });
    assert.equal(paused.ok, true);

    // 热改 workers.json 禁用 custom-sal（revision=2），不重启 Sidecar
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 1,
        revision: 2,
        presets: [
          { id: 'custom-sal', label: '委托席', adapter: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'low', enabled: false },
        ],
      }),
      'utf8',
    );

    const res = await service.call({
      actor,
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-sal-hot-res',
        caseId: started.data.caseId,
        expectedRevision: 2,
        message: '继续推演',
      },
    });
    assert.equal(res.ok, true);
    assert.equal(service.getWorkersState().revision, 2, 'case(resume) 必须先热读刷新 workers.json');
    assert.equal(service.getWorkersState().byId['custom-sal']?.enabled, false);
  } finally {
    for (const fn of pendingHandles) {
      fn({ status: 'cancelled', reason: 'cleanup' });
    }
    await service.disposeAll();
    store.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('16. P1-1 同代 draining v3 Sidecar 排空期零抢跑，退出后前 2 次持锁退避、第 3 次切新 instanceId 成功', async () => {
  const dataDir = mkTmp('ovsr-p11-draining-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44601, instanceId: 'v3-draining-old' })), 'utf8');
    let oldHealthHits = 0;
    let spawnAttempts = 0;
    let spawnAttemptsWhileDraining = 0;
    const client = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-v3-new.mjs'),
      lazyStart: true,
      coldStartTimeoutMs: 80,
      takeoverTimeoutMs: 2000,
      takeoverBackoffMs: [25, 25, 30],
      pollIntervalMs: 20,
      spawnImpl: () => {
        spawnAttempts += 1;
        if (oldHealthHits <= 3) {
          spawnAttemptsWhileDraining += 1;
        }
        if (spawnAttempts >= 3) {
          fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44602, instanceId: 'v3-draining-new' })), 'utf8');
        }
        return { pid: 9100 + spawnAttempts, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44601/v1/health')) {
          oldHealthHits += 1;
          if (oldHealthHits <= 3) {
            return makeJsonResp(200, makeV3Health({ port: 44601, instanceId: 'v3-draining-old', draining: true }));
          }
          // 模拟排空进程刚退出但短时间持锁未释放，随后删描述文件
          if (fs.existsSync(descPath)) fs.unlinkSync(descPath);
          const err = new TypeError('fetch failed');
          err.cause = { code: 'ECONNREFUSED' };
          throw err;
        }
        if (url.includes(':44602/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44602, instanceId: 'v3-draining-new' }));
        }
        return makeJsonResp(200, { ok: true, data: { servedBy: 'v3-draining-new' } });
      },
    });

    const res = await client.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    assert.equal(res.ok, true);
    assert.equal(res.data.servedBy, 'v3-draining-new');
    assert.equal(spawnAttemptsWhileDraining, 0, '旧实例仍在排空期间不得提前 spawn 抢锁');
    assert.equal(spawnAttempts, 3, 'draining 后前 2 次持锁退出应退避重拉并于第 3 次成功切换');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('17. P1-1 描述文件已先删（missing）但旧进程持锁致首次 spawn 退出，经退避重拉成功', async () => {
  const dataDir = mkTmp('ovsr-p11-missing-respawn-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  try {
    let spawnAttempts = 0;
    const client = createIpcClient({
      dataDir,
      sidecarEntryPath: path.join(dataDir, 'fake-v3-lock.mjs'),
      lazyStart: true,
      coldStartTimeoutMs: 1500,
      takeoverTimeoutMs: 2000,
      takeoverBackoffMs: [15, 25, 60],
      pollIntervalMs: 20,
      spawnImpl: () => {
        spawnAttempts += 1;
        // 首次 spawn 因旧进程尚未放锁而静默退出，不写入描述文件；第 2 次退避重拉成功
        if (spawnAttempts >= 2) {
          fs.writeFileSync(descPath, JSON.stringify(makeV3Desc({ port: 44603, instanceId: 'v3-after-lock' })), 'utf8');
        }
        return { pid: 9200 + spawnAttempts, on() {}, unref() {} };
      },
      fetchImpl: async (url) => {
        if (url.includes(':44603/v1/health')) {
          return makeJsonResp(200, makeV3Health({ port: 44603, instanceId: 'v3-after-lock' }));
        }
        return makeJsonResp(200, { ok: true, data: { servedBy: 'v3-after-lock' } });
      },
    });

    const res = await client.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
    assert.equal(res.ok, true);
    assert.equal(res.data.servedBy, 'v3-after-lock');
    assert.equal(spawnAttempts, 2, 'missing 首次 spawn 持锁退出后应在退避期满后有界重拉成功');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
