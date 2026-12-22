// tests/unit/store/transactions-queries.test.mjs — 预算预留/退回、单事务原子回滚、项目/历史/游标分页与 30+30 零 N+1 查询性能守卫。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { ensureCaseSchema } from '../../../src/store/cases-schema.mjs';
import { createCasesDomain } from '../../../src/store/cases.mjs';
import { createPostsDomain } from '../../../src/store/posts.mjs';
import { throwsContractError } from '../../support/asserts.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createStoreFixture } from './_fixture.mjs';

test('return_holds_json 预算预留、超额整笔回滚、返航不双扣、refundBudget 退回与 unknown 不退', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-budget' });
  const c1 = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-budget-1',
      template: 'consult',
      projectPath: env.projRoot,
      brief: '预算预留与退回',
      maxRuns: 6,
      members: [
        { id: 'h1', profile: 'custom-hermes', adapter: 'hermes-acp' },
        { id: 'g1', profile: 'gpt-expert' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c1.receipt.caseId;

  // 问 1 人 + returnHold=1 共扣 2（6 -> 4）
  const askPost = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    fromMember: 'h1',
    toMembers: ['g1'],
    payload: { question: '请核实契约' },
  });
  const rsv = env.store.reserveRuns({
    caseId,
    triggerPostId: askPost.id,
    runs: [{ memberId: 'g1', purpose: 'research', access: 'read' }],
    returnHoldForPostId: askPost.id,
    returnHoldCount: 1,
    instanceId: 'inst-budget',
  });
  assert.equal(rsv.remainingRuns, 4);
  assert.deepEqual(rsv.returnHolds, { [String(askPost.id)]: 1 });

  // 超额预留整笔回滚
  throwsContractError(
    () => env.store.reserveRuns({
      caseId,
      triggerPostId: askPost.id,
      runs: [
        { memberId: 'h1', purpose: 'research', access: 'read' },
        { memberId: 'g1', purpose: 'research', access: 'read' },
        { memberId: 'h1', purpose: 'research', access: 'read' },
        { memberId: 'g1', purpose: 'research', access: 'read' },
      ],
      returnHoldForPostId: 999,
      returnHoldCount: 1,
      instanceId: 'inst-budget',
    }),
    ERROR_CODES.INVALID_INPUT,
  );
  assert.equal(env.store.getCase(caseId).remainingRuns, 4);

  // 使用 return_holds 返航续跑：不双扣并清空 hold 键
  const retPost = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    fromMember: 'g1',
    toMembers: ['h1'],
    refPostId: askPost.id,
    payload: { returnFromAsk: askPost.id },
  });
  const retRsv = env.store.reserveRuns({
    caseId,
    triggerPostId: retPost.id,
    runs: [{ memberId: 'h1', purpose: 'research', access: 'read' }],
    useReturnHoldPostId: askPost.id,
    instanceId: 'inst-budget',
  });
  assert.equal(retRsv.remainingRuns, 4);
  assert.deepEqual(retRsv.returnHolds, {});

  // 显式 refundBudget(refundHold:true) 全退（4 -> 2 -> 4）
  const ask2 = env.store.posts.appendSolicit({ caseId, segment: 1, fromMember: 'h1', toMembers: ['g1'], payload: { q: 2 } });
  const rsv2 = env.store.reserveRuns({
    caseId,
    triggerPostId: ask2.id,
    runs: [{ memberId: 'g1', purpose: 'research', access: 'read' }],
    returnHoldForPostId: ask2.id,
    returnHoldCount: 1,
    instanceId: 'inst-budget',
  });
  assert.equal(rsv2.remainingRuns, 2);
  const refund = env.store.refundBudget({ caseId, amount: 1, holdPostId: ask2.id, refundHold: true });
  assert.equal(refund.remainingRuns, 4);
  assert.deepEqual(refund.returnHolds, {});

  // refundHold:false 仅清除 hold 不退额（4 -> 2 -> 2）
  const ask3 = env.store.posts.appendSolicit({ caseId, segment: 1, fromMember: 'h1', toMembers: ['g1'], payload: { q: 3 } });
  env.store.reserveRuns({
    caseId,
    triggerPostId: ask3.id,
    runs: [{ memberId: 'g1', purpose: 'research', access: 'read' }],
    returnHoldForPostId: ask3.id,
    returnHoldCount: 1,
    instanceId: 'inst-budget',
  });
  const noRefundHold = env.store.refundBudget({ caseId, amount: 0, holdPostId: ask3.id, refundHold: false });
  assert.equal(noRefundHold.remainingRuns, 2);
  assert.equal(noRefundHold.refunded, 0);
  assert.deepEqual(noRefundHold.returnHolds, {});

  // settleRun(failed, preStartBlocked:true, returnHoldPostId) 连同 hold 一起退回（2 -> 0 -> 2）
  const ask4 = env.store.posts.appendSolicit({ caseId, segment: 1, fromMember: 'h1', toMembers: ['g1'], payload: { q: 4 } });
  const rsv4 = env.store.reserveRuns({
    caseId,
    triggerPostId: ask4.id,
    runs: [{ memberId: 'g1', purpose: 'research', access: 'read' }],
    returnHoldForPostId: ask4.id,
    returnHoldCount: 1,
    instanceId: 'inst-budget',
  });
  env.store.settleRun({
    runId: rsv4.runs[0].id,
    instanceId: 'inst-budget',
    status: 'failed',
    preStartBlocked: true,
    returnHoldPostId: ask4.id,
  });
  const afterPreStart = env.store.getCase(caseId);
  assert.equal(afterPreStart.remainingRuns, 2);
  assert.deepEqual(afterPreStart.returnHolds, {});

  // unknown 即使显式传 refundBudget=true 与 preStartBlocked=true 也绝不退回
  const ask5 = env.store.posts.appendSolicit({ caseId, segment: 1, fromMember: 'h1', toMembers: ['g1'], payload: { q: 5 } });
  const rsv5 = env.store.reserveRuns({
    caseId,
    triggerPostId: ask5.id,
    runs: [{ memberId: 'g1', purpose: 'research', access: 'read' }],
    returnHoldForPostId: ask5.id,
    returnHoldCount: 1,
    instanceId: 'inst-budget',
  });
  env.store.settleRun({
    runId: rsv5.runs[0].id,
    instanceId: 'inst-budget',
    status: 'unknown',
    refundBudget: true,
    preStartBlocked: true,
    returnHoldPostId: ask5.id,
  });
  const afterUnknown = env.store.getCase(caseId);
  assert.equal(afterUnknown.remainingRuns, 0);
  assert.deepEqual(afterUnknown.returnHolds, { [String(ask5.id)]: 1 });
});

