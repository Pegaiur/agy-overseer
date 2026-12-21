// IPC 客户端轮换、单飞冷启、跨代 v2.6 接管、慢响应防污染与 writeDispatched 不重发集成测试（同代轮换明确标注为 v4）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createIpcClient } from '../../../src/mcp/ipc-client.mjs';
import { createMcpServer } from '../../../src/mcp/server.mjs';
import { ContractError, ERROR_CODES, IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { delay, withTempDir } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';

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

function makeJsonResp(status, body, headers = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
    async json() {
      return typeof body === 'string' ? JSON.parse(body) : body;
    },
  };
}

test('1. 多路并发冷启单飞合并为 1 次 spawn，tools/list 与 resources/read 不触发懒拉起', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-ipc-sf-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');

  let spawnCount = 0;
  const desc = makeV4Desc({ port: 44101, instanceId: 'inst-sf-1' });
  const fakeSpawn = () => {
    spawnCount += 1;
    setTimeout(() => fs.writeFileSync(descPath, JSON.stringify(desc), 'utf8'), 40);
    return { pid: 99991, on() {}, unref() {} };
  };
  const fakeFetch = async (url) => {
    if (url.endsWith('/v1/health')) {
      return makeJsonResp(200, makeV4Health({ port: 44101, instanceId: 'inst-sf-1' }), {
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
  const results = await Promise.all(clients.map((c) => c.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })));
  assert.equal(spawnCount, 1);
  assert.ok(results.every((r) => r.ok === true));

  // tools/list 与 resources/read 零懒拉起
  const emptyDir = withTempDir(t, 'ovsr-ipc-nolazy-');
  let noLazySpawns = 0;
  let noLazyFetches = 0;
  const server = createMcpServer({
    host: { pluginRoot: 'C:\\plug', pluginData: emptyDir, hasPluginData: true, isWorkerEnv: false },
    ipc: createIpcClient({
      dataDir: emptyDir,
      sidecarEntryPath: path.join(emptyDir, 'fake-sidecar.mjs'),
      lazyStart: true,
      spawnImpl: () => { noLazySpawns += 1; return { pid: 1234, on() {}, unref() {} }; },
      fetchImpl: async () => { noLazyFetches += 1; throw new Error('不应触发 fetch'); },
    }),
    readBoard: async () => '<html><body>board</body></html>',
  });
  await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
  assert.equal((await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).result.tools.length, 10);
  const uiUri = (await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} })).result.resources[0].uri;
  assert.ok((await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: uiUri } })).result.contents[0].text.includes('board'));
  assert.equal(noLazySpawns, 0);
  assert.equal(noLazyFetches, 0);
});

test('2. 旧 instanceId 慢响应不污染已切换的新实例缓存', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-ipc-stale-cache-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  const oldGate = createGate();
  t.after(() => oldGate.release());
  fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44201, instanceId: 'inst-old' })), 'utf8');

  const client = createIpcClient({
    dataDir,
    lazyStart: false,
    callTimeoutMs: 2000,
    fetchImpl: async (_url, opts) => {
      if (opts.headers['X-Overseer-Instance-Id'] === 'inst-old') {
        await oldGate.hold();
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

  const slowOldCall = client.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }, { suppressRetry: true });
  await oldGate.entered;

  fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44202, instanceId: 'inst-new' })), 'utf8');
  assert.equal((await client.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }, { useCache: false })).ok, true);

  oldGate.release();
  assert.equal((await slowOldCall).ok, false);

  let descOpens = 0;
  const origOpen = fs.openSync;
  fs.openSync = (p, ...rest) => {
    if (String(p).toLowerCase().endsWith('sidecar-ipc.json')) descOpens += 1;
    return origOpen.call(fs, p, ...rest);
  };
  try {
    assert.equal((await client.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }, { useCache: true })).ok, true);
    assert.equal(descOpens, 0, '旧实例慢响应不得清除或污染新实例缓存');
  } finally {
    fs.openSync = origOpen;
  }
});

