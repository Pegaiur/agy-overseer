// tests/integration/inbox-cleanup-wave4-regressions.test.ts — Wave 4 异构审查集成回归（P1-1 / P1-5 真实 Store / P1-6 重放一致性 / P2-1 / P2-2）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  narrowDriverCapabilitiesWithWarnings,
  type BoardCaseDetailProjection,
  type DriverProbeOptionsPort,
  type DriverRunHandlePort,
  type DriverStartContextPort,
  type PartialDriverCapabilities,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { createSignalsStore, realpathSafe } from '@ovsr/platform';
import { DriverRegistry, STATIC_DRIVER_CAPABILITIES, intersectCapabilities } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';
import { deriveCaseDeliverySummary } from '@ovsr/ui';

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeWorkspace(root: string): WorkspaceProbeResult {
  const real = realpathSafe(root);
  return {
    cwd: real,
    checkoutRoot: real,
    checkoutKey: `git:${real}`,
    repoKey: `git:${real}/.git`,
    cwdRel: '.',
    gitState: 'git',
  };
}

function createFakeAdapter(
  id: 'agy-acp' | 'codex-gpt' | 'hermes-acp',
  opts: { readonly available?: boolean; readonly probeCaps?: PartialDriverCapabilities } = {},
) {
  const staticCaps = STATIC_DRIVER_CAPABILITIES[id];
  return {
    id,
    label: `Fake ${id}`,
    transport: (id === 'codex-gpt' ? 'stdio' : 'acp') as 'stdio' | 'acp',
    implemented: true as const,
    capabilities: staticCaps,
    async probe(_probeOpts?: DriverProbeOptionsPort) {
      return {
        id,
        available: opts.available ?? true,
        reason: opts.available === false ? 'probe_unavailable' : null,
        warnings: [],
        ...(opts.probeCaps ? { capabilities: { ...staticCaps, ...opts.probeCaps } } : {}),
      };
    },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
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

test('P1-1 回归：历史失败盲审持续封存旧盲审线程，但不误遮同成员后续公开续谈线程冲突归属', async () => {
  const dir = makeTempDir('ovsr-w4-p1-1-');
  const repoA = path.join(dir, 'repo-a');
  const repoB = path.join(dir, 'repo-b');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer.sqlite'));
  try {
    const wsA = makeWorkspace(repoA);
    const wsB = makeWorkspace(repoB);
    const inst = 'inst-w4-p1-1';

    // 1. 真实持久盲写 round_robin（salon_blind）首轮失败（留下 failed_incomplete 旧卷），绑定旧线程 thr-blind-failed
    const started = store.openV6Room({
      requestId: 'req-w4-p1-1-start',
      instanceId: inst,
      projectId: 'proj-a',
      projectRoot: wsA.checkoutRoot,
      frozenCwd: wsA.checkoutRoot,
      workspace: wsA,
      policy: 'round_robin',
      brief: '盲审首轮失败后公开续谈',
      blind: true,
      members: [
        { id: 'adv', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt', ephemeral: false },
        { id: 'adv2', role: 'peer', profile: 'agy-acp', adapter: 'agy-acp' },
      ],
    });
    const failedBlindRunId = started.runIds[0]!;
    const failedAdv2RunId = started.runIds[1]!;
    store.updateRunBinding({
      runId: failedBlindRunId,
      instanceId: inst,
      binding: { threadId: 'thr-blind-failed', sessionMode: 'persistent' },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: failedBlindRunId,
      instanceId: inst,
      status: 'failed',
      reason: 'run_failed',
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: failedAdv2RunId,
      instanceId: inst,
      status: 'failed',
      reason: 'run_failed',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'fault',
            reason: 'run_failed',
            anchor: { stage: 'salon_blind' },
          }),
        },
      }),
    });

    // 2. 重开新盲写征询（seg 2）并成功齐卷广播，随后公开 continue（seg 3）建立新公开线程 thr-public-live
    const resBlind2 = store.stepV6Room({
      requestId: 'req-w4-p1-1-r2',
      caseId: started.caseId,
      expectedRevision: 2,
      instanceId: inst,
      next: 'review',
      buildReserveInput: ({ caseId, segment }) => ({
        caseId,
        segment,
        instanceId: inst,
        kind: 'resume',
        stage: 'salon_blind',
        independentReview: true,
        triggerPost: {
          kind: 'question',
          toMembers: ['adv', 'adv2'],
          payload: { kind: 'solicit', stage: 'salon_blind', independentReview: true },
        },
        setCurrentQ: true,
        runs: [
          { memberId: 'adv', adapter: 'codex-gpt', purpose: 'consult', access: 'read', inputPayload: { ephemeral: false } },
          { memberId: 'adv2', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
        ],
      }),
    });
    assert.equal(resBlind2.replayed, false);
    const blindRun2 = resBlind2.runIds![0]!;
    const blindAdv2Run2 = resBlind2.runIds![1]!;
    const solicit2Id = store.queryCaseStatus(started.caseId)!.currentQ;
    store.settleRunAndAdvanceWithSavepoint({
      runId: blindRun2,
      instanceId: inst,
      status: 'completed',
      reason: 'completed',
      reply: { refPostId: solicit2Id, payload: { text: '盲审二轮完成' } },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: blindAdv2Run2,
      instanceId: inst,
      status: 'completed',
      reason: 'completed',
      reply: { refPostId: solicit2Id, payload: { text: '盲审二轮 adv2 完成' } },
      planAdvance: () => ({
        broadcast: {
          kind: 'gather',
          refPostId: solicit2Id,
          payload: { kind: 'gather', replies: [{ memberId: 'adv' }, { memberId: 'adv2' }] },
        },
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'published',
            anchor: { stage: 'salon_blind' },
          }),
        },
      }),
    });

    const stBeforePub = store.queryCaseStatus(started.caseId)!;
    const resPub = store.stepV6Room({
      requestId: 'req-w4-p1-1-r3',
      caseId: started.caseId,
      expectedRevision: stBeforePub.revision,
      instanceId: inst,
      next: 'continue',
      buildReserveInput: ({ caseId, segment }) => ({
        caseId,
        segment,
        instanceId: inst,
        kind: 'resume',
        stage: 'salon_turn',
        triggerPost: {
          kind: 'note',
          toMembers: ['adv'],
          payload: { kind: 'step_turn', stage: 'salon_turn', independentReview: false },
        },
        runs: [{ memberId: 'adv', adapter: 'codex-gpt', purpose: 'consult', access: 'read', inputPayload: { ephemeral: false } }],
      }),
    });
    const publicRunId = resPub.runIds![0]!;
    store.updateRunBinding({
      runId: publicRunId,
      instanceId: inst,
      binding: { threadId: 'thr-public-live', sessionMode: 'persistent' },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: publicRunId,
      instanceId: inst,
      status: 'completed',
      reason: 'completed',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'salon_completed',
            anchor: { stage: 'salon_turn' },
          }),
        },
      }),
    });

    assert.notEqual(store.queryRunDetailView(publicRunId, 'external')?.hidden, true);
    assert.notEqual(store.queryRunDetailView(failedBlindRunId, 'external')?.hidden, true);
    assert.equal(store.checkRunEligibleForWorkerSource(failedBlindRunId).eligible, false);

    // 3a. 其他 Case 尝试复用旧失败盲审线程：保持 BUSY 阻断并如实披露冲突案号/RunId（去敌手硬锁）
    let blindErr: unknown = null;
    try {
      store.startCase({
        requestId: 'req-w4-p1-1-conflict-blind',
        instanceId: inst,
        projectId: 'proj-b',
        projectRoot: wsB.checkoutRoot,
        frozenCwd: wsB.checkoutRoot,
        workspace: wsB,
        title: 'probe blind thread',
        brief: 'probe',
        adapter: 'codex-gpt',
        purpose: 'consult',
        access: 'read',
        threadId: 'thr-blind-failed',
        canonicalIntent: '{"probe":"blind"}',
      });
    } catch (err) {
      blindErr = err;
    }
    assert.ok(blindErr instanceof ContractError);
    assert.equal(blindErr.code, ERROR_CODES.BUSY);
    assert.deepEqual(blindErr.details?.['conflictingCaseIds'], [started.caseId]);
    assert.deepEqual(blindErr.details?.['conflictingRunIds'], [failedBlindRunId]);

    // 3b. 其他 Case 尝试复用后续公开线程：必须正常披露 conflictingCaseIds 与 conflictingRunIds
    let publicErr: unknown = null;
    try {
      store.startCase({
        requestId: 'req-w4-p1-1-conflict-public',
        instanceId: inst,
        projectId: 'proj-b',
        projectRoot: wsB.checkoutRoot,
        frozenCwd: wsB.checkoutRoot,
        workspace: wsB,
        title: 'probe public thread',
        brief: 'probe',
        adapter: 'codex-gpt',
        purpose: 'consult',
        access: 'read',
        threadId: 'thr-public-live',
        canonicalIntent: '{"probe":"public"}',
      });
    } catch (err) {
      publicErr = err;
    }
    assert.ok(publicErr instanceof ContractError);
    assert.equal(publicErr.code, ERROR_CODES.BUSY);
    assert.deepEqual(publicErr.details?.['conflictingCaseIds'], [started.caseId]);
    assert.deepEqual(publicErr.details?.['conflictingRunIds'], [publicRunId]);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-5 真实 Store 回归：review_loop 结算写 control(exit.reason=rework_outcome_missing) 后看板交付摘要准确回溯原因', async () => {
  const dir = makeTempDir('ovsr-w4-p1-5-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer.sqlite'));
  try {
    const ws = makeWorkspace(repoDir);
    const inst = 'inst-w4-p1-5';
    const started = store.startMultiMemberCase({
      requestId: 'req-w4-p1-5-start',
      instanceId: inst,
      projectId: 'proj-p1-5',
      projectRoot: ws.checkoutRoot,
      frozenCwd: ws.checkoutRoot,
      workspace: ws,
      planInput: {
        template: 'review_loop',
        brief: '检验真实 Store 结算控制帖原因回溯',
        members: [
          { id: 'author', role: 'author', profile: 'agy-author', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', profile: 'codex-rev', adapter: 'codex-gpt' },
        ],
      },
    });
    const authorRunId = started.runIds[0]!;
    store.settleRunAndAdvanceWithSavepoint({
      runId: authorRunId,
      instanceId: inst,
      status: 'completed',
      reason: 'completed',
      delivery: {
        effective: false,
        payload: {
          runId: authorRunId,
          stage: 'rework',
          cycle: 1,
          status: 'completed',
          reviewBasis: { kind: 'live', workspaceId: 'ws-live' },
        },
      },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'needs_ruling',
            reason: 'rework_outcome_missing',
            anchor: { stage: 'rework' },
          }),
        },
      }),
    });

    const boardDetail = store.queryBoardCaseDetail(started.caseId) as unknown as BoardCaseDetailProjection;
    assert.ok(boardDetail);
    const summary = deriveCaseDeliverySummary({
      compact: boardDetail,
      full: boardDetail,
    })!;
    assert.equal(summary.currentDelivery, null);
    assert.equal(summary.latestIneffectiveAttempt?.sourceRunId, authorRunId);
    assert.equal(summary.latestIneffectiveAttempt?.reason, 'rework_outcome_missing');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-6 + P2-1 + P2-2 回归：非法空白 member.id 首次与重放一致拒绝、省略 ID 重放成功、candidates 按 driverPriority 排序且求交集单一真相源', async () => {
  const dir = makeTempDir('ovsr-w4-p1-6-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const workersPath = path.join(dir, 'workers.json');
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 2,
      revision: 2,
      driverPriority: ['hermes-acp', 'agy-acp', 'codex-gpt'],
      presets: [],
    }),
    'utf8',
  );

  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(createFakeAdapter('agy-acp'))
    .registerAdapter(createFakeAdapter('codex-gpt', { probeCaps: { supportsWorktree: false } }))
    .registerAdapter(createFakeAdapter('hermes-acp'));
  const store = await openStore(path.join(dir, 'overseer.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'signals'));
  const engine = new CaseEngine({
    instanceId: 'inst-w4-p1-6',
    store,
    drivers: registry,
    signals,
    runsDir: path.join(dir, 'runs'),
  });
  const service = new SidecarService({
    store,
    drivers: registry,
    engine,
    workersLoader: new WorkersConfigLoader(workersPath),
  });

  try {
    // P1-6a：含空白的 member.id 首次与重放一致拒绝（Store openV6Room 同步拒收首尾/全空白）
    const spacedCall = {
      op: 'case' as const,
      input: {
        action: 'open',
        requestId: 'req-w4-p1-6-spaced',
        projectPath: repoDir,
        brief: 'spaced member id',
        members: [{ id: 'bad advisor', profile: 'agy-expert' }],
      },
    };
    await assert.rejects(
      () => service.handleCall(spacedCall),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_member_id',
    );
    await assert.rejects(
      () => service.handleCall(spacedCall),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_member_id',
    );

    // P1-6b：Store 层直接拒收首尾空白与全空白 member.id
    const wsRepo = makeWorkspace(repoDir);
    for (const badId of [' advisor ', '   ']) {
      assert.throws(
        () =>
          store.openV6Room({
            requestId: `req-w4-p1-6-store-${badId.length}`,
            instanceId: 'inst-w4-p1-6',
            projectId: 'proj-p1-6',
            projectRoot: wsRepo.checkoutRoot,
            frozenCwd: wsRepo.checkoutRoot,
            workspace: wsRepo,
            brief: 'blank member id',
            members: [{ id: badId, profile: 'agy-expert', adapter: 'agy-acp' }],
          }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_member_id',
      );
    }

    // P1-6c：省略 member.id 首次成功并生成 m1，同号重放稳定幂等命中
    const omittedCall = {
      op: 'case' as const,
      input: {
        action: 'open',
        requestId: 'req-w4-p1-6-omitted',
        projectPath: repoDir,
        brief: 'omitted member id',
        members: [{ profile: 'agy-expert' }],
      },
    };
    const firstOk = (await service.handleCall(omittedCall)) as Record<string, unknown>;
    const replayOk = (await service.handleCall(omittedCall)) as Record<string, unknown>;
    assert.equal(firstOk['replayed'], false);
    assert.equal(replayOk['replayed'], true);
    assert.equal(replayOk['caseId'], firstOk['caseId']);

    // P2-1：非槽位直传 adapter 能力不满足时，candidates 按 driverPriority（hermes-acp 在 agy-acp 前）稳定排序
    let capErr: unknown = null;
    try {
      await service.handleCall({
        op: 'case',
        input: {
          action: 'open',
          requestId: 'req-w4-p2-1-priority',
          projectPath: repoDir,
          policy: 'verify_loop',
          brief: 'candidates priority',
          isolation: 'worktree',
          members: [
            { id: 'author', role: 'author', adapter: 'codex-gpt' },
            { id: 'rev', role: 'reviewer', adapter: 'agy-acp' },
          ],
        },
      });
    } catch (err) {
      capErr = err;
    }
    assert.ok(capErr instanceof ContractError);
    assert.equal(capErr.code, ERROR_CODES.UNSUPPORTED);
    assert.deepEqual(capErr.details?.['candidates'], ['hermes-acp', 'agy-acp']);

    // P2-2：单一真相源 narrowDriverCapabilitiesWithWarnings 与 intersectCapabilities 完全同口径
    const staticCodex = STATIC_DRIVER_CAPABILITIES['codex-gpt'];
    const probePatch: PartialDriverCapabilities = {
      inlinePeer: true,
      supportsWorktree: false,
      stop: 'process',
    };
    assert.deepEqual(
      intersectCapabilities(staticCodex, probePatch),
      narrowDriverCapabilitiesWithWarnings(staticCodex, probePatch),
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