test('preStartBlocked 退款与写锁释放矩阵（none/bound + preStartBlocked vs 未标记 vs unknown）', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-psb' });
  const refundMatrix = [
    { key: 'none-psb', sendState: 'none', status: 'blocked', preStartBlocked: true, expectedRemaining: 3, isWrite: true, expectWriteReleased: true },
    { key: 'bound-psb', sendState: 'bound', status: 'blocked', preStartBlocked: true, expectedRemaining: 3, isWrite: false, expectWriteReleased: false },
    { key: 'bound-nopsb', sendState: 'bound', status: 'blocked', preStartBlocked: false, expectedRemaining: 2, isWrite: false, expectWriteReleased: false },
    { key: 'unknown-norefund', sendState: 'none', status: 'unknown', preStartBlocked: false, expectedRemaining: 2, isWrite: true, expectWriteReleased: false },
  ];
  for (const row of refundMatrix) {
    const cRow = env.store.startCase({
      input: {
        action: 'start',
        requestId: `rq-psb-${row.key}`,
        template: 'single',
        maxRuns: 3,
        projectPath: env.projRoot,
        brief: `退款矩阵 ${row.key}`,
        members: [{ id: 'm1', profile: row.sendState === 'bound' ? 'gpt-expert' : 'worker' }],
      },
      project: { projectId: 'p1', root: env.projRoot },
    });
    assert.equal(env.store.getCase(cRow.receipt.caseId).remainingRuns, 2);
    if (row.sendState === 'bound') {
      env.store.applyRunEvent({
        runId: cRow.receipt.runId,
        instanceId: 'inst-psb',
        event: { type: 'bound', binding: { threadId: `thr-psb-${row.key}` } },
      });
      assert.equal(env.store.getRun(cRow.receipt.runId).sendState, 'bound');
    }
    const settledRow = env.store.settleRun({
      runId: cRow.receipt.runId,
      instanceId: 'inst-psb',
      status: row.status,
      reason: row.status === 'unknown' ? 'process_still_alive' : 'busy',
      preStartBlocked: row.preStartBlocked,
    });
    assert.equal(env.store.getCase(cRow.receipt.caseId).remainingRuns, row.expectedRemaining, row.key);
    assert.equal(settledRow.releasedWorkspaceWrite, row.expectWriteReleased, row.key);
    const needsRelease = row.isWrite && !row.expectWriteReleased;
    if (needsRelease) {
      assert.equal(env.store.getCase(cRow.receipt.caseId).workspaces[0].writerRunId, cRow.receipt.runId, 'unknown 不得释写锁');
      env.store.controlCase({
        input: { action: 'release', requestId: `rq-psb-rel-${row.key}`, caseId: cRow.receipt.caseId, expectedRevision: 1, runId: cRow.receipt.runId, confirmedStopped: true },
      });
    }
    env.store.controlCase({
      input: { action: 'close', requestId: `rq-psb-cls-${row.key}`, caseId: cRow.receipt.caseId, expectedRevision: needsRelease ? 2 : 1 },
    });
  }
});