test('3. 同代 v4.x（ipcMajor: 4）版本轮换：旧版忙时续服、空闲自动换代、新版绝不被旧 MCP 降级', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-ipc-v4-samegen-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');

  // 旧版 v4.0.0 忙时续服
  fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44301, instanceId: 'v400-busy', version: '4.0.0' })), 'utf8');
  let reloadHits = 0;
  let callHits = 0;
  const busyClient = createIpcClient({
    dataDir,
    expectedVersion: '4.1.0',
    lazyStart: false,
    fetchImpl: async (url) => {
      if (url.endsWith('/v1/health')) {
        return makeJsonResp(200, makeV4Health({ port: 44301, instanceId: 'v400-busy', version: '4.0.0', activeRuns: 1 }));
      }
      if (url.endsWith('/v1/admin/reload')) {
        reloadHits += 1;
        throw new Error('忙时同代不应发 reload');
      }
      callHits += 1;
      return makeJsonResp(200, { ok: true, data: { continued: true } });
    },
  });
  assert.equal((await busyClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })).ok, true);
  assert.equal(reloadHits, 0);
  assert.equal(callHits, 1);

  // 旧版 v4.0.0 空闲自动 reload 并换代至 v4.1.0
  fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44302, instanceId: 'v400-idle', version: '4.0.0' })), 'utf8');
  let idleReloads = 0;
  let rotatedSpawn = 0;
  const idleClient = createIpcClient({
    dataDir,
    expectedVersion: '4.1.0',
    sidecarEntryPath: path.join(dataDir, 'fake-v410.mjs'),
    lazyStart: true,
    takeoverTimeoutMs: 2000,
    takeoverBackoffMs: [15, 25],
    spawnImpl: () => {
      rotatedSpawn += 1;
      fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44303, instanceId: 'v410-new', version: '4.1.0' })), 'utf8');
      return { pid: 888, on() {}, unref() {} };
    },
    fetchImpl: async (url) => {
      if (url.includes(':44302/v1/health')) return makeJsonResp(200, makeV4Health({ port: 44302, instanceId: 'v400-idle', version: '4.0.0' }));
      if (url.includes(':44302/v1/admin/reload')) {
        idleReloads += 1;
        fs.unlinkSync(descPath);
        return makeJsonResp(202, { ok: true, draining: true, instanceId: 'v400-idle' });
      }
      if (url.includes(':44303/v1/health')) return makeJsonResp(200, makeV4Health({ port: 44303, instanceId: 'v410-new', version: '4.1.0' }));
      return makeJsonResp(200, { ok: true, data: { servedBy: 'v410-new' } });
    },
  });
  const rIdle = await idleClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
  assert.equal(rIdle.ok, true);
  assert.equal(rIdle.data.servedBy, 'v410-new');
  assert.equal(idleReloads, 1);
  assert.equal(rotatedSpawn, 1);

  // 新版 v4.2.0 绝不被旧 MCP (v4.1.0) 降级
  fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44304, instanceId: 'v420-newer', version: '4.2.0' })), 'utf8');
  let downgradeReloads = 0;
  const oldMcpClient = createIpcClient({
    dataDir,
    expectedVersion: '4.1.0',
    lazyStart: false,
    fetchImpl: async (url) => {
      if (url.endsWith('/v1/admin/reload')) {
        downgradeReloads += 1;
        throw new Error('旧 MCP 绝不可降级新版 Sidecar');
      }
      return makeJsonResp(200, { ok: true, data: { servedBy: 'v420-newer' } });
    },
  });
  const rNoDown = await oldMcpClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
  assert.equal(rNoDown.ok, true);
  assert.equal(rNoDown.data.servedBy, 'v420-newer');
  assert.equal(downgradeReloads, 0);
});

