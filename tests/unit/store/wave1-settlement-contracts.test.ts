// tests/unit/store/wave1-settlement-contracts.test.ts — Wave 1 单元测试：事务错误元数据、最小故障结算、跨成员本段故障阻断与 workers.json 非法内置槽局部隔离

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  parseWorkersConfig,
  recommendWorkerAlternatives,
  resolveWorkerSlot,
} from '@ovsr/protocol';
import {
  getImmediateTransactionErrorMeta,
  isProvablyUncommittedSqliteBusy,
  isTransientSqliteBusyError,
  openStore,
} from '@ovsr/store';
import {
  runImmediateTransaction,
  type SqliteDatabaseLike,
  type SqliteStatementLike,
} from '../../../packages/store/src/db-types.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSqliteBusyError(message = 'database is locked'): Error & { errcode: number; code: string } {
  const err = new Error(message) as Error & { errcode: number; code: string };
  err.errcode = 5;
  err.code = 'ERR_SQLITE_ERROR';
  return err;
}

function makeFakeDb(handlers: {
  readonly onExec: (sql: string) => void;
}): SqliteDatabaseLike {
  const stmt: SqliteStatementLike = {
    get: () => undefined,
    all: () => [],
    run: () => ({ changes: 0, lastInsertRowid: 0 }),
  };
  return {
    exec: handlers.onExec,
    prepare: () => stmt,
    close: () => {},
  };
}

test('Wave 1：runImmediateTransaction 精确区分 BEGIN 失败、确认回滚、回滚失败与 COMMIT 不明', () => {
  // 1. BEGIN 失败 -> stage='begin', rollbackState='not_started', uncommittedProven=true
  const beginErr = makeSqliteBusyError('SQLITE_BUSY on BEGIN');
  const dbBeginFail = makeFakeDb({
    onExec: (sql) => {
      if (sql.startsWith('BEGIN')) throw beginErr;
    },
  });
  assert.throws(() => runImmediateTransaction(dbBeginFail, () => 'never'), (e) => e === beginErr);
  const metaBegin = getImmediateTransactionErrorMeta(beginErr);
  assert.deepEqual(metaBegin, {
    stage: 'begin',
    rollbackState: 'not_started',
    uncommittedProven: true,
  });
  assert.equal(isTransientSqliteBusyError(beginErr), true);
  assert.equal(isProvablyUncommittedSqliteBusy(beginErr), true);

  // 2. 事务体抛 SQLITE_BUSY 且 ROLLBACK 成功 -> uncommittedProven=true
  const bodyErr = makeSqliteBusyError('SQLITE_BUSY in body');
  const execLog2: string[] = [];
  const dbBodyRollbackOk = makeFakeDb({
    onExec: (sql) => {
      execLog2.push(sql);
    },
  });
  assert.throws(
    () =>
      runImmediateTransaction(dbBodyRollbackOk, () => {
        throw bodyErr;
      }),
    (e) => e === bodyErr,
  );
  assert.deepEqual(execLog2, ['BEGIN IMMEDIATE;', 'ROLLBACK;']);
  assert.deepEqual(getImmediateTransactionErrorMeta(bodyErr), {
    stage: 'body',
    rollbackState: 'rolled_back',
    uncommittedProven: true,
  });
  assert.equal(isProvablyUncommittedSqliteBusy(bodyErr), true);

  // 3. 事务体抛 SQLITE_BUSY 且 ROLLBACK 失败 -> uncommittedProven=false
  const bodyErr2 = makeSqliteBusyError('SQLITE_BUSY in body 2');
  const rbErr = new Error('rollback io error');
  const dbBodyRollbackFail = makeFakeDb({
    onExec: (sql) => {
      if (sql.startsWith('ROLLBACK')) throw rbErr;
    },
  });
  assert.throws(
    () =>
      runImmediateTransaction(dbBodyRollbackFail, () => {
        throw bodyErr2;
      }),
    (e) => e === bodyErr2,
  );
  const metaRbFail = getImmediateTransactionErrorMeta(bodyErr2);
  assert.equal(metaRbFail?.stage, 'body');
  assert.equal(metaRbFail?.rollbackState, 'rollback_failed');
  assert.equal(metaRbFail?.uncommittedProven, false);
  assert.equal(metaRbFail?.rollbackError, rbErr);
  assert.equal(isProvablyUncommittedSqliteBusy(bodyErr2), false);

  // 4. COMMIT 失败 -> stage='commit', rollbackState='unknown', uncommittedProven=false（绝不重试）
  const commitErr = makeSqliteBusyError('SQLITE_BUSY on COMMIT');
  const execLog4: string[] = [];
  const dbCommitFail = makeFakeDb({
    onExec: (sql) => {
      execLog4.push(sql);
      if (sql.startsWith('COMMIT')) throw commitErr;
    },
  });
  assert.throws(() => runImmediateTransaction(dbCommitFail, () => 'ok'), (e) => e === commitErr);
  assert.deepEqual(execLog4, ['BEGIN IMMEDIATE;', 'COMMIT;', 'ROLLBACK;']);
  const metaCommit = getImmediateTransactionErrorMeta(commitErr);
  assert.equal(metaCommit?.stage, 'commit');
  assert.equal(metaCommit?.rollbackState, 'unknown');
  assert.equal(metaCommit?.uncommittedProven, false);
  assert.equal(isTransientSqliteBusyError(commitErr), true);
  assert.equal(isProvablyUncommittedSqliteBusy(commitErr), false);

  // 5. 业务 ContractError(BUSY / STALE_CONTROL) 绝不被误判为 SQLite 瞬时锁
  const bizBusy = new ContractError(ERROR_CODES.BUSY, 'database is locked', { reason: 'workspace_busy' });
  const bizStale = new ContractError(ERROR_CODES.STALE_CONTROL, 'stale', { reason: 'stale_instance' });
  assert.equal(isTransientSqliteBusyError(bizBusy), false);
  assert.equal(isProvablyUncommittedSqliteBusy(bizBusy), false);
  assert.equal(isTransientSqliteBusyError(bizStale), false);
});