test('reserveRuns({ triggerPost }) 单事务原子回滚（零孤儿帖、零 current_q 污染、零误占幂等位且不污染入参）', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-atomic' });

  // 盲审 solicit + 预算不足整事务回滚
  const cBlind = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-atomic-blind',
      template: 'consult',
      maxRuns: 1,
      projectPath: env.projRoot,
      brief: '盲审单事务回滚',
      members: [
        { id: 'r1', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const blindCaseId = cBlind.receipt.caseId;
  const beforeBlind = env.store.getCase(blindCaseId, { viewer: 'internal_gather' });
  assert.throws(
    () => env.store.reserveRuns({
      caseId: blindCaseId,
      segment: 1,
      expectedCaseState: 'running',
      expectedSegment: 1,
      triggerPost: {
        kind: 'solicit',
        fromMember: null,
        toMembers: ['r1', 'r2'],
        payload: { independentReview: true, phase: 'review' },
      },
      runs: [
        { memberId: 'r1', purpose: 'review', access: 'read', adapter: 'agy-acp' },
        { memberId: 'r2', purpose: 'review', access: 'read', adapter: 'agy-acp' },
      ],
      instanceId: 'inst-atomic',
    }),
    (err) => err?.code === ERROR_CODES.INVALID_INPUT && err?.details?.reason === 'budget_exhausted',
  );
  const afterBlindFail = env.store.getCase(blindCaseId, { viewer: 'internal_gather' });
  assert.equal(afterBlindFail.currentQ, beforeBlind.currentQ);
  assert.equal(afterBlindFail.blindReviewPending, false);
  assert.equal(afterBlindFail.remainingRuns, 1);
  assert.equal(afterBlindFail.posts.filter((p) => p.kind === 'solicit').length, 0);
  assert.equal(afterBlindFail.runs.length, 0);

  // ask + returnHoldCount 因 BUSY 回滚不误占 (source_run_id, kind) 幂等位，重试成功后再重复报 duplicate_action
  const cPeer = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-atomic-peer',
      template: 'consult',
      maxRuns: 4,
      projectPath: env.projRoot,
      brief: 'ask 单事务回滚',
      members: [
        { id: 'm1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['m2'] },
        { id: 'm2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const peerCaseId = cPeer.receipt.caseId;
  const initSolicit = env.store.posts.appendSolicit({
    caseId: peerCaseId,
    segment: 1,
    toMembers: ['m1'],
    payload: { phase: 'consult' },
  });
  const m1Run = env.store.reserveRuns({
    caseId: peerCaseId,
    segment: 1,
    triggerPostId: initSolicit.id,
    runs: [{ memberId: 'm1', purpose: 'research', access: 'read', adapter: 'agy-acp', sessionKey: 'sess-atomic-hold' }],
    instanceId: 'inst-atomic',
  }).runs[0];
  const origRunInput = { phase: 'ask_reply', inline: false, question: 'q?' };
  assert.throws(
    () => env.store.reserveRuns({
      caseId: peerCaseId,
      segment: 1,
      expectedCaseState: 'running',
      expectedSegment: 1,
      triggerPost: {
        kind: 'ask',
        fromMember: 'm1',
        toMembers: ['m2'],
        refPostId: initSolicit.id,
        sourceRunId: m1Run.id,
        inputPostIdField: 'askPostId',
        payload: { inline: false, question: 'q?' },
      },
      runs: [{ memberId: 'm2', purpose: 'research', access: 'read', adapter: 'agy-acp', sessionKey: 'sess-atomic-hold', input: origRunInput }],
      instanceId: 'inst-atomic',
      returnHoldCount: 1,
    }),
    (err) => err?.code === ERROR_CODES.BUSY && err?.details?.reason === 'session_key_busy',
  );
  const afterAskFail = env.store.getCase(peerCaseId, { viewer: 'internal_gather' });
  assert.equal(afterAskFail.posts.filter((p) => p.kind === 'ask').length, 0);
  assert.equal(afterAskFail.remainingRuns, 3);
  assert.deepEqual(afterAskFail.returnHolds, {});
  assert.equal(Object.hasOwn(origRunInput, 'askPostId'), false);

  const okAsk = env.store.reserveRuns({
    caseId: peerCaseId,
    segment: 1,
    expectedCaseState: 'running',
    expectedSegment: 1,
    triggerPost: {
      kind: 'ask',
      fromMember: 'm1',
      toMembers: ['m2'],
      refPostId: initSolicit.id,
      sourceRunId: m1Run.id,
      inputPostIdField: 'askPostId',
      payload: { inline: false, question: 'q?' },
    },
    runs: [{ memberId: 'm2', purpose: 'research', access: 'read', adapter: 'agy-acp', sessionKey: 'sess-atomic-free', input: { phase: 'ask_reply' } }],
    instanceId: 'inst-atomic',
    returnHoldCount: 1,
  });
  assert.equal(okAsk.triggerPost.kind, 'ask');
  assert.equal(okAsk.runs[0].triggerPostId, okAsk.triggerPost.id);
  assert.equal(okAsk.runs[0].input.askPostId, okAsk.triggerPost.id);
  assert.equal(okAsk.returnHolds[String(okAsk.triggerPost.id)], 1);
  assert.equal(okAsk.remainingRuns, 1);

  assert.throws(
    () => env.store.reserveRuns({
      caseId: peerCaseId,
      segment: 1,
      triggerPost: {
        kind: 'ask',
        fromMember: 'm1',
        toMembers: ['m2'],
        refPostId: initSolicit.id,
        sourceRunId: m1Run.id,
        inputPostIdField: 'askPostId',
        payload: { inline: false, question: 'q?' },
      },
      runs: [{ memberId: 'm2', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'ask_reply' } }],
      instanceId: 'inst-atomic',
      returnHoldCount: 1,
    }),
    (err) => err?.code === ERROR_CODES.REQUEST_CONFLICT && err?.details?.reason === 'duplicate_action',
  );

  // handover 因 STALE_CONTROL 回滚不落孤儿帖
  const cPaused = env.store.getCase(peerCaseId, { viewer: 'internal_gather' });
  env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-atomic-pause', caseId: peerCaseId, expectedRevision: cPaused.revision },
  });
  throwsContractError(
    () => env.store.reserveRuns({
      caseId: peerCaseId,
      segment: 1,
      expectedCaseState: 'running',
      expectedSegment: 1,
      triggerPost: {
        kind: 'handover',
        fromMember: 'm1',
        toMembers: ['m2'],
        refPostId: initSolicit.id,
        sourceRunId: m1Run.id,
        inputPostIdField: 'handoverPostId',
        payload: { nextStep: 'handoff' },
      },
      runs: [{ memberId: 'm2', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'handover' } }],
      instanceId: 'inst-atomic',
    }),
    ERROR_CODES.STALE_CONTROL,
  );
  assert.equal(env.store.getCase(peerCaseId, { viewer: 'internal_gather' }).posts.filter((p) => p.kind === 'handover').length, 0);
});