test('4. 旧代 v2.6（v:1 + token）跨代接管：忙态 BUSY、迟放锁接管、死描述与连续复活保护', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-ipc-takeover-');
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  const legacyA = { v: 1, version: '2.6.0', pid: 1001, port: 44401, instanceId: 'legacy-A', token: 'tok-A' };

  // 忙态直接返 BUSY（零 /v1/call 透传）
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

  // 空闲 202 撤描述迟放锁：第 3 次拉起成功切换至 v4
  fs.writeFileSync(descPath, JSON.stringify(legacyA), 'utf8');
  let spawnAttempts = 0;
  const takeClient = createIpcClient({
    dataDir,
    sidecarEntryPath: path.join(dataDir, 'fake-v4.mjs'),
    lazyStart: true,
    takeoverTimeoutMs: 2000,
    takeoverBackoffMs: [15, 20, 25],
    spawnImpl: () => {
      spawnAttempts += 1;
      if (spawnAttempts >= 3) fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44402, instanceId: 'v4-taken' })), 'utf8');
      return { pid: 7000 + spawnAttempts, on() {}, unref() {} };
    },
    fetchImpl: async (url) => {
      if (url.includes(':44401/v1/health')) return makeJsonResp(200, { v: 1, version: '2.6.0', instanceId: 'legacy-A', ready: true, draining: false, activeRuns: 0, activeSalons: 0, awaitingSalons: 0 });
      if (url.includes(':44401/v1/admin/reload')) {
        fs.unlinkSync(descPath);
        return makeJsonResp(202, { ok: true, draining: true, instanceId: 'legacy-A' });
      }
      if (url.includes(':44402/v1/health')) return makeJsonResp(200, makeV4Health({ port: 44402, instanceId: 'v4-taken' }));
      return makeJsonResp(200, { ok: true, data: { taken: true } });
    },
  });
  const rTaken = await takeClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } });
  assert.equal(rTaken.ok, true);
  assert.equal(rTaken.data.taken, true);
  assert.equal(spawnAttempts, 3);

  // 旧托管连续复活不同旧 instanceId -> STALE_CONTROL
  fs.writeFileSync(descPath, JSON.stringify(legacyA), 'utf8');
  let resSpawn = 0;
  const loopClient = createIpcClient({
    dataDir,
    sidecarEntryPath: path.join(dataDir, 'fake-v4.mjs'),
    lazyStart: true,
    takeoverTimeoutMs: 2000,
    takeoverBackoffMs: [10, 15],
    maxLegacyResurrections: 2,
    spawnImpl: () => { resSpawn += 1; return { pid: 8000, on() {}, unref() {} }; },
    fetchImpl: async (url) => {
      if (url.includes(':44401/v1/health')) return makeJsonResp(200, { v: 1, version: '2.6.0', instanceId: 'legacy-A', ready: true, draining: false, activeRuns: 0, activeSalons: 0, awaitingSalons: 0 });
      if (url.includes(':44401/v1/admin/reload')) {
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
  assert.equal(resSpawn, 0);

  // 残留死 v2.6 描述与同代 v4 202 后崩溃残留均退避重拉起；初期离线后再复活不同旧 instanceId 仍抛 STALE_CONTROL
  const deadLegacy = { v: 1, version: '2.6.0', pid: 99999, port: 44601, instanceId: 'legacy-dead-1', token: 'tok-dead' };
  fs.writeFileSync(descPath, JSON.stringify(deadLegacy), 'utf8');
  let deadSpawns = 0;
  const deadClient = createIpcClient({
    dataDir,
    sidecarEntryPath: path.join(dataDir, 'fake-v4.mjs'),
    lazyStart: true,
    takeoverTimeoutMs: 2000,
    takeoverBackoffMs: [15, 20],
    spawnImpl: () => {
      deadSpawns += 1;
      if (deadSpawns >= 2) fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44602, instanceId: 'v4-overtook' })), 'utf8');
      return { pid: 9100 + deadSpawns, on() {}, unref() {} };
    },
    fetchImpl: async (url) => {
      if (url.includes(':44601/')) throw new TypeError('connect ECONNREFUSED');
      if (url.includes(':44602/v1/health')) return makeJsonResp(200, makeV4Health({ port: 44602, instanceId: 'v4-overtook' }));
      return makeJsonResp(200, { ok: true, data: { overtookDeadLegacy: true } });
    },
  });
  assert.equal((await deadClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })).data.overtookDeadLegacy, true);
  assert.equal(deadSpawns, 2);

  fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44603, instanceId: 'v4-old-dead', version: '4.0.0' })), 'utf8');
  let oldReloaded = false;
  let rotSpawn = 0;
  const crashRotClient = createIpcClient({
    dataDir,
    expectedVersion: '4.1.0',
    sidecarEntryPath: path.join(dataDir, 'fake-v41.mjs'),
    lazyStart: true,
    takeoverTimeoutMs: 2000,
    takeoverBackoffMs: [15, 20],
    spawnImpl: () => {
      rotSpawn += 1;
      fs.writeFileSync(descPath, JSON.stringify(makeV4Desc({ port: 44604, instanceId: 'v4-new-ok', version: '4.1.0' })), 'utf8');
      return { pid: 9200, on() {}, unref() {} };
    },
    fetchImpl: async (url) => {
      if (url.includes(':44603/v1/health')) {
        if (!oldReloaded) return makeJsonResp(200, makeV4Health({ port: 44603, instanceId: 'v4-old-dead', version: '4.0.0' }));
        throw new TypeError('connect ECONNREFUSED after 202');
      }
      if (url.includes(':44603/v1/admin/reload')) {
        oldReloaded = true;
        return makeJsonResp(202, { ok: true, draining: true, instanceId: 'v4-old-dead' });
      }
      if (url.includes(':44604/v1/health')) return makeJsonResp(200, makeV4Health({ port: 44604, instanceId: 'v4-new-ok', version: '4.1.0' }));
      return makeJsonResp(200, { ok: true, data: { rotatedOverDeadV4: true } });
    },
  });
  assert.equal((await crashRotClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })).data.rotatedOverDeadV4, true);
  assert.equal(rotSpawn, 1);

  fs.writeFileSync(descPath, JSON.stringify(deadLegacy), 'utf8');
  let revivedSpawns = 0;
  let firstDeadProbe = true;
  const revivedClient = createIpcClient({
    dataDir,
    sidecarEntryPath: path.join(dataDir, 'fake-v4.mjs'),
    lazyStart: true,
    takeoverTimeoutMs: 2000,
    takeoverBackoffMs: [10, 15],
    maxLegacyResurrections: 2,
    spawnImpl: () => { revivedSpawns += 1; return { pid: 9300, on() {}, unref() {} }; },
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
    () => revivedClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }),
    (err) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.details?.reason === 'legacy_resurrection_loop',
  );
  assert.equal(revivedSpawns, 0);
});

