// tests/integration/probe-timeout-config.test.ts — 可配置驱动探测超时（workers.json 热读、环境变量、驱动层透传与 MCP IPC 预算对齐）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  MAX_DRIVER_PROBE_TIMEOUT_MS,
  MIN_DRIVER_PROBE_TIMEOUT_MS,
  parseWorkersConfig,
} from '@ovsr/protocol';
import {
  DRIVER_PROBE_TIMEOUT_ENV_KEY,
  probeHermesCli,
  readWorkersProbeTimeoutMsSync,
  resolveDriverProbeTimeoutMs,
} from '@ovsr/platform';
import {
  DEFAULT_CODEX_PROBE_TIMEOUT_MS,
  HERMES_CATALOG_PROBE_BUDGET_MS,
  createDefaultDriverRegistry,
} from '@ovsr/drivers';
import { WorkersConfigLoader } from '@ovsr/sidecar';
import {
  DEFAULT_IPC_PROBE_HEADROOM_MS,
  DEFAULT_IPC_READ_TIMEOUT_MS,
  DEFAULT_IPC_RECONCILE_TIMEOUT_MS,
  DEFAULT_IPC_STOP_TIMEOUT_MS,
  resolveIpcTimeoutMs,
} from '@ovsr/mcp';

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('resolveDriverProbeTimeoutMs 优先级与边界校验（显式 > 环境变量 > 默认 15000ms）', async () => {
  assert.equal(DEFAULT_DRIVER_PROBE_TIMEOUT_MS, 15_000);
  assert.equal(HERMES_CATALOG_PROBE_BUDGET_MS, DEFAULT_DRIVER_PROBE_TIMEOUT_MS);
  assert.equal(DEFAULT_CODEX_PROBE_TIMEOUT_MS, DEFAULT_DRIVER_PROBE_TIMEOUT_MS);

  // 空 env 回落默认值
  assert.equal(resolveDriverProbeTimeoutMs({ env: {} }), 15_000);

  // 合法环境变量（大小写不敏感）生效
  assert.equal(
    resolveDriverProbeTimeoutMs({ env: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: '24000' } }),
    24_000,
  );
  assert.equal(
    resolveDriverProbeTimeoutMs({ env: { ovsr_driver_probe_timeout_ms: ' 8500 ' } }),
    8_500,
  );

  // 越界或非整数环境变量安全忽略，回落默认
  assert.equal(
    resolveDriverProbeTimeoutMs({
      env: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: String(MIN_DRIVER_PROBE_TIMEOUT_MS - 1) },
    }),
    DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  );
  assert.equal(
    resolveDriverProbeTimeoutMs({
      env: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: String(MAX_DRIVER_PROBE_TIMEOUT_MS + 1) },
    }),
    DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  );
  assert.equal(
    resolveDriverProbeTimeoutMs({ env: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: '12.5' } }),
    DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  );

  // 显式入参优先于环境变量，且允许测试短超时（如 25ms）
  assert.equal(
    resolveDriverProbeTimeoutMs({
      explicitMs: 25,
      env: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: '20000' },
    }),
    25,
  );

  // probeHermesCli 透传环境变量超时（无显式 timeoutMs 时）
  let observedTimeoutMs: number | undefined;
  const probeRes = await probeHermesCli({
    env: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: '22000' },
    resolveExe: () => '/fake/hermes',
    execProbe: async (_exe, _args, opts) => {
      observedTimeoutMs = opts.timeoutMs;
      return { ok: true };
    },
  });
  assert.equal(probeRes.available, true);
  assert.equal(observedTimeoutMs, 22_000);
});

test('workers.json v2 probeTimeoutMs 解析、局部故障隔离与 v1 严格拒收', () => {
  const valid = parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    probeTimeoutMs: 25_000,
  });
  assert.equal(valid.probeTimeoutMs, 25_000);
  assert.deepEqual(valid.workerWarnings, []);

  // 省略为 null（沿用 env/默认）
  const omitted = parseWorkersConfig({ schemaVersion: 2, revision: 1 });
  assert.equal(omitted.probeTimeoutMs, null);

  // 非法值局部隔离告警，不影响其余合法槽位
  const invalid = parseWorkersConfig({
    schemaVersion: 2,
    revision: 2,
    probeTimeoutMs: 500,
    slots: { worker: { model: 'gemini-4-neon', effort: 'high' } },
  });
  assert.equal(invalid.probeTimeoutMs, null);
  assert.equal(invalid.slots.worker.model, 'gemini-4-neon');
  assert.ok(invalid.workerWarnings.includes('invalid_probe_timeout_ms:fallback_default'));

  const tooBig = parseWorkersConfig({
    schemaVersion: 2,
    revision: 3,
    probeTimeoutMs: MAX_DRIVER_PROBE_TIMEOUT_MS + 1,
  });
  assert.equal(tooBig.probeTimeoutMs, null);
  assert.ok(tooBig.workerWarnings.includes('invalid_probe_timeout_ms:fallback_default'));

  // v1 拒收 v2 专属字段 probeTimeoutMs 并回退 previous
  const v1Rejected = parseWorkersConfig(
    { schemaVersion: 1, revision: 5, probeTimeoutMs: 20_000 },
    { previous: valid },
  );
  assert.equal(v1Rejected.revision, 1);
  assert.equal(v1Rejected.probeTimeoutMs, 25_000);
  assert.ok(v1Rejected.workerWarnings.includes('v1_rejects_v2_field:probeTimeoutMs'));
});

