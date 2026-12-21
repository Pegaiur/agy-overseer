// tests/unit/workers-config.test.mjs — v4 workers.json v1/v2 兼容归一化、ctl/workers 探测、sidecar 热读缓存与 doctor 诊断。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { IPC_MAJOR, OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import {
  ALLOWED_WORKERS_TOP_LEVEL_KEYS,
  ALLOWED_WORKERS_V1_TOP_LEVEL_KEYS,
  MAX_CUSTOM_PRESETS,
  WORKERS_FILENAME as SHARED_WORKERS_FILENAME,
  WORKERS_V2_SCHEMA_VERSION,
  buildEffectiveWorkerRegistry,
  hasWorkersV2Feature,
  makeExecutionSnapshot,
  parseExecutionSnapshot,
  parseWorkersConfig,
  projectPublicWorkersCatalog,
  slotAllowsLabelAndPurposeHint,
  slotAllowsNullModelEffort,
} from '../../src/shared/workers.mjs';
import {
  findConfigOption as neutralFindConfigOption,
  flattenOptionChoices as neutralFlattenOptionChoices,
} from '../../src/platform/acp-options.mjs';
import {
  findConfigOption as agyFindConfigOption,
  flattenOptionChoices as agyFlattenOptionChoices,
} from '../../src/platform/agy-exe.mjs';
import {
  WORKERS_FILENAME,
  buildWorkersAddMutation,
  buildWorkersPriorityMutation,
  buildWorkersProbeTargets,
  buildWorkersSetMutation,
  formatWorkersListPayload,
  parseWorkersMutationArgs,
  probeAcpWorkerConfig,
  probeGptWorkerConfig,
  probeHermesWorkerConfig,
  readExistingWorkersStrict,
  writeWorkersConfigAtomic,
} from '../../src/ctl/workers.mjs';
import { runDoctor } from '../../src/ctl/doctor.mjs';
import {
  createHermesProbeCache,
  createWorkersHotLoader,
  loadSidecarWorkersState,
} from '../../src/sidecar/workers.mjs';

