// tests/unit/store/protocol-atomic.test.mjs — 单事务原子推进与 SAVEPOINT 回滚、ExitFact 落账与跨 100 帖定向查询、
// recover() 全量空悬兜底与段级唤醒、盲审 hidden vs blockingBlind 拆分及多成员建案原子首轮预留。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '../../../src/shared/contract.mjs';
import { PROTOCOL_VERSION } from '../../../src/shared/protocol.mjs';
import { evaluateEndTurnAction, isBlindReviewPairBlocked } from '../../../src/sidecar/peer.mjs';
import { assertBlindPendingHidden, assertNoLeaks, throwsContractError } from '../../support/asserts.mjs';
import { createStoreFixture } from './_fixture.mjs';

test('commitRunSettlementAndAdvance 单事务原子推进：有效/无效交付区分 current_v、SAVEPOINT 回滚保留广播并落 ExitFact', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-tx' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-tx-1',
      template: 'review_loop',
      maxRuns: 6,
      projectPath: env.projRoot,
      brief: '单事务与 SAVEPOINT 测试',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'gpt-expert', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c.receipt.caseId;
  assert.equal(c.case.config.protocolVersion, PROTOCOL_VERSION);

  const qInit = env.store.posts.appendSolicit({ caseId, segment: 1, toMembers: ['author'], payload: { phase: 'implement' } });
  const i1Run = env.store.reserveRuns({
    caseId,
    segment: 1,
    triggerPostId: qInit.id,
    runs: [{ memberId: 'author', purpose: 'implement', access: 'write' }],
    instanceId: 'inst-tx',
  }).runs[0];

  // 1) 有效交付更新 current_v 并释放写占位
  const v1Res = env.store.commitRunSettlementAndAdvance({
    runId: i1Run.id,
    instanceId: 'inst-tx',
    status: 'completed',
    deliveryPost: { isValidDelivery: true, payload: { phase: 'implement', summary: 'V1' } },
  });
  assert.equal(v1Res.currentVUpdated, true);
  assert.equal(v1Res.releasedWorkspaceWrite, true);
  assert.equal(v1Res.case.currentV, v1Res.post.id);
  const v1Id = v1Res.post.id;

  // 2) 非有效交付（isValidDelivery: false）保留审计帖但不污染 current_v
  const qNoChange = env.store.posts.appendSolicit({ caseId, segment: 1, toMembers: ['author'], payload: { phase: 'rework' } });
  const iNoChange = env.store.reserveRuns({
    caseId,
    segment: 1,
    triggerPostId: qNoChange.id,
    runs: [{ memberId: 'author', purpose: 'implement', access: 'write' }],
    instanceId: 'inst-tx',
  }).runs[0];
  const noChangeRes = env.store.commitRunSettlementAndAdvance({
    runId: iNoChange.id,
    instanceId: 'inst-tx',
    status: 'completed',
    deliveryPost: { isValidDelivery: false, payload: { phase: 'rework', isValidDelivery: false, summary: '无改动' } },
  });
  assert.equal(noChangeRes.postCreated, true);
  assert.equal(noChangeRes.currentVUpdated, false);
  assert.equal(noChangeRes.case.currentV, v1Id);

  // 3) 盲审末答：broadcast(ref_post_id=Q) + SAVEPOINT 内预留因 BUSY 失败 -> 回滚半成品触发帖/Run、保留结算/reply/唯一广播并转 waiting(ExitFact)
  const qBlind = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    toMembers: ['r1', 'r2'],
    payload: { independentReview: true, phase: 'review', deliveryPostId: v1Id },
  });
  const [runR1, runR2] = env.store.reserveRuns({
    caseId,
    segment: 1,
    triggerPostId: qBlind.id,
    runs: [
      { memberId: 'r1', purpose: 'review', access: 'read' },
      { memberId: 'r2', purpose: 'review', access: 'read', sessionKey: 'sess-tx-hold' },
    ],
    instanceId: 'inst-tx',
  }).runs;
  env.store.commitRunSettlementAndAdvance({
    runId: runR1.id,
    instanceId: 'inst-tx',
    status: 'completed',
    replyPost: { fromMember: 'r1', refPostId: qBlind.id, payload: { text: 'R1_SECRET' } },
  });
  assert.equal(env.store.getCase(caseId).currentV, v1Id, 'reply 不得污染 current_v');

  // R2 结算时 releaseSession:false 保持 sess-tx-hold 占位，使 SAVEPOINT 内预留同 sessionKey 触发 BUSY
  const spRes = env.store.commitRunSettlementAndAdvance({
    runId: runR2.id,
    instanceId: 'inst-tx',
    status: 'completed',
    releaseSession: false,
    replyPost: { fromMember: 'r2', refPostId: qBlind.id, payload: { text: 'R2_SECRET' } },
    planAdvance: ({ caseRecord, settledPost }) => {
      assert.equal(settledPost.kind, 'reply');
      assert.equal(caseRecord.state, 'running');
      return {
        broadcast: {
          refPostId: qBlind.id,
          toMembers: ['author'],
          payload: { kind: 'gather', solicitPostId: qBlind.id, deliveryPostId: v1Id, independentReview: true },
        },
        reserve: {
          triggerPost: {
            kind: 'solicit',
            toMembers: ['author'],
            refPostId: v1Id,
            payload: { phase: 'rework', orphanCheck: true },
          },
          runs: [{ memberId: 'author', purpose: 'implement', access: 'write', sessionKey: 'sess-tx-hold' }],
        },
      };
    },
  });

  assert.equal(spRes.savepointRolledBack, true);
  assert.equal(spRes.reserveError?.code, ERROR_CODES.BUSY);
  assert.equal(spRes.broadcastCreated, true);
  assert.equal(spRes.triggerPost, null);
  assert.equal(spRes.reservedRuns.length, 0);
  assert.equal(spRes.case.state, 'waiting');
  assert.equal(spRes.case.currentQ, qBlind.id, 'SAVEPOINT 回滚不得遗留孤儿 solicit 或改写 current_q');
  assert.equal(spRes.case.exit.class, 'fault');
  assert.equal(spRes.case.exit.reason, 'session_key_busy');
  assert.equal(spRes.case.exit.anchor.broadcastPostId, spRes.broadcastPost.id);
  assert.equal(spRes.case.posts.filter((p) => p.payload?.orphanCheck === true).length, 0);
  assert.equal(spRes.case.posts.filter((p) => p.kind === 'broadcast' && p.refPostId === qBlind.id).length, 1);
  assert.equal(spRes.case.runs.filter((r) => r.id === runR2.id)[0].status, 'completed');
  assert.equal(spRes.case.config.lastExit, undefined, '严禁将动态 lastExit 写入 config_json');

  // 4) 重复调用同 Run 结算保持幂等（alreadySettled:true），不重复广播
  const dup = env.store.commitRunSettlementAndAdvance({
    runId: runR2.id,
    instanceId: 'inst-tx',
    status: 'completed',
    broadcast: { refPostId: qBlind.id, payload: { dup: true } },
  });
  assert.equal(dup.alreadySettled, true);
  assert.equal(dup.advanced, false);
  assert.equal(dup.broadcastCreated, false);

  // 5) unknown + stopEvidence 严禁释放写锁/会话锁或退款
  const resumed = env.store.controlCase({
    input: { action: 'resume', requestId: 'rq-tx-res', caseId, expectedRevision: spRes.case.revision, next: 'continue' },
  });
  const qUnk = env.store.posts.appendSolicit({ caseId, segment: resumed.receipt.segment, toMembers: ['author'], payload: {} });
  const runUnk = env.store.reserveRuns({
    caseId,
    segment: resumed.receipt.segment,
    triggerPostId: qUnk.id,
    runs: [{ memberId: 'author', purpose: 'implement', access: 'write' }],
    instanceId: 'inst-tx',
  }).runs[0];
  const remainBeforeUnk = env.store.getCase(caseId).remainingRuns;
  const unkRes = env.store.commitRunSettlementAndAdvance({
    runId: runUnk.id,
    instanceId: 'inst-tx',
    status: 'completed',
    stopEvidence: { residualRisk: true },
    refundBudget: true,
    deliveryPost: { isValidDelivery: true, payload: { summary: '不可信交付' } },
  });
  assert.equal(unkRes.run.status, 'unknown');
  assert.equal(unkRes.releasedWorkspaceWrite, false);
  assert.equal(unkRes.run.releasedAt, null);
  assert.equal(unkRes.case.remainingRuns, remainBeforeUnk);
  assert.equal(unkRes.case.currentV, v1Id);
  assert.equal(unkRes.case.workspaces[0].writerRunId, runUnk.id);

  // 6) STALE_CONTROL 异常回滚外层整笔事务
  const qStale = env.store.posts.appendSolicit({ caseId, segment: resumed.receipt.segment, toMembers: ['r1'], payload: {} });
  const runStale = env.store.reserveRuns({
    caseId,
    segment: resumed.receipt.segment,
    triggerPostId: qStale.id,
    runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    instanceId: 'inst-tx',
  }).runs[0];
  throwsContractError(
    () => env.store.commitRunSettlementAndAdvance({
      runId: runStale.id,
      instanceId: 'inst-tx',
      status: 'completed',
      replyPost: { fromMember: 'r1', refPostId: qStale.id, payload: { text: 'SHOULD_ROLLBACK' } },
      planAdvance: () => {
        throw new ContractError(ERROR_CODES.STALE_CONTROL, 'mock stale');
      },
    }),
    ERROR_CODES.STALE_CONTROL,
  );
  assert.equal(env.store.getRun(runStale.id).status, 'starting');
  assert.equal(env.store.posts.listRepliesForSolicit(qStale.id).length, 0);

  // 7) stoppedDuringSettlement 禁止执行 reserve 并直接转 waiting(stopped_during_settlement)
  const stopRes = env.store.commitRunSettlementAndAdvance({
    runId: runStale.id,
    instanceId: 'inst-tx',
    status: 'completed',
    stoppedDuringSettlement: true,
    advance: {
      reserve: {
        triggerPost: { kind: 'solicit', toMembers: ['r1'], payload: { mustNotExist: true } },
        runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
      },
    },
  });
  assert.equal(stopRes.reservedRuns.length, 0);
  assert.equal(stopRes.case.state, 'waiting');
  assert.equal(stopRes.case.reason, 'stopped_during_settlement');
  assert.equal(stopRes.case.exit.class, 'interrupted');
  assert.equal(stopRes.case.posts.filter((p) => p.payload?.mustNotExist === true).length, 0);
});

