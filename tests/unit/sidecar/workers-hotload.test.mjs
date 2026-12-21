// tests/unit/sidecar/workers-hotload.test.mjs — sidecar/workers 热加载、局部坏配置隔离、预设上限与 Hermes 探测缓存单元测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_CUSTOM_PRESETS,
  WORKERS_FILENAME,
  buildEffectiveWorkerRegistry,
  parseWorkersConfig,
  projectPublicWorkersCatalog,
} from '../../../src/shared/workers.mjs';
import {
  createHermesProbeCache,
  createWorkersHotLoader,
  loadSidecarWorkersState,
} from '../../../src/sidecar/workers.mjs';
import { withTempDir } from '../../support/env.mjs';

test('1. sidecar/workers：局部坏预设隔离、v1/v2 热加载与 Hermes 60s/5s 按需探测缓存', async (t) => {
  const dir = withTempDir(t, 'ovsr-workers-hot-');
  const filePath = path.join(dir, WORKERS_FILENAME);
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      schemaVersion: 2,
      revision: 2,
      presets: [
        { id: 'custom-hermes', adapter: 'hermes-acp', memoryScope: 'project' },
        { id: 'custom-bad', adapter: 'not-a-driver' },
      ],
    }),
    'utf8',
  );
  const loaded = loadSidecarWorkersState({ dataDir: dir });
  assert.equal(loaded.schemaVersion, 2);
  assert.equal(loaded.byId['custom-hermes'].memoryScope, 'project');
  assert.equal(loaded.byId['custom-bad'], undefined);
  assert.ok(loaded.warnings.length >= 1);

  const loader = createWorkersHotLoader({ dataDir: dir, initialState: loaded });
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      schemaVersion: 1,
      revision: 3,
      presets: [{ id: 'custom-v1', adapter: 'agy-acp', model: 'claude-sonnet-5-5', effort: 'high' }],
    }),
    'utf8',
  );
  const reloaded = await loader.refresh();
  assert.equal(reloaded.schemaVersion, 2);
  assert.equal(reloaded.revision, 3);
  assert.ok(reloaded.byId['custom-v1']);

  // Hermes 60s/5s 缓存
  let now = 1000;
  let calls = 0;
  let nextResult = { available: false, exe: null, reason: 'executable_not_found', warnings: ['hermes_not_installed'] };
  const cache = createHermesProbeCache({
    now: () => now,
    probeHermes: async () => {
      calls += 1;
      return nextResult;
    },
  });
  const r1 = await cache.probe();
  assert.equal(r1.hermesAvailable, false);
  assert.equal(calls, 1);
  now += 2000;
  await cache.probe();
  assert.equal(calls, 1, '5s 内失败结果应命中缓存');
  now += 4000;
  nextResult = { available: true, exe: 'C:\\hermes.exe', reason: null, warnings: [] };
  const r2 = await cache.probe();
  assert.equal(r2.hermesAvailable, true);
  assert.equal(calls, 2);
  now += 30_000;
  await cache.probe();
  assert.equal(calls, 2, '60s 内成功结果应命中缓存');
  cache.invalidate();
  await cache.probe();
  assert.equal(calls, 3);

  // 公开目录诚实披露 Hermes 可用性
  const reg = buildEffectiveWorkerRegistry(parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    presets: [{ id: 'custom-h', adapter: 'hermes-acp' }],
  }));
  assert.equal(projectPublicWorkersCatalog(reg).workers.find((w) => w.id === 'custom-h').available, false);
});