function mkTmp(prefix = 'ovsr-workers-v4-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

test('1. parseWorkersConfig 默认接受 v1 与 schemaVersion: 2（内存归一化 v1→v2，不改写用户文件）', () => {
  const dir = mkTmp();
  try {
    const filePath = path.join(dir, WORKERS_FILENAME);
    const v1Doc = {
      schemaVersion: 1,
      revision: 4,
      slots: { worker: { model: 'gemini-4-carbon', effort: 'high' } },
      presets: [{ id: 'custom-opus', adapter: 'agy-acp', model: 'claude-opus-5-5', effort: 'xhigh' }],
    };
    const rawBefore = JSON.stringify(v1Doc, null, 2);
    fs.writeFileSync(filePath, rawBefore, 'utf8');

    const loaded = readExistingWorkersStrict(dir, filePath);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.config.schemaVersion, WORKERS_V2_SCHEMA_VERSION);
    assert.equal(loaded.config.revision, 4);
    assert.equal(loaded.config.presets[0].memoryScope, null);
    assert.equal(loaded.config.presets[0].inlinePeer, false);
    // 原磁盘文件内容绝不被自动改写
    assert.equal(fs.readFileSync(filePath, 'utf8'), rawBefore);

    const payload = formatWorkersListPayload(loaded, { codexAvailable: true, hermesAvailable: false });
    assert.equal(payload.schemaVersion, 2);
    assert.equal(payload.hermesAvailable, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. ctl/workers：新增 hermes-acp 预设、构建探测目标与缺失 CLI 诚实报不可用', async () => {
  const dir = mkTmp();
  try {
    const filePath = path.join(dir, WORKERS_FILENAME);
    const nextCfg = buildWorkersAddMutation(null, {
      id: 'custom-hermes',
      adapter: 'hermes-acp',
      label: 'Hermes 专家',
      memoryScope: 'case',
      inlinePeer: true,
    });
    assert.equal(nextCfg.schemaVersion, 2);
    assert.equal(nextCfg.presets[0].adapter, 'hermes-acp');
    assert.equal(nextCfg.presets[0].memoryScope, 'case');
    assert.equal(nextCfg.presets[0].inlinePeer, true);

    const written = await writeWorkersConfigAtomic(dir, filePath, nextCfg);
    assert.equal(written.registry.byId['custom-hermes'].adapter, 'hermes-acp');

    const targets = buildWorkersProbeTargets(written.registry.workers, { id: 'custom-hermes' });
    assert.deepEqual(targets, [{ id: 'custom-hermes', adapter: 'hermes-acp', model: null, effort: null }]);

    const missingRes = await probeHermesWorkerConfig({
      probeExe: async () => ({
        available: false,
        exe: null,
        reason: 'executable_not_found',
        warnings: ['hermes_not_installed'],
      }),
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.available, false);
    assert.equal(missingRes.reason, 'executable_not_found');
    assert.deepEqual(missingRes.warnings, ['hermes_not_installed']);

    const okRes = await probeHermesWorkerConfig({
      probeExe: async () => ({
        available: true,
        exe: 'C:\\tools\\hermes.exe',
        reason: null,
        warnings: [],
      }),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.available, true);

    // 显式拒绝非法 schemaVersion 与旧 { allowV2: false } 拒 v2
    assert.throws(() => parseWorkersConfig({ schemaVersion: 3, revision: 1 }));
    assert.throws(() => parseWorkersConfig({ schemaVersion: 2, revision: 1 }, { allowV2: false }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. sidecar/workers：局部坏预设隔离、v1/v2 热加载与 Hermes 60s/5s 按需探测缓存', async () => {
  const dir = mkTmp();
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3b. createHermesProbeCache 有界超时：单飞合并、超时诚实报错并缓存失败 TTL、不重复堆积挂起探测、支持 late settle 恢复与 invalidate 隔离', async () => {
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

test('4. ctl/doctor：探测 overseer-v4.sqlite、hermes 缺失披露、v4 健康与旧代 v3 识别', async () => {
  const dir = mkTmp();
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'overseer-v4.sqlite'), 'stub', 'utf8');
  fs.writeFileSync(
    path.join(dataDir, 'sidecar-ipc.json'),
    JSON.stringify({
      ipcMajor: IPC_MAJOR,
      features: ['workspace_v4', 'cases_v1'],
      version: OVERSEER_VERSION,
      instanceId: 'inst-v4',
      port: 49999,
    }),
    'utf8',
  );
  try {
    const resV4 = await runDoctor({
      dataDirOverride: dataDir,
      executorCheck: (name) => name === 'codex' || name === 'agy',
      fetchImpl: async () => new Response(JSON.stringify({
        ok: true,
        ipcMajor: IPC_MAJOR,
        features: ['workspace_v4', 'cases_v1'],
        version: OVERSEER_VERSION,
        instanceId: 'inst-v4',
        port: 49999,
        ready: true,
        draining: false,
        activeRuns: 1,
        activeCases: 2,
        waitingCases: 3,
        workersRevision: 0,
        workersStatus: 'ok',
        workerWarnings: [],
      }), { status: 200, headers: { 'x-overseer-version': OVERSEER_VERSION, 'x-overseer-instance-id': 'inst-v4' } }),
    });
    const dataCheck = resV4.checks.find((c) => c.id === 'data_dir');
    assert.equal(dataCheck.dbFile, 'overseer-v4.sqlite');
    assert.equal(dataCheck.v4DbExists, true);
    const execCheck = resV4.checks.find((c) => c.id === 'executors');
    assert.equal(execCheck.hermes, false);
    assert.equal(execCheck.hermesReason, 'executable_not_found');
    const l2V4 = resV4.checks.find((c) => c.id === 'sidecar_l2');
    assert.equal(l2V4.status, 'ok');
    assert.equal(l2V4.activeCases, 2);
    assert.equal(l2V4.waitingCases, 3);

    // 旧代 v3 描述与免 Bearer 健康探测兼容
    fs.writeFileSync(
      path.join(dataDir, 'sidecar-ipc.json'),
      JSON.stringify({
        ipcMajor: 3,
        features: ['workspace_v3'],
        version: OVERSEER_VERSION,
        instanceId: 'inst-v3',
        port: 49998,
      }),
      'utf8',
    );
    const resV3 = await runDoctor({
      dataDirOverride: dataDir,
      executorCheck: () => true,
      fetchImpl: async (_url, init) => {
        assert.equal(init?.headers?.Authorization, undefined, '旧代 v3 探测必须免 Bearer');
        return new Response(JSON.stringify({
          ok: true,
          ipcMajor: 3,
          features: ['workspace_v3'],
          version: OVERSEER_VERSION,
          instanceId: 'inst-v3',
          port: 49998,
          ready: true,
          draining: false,
          activeRuns: 0,
          activeSalons: 1,
          workersRevision: 0,
          workersStatus: 'ok',
          workerWarnings: [],
        }), { status: 200, headers: { 'x-overseer-version': OVERSEER_VERSION, 'x-overseer-instance-id': 'inst-v3' } });
      },
    });
    const l2V3 = resV3.checks.find((c) => c.id === 'sidecar_l2');
    assert.equal(l2V3.status, 'error');
    assert.equal(l2V3.code, 'SIDECAR_PROTOCOL');
    assert.equal(l2V3.legacy, true);
    assert.equal(l2V3.ipcMajor, 3);
    assert.equal(l2V3.activeSalons, 1);

    // 纯 Hermes / 改绑 Hermes 槽位：诚实按有效启用槽位实际 adapter 判定（不再误报 warn）
    fs.writeFileSync(
      path.join(dataDir, WORKERS_FILENAME),
      JSON.stringify({
        schemaVersion: 2,
        revision: 2,
        slots: {
          worker: { adapter: 'hermes-acp' },
          'heavy-worker': { adapter: 'hermes-acp' },
          'agy-expert': { adapter: 'hermes-acp' },
          'gpt-expert': { adapter: 'hermes-acp' },
        },
      }),
      'utf8',
    );
    const resPureHermes = await runDoctor({
      dataDirOverride: dataDir,
      executorCheck: (name) => name === 'hermes',
      fetchImpl: async () => new Response('offline', { status: 503 }),
    });
    const pureHermesExec = resPureHermes.checks.find((c) => c.id === 'executors');
    assert.equal(pureHermesExec.status, 'ok');
    assert.equal(pureHermesExec.hermes, true);
    assert.equal(pureHermesExec.next, undefined);

    const resMissingHermes = await runDoctor({
      dataDirOverride: dataDir,
      executorCheck: (name) => name === 'codex' || name === 'agy',
      fetchImpl: async () => new Response('offline', { status: 503 }),
    });
    const missingHermesExec = resMissingHermes.checks.find((c) => c.id === 'executors');
    assert.equal(missingHermesExec.status, 'warn');
    assert.match(missingHermesExec.next, /hermes-acp/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. 回归 Batch B #3/#5：默认内置 ACP 槽位 inlinePeer=true、覆盖 false/恢复默认、CLI v2 参数解析与 v1 升 v2 隐性 Bug 修复', async () => {
  // 5a) DEFAULT_WORKERS 合并语义
  const defReg = buildEffectiveWorkerRegistry(null);
  assert.equal(defReg.byId.worker.inlinePeer, true);
  assert.equal(defReg.byId['heavy-worker'].inlinePeer, true);
  assert.equal(defReg.byId['agy-expert'].inlinePeer, true);
  assert.equal(defReg.byId['gpt-expert'].inlinePeer, false);

  const overrideOffCfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    slots: { worker: { inlinePeer: false } },
    presets: [{ id: 'custom-default-off', adapter: 'agy-acp' }],
  });
  const overrideOffReg = buildEffectiveWorkerRegistry(overrideOffCfg);
  assert.equal(overrideOffReg.byId.worker.inlinePeer, false, '显式 false 可关闭内置槽位 inlinePeer');
  assert.equal(overrideOffReg.byId['heavy-worker'].inlinePeer, true);
  assert.equal(overrideOffReg.byId['custom-default-off'].inlinePeer, false, 'custom-* 预设默认 inlinePeer=false');

  // 5b) parseWorkersMutationArgs 支持 v2 参数与互斥/拒收校验
  assert.deepEqual(
    parseWorkersMutationArgs(['set', 'worker', '--no-inline-peer', '--memory-scope=case']),
    {
      subcommand: 'set',
      targetId: 'worker',
      adapter: undefined,
      model: undefined,
      effort: undefined,
      label: undefined,
      purposeHint: undefined,
      enabled: undefined,
      memoryScope: 'case',
      inlinePeer: false,
      reload: false,
    },
  );
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--model', 'gemini-4-carbon']).model, 'gemini-4-carbon');
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--adapter', 'hermes-acp']).adapter, 'hermes-acp');
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--clear-model']).model, null);
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--clear-effort']).effort, null);
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--clear-inline-peer']).inlinePeer, null);
  assert.equal(parseWorkersMutationArgs(['set', 'worker', '--clear-memory-scope']).memoryScope, null);
  assert.equal(parseWorkersMutationArgs(['set', 'gpt-expert', '--adapter', 'agy-acp', '--model', 'gemini-4-neon', '--effort', 'xhigh', '--label', 'AGY 复核']).adapter, 'agy-acp');
  assert.equal(parseWorkersMutationArgs(['set', 'gpt-expert', '--no-inline-peer']).inlinePeer, false);
  assert.equal(parseWorkersMutationArgs(['set', 'gpt-expert', '--memory-scope', 'run']).memoryScope, 'run');
  assert.equal(parseWorkersMutationArgs(['set', 'gpt-expert', '--inline-peer']).inlinePeer, true);
  assert.deepEqual(parseWorkersMutationArgs(['priority', 'hermes-acp,codex-gpt']), {
    subcommand: 'priority',
    driverPriority: ['hermes-acp', 'codex-gpt'],
    reload: false,
  });
  assert.deepEqual(parseWorkersMutationArgs(['priority', '--clear', '--reload']), {
    subcommand: 'priority',
    driverPriority: null,
    reload: true,
  });
  assert.equal(parseWorkersMutationArgs(['add', 'custom-min']).adapter, 'agy-acp');
  assert.equal(parseWorkersMutationArgs(['add', 'custom-h1', '--adapter=hermes-acp', '--memory-scope', 'project', '--inline-peer']).adapter, 'hermes-acp');
  assert.equal(parseWorkersMutationArgs(['add', 'custom-acp-off', '--no-inline-peer']).inlinePeer, false);

  for (const badArgs of [
    ['set', 'worker'],
    ['set', 'worker', '--adapter', 'bad-driver'],
    ['set', 'worker', '--inline-peer', '--no-inline-peer'],
    ['set', 'worker', '--inline-peer', '--clear-inline-peer'],
    ['set', 'worker', '--inline-peer', '--inline-peer'],
    ['set', 'worker', '--memory-scope', 'case', '--clear-memory-scope'],
    ['set', 'worker', '--memory-scope', 'case', '--memory-scope=run'],
    ['set', 'worker', '--memory-scope', 'global'],
    ['priority'],
    ['priority', '--clear', 'hermes-acp'],
    ['priority', 'hermes-acp,hermes-acp'],
    ['priority', 'hermes-acp,unknown'],
    ['priority', 'hermes-acp,'],
    ['add', 'custom-a', '--clear-model'],
    ['add', 'custom-a', '--clear-effort'],
    ['add', 'custom-a', '--clear-memory-scope'],
    ['add', 'custom-a', '--clear-inline-peer'],
    ['add', 'custom-a', '--adapter', 'agy-acp', '--adapter=hermes-acp'],
  ]) {
    assert.throws(
      () => parseWorkersMutationArgs(badArgs),
      (err) => err?.code === 'USAGE',
      `应抛 USAGE：${badArgs.join(' ')}`,
    );
  }

  // 槽位改绑与清除规则（agy-acp 槽位拒清 model/effort；hermes-acp/codex-gpt 槽位允许清除；gpt-expert 维持 codex-gpt 时仍拒 label/hint）
  assert.throws(
    () => buildWorkersSetMutation(null, { slot: 'worker', model: null }),
    (err) => err?.code === 'USAGE',
  );
  assert.throws(
    () => buildWorkersSetMutation(null, { slot: 'worker', effort: null }),
    (err) => err?.code === 'USAGE',
  );
  assert.throws(
    () => buildWorkersSetMutation(null, { slot: 'gpt-expert', label: 'x' }),
    (err) => err?.code === 'USAGE',
  );
  assert.throws(
    () => buildWorkersSetMutation(null, { slot: 'gpt-expert', purposeHint: 'implementation' }),
    (err) => err?.code === 'USAGE',
  );
  assert.throws(
    () => buildWorkersSetMutation(null, { slot: 'gpt-expert', adapter: 'agy-acp' }),
    (err) => err?.code === 'USAGE',
  );
  const wToHermes = buildWorkersSetMutation(v1BasePlaceholder(), { slot: 'worker', adapter: 'hermes-acp', model: 'deepseek-flash', effort: 'high' });
  assert.equal(wToHermes.slots.worker.adapter, 'hermes-acp');
  assert.equal(wToHermes.slots.worker.model, 'deepseek-flash');
  const wHermesCleared = buildWorkersSetMutation(wToHermes, { slot: 'worker', model: null, effort: null });
  assert.equal(Object.hasOwn(wHermesCleared.slots.worker, 'model'), false);
  assert.equal(Object.hasOwn(wHermesCleared.slots.worker, 'effort'), false);
  const wHermesToGpt = buildWorkersSetMutation(wToHermes, { slot: 'worker', adapter: 'codex-gpt' });
  assert.equal(wHermesToGpt.slots.worker.adapter, 'codex-gpt');
  assert.equal(Object.hasOwn(wHermesToGpt.slots.worker, 'model'), false, '切换驱动应丢弃未显式传入的旧 model');
  assert.equal(Object.hasOwn(wHermesToGpt.slots.worker, 'effort'), false, '切换驱动应丢弃未显式传入的旧 effort');
  assert.equal(buildEffectiveWorkerRegistry(wHermesToGpt).byId.worker.inlinePeer, false);
  const gptToAgy = buildWorkersSetMutation(null, { slot: 'gpt-expert', adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'xhigh', label: 'AGY 复核' });
  assert.equal(gptToAgy.slots['gpt-expert'].adapter, 'agy-acp');
  assert.equal(gptToAgy.slots['gpt-expert'].label, 'AGY 复核');

  // 回归 B2：带 label/purposeHint 的 gpt-expert 切回 codex-gpt（或 adapter: null）须自动清理遗留字段且不报错
  const gptToAgyFull = buildWorkersSetMutation(null, {
    slot: 'gpt-expert',
    adapter: 'agy-acp',
    model: 'gemini-4-neon',
    effort: 'xhigh',
    label: 'AGY 复核专家',
    purposeHint: 'independent_review',
  });
  const gptBackToCodex = buildWorkersSetMutation(gptToAgyFull, { slot: 'gpt-expert', adapter: 'codex-gpt' });
  assert.equal(gptBackToCodex.slots['gpt-expert'].adapter, 'codex-gpt');
  assert.equal(Object.hasOwn(gptBackToCodex.slots['gpt-expert'], 'label'), false);
  assert.equal(Object.hasOwn(gptBackToCodex.slots['gpt-expert'], 'purposeHint'), false);
  assert.equal(Object.hasOwn(gptBackToCodex.slots['gpt-expert'], 'model'), false);
  assert.equal(Object.hasOwn(gptBackToCodex.slots['gpt-expert'], 'effort'), false);
  const gptBackByNull = buildWorkersSetMutation(gptToAgyFull, { slot: 'gpt-expert', adapter: null });
  assert.equal(Object.hasOwn(gptBackByNull.slots, 'gpt-expert'), false, 'adapter: null 清空全部遗留字段后应移除空槽位');
  assert.throws(
    () => buildWorkersSetMutation(gptToAgyFull, { slot: 'gpt-expert', adapter: 'codex-gpt', label: '违规' }),
    (err) => err?.code === 'USAGE',
  );

  const withPrio = buildWorkersPriorityMutation(gptToAgy, ['hermes-acp', 'codex-gpt']);
  assert.deepEqual(withPrio.driverPriority, ['hermes-acp', 'codex-gpt']);
  assert.equal(withPrio.slots['gpt-expert'].adapter, 'agy-acp', '更新 priority 不得丢失已有 slots');
  const prioCleared = buildWorkersPriorityMutation(withPrio, null);
  assert.equal(Object.hasOwn(prioCleared, 'driverPriority'), false);

  // buildWorkersProbeTargets 按生效 adapter 路由（不再硬编码 gpt-expert → codex-gpt）
  const reboundReg = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 2,
      driverPriority: ['hermes-acp'],
      slots: {
        worker: { adapter: 'hermes-acp' },
        'heavy-worker': { adapter: 'codex-gpt' },
        'gpt-expert': { adapter: 'agy-acp', model: 'gemini-4-carbon', effort: 'high' },
      },
    }),
  );
  assert.deepEqual(buildWorkersProbeTargets(reboundReg.workers, { id: 'worker' }), [{ id: 'worker', adapter: 'hermes-acp', model: null, effort: null }]);
  assert.deepEqual(buildWorkersProbeTargets(reboundReg.workers, { id: 'heavy-worker' }), [{ id: 'heavy-worker', adapter: 'codex-gpt', model: null, effort: null }]);
  assert.deepEqual(buildWorkersProbeTargets(reboundReg.workers, { id: 'gpt-expert' }), [{ id: 'gpt-expert', adapter: 'agy-acp', model: 'gemini-4-carbon', effort: 'high' }]);
  const listOut = formatWorkersListPayload({ exists: true, registry: reboundReg }, { hermesAvailable: false });
  assert.deepEqual(listOut.driverPriority, ['hermes-acp', 'agy-acp', 'codex-gpt']);
  assert.equal(listOut.workers[0].id, 'worker');

  function v1BasePlaceholder() {
    return { schemaVersion: 1, revision: 1, slots: { worker: { model: 'gemini-4-carbon', effort: 'high' } }, presets: [] };
  }

  // 5c) v1 配置上执行 set worker --no-inline-peer / 单设 model / add --no-inline-peer 必须正确升 v2
  const v1Base = {
    schemaVersion: 1,
    revision: 3,
    slots: { worker: { model: 'gemini-4-carbon', effort: 'high' } },
    presets: [],
  };
  const v1TurnOff = buildWorkersSetMutation(v1Base, { slot: 'worker', inlinePeer: false });
  assert.equal(v1TurnOff.schemaVersion, WORKERS_V2_SCHEMA_VERSION);
  assert.equal(v1TurnOff.slots.worker.inlinePeer, false);
  assert.equal(buildEffectiveWorkerRegistry(v1TurnOff).byId.worker.inlinePeer, false);

  const v1ClearInline = buildWorkersSetMutation(v1TurnOff, { slot: 'worker', inlinePeer: null });
  assert.equal(Object.hasOwn(v1ClearInline.slots.worker, 'inlinePeer'), false);
  assert.equal(buildEffectiveWorkerRegistry(v1ClearInline).byId.worker.inlinePeer, true, '删除键应恢复默认 true');

  const v1Mem = buildWorkersSetMutation(v1Base, { slot: 'worker', memoryScope: 'project' });
  assert.equal(v1Mem.slots.worker.memoryScope, 'project');
  const v1MemCleared = buildWorkersSetMutation(v1Mem, { slot: 'worker', memoryScope: null });
  assert.equal(Object.hasOwn(v1MemCleared.slots.worker, 'memoryScope'), false);

  const v1SingleModel = buildWorkersSetMutation(null, { slot: 'worker', model: 'gemini-4-carbon' });
  assert.equal(v1SingleModel.schemaVersion, WORKERS_V2_SCHEMA_VERSION);
  assert.equal(v1SingleModel.slots.worker.model, 'gemini-4-carbon');

  // gpt-expert 传 inlinePeer: true 由 validateMemoryScopeAndInlinePeer 诚实拒收
  assert.throws(
    () => buildWorkersSetMutation(null, { slot: 'gpt-expert', inlinePeer: true }),
    (err) => err?.code === 'USAGE' && err.message.includes('codex-gpt'),
  );

  const v1AddOff = buildWorkersAddMutation(v1Base, {
    id: 'custom-off',
    model: 'gemini-4-carbon',
    effort: 'high',
    inlinePeer: false,
  });
  assert.equal(v1AddOff.schemaVersion, WORKERS_V2_SCHEMA_VERSION);
  assert.equal(v1AddOff.presets[0].inlinePeer, false);
});

test('6. 回归 H6-a：probeHermesWorkerConfig handshake:true 执行零提示词 ACP 握手、唯一后缀匹配与停稳清理', async () => {
  const cwd = mkTmp('ovsr-hermes-probe-cwd-');
  try {
    const methods = [];
    let seenEnv = null;
    let rmCalled = false;
    const fakeSpawn = (_exe, args, opts) => {
      assert.ok(args.includes('acp'));
      seenEnv = opts.env;
      const child = new EventEmitter();
      child.pid = 43210;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      let currentModel = 'gemini:gemini-3.1-pro-preview';
      const makeOpts = () => [
        {
          id: 'model',
          currentValue: currentModel,
          options: [
            { value: 'deepseek:deepseek-flash' },
            { value: 'gemini:gemini-3.1-pro-preview' },
          ],
        },
        {
          id: 'reasoning_effort',
          currentValue: 'high',
          options: [{ value: 'medium' }, { value: 'high' }],
        },
        {
          id: 'edit_approval_policy',
          currentValue: 'ask',
          options: [{ value: 'ask' }, { value: 'workspace_session' }],
        },
      ];
      const send = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);
      const finish = () => {
        if (child.exitCode !== null) return;
        child.exitCode = 0;
        child.stdout.end();
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      };
      child.kill = () => { finish(); return true; };
      let buf = '';
      child.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          methods.push(msg.method);
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/new') {
            assert.equal(msg.params.cwd, cwd);
            assert.deepEqual(msg.params.mcpServers, []);
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'hp-1', configOptions: makeOpts() } });
          } else if (msg.method === 'session/set_config_option') {
            assert.equal(msg.params.value, 'deepseek:deepseek-flash');
            currentModel = msg.params.value;
            send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: makeOpts() } });
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        }
      });
      child.stdin.on('end', finish);
      return child;
    };

    const res = await probeHermesWorkerConfig({
      handshake: true,
      model: 'deepseek-flash',
      cwd,
      env: {
        USERPROFILE: 'C:\\Users\\real',
        LOCALAPPDATA: 'C:\\Users\\real\\AppData\\Local',
        HERMES_HOME: 'C:\\Users\\real\\.hermes',
        ANTIGRAVITY_CSRF_TOKEN: 'secret',
      },
      probeExe: async () => ({ available: true, exe: 'C:\\tools\\hermes.exe', reason: null, warnings: [] }),
      spawnFn: fakeSpawn,
      rmSyncFn: () => { rmCalled = true; },
    });

    assert.equal(res.ok, true);
    assert.equal(res.available, true);
    assert.equal(res.cleanupOk, true);
    assert.equal(rmCalled, false, '不得误删用户 cwd');
    assert.equal(methods.includes('session/prompt'), false, '严禁发送 session/prompt');
    assert.deepEqual(methods, ['initialize', 'session/new', 'session/set_config_option', 'session/close']);
    assert.equal(seenEnv.AGY_OVERSEER_WORKER_ROLE, 'hermes');
    assert.equal(seenEnv.HERMES_IGNORE_RULES, '1');
    assert.equal(seenEnv.HERMES_ACCEPT_HOOKS, '1');
    assert.equal(seenEnv.HERMES_HOME, 'C:\\Users\\real\\.hermes');
    assert.equal(seenEnv.LOCALAPPDATA, 'C:\\Users\\real\\AppData\\Local');
    assert.equal(seenEnv.ANTIGRAVITY_CSRF_TOKEN, undefined);
    assert.deepEqual(res.observed, { model: 'deepseek:deepseek-flash', effort: 'high', mode: 'ask' });
    assert.deepEqual(res.availableModels, ['deepseek:deepseek-flash', 'gemini:gemini-3.1-pro-preview']);
    assert.equal(res.configOptions.length, 3);
    assert.deepEqual(res.warnings, []);
    assert.deepEqual(res.mismatches, []);
    assert.equal(fs.existsSync(cwd), true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('7. sidecar/workers：坏 slots.adapter 与坏 driverPriority 局部隔离，不连坐其他槽位与预设', () => {
  const dir = mkTmp('ovsr-workers-partial-');
  try {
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
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('8. Batch 4 收拢契约：中立 acp-options、单向依赖、三层单一真相源、快照表驱动边界与 AGY 探针共享骨架', async () => {
  // 8a) 中立 acp-options 与 agy-exe 再导出为同一引用
  assert.equal(neutralFindConfigOption, agyFindConfigOption);
  assert.equal(neutralFlattenOptionChoices, agyFlattenOptionChoices);
  assert.equal(WORKERS_FILENAME, SHARED_WORKERS_FILENAME);
  assert.equal(MAX_CUSTOM_PRESETS, 16);
  assert.deepEqual(ALLOWED_WORKERS_V1_TOP_LEVEL_KEYS, ['schemaVersion', 'revision', 'slots', 'presets']);
  assert.deepEqual(ALLOWED_WORKERS_TOP_LEVEL_KEYS, ['schemaVersion', 'revision', 'driverPriority', 'slots', 'presets']);
  assert.equal(slotAllowsLabelAndPurposeHint('gpt-expert', 'codex-gpt'), false);
  assert.equal(slotAllowsLabelAndPurposeHint('gpt-expert', 'agy-acp'), true);
  assert.equal(slotAllowsNullModelEffort('agy-acp'), false);
  assert.equal(slotAllowsNullModelEffort('codex-gpt'), true);
  assert.equal(slotAllowsNullModelEffort('hermes-acp'), true);
  assert.equal(hasWorkersV2Feature({ slots: { worker: { model: 'gemini-4-carbon', effort: 'high' } }, presets: [] }), false);
  assert.equal(hasWorkersV2Feature({ slots: { worker: { model: 'gemini-4-carbon' } }, presets: [] }), true);
  assert.equal(hasWorkersV2Feature({ slots: { 'gpt-expert': { model: 'gpt-5' } }, presets: [] }), false);
  assert.equal(hasWorkersV2Feature({ slots: { 'gpt-expert': { model: null, effort: null } }, presets: [] }), true);
  assert.equal(hasWorkersV2Feature({ slots: {}, presets: [{ id: 'custom-a', adapter: 'hermes-acp', model: 'm1', effort: 'high' }] }), true);
  assert.equal(hasWorkersV2Feature({ driverPriority: ['hermes-acp'], slots: {}, presets: [] }), true);
  assert.doesNotThrow(() => parseWorkersConfig({ schemaVersion: 1, revision: 1, slots: { 'gpt-expert': { model: 'gpt-5' } } }, { allowV2: false }));
  assert.throws(() => parseWorkersConfig({ schemaVersion: 1, revision: 1, slots: { 'gpt-expert': { model: null, effort: null } } }, { allowV2: false }));
  assert.doesNotThrow(() => parseWorkersConfig({ schemaVersion: 2, revision: 1, slots: { 'gpt-expert': { model: null, effort: null } } }, { allowV2: true }));

  // 8b) 单向依赖边界（hermes-acp / ctl/workers* 不导入 agy-exe 的选项辅助，ctl 不依赖 adapters，无手写 taskkill.exe 副本）
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const hermesSrc = fs.readFileSync(path.join(repoRoot, 'src/adapters/hermes-acp.mjs'), 'utf8');
  assert.equal(hermesSrc.includes('agy-exe.mjs'), false);
  assert.equal(hermesSrc.includes('acp-options.mjs'), true);
  for (const ctlFile of ['workers.mjs', 'workers-cli.mjs', 'workers-probe.mjs']) {
    const src = fs.readFileSync(path.join(repoRoot, 'src/ctl', ctlFile), 'utf8');
    assert.equal(/['"]\.\.\/adapters\//.test(src), false, `src/ctl/${ctlFile} 不得依赖 adapters`);
    assert.equal(src.includes('defaultTaskkillTree'), false, `src/ctl/${ctlFile} 不得保留手写 taskkill 副本`);
  }
  const probeSrc = fs.readFileSync(path.join(repoRoot, 'src/ctl/workers-probe.mjs'), 'utf8');
  assert.equal(probeSrc.includes("from '../platform/acp-options.mjs'"), true);
  assert.equal(probeSrc.includes("from '../platform/process-tree.mjs'"), true);
  assert.equal(probeSrc.includes('taskkill.exe'), false);

  // 8c) 表驱动快照边界：历史 'gpt' 仅允许 null model/thoughtLevel；历史 'helium-high' 仍可读；agy-acp 槽位拒 null
  assert.equal(
    parseExecutionSnapshot({
      snapshotVersion: 1,
      workerId: 'gpt',
      label: 'GPT',
      registryRevision: 0,
      adapter: 'codex-gpt',
      role: 'gpt',
      model: 'gpt-5',
      thoughtLevel: null,
    }),
    null,
  );
  assert.ok(
    parseExecutionSnapshot({
      snapshotVersion: 1,
      workerId: 'gpt',
      label: 'GPT',
      registryRevision: 0,
      adapter: 'codex-gpt',
      role: 'gpt',
      model: null,
      thoughtLevel: null,
    }),
  );
  assert.ok(
    parseExecutionSnapshot({
      snapshotVersion: 1,
      workerId: 'helium-high',
      label: 'Helium High',
      registryRevision: 0,
      adapter: 'agy-acp',
      role: 'acp',
      model: 'gemini-helium',
      thoughtLevel: 'high',
    }),
  );
  assert.throws(() => makeExecutionSnapshot({ id: 'worker', label: 'W', adapter: 'agy-acp', model: null, effort: 'high' }));
  const hDefaultSnap = makeExecutionSnapshot({ id: 'custom-h-def', label: 'H', adapter: 'hermes-acp', model: null, effort: null });
  assert.equal(hDefaultSnap.memoryScope, 'case');
  assert.equal(hDefaultSnap.inlinePeer, false);

  // 8d) ctl/workers add 统一经 shared/workers.mjs 校验（非字符串 id / 大小写重名 / 超上限均抛 USAGE）
  assert.throws(() => buildWorkersAddMutation(null, { id: 123 }), (err) => err?.code === 'USAGE');
  const withDup = buildWorkersAddMutation(null, { id: 'custom-dup', model: 'gemini-4-carbon', effort: 'high' });
  assert.throws(
    () => buildWorkersAddMutation(withDup, { id: 'custom-DUP', model: 'gemini-4-carbon', effort: 'high' }),
    (err) => err?.code === 'USAGE',
  );
  let fullCfg = null;
  for (let i = 0; i < MAX_CUSTOM_PRESETS; i += 1) {
    fullCfg = buildWorkersAddMutation(fullCfg, { id: `custom-p${i}`, model: 'gemini-4-carbon', effort: 'high' });
  }
  assert.throws(
    () => buildWorkersAddMutation(fullCfg, { id: 'custom-overflow', model: 'gemini-4-carbon', effort: 'high' }),
    (err) => err?.code === 'USAGE',
  );

  // 8e) sidecar/workers 复用共享白名单与 MAX_CUSTOM_PRESETS：未知顶层键告警且超 16 条预设截断
  const sidecarDir = mkTmp('ovsr-workers-cap-');
  try {
    const presets = Array.from({ length: MAX_CUSTOM_PRESETS + 2 }, (_, i) => ({
      id: `custom-s${i}`,
      adapter: 'agy-acp',
      model: 'gemini-4-carbon',
      effort: 'high',
    }));
    fs.writeFileSync(
      path.join(sidecarDir, WORKERS_FILENAME),
      JSON.stringify({ schemaVersion: 2, revision: 1, extraTopKey: true, presets }),
      'utf8',
    );
    const loaded = loadSidecarWorkersState({ dataDir: sidecarDir });
    assert.equal(loaded.workers.filter((w) => w.kind === 'preset').length, MAX_CUSTOM_PRESETS);
    assert.ok(loaded.warnings.some((w) => w.includes('extraTopKey')));
    assert.ok(loaded.warnings.some((w) => w.includes(String(MAX_CUSTOM_PRESETS))));
  } finally {
    fs.rmSync(sidecarDir, { recursive: true, force: true });
  }

  // 8f) probeAcpWorkerConfig 共享骨架：差异披露 + 临时目录清理 + taskkillFn 注入失败诚实报 cleanupOk:false
  let cleanedDir = null;
  const agyDiffRes = await probeAcpWorkerConfig({
    model: 'gemini-4-carbon',
    effort: 'high',
    mode: 'auto',
    agyExe: 'C:\\tools\\agy.exe',
    rmSyncFn: (dir) => { cleanedDir = dir; fs.rmSync(dir, { recursive: true, force: true }); },
    spawnFn: () => {
      const child = new EventEmitter();
      child.pid = 54321;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      const send = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`);
      const finish = () => {
        if (child.exitCode !== null) return;
        child.exitCode = 0;
        child.stdout.end();
        child.emit('exit', 0, null);
      };
      child.kill = () => { finish(); return true; };
      let buf = '';
      child.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          } else if (msg.method === 'session/new') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'ap-1',
                configOptions: [
                  { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
                  { id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }] },
                  { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] },
                ],
              },
            });
          } else if (msg.method === 'session/set_config_option') {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                configOptions: [
                  { id: 'model', currentValue: 'gemini-helium', options: [{ value: 'gemini-helium' }] },
                  { id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }] },
                  { id: 'mode', currentValue: 'auto', options: [{ value: 'auto' }] },
                ],
              },
            });
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        }
      });
      child.stdin.on('end', finish);
      return child;
    },
  });
  assert.equal(agyDiffRes.ok, true);
  assert.equal(agyDiffRes.cleanupOk, true);
  assert.ok(cleanedDir && !fs.existsSync(cleanedDir));
  assert.deepEqual(agyDiffRes.mismatches, [
    { id: 'model', requested: 'gemini-4-carbon', observed: 'gemini-helium', reason: 'value_unsupported' },
  ]);

  let taskkillCalled = 0;
  const agyKillFailRes = await probeAcpWorkerConfig({
    model: 'gemini-4-carbon',
    effort: 'high',
    mode: 'auto',
    agyExe: 'C:\\tools\\agy.exe',
    platform: 'win32',
    exitWaitMs: 30,
    taskkillFn: (pid) => {
      taskkillCalled += 1;
      assert.equal(pid, 54322);
      return { ok: false, status: 1 };
    },
    spawnFn: () => {
      const child = new EventEmitter();
      child.pid = 54322;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = () => {
        if (child.exitCode !== null) return true;
        child.exitCode = 1;
        child.emit('exit', 1, null);
        return true;
      };
      let buf = '';
      child.stdin.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
          } else if (msg.method === 'session/new') {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ap-2', configOptions: [] } })}\n`);
          }
        }
      });
      return child;
    },
  });
  assert.equal(taskkillCalled, 1);
  assert.equal(agyKillFailRes.probeOk, true);
  assert.equal(agyKillFailRes.cleanupOk, false);
  assert.equal(agyKillFailRes.ok, false);

  // Windows 下 terminateProcessTree 返回 128/notFound（根先退但子孙未证实清理）也必须报 cleanupOk:false；exit 0 才报 true
  const runWinTerminateCase = async (tkErr, expectedCleanupOk) => {
    let execCalled = 0;
    let activeChild = null;
    const res = await probeAcpWorkerConfig({
      model: 'gemini-4-carbon',
      effort: 'high',
      mode: 'auto',
      agyExe: 'C:\\tools\\agy.exe',
      platform: 'win32',
      exitWaitMs: 30,
      rmSyncFn: (dir) => fs.rmSync(dir, { recursive: true, force: true }),
      execFileFn: (file, args, _opts, cb) => {
        execCalled += 1;
        assert.equal(file, 'taskkill.exe');
        assert.deepEqual(args, ['/PID', '54323', '/T', '/F']);
        // 模拟 taskkill 抵达期间根进程已退出
        activeChild.exitCode = 1;
        activeChild.emit('exit', 1, null);
        cb(tkErr);
      },
      spawnFn: () => {
        const child = new EventEmitter();
        activeChild = child;
        child.pid = 54323;
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => true;
        let buf = '';
        child.stdin.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const lines = buf.split('\n');
          buf = lines.pop();
          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.method === 'initialize') {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
            } else if (msg.method === 'session/new') {
              child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ap-3', configOptions: [] } })}\n`);
            }
          }
        });
        return child;
      },
    });
    assert.equal(execCalled, 1);
    assert.equal(res.probeOk, true);
    assert.equal(res.cleanupOk, expectedCleanupOk);
    assert.equal(res.ok, expectedCleanupOk);
  };
  await runWinTerminateCase(Object.assign(new Error('ERROR: The process was not found.'), { code: 128 }), false);
  await runWinTerminateCase(null, true);

  // 8g) probeGptWorkerConfig 经 ctl/workers 门面再导出仍可用
  const gptMissing = await probeGptWorkerConfig({ codexExe: null });
  assert.equal(gptMissing.ok, false);
  assert.equal(gptMissing.code, 'CODEX_UNAVAILABLE');
});