test('closeCase acceptVersion 仅接受本 Case 有效 delivery 帖并拒绝非交付/无效交付/跨案帖', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-close' });
  const c1 = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-cv-1',
      template: 'single',
      projectPath: env.projRoot,
      brief: '验收版本校验',
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  const c2 = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-cv-2',
      template: 'single',
      projectPath: env.projRoot,
      brief: '他案',
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  const case1Id = c1.receipt.caseId;
  const sol = env.store.posts.appendSolicit({ caseId: case1Id, segment: 1, toMembers: ['m1'], payload: {} });
  const bc = env.store.publishBroadcast({ caseId: case1Id, segment: 1, refPostId: sol.id, payload: {} }).post;
  const invalidDeliv = env.store.settleRun({
    runId: c1.receipt.runId,
    instanceId: 'inst-close',
    status: 'completed',
    deliveryPost: { isValidDelivery: false, payload: { isValidDelivery: false } },
  }).post;
  const otherDeliv = env.store.settleRun({
    runId: c2.receipt.runId,
    instanceId: 'inst-close',
    status: 'completed',
    deliveryPost: { isValidDelivery: true, payload: { summary: 'c2' } },
  }).post;

  for (const [reqId, postId] of [['rq-bad-sol', sol.id], ['rq-bad-bc', bc.id], ['rq-bad-inv', invalidDeliv.id]]) {
    throwsContractError(
      () => env.store.controlCase({
        input: { action: 'close', requestId: reqId, caseId: case1Id, expectedRevision: 1, acceptVersion: postId },
      }),
      ERROR_CODES.INVALID_INPUT,
    );
  }
  throwsContractError(
    () => env.store.controlCase({
      input: { action: 'close', requestId: 'rq-bad-cross', caseId: case1Id, expectedRevision: 1, acceptVersion: otherDeliv.id },
    }),
    ERROR_CODES.NOT_FOUND,
  );
  // 合法结案（无 acceptVersion）落 ExitFact(converged / closed)
  const closed = env.store.controlCase({
    input: { action: 'close', requestId: 'rq-close-ok', caseId: case1Id, expectedRevision: 1 },
  });
  assert.equal(closed.case.state, 'closed');
  assert.equal(closed.case.exit.class, 'converged');
  assert.equal(closed.case.exit.reason, 'closed');
});

