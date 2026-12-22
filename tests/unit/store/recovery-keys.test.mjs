// tests/unit/store/recovery-keys.test.mjs — 崩溃恢复、pendingWakes/pendingStop 收口、排他键互斥与显式 release。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { throwsContractError } from '../../support/asserts.mjs';
import { createStoreFixture } from './_fixture.mjs';

test('失联 recover 保留写占位与释放标记，拒绝旧实例迟到回调与未确认释放，显式 release 后允许新写者', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-old' });
  const c1 = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-lost',
      template: 'single',
      projectPath: env.projRoot,
      brief: '在途写任务',
      members: [{ id: 'm1', profile: 'worker', sessionKey: 'sess-alpha', memoryKey: 'mem-alpha' }],
      workspace: { mode: 'direct' },
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  const case1Id = c1.receipt.caseId;
  const run1Id = c1.receipt.runId;
  const wsId = c1.case.workspaces[0].id;
  env.store.applyRunEvent({ runId: run1Id, instanceId: 'inst-old', event: { type: 'started', activityText: '正在写文件' } });

  const rec = env.recover({ instanceId: 'inst-new' });
  assert.equal(rec.recoveredRunCount, 1);
  assert.deepEqual(rec.recoveredRunIds, [run1Id]);
  assert.equal(rec.recoveredCaseCount, 1);
  assert.deepEqual(rec.recoveredCaseIds, [case1Id]);
  assert.deepEqual(rec.recoveredWaitIds, [`${case1Id}.s1`]);

  const afterRecCase = env.store.getCase(case1Id);
  assert.equal(afterRecCase.state, 'waiting');
  assert.equal(afterRecCase.reason, 'handle_lost');
  assert.equal(afterRecCase.revision, 2);
  assert.equal(afterRecCase.segment, 1);
  assert.equal(afterRecCase.exit.class, 'fault');
  assert.equal(afterRecCase.exit.reason, 'handle_lost');
  assert.deepEqual(afterRecCase.unresolvedRunIds, [run1Id]);
  assert.equal(afterRecCase.runs[0].status, 'unknown');
  assert.equal(afterRecCase.runs[0].reason, 'handle_lost');
  assert.equal(afterRecCase.runs[0].releasedAt, null, 'recover 绝不能清空 released_at');
  assert.equal(afterRecCase.workspaces[0].writerRunId, run1Id, 'recover 绝不能清空 writer_run_id');

  // recover 同步持久化 Run 级与段级 pendingWakes 并支持显式清理
  const wakes = env.store.listPendingWakes();
  assert.equal(wakes.length, 2);
  const runWake = wakes.find((w) => w.waitId === run1Id);
  const segWake = wakes.find((w) => w.waitId === `${case1Id}.s1`);
  assert.equal(runWake?.caseId, case1Id);
  assert.equal(runWake?.status, 'unknown');
  assert.equal(segWake?.caseId, case1Id);
  assert.equal(segWake?.status, 'awaiting_human');
  assert.equal(env.store.clearPendingWake({ caseId: case1Id, waitId: run1Id }), true);
  assert.equal(env.store.clearPendingWake({ caseId: case1Id, waitId: `${case1Id}.s1` }), true);
  assert.equal(env.store.listPendingWakes().length, 0);

  // 旧实例迟到事件与结算一律 STALE_CONTROL
  throwsContractError(
    () => env.store.applyRunEvent({ runId: run1Id, instanceId: 'inst-old', event: { type: 'activity', activityText: 'stale' } }),
    ERROR_CODES.STALE_CONTROL,
  );
  throwsContractError(
    () => env.store.settleRun({ runId: run1Id, instanceId: 'inst-old', status: 'completed' }),
    ERROR_CODES.STALE_CONTROL,
  );
  throwsContractError(
    () => env.store.settleRun({ runId: run1Id, instanceId: 'inst-old', status: 'unknown' }),
    ERROR_CODES.STALE_CONTROL,
  );
  assert.equal(env.store.getCase(case1Id).workspaces[0].writerRunId, run1Id);

  // confirmedStopped=false 与指向另一真实 workspaceId 均拒绝解锁
  const otherWsDir = path.join(env.tmpDir, 'other-ws-dir');
  fs.mkdirSync(otherWsDir, { recursive: true });
  const otherWs = env.store.bindWorkspace({ checkoutRoot: otherWsDir, kind: 'worktree', gitState: 'git' });
  throwsContractError(
    () => env.store.controlCase({
      input: { action: 'release', requestId: 'rq-rel-deny', caseId: case1Id, expectedRevision: 2, runId: run1Id, confirmedStopped: false },
    }),
    ERROR_CODES.INVALID_INPUT,
  );
  throwsContractError(
    () => env.store.controlCase({
      input: {
        action: 'release',
        requestId: 'rq-rel-wrong-ws',
        caseId: case1Id,
        expectedRevision: 2,
        runId: run1Id,
        workspaceId: otherWs.id,
        confirmedStopped: true,
      },
    }),
    ERROR_CODES.STALE_CONTROL,
  );
  assert.equal(env.store.getCase(case1Id).workspaces[0].writerRunId, run1Id);

  // 显式 release 释放写占位与 session_key/memory_key
  const rel = env.store.controlCase({
    input: {
      action: 'release',
      requestId: 'rq-rel-ok',
      caseId: case1Id,
      expectedRevision: 2,
      runId: run1Id,
      workspaceId: wsId,
      confirmedStopped: true,
      note: '已核实进程退出',
    },
  });
  assert.equal(rel.receipt.releasedWorkspaceWrite, true);
  assert.equal(rel.case.workspaces[0].writerRunId, null);
  assert.notEqual(rel.case.runs[0].releasedAt, null);

  env.store.controlCase({
    input: { action: 'close', requestId: 'rq-close-old', caseId: case1Id, expectedRevision: 3 },
  });
  const c2 = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-new-writer',
      template: 'single',
      projectPath: env.projRoot,
      brief: '新写者接管',
      members: [{ id: 'm1', profile: 'worker', sessionKey: 'sess-alpha', memoryKey: 'mem-alpha' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  assert.equal(c2.case.workspaces[0].writerRunId, c2.receipt.runId);
  throwsContractError(
    () => env.store.settleRun({ runId: run1Id, instanceId: 'inst-old', status: 'completed' }),
    ERROR_CODES.STALE_CONTROL,
  );
  assert.equal(env.store.getCase(c2.receipt.caseId).workspaces[0].writerRunId, c2.receipt.runId);
});

test('recover 事务回滚不得提前污染 activeInstanceId', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-1' });
  const created = env.store.startCase({
    actor: { subject: 'desktop', conversationId: 'conv-rb' },
    input: {
      action: 'start',
      requestId: 'req-rb-1',
      template: 'single',
      projectPath: env.projRoot,
      brief: 'recover 回滚测试',
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'repo', root: env.projRoot },
  });
  const runId = created.runs[0].id;

  const auxDb = env.openAuxDb();
  try {
    auxDb.exec("CREATE TRIGGER fail_recover_update BEFORE UPDATE ON runs BEGIN SELECT RAISE(ABORT, 'recover_tx_fail'); END;");
    assert.throws(() => env.recover({ instanceId: 'inst-rollback' }), /recover_tx_fail/);
    auxDb.exec('DROP TRIGGER fail_recover_update;');
  } finally {
    auxDb.close();
  }

  throwsContractError(
    () => env.store.applyRunEvent({ runId, instanceId: 'inst-rollback', event: { type: 'sending' } }),
    ERROR_CODES.STALE_CONTROL,
  );
  const okEv = env.store.applyRunEvent({ runId, instanceId: 'inst-1', event: { type: 'sending' } });
  assert.equal(okEv.sendState, 'sending');
});