test('listProjects 计数与工作树统计、listWorkspaceHistory 与 listWorkspacesForRetention 边界', (t) => {
  const env = createStoreFixture(t, { clockStepMs: 100, autoRecover: true });
  const projRoot = path.join(env.tmpDir, 'proj-a');
  const wtRoot = path.join(env.tmpDir, 'wt-a');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  const created = env.store.startCase({
    actor: { subject: 'desktop', conversationId: 'conv-p' },
    input: {
      requestId: 'req-p-1',
      purpose: 'implement',
      profile: 'worker',
      projectPath: projRoot,
      prompt: '实现功能',
    },
    kind: 'dispatch',
    project: { projectId: 'proj-a', root: projRoot },
  });
  const caseId = created.case.id;
  const runId = created.runs[0].id;

  env.store.bindWorkspace({
    checkoutRoot: wtRoot,
    repoKey: 'git-common:w:\\dev\\proj-a\\.git',
    kind: 'worktree',
    ownerCaseId: caseId,
    writerRunId: runId,
  });

  assert.deepEqual(env.store.getHealthCounts(), { activeRuns: 1, activeCases: 1, waitingCases: 0 });
  assert.equal(env.store.hasActiveRuns(), true);
  env.store.applyRunEvent({
    runId,
    instanceId: env.instanceId,
    event: { type: 'bound', binding: { threadId: 'thr-lease-1' } },
  });
  assert.equal(env.store.getRun(runId).sessionKey, 'codex-thread:thr-lease-1');

  const projRes = env.store.listProjects({ projectPath: projRoot });
  assert.equal(projRes.projects.length, 1);
  assert.equal(projRes.projects[0].activeRunCount, 1);
  assert.equal(projRes.projects[0].activeCaseCount, 1);
  assert.equal(projRes.projects[0].waitingCaseCount, 0);
  assert.equal(projRes.projects[0].worktreeCount, 1);
  assert.equal(projRes.projects[0].activeWorktreeCount, 1);
  assert.equal(projRes.projects[0].occupiedWorktreeCount, 1);
  assert.equal(projRes.projects[0].isFocused, true);

  const history = env.store.listWorkspaceHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].activeRuns, 1);
  assert.equal(history[0].activeCases, 1);
  assert.equal(history[0].waitingCases, 0);

  const retPage = env.store.listWorkspacesForRetention({ limit: 10 });
  const wtItem = retPage.items.find((i) => i.kind === 'worktree');
  assert.ok(wtItem);
  assert.equal(wtItem.ownerCaseId, caseId);
  assert.equal(wtItem.writerRunId, runId);
  assert.equal(wtItem.writerRunStatus, 'starting');
});