test('ExitFact 唯一落账 posts.payload.exit：跨 100 帖跳过 release/stop 精准定位本段出点且排除已释放 unknown', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-exit' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-exit-1',
      template: 'consult',
      maxRuns: 4,
      projectPath: env.projRoot,
      brief: 'ExitFact 定向查询',
      members: [{ id: 'a1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c.receipt.caseId;
  const q1 = env.store.posts.appendSolicit({ caseId, segment: 1, toMembers: ['a1'], payload: {} });
  const run1 = env.store.reserveRuns({ caseId, segment: 1, triggerPostId: q1.id, runs: [{ memberId: 'a1' }], instanceId: 'inst-exit' }).runs[0];
  env.store.settleRun({ runId: run1.id, instanceId: 'inst-exit', status: 'unknown', reason: 'kill_timeout' });

  // 非法 ExitFact（含 ask_human.question 或路径）直接被拒
  throwsContractError(
    () => env.store.transitionCaseWaiting({
      caseId,
      expectedSegment: 1,
      reason: 'ask_human',
      exitFact: { class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'consult', question: 'SECRET_Q' } },
    }),
    ERROR_CODES.INVALID_INPUT,
  );

  const w = env.store.transitionCaseWaiting({
    caseId,
    expectedSegment: 1,
    reason: 'ask_human',
    exitFact: { class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'consult', askerMemberIds: ['a1'], questionPostIds: [q1.id] } },
  });
  assert.equal(w.transitioned, true);
  assert.equal(w.case.config.lastExit, undefined);
  assert.equal(w.case.config.exitFact, undefined);
  assert.equal(w.case.exit.class, 'needs_ruling');
  assert.equal(w.case.exit.reason, 'ask_human');
  assert.deepEqual(w.case.unresolvedRunIds, [run1.id]);
  assert.deepEqual(w.case.exit.unresolvedRunIds, [run1.id]);
  assert.ok(w.case.exit.suggestedActions.includes('release'));

  // 写入 120 条填充帖 + 后续无 exit 的 release 与 stop 控制帖，突破默认 100 帖分页
  for (let i = 0; i < 120; i += 1) {
    env.store.posts.appendSolicit({ caseId, segment: 1, toMembers: ['a1'], payload: { filler: i } });
  }
  const rel = env.store.controlCase({
    input: { action: 'release', requestId: 'rq-exit-rel', caseId, expectedRevision: w.case.revision, runId: run1.id, confirmedStopped: true },
  });
  env.store.reserveStopControl({ input: { requestId: 'rq-exit-stop', caseId, expectedRevision: rel.receipt.revision } });

  const detail = env.store.getBoardDetail({ caseId });
  const listHit = env.store.listCases({}).cases.find((item) => item.id === caseId);
  const boardHit = env.store.listBoard({}).cases.find((item) => item.id === caseId);
  for (const view of [detail, listHit, boardHit]) {
    assert.equal(view.exit.class, 'needs_ruling');
    assert.equal(view.exit.reason, 'ask_human');
    assert.equal(view.exit.revision, rel.receipt.revision);
    assert.deepEqual(view.unresolvedRunIds, [], '已 released_at 的历史 unknown 必须从 unresolvedRunIds 排除');
    assert.deepEqual(view.exit.unresolvedRunIds, []);
  }
});