test('recover 原地收口旧实例遗留的 pending stop 控制帖，重放直接返回终态 unknown 回执', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-stop-1' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-stop-rec',
      template: 'single',
      projectPath: env.projRoot,
      brief: '停止恢复测试',
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  const paused = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-stop-pause', caseId: c.receipt.caseId, expectedRevision: 1 },
  });
  env.store.reserveStopControl({
    actor: { subject: 'board' },
    input: { requestId: 'rq-rec-stop-case', caseId: c.receipt.caseId, expectedRevision: paused.receipt.revision },
  });
  env.store.reserveStopControl({
    actor: { subject: 'board' },
    input: { requestId: 'rq-rec-stop-run', runId: c.receipt.runId },
  });

  const rec = env.recover({ instanceId: 'inst-stop-2' });
  assert.equal(rec.recoveredStopCount, 2);
  assert.ok(rec.recoveredStopRequestIds.includes('rq-rec-stop-case'));
  assert.ok(rec.recoveredStopRequestIds.includes('rq-rec-stop-run'));

  const recCaseStop = env.store.getRequest('rq-rec-stop-case').receipt;
  assert.equal(recCaseStop.ok, true);
  assert.equal(recCaseStop.pending, false);
  assert.equal(recCaseStop.recovered, true);
  assert.equal(recCaseStop.status, 'unknown');
  assert.equal(recCaseStop.reason, 'sidecar_restarted_during_stop');
  assert.equal(recCaseStop.unresolved, true);
  assert.equal(recCaseStop.target, 'case');
  assert.equal(recCaseStop.requestId, 'rq-rec-stop-case');

  const recRunStop = env.store.getRequest('rq-rec-stop-run').receipt;
  assert.equal(recRunStop.ok, true);
  assert.equal(recRunStop.pending, false);
  assert.equal(recRunStop.recovered, true);
  assert.equal(recRunStop.status, 'unknown');
  assert.equal(recRunStop.reason, 'sidecar_restarted_during_stop');
  assert.equal(recRunStop.unresolved, true);
  assert.equal(recRunStop.target, 'run');
  assert.equal(recRunStop.runId, c.receipt.runId);

  const replay = env.store.reserveStopControl({
    input: { requestId: 'rq-rec-stop-run', runId: c.receipt.runId },
  });
  assert.equal(replay.replayed, true);
  assert.equal(replay.pending, false);
  assert.equal(replay.receipt.status, 'unknown');
});