test('Wave 1：commitSettlementFallback 留全锁不退预算、异实例/终态停写、非 running 段不覆写与轮内子 Run 隔离', async () => {
  const dir = makeTempDir('ovsr-w1-fallback-');
  const repoDir1 = path.join(dir, 'repo1');
  fs.mkdirSync(repoDir1, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    // 1. 单发写 Run（含写锁、sessionKey、memoryKey）落最小故障结算 -> 留全锁、不退预算、切案 waiting/fault
    const started = store.startCase({
      requestId: 'req-fb-1',
      instanceId: 'sc-fb-1',
      projectId: 'proj-fb',
      projectRoot: repoDir1,
      frozenCwd: repoDir1,
      workspace: {
        cwd: repoDir1,
        cwdRel: '.',
        checkoutKey: `direct:${repoDir1}`,
        checkoutRoot: repoDir1,
        repoKey: `repo:${repoDir1}`,
        gitState: 'non_git',
      },
      title: 'fallback test',
      brief: 'test',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      canonicalIntent: 'fb-1',
      sessionKey: 'agy-dir:fb-case:m1',
      memoryKey: 'hermes-mem:fb:m1',
      maxRuns: 3,
    });

    const beforeCase = store.queryCaseStatus(started.caseId)!;
    assert.equal(beforeCase.remainingRuns, 2);

    // 异实例调用 -> 停止写入
    const wrongInst = store.commitSettlementFallback({
      runId: started.runId,
      instanceId: 'sc-other',
    });
    assert.equal(wrongInst.applied, false);
    assert.equal(store.queryRunStatus(started.runId)!.status, 'starting');

    // 本实例最小故障结算
    const fb = store.commitSettlementFallback({
      runId: started.runId,
      instanceId: 'sc-fb-1',
      diagnosticMessage: 'sqlite busy after retry',
    });
    assert.equal(fb.applied, true);
    assert.equal(fb.runStatus, 'unknown');
    assert.equal(fb.reason, 'settlement_failed');
    assert.equal(fb.caseState, 'waiting');
    assert.equal(fb.transitionedCase, true);
    assert.equal(fb.deferredCaseTransition, false);

    const runDetail = store.queryRunDetail(started.runId)!;
    assert.equal(runDetail.status, 'unknown');
    assert.equal(runDetail.reason, 'settlement_failed');
    assert.equal(runDetail.releasedAt, null);
    assert.equal(runDetail.sessionKey, 'agy-dir:fb-case:m1');
    assert.equal(runDetail.memoryKey, 'hermes-mem:fb:m1');
    assert.equal(runDetail.workspace?.writerRunId, started.runId);
    assert.equal(runDetail.result?.['settlementFallback'], true);

    const afterCase = store.queryCaseStatus(started.caseId)!;
    assert.equal(afterCase.state, 'waiting');
    assert.equal(afterCase.remainingRuns, 2, '最小故障结算绝不退还预算');
    assert.equal(afterCase.exit?.class, 'fault');
    assert.equal(afterCase.exit?.reason, 'settlement_failed');
    assert.deepEqual(afterCase.unresolvedRunIds, [started.runId]);

    // 已终态再次调用 -> 停止写入
    const replay = store.commitSettlementFallback({
      runId: started.runId,
      instanceId: 'sc-fb-1',
    });
    assert.equal(replay.applied, false);
    assert.equal(store.queryCaseStatus(started.caseId)!.revision, afterCase.revision);

    // 2. 轮内子 Run 最小故障结算 -> 仅结子 Run 并返回 parentRunId，绝不改写 Case
    const repoDir2 = path.join(dir, 'repo2');
    fs.mkdirSync(repoDir2, { recursive: true });
    const multi = store.startMultiMemberCase({
      requestId: 'req-fb-inline',
      instanceId: 'sc-fb-1',
      projectId: 'proj-fb-2',
      projectRoot: repoDir2,
      frozenCwd: repoDir2,
      workspace: {
        cwd: repoDir2,
        cwdRel: '.',
        checkoutKey: `direct:${repoDir2}`,
        checkoutRoot: repoDir2,
        repoKey: `repo:${repoDir2}`,
        gitState: 'non_git',
      },
      planInput: {
        template: 'review_loop',
        title: 'inline fb',
        brief: 'inline fb',
        members: [
          { id: 'm1', role: 'author', access: 'write', workerId: 'worker', adapter: 'agy-acp', canAsk: ['adv'] },
          { id: 'adv', role: 'advisor', access: 'read', workerId: 'heavy-worker', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    const parentRunId = multi.runIds[0]!;
    const inlineRes = store.reserveInlinePeerAsk({
      childRunId: 'run-inline-fb-child',
      caseId: multi.caseId,
      segment: 1,
      parentRunId,
      parentMemberId: 'm1',
      instanceId: 'sc-fb-1',
      toMemberId: 'adv',
      toAdapter: 'agy-acp',
      workspaceId: null,
      question: 'check?',
      inlineSeq: 1,
      parentStage: 'implement',
    });

    const childFb = store.commitSettlementFallback({
      runId: inlineRes.childRunId,
      instanceId: 'sc-fb-1',
    });
    assert.equal(childFb.applied, true);
    assert.equal(childFb.isInlinePeerChild, true);
    assert.equal(childFb.parentRunId, parentRunId);
    assert.equal(childFb.transitionedCase, false);
    assert.equal(childFb.caseState, 'running');
    assert.equal(store.queryCaseStatus(multi.caseId)!.state, 'running');
    assert.equal(store.queryRunStatus(inlineRes.childRunId)!.status, 'unknown');
    assert.equal(store.queryRunStatus(inlineRes.childRunId)!.releasedAt, null);

    // 3. Case 已切入 waiting 后，在途 Run 落最小故障结算绝不覆写已等待 Case
    const beforeWaitRev = store.queryCaseStatus(multi.caseId)!.revision;
    const { DatabaseSync } = await import('node:sqlite');
    const rwWait = new DatabaseSync(path.join(dir, 'overseer-v4.sqlite'));
    try {
      rwWait
        .prepare(`UPDATE cases SET state = 'waiting', reason = 'manual_stop', revision = ? WHERE id = ?`)
        .run(beforeWaitRev + 1, multi.caseId);
    } finally {
      rwWait.close();
    }
    const parentFb = store.commitSettlementFallback({
      runId: parentRunId,
      instanceId: 'sc-fb-1',
    });
    assert.equal(parentFb.applied, true);
    assert.equal(parentFb.transitionedCase, false);
    assert.equal(store.queryCaseStatus(multi.caseId)!.state, 'waiting');
    assert.equal(store.queryCaseStatus(multi.caseId)!.revision, beforeWaitRev + 1);
    assert.equal(store.queryCaseStatus(multi.caseId)!.reason, 'manual_stop');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 1：跨成员本段故障阻断保留兄弟自身事实、阻断广播/续派/误退 hold，最后一个非轮内兄弟切案 waiting/fault', async () => {
  const dir = makeTempDir('ovsr-w1-segfault-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    const started = store.startMultiMemberCase({
      requestId: 'req-sf-1',
      instanceId: 'sc-sf-1',
      projectId: 'proj-sf',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: {
        cwd: dir,
        cwdRel: '.',
        checkoutKey: `direct:${dir}`,
        checkoutRoot: dir,
        repoKey: `repo:${dir}`,
        gitState: 'non_git',
      },
      planInput: {
        template: 'consult',
        title: '3-seat consult',
        brief: 'consult brief',
        independentReview: false,
        members: [
          { id: 'm1', role: 'advisor', access: 'read', workerId: 'worker', adapter: 'agy-acp' },
          { id: 'm2', role: 'advisor', access: 'read', workerId: 'heavy-worker', adapter: 'agy-acp' },
          { id: 'm3', role: 'advisor', access: 'read', workerId: 'agy-expert', adapter: 'agy-acp' },
        ],
      },
    });
    assert.equal(started.runIds.length, 3);
    const [run1, run2, run3] = started.runIds;
    const detailBefore = store.queryCaseDetail(started.caseId)!;
    const solicitId = detailBefore.currentQ;

    // 1. m1 结算失败进入最小故障结算 -> 尚有 m2/m3 在途，延迟切案
    const fb1 = store.commitSettlementFallback({
      runId: run1!,
      instanceId: 'sc-sf-1',
    });
    assert.equal(fb1.applied, true);
    assert.equal(fb1.deferredCaseTransition, true);
    assert.equal(fb1.transitionedCase, false);
    assert.equal(store.queryCaseStatus(started.caseId)!.state, 'running');

    // 2. m2 正常完成 -> 保留 m2 自身 reply 事实，但阻断 planAdvance（绝不调用），因 m3 仍在途暂不切案
    let planAdvanceCalledOnM2 = false;
    const s2 = store.settleRunAndAdvanceWithSavepoint({
      runId: run2!,
      instanceId: 'sc-sf-1',
      status: 'completed',
      reply: { refPostId: solicitId, payload: { summary: 'm2 answer' } },
      planAdvance: () => {
        planAdvanceCalledOnM2 = true;
        return {
          broadcast: { kind: 'gather', refPostId: solicitId, payload: { forbidden: true } },
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({
              class: 'converged',
              reason: 'consult_gathered',
              anchor: { stage: 'consult', solicitPostId: solicitId },
            }),
          },
        };
      },
    });
    assert.equal(planAdvanceCalledOnM2, false, '存在本段故障结算时必须阻断 planAdvance');
    assert.equal(s2.runStatus, 'completed');
    assert.ok(s2.replyPostId !== null, '必须保留兄弟自身 reply 结算事实');
    assert.equal(s2.broadcastPostId, null);
    assert.equal(s2.caseState, 'running', '仍有活跃兄弟 m3 时暂不切案');

    // 3. m3（最后一个非轮内兄弟）正常完成 -> 保留自身 reply，阻断 planAdvance 与广播/续派/误退 hold，收口切案至 waiting/fault
    let planAdvanceCalledOnM3 = false;
    const s3 = store.settleRunAndAdvanceWithSavepoint({
      runId: run3!,
      instanceId: 'sc-sf-1',
      status: 'completed',
      reply: { refPostId: solicitId, payload: { summary: 'm3 answer' } },
      planAdvance: () => {
        planAdvanceCalledOnM3 = true;
        return {
          refundAskPostIds: [999],
          broadcast: { kind: 'gather', refPostId: solicitId, payload: { forbidden: true } },
        };
      },
    });
    assert.equal(planAdvanceCalledOnM3, false);
    assert.equal(s3.runStatus, 'completed');
    assert.ok(s3.replyPostId !== null);
    assert.equal(s3.broadcastPostId, null);
    assert.deepEqual(s3.reservedRunIds, []);
    assert.equal(s3.caseState, 'waiting');
    assert.equal(s3.exitFact?.class, 'fault');
    assert.equal(s3.exitFact?.reason, 'settlement_failed');
    assert.equal(s3.exitFact?.anchor.sourceRunId, run1);

    const finalDetail = store.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!;
    assert.equal(finalDetail.posts.filter((p) => p.kind === 'gather').length, 0, '严禁产出任何广播帖');
    assert.equal(finalDetail.posts.filter((p) => p.kind === 'reply').length, 2, 'm2 与 m3 的 reply 事实必须完整保留');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 1（B1/B2/B6 回归）：故障优先级高于结算期停止、已 release 的同段 unknown 仍阻断退 hold、且 SQLITE_LOCKED 不误判为 BUSY', async () => {
  // B6：结构化 errcode=6 / code=SQLITE_LOCKED 绝不误判为 SQLITE_BUSY
  assert.equal(
    isTransientSqliteBusyError(Object.assign(new Error('database table is locked'), { errcode: 6 })),
    false,
  );
  assert.equal(
    isTransientSqliteBusyError(Object.assign(new Error('database is locked'), { code: 'SQLITE_LOCKED' })),
    false,
  );
  assert.equal(
    isTransientSqliteBusyError(Object.assign(new Error('busy'), { errcode: 5 })),
    true,
  );

  // B1：m1 已落 settlement_failed，m2/m3 进入 stopping；m2 带 stoppedDuringSettlement 结算须服从故障优先级且等最后兄弟 m3 切 waiting/fault
  const dir1 = makeTempDir('ovsr-w1-b1-');
  const store1 = await openStore(path.join(dir1, 'overseer-v4.sqlite'));
  try {
    const started = store1.startMultiMemberCase({
      requestId: 'req-b1-1',
      instanceId: 'sc-b1',
      projectId: 'proj-b1',
      projectRoot: dir1,
      frozenCwd: dir1,
      workspace: {
        cwd: dir1,
        cwdRel: '.',
        checkoutKey: `direct:${dir1}`,
        checkoutRoot: dir1,
        repoKey: `repo:${dir1}`,
        gitState: 'non_git',
      },
      planInput: {
        template: 'consult',
        title: 'b1 stop vs fault',
        brief: 'b1 stop vs fault',
        members: [
          { id: 'm1', role: 'expert', access: 'read', workerId: 'worker', adapter: 'agy-acp' },
          { id: 'm2', role: 'expert', access: 'read', workerId: 'heavy-worker', adapter: 'agy-acp' },
          { id: 'm3', role: 'expert', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    });
    const [r1, r2, r3] = started.runIds;
    store1.commitSettlementFallback({ runId: r1!, instanceId: 'sc-b1', reason: 'settlement_failed' });
    store1.markStopping({ runId: r2!, instanceId: 'sc-b1' });
    store1.markStopping({ runId: r3!, instanceId: 'sc-b1' });

    const s2 = store1.settleRunAndAdvanceWithSavepoint({
      runId: r2!,
      instanceId: 'sc-b1',
      status: 'completed',
      stoppedDuringSettlement: true,
    });
    assert.equal(s2.caseState, 'running', '存在仍在 stopping 的兄弟 m3 时绝不可提前切案');

    const s3 = store1.settleRunAndAdvanceWithSavepoint({
      runId: r3!,
      instanceId: 'sc-b1',
      status: 'cancelled',
      stoppedDuringSettlement: true,
    });
    assert.equal(s3.caseState, 'waiting');
    assert.equal(s3.exitFact?.class, 'fault');
    assert.equal(s3.exitFact?.reason, 'settlement_failed', '故障优先级必须高于 stopped_during_settlement');
  } finally {
    store1.close();
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // B2 + 真实 hold 余额：m1 落普通 unknown 并显式 release 后，m2 结算仍被本段故障阻断，真实 returnHold 与 remainingRuns 不被误退
  const dir2 = makeTempDir('ovsr-w1-b2-');
  const store2 = await openStore(path.join(dir2, 'overseer-v4.sqlite'));
  try {
    const started = store2.startMultiMemberCase({
      requestId: 'req-b2-1',
      instanceId: 'sc-b2',
      projectId: 'proj-b2',
      projectRoot: dir2,
      frozenCwd: dir2,
      workspace: {
        cwd: dir2,
        cwdRel: '.',
        checkoutKey: `direct:${dir2}`,
        checkoutRoot: dir2,
        repoKey: `repo:${dir2}`,
        gitState: 'non_git',
      },
      planInput: {
        template: 'salon',
        startMode: 'sequential',
        maxRuns: 10,
        title: 'b2 released unknown blocks hold refund',
        brief: 'b2 released unknown blocks hold refund',
        members: [
          { id: 'm1', role: 'expert', access: 'read', workerId: 'worker', adapter: 'agy-acp', canAsk: ['m2', 'm3'] },
          { id: 'm2', role: 'expert', access: 'read', workerId: 'heavy-worker', adapter: 'agy-acp' },
          { id: 'm3', role: 'expert', access: 'read', workerId: 'gpt-expert', adapter: 'codex-gpt' },
        ],
      },
    });
    const m1Run = started.runIds[0]!;
    const askSettle = store2.settleRunAndAdvanceWithSavepoint({
      runId: m1Run,
      instanceId: 'sc-b2',
      status: 'completed',
      planAdvance: () => ({
        isIntermediatePeerAction: true,
        reserve: {
          kind: 'ask_peer',
          stage: 'salon_turn',
          triggerPost: { kind: 'question', fromMember: 'm1', toMembers: ['m2', 'm3'], payload: { question: 'q' } },
          runs: [
            { memberId: 'm2', role: 'expert', adapter: 'agy-acp', purpose: 'consult', access: 'read', input: { turnContext: { stage: 'salon_turn', via: 'ask_reply' } } },
            { memberId: 'm3', role: 'expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read', input: { turnContext: { stage: 'salon_turn', via: 'ask_reply' } } },
          ],
          returnHoldCount: 1,
        },
      }),
    });
    const [askRunM2, askRunM3] = askSettle.reservedRunIds;
    const askPostId = store2.queryRunDetail(askRunM2!, 'internal_gather')!.triggerPostId!;
    const beforeRemaining = store2.queryCaseStatus(started.caseId)!.remainingRuns;
    const beforeHolds = store2.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!.returnHolds;
    assert.ok(beforeHolds[String(askPostId)] === 1, '必须建立真实 returnHold');

    // m2 落普通 unknown，随后显式 release（解除占位但不改变同段终态故障事实）
    store2.settleRunAndAdvanceWithSavepoint({
      runId: askRunM2!,
      instanceId: 'sc-b2',
      status: 'unknown',
      reason: 'connection_lost',
    });
    store2.releaseRun({
      requestId: 'req-b2-rel',
      caseId: started.caseId,
      runId: askRunM2!,
      expectedRevision: store2.queryCaseStatus(started.caseId)!.revision,
      note: 'confirmed stopped',
    });

    // m3 随后正常完成：即使 m2 已 release，本段仍须阻断 planAdvance 且绝不退还真实 hold 或 remainingRuns
    let planCalled = false;
    const s3 = store2.settleRunAndAdvanceWithSavepoint({
      runId: askRunM3!,
      instanceId: 'sc-b2',
      status: 'completed',
      reply: { refPostId: askPostId, payload: { summary: 'm3 reply' } },
      planAdvance: () => {
        planCalled = true;
        return { refundAskPostIds: [askPostId] };
      },
    });
    assert.equal(planCalled, false, '同段已 release 的 unknown 仍须阻断 planAdvance');
    assert.equal(s3.caseState, 'waiting');
    assert.equal(s3.exitFact?.reason, 'run_unknown');
    assert.equal(store2.queryCaseStatus(started.caseId)!.remainingRuns, beforeRemaining, '严禁退还预算');
    assert.equal(
      store2.queryCaseDetailAllPosts(started.caseId, { viewer: 'internal_gather' })!.returnHolds[String(askPostId)],
      1,
      '严禁误删真实 returnHold',
    );
  } finally {
    store2.close();
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('Wave 1：workers.json v1/v2 非法内置槽禁用保活（worker_disabled）与局部隔离（worker_config_invalid）', () => {
  // v2：显式 enabled:false + 非法字段 -> 保留禁用与诊断，派发报 worker_disabled；未禁用 + 非法字段 -> 局部隔离报 worker_config_invalid
  const v2 = parseWorkersConfig({
    schemaVersion: 2,
    revision: 9,
    slots: {
      worker: { enabled: false, unknownKey: true },
      'heavy-worker': { adapter: 'codex-gpt', inlinePeer: true },
      'agy-expert': { adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'high' },
    },
  });

  assert.equal(v2.slots.worker.enabled, false);
  assert.equal(v2.slots.worker.explicitlyDisabled, true);
  assert.equal(v2.slots.worker.invalidReason, 'unknown_slot_field:unknownKey');
  assert.throws(
    () => resolveWorkerSlot(v2, 'worker'),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'worker_disabled',
  );

  assert.equal(v2.slots['heavy-worker'].enabled, false);
  assert.equal(v2.slots['heavy-worker'].explicitlyDisabled, undefined);
  assert.equal(v2.slots['heavy-worker'].invalidReason, 'inline_peer_unsupported');
  assert.equal(v2.slots['heavy-worker'].model, null);
  assert.throws(
    () => resolveWorkerSlot(v2, 'heavy-worker'),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'worker_config_invalid' &&
      err.details?.['invalidReason'] === 'inline_peer_unsupported',
  );

  // 其余合法槽位继续正常可用，且非法/禁用槽位均不进入 alternatives
  assert.equal(resolveWorkerSlot(v2, 'agy-expert').model, 'gemini-4-neon');
  assert.equal(resolveWorkerSlot(v2, 'gpt-expert').adapter, 'codex-gpt');
  const v2Alts = recommendWorkerAlternatives(v2, 'agy-expert', {
    'agy-acp': true,
    'codex-gpt': true,
    'hermes-acp': true,
  });
  assert.deepEqual(v2Alts, ['gpt-expert']);

  // v1 内存归一化同样覆盖禁用保活与局部隔离
  const v1 = parseWorkersConfig({
    schemaVersion: 1,
    revision: 2,
    slots: {
      worker: { enabled: false, adapter: 'codex-gpt' },
      'heavy-worker': { model: 'gemini-4-neon' },
      'agy-expert': { model: 'gemini-4-carbon', effort: 'high' },
    },
  });
  assert.equal(v1.normalizedFromV1, true);
  assert.equal(v1.slots.worker.enabled, false);
  assert.equal(v1.slots.worker.explicitlyDisabled, true);
  assert.equal(v1.slots.worker.invalidReason, 'v1_field_unsupported:adapter');
  assert.throws(
    () => resolveWorkerSlot(v1, 'worker'),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'worker_disabled',
  );

  assert.equal(v1.slots['heavy-worker'].enabled, false);
  assert.equal(v1.slots['heavy-worker'].invalidReason, 'v1_model_effort_must_be_paired');
  assert.throws(
    () => resolveWorkerSlot(v1, 'heavy-worker'),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'worker_config_invalid',
  );

  assert.equal(resolveWorkerSlot(v1, 'agy-expert').model, 'gemini-4-carbon');
  const v1Alts = recommendWorkerAlternatives(v1, 'agy-expert', {
    'agy-acp': true,
    'codex-gpt': true,
  });
  assert.deepEqual(v1Alts, ['gpt-expert']);
});

test('queryArtifactView 与 queryReconcileTarget：未知 runId 抛 NOT_FOUND/run_not_found，合法 runId 正常返回', async () => {
  const dir = makeTempDir('ovsr-run-not-found-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const runsDir = path.join(dir, 'runs');
  const store = await openStore(dbPath);
  try {
    // 1. 未知 runId：两路入口均须返回 NOT_FOUND 且 reason='run_not_found'
    assert.throws(
      () => store.queryArtifactView({ runId: 'run-does-not-exist', kind: 'report', runsDir }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.NOT_FOUND &&
        err.reason === 'run_not_found',
    );
    assert.throws(
      () => store.queryReconcileTarget('run-does-not-exist'),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.NOT_FOUND &&
        err.reason === 'run_not_found',
    );

    // 2. 合法 runId：确认 report 读取与 reconcile 目标核验均正常返回（防假绿）
    const normRoot = dir.replaceAll('\\', '/');
    const started = store.createWorkerDispatch({
      requestId: 'req-valid-run-nf',
      instanceId: 'sc-nf-1',
      projectId: 'proj-nf-1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: {
        cwd: normRoot,
        cwdRel: '.',
        checkoutRoot: normRoot,
        checkoutKey: `dir:${normRoot.toLowerCase()}`,
        repoKey: `dir:${normRoot.toLowerCase()}`,
        gitState: 'non_git',
      },
      title: '有效运行核验',
      brief: '验证 queryArtifactView 与 queryReconcileTarget 正常路径',
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      keep: true,
    });
    store.markStarted({
      runId: started.runId,
      instanceId: 'sc-nf-1',
      turnId: 'turn-nf-1',
      binding: { threadId: 'thr-nf-1', turnId: 'turn-nf-1' },
    });
    const runArtifactDir = path.join(runsDir, started.runId);
    fs.mkdirSync(runArtifactDir, { recursive: true });
    const reportPath = path.join(runArtifactDir, 'report.md');
    fs.writeFileSync(reportPath, '# valid report\n', 'utf8');
    store.commitRunSettlementAndAdvance({
      runId: started.runId,
      instanceId: 'sc-nf-1',
      status: 'completed',
      result: { summary: 'ok', reportPath },
    });

    const artifact = store.queryArtifactView({ runId: started.runId, kind: 'report', runsDir });
    assert.equal(artifact.runId, started.runId);
    assert.equal(artifact.kind, 'report');
    assert.equal(artifact.content, '# valid report\n');
    assert.equal(artifact.reason, null);

    const reconcileTarget = store.queryReconcileTarget(started.runId);
    assert.equal(reconcileTarget.runId, started.runId);
    assert.equal(reconcileTarget.threadId, 'thr-nf-1');
    assert.equal(reconcileTarget.turnId, 'turn-nf-1');
    assert.equal(reconcileTarget.status, 'completed');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
