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
        profile: 'worker',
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
        profile: 'worker',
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
            profile: 'worker',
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
        profile: 'worker',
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
            profile: 'worker',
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
        action: 'open',
        requestId: 'req-multi-mode-1',
        projectPath: workspaceDir,
        brief: '多成员模式热改幂等验证',
        members: [
          { id: 'm1', role: 'advisor', profile: 'worker' },
          { id: 'm2', role: 'advisor', profile: 'worker', mode: 'member-explicit' },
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
        action: 'open',
        requestId: 'req-multi-mode-1',
        projectPath: workspaceDir,
        brief: '多成员模式热改幂等验证',
        members: [
          { id: 'm1', role: 'advisor', profile: 'worker' },
          { id: 'm2', role: 'advisor', profile: 'worker', mode: 'member-explicit' },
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
            action: 'open',
            requestId: 'req-multi-mode-1',
            projectPath: workspaceDir,
            brief: '多成员模式热改幂等验证',
            members: [
              { id: 'm1', role: 'advisor', profile: 'worker' },
              { id: 'm2', role: 'advisor', profile: 'worker', mode: 'member-changed' },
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

test('Wave 3：mode 三态（省略/null/字符串）全链路热改重放与冲突、旧快照 execution_json.mode===null 绝不回溯重解及多成员 startMultiMemberCaseTx 三态重放', async () => {
  const dir = makeTempDir('ovsr-w3-mode-null-replay-');
  const workspaceDir = path.join(dir, 'repo');
  const workersPath = path.join(dir, 'workers.json');
  const dbPath = path.join(dir, 'state.sqlite');
  const runsDir = path.join(dir, 'runs');
  const sigDir = path.join(dir, 'signals');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const writeWorkers = (rev: number, workerMode: string | null): void => {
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
  writeWorkers(1, null);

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
    instanceId: 'inst-w3-mode-replay',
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
    // 1. 槽位 mode:null + 省略请求 -> 新版持久化 members_json.mode===null & input_json.mode===null，热改后省略重放通过，显式 null/'accept-edits' 报 CONFLICT
    const wNullSlot = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w3-slot-null',
        projectPath: workspaceDir,
        profile: 'worker',
        purpose: 'consult',
        keep: true,
        brief: '槽位默认 null',
      },
    })) as { caseId: string; workerId: string; runId: string };
    await waitUntil(() => store.queryRunStatus(wNullSlot.runId)?.status === 'completed');
    assert.strictEqual(seenContexts.find((c) => c.runId === wNullSlot.runId)?.mode, null);
    assert.strictEqual(store.queryRunDetail(wNullSlot.runId, 'internal_gather')?.execution['mode'], null);
    assert.strictEqual(store.queryRunDetail(wNullSlot.runId, 'internal_gather')?.input['mode'], null);
    assert.strictEqual(store.queryCaseDetail(wNullSlot.caseId)?.members[0]?.['mode'], null);

    writeWorkers(2, 'accept-edits');
    const replayNullSlot = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w3-slot-null',
        projectPath: workspaceDir,
        profile: 'worker',
        purpose: 'consult',
        keep: true,
        brief: '槽位默认 null',
      },
    })) as { replayed?: boolean };
    assert.equal(replayNullSlot.replayed, true);

    for (const badMode of [null, 'accept-edits'] as const) {
      await assert.rejects(
        () =>
          service.handleCall({
            op: 'dispatch',
            input: {
              requestId: 'req-w3-slot-null',
              projectPath: workspaceDir,
              profile: 'worker',
              purpose: 'consult',
              keep: true,
              mode: badMode,
              brief: '槽位默认 null',
            },
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
      );
    }

    // 2. 槽位 mode:'accept-edits' + 显式 mode:null -> 显式 null 覆盖生效并精确校验重放
    const wExplicitNull = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w3-explicit-null',
        projectPath: workspaceDir,
        profile: 'worker',
        purpose: 'consult',
        keep: true,
        mode: null,
        brief: '显式 null 覆盖',
      },
    })) as { workerId: string; runId: string };
    await waitUntil(() => store.queryRunStatus(wExplicitNull.runId)?.status === 'completed');
    assert.strictEqual(seenContexts.find((c) => c.runId === wExplicitNull.runId)?.mode, null);

    const contNull = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w3-cont-null',
        workerId: wExplicitNull.workerId,
        mode: null,
        brief: '续问显式 null',
      },
    })) as { runId: string };
    await waitUntil(() => store.queryRunStatus(contNull.runId)?.status === 'completed');
    assert.strictEqual(seenContexts.find((c) => c.runId === contNull.runId)?.mode, null);

    const contNullReplay = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w3-cont-null',
        workerId: wExplicitNull.workerId,
        mode: null,
        brief: '续问显式 null',
      },
    })) as { replayed?: boolean };
    assert.equal(contNullReplay.replayed, true);
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w3-cont-null',
            workerId: wExplicitNull.workerId,
            brief: '续问显式 null',
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    // 3. 模拟升级前旧快照：execution_json.mode === null 且 memberExecutionSnapshots.m1.mode === null，但 members_json / runs.input_json / canonicalIntent 均无 mode 键
    const legacyRun = store.createWorkerDispatch({
      requestId: 'req-w3-legacy-pre',
      instanceId: 'inst-w3-mode-replay',
      projectId: 'proj-legacy',
      projectRoot: workspaceDir,
      frozenCwd: workspaceDir,
      workspace: {
        cwd: workspaceDir,
        checkoutRoot: workspaceDir,
        checkoutKey: `nongit:${workspaceDir}`,
        repoKey: `nongit:${workspaceDir}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      title: 'legacy worker',
      brief: '旧快照兼容验证',
      profile: 'worker',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: true,
      executionSnapshot: { snapshotVersion: 1, workerId: 'worker', adapter: 'agy-acp', mode: null },
      callerOverrides: {},
    });
    store.markStarted({ runId: legacyRun.runId, instanceId: 'inst-w3-mode-replay' });
    store.commitRunSettlementAndAdvance({
      runId: legacyRun.runId,
      instanceId: 'inst-w3-mode-replay',
      status: 'completed',
      reason: 'end_turn',
    });

    const legacyReplay = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w3-legacy-pre',
        projectPath: workspaceDir,
        profile: 'worker',
        purpose: 'consult',
        keep: true,
        brief: '旧快照兼容验证',
      },
    })) as { replayed?: boolean };
    assert.equal(legacyReplay.replayed, true);
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w3-legacy-pre',
            projectPath: workspaceDir,
            profile: 'worker',
            purpose: 'consult',
            keep: true,
            mode: null,
            brief: '旧快照兼容验证',
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    const legacyCont = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w3-legacy-cont',
        workerId: legacyRun.workerId,
        brief: '旧快照续问不回溯重解',
      },
    })) as { runId: string };
    await waitUntil(() => store.queryRunStatus(legacyCont.runId)?.status === 'completed');
    assert.strictEqual(
      seenContexts.find((c) => c.runId === legacyCont.runId)?.mode,
      undefined,
      '升级前旧快照 execution_json.mode===null 续问时严禁回溯重解为 null',
    );

    // 4. 多成员 V6 room(open) 省略/null/字符串热改重放与冲突 + startMultiMemberCaseTx (case-plan.ts + writes-case-multi.ts) 三态区分
    writeWorkers(3, null);
    const roomOpen = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w3-room-tri',
        projectPath: workspaceDir,
        brief: '多成员三态重放',
        members: [
          { id: 'm1', role: 'advisor', profile: 'worker' },
          { id: 'm2', role: 'advisor', profile: 'worker', mode: null },
          { id: 'm3', role: 'advisor', profile: 'worker', mode: 'auto' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => roomOpen.runIds.every((rid) => store.queryRunStatus(rid)?.status === 'completed'));
    const roomDetail = store.queryCaseDetail(roomOpen.caseId);
    assert.strictEqual(roomDetail?.members.find((m) => m['id'] === 'm1')?.['mode'], null);
    assert.strictEqual(roomDetail?.members.find((m) => m['id'] === 'm2')?.['mode'], null);
    assert.strictEqual(roomDetail?.members.find((m) => m['id'] === 'm3')?.['mode'], 'auto');

    writeWorkers(4, 'accept-edits');
    const roomReplay = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w3-room-tri',
        projectPath: workspaceDir,
        brief: '多成员三态重放',
        members: [
          { id: 'm1', role: 'advisor', profile: 'worker' },
          { id: 'm2', role: 'advisor', profile: 'worker', mode: null },
          { id: 'm3', role: 'advisor', profile: 'worker', mode: 'auto' },
        ],
      },
    })) as { replayed?: boolean };
    assert.equal(roomReplay.replayed, true);
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'case',
          input: {
            action: 'open',
            requestId: 'req-w3-room-tri',
            projectPath: workspaceDir,
            brief: '多成员三态重放',
            members: [
              { id: 'm1', role: 'advisor', profile: 'worker', mode: null },
              { id: 'm2', role: 'advisor', profile: 'worker', mode: null },
              { id: 'm3', role: 'advisor', profile: 'worker', mode: 'auto' },
            ],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    const multiStore1 = store.startMultiMemberCase({
      requestId: 'req-w3-multi-store-tri',
      instanceId: 'inst-w3-mode-replay',
      projectId: 'proj-multi',
      projectRoot: workspaceDir,
      frozenCwd: workspaceDir,
      workspace: {
        cwd: workspaceDir,
        checkoutRoot: workspaceDir,
        checkoutKey: `nongit:${workspaceDir}`,
        repoKey: `nongit:${workspaceDir}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      planInput: {
        template: 'consult',
        brief: 'case-plan 三态意图',
        members: [
          { id: 'm1', profile: 'agy-acp', mode: null },
          { id: 'm2', profile: 'agy-acp' },
        ],
      },
    });
    const multiStoreCase = store.queryCaseDetail(multiStore1.caseId)!;
    const multiStoreSnaps = multiStoreCase.config['memberExecutionSnapshots'] as Record<
      string,
      Record<string, unknown>
    >;
    const ms1Run = multiStoreCase.runs.find((r) => r.memberId === 'm1')!;
    const ms2Run = multiStoreCase.runs.find((r) => r.memberId === 'm2')!;
    const ms1Detail = store.queryRunDetail(ms1Run.runId, 'internal_gather')!;
    const ms2Detail = store.queryRunDetail(ms2Run.runId, 'internal_gather')!;
    assert.strictEqual(ms1Detail.input['mode'], null);
    assert.strictEqual(ms1Detail.execution['mode'], null);
    assert.strictEqual(multiStoreSnaps['m1']?.['mode'], null);
    assert.equal('mode' in ms2Detail.input, false);
    assert.equal('mode' in ms2Detail.execution, false);
    assert.equal('mode' in (multiStoreSnaps['m2'] ?? {}), false);
    assert.throws(
      () =>
        store.startMultiMemberCase({
          requestId: 'req-w3-multi-store-tri',
          instanceId: 'inst-w3-mode-replay',
          projectId: 'proj-multi',
          projectRoot: workspaceDir,
          frozenCwd: workspaceDir,
          workspace: {
            cwd: workspaceDir,
            checkoutRoot: workspaceDir,
            checkoutKey: `nongit:${workspaceDir}`,
            repoKey: `nongit:${workspaceDir}`,
            cwdRel: '.',
            gitState: 'non_git',
          },
          planInput: {
            template: 'consult',
            brief: 'case-plan 三态意图',
            members: [
              { id: 'm1', profile: 'agy-acp' },
              { id: 'm2', profile: 'agy-acp' },
            ],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
    );

    // 4b. #760 阻塞 1：startMultiMemberCase（review_loop，省略 executionSnapshotsByMember）延迟评审成员亦须冻结 mode:null
    const multiDeferred = store.startMultiMemberCase({
      requestId: 'req-w3-multi-deferred-null',
      instanceId: 'inst-w3-mode-replay',
      projectId: 'proj-multi',
      projectRoot: workspaceDir,
      frozenCwd: workspaceDir,
      workspace: {
        cwd: workspaceDir,
        checkoutRoot: workspaceDir,
        checkoutKey: `nongit:${workspaceDir}`,
        repoKey: `nongit:${workspaceDir}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      planInput: {
        template: 'review_loop',
        brief: '延迟评审冻结快照',
        members: [
          { id: 'a1', role: 'author', profile: 'agy-acp', adapter: 'agy-acp', access: 'write', mode: null },
          { id: 'r-null', role: 'reviewer', profile: 'agy-acp', adapter: 'agy-acp', access: 'read', mode: null },
          { id: 'r-omit', role: 'reviewer', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' },
        ],
      },
    });
    const multiDeferredSnaps = store.queryCaseDetail(multiDeferred.caseId)?.config[
      'memberExecutionSnapshots'
    ] as Record<string, Record<string, unknown>>;
    assert.strictEqual(multiDeferredSnaps['a1']?.['mode'], null);
    assert.strictEqual(multiDeferredSnaps['r-null']?.['mode'], null);
    assert.equal('mode' in (multiDeferredSnaps['r-omit'] ?? {}), false);

    // 5. #755 阻塞 1：Sidecar 直接入口同样拒收非法字符模式（bad mode / ok\nctrl），放行 accept-edits 与 null
    for (const badMode of ['bad mode', 'ok\nctrl']) {
      await assert.rejects(
        () =>
          service.handleCall({
            op: 'dispatch',
            input: {
              requestId: `req-bad-create-${Buffer.from(badMode).toString('hex')}`,
              projectPath: workspaceDir,
              adapter: 'agy-acp',
              mode: badMode,
              brief: '非法创建模式',
            },
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      );
      await assert.rejects(
        () =>
          service.handleCall({
            op: 'dispatch',
            input: {
              requestId: `req-bad-cont-${Buffer.from(badMode).toString('hex')}`,
              workerId: wExplicitNull.workerId,
              mode: badMode,
              brief: '非法续问模式',
            },
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      );
      await assert.rejects(
        () =>
          service.handleCall({
            op: 'case',
            input: {
              action: 'open',
              requestId: `req-bad-open-${Buffer.from(badMode).toString('hex')}`,
              projectPath: workspaceDir,
              brief: '非法房间成员模式',
              members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp', mode: badMode }],
            },
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      );
      await assert.rejects(
        () =>
          service.handleCall({
            op: 'case',
            input: {
              action: 'step',
              requestId: `req-bad-step-${Buffer.from(badMode).toString('hex')}`,
              caseId: roomOpen.caseId,
              expectedRevision: store.queryCaseStatus(roomOpen.caseId)!.revision,
              addMembers: [{ id: 'm4', role: 'advisor', adapter: 'agy-acp', mode: badMode }],
            },
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      );
    }

    // 6. #755 阻塞 2：直连 adapter（无 profile 槽位）mode:null 与省略的持久化保真（单席/内联房间/Store 直调）
    const directNull = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-direct-null',
        projectPath: workspaceDir,
        adapter: 'agy-acp',
        purpose: 'consult',
        mode: null,
        brief: '直连显式 null',
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryRunStatus(directNull.runId)?.status === 'completed');
    const directNullRun = store.queryRunDetail(directNull.runId, 'internal_gather');
    const directNullCase = store.queryCaseDetail(directNull.caseId);
    const directNullSnaps = directNullCase?.config['memberExecutionSnapshots'] as Record<string, Record<string, unknown>>;
    assert.strictEqual(seenContexts.find((c) => c.runId === directNull.runId)?.mode, null);
    assert.strictEqual(directNullRun?.execution['mode'], null);
    assert.strictEqual(directNullSnaps['m1']?.['mode'], null);
    assert.strictEqual(directNullRun?.input['mode'], null);
    assert.strictEqual(directNullCase?.members[0]?.['mode'], null);

    const directNullReplay = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-direct-null',
        projectPath: workspaceDir,
        adapter: 'agy-acp',
        purpose: 'consult',
        mode: null,
        brief: '直连显式 null',
      },
    })) as { replayed?: boolean };
    assert.equal(directNullReplay.replayed, true);
    for (const conflictMode of [undefined, 'auto'] as const) {
      await assert.rejects(
        () =>
          service.handleCall({
            op: 'dispatch',
            input: {
              requestId: 'req-direct-null',
              projectPath: workspaceDir,
              adapter: 'agy-acp',
              purpose: 'consult',
              ...(conflictMode !== undefined ? { mode: conflictMode } : {}),
              brief: '直连显式 null',
            },
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
      );
    }

    const directOmit = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-direct-omit',
        projectPath: workspaceDir,
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: '直连省略模式',
      },
    })) as { caseId: string; runId: string };
    await waitUntil(() => store.queryRunStatus(directOmit.runId)?.status === 'completed');
    const directOmitRun = store.queryRunDetail(directOmit.runId, 'internal_gather');
    assert.equal('mode' in (directOmitRun?.execution ?? {}), false);
    assert.equal('mode' in (directOmitRun?.input ?? {}), false);

    const directRoom = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-direct-room-null',
        projectPath: workspaceDir,
        brief: '直连内联房间三态',
        members: [
          { id: 'd1', role: 'advisor', adapter: 'agy-acp', mode: null },
          { id: 'd2', role: 'advisor', adapter: 'agy-acp' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => directRoom.runIds.every((rid) => store.queryRunStatus(rid)?.status === 'completed'));
    const directRoomDetail = store.queryCaseDetail(directRoom.caseId);
    const directRoomSnaps = directRoomDetail?.config['memberExecutionSnapshots'] as Record<string, Record<string, unknown>>;
    const d1Run = directRoomDetail!.runs.find((r) => r.memberId === 'd1')!;
    const d2Run = directRoomDetail!.runs.find((r) => r.memberId === 'd2')!;
    assert.strictEqual(directRoomSnaps['d1']?.['mode'], null);
    assert.strictEqual(store.queryRunDetail(d1Run.runId, 'internal_gather')?.execution['mode'], null);
    assert.strictEqual(store.queryRunDetail(d1Run.runId, 'internal_gather')?.input['mode'], null);
    assert.strictEqual(directRoomDetail?.members.find((m) => m['id'] === 'd1')?.['mode'], null);
    assert.equal('mode' in (directRoomSnaps['d2'] ?? {}), false);
    assert.equal('mode' in (store.queryRunDetail(d2Run.runId, 'internal_gather')?.execution ?? {}), false);
    assert.equal('mode' in (store.queryRunDetail(d2Run.runId, 'internal_gather')?.input ?? {}), false);
    assert.strictEqual(directRoomDetail?.members.find((m) => m['id'] === 'd2')?.['mode'], undefined);

    // Store 直调（省略 executionSnapshot）亦须保真落盘 mode:null
    const directStoreWorker = store.createWorkerDispatch({
      requestId: 'req-store-direct-null',
      instanceId: 'inst-w3-mode-replay',
      projectId: 'proj-direct-store',
      projectRoot: workspaceDir,
      frozenCwd: workspaceDir,
      workspace: {
        cwd: workspaceDir,
        checkoutRoot: workspaceDir,
        checkoutKey: `nongit:${workspaceDir}`,
        repoKey: `nongit:${workspaceDir}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      title: 'store direct null',
      brief: 'Store 直调显式 null',
      profile: 'agy-acp',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: false,
      mode: null,
      callerOverrides: {},
    });
    const directStoreWorkerRun = store.queryRunDetail(directStoreWorker.runId, 'internal_gather');
    const directStoreWorkerSnaps = store.queryCaseDetail(directStoreWorker.caseId)?.config[
      'memberExecutionSnapshots'
    ] as Record<string, Record<string, unknown>>;
    assert.strictEqual(directStoreWorkerRun?.execution['mode'], null);
    assert.strictEqual(directStoreWorkerSnaps['m1']?.['mode'], null);
    assert.strictEqual(directStoreWorkerRun?.input['mode'], null);

    const directStoreRoom = store.openV6Room({
      requestId: 'req-store-open-direct-null',
      instanceId: 'inst-w3-mode-replay',
      projectId: 'proj-direct-store',
      projectRoot: workspaceDir,
      frozenCwd: workspaceDir,
      workspace: {
        cwd: workspaceDir,
        checkoutRoot: workspaceDir,
        checkoutKey: `nongit:${workspaceDir}`,
        repoKey: `nongit:${workspaceDir}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      brief: 'Store openV6Room 直调显式 null',
      policy: null,
      blind: false,
      members: [
        { id: 'r1', role: 'advisor', access: 'read', adapter: 'agy-acp', mode: null },
        { id: 'r2', role: 'advisor', access: 'read', adapter: 'agy-acp' },
      ],
    });
    const directStoreRoomDetail = store.queryCaseDetail(directStoreRoom.caseId);
    const directStoreRoomSnaps = directStoreRoomDetail?.config[
      'memberExecutionSnapshots'
    ] as Record<string, Record<string, unknown>>;
    const r1Run = directStoreRoomDetail!.runs.find((r) => r.memberId === 'r1')!;
    const r2Run = directStoreRoomDetail!.runs.find((r) => r.memberId === 'r2')!;
    assert.strictEqual(directStoreRoomSnaps['r1']?.['mode'], null);
    assert.strictEqual(store.queryRunDetail(r1Run.runId, 'internal_gather')?.execution['mode'], null);
    assert.strictEqual(store.queryRunDetail(r1Run.runId, 'internal_gather')?.input['mode'], null);
    assert.equal('mode' in (directStoreRoomSnaps['r2'] ?? {}), false);
    assert.equal('mode' in (store.queryRunDetail(r2Run.runId, 'internal_gather')?.input ?? {}), false);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3 #755 阻塞 2：verify_loop 自动后继 review / rework 轮保留 input_json.mode:null 与省略可区分（不污染省略席位）', async () => {
  const dir = makeTempDir('ovsr-w3-auto-successor-mode-');
  const workspaceDir = path.join(dir, 'repo');
  const workersPath = path.join(dir, 'workers.json');
  const dbPath = path.join(dir, 'state.sqlite');
  const runsDir = path.join(dir, 'runs');
  const sigDir = path.join(dir, 'signals');
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 2,
      revision: 1,
      slots: {
        worker: { adapter: 'agy-acp', model: 'gemini-helium', effort: 'high', mode: 'auto' },
      },
    }),
    'utf8',
  );

  const seenContexts: DriverStartContextPort[] = [];
  let reviewPassCount = 0;
  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    onStart: (ctrl, ctx) => {
      seenContexts.push(ctx);
      if (ctx.purpose === 'implement') {
        ctrl.settle({
          status: 'completed',
          reason: 'end_turn',
          reportText: '初稿完成\n```ovsr-action\n{"action":"complete"}\n```',
          endTurnReceived: true,
        });
        return;
      }
      if (ctx.purpose === 'review') {
        reviewPassCount += 1;
        const outcome = reviewPassCount <= 2 ? 'changes_requested' : 'approve';
        ctrl.settle({
          status: 'completed',
          reason: 'end_turn',
          reportText: `评审 ${outcome}\n\`\`\`ovsr-action\n{"action":"complete","outcome":"${outcome}"}\n\`\`\``,
          endTurnReceived: true,
        });
        return;
      }
      ctrl.settle({
        status: 'completed',
        reason: 'end_turn',
        reportText: '返工完成\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```',
        endTurnReceived: true,
      });
    },
  });
  const drivers = new DriverRegistry({ enableProbeCache: false }).registerAdapter(fakeAgy);
  const store = await openStore(dbPath);
  const signals = createSignalsStore(sigDir);
  const engine = new CaseEngine({
    store,
    signals,
    drivers,
    instanceId: 'inst-w3-auto-succ',
    runsDir,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers,
    workersLoader: new WorkersConfigLoader(workersPath),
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
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'req-w3-auto-succ-1',
        projectPath: workspaceDir,
        policy: 'verify_loop',
        brief: '自动后继三态模式保真验证',
        maxRuns: 10,
        maxReworks: 2,
        members: [
          { id: 'author', role: 'author', adapter: 'agy-acp', access: 'write', mode: null },
          { id: 'rev-null', role: 'reviewer', adapter: 'agy-acp', access: 'read', mode: null },
          { id: 'rev-omit', role: 'reviewer', adapter: 'agy-acp', access: 'read' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(
      () => store.queryCaseStatus(started.caseId)?.state === 'waiting',
      8_000,
    );
    const finalStatus = store.queryCaseStatus(started.caseId)!;
    assert.equal(finalStatus.state, 'waiting');
    assert.equal(finalStatus.reason, 'review_approved');
    assert.equal(finalStatus.exit?.class, 'converged');

    const detail = store.queryCaseDetail(started.caseId)!;
    const revNullRun = detail.runs.find((r) => r.memberId === 'rev-null' && r.purpose === 'review');
    const revOmitRun = detail.runs.find((r) => r.memberId === 'rev-omit' && r.purpose === 'review');
    const reworkRun = detail.runs.find((r) => r.memberId === 'author' && r.purpose === 'rework');
    assert.ok(revNullRun, '应自动预留 rev-null review 运行');
    assert.ok(revOmitRun, '应自动预留 rev-omit review 运行');
    assert.ok(reworkRun, '应自动预留 author rework 运行');

    const revNullDetail = store.queryRunDetail(revNullRun.runId, 'internal_gather')!;
    const revOmitDetail = store.queryRunDetail(revOmitRun.runId, 'internal_gather')!;
    const reworkDetail = store.queryRunDetail(reworkRun.runId, 'internal_gather')!;
    assert.strictEqual(revNullDetail.input['mode'], null);
    assert.strictEqual(revNullDetail.execution['mode'], null);
    assert.strictEqual(seenContexts.find((c) => c.runId === revNullRun.runId)?.mode, null);
    assert.equal('mode' in revOmitDetail.input, false);
    assert.equal('mode' in revOmitDetail.execution, false);
    assert.strictEqual(seenContexts.find((c) => c.runId === revOmitRun.runId)?.mode, undefined);
    assert.strictEqual(reworkDetail.input['mode'], null);
    assert.strictEqual(reworkDetail.execution['mode'], null);
    assert.strictEqual(seenContexts.find((c) => c.runId === reworkRun.runId)?.mode, null);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 3 #760 阻塞 2：round_robin 轮内 ask_peer 子 Run input_json 保留显式 mode:null，省略与旧快照不回溯重解', async () => {
  const dir = makeTempDir('ovsr-w3-inline-peer-mode-');
  const workspaceDir = path.join(dir, 'repo');
  const dbPath = path.join(dir, 'state.sqlite');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const store = await openStore(dbPath);

  try {
    const room = store.openV6Room({
      requestId: 'req-w3-inline-peer-room',
      instanceId: 'inst-w3-inline',
      projectId: 'proj-inline',
      projectRoot: workspaceDir,
      frozenCwd: workspaceDir,
      workspace: {
        cwd: workspaceDir,
        checkoutRoot: workspaceDir,
        checkoutKey: `nongit:${workspaceDir}`,
        repoKey: `nongit:${workspaceDir}`,
        cwdRel: '.',
        gitState: 'non_git',
      },
      brief: '轮内问询三态保真验证',
      policy: 'round_robin',
      blind: false,
      maxRuns: 10,
      members: [
        { id: 'asker', role: 'peer', access: 'read', adapter: 'agy-acp' },
        { id: 'adv-null', role: 'advisor', access: 'read', adapter: 'agy-acp', mode: null },
        { id: 'adv-omit', role: 'advisor', access: 'read', adapter: 'agy-acp' },
        {
          id: 'adv-legacy',
          role: 'advisor',
          access: 'read',
          adapter: 'agy-acp',
          executionSnapshot: { snapshotVersion: 1, workerId: 'worker', adapter: 'agy-acp', mode: null },
        },
      ],
    });
    const detail = store.queryCaseDetail(room.caseId)!;
    const parentRun = detail.runs.find((r) => r.memberId === 'asker')!;
    const parentRunDetail = store.queryRunDetail(parentRun.runId, 'internal_gather')!;
    store.markStarted({ runId: parentRun.runId, instanceId: 'inst-w3-inline' });

    const askNull = store.reserveInlinePeerAsk({
      caseId: room.caseId,
      segment: 1,
      parentRunId: parentRun.runId,
      parentMemberId: 'asker',
      instanceId: 'inst-w3-inline',
      toMemberId: 'adv-null',
      toAdapter: 'agy-acp',
      workspaceId: parentRunDetail.workspaceId,
      question: '请核查显式 mode:null',
      inlineSeq: 1,
      parentStage: 'salon_turn',
    });
    const askOmit = store.reserveInlinePeerAsk({
      caseId: room.caseId,
      segment: 1,
      parentRunId: parentRun.runId,
      parentMemberId: 'asker',
      instanceId: 'inst-w3-inline',
      toMemberId: 'adv-omit',
      toAdapter: 'agy-acp',
      workspaceId: parentRunDetail.workspaceId,
      question: '请核查省略 mode',
      inlineSeq: 2,
      parentStage: 'salon_turn',
    });
    const askLegacy = store.reserveInlinePeerAsk({
      caseId: room.caseId,
      segment: 1,
      parentRunId: parentRun.runId,
      parentMemberId: 'asker',
      instanceId: 'inst-w3-inline',
      toMemberId: 'adv-legacy',
      toAdapter: 'agy-acp',
      workspaceId: parentRunDetail.workspaceId,
      question: '请核查旧快照',
      inlineSeq: 3,
      parentStage: 'salon_turn',
    });

    const nullChild = store.queryRunDetail(askNull.childRunId, 'internal_gather')!;
    const omitChild = store.queryRunDetail(askOmit.childRunId, 'internal_gather')!;
    const legacyChild = store.queryRunDetail(askLegacy.childRunId, 'internal_gather')!;

    assert.strictEqual(nullChild.input['mode'], null);
    assert.strictEqual(nullChild.execution['mode'], null);
    assert.equal('mode' in omitChild.input, false);
    assert.equal('mode' in omitChild.execution, false);
    assert.equal('mode' in legacyChild.input, false, '旧快照仅 executionSnapshot.mode===null 且 members_json 无 mode 键时严禁回溯重解');
    assert.strictEqual(legacyChild.execution['mode'], null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
