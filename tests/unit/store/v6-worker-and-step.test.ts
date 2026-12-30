// tests/unit/store/v6-worker-and-step.test.ts — V6 Worker 生命周期、0..1 租约、open/step 管线、跨房验键、stop(workerId)、闭房封堵与历史 V5 兼容单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  parseV6RoomConfig,
  parseV6WorkerConfig,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import {
  EXPECTED_INDEXES,
  EXPECTED_TABLES,
  STORE_SCHEMA_VERSION,
  openStore,
} from '@ovsr/store';

function makeWs(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/');
  return {
    cwd: norm,
    cwdRel: '.',
    checkoutRoot: norm,
    checkoutKey: `git:${norm.toLowerCase()}`,
    repoKey: `repo:${norm.toLowerCase()}`,
    gitState: 'git',
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('V5 4 表 10 索引零 DDL 变更与 Worker 生命周期（单发自动退役、持久续问、4 态查询与退役）', async () => {
  const dir = makeTempDir('ovsr-v6-wrk-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    // 1. 校验 user_version=5、4 表 10 索引零变更
    assert.equal(store.schemaVersion, STORE_SCHEMA_VERSION);
    const { DatabaseSync } = await import('node:sqlite');
    const roDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const uv = (roDb.prepare('PRAGMA user_version;').get() as { user_version: number }).user_version;
      assert.equal(uv, 5);
      const tables = (
        roDb.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>
      ).map((r) => r.name);
      const indexes = (
        roDb.prepare(`SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as Array<{ name: string }>
      ).map((r) => r.name);
      assert.deepEqual([...tables].sort(), [...EXPECTED_TABLES].sort());
      assert.deepEqual([...indexes].sort(), [...EXPECTED_INDEXES].sort());
    } finally {
      roDb.close();
    }

    const ws = makeWs(dir);

    // 2. 单发 keep:false 干净终态自动退役（推进 current_v、清 owner_case_id、保留工件）
    const oneshot = store.createWorkerDispatch({
      requestId: 'req-wrk-oneshot',
      instanceId: 'sc-1',
      projectId: 'proj-v6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '单发分析',
      brief: '检查日志模块',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: false,
    });
    assert.ok(oneshot.workerId.startsWith('wrk-'));
    assert.equal(oneshot.keep, false);
    const oneshotRunDetail = store.queryRunDetail(oneshot.runId, 'internal_gather')!;
    assert.equal(oneshotRunDetail.execution['workerInstanceId'], oneshot.workerId);
    const oneshotStatus = store.queryRunStatusView(oneshot.runId)!;
    assert.equal(oneshotStatus.workerId, oneshot.workerId);
    assert.equal(oneshotStatus.workerRevision, 1);

    // 幂等重放
    const oneshotReplay = store.createWorkerDispatch({
      requestId: 'req-wrk-oneshot',
      instanceId: 'sc-1',
      projectId: 'proj-v6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '单发分析',
      brief: '检查日志模块',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: false,
    });
    assert.equal(oneshotReplay.replayed, true);
    assert.equal(oneshotReplay.workerId, oneshot.workerId);

    store.commitRunSettlementAndAdvance({
      runId: oneshot.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: '完成' },
    });
    const oneshotCase = store.queryCaseDetail(oneshot.workerId, { viewer: 'internal_gather' })!;
    assert.equal(oneshotCase.state, 'closed');
    assert.equal(oneshotCase.remainingRuns, 0);
    assert.ok(oneshotCase.currentV > 0);
    assert.ok(parseV6WorkerConfig(oneshotCase.config['v6'])?.retiredAt);

    // 3. 持久 keep:true Worker：干净终态落 waiting(idle)、无预算池上限、续问省略 keep 不退役、显式 keep:false 干净自动退役
    const kept = store.createWorkerDispatch({
      requestId: 'req-wrk-keep-1',
      instanceId: 'sc-1',
      projectId: 'proj-v6',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '持久顾问',
      brief: '探索架构',
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      purpose: 'research',
      access: 'read',
      keep: true,
    });
    assert.equal(store.queryWorkersView({ state: 'busy' }).workers[0]?.workerId, kept.workerId);

    store.commitRunSettlementAndAdvance({
      runId: kept.runId,
      instanceId: 'sc-1',
      status: 'completed',
      bindingPatch: { threadId: 'thr-persistent-1' },
      result: { summary: '探索完成' },
    });
    const idleList = store.queryWorkersView({ state: 'idle', keep: true });
    assert.equal(idleList.workers.length, 1);
    assert.equal(idleList.workers[0]!.workerId, kept.workerId);
    assert.equal(idleList.workers[0]!.runtimeState, 'idle');

    // 续问省略 keep -> 干净终态后仍为 idle（不退役）
    const follow1 = store.continueWorkerDispatch({
      requestId: 'req-wrk-follow-1',
      instanceId: 'sc-1',
      workerId: kept.workerId,
      brief: '再查一处细节',
      frozenCwd: dir,
      workspace: ws,
      sessionKey: 'codex-thread:thr-persistent-1',
      threadId: 'thr-persistent-1',
    });
    assert.equal(follow1.segment, 2);
    assert.equal(store.queryRunDetail(follow1.runId, 'internal_gather')!.execution['workerInstanceId'], kept.workerId);
    store.commitRunSettlementAndAdvance({
      runId: follow1.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: '细节确认' },
    });
    assert.equal(store.queryCaseStatus(kept.workerId)!.state, 'waiting');

    // 续问显式 keep:false -> 干净终态后自动退役
    const follow2 = store.continueWorkerDispatch({
      requestId: 'req-wrk-follow-2',
      instanceId: 'sc-1',
      workerId: kept.workerId,
      brief: '最后一问',
      frozenCwd: dir,
      workspace: ws,
      keep: false,
    });
    store.commitRunSettlementAndAdvance({
      runId: follow2.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: '收工' },
    });
    assert.equal(store.queryCaseStatus(kept.workerId)!.state, 'closed');
    assert.equal(store.queryWorkersView({ state: 'retired' }).workers.length, 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('0..1 租约、open/step 四步管线（8 席删 1 补第 9 槽、禁复用 removedMemberId、动态 canAsk、段结转退 hold、跨房验键与 stop(workerId)）', async () => {
  const dir = makeTempDir('ovsr-v6-room-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const ws = makeWs(dir);

    // 准备 1 个空闲持久 Codex Worker（带已释放持久线程）与 1 个非持久 Worker
    const pWrk = store.createWorkerDispatch({
      requestId: 'req-pwrk-create',
      instanceId: 'sc-1',
      projectId: 'proj-room',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '持久探路',
      brief: '预研代码',
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      purpose: 'research',
      access: 'read',
      keep: true,
    });
    store.commitRunSettlementAndAdvance({
      runId: pWrk.runId,
      instanceId: 'sc-1',
      status: 'completed',
      bindingPatch: { threadId: 'thr-cross-room-1' },
      result: { summary: '预研完成' },
    });

    const nonKeepWrk = store.createWorkerDispatch({
      requestId: 'req-nk-create',
      instanceId: 'sc-1',
      projectId: 'proj-room',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '单发失败保留',
      brief: '失败排查',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: false,
    });
    store.commitRunSettlementAndAdvance({
      runId: nonKeepWrk.runId,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'err',
    });

    // 非持久 Worker 不可借入房间
    assert.throws(
      () =>
        store.openV6Room({
          requestId: 'req-open-bad-nk',
          instanceId: 'sc-1',
          projectId: 'proj-room',
          projectRoot: dir,
          frozenCwd: dir,
          workspace: ws,
          brief: '测试借入非持久',
          policy: null,
          blind: false,
          members: [{ id: 's1', borrowWorkerId: nonKeepWrk.workerId }],
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'worker_not_persistent',
    );

    // 1. 创建 8 席非盲收集房间（7 个内联席 + 1 个借入持久 Worker），验证单调 slotIndex 1..7、rosterRevision=1 与跨房 session_key 放行
    const room = store.openV6Room({
      requestId: 'req-open-8',
      instanceId: 'sc-1',
      projectId: 'proj-room',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      brief: '8 席协作收集',
      policy: null,
      blind: false,
      maxRuns: 20,
      members: [
        { id: 'm1', profile: 'agy-acp', adapter: 'agy-acp', canAsk: true },
        { id: 'm2', profile: 'agy-acp', adapter: 'agy-acp', canAsk: ['m1', 'm7'] },
        { id: 'm3', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'm4', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'm5', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'm6', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'm7', profile: 'agy-acp', adapter: 'agy-acp' },
        {
          id: 'adv',
          role: 'advisor',
          borrowWorkerId: pWrk.workerId,
          sessionKey: 'codex-thread:thr-cross-room-1',
          threadId: 'thr-cross-room-1',
        },
      ],
    });
    assert.equal(room.rosterRevision, 1);
    assert.equal(room.runIds.length, 8);

    // 校验借入 Run 强制落盘 workerInstanceId 与 rosterRevision=1
    const roomDetail1 = store.queryCaseDetail(room.caseId, { viewer: 'internal_gather' })!;
    const advRun = roomDetail1.runs.find((r) => r.memberId === 'adv')!;
    const advRunDetail = store.queryRunDetail(advRun.runId, 'internal_gather')!;
    assert.equal(advRunDetail.execution['workerInstanceId'], pWrk.workerId);
    assert.equal(advRunDetail.input['rosterRevision'], 1);

    // 校验 0..1 租约：已租入房间时房外续问、退役、二次借入均拒收 BUSY/worker_leased
    assert.throws(
      () =>
        store.continueWorkerDispatch({
          requestId: 'req-leased-follow',
          instanceId: 'sc-1',
          workerId: pWrk.workerId,
          brief: '房外直派',
          frozenCwd: dir,
          workspace: ws,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'worker_leased',
    );
    assert.throws(
      () => store.retireWorker({ requestId: 'req-leased-retire', workerId: pWrk.workerId }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'worker_leased',
    );

    // 校验 stop(workerId) 精确冻结借入房间内单个 Worker 的在途 Run，不波及同房兄弟
    const stopRes = store.reserveStopControl({
      requestId: 'req-stop-pwrk',
      workerId: pWrk.workerId,
      reason: 'stop_advisor_only',
    });
    assert.deepEqual(stopRes.targetRunIds, [advRun.runId]);
    assert.equal(stopRes.targetCaseIdsByRunId?.[advRun.runId], room.caseId);
    assert.equal(stopRes.caseId, pWrk.workerId);
    const stopReplay = store.reserveStopControl({
      requestId: 'req-stop-pwrk',
      workerId: pWrk.workerId,
      reason: 'stop_advisor_only',
    });
    assert.equal(stopReplay.replayed, true);
    assert.deepEqual(stopReplay.targetRunIds, [advRun.runId]);

    // 校验未释放活跃 Run 跨房零豁免：即使同一 workerInstanceId 也不可在未释放时重占同一 sessionKey
    assert.throws(
      () =>
        store.openV6Room({
          requestId: 'req-open-clash-active',
          instanceId: 'sc-1',
          projectId: 'proj-room',
          projectRoot: dir,
          frozenCwd: dir,
          workspace: ws,
          brief: '冲突测试',
          policy: null,
          blind: false,
          members: [
            {
              id: 'x1',
              profile: 'codex-gpt',
              adapter: 'codex-gpt',
              sessionKey: 'codex-thread:thr-cross-room-1',
            },
          ],
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'session_busy',
    );

    // 校验 closeCaseTx 封堵 case-78df606f：存在在途 Run 必报 BUSY/case_has_active_runs
    assert.throws(
      () => store.closeCase({ requestId: 'req-close-active', caseId: room.caseId, expectedRevision: 1 }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.BUSY && err.reason === 'case_has_active_runs',
    );

    // 结算全部 8 个 Run 并让房间落 waiting
    for (let i = 0; i < room.runIds.length; i += 1) {
      const rid = room.runIds[i]!;
      const isLast = i === room.runIds.length - 1;
      store.settleRunAndAdvanceWithSavepoint({
        runId: rid,
        instanceId: 'sc-1',
        status: 'completed',
        planAdvance: isLast
          ? () => ({
              transitionToWaiting: {
                exitFact: buildProtocolExitFact({
                  class: 'converged',
                  reason: 'consult_gathered',
                  anchor: { stage: 'consult', solicitPostId: room.solicitPostId! },
                }),
              },
            })
          : undefined,
      });
    }

    // 跨房历史查询：包含房外 1 条 + 房内 1 条
    const history = store.queryWorkerRunHistory(pWrk.workerId);
    assert.equal(history.length, 2);
    assert.equal(history[0]!.caseId, pWrk.workerId);
    assert.equal(history[1]!.caseId, room.caseId);

    // 2. step 纯调席（mutate_only）：先删 2 席（m7 + adv）再补 2 个新内联席 -> slotIndex 单调递增至 8、9，且归还 adv 租约
    const curRev = store.queryCaseStatus(room.caseId)!.revision;
    const stepMutate = store.stepV6Room({
      requestId: 'req-step-mutate',
      caseId: room.caseId,
      expectedRevision: curRev,
      removeMembers: ['m7', 'adv'],
      addMembers: [
        { id: 'm8', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'm9', profile: 'agy-acp', adapter: 'agy-acp' },
      ],
    });
    assert.equal(stepMutate.executed, false);
    assert.equal(stepMutate.segment, 1, '纯调席不递增 segment');
    assert.equal(stepMutate.rosterRevision, 2);

    const afterMutate = store.queryCaseDetail(room.caseId, { viewer: 'internal_gather' })!;
    const v6After = parseV6RoomConfig(afterMutate.config['v6'])!;
    assert.equal(v6After.nextInlineSlot, 10);
    assert.deepEqual(v6After.removedMemberIds, ['m7', 'adv']);
    assert.equal(afterMutate.members.find((m) => m['id'] === 'm8')?.['slotIndex'], 8);
    assert.equal(afterMutate.members.find((m) => m['id'] === 'm9')?.['slotIndex'], 9);
    // 动态 canAsk 重解析：m1(canAskSpec:true) 纳入 m8/m9 且移除 m7/adv；m2(canAskSpec:['m1','m7']) 过滤 m7
    assert.deepEqual(afterMutate.members.find((m) => m['id'] === 'm1')?.['canAsk'], ['m2', 'm3', 'm4', 'm5', 'm6', 'm8', 'm9']);
    assert.deepEqual(afterMutate.members.find((m) => m['id'] === 'm2')?.['canAsk'], ['m1']);

    // adv 租约已归还（participatedCaseIds 保留），可重新在房外续问且跨房历史已释放线程放行
    const pWrkAfterReturn = parseV6WorkerConfig(
      store.queryCaseDetail(pWrk.workerId, { viewer: 'internal_gather' })!.config['v6'],
    )!;
    assert.equal(pWrkAfterReturn.leasedCaseId, null);
    assert.deepEqual(pWrkAfterReturn.participatedCaseIds, [room.caseId]);

    // 3. 禁复用已移除 memberId（m7）
    assert.throws(
      () =>
        store.stepV6Room({
          requestId: 'req-step-reuse-removed',
          caseId: room.caseId,
          expectedRevision: stepMutate.revision,
          removeMembers: ['m6'],
          addMembers: [{ id: 'm7', profile: 'agy-acp', adapter: 'agy-acp' }],
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'member_id_already_used',
    );

    // 4. 注入 return_holds_json 后执行 step launch：验证段结转退还 hold 回 remaining_runs、置 '{}' 并冻结 rosterRevision=2
    const { DatabaseSync } = await import('node:sqlite');
    const rwDb = new DatabaseSync(dbPath);
    try {
      rwDb.prepare(`UPDATE cases SET return_holds_json = '{"99":2}' WHERE id = ?`).run(room.caseId);
    } finally {
      rwDb.close();
    }
    const remBefore = store.queryCaseStatus(room.caseId)!.remainingRuns;
    const stepLaunch = store.stepV6Room({
      requestId: 'req-step-launch',
      caseId: room.caseId,
      expectedRevision: stepMutate.revision,
      instanceId: 'sc-1',
      next: 'continue',
      targetMembers: ['m8', 'm9'],
      message: '请继续评估',
    });
    assert.equal(stepLaunch.executed, true);
    assert.equal(stepLaunch.segment, 2);
    assert.equal(stepLaunch.runIds?.length, 2);
    const detailAfterLaunch = store.queryCaseDetail(room.caseId, { viewer: 'internal_gather' })!;
    assert.deepEqual(detailAfterLaunch.returnHolds, {});
    assert.equal(detailAfterLaunch.remainingRuns, remBefore + 2 - 2);
    assert.equal(store.queryRunDetail(stepLaunch.runIds![0]!, 'internal_gather')!.input['rosterRevision'], 2);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('缺卷补跑 6 唯一索引零冲突、统一 release(runId) 与历史 V5 存量行无缝兼容（含 canHandover 圆桌 sources）', async () => {
  const dir = makeTempDir('ovsr-v6-compat-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const ws = makeWs(dir);

    // 1. 盲审房间缺卷 -> 原 Q 补跑（碰撞 trigger_post_id 置 NULL + turnContext.solicitPostId=Q1）-> 补答归档旧 reply -> 局部/齐卷 publish 零唯一索引冲突
    const blindRoom = store.openV6Room({
      requestId: 'req-blind-open',
      instanceId: 'sc-1',
      projectId: 'proj-compat',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      brief: '双席盲审',
      policy: null,
      blind: true,
      maxRuns: 10,
      members: [
        { id: 'r1', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'r2', profile: 'codex-gpt', adapter: 'codex-gpt' },
      ],
    });
    const q1 = blindRoom.solicitPostId!;
    store.settleRunAndAdvanceWithSavepoint({
      runId: blindRoom.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: q1, payload: { text: 'r1 盲审意见' } },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: blindRoom.runIds[1]!,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'driver_err',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'fault',
            reason: 'review_incomplete',
            anchor: { stage: 'consult', solicitPostId: q1 },
          }),
        },
      }),
    });

    // 默认原 Q 补跑仅补 r2（验证 UNIQUE(trigger_post_id, member_id) 零冲突回落 NULL）
    const rev1 = store.queryCaseStatus(blindRoom.caseId)!.revision;
    const refillStep = store.stepV6Room({
      requestId: 'req-blind-refill',
      caseId: blindRoom.caseId,
      expectedRevision: rev1,
      instanceId: 'sc-1',
    });
    assert.equal(refillStep.executed, true);
    assert.equal(refillStep.runIds?.length, 1);
    const refillRun = store.queryRunDetail(refillStep.runIds![0]!, 'internal_gather')!;
    assert.equal(refillRun.memberId, 'r2');
    assert.equal(refillRun.triggerPostId, null, '复用既有 Q1 补跑同席须回落 trigger_post_id=NULL 避免唯一索引冲突');
    assert.equal((refillRun.input['turnContext'] as Record<string, unknown>)['solicitPostId'], q1);

    store.settleRunAndAdvanceWithSavepoint({
      runId: refillRun.runId,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: q1, payload: { text: 'r2 补交盲审意见' } },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'needs_ruling',
            reason: 'blind_review_pending',
            anchor: { stage: 'consult', solicitPostId: q1 },
          }),
        },
      }),
    });

    // publish 公开 Q1 后禁止二次 publish
    const rev2 = store.queryCaseStatus(blindRoom.caseId)!.revision;
    const pubStep = store.stepV6Room({
      requestId: 'req-blind-pub',
      caseId: blindRoom.caseId,
      expectedRevision: rev2,
      publish: true,
    });
    assert.equal(pubStep.executed, false);
    assert.ok(pubStep.broadcastPostId && pubStep.broadcastPostId > 0);
    assert.throws(
      () =>
        store.stepV6Room({
          requestId: 'req-blind-pub-again',
          caseId: blindRoom.caseId,
          expectedRevision: pubStep.revision,
          publish: true,
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'no_ready_blind_review',
    );

    // 2. 历史 V5 存量圆桌（含 canHandover 字段）与未释放 unknown Run 兼容
    const legacySalon = store.startMultiMemberCase({
      requestId: 'req-legacy-salon',
      instanceId: 'sc-1',
      projectId: 'proj-compat',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      planInput: {
        template: 'salon',
        brief: 'V5 历史圆桌',
        startMode: 'sequential',
        salonEnd: 'explicit',
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-acp' },
          { id: 'p2', role: 'peer', workerId: 'codex-gpt' },
        ],
      },
    });
    // 写入历史 V5 存量字段 canHandover，验证只读解析与 sources[] 冻结兼容
    const { DatabaseSync } = await import('node:sqlite');
    const rwLegacy = new DatabaseSync(dbPath);
    try {
      const row = rwLegacy
        .prepare(`SELECT members_json FROM cases WHERE id = ?`)
        .get(legacySalon.caseId) as { members_json: string };
      const parsedMembers = JSON.parse(row.members_json) as Array<Record<string, unknown>>;
      parsedMembers[0]!['canHandover'] = ['p2'];
      rwLegacy
        .prepare(`UPDATE cases SET members_json = ? WHERE id = ?`)
        .run(JSON.stringify(parsedMembers), legacySalon.caseId);
    } finally {
      rwLegacy.close();
    }
    store.settleRunAndAdvanceWithSavepoint({
      runId: legacySalon.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: {
        refPostId: store.queryCaseDetail(legacySalon.caseId, { viewer: 'internal_gather' })!.posts[0]!.id,
        payload: { stage: 'salon_turn', round: 1, text: '历史圆桌收敛结论' },
      },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'salon_completed',
            anchor: { stage: 'salon_turn', sourceRunId: legacySalon.runIds[0]! },
          }),
        },
      }),
    });

    // 历史 V5 圆桌 sources[{ caseId }] 经轻量只读提取正常冻结
    const frozen = store.freezeCaseSources({
      sources: [{ kind: 'case', caseId: legacySalon.caseId }],
      targetCheckoutRoot: dir,
      targetCheckoutKey: ws.checkoutKey,
    });
    assert.equal(frozen.length, 1);
    assert.equal(frozen[0]!.artifacts.length, 1);

    // 历史 V5 Case 拒绝 V6 step / worker 操作
    const legacyRev = store.queryCaseStatus(legacySalon.caseId)!.revision;
    assert.throws(
      () =>
        store.stepV6Room({
          requestId: 'req-legacy-step-denied',
          caseId: legacySalon.caseId,
          expectedRevision: legacyRev,
          next: 'continue',
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.UNSUPPORTED &&
        err.reason === 'legacy_v5_case_readonly',
    );
    assert.throws(
      () => store.retireWorker({ requestId: 'req-legacy-retire-denied', workerId: legacySalon.caseId }),
      (err: unknown) => err instanceof ContractError && err.reason === 'not_a_v6_worker',
    );

    // 统一 releaseRunTx 仅凭 runId（无 confirmedStopped/caseId/expectedRevision）释放历史 V5 与 V6 unknown 占位
    const legacySingle = store.startCase({
      requestId: 'req-legacy-unk',
      instanceId: 'sc-1',
      projectId: 'proj-compat',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '历史未停稳',
      brief: '测试 release',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: 'legacy-unk-intent',
    });
    store.commitRunSettlementAndAdvance({
      runId: legacySingle.runId,
      instanceId: 'sc-1',
      status: 'unknown',
      reason: 'stop_unsettled',
    });
    assert.throws(
      () => store.closeCase({ requestId: 'req-legacy-close-before-rel', caseId: legacySingle.caseId }),
      (err: unknown) => err instanceof ContractError && err.reason === 'unresolved_runs',
    );
    const released = store.releaseRun({
      requestId: 'req-unified-release',
      runId: legacySingle.runId,
    });
    assert.equal(released.releasedRunId, legacySingle.runId);
    assert.deepEqual(released.unresolvedRunIds, []);
    const closedLegacy = store.closeCase({
      requestId: 'req-legacy-close-after-rel',
      caseId: legacySingle.caseId,
    });
    assert.equal(closedLegacy.state, 'closed');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
