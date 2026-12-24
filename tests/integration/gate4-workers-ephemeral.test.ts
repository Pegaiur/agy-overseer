// tests/integration/gate4-workers-ephemeral.test.ts — Gate 4.2 & 4.3 离线集成测试：workers.json v2 热读、Codex ephemeral 三态、salon_blind seed/retry、离线 reconcile 与 Hermes memoryKey 互斥

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import {
  DriverRegistry,
  createCodexGptDriver,
  createFakeDriver,
  createHermesAcpDriver,
  type FakeRunScript,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX_SCRIPT = path.resolve(__dirname, '..', 'support', 'fake-codex-server.ts');

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

function makeFakeCodexSpawn(scenario: Record<string, unknown>, dir: string) {
  const file = path.join(dir, `codex-sc-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(scenario), 'utf8');
  return {
    execProbe: async () => ({ ok: true }),
    buildSpawnSpec: ({
      defaultArgs,
      env,
    }: {
      readonly defaultCommand: string;
      readonly defaultArgs: readonly string[];
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly mode: 'main' | 'readback';
    }) => ({
      command: process.execPath,
      args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
      env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: file },
    }),
  };
}

test('Gate 4.2：workers.json v2 异步单飞热读、局部坏项隔离、driverPriority 稳定排序、不可用 alternatives、冻结快照与同号重放', async () => {
  const dir = withTempDir('ovsr-g4-workers-');
  const repoDir = path.join(dir, 'repo');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter(
    createFakeDriver({
      id: 'agy-acp',
      capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
    }),
  );
  registry.registerAdapter(
    createFakeDriver({
      id: 'codex-gpt',
      capabilities: { stop: 'external', inlinePeer: false, resumeSession: true, supportsImages: false, supportsWorktree: true },
    }),
  );
  // hermes-acp 故意探测不可用，用于校验 UNSUPPORTED + alternatives 排序
  registry.registerAdapter(
    createHermesAcpDriver({
      resolveExe: () => null,
    }),
  );

  const workersLoader = new WorkersConfigLoader(workersPath);
  const engine = new CaseEngine({ instanceId: 'sc-g4-w', store, drivers: registry, signals, runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({ engine, store, drivers: registry, workersLoader });

  try {
    // 1. 缺失文件 -> 默认四槽 revision: 0
    const proj0 = (await service.handleCall({
      op: 'query',
      input: { view: 'projects', includeWorkers: true },
    })) as { workersRevision: number; workersSource: string; workersStatus: string; workers: Array<{ id: string }> };
    assert.equal(proj0.workersRevision, 0);
    assert.equal(proj0.workersSource, 'default');
    assert.equal(proj0.workersStatus, 'ok');
    assert.equal(proj0.workers.length, 4);

    // 2. 写入 v2 配置（含改绑槽位、坏槽局部隔离、坏预设跳过、禁用槽与自定义 driverPriority）
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: 3,
        driverPriority: ['codex-gpt', 'agy-acp', 'hermes-acp'],
        slots: {
          worker: { adapter: 'codex-gpt', effort: 'high' },
          'heavy-worker': { enabled: false },
          'agy-expert': { adapter: 'codex-gpt', inlinePeer: true },
        },
        presets: [
          { id: 'custom-hermes', adapter: 'hermes-acp', memoryScope: 'project' },
          { id: 'custom-agy', adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'high' },
          { id: 'bad-id', adapter: 'agy-acp' },
        ],
      }),
      'utf8',
    );

    const [hotA, hotB] = await Promise.all([workersLoader.loadHot(), workersLoader.loadHot()]);
    assert.strictEqual(hotA, hotB, '同轮并发热读应合并单飞返回同一快照');
    assert.equal(hotA.config.revision, 3);
    assert.equal(hotA.status, 'degraded');
    assert.ok(hotA.workerWarnings.some((w) => w.includes('agy-expert')));

    // projects(includeWorkers:true) 按 driverPriority 稳定排序
    const proj3 = (await service.handleCall({
      op: 'query',
      input: { view: 'projects', includeWorkers: true },
    })) as {
      workersRevision: number;
      workersSource: string;
      workersStatus: string;
      driverPriority: string[];
      workers: Array<{ id: string; adapter: string; available: boolean }>;
      workerWarnings?: string[];
    };
    assert.equal(proj3.workersRevision, 3);
    assert.equal(proj3.workersSource, 'file');
    assert.equal(proj3.workersStatus, 'degraded');
    assert.deepEqual(proj3.driverPriority, ['codex-gpt', 'agy-acp', 'hermes-acp']);
    assert.equal(proj3.workers[0]!.adapter, 'codex-gpt');
    assert.ok(proj3.workerWarnings && proj3.workerWarnings.length > 0);

    // 禁用槽位 -> INVALID_INPUT / worker_disabled
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: { requestId: 'req-w-dis', workerId: 'heavy-worker', brief: 'test', projectPath: repoDir },
        }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'worker_disabled',
    );

    // 缺失 custom-* -> INVALID_INPUT / worker_preset_missing
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: { requestId: 'req-w-miss', profile: 'custom-missing', brief: 'test', projectPath: repoDir },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'worker_preset_missing',
    );

    // 驱动不可用（custom-hermes）-> UNSUPPORTED + 按 driverPriority 稳定排序的可用 alternatives
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: { requestId: 'req-w-unavail', workerId: 'custom-hermes', brief: 'test', projectPath: repoDir },
        }),
      (err: unknown) => {
        if (!(err instanceof ContractError) || err.code !== ERROR_CODES.UNSUPPORTED) return false;
        const alts = err.details?.['alternatives'] as string[] | undefined;
        assert.ok(Array.isArray(alts) && alts.length > 0);
        assert.equal(alts[0], 'worker');
        assert.equal(alts.includes('heavy-worker'), false);
        assert.equal(alts.includes('custom-hermes'), false);
        return true;
      },
    );

    // 派发 worker（当前绑定 codex-gpt）并验证冻结执行快照 snapshotVersion:1
    const disp1 = (await service.handleCall({
      op: 'dispatch',
      input: { requestId: 'req-w-freeze', workerId: 'worker', brief: 'frozen test', projectPath: repoDir },
    })) as { caseId: string; runId: string; replayed: boolean };
    await waitUntil(() => store.queryCaseStatus(disp1.caseId)?.state === 'closed');
    const detail1 = store.queryRunDetail(disp1.runId, 'internal_gather')!;
    assert.equal(detail1.execution['snapshotVersion'], 1);
    assert.equal(detail1.execution['workerId'], 'worker');
    assert.equal(detail1.execution['adapter'], 'codex-gpt');
    assert.equal(detail1.execution['registryRevision'], 3);

    // 热改 workers.json 将 worker 改绑为 agy-acp（revision: 4），历史 Run 快照不漂移，且同号重放先恢复原 adapter 命中重放！
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: 4,
        slots: { worker: { adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'xhigh' } },
      }),
      'utf8',
    );

    const replay1 = (await service.handleCall({
      op: 'dispatch',
      input: { requestId: 'req-w-freeze', workerId: 'worker', brief: 'frozen test', projectPath: repoDir },
    })) as { runId: string; replayed: boolean };
    assert.equal(replay1.replayed, true);
    assert.equal(replay1.runId, disp1.runId);

    // 同号但改 model -> 必须报 REQUEST_CONFLICT
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: { requestId: 'req-w-freeze', workerId: 'worker', brief: 'frozen test', model: 'other', projectPath: repoDir },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    const detail1AfterHotEdit = store.queryRunDetail(disp1.runId, 'internal_gather')!;
    assert.equal(detail1AfterHotEdit.execution['adapter'], 'codex-gpt', '历史 Run 冻结快照绝不随热改漂移');
    assert.equal(detail1AfterHotEdit.execution['registryRevision'], 3);

    // 主动触发热读验证已实时加载 revision: 4，再写入损坏 JSON -> 回退上一有效快照（revision: 4）并附 workerWarnings
    const proj4 = (await service.handleCall({
      op: 'query',
      input: { view: 'projects', includeWorkers: true },
    })) as { workersRevision: number; workersStatus: string };
    assert.equal(proj4.workersRevision, 4);
    assert.equal(proj4.workersStatus, 'ok');

    fs.writeFileSync(workersPath, '{corrupt json', 'utf8');
    const fallbackProj = (await service.handleCall({
      op: 'query',
      input: { view: 'projects', includeWorkers: true },
    })) as { workersRevision: number; workersStatus: string; workerWarnings?: string[] };
    assert.equal(fallbackProj.workersRevision, 4);
    assert.equal(fallbackProj.workersStatus, 'fallback');
    assert.ok(fallbackProj.workerWarnings?.some((w) => w.includes('workers_config_invalid_json')));
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('Gate 4.3：Codex ephemeral 三态全链路、salon_blind 持久 seed vs 重试强制临时、真实离线 reconcile 与 Hermes memoryKey 互斥', async () => {
  const dir = withTempDir('ovsr-g4-eph-rec-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const counterPath = path.join(dir, 'reconcile-count.txt');

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const reconcileSpawn = makeFakeCodexSpawn(
    {
      counterPath,
      delayReadMs: 80,
      startThreadId: 'thr-rec-live',
      turnStartId: 'turn-rec-live',
      readTurns: [
        {
          id: 'turn-rec-live',
          status: 'completed',
          items: [{ id: 'it-1', type: 'agentMessage', phase: 'final_answer', text: 'RECONCILE_VERIFIED_TEXT' }],
        },
      ],
    },
    dir,
  );

  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter(createCodexGptDriver(reconcileSpawn));
  registry.registerAdapter(
    createFakeDriver({
      id: 'agy-acp',
      capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
    }),
  );

  // Hermes 可控挂起驱动以测试活跃 memoryKey 互斥 + 独立盲审强制 run 域不冲突
  const hermesControllers = new Map<string, { settle: (status?: 'completed' | 'failed') => void }>();
  const hermesScripted: FakeRunScript = { autoSettle: false };
  const hermesFake = createFakeDriver({
    id: 'hermes-acp',
    capabilities: {
      stop: 'protocol',
      inlinePeer: true,
      resumeSession: true,
      supportsWorktree: true,
      memoryIsolation: 'session_rules',
      defaultMemoryScope: 'case',
    },
    defaultScript: hermesScripted,
    onStart: (ctrl, ctx) => {
      hermesControllers.set(ctx.runId, {
        settle: (status = 'completed') =>
          ctrl.settle(
            status === 'failed'
              ? { status: 'failed', reason: 'blind_peer_failed', summary: 'peer failed' }
              : {
                  status: 'completed',
                  reportText: 'Hermes ok\n```ovsr-action\n{"action":"complete"}\n```',
                  endTurnReceived: true,
                },
          ),
      });
    },
  });
  registry.registerAdapter(hermesFake);

  const engine = new CaseEngine({ instanceId: 'sc-g4-3', store, drivers: registry, signals, runsDir: path.join(dir, 'runs') });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    reconcileOptions: { buildSpawnSpec: reconcileSpawn.buildSpawnSpec },
  });

  try {
    // 1. 非 Codex 单发显式传 ephemeral（含 false）-> INVALID_INPUT / driver_param_unsupported
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: { requestId: 'req-non-codex-eph', adapter: 'agy-acp', brief: 'bad', projectPath: repoDir, ephemeral: false },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'driver_param_unsupported',
    );

    // 2. 新建 Codex single 省略 ephemeral 与 threadId -> 固化 codexDefaultEphemeral:true 与 input.ephemeral:true，status 不返 threadId
    const ephSingle = (await service.handleCall({
      op: 'dispatch',
      input: { requestId: 'req-codex-def-eph', adapter: 'codex-gpt', brief: 'default eph', projectPath: repoDir },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryCaseStatus(ephSingle.caseId)?.state === 'closed');
    const ephCaseDetail = store.queryCaseDetail(ephSingle.caseId, { viewer: 'internal_gather' })!;
    assert.equal(ephCaseDetail.config['codexDefaultEphemeral'], true);
    const ephRunDetail = store.queryRunDetail(ephSingle.runId, 'internal_gather')!;
    assert.equal(ephRunDetail.input['ephemeral'], true);
    const ephStatus = (await service.handleCall({
      op: 'query',
      input: { view: 'status', runId: ephSingle.runId },
    })) as Record<string, unknown>;
    assert.equal(ephStatus['threadId'], undefined);

    // 3. 混合驱动 consult 显式 ephemeral:true 不误伤 agy-acp
    const hybrid = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-hybrid-consult',
        template: 'consult',
        brief: 'hybrid consult',
        projectPath: repoDir,
        independentReview: false,
        ephemeral: true,
        members: [
          { id: 'c1', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' },
          { id: 'c2', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    })) as { caseId: string };
    await waitUntil(() => store.queryCaseStatus(hybrid.caseId)?.state === 'waiting');

    // 4. 显式 ephemeral:false 的持久 Codex single -> status 返 threadId，离线 reconcile 并发单飞（counter===1）
    const persSingle = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-codex-pers-rec',
        adapter: 'codex-gpt',
        brief: 'persistent codex',
        projectPath: repoDir,
        ephemeral: false,
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryCaseStatus(persSingle.caseId)?.state === 'closed');
    const persStatus = (await service.handleCall({
      op: 'query',
      input: { view: 'status', runId: persSingle.runId },
    })) as { threadId?: string };
    assert.equal(persStatus.threadId, 'thr-rec-live');

    fs.writeFileSync(counterPath, '0', 'utf8');
    const [rec1, rec2] = (await Promise.all([
      service.handleCall({ op: 'query', input: { view: 'reconcile', runId: persSingle.runId } }),
      service.handleCall({ op: 'query', input: { view: 'reconcile', runId: persSingle.runId } }),
    ])) as Array<{ observedStatus: string; hasFinalReply: boolean; replyExcerpt: string }>;
    assert.equal(rec1.observedStatus, 'completed');
    assert.equal(rec1.hasFinalReply, true);
    assert.ok(rec1.replyExcerpt.includes('RECONCILE_VERIFIED_TEXT'));
    assert.equal(rec2.observedStatus, 'completed');
    assert.equal(Number(fs.readFileSync(counterPath, 'utf8').trim()), 1, '同 runId 并发 reconcile 必须单飞合并');

    // 5. 未公开盲审 Codex salon_blind：首轮持久 seed（ephemeral:false）+ 未齐卷前 reconcile 拒收 STALE_CONTROL/blind_review_pending
    const blindSalon = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-blind-salon-rec',
        template: 'salon',
        brief: 'blind salon seed vs retry',
        projectPath: repoDir,
        startMode: 'blind_parallel',
        maxRuns: 3,
        members: [
          { id: 'p1', role: 'peer', workerId: 'codex-gpt', adapter: 'codex-gpt' },
          { id: 'p2', role: 'peer', workerId: 'hermes-acp', adapter: 'hermes-acp' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryRunStatus(blindSalon.runIds[0]!, 'internal_gather')?.status === 'completed');
    const p1Detail = store.queryRunDetail(blindSalon.runIds[0]!, 'internal_gather')!;
    assert.equal(p1Detail.binding['ephemeral'], false, '正常 salon_blind 首轮应为持久 seed');
    await assert.rejects(
      () => service.handleCall({ op: 'query', input: { view: 'reconcile', runId: blindSalon.runIds[0]! } }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.STALE_CONTROL &&
        err.reason === 'blind_review_pending',
    );

    // 6. Hermes memoryKey 互斥（同 project 域 BUSY/memory_busy）+ 独立盲审强制 run 域不冲突
    const h1 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-hermes-proj-1',
        adapter: 'hermes-acp',
        memoryScope: 'project',
        brief: 'hermes proj 1',
        projectPath: repoDir,
      },
    })) as { caseId: string; runId: string };
    const h1Detail = store.queryRunDetail(h1.runId, 'internal_gather')!;
    assert.ok(h1Detail.memoryKey?.startsWith('hermes:project:'));

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-hermes-proj-2',
            adapter: 'hermes-acp',
            memoryScope: 'project',
            brief: 'hermes proj 2 conflict',
            projectPath: repoDir,
          },
        }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'memory_busy',
    );

    const hBlind = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-hermes-blind-run',
        template: 'consult',
        brief: 'blind hermes consult',
        projectPath: repoDir,
        independentReview: true,
        members: [{ id: 'hr1', role: 'advisor', workerId: 'hermes-acp', adapter: 'hermes-acp', memoryScope: 'project' }],
      },
    })) as { caseId: string; runIds: string[] };
    const hBlindDetail = store.queryRunDetail(hBlind.runIds[0]!, 'internal_gather')!;
    assert.ok(
      hBlindDetail.memoryKey?.startsWith('hermes:run:'),
      `独立盲审 Hermes 必须强制 run 域，实际为 ${String(hBlindDetail.memoryKey)}`,
    );

    // 等待三个挂起的 Hermes Run 全部进入 driver.start 后再按 runId 精确结算
    await waitUntil(
      () =>
        hermesControllers.has(blindSalon.runIds[1]!) &&
        hermesControllers.has(h1.runId) &&
        hermesControllers.has(hBlind.runIds[0]!),
    );
    hermesControllers.get(blindSalon.runIds[1]!)!.settle('failed');
    hermesControllers.get(h1.runId)!.settle('completed');
    hermesControllers.get(hBlind.runIds[0]!)!.settle('completed');
    await waitUntil(() => store.queryCaseStatus(h1.caseId)?.state === 'closed', 3_000).catch(() => {
      throw new Error(`h1 not closed: ${JSON.stringify(store.queryCaseStatus(h1.caseId))}`);
    });
    await waitUntil(() => store.queryCaseStatus(hBlind.caseId)?.state === 'waiting', 3_000).catch(() => {
      throw new Error(`hBlind not waiting: ${JSON.stringify(store.queryCaseStatus(hBlind.caseId))}`);
    });
    await waitUntil(() => store.queryCaseStatus(blindSalon.caseId)?.state === 'waiting', 3_000).catch(() => {
      throw new Error(`blindSalon not waiting: ${JSON.stringify(store.queryCaseStatus(blindSalon.caseId))}`);
    });

    // 显式触发 salon_blind 重试（resume next:'review'）-> Codex 强制 ephemeral:true
    const blindSt = store.queryCaseStatus(blindSalon.caseId)!;
    const retryRes = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-blind-salon-retry',
        caseId: blindSalon.caseId,
        expectedRevision: blindSt.revision,
        next: 'review',
        targetMembers: ['p1'],
        message: '显式重试盲写',
      },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryRunStatus(retryRes.runIds[0]!, 'internal_gather')?.status === 'completed');
    await waitUntil(() => store.queryCaseStatus(blindSalon.caseId)?.state === 'waiting');
    const retryRunDetail = store.queryRunDetail(retryRes.runIds[0]!, 'internal_gather')!;
    assert.equal(retryRunDetail.input['ephemeral'], true, 'salon_blind 显式重试必须强制临时（ephemeral:true）');
    assert.equal(retryRunDetail.binding['ephemeral'], true);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
