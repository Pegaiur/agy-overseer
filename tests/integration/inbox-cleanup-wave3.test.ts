// tests/integration/inbox-cleanup-wave3.test.ts — Wave 3 集成回归：成员能力失配诊断、候选资格交集过滤与探活缓存复用

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  buildMcpErrorResultBranch,
  parseWorkersConfig,
  type DriverProbeOptionsPort,
  type DriverProbeResult,
  type DriverRegistryPort,
  type DriverRunHandlePort,
  type DriverStartContextPort,
  type DriverStaticCapabilities,
  type PartialDriverCapabilities,
} from '@ovsr/protocol';
import { createSignalsStore, realpathSafe } from '@ovsr/platform';
import { DriverRegistry, STATIC_DRIVER_CAPABILITIES } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import {
  CaseEngine,
  SidecarService,
  WorkersConfigLoader,
  computeAvailableWorkerAlternatives,
} from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

interface ProbeRecorder {
  readonly counts: Record<string, number>;
  readonly timeouts: Record<string, Array<number | undefined>>;
  readonly startedAdapters: string[];
}

function createProbeTrackedAdapter(params: {
  readonly id: 'agy-acp' | 'codex-gpt' | 'hermes-acp';
  readonly recorder: ProbeRecorder;
  readonly available?: boolean;
  readonly reason?: string | null;
  readonly probeCaps?: PartialDriverCapabilities;
  readonly onStart?: (ctx: DriverStartContextPort) => void;
}) {
  const { id, recorder, available = true, reason = null, probeCaps, onStart } = params;
  const staticCaps = STATIC_DRIVER_CAPABILITIES[id];
  return {
    id,
    label: `Tracked ${id}`,
    transport: (id === 'codex-gpt' ? 'stdio' : 'acp') as 'stdio' | 'acp',
    implemented: true as const,
    capabilities: staticCaps,
    async probe(opts?: DriverProbeOptionsPort) {
      recorder.counts[id] = (recorder.counts[id] ?? 0) + 1;
      (recorder.timeouts[id] ??= []).push(opts?.timeoutMs);
      return {
        id,
        available,
        reason: available ? null : (reason ?? 'probe_unavailable'),
        warnings: [],
        ...(probeCaps ? { capabilities: { ...staticCaps, ...probeCaps } } : {}),
      };
    },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      recorder.startedAdapters.push(id);
      onStart?.(ctx);
      return {
        runId: ctx.runId,
        capabilities: staticCaps,
        endTurnReceived: true,
        async stop() {
          return null;
        },
        async wait() {
          return { status: 'completed', reportText: 'ok', endTurnReceived: true };
        },
      };
    },
  };
}

function makeRecorder(): ProbeRecorder {
  return { counts: {}, timeouts: {}, startedAdapters: [] };
}

function createFixtureWorkersJson(dir: string, extra: Record<string, unknown> = {}): string {
  const file = path.join(dir, 'workers.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      schemaVersion: 2,
      revision: 2,
      driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
      presets: [{ id: 'custom-hermes', adapter: 'hermes-acp', inlinePeer: true }],
      ...extra,
    }),
    'utf8',
  );
  return file;
}