test('5. writeDispatched 断连绝不重发，热连接 SIGKILL 自愈跳过过期 health，单飞取消隔离', async (t) => {
  // 5a) dispatch / open_scene 断连不重发
  const dirNoRetry = withTempDir(t, 'ovsr-ipc-nowriteretry-');
  fs.writeFileSync(path.join(dirNoRetry, 'sidecar-ipc.json'), JSON.stringify(makeV4Desc({ port: 44501, instanceId: 'inst-wr' })), 'utf8');
  let dispatchHits = 0;
  let sceneHits = 0;
  const noRetryClient = createIpcClient({
    dataDir: dirNoRetry,
    lazyStart: false,
    callTimeoutMs: 100,
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      if (body.op === 'dispatch') { dispatchHits += 1; throw new TypeError('connection reset after write'); }
      if (body.op === 'open_scene') { sceneHits += 1; throw new TypeError('connection reset after open_scene'); }
      throw new Error('unexpected op');
    },
  });
  const dRes = await noRetryClient.callWithMeta({ actor: { subject: 'desktop:1' }, op: 'dispatch', input: { requestId: 'req-nodup-1', projectId: 'dev', profile: 'worker', prompt: 'hi' } });
  const sRes = await noRetryClient.callWithMeta({ actor: { subject: 'desktop:1' }, op: 'open_scene', input: { runId: 'run-1' } });
  assert.equal(dRes.writeDispatched, true);
  assert.equal(dRes.result.ok, false);
  assert.equal(dispatchHits, 1);
  assert.equal(sRes.writeDispatched, true);
  assert.equal(sRes.result.ok, false);
  assert.equal(sceneHits, 1);

  // 5b) 热连接 SIGKILL 自愈与 staleInstanceId 去重探测
  const dirHotKill = withTempDir(t, 'ovsr-ipc-hot-kill-');
  const hotDescPath = path.join(dirHotKill, 'sidecar-ipc.json');
  fs.writeFileSync(hotDescPath, JSON.stringify(makeV4Desc({ port: 44701, instanceId: 'inst-hot-1' })), 'utf8');
  let inst1Alive = true;
  let inst1CallAfterKill = 0;
  let inst1HealthProbes = 0;
  let spawnCount = 0;
  const hotClient = createIpcClient({
    dataDir: dirHotKill,
    sidecarEntryPath: path.join(dirHotKill, 'fake-sidecar.mjs'),
    lazyStart: true,
    coldStartTimeoutMs: 1000,
    pollIntervalMs: 15,
    spawnImpl: () => {
      spawnCount += 1;
      setTimeout(() => fs.writeFileSync(hotDescPath, JSON.stringify(makeV4Desc({ port: 44702, instanceId: 'inst-hot-2' })), 'utf8'), 50);
      return { pid: 9400 + spawnCount, on() {}, unref() {} };
    },
    fetchImpl: async (url) => {
      if (url.includes(':44701/v1/health')) {
        inst1HealthProbes += 1;
        if (inst1Alive) return makeJsonResp(200, makeV4Health({ port: 44701, instanceId: 'inst-hot-1' }));
        throw new TypeError('connect ECONNREFUSED');
      }
      if (url.includes(':44701/v1/call')) {
        if (!inst1Alive) { inst1CallAfterKill += 1; throw new TypeError('不应向已死端口发 POST /v1/call'); }
        return makeJsonResp(200, { ok: true, data: { workspaces: [], projects: [] } });
      }
      if (url.includes(':44702/v1/health')) return makeJsonResp(200, makeV4Health({ port: 44702, instanceId: 'inst-hot-2' }));
      return makeJsonResp(200, { ok: true, data: { runId: 'r-healed', requestId: 'req-heal-1', projectId: 'dev', status: 'running', profile: 'worker', isolation: 'direct' } });
    },
  });
  assert.equal((await hotClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })).ok, true);
  inst1Alive = false;
  inst1HealthProbes = 0;

  const dispRes = await hotClient.callWithMeta({ actor: { subject: 'desktop:1' }, op: 'dispatch', input: { requestId: 'req-heal-1', projectId: 'dev', profile: 'worker', prompt: 'heal' } });
  assert.equal(dispRes.result.ok, true);
  assert.equal(dispRes.result.data.runId, 'r-healed');
  assert.equal(dispRes.writeDispatched, true);
  assert.equal(inst1CallAfterKill, 0);
  assert.equal(spawnCount, 1);
  assert.equal(inst1HealthProbes, 2);

  const failClient = createIpcClient({
    dataDir: dirHotKill,
    sidecarEntryPath: path.join(dirHotKill, 'fake-fail.mjs'),
    lazyStart: true,
    coldStartTimeoutMs: 60,
    pollIntervalMs: 15,
    spawnImpl: () => ({ pid: 9499, on() {}, unref() {} }),
    fetchImpl: async () => { throw new TypeError('ECONNREFUSED'); },
  });
  const failedWrite = await failClient.callWithMeta({ actor: { subject: 'desktop:1' }, op: 'dispatch', input: { requestId: 'req-heal-fail', projectId: 'dev', profile: 'worker', prompt: 'fail' } });
  assert.equal(failedWrite.result.ok, false);
  assert.equal(failedWrite.result.error.code, ERROR_CODES.SIDECAR_OFFLINE);
  assert.equal(failedWrite.writeDispatched, false);

  // 5c) 单飞冷启调用方取消隔离
  const dirIso = withTempDir(t, 'ovsr-ipc-sf-iso-');
  const isoDesc = path.join(dirIso, 'sidecar-ipc.json');
  let isoSpawns = 0;
  const isoSpawn = () => {
    isoSpawns += 1;
    setTimeout(() => fs.writeFileSync(isoDesc, JSON.stringify(makeV4Desc({ port: 44801, instanceId: 'inst-sf-iso' })), 'utf8'), 100);
    return { pid: 9500 + isoSpawns, on() {}, unref() {} };
  };
  const isoFetch = async (url) => (url.endsWith('/v1/health')
    ? makeJsonResp(200, makeV4Health({ port: 44801, instanceId: 'inst-sf-iso' }))
    : makeJsonResp(200, { ok: true, data: { workspaces: [], projects: [] } }));
  const clientA = createIpcClient({ dataDir: dirIso, sidecarEntryPath: path.join(dirIso, 'fake-sf.mjs'), lazyStart: true, coldStartTimeoutMs: 2000, pollIntervalMs: 20, spawnImpl: isoSpawn, fetchImpl: isoFetch });
  const clientB = createIpcClient({ dataDir: dirIso, sidecarEntryPath: path.join(dirIso, 'fake-sf.mjs'), lazyStart: true, coldStartTimeoutMs: 2000, pollIntervalMs: 20, spawnImpl: isoSpawn, fetchImpl: isoFetch });

  const ctlA = new AbortController();
  const pA = clientA.callWithMeta({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }, { deadlineMs: performance.now() + 30, signal: ctlA.signal, respectExternalAbort: true });
  const pB = clientB.callWithMeta({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }, { deadlineMs: performance.now() + 2000, respectExternalAbort: true });
  setTimeout(() => ctlA.abort(new Error('caller_a_abort')), 10);
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.result.ok, false);
  assert.equal(resA.aborted, true);
  assert.equal(resB.result.ok, true);
  assert.equal(isoSpawns, 1);

  fs.rmSync(isoDesc, { force: true });
  let soloSpawns = 0;
  const soloClient = createIpcClient({
    dataDir: dirIso,
    sidecarEntryPath: path.join(dirIso, 'fake-sf2.mjs'),
    lazyStart: true,
    coldStartTimeoutMs: 2000,
    pollIntervalMs: 20,
    spawnImpl: () => {
      soloSpawns += 1;
      if (soloSpawns === 2) setTimeout(() => fs.writeFileSync(isoDesc, JSON.stringify(makeV4Desc({ port: 44802, instanceId: 'inst-sf-iso-2' })), 'utf8'), 30);
      return { pid: 9600 + soloSpawns, on() {}, unref() {} };
    },
    fetchImpl: async (url) => (url.includes(':44802/v1/health')
      ? makeJsonResp(200, makeV4Health({ port: 44802, instanceId: 'inst-sf-iso-2' }))
      : makeJsonResp(200, { ok: true, data: { workspaces: [], projects: [] } })),
  });
  const ctlSolo = new AbortController();
  const pSolo1 = soloClient.callWithMeta({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }, { signal: ctlSolo.signal, respectExternalAbort: true });
  await delay(5);
  ctlSolo.abort(new Error('solo_left'));
  assert.equal((await pSolo1).aborted, true);
  assert.equal((await soloClient.callWithMeta({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } }, { deadlineMs: performance.now() + 2000 })).result.ok, true);
  assert.equal(soloSpawns, 2);
});