test('listBoard 独立 casesNextCursor 分页游标与筛选哈希隔离', (t) => {
  const env = createStoreFixture(t, { clockStepMs: 100, autoRecover: true });
  const projRoot = path.join(env.tmpDir, 'proj-paged');
  fs.mkdirSync(projRoot, { recursive: true });
  const createdIds = [];
  for (let i = 1; i <= 5; i += 1) {
    const res = env.store.startCase({
      actor: { subject: 'desktop', conversationId: 'conv-p' },
      input: {
        action: 'start',
        requestId: `req-page-${i}`,
        template: 'single',
        projectPath: projRoot,
        brief: `任务 ${i}`,
        members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
      project: { projectId: 'proj-paged', root: projRoot },
    });
    createdIds.push(res.case.id);
  }

  const page1 = env.store.listBoard({ scope: 'all', limit: 2 });
  assert.equal(page1.cases.length, 2);
  assert.ok(typeof page1.casesNextCursor === 'string' && page1.casesNextCursor.length > 0);
  assert.ok(typeof page1.nextCursor === 'string' && page1.nextCursor.length > 0);
  assert.notEqual(page1.casesNextCursor, page1.nextCursor);

  const page2 = env.store.listBoard({ scope: 'all', limit: 2, casesCursor: page1.casesNextCursor });
  assert.equal(page2.cases.length, 2);
  assert.ok(typeof page2.casesNextCursor === 'string' && page2.casesNextCursor.length > 0);

  const page3 = env.store.listBoard({ scope: 'all', limit: 2, casesCursor: page2.casesNextCursor });
  assert.equal(page3.cases.length, 1);
  assert.equal(page3.casesNextCursor, null);

  assert.deepEqual(new Set([...page1.cases, ...page2.cases, ...page3.cases].map((c) => c.id)), new Set(createdIds));

  throwsContractError(
    () => env.store.listBoard({ scope: 'conversation', conversationId: 'conv-p', limit: 2, casesCursor: page1.casesNextCursor }),
    ERROR_CODES.STALE_CONTROL,
  );
});

test('30 Case + 30 Run 零 N+1 与热态零新增 db.prepare，LEFT JOIN 列别名隔离且盲审屏蔽一致', (t) => {
  const tmpDir = withTempDir(t, 'ovsr-perf-');
  const runsDir = path.join(tmpDir, 'runs-v4');
  fs.mkdirSync(runsDir, { recursive: true });
  const rawDb = new DatabaseSync(':memory:');
  t.after(() => {
    try { rawDb.close(); } catch {}
  });
  ensureCaseSchema(rawDb);

  let prepareCalls = 0;
  let queryCalls = 0;
  const origPrepare = rawDb.prepare.bind(rawDb);
  rawDb.prepare = (sql) => {
    prepareCalls += 1;
    const stmt = origPrepare(sql);
    const origAll = stmt.all.bind(stmt);
    const origGet = stmt.get.bind(stmt);
    stmt.all = (...args) => {
      queryCalls += 1;
      return origAll(...args);
    };
    stmt.get = (...args) => {
      queryCalls += 1;
      return origGet(...args);
    };
    return stmt;
  };

  let now = 1_700_000_000_000;
  let seq = 0;
  let activeInstanceId = 'inst-perf';
  const ctx = {
    db: rawDb,
    resolvedRunsDir: runsDir,
    clock: () => (now += 10),
    idGenerator: () => `pf-${++seq}`,
    getActiveInstanceId: () => activeInstanceId,
    setActiveInstanceId: (next) => { activeInstanceId = next; },
    isClosed: () => false,
    assertOpen() {},
    withTx(fn) {
      rawDb.exec('BEGIN IMMEDIATE;');
      try {
        const res = fn();
        rawDb.exec('COMMIT;');
        return res;
      } catch (err) {
        try { rawDb.exec('ROLLBACK;'); } catch {}
        throw err;
      }
    },
    close() { rawDb.close(); },
  };
  const postsDomain = createPostsDomain(ctx);
  const casesDomain = createCasesDomain(ctx, postsDomain);
  const store = { ...casesDomain, posts: postsDomain.methods };
  const preparesAfterInit = prepareCalls;

  const caseIds = [];
  let blindRunId = null;
  let blindCaseId = null;
  let sampleRun = null;
  let sampleWs = null;
  for (let i = 0; i < 30; i += 1) {
    const projRoot = path.join(tmpDir, `repo-${i}`);
    const wtRoot = path.join(tmpDir, `wt-${i}`);
    fs.mkdirSync(projRoot, { recursive: true });
    fs.mkdirSync(wtRoot, { recursive: true });
    const created = store.startCase({
      input: {
        action: 'start',
        requestId: `rq-pf-${i}`,
        template: i === 0 ? 'review_loop' : 'single',
        projectPath: projRoot,
        brief: `任务 ${i}`,
        maxRuns: 4,
        members: i === 0
          ? [{ id: 'author', profile: 'worker' }, { id: 'rev', profile: 'gpt-expert' }]
          : [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
      },
      project: { projectId: `proj-${i}`, root: projRoot },
      initialRuns: i === 0 ? [] : undefined,
    });
    const cid = created.case.id;
    caseIds.push(cid);
    if (i === 0) {
      blindCaseId = cid;
      const q = store.posts.appendSolicit({
        caseId: cid,
        segment: 1,
        toMembers: ['rev'],
        payload: { independentReview: true, phase: 'review' },
      });
      const rsv = store.reserveRuns({
        caseId: cid,
        segment: 1,
        triggerPostId: q.id,
        runs: [{ memberId: 'rev', purpose: 'review', access: 'read', adapter: 'codex-gpt' }],
        instanceId: 'inst-perf',
      });
      blindRunId = rsv.runs[0].id;
      const ws = store.bindWorkspace({
        checkoutRoot: wtRoot,
        kind: 'worktree',
        ownerCaseId: cid,
        attachRunId: blindRunId,
        instanceId: 'inst-perf',
      });
      assert.ok(ws.id);
      store.settleRun({
        runId: blindRunId,
        instanceId: 'inst-perf',
        status: 'completed',
        result: { preview: '绝密盲审预览 PF', reportPreview: '绝密报告 PF', reportPath: path.join(runsDir, blindRunId, 'report.md') },
        replyPost: { fromMember: 'rev', refPostId: q.id, payload: { body: '绝密正文 PF' } },
      });
    } else {
      const rid = created.runs[0].id;
      const ws = store.bindWorkspace({
        checkoutRoot: wtRoot,
        kind: 'worktree',
        ownerCaseId: cid,
        attachRunId: rid,
        instanceId: 'inst-perf',
      });
      if (i % 2 === 1) {
        store.settleRun({ runId: rid, instanceId: 'inst-perf', status: 'completed' });
      }
      if (i === 1) {
        sampleRun = store.getRun(rid);
        sampleWs = ws;
      }
    }
  }

  assert.equal(prepareCalls, preparesAfterInit, '初始化完成后首次 startCase 等写路径不应触发新的 db.prepare');
  const pausedForResume = store.controlCase({
    input: { action: 'pause', requestId: 'rq-pf-pause-1', caseId: caseIds[1], expectedRevision: 1 },
  });
  store.controlCase({
    input: { action: 'resume', requestId: 'rq-pf-resume-1', caseId: caseIds[1], expectedRevision: pausedForResume.receipt.revision, next: 'review' },
  });
  assert.equal(prepareCalls, preparesAfterInit, '初始化完成后首次 resume(next=review) 不应触发新的 db.prepare');

  queryCalls = 0;
  const board1 = store.listBoard({ scope: 'all', limit: 30 });
  assert.equal(board1.cases.length, 30);
  assert.equal(board1.runs.length, 30);
  assert.ok(queryCalls <= 5, `首次 30+30 listBoard 查询数应 <= 5，实际 ${queryCalls}`);

  const preparesBeforeWarm = prepareCalls;
  queryCalls = 0;
  const board2 = store.listBoard({ scope: 'all', limit: 30 });
  assert.equal(prepareCalls, preparesBeforeWarm, '热态 listBoard 不应触发新的 db.prepare');
  assert.ok(queryCalls <= 5, `热态 30+30 listBoard 查询数应 <= 5，实际 ${queryCalls}`);

  const joinedSample = board2.runs.find((r) => r.id === sampleRun.id);
  assert.equal(joinedSample.id, sampleRun.id);
  assert.equal(joinedSample.createdAt, sampleRun.createdAt);
  assert.equal(joinedSample.updatedAt, sampleRun.updatedAt);
  assert.equal(joinedSample.worktree, sampleWs.checkoutRoot);
  assert.equal(joinedSample.hasScene, true);
  for (let i = 0; i < 30; i += 1) {
    const c = board2.cases.find((item) => item.id === caseIds[i]);
    assert.equal(c.activeRunCount, i !== 0 && i % 2 === 0 ? 1 : 0, `Case ${i} activeRunCount 不匹配`);
  }

  const maskedInBoard = board2.runs.find((r) => r.id === blindRunId);
  assert.equal(maskedInBoard.blindPending, true);
  assert.equal(maskedInBoard.preview, null);
  assert.equal(maskedInBoard.reportPreview, null);
  assert.equal(maskedInBoard.reportPath, null);
  assert.equal(maskedInBoard.hasReport, false);
  assert.equal(maskedInBoard.canOpenScene, false);
  assert.equal(board2.cases.find((c) => c.id === blindCaseId).blindReviewPending, true);

  store.listCases({ limit: 30 });
  const prepBeforeCases = prepareCalls;
  queryCalls = 0;
  const cases2 = store.listCases({ limit: 30 });
  assert.equal(prepareCalls, prepBeforeCases, '热态 listCases 不应触发新的 db.prepare');
  assert.ok(queryCalls <= 4, `热态 30 listCases 查询数应 <= 4，实际 ${queryCalls}`);
  assert.equal(cases2.cases.find((c) => c.id === blindCaseId).blindReviewPending, true);

  store.listRuns({ limit: 30 });
  const prepBeforeRuns = prepareCalls;
  queryCalls = 0;
  const runs2 = store.listRuns({ limit: 30 });
  assert.equal(prepareCalls, prepBeforeRuns, '热态 listRuns 不应触发新的 db.prepare');
  assert.ok(queryCalls <= 3, `热态 30 listRuns 查询数应 <= 3，实际 ${queryCalls}`);
  assert.equal(runs2.runs.find((r) => r.id === blindRunId).preview, null);

  store.getBoardDetail({ runId: sampleRun.id });
  const prepBeforeDetail = prepareCalls;
  queryCalls = 0;
  const detail2 = store.getBoardDetail({ runId: sampleRun.id });
  assert.equal(prepareCalls, prepBeforeDetail, '热态 getBoardDetail 不应触发新的 db.prepare');
  assert.ok(queryCalls <= 3, `热态 getBoardDetail 查询数应 <= 3，实际 ${queryCalls}`);
  assert.equal(detail2.workspace.id, sampleWs.id);
  assert.equal(detail2.id, sampleRun.id);
  assert.equal(detail2.updatedAt, sampleRun.updatedAt);

  const maskedDetail = store.getBoardDetail({ runId: blindRunId });
  assert.equal(maskedDetail.blindPending, true);
  assert.equal(maskedDetail.preview, null);
  assert.equal(maskedDetail.reportPath, null);
  assert.equal(maskedDetail.hasReport, false);
  assert.equal(maskedDetail.canOpenScene, false);
});

test('getCaseStatus 轻量退出投影与 getCase 一致，且 listWorkspacesForRetention 在 SQL 层过滤 direct 行', (t) => {
  const env = createStoreFixture(t, { clockStepMs: 50, autoRecover: true });
  const directRoot = path.join(env.tmpDir, 'proj-status-direct');
  const wtRoot = path.join(env.tmpDir, 'wt-status-only');
  fs.mkdirSync(directRoot, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-status-1',
      template: 'review_loop',
      maxRuns: 4,
      projectPath: directRoot,
      brief: '轻量状态查询验证',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'rev', role: 'reviewer', profile: 'gpt-expert', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'proj-status', root: directRoot },
  });
  const caseId = c.receipt.caseId;
  // 追加一条 direct workspace 与一条 worktree workspace，验证 retention SQL 仅返回 worktree
  env.store.bindWorkspace({ checkoutRoot: directRoot, kind: 'direct', ownerCaseId: caseId });
  env.store.bindWorkspace({ checkoutRoot: wtRoot, kind: 'worktree', ownerCaseId: caseId });
  const retItems = env.store.listWorkspacesForRetention({ limit: 10 }).items;
  assert.equal(retItems.every((it) => it.kind === 'worktree'), true);
  assert.equal(retItems.some((it) => it.checkoutRoot === directRoot), false);

  const q = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    toMembers: ['rev'],
    payload: { independentReview: true, phase: 'review' },
  });
  const rRun = env.store.reserveRuns({
    caseId,
    segment: 1,
    triggerPostId: q.id,
    runs: [{ memberId: 'rev', purpose: 'review', access: 'read', adapter: 'codex-gpt' }],
    instanceId: env.instanceId,
  }).runs[0];
  env.store.applyRunEvent({
    runId: rRun.id,
    instanceId: env.instanceId,
    event: { type: 'started', activityText: 'BLIND_ACTIVITY_SECRET' },
  });
  const paused = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-status-pause', caseId, expectedRevision: 1 },
  });
  assert.equal(paused.case.state, 'waiting');

  const full = env.store.getCase(caseId);
  const slim = env.store.getCaseStatus(caseId);
  assert.equal(Object.hasOwn(slim, 'posts'), false);
  assert.equal(Object.hasOwn(slim, 'workspaces'), false);
  assert.deepEqual(slim.exit, full.exit);
  assert.equal(slim.state, full.state);
  assert.equal(slim.revision, full.revision);
  assert.equal(slim.segment, full.segment);
  assert.equal(slim.activeRunCount, full.activeRunCount);
  assert.deepEqual(slim.blockingBlind, full.blockingBlind);
  assert.deepEqual(slim.unresolvedRunIds, full.unresolvedRunIds);
  assert.equal(slim.blindReviewPending, full.blindReviewPending);
  assert.equal(JSON.stringify(slim).includes('BLIND_ACTIVITY_SECRET'), false);
});