test('Wave 3.1：多成员 consult(m1=agy-expert, m2=gpt-expert + imagePaths) 混排按能力投递、不支持席诚实披露且全不支持仍拒收', async () => {
  const dir = makeTempDir('ovsr-w3-s1-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const imgPath = path.join(repoDir, 'ui.png');
  fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const workersPath = createFixtureWorkersJson(dir, { probeTimeoutMs: 4321 });

  const recorder = makeRecorder();
  const seen = new Map<string, DriverStartContextPort>();
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(createProbeTrackedAdapter({ id: 'agy-acp', recorder, onStart: (c) => seen.set(c.memberId, c) }))
    .registerAdapter(createProbeTrackedAdapter({ id: 'codex-gpt', recorder, onStart: (c) => seen.set(c.memberId, c) }))
    .registerAdapter(createProbeTrackedAdapter({ id: 'hermes-acp', recorder }));
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w3-1',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(workersPath),
  });

  try {
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-w3-s1-explicit-id',
        template: 'consult',
        brief: 'inspect screenshot',
        projectPath: repoDir,
        imagePaths: [imgPath],
        members: [
          { id: 'm1', role: 'advisor', workerId: 'agy-expert' },
          { id: 'm2', role: 'advisor', workerId: 'gpt-expert' },
        ],
      },
    })) as { accepted: boolean; caseId: string };

    assert.equal(started.accepted, true);
    for (let i = 0; i < 60 && store.queryCaseStatus(started.caseId)?.state === 'running'; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(recorder.counts['hermes-acp'] ?? 0, 0, '静态不支持图片的 hermes-acp 不得被探活');
    assert.equal(recorder.timeouts['agy-acp']?.[0], 4321);
    assert.equal(recorder.timeouts['codex-gpt']?.[0], 4321);
    assert.equal(seen.get('m1')?.images?.length, 1, '支持席 m1 必须正常附带图片');
    assert.equal(seen.get('m2')?.images, undefined, '不支持席 m2 必须剥离 images');
    assert.equal(seen.get('m2')?.imagePaths, undefined, '不支持席 m2 必须剥离 imagePaths');
    assert.ok(seen.get('m2')?.rawPrompt?.includes('[未附图片附件说明]'), '不支持席 m2 必须注入诚实说明');
    assert.ok(seen.get('m2')?.rawPrompt?.includes('ui.png'));

    // 全员不支持图片时仍 Fail-Closed 报 UNSUPPORTED 并附仅支持图片的 alternatives
    let caught: ContractError | null = null;
    try {
      await service.handleCall({
        op: 'case',
        input: {
          action: 'start',
          requestId: 'req-w3-s1-all-unsupported',
          template: 'consult',
          brief: 'all unsupported',
          projectPath: repoDir,
          imagePaths: [imgPath],
          members: [{ role: 'advisor', workerId: 'gpt-expert' }],
        },
      });
    } catch (err) {
      assert.ok(err instanceof ContractError);
      caught = err;
    }
    assert.ok(caught, '全员不支持图片应抛出 ContractError');
    assert.equal(caught.code, ERROR_CODES.UNSUPPORTED);
    assert.equal(caught.reason, 'capability_unsupported');
    assert.deepEqual(caught.details?.['alternatives'], ['worker', 'heavy-worker', 'agy-expert']);
    const mcpBranch = buildMcpErrorResultBranch({
      code: caught.code,
      message: caught.message,
      next: 'retry',
      reason: caught.reason,
      alternatives: caught.details?.['alternatives'] as readonly string[] | undefined,
    });
    assert.deepEqual(Object.keys(mcpBranch).sort(), ['alternatives', 'code', 'message', 'next', 'reason']);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3.2：实探能力收窄（agy-acp supportsImages:false）时槽位与非槽位路径的 alternatives 与 candidates 均剔除 agy-acp', async () => {
  const dir = makeTempDir('ovsr-w3-s2-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const imgPath = path.join(repoDir, 'shot.png');
  fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const workersPath = createFixtureWorkersJson(dir, { probeTimeoutMs: 3200 });

  const recorder = makeRecorder();
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(
      createProbeTrackedAdapter({
        id: 'agy-acp',
        recorder,
        probeCaps: { supportsImages: false },
      }),
    )
    .registerAdapter(createProbeTrackedAdapter({ id: 'codex-gpt', recorder }))
    .registerAdapter(createProbeTrackedAdapter({ id: 'hermes-acp', recorder }));
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w3-2',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(workersPath),
  });

  try {
    // 1. 槽位路径：gpt-expert + imagePaths -> alternatives 为空数组，hermes-acp 零探测
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w3-s2-slot',
            workerId: 'gpt-expert',
            brief: 'slot narrowed',
            projectPath: repoDir,
            imagePaths: [imgPath],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.UNSUPPORTED);
        assert.equal(
          err.message,
          'Worker gpt-expert（驱动 codex-gpt）不满足能力要求（缺失：supportsImages）',
        );
        assert.deepEqual(err.details?.['alternatives'], []);
        return true;
      },
    );
    assert.equal(recorder.counts['agy-acp'], 1);
    assert.equal(recorder.counts['hermes-acp'] ?? 0, 0);

    // 2. 单发直传 adapter: 'codex-gpt' + imagePaths -> alternatives 与 candidates 均剔除 agy-acp（空候选）
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w3-s2-direct-single',
            adapter: 'codex-gpt',
            brief: 'direct single narrowed',
            projectPath: repoDir,
            imagePaths: [imgPath],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.UNSUPPORTED);
        assert.equal(err.details?.['alternatives'], undefined);
        assert.equal(err.details?.['candidates'], undefined);
        return true;
      },
    );
    assert.equal(recorder.counts['agy-acp'], 2, '单发直传路径内 agy-acp 仅按需探活 1 次并供 alternatives 与 candidates 共用');
    assert.equal(recorder.counts['hermes-acp'] ?? 0, 0);

    // 3. 多成员直传 adapter: 'codex-gpt' + imagePaths -> alternatives 与 candidates 均剔除 agy-acp
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-w3-s2-direct-multi',
            template: 'consult',
            brief: 'direct multi narrowed',
            projectPath: repoDir,
            imagePaths: [imgPath],
            members: [{ id: 'c1', role: 'advisor', adapter: 'codex-gpt', workerId: 'codex-gpt' }],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.UNSUPPORTED);
        assert.equal(err.details?.['alternatives'], undefined);
        assert.equal(err.details?.['candidates'], undefined);
        return true;
      },
    );
    assert.equal(recorder.counts['agy-acp'], 3);
    assert.equal(recorder.counts['hermes-acp'] ?? 0, 0);
    assert.equal(store.listCases({ limit: 50 }).items.length, 0);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3.3：部分 probeCache 与部分 legacy knownProbes 仍会按需补探静态达标候选驱动并回写缓存', async () => {
  const cfg = parseWorkersConfig({
    schemaVersion: 2,
    revision: 1,
    probeTimeoutMs: 2500,
    presets: [{ id: 'custom-hermes', adapter: 'hermes-acp' }],
  });

  const recorder = makeRecorder();
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(createProbeTrackedAdapter({ id: 'agy-acp', recorder }))
    .registerAdapter(createProbeTrackedAdapter({ id: 'codex-gpt', recorder }))
    .registerAdapter(createProbeTrackedAdapter({ id: 'hermes-acp', recorder }));

  const codexProbe: DriverProbeResult = {
    id: 'codex-gpt',
    available: false,
    reason: 'executable_not_found',
    warnings: [],
    capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
  };

  // A. 部分 probeCache（仅含失败目标驱动 codex-gpt）+ requiredCapabilities:{ supportsImages:true }
  const partialCache = new Map<string, DriverProbeResult | undefined>([['codex-gpt', codexProbe]]);
  const altsA = await computeAvailableWorkerAlternatives(cfg, 'gpt-expert', registry, {
    requiredCapabilities: { supportsImages: true },
    probeCache: partialCache,
  });
  assert.deepEqual(altsA, ['worker', 'heavy-worker', 'agy-expert']);
  assert.equal(recorder.counts['agy-acp'], 1, '未命中缓存的 agy-acp 必须被按需补探');
  assert.equal(recorder.counts['hermes-acp'] ?? 0, 0, '静态不满足 supportsImages 的 hermes-acp 不得被探活');
  assert.equal(partialCache.has('agy-acp'), true, '补探结果必须回写原始 probeCache');
  assert.deepEqual(recorder.timeouts['agy-acp'], [2500]);

  // B. 再次调用复用已回写的 probeCache -> agy-acp 计数保持 1
  const altsA2 = await computeAvailableWorkerAlternatives(cfg, 'gpt-expert', registry, {
    requiredCapabilities: { supportsImages: true },
    probeCache: partialCache,
  });
  assert.deepEqual(altsA2, ['worker', 'heavy-worker', 'agy-expert']);
  assert.equal(recorder.counts['agy-acp'], 1);

  // C. 旧 4 参直传部分 knownProbes（仅含 codex-gpt）-> 仍会补探 agy-acp 与 hermes-acp（无能力限制时）
  const recorderLegacy = makeRecorder();
  const registryLegacy = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(createProbeTrackedAdapter({ id: 'agy-acp', recorder: recorderLegacy }))
    .registerAdapter(createProbeTrackedAdapter({ id: 'codex-gpt', recorder: recorderLegacy }))
    .registerAdapter(createProbeTrackedAdapter({ id: 'hermes-acp', recorder: recorderLegacy }));
  const altsLegacy = await computeAvailableWorkerAlternatives(cfg, 'gpt-expert', registryLegacy, {
    'codex-gpt': codexProbe,
  });
  assert.deepEqual(altsLegacy, ['worker', 'heavy-worker', 'agy-expert', 'custom-hermes']);
  assert.equal(recorderLegacy.counts['agy-acp'], 1);
  assert.equal(recorderLegacy.counts['hermes-acp'], 1);
  assert.equal(recorderLegacy.counts['codex-gpt'] ?? 0, 0, '已提供的 codex-gpt 探活无需重探');
});