test('6. overseer_wait 遇忙 v2.6 保留 BUSY 且透传结构化字段；同代 draining 零抢跑与 missing 退避重拉', async (t) => {
  const dirBusy = withTempDir(t, 'ovsr-ipc-wait-busy-');
  fs.writeFileSync(path.join(dirBusy, 'sidecar-ipc.json'), JSON.stringify({ v: 1, version: '2.6.0', pid: 1001, port: 44901, instanceId: 'legacy-busy-1', token: 'tok-b' }), 'utf8');
  const server = createMcpServer({
    host: { pluginRoot: dirBusy, pluginData: dirBusy, hasPluginData: true, isWorkerEnv: false },
    ipc: createIpcClient({
      dataDir: dirBusy,
      lazyStart: false,
      fetchImpl: async (url) => {
        if (url.endsWith('/v1/health')) return makeJsonResp(200, { v: 1, version: '2.6.0', instanceId: 'legacy-busy-1', ready: true, draining: false, activeRuns: 1, activeSalons: 0 });
        throw new Error('严禁透传 /v1/call');
      },
    }),
    readBoard: async () => '<html></html>',
    waitSlowTickMs: 50,
  });
  await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } });

  const waitRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_wait', arguments: { targets: [{ kind: 'run', runId: 'run-busy-1' }], timeoutSec: 5 } } });
  assert.equal(waitRes.result.structuredContent.data.items[0].state, 'error');
  assert.equal(waitRes.result.structuredContent.data.items[0].errorCode, ERROR_CODES.BUSY);
  assert.match(waitRes.result.structuredContent.data.items[0].reason, /v2\.6/);

  for (const [id, name, reqId] of [[3, 'overseer_dispatch', 'req-b1'], [4, 'overseer_submit_wait', 'req-b2']]) {
    const res = await server.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { requestId: reqId, projectId: 'dev', profile: 'worker', prompt: 'hi' } } });
    assert.equal(res.result.isError, true);
    assert.equal(res.result.structuredContent.error.code, ERROR_CODES.BUSY);
    assert.equal(res.result.structuredContent.error.reason, 'legacy_busy');
    assert.equal(res.result.structuredContent.error.accepted, false);
  }

  // 同代 draining v4 排空期零抢跑，退出后第 3 次退避切换成功
  const dirDrain = withTempDir(t, 'ovsr-ipc-draining-');
  const drainDesc = path.join(dirDrain, 'sidecar-ipc.json');
  fs.writeFileSync(drainDesc, JSON.stringify(makeV4Desc({ port: 44601, instanceId: 'v4-draining-old' })), 'utf8');
  let oldHealthHits = 0;
  let spawnAttempts = 0;
  let spawnedWhileDraining = 0;
  const drainClient = createIpcClient({
    dataDir: dirDrain,
    sidecarEntryPath: path.join(dirDrain, 'fake-v4-new.mjs'),
    lazyStart: true,
    coldStartTimeoutMs: 80,
    takeoverTimeoutMs: 2000,
    takeoverBackoffMs: [20, 20, 25],
    pollIntervalMs: 15,
    spawnImpl: () => {
      spawnAttempts += 1;
      if (oldHealthHits <= 3) spawnedWhileDraining += 1;
      if (spawnAttempts >= 3) fs.writeFileSync(drainDesc, JSON.stringify(makeV4Desc({ port: 44602, instanceId: 'v4-draining-new' })), 'utf8');
      return { pid: 9100 + spawnAttempts, on() {}, unref() {} };
    },
    fetchImpl: async (url) => {
      if (url.includes(':44601/v1/health')) {
        oldHealthHits += 1;
        if (oldHealthHits <= 3) return makeJsonResp(200, makeV4Health({ port: 44601, instanceId: 'v4-draining-old', draining: true }));
        if (fs.existsSync(drainDesc)) fs.unlinkSync(drainDesc);
        const err = new TypeError('fetch failed');
        err.cause = { code: 'ECONNREFUSED' };
        throw err;
      }
      if (url.includes(':44602/v1/health')) return makeJsonResp(200, makeV4Health({ port: 44602, instanceId: 'v4-draining-new' }));
      return makeJsonResp(200, { ok: true, data: { servedBy: 'v4-draining-new' } });
    },
  });
  assert.equal((await drainClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })).data.servedBy, 'v4-draining-new');
  assert.equal(spawnedWhileDraining, 0);
  assert.equal(spawnAttempts, 3);

  // 描述文件已先删（missing）但旧进程持锁致首次 spawn 退出，退避重拉成功
  const dirMissing = withTempDir(t, 'ovsr-ipc-missing-respawn-');
  const missingDesc = path.join(dirMissing, 'sidecar-ipc.json');
  let missingSpawns = 0;
  const missingClient = createIpcClient({
    dataDir: dirMissing,
    sidecarEntryPath: path.join(dirMissing, 'fake-v4-lock.mjs'),
    lazyStart: true,
    coldStartTimeoutMs: 1500,
    takeoverTimeoutMs: 2000,
    takeoverBackoffMs: [15, 25, 60],
    pollIntervalMs: 20,
    spawnImpl: () => {
      missingSpawns += 1;
      if (missingSpawns >= 2) fs.writeFileSync(missingDesc, JSON.stringify(makeV4Desc({ port: 44603, instanceId: 'v4-after-lock' })), 'utf8');
      return { pid: 9200 + missingSpawns, on() {}, unref() {} };
    },
    fetchImpl: async (url) => {
      if (url.includes(':44603/v1/health')) return makeJsonResp(200, makeV4Health({ port: 44603, instanceId: 'v4-after-lock' }));
      return makeJsonResp(200, { ok: true, data: { servedBy: 'v4-after-lock' } });
    },
  });
  assert.equal((await missingClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })).data.servedBy, 'v4-after-lock');
  assert.equal(missingSpawns, 2);
});