test('recover() 兜底孤儿与 0-run 空悬 running Case，段号不变、revision+1、补发 Run+段级唤醒且幂等', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-r1' });
  const cOrphan = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-rec-o',
      template: 'single',
      projectPath: env.projRoot,
      brief: '含孤儿 Run',
      members: [{ id: 'm1', profile: 'worker', sessionKey: 'sess-o', memoryKey: 'mem-o' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  const cZero = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-rec-z',
      template: 'consult',
      projectPath: env.projRoot,
      brief: '0-run 空悬 Case',
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const cPaused = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-rec-p',
      template: 'consult',
      projectPath: env.projRoot,
      brief: '已暂停 Case',
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-rec-p-act', caseId: cPaused.receipt.caseId, expectedRevision: 1 },
  });

  const rec = env.recover({ instanceId: 'inst-r2' });
  assert.deepEqual(rec.recoveredRunIds, [cOrphan.receipt.runId]);
  assert.equal(rec.recoveredCaseCount, 2);
  assert.ok(rec.recoveredCaseIds.includes(cOrphan.receipt.caseId));
  assert.ok(rec.recoveredCaseIds.includes(cZero.receipt.caseId));
  assert.ok(rec.recoveredWaitIds.includes(`${cOrphan.receipt.caseId}.s1`));
  assert.ok(rec.recoveredWaitIds.includes(`${cZero.receipt.caseId}.s1`));

  const oView = env.store.getCase(cOrphan.receipt.caseId);
  assert.equal(oView.state, 'waiting');
  assert.equal(oView.revision, 2);
  assert.equal(oView.segment, 1);
  assert.equal(oView.exit.class, 'fault');
  assert.equal(oView.exit.reason, 'handle_lost');
  assert.equal(oView.runs[0].status, 'unknown');
  assert.equal(oView.runs[0].releasedAt, null);
  assert.equal(oView.workspaces[0].writerRunId, cOrphan.receipt.runId);
  assert.equal(oView.config.lastExit, undefined);

  const zView = env.store.getCase(cZero.receipt.caseId);
  assert.equal(zView.state, 'waiting');
  assert.equal(zView.revision, 2);
  assert.equal(zView.segment, 1);
  assert.equal(zView.exit.class, 'fault');
  assert.equal(zView.exit.reason, 'sidecar_crashed_mid_transition');

  assert.equal(env.store.getCase(cPaused.receipt.caseId).revision, 2, '已 waiting 的 Case 不得重复递增 revision');

  const wakes = env.store.listPendingWakes();
  assert.ok(wakes.some((w) => w.waitId === cOrphan.receipt.runId && w.status === 'unknown'));
  assert.ok(wakes.some((w) => w.waitId === `${cOrphan.receipt.caseId}.s1` && w.status === 'awaiting_human'));
  assert.ok(wakes.some((w) => w.waitId === `${cZero.receipt.caseId}.s1` && w.status === 'awaiting_human'));

  // 同代重复 recover 幂等
  const rec2 = env.recover({ instanceId: 'inst-r2' });
  assert.equal(rec2.recoveredRunCount, 0);
  assert.equal(rec2.recoveredCaseCount, 0);
  assert.equal(env.store.getCase(cZero.receipt.caseId).revision, 2);
});

