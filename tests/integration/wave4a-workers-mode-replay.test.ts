// tests/integration/wave4a-workers-mode-replay.test.ts — Wave 4A Sidecar 省略 mode 跨 workers.json 热改幂等重放与显式 mode 冲突集成回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type DriverStartContextPort,
} from '@ovsr/protocol';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { DriverRegistry, createFakeDriver } from '@ovsr/drivers';
import { CaseEngine, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';

function makeTempDir(prefix: string): string {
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

test('Sidecar 单发与多成员：省略 mode 跨 workers.json 热改幂等重放不冲突，改显式 mode 触发 REQUEST_CONFLICT，显式 mode 覆写快照与启动上下文', async () => {
  const dir = makeTempDir('ovsr-wave4a-mode-replay-');
  const workspaceDir = path.join(dir, 'repo');
  const workersPath = path.join(dir, 'workers.json');
  const dbPath = path.join(dir, 'state.sqlite');
  const runsDir = path.join(dir, 'runs');
  const sigDir = path.join(dir, 'signals');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const writeWorkers = (rev: number, workerMode: string): void => {
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: rev,
        slots: {
          worker: { adapter: 'agy-acp', model: 'gemini-helium', effort: 'high', mode: workerMode },
        },
      }),
      'utf8',
    );
  };
  writeWorkers(1, 'slot-write-v1');

  const seenContexts: DriverStartContextPort[] = [];
  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    onStart: (ctrl, ctx) => {
      seenContexts.push(ctx);
      ctrl.settle({ status: 'completed', reason: 'end_turn', reportText: 'ok', endTurnReceived: true });
    },
  });
  const drivers = new DriverRegistry({ enableProbeCache: false }).registerAdapter(fakeAgy);

  const store = await openStore(dbPath);
  const signals = createSignalsStore(sigDir);
  const engine = new CaseEngine({
    store,
    signals,
    drivers,
    instanceId: 'inst-wave4a-mode',
    runsDir,
  });
  const workersLoader = new WorkersConfigLoader(workersPath);
  const service = new SidecarService({
    engine,
    store,
    drivers,
    workersLoader,
    runsDir,
    probeWorkspaceFn: async (cwd) => ({
      cwd,
      checkoutRoot: workspaceDir,
      checkoutKey: `nongit:${workspaceDir}`,
      repoKey: `nongit:${workspaceDir}`,
      cwdRel: '.',
      gitState: 'non_git',
    }),
  });

  try {
    const single1 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-single-mode-1',
        projectPath: workspaceDir,
        workerId: 'worker',
        purpose: 'implement',
        brief: '实现测试模块',
      },
    })) as { caseId: string; runId: string; replayed?: boolean };
    await waitUntil(() => store.queryRunStatus(single1.runId)?.status === 'completed');
    assert.equal(seenContexts.find((c) => c.runId === single1.runId)?.mode, 'slot-write-v1');
    assert.equal(store.queryRunDetail(single1.runId, 'internal_gather')?.execution['mode'], 'slot-write-v1');

    writeWorkers(2, 'slot-write-v2');
    const replay1 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-single-mode-1',
        projectPath: workspaceDir,
        workerId: 'worker',
        purpose: 'implement',
        brief: '实现测试模块',
      },
    })) as { caseId: string; runId: string; replayed?: boolean };
    assert.equal(replay1.replayed, true);
    assert.equal(replay1.caseId, single1.caseId);

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-single-mode-1',
            projectPath: workspaceDir,
            workerId: 'worker',
            purpose: 'implement',
            mode: 'slot-write-v2',
            brief: '实现测试模块',
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    const single2 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-single-mode-2',
        projectPath: workspaceDir,
        workerId: 'worker',
        purpose: 'implement',
        mode: 'explicit-override',
        brief: '显式模式覆盖测试',
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryRunStatus(single2.runId)?.status === 'completed');
    assert.equal(seenContexts.find((c) => c.runId === single2.runId)?.mode, 'explicit-override');
    assert.equal(store.queryRunDetail(single2.runId, 'internal_gather')?.execution['mode'], 'explicit-override');

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-single-mode-2',
            projectPath: workspaceDir,
            workerId: 'worker',
            purpose: 'implement',
            mode: 'different-mode',
            brief: '显式模式覆盖测试',
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    const multi1 = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-multi-mode-1',
        template: 'consult',
        projectPath: workspaceDir,
        brief: '多成员模式热改幂等验证',
        members: [
          { id: 'm1', role: 'advisor', workerId: 'worker' },
          { id: 'm2', role: 'advisor', workerId: 'worker', mode: 'member-explicit' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => multi1.runIds.every((rid) => store.queryRunStatus(rid)?.status === 'completed'));
    const multiDetail = store.queryCaseDetail(multi1.caseId);
    const snaps = multiDetail?.config['memberExecutionSnapshots'] as Record<string, Record<string, unknown>>;
    assert.equal(snaps['m1']?.['mode'], 'slot-write-v2');
    assert.equal(snaps['m2']?.['mode'], 'member-explicit');

    writeWorkers(3, 'slot-write-v3');
    const multiReplay = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-multi-mode-1',
        template: 'consult',
        projectPath: workspaceDir,
        brief: '多成员模式热改幂等验证',
        members: [
          { id: 'm1', role: 'advisor', workerId: 'worker' },
          { id: 'm2', role: 'advisor', workerId: 'worker', mode: 'member-explicit' },
        ],
      },
    })) as { caseId: string; replayed?: boolean };
    assert.equal(multiReplay.replayed, true);
    assert.equal(multiReplay.caseId, multi1.caseId);

    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'start',
            requestId: 'req-multi-mode-1',
            template: 'consult',
            projectPath: workspaceDir,
            brief: '多成员模式热改幂等验证',
            members: [
              { id: 'm1', role: 'advisor', workerId: 'worker' },
              { id: 'm2', role: 'advisor', workerId: 'worker', mode: 'member-changed' },
            ],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