test('Wave 3.4：同适配器两成员不同需求共享原始探活缓存但不误用 ok 布尔结果', async () => {
  const dir = makeTempDir('ovsr-w3-s4-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const workersPath = createFixtureWorkersJson(dir, { probeTimeoutMs: 3456 });

  const recorder = makeRecorder();
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(createProbeTrackedAdapter({ id: 'agy-acp', recorder }))
    .registerAdapter(
      createProbeTrackedAdapter({
        id: 'codex-gpt',
        recorder,
        probeCaps: { resumeSession: false },
      }),
    )
    .registerAdapter(createProbeTrackedAdapter({ id: 'hermes-acp', recorder }));

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w3-4',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(workersPath),
  });

  try {
    // 1. 槽位路径：m1(gpt-expert 无 resumeSession) 通过，m2(gpt-expert 有 resumeSessionId) 复用原始探活但判定失配
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-w3-s4-slot',
            template: 'consult',
            brief: 'shared adapter different cap requirements',
            projectPath: repoDir,
            members: [
              { id: 'm1', role: 'advisor', workerId: 'gpt-expert' },
              { id: 'm2', role: 'advisor', workerId: 'gpt-expert', resumeSessionId: 'sess-prev-1' },
            ],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.UNSUPPORTED);
        assert.equal(
          err.message,
          '成员 m2 的 Worker gpt-expert（驱动 codex-gpt）不满足能力要求（缺失：resumeSession）',
        );
        assert.deepEqual(err.details?.['alternatives'], [
          'worker',
          'heavy-worker',
          'agy-expert',
          'custom-hermes',
        ]);
        return true;
      },
    );
    assert.equal(recorder.counts['codex-gpt'], 1, '同适配器两成员必须共享原始探活缓存，严禁重复探活');
    assert.equal(store.listCases({ limit: 50 }).items.length, 0);

    // 2. 直传 adapter 路径：m1 无 resumeSession、m2 有 resumeSessionId -> 同样复用缓存并精确报失配
    const recorder2 = makeRecorder();
    const registry2 = new DriverRegistry({ enableProbeCache: false })
      .registerAdapter(createProbeTrackedAdapter({ id: 'agy-acp', recorder: recorder2 }))
      .registerAdapter(
        createProbeTrackedAdapter({
          id: 'codex-gpt',
          recorder: recorder2,
          probeCaps: { resumeSession: false },
        }),
      )
      .registerAdapter(createProbeTrackedAdapter({ id: 'hermes-acp', recorder: recorder2 }));
    const service2 = new SidecarService({
      engine,
      store,
      drivers: registry2,
      workersLoader: new WorkersConfigLoader(workersPath),
    });

    await assert.rejects(
      () =>
        service2.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-w3-s4-direct',
            template: 'consult',
            brief: 'direct shared adapter different cap requirements',
            projectPath: repoDir,
            members: [
              { id: 'd1', role: 'advisor', adapter: 'codex-gpt', workerId: 'codex-gpt' },
              {
                id: 'd2',
                role: 'advisor',
                adapter: 'codex-gpt',
                workerId: 'codex-gpt',
                resumeSessionId: 'sess-prev-2',
              },
            ],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.UNSUPPORTED);
        assert.ok(err.message.includes('成员 d2 驱动 codex-gpt'));
        assert.ok(err.message.includes('resumeSession'));
        assert.deepEqual(err.details?.['candidates'], ['agy-acp', 'hermes-acp']);
        assert.deepEqual(err.details?.['alternatives'], [
          'worker',
          'heavy-worker',
          'agy-expert',
          'custom-hermes',
        ]);
        return true;
      },
    );
    assert.equal(recorder2.counts['codex-gpt'], 1);
    assert.deepEqual(recorder2.timeouts['codex-gpt'], [3456]);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3.5：单发（隐式 gpt-expert / 直传 adapter）与多成员非槽位（未注册 / 探活不可用 / 无 resolver 回退）全路径交集过滤与 probeTimeoutMs 透传', async () => {
  const dir = makeTempDir('ovsr-w3-s5-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const imgPath = path.join(repoDir, 'pic.png');
  fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const workersPath = createFixtureWorkersJson(dir, { probeTimeoutMs: 5678 });

  const recorder = makeRecorder();
  // 故意不注册 hermes-acp 适配器，且 codex-gpt 探活不可用
  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(createProbeTrackedAdapter({ id: 'agy-acp', recorder }))
    .registerAdapter(
      createProbeTrackedAdapter({
        id: 'codex-gpt',
        recorder,
        available: false,
        reason: 'codex_cli_missing',
      }),
    );

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w3-5',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(workersPath),
  });

  try {
    // 1. 单发隐式 gpt-expert（purpose: 'review'）+ imagePaths -> 驱动不可用分流文案且按 supportsImages 过滤 alternatives
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w3-s5-implicit-gpt',
            purpose: 'review',
            brief: 'implicit gpt review with image',
            projectPath: repoDir,
            imagePaths: [imgPath],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.UNSUPPORTED);
        assert.equal(
          err.message,
          'Worker gpt-expert（驱动 codex-gpt）当前不可用：codex_cli_missing',
        );
        assert.deepEqual(err.details?.['alternatives'], ['worker', 'heavy-worker', 'agy-expert']);
        return true;
      },
    );
    assert.deepEqual(recorder.timeouts['codex-gpt'], [5678]);
    assert.deepEqual(recorder.timeouts['agy-acp'], [5678]);

    // 2. 单发直传未注册 adapter: 'hermes-acp' + imagePaths -> 提前构造 requiredCapabilities，candidates 与 alternatives 均只含 agy-acp
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w3-s5-unreg-single',
            adapter: 'hermes-acp',
            brief: 'unregistered single with image',
            projectPath: repoDir,
            imagePaths: [imgPath],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.DRIVER_UNAVAILABLE);
        assert.deepEqual(err.details?.['candidates'], ['agy-acp']);
        assert.deepEqual(err.details?.['alternatives'], ['worker', 'heavy-worker', 'agy-expert']);
        return true;
      },
    );

    // 3. 多成员直传未注册 adapter: 'hermes-acp' 与探活不可用 adapter: 'codex-gpt' + imagePaths
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-w3-s5-unreg-multi',
            template: 'consult',
            brief: 'unregistered multi with image',
            projectPath: repoDir,
            imagePaths: [imgPath],
            members: [{ id: 'u1', role: 'advisor', adapter: 'hermes-acp', workerId: 'hermes-acp' }],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.DRIVER_UNAVAILABLE);
        assert.ok(err.message.includes('成员 u1 驱动 hermes-acp'));
        assert.deepEqual(err.details?.['candidates'], ['agy-acp']);
        assert.deepEqual(err.details?.['alternatives'], ['worker', 'heavy-worker', 'agy-expert']);
        return true;
      },
    );

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-w3-s5-unavail-multi',
            template: 'consult',
            brief: 'probe unavailable multi with image',
            projectPath: repoDir,
            imagePaths: [imgPath],
            members: [{ id: 'p2', role: 'advisor', adapter: 'codex-gpt', workerId: 'codex-gpt' }],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.DRIVER_UNAVAILABLE);
        assert.ok(err.message.includes('成员 p2 驱动 codex-gpt'));
        assert.deepEqual(err.details?.['candidates'], ['agy-acp']);
        assert.deepEqual(err.details?.['alternatives'], ['worker', 'heavy-worker', 'agy-expert']);
        return true;
      },
    );

    // 4. 无 resolveEffectiveCapabilities 的最小 DriverRegistryPort 回退：静态×实探交集过滤 + probeTimeoutMs 透传
    const seenMinTimeouts: Record<string, Array<number | undefined>> = {};
    const minimalDrivers: DriverRegistryPort = {
      hasAdapter: (id) => id === 'agy-acp' || id === 'codex-gpt',
      getAdapter() {
        throw new Error('should not start');
      },
      async probe(id, opts): Promise<DriverProbeResult> {
        (seenMinTimeouts[id] ??= []).push(opts?.timeoutMs);
        const base: DriverStaticCapabilities =
          id === 'agy-acp'
            ? { ...STATIC_DRIVER_CAPABILITIES['agy-acp'], supportsImages: false }
            : STATIC_DRIVER_CAPABILITIES['codex-gpt'];
        return {
          id,
          available: id === 'agy-acp',
          reason: id === 'agy-acp' ? null : 'cli_absent',
          warnings: [],
          capabilities: base,
        };
      },
      async disposeAll() {},
    };
    const minService = new SidecarService({
      engine,
      store,
      drivers: minimalDrivers,
      workersLoader: new WorkersConfigLoader(workersPath),
    });

    await assert.rejects(
      () =>
        minService.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w3-s5-min-fallback',
            adapter: 'codex-gpt',
            brief: 'no resolver fallback with image',
            projectPath: repoDir,
            imagePaths: [imgPath],
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ContractError);
        assert.equal(err.code, ERROR_CODES.DRIVER_UNAVAILABLE);
        // agy-acp 实探 supportsImages:false 被回退交集剔除，因此无可用替代槽位
        assert.equal(err.details?.['alternatives'], undefined);
        return true;
      },
    );
    assert.deepEqual(seenMinTimeouts['codex-gpt'], [5678]);
    assert.deepEqual(seenMinTimeouts['agy-acp'], [5678]);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3.6：禁用槽位与缺失 custom-* 预设即使携带 imagePaths 且驱动未注册，仍优先报 worker_disabled / worker_preset_missing', async () => {
  const dir = makeTempDir('ovsr-w3-s6-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const imgPath = path.join(repoDir, 'pic.png');
  fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const workersPath = createFixtureWorkersJson(dir, {
    slots: { 'gpt-expert': { enabled: false } },
  });

  const recorder = makeRecorder();
  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(
    createProbeTrackedAdapter({ id: 'agy-acp', recorder }),
  );
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const engine = new CaseEngine({
    instanceId: 'sc-w3-6',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    workersLoader: new WorkersConfigLoader(workersPath),
  });

  try {
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-w3-s6-disabled',
            template: 'consult',
            brief: 'disabled slot priority',
            projectPath: repoDir,
            imagePaths: [imgPath],
            members: [{ id: 'm1', role: 'advisor', workerId: 'gpt-expert' }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'worker_disabled',
    );

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-w3-s6-missing',
            template: 'consult',
            brief: 'missing custom preset priority',
            projectPath: repoDir,
            imagePaths: [imgPath],
            members: [{ id: 'm1', role: 'advisor', workerId: 'custom-absent' }],
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'worker_preset_missing',
    );

    assert.equal(recorder.counts['agy-acp'] ?? 0, 0, '槽位禁用/缺失优先报错，不得触发多余驱动探活');
    assert.equal(store.listCases({ limit: 50 }).items.length, 0);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