test('7. 409 实例失配后重读描述符并切换实例仅重试一次，二次仍 409 不无限循环', async (t) => {
  // 7a) 缓存指向旧实例时收 409 instanceMismatch -> 清缓存重读描述符 -> 切到新实例并仅重试一次
  const dirSwitch = withTempDir(t, 'ovsr-ipc-409-retry-');
  const switchDescPath = path.join(dirSwitch, 'sidecar-ipc.json');
  fs.writeFileSync(switchDescPath, JSON.stringify(makeV4Desc({ port: 44911, instanceId: 'inst-409-old' })), 'utf8');

  const switchCalls = [];
  let rotatedToNew = false;
  const switchClient = createIpcClient({
    dataDir: dirSwitch,
    lazyStart: false,
    callTimeoutMs: 2000,
    fetchImpl: async (url, opts) => {
      const targetInst = opts?.headers?.['X-Overseer-Instance-Id'] ?? null;
      if (url.endsWith('/v1/health')) {
        const port = url.includes(':44912/') ? 44912 : 44911;
        const inst = port === 44912 ? 'inst-409-new' : 'inst-409-old';
        return makeJsonResp(200, makeV4Health({ port, instanceId: inst }), {
          'X-Overseer-Instance-Id': inst,
          'X-Overseer-Version': OVERSEER_VERSION,
        });
      }
      const body = JSON.parse(opts.body);
      switchCalls.push({ url, targetInst, op: body.op });
      if (rotatedToNew && url.includes(':44911/')) {
        fs.writeFileSync(switchDescPath, JSON.stringify(makeV4Desc({ port: 44912, instanceId: 'inst-409-new' })), 'utf8');
        return makeJsonResp(409, {
          ok: false,
          error: { code: ERROR_CODES.STALE_CONTROL, message: 'instance mismatch', instanceMismatch: true, next: 'refresh' },
        }, { 'X-Overseer-Instance-Id': 'inst-409-new' });
      }
      const data = body.op === 'dispatch'
        ? { runId: 'r-409-new', requestId: body.input.requestId, projectId: 'dev', status: 'running', profile: 'worker', isolation: 'direct' }
        : { workspaces: [], projects: [] };
      return makeJsonResp(200, { ok: true, data }, {
        'X-Overseer-Instance-Id': targetInst,
        'X-Overseer-Version': OVERSEER_VERSION,
      });
    },
  });

  // 预热缓存指向 inst-409-old
  assert.equal((await switchClient.call({ actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } })).ok, true);
  switchCalls.length = 0;
  rotatedToNew = true;

  // 读操作命中旧缓存收到 409 instanceMismatch 后重读描述符并仅重试 1 次切换成功
  const readSwitched = await switchClient.callWithMeta(
    { actor: { subject: 'desktop:1' }, op: 'query', input: { view: 'projects' } },
    { useCache: true },
  );
  assert.equal(readSwitched.result.ok, true);
  assert.equal(readSwitched.writeDispatched, true);
  assert.deepEqual(
    switchCalls.map((c) => ({ targetInst: c.targetInst, op: c.op })),
    [
      { targetInst: 'inst-409-old', op: 'query' },
      { targetInst: 'inst-409-new', op: 'query' },
    ],
  );

  // 写操作遇 409 instanceMismatch 同样重读描述符切换至新实例且仅重试 1 次
  fs.writeFileSync(switchDescPath, JSON.stringify(makeV4Desc({ port: 44911, instanceId: 'inst-409-old' })), 'utf8');
  switchCalls.length = 0;
  const writeSwitched = await switchClient.callWithMeta({
    actor: { subject: 'desktop:1' },
    op: 'dispatch',
    input: { requestId: 'req-409-switch', projectId: 'dev', profile: 'worker', prompt: 'retry once' },
  });
  assert.equal(writeSwitched.result.ok, true);
  assert.equal(writeSwitched.result.data.runId, 'r-409-new');
  assert.equal(writeSwitched.writeDispatched, true);
  assert.deepEqual(
    switchCalls.map((c) => ({ targetInst: c.targetInst, op: c.op })),
    [
      { targetInst: 'inst-409-old', op: 'dispatch' },
      { targetInst: 'inst-409-new', op: 'dispatch' },
    ],
  );

  // 7b) 二次仍返回 409 instanceMismatch 时严禁无限循环，仅发送 2 次请求并返 STALE_CONTROL
  const dirLoop = withTempDir(t, 'ovsr-ipc-409-loop-');
  const loopDescPath = path.join(dirLoop, 'sidecar-ipc.json');
  fs.writeFileSync(loopDescPath, JSON.stringify(makeV4Desc({ port: 44921, instanceId: 'inst-409-loop-a' })), 'utf8');

  const loopCalls = [];
  const loopClient = createIpcClient({
    dataDir: dirLoop,
    lazyStart: false,
    callTimeoutMs: 2000,
    fetchImpl: async (url, opts) => {
      const targetInst = opts?.headers?.['X-Overseer-Instance-Id'] ?? null;
      if (url.endsWith('/v1/health')) {
        return makeJsonResp(200, makeV4Health({ port: url.includes(':44922/') ? 44922 : 44921, instanceId: targetInst }));
      }
      loopCalls.push(targetInst);
      if (loopCalls.length === 1) {
        fs.writeFileSync(loopDescPath, JSON.stringify(makeV4Desc({ port: 44922, instanceId: 'inst-409-loop-b' })), 'utf8');
      } else {
        fs.writeFileSync(loopDescPath, JSON.stringify(makeV4Desc({ port: 44923, instanceId: 'inst-409-loop-c' })), 'utf8');
      }
      return makeJsonResp(409, {
        ok: false,
        error: { code: ERROR_CODES.STALE_CONTROL, message: 'still mismatched', instanceMismatch: true, next: 'refresh' },
      }, { 'X-Overseer-Instance-Id': 'inst-409-other' });
    },
  });

  const loopRes = await loopClient.callWithMeta({
    actor: { subject: 'desktop:1' },
    op: 'dispatch',
    input: { requestId: 'req-409-loop', projectId: 'dev', profile: 'worker', prompt: 'no loop' },
  });
  assert.equal(loopRes.result.ok, false);
  assert.equal(loopRes.result.error.code, ERROR_CODES.STALE_CONTROL);
  assert.equal(loopRes.writeDispatched, false);
  assert.deepEqual(loopCalls, ['inst-409-loop-a', 'inst-409-loop-b'], '409 实例失配最多只重连重试一次');
});