test('盲审可见性拆分 hidden vs blockingBlind：failed_incomplete 旧卷永久封存且恢复作者直连顾问', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-bb' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-bb-split',
      template: 'review_loop',
      maxRuns: 8,
      projectPath: env.projRoot,
      brief: '盲审拆分测试',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['advisor'] },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'gpt-expert', purpose: 'review', access: 'read' },
        { id: 'advisor', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c.receipt.caseId;
  const q1 = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    toMembers: ['r1', 'r2'],
    payload: { independentReview: true, phase: 'review' },
  });
  const [runR1, runR2] = env.store.reserveRuns({
    caseId,
    segment: 1,
    triggerPostId: q1.id,
    runs: [
      { memberId: 'r1', purpose: 'review', access: 'read' },
      { memberId: 'r2', purpose: 'review', access: 'read' },
    ],
    instanceId: 'inst-bb',
  }).runs;

  // 1) in_flight：阻断直连
  env.store.settleRun({
    runId: runR1.id,
    instanceId: 'inst-bb',
    status: 'completed',
    replyPost: { fromMember: 'r1', refPostId: q1.id, payload: { text: 'OLD_BLIND_SECRET_NEVER_LEAK' } },
  });
  const inFlightView = env.store.getCase(caseId);
  assert.equal(inFlightView.blindReviewPending, true);
  assert.deepEqual(inFlightView.blockingBlind, { blocked: true, state: 'in_flight', solicitPostId: q1.id });
  assert.equal(isBlindReviewPairBlocked({ caseRecord: inFlightView }), true);

  // 2) failed_incomplete：旧卷仍永久封存，但不再阻断作者直连顾问
  env.store.settleRun({ runId: runR2.id, instanceId: 'inst-bb', status: 'failed', reason: 'timeout' });
  const failedView = env.store.getCase(caseId);
  assert.equal(failedView.blindReviewPending, true);
  assert.deepEqual(failedView.blockingBlind, { blocked: false, state: 'failed_incomplete', solicitPostId: q1.id });
  assert.equal(isBlindReviewPairBlocked({ caseRecord: failedView }), false);
  const sealedReply = failedView.posts.find((p) => p.kind === 'reply' && p.refPostId === q1.id);
  assertBlindPendingHidden(sealedReply, ['OLD_BLIND_SECRET_NEVER_LEAK']);
  assertNoLeaks(failedView, ['OLD_BLIND_SECRET_NEVER_LEAK'], 'failed_incomplete 外部视图');

  const askEval = evaluateEndTurnAction({
    caseRecord: failedView,
    run: { id: 'run-author-next', memberId: 'author', input: { phase: 'rework' } },
    triggerPost: { kind: 'control', payload: {} },
    rawReport: '需要请教顾问。\n\n```ovsr-action\n{"action":"ask_peer","to":["advisor"],"question":"请复核方案"}\n```',
  });
  assert.equal(askEval.ok, true);
  assert.equal(askEval.action.action, 'ask_peer');

  // 向下兼容无 blockingBlind 的旧 mock
  assert.equal(isBlindReviewPairBlocked({ caseRecord: { blindReviewPending: true } }), true);
  assert.equal(isBlindReviewPairBlocked({ caseRecord: { blindReviewPending: false } }), false);
});