test('同案重复键拒绝；session_key/memory_key 跨 waiting 与未释放 unknown Run 互斥', (t) => {
  const env = createStoreFixture(t);
  throwsContractError(
    () => env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-dup-member-sess',
        template: 'consult',
        projectPath: env.projRoot,
        brief: '同案重复键',
        members: [
          { id: 'm1', profile: 'gpt-expert', sessionKey: 'dup-sess' },
          { id: 'm2', profile: 'gpt-expert', sessionKey: 'dup-sess' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    }),
    ERROR_CODES.BUSY,
  );

  const c1 = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-mut-1',
      template: 'consult',
      projectPath: env.projRoot,
      brief: '持独占会话与记忆域',
      maxRuns: 4,
      members: [
        { id: 'h1', profile: 'custom-hermes', adapter: 'hermes-acp', sessionKey: 'sess-shared', memoryKey: 'mem-hermes-1' },
        { id: 'g1', profile: 'gpt-expert' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const case1Id = c1.receipt.caseId;
  env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-mut-pause', caseId: case1Id, expectedRevision: 1 },
  });

  // waiting 期间抢同一 sessionKey 或 memoryKey 均 BUSY
  throwsContractError(
    () => env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-mut-clash-sess',
        template: 'single',
        projectPath: env.projRoot,
        brief: '撞 session_key',
        members: [{ id: 'm1', profile: 'gpt-expert', sessionKey: 'sess-shared' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
    }),
    ERROR_CODES.BUSY,
  );
  throwsContractError(
    () => env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-mut-clash-mem',
        template: 'single',
        projectPath: env.projRoot,
        brief: '撞 memory_key',
        members: [{ id: 'm1', profile: 'custom-hermes', adapter: 'hermes-acp', memoryKey: 'mem-hermes-1' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
    }),
    ERROR_CODES.BUSY,
  );

  // 结算为 unknown 即使 close 也不得绕过未释放 Run 占用；显式 release 后允许复用
  const resumed = env.store.controlCase({
    input: { action: 'resume', requestId: 'rq-mut-res', caseId: case1Id, expectedRevision: 2, next: 'continue' },
  });
  assert.equal(resumed.receipt.segment, 2);
  const askPost = env.store.posts.appendSolicit({
    caseId: case1Id,
    segment: 2,
    fromMember: 'h1',
    toMembers: ['g1'],
    payload: { question: '核实' },
  });
  const rsv = env.store.reserveRuns({
    caseId: case1Id,
    triggerPostId: askPost.id,
    runs: [{ memberId: 'h1', purpose: 'research', access: 'read' }],
  });
  env.store.settleRun({ runId: rsv.runs[0].id, status: 'unknown', reason: 'stop_unverified' });
  env.store.controlCase({
    input: { action: 'close', requestId: 'rq-mut-close', caseId: case1Id, expectedRevision: 3 },
  });

  throwsContractError(
    () => env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-after-close-held',
        template: 'single',
        projectPath: env.projRoot,
        brief: '未释放 Run 仍应互斥',
        members: [{ id: 'm1', profile: 'custom-hermes', adapter: 'hermes-acp', memoryKey: 'mem-hermes-1' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
    }),
    ERROR_CODES.BUSY,
  );
  env.store.controlCase({
    input: { action: 'release', requestId: 'rq-mut-rel', caseId: case1Id, expectedRevision: 4, runId: rsv.runs[0].id, confirmedStopped: true },
  });
  const afterRel = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-after-rel-ok',
      template: 'single',
      projectPath: env.projRoot,
      brief: '释放后可复用 memory_key',
      members: [{ id: 'm1', profile: 'custom-hermes', adapter: 'hermes-acp', memoryKey: 'mem-hermes-1' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  assert.equal(afterRel.receipt.accepted, true);
});

test('动态绑定（reserveRuns / bound / reserve_keys）回写排他键，不改 sendState 且跨 waiting 保持互斥', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-dyn' });
  const c1 = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-dyn-1',
      template: 'consult',
      projectPath: env.projRoot,
      brief: '动态绑定独占键',
      members: [{ id: 'h1', profile: 'custom-hermes', adapter: 'hermes-acp' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const case1Id = c1.receipt.caseId;
  const q1 = env.store.posts.appendSolicit({ caseId: case1Id, segment: 1, fromMember: 'coordinator', toMembers: ['h1'], payload: {} });
  assert.equal(env.store.getCase(case1Id).currentQ, q1.id);

  const dynRun = env.store.reserveRuns({
    caseId: case1Id,
    triggerPostId: q1.id,
    runs: [{ memberId: 'h1', sessionKey: 'dyn-sess-1' }],
    instanceId: 'inst-dyn',
  }).runs[0];
  env.store.applyRunEvent({
    runId: dynRun.id,
    instanceId: 'inst-dyn',
    event: { type: 'bound', memoryKey: 'dyn-mem-1' },
  });
  const syncedMember = env.store.getCase(case1Id, { viewer: 'internal_gather' }).members[0];
  assert.equal(syncedMember.sessionKey, 'dyn-sess-1');
  assert.equal(syncedMember.memoryKey, 'dyn-mem-1');
  for (const viewObj of [
    env.store.getCase(case1Id),
    env.store.listCases().cases.find((c) => c.id === case1Id),
    env.store.listBoard().cases.find((c) => c.id === case1Id),
    env.store.getBoardDetail({ caseId: case1Id }),
  ]) {
    assert.equal(viewObj.members[0].sessionKey, undefined);
    assert.equal(viewObj.members[0].memoryKey, undefined);
    assert.equal(viewObj.members[0].threadId, undefined);
  }
  for (const summaryObj of [
    env.store.listCases().cases.find((c) => c.id === case1Id),
    env.store.listBoard().cases.find((c) => c.id === case1Id),
  ]) {
    const json = JSON.stringify(summaryObj);
    assert.equal(json.includes('dyn-sess-1'), false);
    assert.equal(json.includes('dyn-mem-1'), false);
  }
  const delivered = env.store.settleRun({
    runId: dynRun.id,
    instanceId: 'inst-dyn',
    status: 'completed',
    deliveryPost: { payload: { summary: '交付 V1' } },
  });
  assert.equal(env.store.getCase(case1Id).currentV, delivered.post.id);
  assert.notEqual(delivered.run.releasedAt, null);
  env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-dyn-pause', caseId: case1Id, expectedRevision: 1 },
  });
  for (const [reqId, member] of [
    ['rq-dyn-clash-s', { id: 'm1', profile: 'gpt-expert', sessionKey: 'dyn-sess-1' }],
    ['rq-dyn-clash-m', { id: 'm1', profile: 'custom-hermes', adapter: 'hermes-acp', memoryKey: 'dyn-mem-1' }],
  ]) {
    throwsContractError(
      () => env.store.startCase({
        input: { action: 'start', requestId: reqId, template: 'single', projectPath: env.projRoot, brief: '抢占', members: [member] },
        project: { projectId: 'p1', root: env.projRoot },
      }),
      ERROR_CODES.BUSY,
    );
  }

  // bound 从 event.binding 自动提取 threadId / hermesHome 并同步至 runs 与 members_json
  const cBind = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-bind-auto',
      template: 'consult',
      projectPath: env.projRoot,
      brief: '自动提取 binding',
      members: [{ id: 'h1', profile: 'custom-hermes', adapter: 'hermes-acp' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const qBind = env.store.posts.appendSolicit({ caseId: cBind.receipt.caseId, segment: 1, toMembers: ['h1'], payload: {} });
  const rBind = env.store.reserveRuns({
    caseId: cBind.receipt.caseId,
    triggerPostId: qBind.id,
    runs: [{ memberId: 'h1' }],
    instanceId: 'inst-dyn',
  }).runs[0];
  env.store.applyRunEvent({
    runId: rBind.id,
    instanceId: 'inst-dyn',
    event: { type: 'bound', binding: { threadId: 'thr-auto-key-1', hermesHome: path.join(env.tmpDir, 'hermes-home-1') } },
  });
  const syncedRun = env.store.getRun(rBind.id);
  assert.equal(syncedRun.sessionKey, 'codex-thread:thr-auto-key-1');
  assert.ok(syncedRun.memoryKey?.startsWith('hermes-home:'));
  const bindMember = env.store.getCase(cBind.receipt.caseId, { viewer: 'internal_gather' }).members[0];
  assert.equal(bindMember.sessionKey, 'codex-thread:thr-auto-key-1');
  assert.equal(bindMember.memoryKey, syncedRun.memoryKey);
  for (const viewObj of [
    env.store.getCase(cBind.receipt.caseId),
    env.store.listCases().cases.find((c) => c.id === cBind.receipt.caseId),
    env.store.listBoard().cases.find((c) => c.id === cBind.receipt.caseId),
    env.store.getBoardDetail({ caseId: cBind.receipt.caseId }),
  ]) {
    assert.equal(viewObj.members[0].sessionKey, undefined);
    assert.equal(viewObj.members[0].memoryKey, undefined);
    assert.equal(viewObj.members[0].threadId, undefined);
  }
  for (const summaryObj of [
    env.store.listCases().cases.find((c) => c.id === cBind.receipt.caseId),
    env.store.listBoard().cases.find((c) => c.id === cBind.receipt.caseId),
  ]) {
    const json = JSON.stringify(summaryObj);
    assert.equal(json.includes('thr-auto-key-1'), false);
    assert.equal(json.includes(syncedRun.memoryKey), false);
  }

  // reserve_keys 不改 sendState、即时写入 sessionKey，且与裸 threadId 双向互斥
  const cPreA = env.store.startCase({
    input: { action: 'start', requestId: 'rq-pre-a', template: 'single', ephemeral: false, projectPath: env.projRoot, brief: '预登记 A', members: [{ id: 'g1', profile: 'gpt-expert' }] },
    project: { projectId: 'p1', root: env.projRoot },
  });
  env.store.applyRunEvent({
    runId: cPreA.receipt.runId,
    instanceId: 'inst-dyn',
    event: { type: 'reserve_keys', sessionKey: 'codex-thread:thr-pre-1', memoryKey: 'hermes:project:proj-pre-1' },
  });
  const runPreA = env.store.getRun(cPreA.receipt.runId);
  assert.equal(runPreA.sendState, 'none');
  assert.equal(runPreA.sessionKey, 'codex-thread:thr-pre-1');
  env.store.applyRunEvent({
    runId: cPreA.receipt.runId,
    instanceId: 'inst-dyn',
    event: { type: 'bound', binding: { threadId: 'thr-pre-1' } },
  });
  assert.equal(env.store.getRun(cPreA.receipt.runId).sessionKey, 'codex-thread:thr-pre-1');

  const cPreB = env.store.startCase({
    input: { action: 'start', requestId: 'rq-pre-b', template: 'single', ephemeral: false, projectPath: env.projRoot, brief: '预登记 B', members: [{ id: 'g2', profile: 'gpt-expert' }] },
    project: { projectId: 'p1', root: env.projRoot },
  });
  throwsContractError(
    () => env.store.applyRunEvent({
      runId: cPreB.receipt.runId,
      instanceId: 'inst-dyn',
      event: { type: 'reserve_keys', sessionKey: 'thr-pre-1' },
    }),
    ERROR_CODES.BUSY,
  );
  throwsContractError(
    () => env.store.applyRunEvent({
      runId: cPreB.receipt.runId,
      instanceId: 'inst-dyn',
      event: { type: 'bound', binding: { threadId: 'thr-auto-key-1' } },
    }),
    ERROR_CODES.BUSY,
  );
});

test('Codex 成员裸 sessionKey 与 codex-thread:<id> 双向互斥并兼容未迁移旧库裸行', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-sess' });
  const cBare = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-bare-start-1',
      template: 'consult',
      maxRuns: 3,
      projectPath: env.projRoot,
      brief: '裸 sessionKey 规范化',
      members: [{ id: 'g1', profile: 'gpt-expert', sessionKey: 'thr-bare-1' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  assert.equal(
    env.store.getCase(cBare.receipt.caseId, { viewer: 'internal_gather' }).members[0].sessionKey,
    'codex-thread:thr-bare-1',
  );
  throwsContractError(
    () => env.store.startCase({
      input: { requestId: 'rq-bare-dispatch-1', profile: 'gpt-expert', threadId: 'thr-bare-1', projectPath: env.projRoot, prompt: '同线程冲突' },
      project: { projectId: 'p1', root: env.projRoot },
    }),
    ERROR_CODES.BUSY,
  );

  env.store.startCase({
    input: { requestId: 'rq-bare-dispatch-2', profile: 'gpt-expert', threadId: 'thr-bare-2', projectPath: env.projRoot, prompt: '先占规范线程' },
    project: { projectId: 'p1', root: env.projRoot },
  });
  throwsContractError(
    () => env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-bare-start-2',
        template: 'consult',
        maxRuns: 3,
        projectPath: env.projRoot,
        brief: '裸 sessionKey 反向冲突',
        members: [{ id: 'g1', profile: 'gpt-expert', sessionKey: 'thr-bare-2' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialRuns: [],
    }),
    ERROR_CODES.BUSY,
  );

  const cLegacy = env.store.startCase({
    input: { requestId: 'rq-bare-legacy-1', profile: 'gpt-expert', threadId: 'thr-legacy-db', projectPath: env.projRoot, prompt: '模拟旧库裸行' },
    project: { projectId: 'p1', root: env.projRoot },
  });
  const rawDb = env.openAuxDb();
  try {
    const rawMembers = JSON.parse(
      rawDb.prepare('SELECT members_json FROM cases WHERE id = ?').get(cLegacy.receipt.caseId).members_json,
    );
    rawMembers[0].sessionKey = 'thr-legacy-db';
    rawDb.prepare('UPDATE cases SET members_json = ? WHERE id = ?').run(JSON.stringify(rawMembers), cLegacy.receipt.caseId);
    rawDb.prepare('UPDATE runs SET session_key = ? WHERE id = ?').run('thr-legacy-db', cLegacy.receipt.runId);
  } finally {
    rawDb.close();
  }
  throwsContractError(
    () => env.store.startCase({
      input: { requestId: 'rq-bare-legacy-2', profile: 'gpt-expert', threadId: 'thr-legacy-db', projectPath: env.projRoot, prompt: '须被旧裸行拦停' },
      project: { projectId: 'p1', root: env.projRoot },
    }),
    ERROR_CODES.BUSY,
  );
  env.store.applyRunEvent({
    runId: cLegacy.receipt.runId,
    instanceId: 'inst-sess',
    event: { type: 'bound', binding: { threadId: 'thr-legacy-db' } },
  });
  assert.equal(env.store.getRun(cLegacy.receipt.runId).sessionKey, 'codex-thread:thr-legacy-db');
});

test('ephemeral binding 不派生临时 codex-thread 锁键且派生键不覆写已预占非等价显式 session_key', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-eph-lock' });

  // 1a. binding.ephemeral === true 时严禁从 binding.threadId 派生锁键或回写 members_json[].sessionKey
  const cEph = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-eph-no-lock',
      template: 'consult',
      maxRuns: 2,
      projectPath: env.projRoot,
      brief: '临时线程不写锁键',
      members: [{ id: 'g1', profile: 'gpt-expert' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const qEph = env.store.posts.appendSolicit({ caseId: cEph.receipt.caseId, segment: 1, toMembers: ['g1'], payload: {} });
  const rEph = env.store.reserveRuns({
    caseId: cEph.receipt.caseId,
    triggerPostId: qEph.id,
    runs: [{ memberId: 'g1' }],
    instanceId: 'inst-eph-lock',
  }).runs[0];
  env.store.applyRunEvent({
    runId: rEph.id,
    instanceId: 'inst-eph-lock',
    event: { type: 'bound', binding: { threadId: 'thr-eph-temp-1', ephemeral: true } },
  });
  assert.equal(env.store.getRun(rEph.id).sessionKey, null);
  assert.equal(env.store.getCase(cEph.receipt.caseId, { viewer: 'internal_gather' }).members[0].sessionKey, undefined);

  // 后续 bound 未重复携带 ephemeral 时仍继承持久化 binding.ephemeral === true，不得漏派生
  env.store.applyRunEvent({
    runId: rEph.id,
    instanceId: 'inst-eph-lock',
    event: { type: 'bound', binding: { threadId: 'thr-eph-temp-2' } },
  });
  assert.equal(env.store.getRun(rEph.id).sessionKey, null);
  assert.equal(env.store.getCase(cEph.receipt.caseId, { viewer: 'internal_gather' }).members[0].sessionKey, undefined);

  // ephemeral_unsupported 显式返回 ephemeral: false 时，确属持久线程，正常派生 codex-thread:*
  env.store.applyRunEvent({
    runId: rEph.id,
    instanceId: 'inst-eph-lock',
    event: { type: 'bound', binding: { threadId: 'thr-forced-persist-1', ephemeral: false } },
  });
  assert.equal(env.store.getRun(rEph.id).sessionKey, 'codex-thread:thr-forced-persist-1');
  assert.equal(
    env.store.getCase(cEph.receipt.caseId, { viewer: 'internal_gather' }).members[0].sessionKey,
    'codex-thread:thr-forced-persist-1',
  );

  // 1b. 派生键（threadId/acpSessionId/sessionId）严禁覆盖已预占的非等价显式 session_key；显式 sessionKey 仍可覆写
  const cPre = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-explicit-keep',
      template: 'single',
      projectPath: env.projRoot,
      brief: '保护预占显式锁键',
      members: [{ id: 'a1', profile: 'worker', sessionKey: 'agy-dir:case-fixed:m1' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  env.store.applyRunEvent({
    runId: cPre.receipt.runId,
    instanceId: 'inst-eph-lock',
    event: { type: 'bound', binding: { sessionId: 'acp-derived-99', acpSessionId: 'acp-derived-99', threadId: 'thr-derived-99' } },
  });
  assert.equal(env.store.getRun(cPre.receipt.runId).sessionKey, 'agy-dir:case-fixed:m1');
  assert.equal(
    env.store.getCase(cPre.receipt.caseId, { viewer: 'internal_gather' }).members[0].sessionKey,
    'agy-dir:case-fixed:m1',
  );

  env.store.applyRunEvent({
    runId: cPre.receipt.runId,
    instanceId: 'inst-eph-lock',
    event: { type: 'bound', binding: { sessionKey: 'explicit-override-1' } },
  });
  assert.equal(env.store.getRun(cPre.receipt.runId).sessionKey, 'explicit-override-1');

  // 1c. 保留显式预占键时，实际绑定的非临时 threadId 仍须跨案互斥（含 unknown 未释放与未关闭委托），release + close 后解除
  const cTeam = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-team-domain-1',
      template: 'single',
      ephemeral: false,
      projectPath: env.projRoot,
      brief: '显式预占 team:domain 并绑定持久 T2',
      members: [{ id: 'g1', profile: 'gpt-expert', sessionKey: 'team:domain' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  env.store.applyRunEvent({
    runId: cTeam.receipt.runId,
    instanceId: 'inst-eph-lock',
    event: { type: 'bound', binding: { threadId: 'T2' } },
  });
  assert.equal(env.store.getRun(cTeam.receipt.runId).sessionKey, 'team:domain');
  env.store.settleRun({
    runId: cTeam.receipt.runId,
    instanceId: 'inst-eph-lock',
    status: 'unknown',
    reason: 'handle_lost',
  });
  env.store.controlCase({
    input: { action: 'close', requestId: 'rq-team-close', caseId: cTeam.receipt.caseId, expectedRevision: 1 },
  });

  // 另一委托直接指定 T2（及 bare/显式预占+bound T2）一律 BUSY，直到显式 release
  throwsContractError(
    () => env.store.startCase({
      input: {
        requestId: 'rq-steal-t2',
        profile: 'gpt-expert',
        threadId: 'T2',
        projectPath: env.projRoot,
        prompt: '试图复用未释放 T2',
      },
      project: { projectId: 'p1', root: env.projRoot },
    }),
    ERROR_CODES.BUSY,
  );
  const cOther = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-other-explicit',
      template: 'single',
      ephemeral: false,
      projectPath: env.projRoot,
      brief: '持其他预占键但试图绑定同 T2',
      members: [{ id: 'g2', profile: 'gpt-expert', sessionKey: 'team:other' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  throwsContractError(
    () => env.store.applyRunEvent({
      runId: cOther.receipt.runId,
      instanceId: 'inst-eph-lock',
      event: { type: 'bound', binding: { threadId: 'T2' } },
    }),
    ERROR_CODES.BUSY,
  );

  // release 后解除 T2 与 team:domain 占位，允许新委托使用 T2
  env.store.controlCase({
    input: { action: 'release', requestId: 'rq-team-rel', caseId: cTeam.receipt.caseId, expectedRevision: 2, runId: cTeam.receipt.runId, confirmedStopped: true },
  });
  const cReuseT2 = env.store.startCase({
    input: {
      requestId: 'rq-reuse-t2-ok',
      profile: 'gpt-expert',
      threadId: 'T2',
      projectPath: env.projRoot,
      prompt: 'release 后允许复用 T2',
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  assert.equal(cReuseT2.receipt.accepted, true);
});