test('热改 workers.json probeTimeoutMs 贯通目录探测/驱动探活并打破旧短超时 ETIMEDOUT 失败缓存', async () => {
  const dir = withTempDir('ovsr-probe-timeout-');
  const workersPath = path.join(dir, 'workers.json');
  try {
    const observedHermesTimeouts: number[] = [];
    const observedCodexTimeouts: number[] = [];
    let nowMs = 1_000;

    const registry = createDefaultDriverRegistry({
      includeAdapters: true,
      now: () => nowMs,
      enableProbeCache: true,
      baseEnv: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: '18000' },
      agy: { resolveExe: () => '/fake/agy' },
      codex: {
        resolveExe: () => '/fake/codex',
        execProbe: async (_exe, opts) => {
          observedCodexTimeouts.push(opts.timeoutMs);
          return { ok: true };
        },
      },
      hermes: {
        resolveExe: () => '/fake/hermes',
        execProbe: async (_exe, _args, opts) => {
          observedHermesTimeouts.push(opts.timeoutMs);
          if (opts.timeoutMs < 12_000) {
            return { ok: false, timedOut: true, code: 'ETIMEDOUT' };
          }
          return { ok: true };
        },
      },
    });

    const loader = new WorkersConfigLoader(workersPath);

    // 1. workers.json 配置过短 probeTimeoutMs=3000 -> 探测报 ETIMEDOUT 并写入失败缓存
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: 1,
        probeTimeoutMs: 3_000,
        presets: [{ id: 'custom-hermes', adapter: 'hermes-acp' }],
      }),
      'utf8',
    );

    const catalog1 = await loader.buildCatalogProjection(registry);
    assert.equal(catalog1.probeTimeoutMs, 3_000);
    const hermes1 = catalog1.workers.find((w) => w.id === 'custom-hermes')!;
    assert.equal(hermes1.available, false);
    assert.equal(hermes1.unavailableReason, 'ETIMEDOUT');
    assert.deepEqual(observedHermesTimeouts, [3_000]);
    assert.deepEqual(observedCodexTimeouts, [3_000]);

    // 2. 同超时 5s 内再次查询命中失败缓存，不重复触发
    nowMs += 1_000;
    const catalog1Cached = await loader.buildCatalogProjection(registry);
    assert.equal(catalog1Cached.workers.find((w) => w.id === 'custom-hermes')?.available, false);
    assert.equal(observedHermesTimeouts.length, 1);

    // 3. 热改 workers.json 提高 probeTimeoutMs=20000 -> 立即绕过短超时 ETIMEDOUT 缓存并探测成功
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: 2,
        probeTimeoutMs: 20_000,
        presets: [{ id: 'custom-hermes', adapter: 'hermes-acp' }],
      }),
      'utf8',
    );
    const catalog2 = await loader.buildCatalogProjection(registry);
    assert.equal(catalog2.probeTimeoutMs, 20_000);
    const hermes2 = catalog2.workers.find((w) => w.id === 'custom-hermes')!;
    assert.equal(hermes2.available, true);
    assert.equal(hermes2.unavailableReason, null);
    assert.deepEqual(observedHermesTimeouts, [3_000, 20_000]);

    // 4. 移除 probeTimeoutMs 字段 -> 同步读取返回 null，并回退到 baseEnv 的 OVSR_DRIVER_PROBE_TIMEOUT_MS=18000
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: 3,
        presets: [{ id: 'custom-hermes', adapter: 'hermes-acp' }],
      }),
      'utf8',
    );
    assert.equal(readWorkersProbeTimeoutMsSync(workersPath), null);
    registry.clearProbeCache();
    const catalog3 = await loader.buildCatalogProjection(registry);
    assert.equal('probeTimeoutMs' in catalog3, false);
    assert.equal(observedHermesTimeouts[observedHermesTimeouts.length - 1], 18_000);
    assert.equal(observedCodexTimeouts[observedCodexTimeouts.length - 1], 18_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP resolveIpcTimeoutMs 对含探测与 reconcile 的调用同步放大 IPC 预算，普通查询保持 5000ms 且显式覆写优先', () => {
  const dir = withTempDir('ovsr-mcp-ipc-timeout-');
  const workersPath = path.join(dir, 'workers.json');
  try {
    // 默认无配置：普通读 5s，projects(includeWorkers:true) 20s，reconcile 20s，写操作 20s，stop 20s
    assert.equal(
      resolveIpcTimeoutMs('query', false, undefined, {
        input: { view: 'status', runId: 'r1' },
        workersConfigPath: workersPath,
        env: {},
      }),
      DEFAULT_IPC_READ_TIMEOUT_MS,
    );
    assert.equal(
      resolveIpcTimeoutMs('query', false, undefined, {
        input: { view: 'projects', includeWorkers: true },
        workersConfigPath: workersPath,
        env: {},
      }),
      DEFAULT_DRIVER_PROBE_TIMEOUT_MS + DEFAULT_IPC_PROBE_HEADROOM_MS,
    );
    assert.equal(
      resolveIpcTimeoutMs('query', false, undefined, {
        input: { view: 'reconcile', runId: 'r1' },
        workersConfigPath: workersPath,
        env: {},
      }),
      DEFAULT_IPC_RECONCILE_TIMEOUT_MS,
    );
    assert.equal(
      resolveIpcTimeoutMs('dispatch', true, undefined, {
        workersConfigPath: workersPath,
        env: {},
      }),
      DEFAULT_DRIVER_PROBE_TIMEOUT_MS + DEFAULT_IPC_PROBE_HEADROOM_MS,
    );
    assert.equal(resolveIpcTimeoutMs('stop', true, undefined, { env: {} }), DEFAULT_IPC_STOP_TIMEOUT_MS);

    // 环境变量 OVSR_DRIVER_PROBE_TIMEOUT_MS=28000 -> IPC 预算随动到 33000ms
    assert.equal(
      resolveIpcTimeoutMs('query', false, undefined, {
        input: { view: 'projects', includeWorkers: true },
        workersConfigPath: workersPath,
        env: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: '28000' },
      }),
      33_000,
    );

    // workers.json probeTimeoutMs=35000 优先于环境变量 -> IPC 预算随动到 40000ms
    fs.writeFileSync(
      workersPath,
      JSON.stringify({ schemaVersion: 2, revision: 1, probeTimeoutMs: 35_000 }),
      'utf8',
    );
    assert.equal(
      resolveIpcTimeoutMs('query', false, undefined, {
        input: { view: 'projects', includeWorkers: true },
        workersConfigPath: workersPath,
        env: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: '28000' },
      }),
      40_000,
    );
    assert.equal(
      resolveIpcTimeoutMs('case', true, undefined, {
        workersConfigPath: workersPath,
        env: { [DRIVER_PROBE_TIMEOUT_ENV_KEY]: '28000' },
      }),
      40_000,
    );

    // 调用方显式传入 ipcTimeouts 时始终按显式值执行（兼容短超时单测）
    assert.equal(
      resolveIpcTimeoutMs(
        'query',
        false,
        { defaultMs: 120 },
        {
          input: { view: 'projects', includeWorkers: true },
          workersConfigPath: workersPath,
          env: {},
        },
      ),
      120,
    );
    assert.equal(
      resolveIpcTimeoutMs(
        'dispatch',
        true,
        { writeMs: 250 },
        { workersConfigPath: workersPath, env: {} },
      ),
      250,
    );

    // B3：open_board 与默认带目录探活的 board_list 随探活超时放大；includeCatalog: false 保持 5000ms 快读；defaultMs 最优先
    assert.equal(
      resolveIpcTimeoutMs('open_board', false, undefined, {
        input: {},
        workersConfigPath: workersPath,
        env: {},
      }),
      40_000,
    );
    assert.equal(
      resolveIpcTimeoutMs('board_list', false, undefined, {
        workersConfigPath: workersPath,
        env: {},
      }),
      40_000,
    );
    assert.equal(
      resolveIpcTimeoutMs('board_list', false, undefined, {
        input: { scope: 'all' },
        workersConfigPath: workersPath,
        env: {},
      }),
      40_000,
    );
    assert.equal(
      resolveIpcTimeoutMs('board_list', false, undefined, {
        input: { includeCatalog: true },
        workersConfigPath: workersPath,
        env: {},
      }),
      40_000,
    );
    assert.equal(
      resolveIpcTimeoutMs('board_list', false, undefined, {
        input: { includeCatalog: false },
        workersConfigPath: workersPath,
        env: {},
      }),
      DEFAULT_IPC_READ_TIMEOUT_MS,
    );
    assert.equal(
      resolveIpcTimeoutMs(
        'open_board',
        false,
        { defaultMs: 180 },
        { input: {}, workersConfigPath: workersPath, env: {} },
      ),
      180,
    );
    assert.equal(
      resolveIpcTimeoutMs(
        'board_list',
        false,
        { defaultMs: 180 },
        { input: { includeCatalog: true }, workersConfigPath: workersPath, env: {} },
      ),
      180,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