test('2. createHermesProbeCache 有界超时：单飞合并、超时诚实报错并缓存失败 TTL、支持 late settle 恢复与 invalidate 隔离', async () => {
  let now = 10_000;
  let calls = 0;
  const resolvers = [];
  const cache = createHermesProbeCache({
    now: () => now,
    failureTtlMs: 5_000,
    successTtlMs: 60_000,
    probeTimeoutMs: 60,
    probeHermes: () => {
      calls += 1;
      return new Promise((resolve, reject) => {
        resolvers.push({ resolve, reject });
      });
    },
  });

  // 1) 并发探测单飞合并，超时返回 ETIMEDOUT / hermes_probe_failed
  const [p1, p2] = await Promise.all([cache.probe(), cache.probe()]);
  assert.equal(calls, 1);
  assert.deepEqual(p1, {
    hermesAvailable: false,
    hermesReason: 'ETIMEDOUT',
    hermesWarnings: ['hermes_probe_failed'],
  });
  assert.deepEqual(p2, p1);

  // 2) 失败 TTL 内命中缓存，不触发新探测
  now += 2_000;
  const cached = await cache.probe();
  assert.equal(cached.hermesReason, 'ETIMEDOUT');
  assert.equal(calls, 1);

  // 3) 过 TTL 后若首次底层探测仍挂起，复用 rawInFlight 而不重复堆积挂起探测；期间底层完成则立即拿到真实结果
  now += 4_000;
  const retryPromise = cache.probe();
  assert.equal(calls, 1);
  resolvers[0].resolve({ available: true, exe: 'C:\\hermes.exe', reason: null, warnings: [] });
  const recovered = await retryPromise;
  assert.equal(recovered.hermesAvailable, true);
  assert.equal(recovered.hermesReason, null);
  assert.equal(calls, 1);

  // 4) invalidate 后再次挂起超时，迟到 reject 不触发未处理拒绝且不污染新 epoch
  cache.invalidate();
  const timedOutAgain = await cache.probe();
  assert.equal(timedOutAgain.hermesReason, 'ETIMEDOUT');
  assert.equal(calls, 2);
  cache.invalidate();
  const freshAfterInv = cache.probe();
  assert.equal(calls, 3);
  resolvers[1].reject(Object.assign(new Error('late crash'), { code: 'EIO' }));
  resolvers[2].resolve({ available: true, exe: 'C:\\hermes.exe', reason: null, warnings: [] });
  const freshRes = await freshAfterInv;
  assert.equal(freshRes.hermesAvailable, true);
  assert.equal(calls, 3);

  // 5) 下传 totalTimeoutMs 与 signal，并在超时时触发 abort
  let receivedTimeout = null;
  let receivedSignal = null;
  const abortCache = createHermesProbeCache({
    now: () => now,
    probeTimeoutMs: 40,
    probeHermes: (opts) => {
      receivedTimeout = opts.totalTimeoutMs;
      receivedSignal = opts.signal;
      return new Promise(() => {});
    },
  });
  const abortRes = await abortCache.probe();
  assert.equal(abortRes.hermesReason, 'ETIMEDOUT');
  assert.equal(receivedTimeout, 40);
  assert.equal(receivedSignal?.aborted, true);
});

test('3. sidecar/workers：坏 slots.adapter、坏 driverPriority 局部隔离与未知顶层键/超 16 预设截断', (t) => {
  const dir = withTempDir(t, 'ovsr-workers-partial-');
  const filePath = path.join(dir, WORKERS_FILENAME);
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      schemaVersion: 2,
      revision: 5,
      driverPriority: ['hermes-acp', 'hermes-acp'],
      slots: {
        worker: { adapter: 'not-a-driver' },
        'heavy-worker': { adapter: 'codex-gpt' },
      },
      presets: [{ id: 'custom-ok', adapter: 'hermes-acp' }],
    }),
    'utf8',
  );
  const loaded = loadSidecarWorkersState({ dataDir: dir });
  assert.deepEqual(loaded.driverPriority, ['agy-acp', 'codex-gpt', 'hermes-acp']);
  assert.equal(loaded.byId.worker.adapter, 'agy-acp', '坏 adapter 槽位应局部回退默认');
  assert.equal(loaded.byId['heavy-worker'].adapter, 'codex-gpt', '其他合法改绑槽位不受连坐');
  assert.equal(loaded.byId['custom-ok'].adapter, 'hermes-acp', '合法预设不受连坐');
  assert.ok(loaded.warnings.some((w) => w.includes('driverPriority')));
  assert.ok(loaded.warnings.some((w) => w.includes('worker')));

  const capDir = withTempDir(t, 'ovsr-workers-cap-');
  const presets = Array.from({ length: MAX_CUSTOM_PRESETS + 2 }, (_, i) => ({
    id: `custom-s${i}`,
    adapter: 'agy-acp',
    model: 'gemini-4-carbon',
    effort: 'high',
  }));
  fs.writeFileSync(
    path.join(capDir, WORKERS_FILENAME),
    JSON.stringify({ schemaVersion: 2, revision: 1, extraTopKey: true, presets }),
    'utf8',
  );
  const capLoaded = loadSidecarWorkersState({ dataDir: capDir });
  assert.equal(capLoaded.workers.filter((w) => w.kind === 'preset').length, MAX_CUSTOM_PRESETS);
  assert.ok(capLoaded.warnings.some((w) => w.includes('extraTopKey')));
  assert.ok(capLoaded.warnings.some((w) => w.includes(String(MAX_CUSTOM_PRESETS))));
});