test('多成员 startCase 原子写入 initialTriggerPost 与 initialRuns，失败整笔回滚零空悬 Case', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-init' });
  const okRes = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-mm-ok',
      template: 'consult',
      maxRuns: 4,
      projectPath: env.projRoot,
      brief: '多成员原子建案',
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e2', profile: 'gpt-expert', purpose: 'research', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialTriggerPost: {
      kind: 'solicit',
      fromMember: null,
      toMembers: ['e1', 'e2'],
      inputPostIdField: 'solicitPostId',
      payload: { independentReview: false, phase: 'consult', turnContext: { stage: 'consult', round: 1 } },
    },
    initialRuns: [
      { memberId: 'e1', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'consult', turnContext: { stage: 'consult', round: 1 } } },
      { memberId: 'e2', purpose: 'research', access: 'read', adapter: 'codex-gpt', input: { phase: 'consult', turnContext: { stage: 'consult', round: 1 } } },
    ],
  });
  assert.equal(okRes.receipt.runId, undefined);
  assert.equal(okRes.triggerPost.kind, 'solicit');
  assert.equal(okRes.runs.length, 2);
  assert.equal(okRes.case.activeRunCount, 2);
  assert.equal(okRes.case.currentQ, okRes.triggerPost.id);
  assert.equal(okRes.case.config.protocolVersion, PROTOCOL_VERSION);
  assert.ok(okRes.runs.every((r) => r.triggerPostId === okRes.triggerPost.id && r.status === 'starting'));
  assert.ok(okRes.runs.every((r) => r.input?.solicitPostId === okRes.triggerPost.id));
  assert.ok(okRes.runs.every((r) => r.input?.turnContext?.solicitPostId === okRes.triggerPost.id));

  // 预算不足时整笔回滚：零残留 Case / solicit / Run
  throwsContractError(
    () => env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-mm-fail',
        template: 'consult',
        maxRuns: 1,
        projectPath: env.projRoot,
        brief: '预算不足原子回滚',
        members: [
          { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'e2', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialTriggerPost: {
        kind: 'solicit',
        toMembers: ['e1', 'e2'],
        payload: { independentReview: false, phase: 'consult' },
      },
      initialRuns: [
        { memberId: 'e1', purpose: 'research', access: 'read', adapter: 'agy-acp', input: { phase: 'consult' } },
        { memberId: 'e2', purpose: 'research', access: 'read', adapter: 'codex-gpt', input: { phase: 'consult' } },
      ],
    }),
    ERROR_CODES.INVALID_INPUT,
  );
  assert.equal(env.store.listCases({}).cases.length, 1);
  assert.equal(env.store.getRequest('rq-mm-fail'), null);
});

test('commitRunSettlementAndAdvance 解耦 planAdvance 业务错误与 savepointRolledBack，且不吞内部 INVALID_INPUT', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-decouple' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-dec-1',
      template: 'consult',
      maxRuns: 4,
      projectPath: env.projRoot,
      brief: 'planAdvance 失败语义',
      members: [{ id: 'e1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c.receipt.caseId;
  const q1 = env.store.posts.appendSolicit({ caseId, segment: 1, toMembers: ['e1'], payload: { phase: 'consult' } });
  const r1 = env.store.reserveRuns({
    caseId,
    segment: 1,
    triggerPostId: q1.id,
    runs: [{ memberId: 'e1', purpose: 'research', access: 'read' }],
    instanceId: 'inst-decouple',
  }).runs[0];

  // 内部编程错误（INVALID_INPUT 且无业务 reason）快速失败并回滚外层事务，严禁吞成 waiting
  throwsContractError(
    () => env.store.commitRunSettlementAndAdvance({
      runId: r1.id,
      instanceId: 'inst-decouple',
      status: 'completed',
      planAdvance: () => {
        throw new ContractError(ERROR_CODES.INVALID_INPUT, 'internal contract violation');
      },
    }),
    ERROR_CODES.INVALID_INPUT,
  );
  assert.equal(env.store.getRun(r1.id).status, 'starting');
  assert.equal(env.store.getCase(caseId).state, 'running');

  // 可恢复业务错误发生在 planAdvance（尚未开启 SAVEPOINT）：转 waiting 且 savepointRolledBack 保持 false
  const bizRes = env.store.commitRunSettlementAndAdvance({
    runId: r1.id,
    instanceId: 'inst-decouple',
    status: 'completed',
    planAdvance: () => {
      throw new ContractError(ERROR_CODES.BUSY, 'lock busy before savepoint', { reason: 'workspace_busy' });
    },
  });
  assert.equal(bizRes.savepointRolledBack, false);
  assert.equal(bizRes.case.state, 'waiting');
  assert.equal(bizRes.case.exit.reason, 'workspace_busy');
});

test('pause 原因 token 上限统一为 128 字符：65/128 字符原样保留，129 字符回落 paused', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-pause-cap' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-pcap-start',
      template: 'single',
      projectPath: env.projRoot,
      brief: '暂停原因长度测试',
      members: [{ id: 'm1', role: 'worker', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c.receipt.caseId;

  const reason65 = 'a'.repeat(65);
  const p65 = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-pcap-65', caseId, expectedRevision: 1, reason: reason65 },
  });
  assert.equal(p65.case.reason, reason65);
  assert.equal(p65.case.exit.reason, reason65);
  assert.equal(p65.controlPost.payload.pauseNote, undefined);

  const reason128 = 'b'.repeat(128);
  const p128 = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-pcap-128', caseId, expectedRevision: 2, reason: reason128 },
  });
  assert.equal(p128.case.reason, reason128);
  assert.equal(p128.case.exit.reason, reason128);
  assert.equal(p128.controlPost.payload.pauseNote, undefined);

  const reason129 = 'c'.repeat(129);
  const p129 = env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-pcap-129', caseId, expectedRevision: 3, reason: reason129 },
  });
  assert.equal(p129.case.reason, 'paused');
  assert.equal(p129.case.exit.reason, 'paused');
  assert.equal(p129.controlPost.payload.pauseNote, reason129);
});
