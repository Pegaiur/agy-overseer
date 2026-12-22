// tests/unit/store/protocol-guards.test.mjs — Batch 2 盲审 6 项回归测试：
// 停止竞态零广播泄漏、严格有效交付与版本链纯洁性、多成员建案跨案排他键、recover 真实阶段推导、
// cases.reason 与 ExitFact.reason 单真相源、紧凑列表保留 exit/unresolvedRunIds/blockingBlind。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { assertBlindPendingHidden, assertNoLeaks, throwsContractError } from '../../support/asserts.mjs';
import { createStoreFixture } from './_fixture.mjs';

test('P1 停止竞态：stoppedDuringSettlement 在盲审末答前拦截 broadcast 与 reserve，答卷持续封存', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-stop-blind' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-sb-1',
      template: 'review_loop',
      maxRuns: 6,
      projectPath: env.projRoot,
      brief: '盲审停止竞态回归',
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
  const qBlind = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    toMembers: ['r1', 'r2'],
    payload: { independentReview: true, phase: 'review' },
  });
  const [runR1, runR2] = env.store.reserveRuns({
    caseId,
    segment: 1,
    triggerPostId: qBlind.id,
    runs: [
      { memberId: 'r1', purpose: 'review', access: 'read' },
      { memberId: 'r2', purpose: 'review', access: 'read' },
    ],
    instanceId: 'inst-stop-blind',
  }).runs;

  env.store.commitRunSettlementAndAdvance({
    runId: runR1.id,
    instanceId: 'inst-stop-blind',
    status: 'completed',
    replyPost: { fromMember: 'r1', refPostId: qBlind.id, payload: { text: 'BLIND_R1_SECRET' } },
  });

  let planCalled = false;
  const res = env.store.commitRunSettlementAndAdvance({
    runId: runR2.id,
    instanceId: 'inst-stop-blind',
    status: 'completed',
    stoppedDuringSettlement: true,
    replyPost: { fromMember: 'r2', refPostId: qBlind.id, payload: { text: 'BLIND_R2_SECRET' } },
    broadcast: {
      refPostId: qBlind.id,
      toMembers: ['author'],
      payload: { kind: 'gather', solicitPostId: qBlind.id, independentReview: true },
    },
    planAdvance: () => {
      planCalled = true;
      return {
        broadcast: { refPostId: qBlind.id, payload: { leak: true } },
        reserve: {
          triggerPost: { kind: 'solicit', toMembers: ['author'], payload: { phase: 'rework' } },
          runs: [{ memberId: 'author', purpose: 'implement', access: 'write' }],
        },
        transition: { state: 'closed' },
      };
    },
  });

  assert.equal(planCalled, false);
  assert.equal(res.advanced, false);
  assert.equal(res.guardFailedReason, 'stopped_during_settlement');
  assert.equal(res.broadcastCreated, false);
  assert.equal(res.broadcastPost, null);
  assert.equal(res.reservedRuns.length, 0);
  assert.equal(res.case.state, 'waiting');
  assert.equal(res.case.reason, 'stopped_during_settlement');
  assert.equal(res.case.exit.class, 'interrupted');
  assert.equal(res.case.exit.reason, 'stopped_during_settlement');
  assert.equal(res.case.exit.anchor.stage, 'review');

  const ext = env.store.getCase(caseId, { viewer: 'external' });
  assert.equal(ext.posts.filter((p) => p.kind === 'broadcast').length, 0);
  const replies = ext.posts.filter((p) => p.kind === 'reply' && p.refPostId === qBlind.id);
  assert.equal(replies.length, 2);
  for (const r of replies) {
    assertBlindPendingHidden(r, ['BLIND_R1_SECRET', 'BLIND_R2_SECRET']);
  }
  assertNoLeaks(ext, ['BLIND_R1_SECRET', 'BLIND_R2_SECRET'], '停止竞态后外部视图');
});

test('P1 严格有效交付与版本链纯洁性：无标志/顶层false/降级unknown/failed均持久化无效并拒作 acceptVersion', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-deliv' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-dv-1',
      template: 'review_loop',
      maxRuns: 8,
      projectPath: env.projRoot,
      brief: '版本链纯洁性测试',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c.receipt.caseId;
  const nextRun = (phase) => {
    const q = env.store.posts.appendSolicit({ caseId, segment: 1, toMembers: ['author'], payload: { phase } });
    return env.store.reserveRuns({
      caseId,
      segment: 1,
      triggerPostId: q.id,
      runs: [{ memberId: 'author', purpose: 'implement', access: 'write' }],
      instanceId: 'inst-deliv',
    }).runs[0];
  };

  // 1) 新入口省略 isValidDelivery -> 默认无效且持久化 payload.isValidDelivery=false
  const noFlagRes = env.store.commitRunSettlementAndAdvance({
    runId: nextRun('implement').id,
    instanceId: 'inst-deliv',
    status: 'completed',
    deliveryPost: { payload: { summary: '无标志交付' } },
  });
  assert.equal(noFlagRes.currentVUpdated, false);
  assert.equal(noFlagRes.post.payload.isValidDelivery, false);
  assert.equal(noFlagRes.case.currentV, null);

  // 2) 仅顶层 isValidDelivery: false -> 持久化 payload.isValidDelivery=false
  const topFalseRes = env.store.commitRunSettlementAndAdvance({
    runId: nextRun('implement').id,
    instanceId: 'inst-deliv',
    status: 'completed',
    deliveryPost: { isValidDelivery: false, payload: { summary: '仅顶层无效' } },
  });
  assert.equal(topFalseRes.currentVUpdated, false);
  assert.equal(topFalseRes.post.payload.isValidDelivery, false);

  // 3) 降级为 unknown -> 即使传 isValidDelivery: true 也持久化无效且不推进 current_v
  const degradedRes = env.store.commitRunSettlementAndAdvance({
    runId: nextRun('implement').id,
    instanceId: 'inst-deliv',
    status: 'completed',
    stopEvidence: { residualRisk: true },
    deliveryPost: { isValidDelivery: true, payload: { summary: '降级交付' } },
  });
  assert.equal(degradedRes.run.status, 'unknown');
  assert.equal(degradedRes.currentVUpdated, false);
  assert.equal(degradedRes.post.payload.isValidDelivery, false);
  env.store.controlCase({
    input: { action: 'release', requestId: 'rq-dv-rel', caseId, expectedRevision: 1, runId: degradedRes.run.id, confirmedStopped: true },
  });

  // 4) failed 终态 + isValidDelivery: true -> 持久化无效且不推进 current_v
  const failedRes = env.store.commitRunSettlementAndAdvance({
    runId: nextRun('implement').id,
    instanceId: 'inst-deliv',
    status: 'failed',
    reason: 'crash',
    deliveryPost: { isValidDelivery: true, payload: { summary: '失败交付' } },
  });
  assert.equal(failedRes.currentVUpdated, false);
  assert.equal(failedRes.post.payload.isValidDelivery, false);

  // 5) 直接落账关联非 completed Run 的 delivery（无 isValidDelivery: false）也被 closeCase 拒绝
  const failedRunOnly = nextRun('implement');
  env.store.settleRun({ runId: failedRunOnly.id, instanceId: 'inst-deliv', status: 'failed', reason: 'err' });
  const badLinkedPost = env.store.posts.appendRunPost({
    caseId,
    segment: 1,
    kind: 'delivery',
    fromMember: 'author',
    sourceRunId: failedRunOnly.id,
    payload: { summary: '关联失败运行' },
  }).post;

  // 5b) 旧 settleRun 遇 failed + isValidDelivery: true 同样持久化无效且不推进 current_v
  const legacyFailed = env.store.settleRun({
    runId: nextRun('implement').id,
    instanceId: 'inst-deliv',
    status: 'failed',
    reason: 'err',
    deliveryPost: { isValidDelivery: true, payload: { summary: 'legacy 失败交付' } },
  });
  assert.equal(legacyFailed.currentVUpdated, false);
  assert.equal(legacyFailed.post.payload.isValidDelivery, false);

  // 6) 旧 settleRun 省略标志仍兼容默认有效并推进 current_v
  const legacyValid = env.store.settleRun({
    runId: nextRun('implement').id,
    instanceId: 'inst-deliv',
    status: 'completed',
    deliveryPost: { payload: { summary: 'legacy 有效交付' } },
  });
  assert.equal(legacyValid.currentVUpdated, true);
  assert.equal(env.store.getCase(caseId).currentV, legacyValid.post.id);

  // 7) 旧 settleRun 显式 top-level isValidDelivery: false 也持久化无效
  const legacyFalse = env.store.settleRun({
    runId: nextRun('rework').id,
    instanceId: 'inst-deliv',
    status: 'completed',
    deliveryPost: { isValidDelivery: false, payload: { summary: 'legacy 顶层无效' } },
  });
  assert.equal(legacyFalse.currentVUpdated, false);
  assert.equal(legacyFalse.post.payload.isValidDelivery, false);

  for (const [reqId, postId] of [
    ['rq-cv-noflag', noFlagRes.post.id],
    ['rq-cv-topfalse', topFalseRes.post.id],
    ['rq-cv-degraded', degradedRes.post.id],
    ['rq-cv-failed', failedRes.post.id],
    ['rq-cv-badlink', badLinkedPost.id],
    ['rq-cv-legfail', legacyFailed.post.id],
    ['rq-cv-legfalse', legacyFalse.post.id],
  ]) {
    throwsContractError(
      () => env.store.controlCase({
        input: { action: 'close', requestId: reqId, caseId, expectedRevision: 2, acceptVersion: postId },
      }),
      ERROR_CODES.INVALID_INPUT,
    );
  }

  const closed = env.store.controlCase({
    input: { action: 'close', requestId: 'rq-cv-ok', caseId, expectedRevision: 2, acceptVersion: legacyValid.post.id },
  });
  assert.equal(closed.case.state, 'closed');
  assert.equal(closed.case.currentV, legacyValid.post.id);
});

test('deliveryPost.updateCurrentV 优先级兼容：旧 settleRun 传 false 拒推 current_v，新入口传 true 允许推进', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-upd-cv' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-ucv-1',
      template: 'review_loop',
      maxRuns: 10,
      projectPath: env.projRoot,
      brief: 'updateCurrentV 兼容性回归',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'rev', role: 'reviewer', profile: 'gpt-expert', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c.receipt.caseId;
  const nextRun = (phase = 'implement') => {
    const q = env.store.posts.appendSolicit({ caseId, segment: 1, toMembers: ['author'], payload: { phase } });
    return env.store.reserveRuns({
      caseId,
      segment: 1,
      triggerPostId: q.id,
      runs: [{ memberId: 'author', purpose: 'implement', access: 'write' }],
      instanceId: 'inst-upd-cv',
    }).runs[0];
  };

  // 旧 settleRun：未传 deliveryPost.isValidDelivery 时，deliveryPost.updateCurrentV=false 优先于 payload.isValidDelivery=true
  const legacyFalse = env.store.settleRun({
    runId: nextRun().id,
    instanceId: 'inst-upd-cv',
    status: 'completed',
    deliveryPost: { updateCurrentV: false, payload: { isValidDelivery: true, summary: '旧 false' } },
  });
  assert.equal(legacyFalse.currentVUpdated, false);
  assert.equal(legacyFalse.post.payload.isValidDelivery, false);
  assert.equal(env.store.getCase(caseId).currentV, null);
  throwsContractError(
    () => env.store.controlCase({
      input: { action: 'close', requestId: 'rq-ucv-close-bad', caseId, expectedRevision: 1, acceptVersion: legacyFalse.post.id },
    }),
    ERROR_CODES.INVALID_INPUT,
  );

  // 基线优先级：deliveryPost.isValidDelivery=false 优先于 deliveryPost.updateCurrentV=true，绝不改写为有效
  const conflictInvalid = env.store.commitRunSettlementAndAdvance({
    runId: nextRun('rework').id,
    instanceId: 'inst-upd-cv',
    status: 'completed',
    deliveryPost: { isValidDelivery: false, updateCurrentV: true, payload: { summary: '冲突无效' } },
  });
  assert.equal(conflictInvalid.currentVUpdated, false);
  assert.equal(conflictInvalid.post.payload.isValidDelivery, false);
  assert.equal(env.store.getCase(caseId).currentV, null);
  throwsContractError(
    () => env.store.controlCase({
      input: { action: 'close', requestId: 'rq-ucv-close-conflict', caseId, expectedRevision: 1, acceptVersion: conflictInvalid.post.id },
    }),
    ERROR_CODES.INVALID_INPUT,
  );

  // 顶层 updateCurrentV=false 优先于 deliveryPost.isValidDelivery=true 与 deliveryPost.updateCurrentV=true
  const topFalse = env.store.settleRun({
    runId: nextRun().id,
    instanceId: 'inst-upd-cv',
    status: 'completed',
    updateCurrentV: false,
    deliveryPost: { isValidDelivery: true, updateCurrentV: true, payload: { summary: '顶层 false' } },
  });
  assert.equal(topFalse.currentVUpdated, false);
  assert.equal(topFalse.post.payload.isValidDelivery, false);

  // 新事务入口：deliveryPost.updateCurrentV=true 允许推进 current_v 并覆写冲突 payload.isValidDelivery=false
  const newTrue = env.store.commitRunSettlementAndAdvance({
    runId: nextRun('rework').id,
    instanceId: 'inst-upd-cv',
    status: 'completed',
    deliveryPost: { updateCurrentV: true, payload: { isValidDelivery: false, summary: '新 true' } },
  });
  assert.equal(newTrue.currentVUpdated, true);
  assert.equal(newTrue.post.payload.isValidDelivery, true);
  assert.equal(env.store.getCase(caseId).currentV, newTrue.post.id);

  const closed = env.store.controlCase({
    input: { action: 'close', requestId: 'rq-ucv-close-ok', caseId, expectedRevision: 1, acceptVersion: newTrue.post.id },
  });
  assert.equal(closed.case.state, 'closed');
  assert.equal(closed.case.currentV, newTrue.post.id);
});

test('P2 多成员原子建案：initialRuns 将盲审键置 null 不得绕过成员原始 sessionKey/memoryKey 跨案校验', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-exkey' });
  const caseA = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-ka',
      template: 'single',
      projectPath: env.projRoot,
      brief: 'A 案占用排他键',
      members: [{ id: 'm1', profile: 'worker', memoryKey: 'mem-shared', sessionKey: 'sess-shared' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
  });
  env.store.settleRun({ runId: caseA.receipt.runId, instanceId: 'inst-exkey', status: 'completed' });
  env.store.controlCase({
    input: { action: 'pause', requestId: 'rq-ka-wait', caseId: caseA.receipt.caseId, expectedRevision: 1 },
  });

  // B 案以 blind consult 启动，initialRuns 显式传 memoryKey: null / sessionKey: null，仍须被 memory_key_busy / session_key_busy 拒收
  throwsContractError(
    () => env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-kb-mem',
        template: 'consult',
        independentReview: true,
        projectPath: env.projRoot,
        brief: 'B 案冲突 memoryKey',
        members: [
          { id: 'c1', profile: 'worker', purpose: 'research', access: 'read', memoryKey: 'mem-shared' },
          { id: 'c2', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialTriggerPost: { kind: 'solicit', toMembers: ['c1', 'c2'], payload: { independentReview: true, phase: 'consult' } },
      initialRuns: [
        { memberId: 'c1', purpose: 'research', access: 'read', sessionKey: null, memoryKey: null, input: { phase: 'consult' } },
        { memberId: 'c2', purpose: 'research', access: 'read', sessionKey: null, memoryKey: null, input: { phase: 'consult' } },
      ],
    }),
    ERROR_CODES.BUSY,
    { reason: 'memory_key_busy' },
  );

  throwsContractError(
    () => env.store.startCase({
      input: {
        action: 'start',
        requestId: 'rq-kb-sess',
        template: 'consult',
        independentReview: true,
        projectPath: env.projRoot,
        brief: 'B 案冲突 sessionKey（initialRuns 覆盖为他键）',
        members: [
          { id: 'c1', profile: 'worker', purpose: 'research', access: 'read', sessionKey: 'sess-shared' },
          { id: 'c2', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        ],
      },
      project: { projectId: 'p1', root: env.projRoot },
      initialTriggerPost: { kind: 'solicit', toMembers: ['c1', 'c2'], payload: { independentReview: true, phase: 'consult' } },
      initialRuns: [
        { memberId: 'c1', purpose: 'research', access: 'read', sessionKey: 'sess-other', memoryKey: null, input: { phase: 'consult' } },
        { memberId: 'c2', purpose: 'research', access: 'read', sessionKey: null, memoryKey: null, input: { phase: 'consult' } },
      ],
    }),
    ERROR_CODES.BUSY,
    { reason: 'session_key_busy' },
  );

  assert.equal(env.store.listCases({}).cases.length, 1);
  // A 案未被污染，可正常恢复
  const resumedA = env.store.controlCase({
    input: { action: 'resume', requestId: 'rq-ka-res', caseId: caseA.receipt.caseId, expectedRevision: 2, next: 'continue' },
  });
  assert.equal(resumedA.case.state, 'running');
});

test('P2 recover() anchor.stage 推导真实阶段（implement/rework/review/0-run），且与紧凑列表投影一致', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-stg-1' });
  const startReviewLoop = (requestId, initialRuns, initialTriggerPost = null) => {
    const repoDir = path.join(env.rootDir, requestId);
    fs.mkdirSync(repoDir, { recursive: true });
    return env.store.startCase({
      input: {
        action: 'start',
        requestId,
        template: 'review_loop',
        maxRuns: 6,
        projectPath: repoDir,
        brief: `阶段推导 ${requestId}`,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
      project: { projectId: requestId, root: repoDir },
      ...(initialTriggerPost ? { initialTriggerPost } : {}),
      initialRuns,
    });
  };

  // 1) 首轮 implement 失联（无 phase 仅 purpose: implement）
  const cImpl = startReviewLoop('rq-stg-impl', [{ memberId: 'author', purpose: 'implement', access: 'write', input: {} }]);
  // 2) rework 失联
  const cRework = startReviewLoop('rq-stg-rework', [{ memberId: 'author', purpose: 'implement', access: 'write', input: { phase: 'rework' } }]);
  // 2b) review_loop 返工中咨询顾问后返航（phase='ask_return', origPhase='rework'）失联
  const cReworkAskReturn = startReviewLoop('rq-stg-rework-ret', [
    { memberId: 'author', purpose: 'implement', access: 'write', input: { phase: 'ask_return', origPhase: 'rework' } },
  ]);
  // 2c) consult 显式返工失联
  const consultRepoDir = path.join(env.rootDir, 'rq-stg-consult-rework');
  fs.mkdirSync(consultRepoDir, { recursive: true });
  const cConsultRework = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-stg-consult-rework',
      template: 'consult',
      maxRuns: 4,
      projectPath: consultRepoDir,
      brief: 'consult 显式返工失联',
      members: [
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'dev', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
      ],
    },
    project: { projectId: 'rq-stg-consult-rework', root: consultRepoDir },
    initialRuns: [{ memberId: 'dev', purpose: 'implement', access: 'write', input: { phase: 'rework' } }],
  });
  // 2d) salon 显式返工失联
  const salonRepoDir = path.join(env.rootDir, 'rq-stg-salon-rework');
  fs.mkdirSync(salonRepoDir, { recursive: true });
  const cSalonRework = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-stg-salon-rework',
      template: 'salon',
      maxRuns: 4,
      projectPath: salonRepoDir,
      brief: 'salon 显式返工失联',
      members: [
        { id: 'p1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'dev', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
      ],
    },
    project: { projectId: 'rq-stg-salon-rework', root: salonRepoDir },
    initialRuns: [{ memberId: 'dev', purpose: 'implement', access: 'write', input: { phase: 'rework' } }],
  });
  // 3) review 失联
  const cReview = startReviewLoop(
    'rq-stg-review',
    [{ memberId: 'r1', purpose: 'review', access: 'read', input: { phase: 'review' } }],
    { kind: 'solicit', toMembers: ['r1'], payload: { independentReview: true, phase: 'review' } },
  );
  // 4) implement 已完成且无 current_q 的 0-run 崩溃
  const cZeroImpl = startReviewLoop('rq-stg-zimpl', [{ memberId: 'author', purpose: 'implement', access: 'write', input: { phase: 'implement' } }]);
  env.store.settleRun({ runId: cZeroImpl.runs[0].id, instanceId: 'inst-stg-1', status: 'completed' });
  // 4b) implement 已完成且已落 review Q 但未预留评审 Run 的 0-run 崩溃
  const cZeroReview = startReviewLoop('rq-stg-zrev', [{ memberId: 'author', purpose: 'implement', access: 'write', input: { phase: 'implement' } }]);
  env.store.settleRun({ runId: cZeroReview.runs[0].id, instanceId: 'inst-stg-1', status: 'completed' });
  env.store.posts.appendSolicit({
    caseId: cZeroReview.receipt.caseId,
    segment: 1,
    toMembers: ['r1'],
    payload: { independentReview: true, phase: 'review' },
  });
  // 5) 盲审失败封存病例（r1 已答、r2 失败），用于校验紧凑列表保留 blockingBlind 且零正文泄漏
  const cBlind = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-stg-blind',
      template: 'review_loop',
      maxRuns: 6,
      projectPath: env.projRoot,
      brief: '盲审失败紧凑列表回归',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'gpt-expert', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialTriggerPost: { kind: 'solicit', toMembers: ['r1', 'r2'], payload: { independentReview: true, phase: 'review' } },
    initialRuns: [
      { memberId: 'r1', purpose: 'review', access: 'read', input: { phase: 'review' } },
      { memberId: 'r2', purpose: 'review', access: 'read', input: { phase: 'review' } },
    ],
  });
  env.store.settleRun({
    runId: cBlind.runs[0].id,
    instanceId: 'inst-stg-1',
    status: 'completed',
    replyPost: { fromMember: 'r1', refPostId: cBlind.triggerPost.id, payload: { text: 'COMPACT_BLIND_SECRET' } },
  });
  env.store.settleRun({ runId: cBlind.runs[1].id, instanceId: 'inst-stg-1', status: 'failed', reason: 'timeout' });

  env.recover({ instanceId: 'inst-stg-2' });

  assert.equal(env.store.getCase(cImpl.receipt.caseId).exit.anchor.stage, 'implement');
  assert.equal(env.store.getCase(cRework.receipt.caseId).exit.anchor.stage, 'rework');
  assert.equal(env.store.getCase(cReworkAskReturn.receipt.caseId).exit.anchor.stage, 'rework');
  assert.equal(env.store.getCase(cConsultRework.receipt.caseId).exit.anchor.stage, 'rework');
  assert.equal(env.store.getCase(cSalonRework.receipt.caseId).exit.anchor.stage, 'rework');
  assert.equal(env.store.getCase(cReview.receipt.caseId).exit.anchor.stage, 'review');
  assert.equal(env.store.getCase(cZeroImpl.receipt.caseId).exit.anchor.stage, 'implement');
  assert.equal(env.store.getCase(cZeroReview.receipt.caseId).exit.anchor.stage, 'review');

  // 紧凑列表保留 exit / unresolvedRunIds / blockingBlind 且零盲审正文泄漏
  const compactList = env.store.listCases({ projection: 'compact' }).cases;
  const cmpImpl = compactList.find((item) => item.caseId === cImpl.receipt.caseId);
  assert.equal(cmpImpl.exit.class, 'fault');
  assert.equal(cmpImpl.exit.reason, 'handle_lost');
  assert.equal(cmpImpl.exit.anchor.stage, 'implement');
  assert.deepEqual(cmpImpl.unresolvedRunIds, [cImpl.runs[0].id]);
  assert.deepEqual(cmpImpl.blockingBlind, { blocked: false, state: null, solicitPostId: null });

  const cmpBlind = compactList.find((item) => item.caseId === cBlind.receipt.caseId);
  assert.equal(cmpBlind.blindReviewPending, true);
  assert.deepEqual(cmpBlind.blockingBlind, { blocked: false, state: 'failed_incomplete', solicitPostId: cBlind.triggerPost.id });
  assertNoLeaks(compactList, ['COMPACT_BLIND_SECRET'], 'compact 列表投影');
});

test('P2 单真相源：cases.reason 始终同步 ExitFact.reason（transitionCaseWaiting / 单事务转等待 / 预留失败回调）', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-reason' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-rsn-1',
      template: 'consult',
      maxRuns: 4,
      projectPath: env.projRoot,
      brief: 'reason 单真相源',
      members: [{ id: 'a1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c.receipt.caseId;

  // 1) transitionCaseWaiting 仅传 exitFact（不传 reason，原默认 'waiting'）
  const w1 = env.store.transitionCaseWaiting({
    caseId,
    expectedSegment: 1,
    exitFact: { class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'consult', askerMemberIds: ['a1'] } },
  });
  assert.equal(w1.case.reason, 'ask_human');
  assert.equal(w1.case.exit.reason, 'ask_human');

  // 2) commitRunSettlementAndAdvance 经 transition.exitFact 转 waiting
  const res1 = env.store.controlCase({
    input: { action: 'resume', requestId: 'rq-rsn-r1', caseId, expectedRevision: w1.case.revision, next: 'continue' },
  });
  const q1 = env.store.posts.appendSolicit({ caseId, segment: res1.receipt.segment, toMembers: ['a1'], payload: {} });
  const run1 = env.store.reserveRuns({ caseId, segment: res1.receipt.segment, triggerPostId: q1.id, runs: [{ memberId: 'a1' }], instanceId: 'inst-reason' }).runs[0];
  const advWait = env.store.commitRunSettlementAndAdvance({
    runId: run1.id,
    instanceId: 'inst-reason',
    status: 'completed',
    advance: {
      transition: {
        state: 'waiting',
        exitFact: { class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'consult', askerMemberIds: ['a1'] } },
      },
    },
  });
  assert.equal(advWait.case.reason, 'ask_human');
  assert.equal(advWait.case.exit.reason, 'ask_human');

  // 3) SAVEPOINT 预留失败时 onReserveFailureExitFact 定制 reason
  const res2 = env.store.controlCase({
    input: { action: 'resume', requestId: 'rq-rsn-r2', caseId, expectedRevision: advWait.case.revision, next: 'continue' },
  });
  const q2 = env.store.posts.appendSolicit({ caseId, segment: res2.receipt.segment, toMembers: ['a1'], payload: {} });
  const run2 = env.store.reserveRuns({
    caseId,
    segment: res2.receipt.segment,
    triggerPostId: q2.id,
    runs: [{ memberId: 'a1', sessionKey: 'sess-rsn-hold' }],
    instanceId: 'inst-reason',
  }).runs[0];
  const advFail = env.store.commitRunSettlementAndAdvance({
    runId: run2.id,
    instanceId: 'inst-reason',
    status: 'completed',
    releaseSession: false,
    onReserveFailureExitFact: () => ({
      class: 'fault',
      reason: 'custom_reserve_reason',
      anchor: { stage: 'consult' },
    }),
    advance: {
      reserve: {
        triggerPost: { kind: 'solicit', toMembers: ['a1'], payload: {} },
        runs: [{ memberId: 'a1', sessionKey: 'sess-rsn-hold' }],
      },
    },
  });
  assert.equal(advFail.savepointRolledBack, true);
  assert.equal(advFail.case.reason, 'custom_reserve_reason');
  assert.equal(advFail.case.exit.reason, 'custom_reserve_reason');
});

test('P1-4 列表/详情/控制统一旧 review_completed 投影，并复用 shared 退出分类单真相源', (t) => {
  const env = createStoreFixture(t, { instanceId: 'inst-exit-sync' });
  const c = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-es-1',
      template: 'review_loop',
      maxRuns: 6,
      projectPath: env.projRoot,
      brief: '旧全员 approve 一致性回归',
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const caseId = c.receipt.caseId;
  const qReview = env.store.posts.appendSolicit({
    caseId,
    segment: 1,
    toMembers: ['r1'],
    payload: { independentReview: true, phase: 'review' },
  });
  const bc = env.store.publishBroadcast({
    caseId,
    segment: 1,
    refPostId: qReview.id,
    toMembers: ['author'],
    payload: {
      kind: 'gather',
      solicitPostId: qReview.id,
      independentReview: true,
      replies: [{ fromMember: 'r1', payload: { action: { action: 'complete', outcome: 'approve' } } }],
    },
  });
  assert.ok(bc.post?.id);

  // 模拟无 exit control post 的历史行：state=waiting, reason=review_completed, current_q=qReview.id
  env.openAuxDb().prepare('UPDATE cases SET state = ?, reason = ?, current_q = ? WHERE id = ?')
    .run('waiting', 'review_completed', qReview.id, caseId);

  const detail = env.store.getCase(caseId);
  const listed = env.store.listCases({}).cases.find((item) => item.id === caseId);
  const boardItem = env.store.listBoard({}).cases.find((item) => item.id === caseId);

  assert.equal(detail.exit.class, 'converged');
  assert.equal(detail.exit.reason, 'review_approved');
  assert.equal(listed.exit.class, 'converged');
  assert.equal(listed.exit.reason, 'review_approved');
  assert.equal(boardItem.exit.class, 'converged');
  assert.equal(boardItem.exit.reason, 'review_approved');

  throwsContractError(
    () => env.store.controlCase({
      input: { action: 'resume', requestId: 'rq-es-resume', caseId, expectedRevision: detail.revision },
    }),
    ERROR_CODES.INVALID_INPUT,
    (err) => err.details?.reason === 'ruling_direction_required' && err.details?.exitReason === 'review_approved',
  );

  // 复用 shared 单真相源：consult_gathered / salon_converged -> converged；published -> needs_ruling
  const cConsult = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-es-cons',
      template: 'consult',
      projectPath: env.projRoot,
      brief: 'consult 退出类别',
      members: [{ id: 'e1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const wCons = env.store.transitionCaseWaiting({
    caseId: cConsult.receipt.caseId,
    expectedSegment: 1,
    reason: 'consult_gathered',
  });
  assert.equal(wCons.case.exit.class, 'converged');
  assert.equal(wCons.case.exit.reason, 'consult_gathered');

  const cSalon = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-es-sal',
      template: 'salon',
      projectPath: env.projRoot,
      brief: 'salon 退出类别',
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const wSal = env.store.transitionCaseWaiting({
    caseId: cSalon.receipt.caseId,
    expectedSegment: 1,
    reason: 'salon_converged',
  });
  assert.equal(wSal.case.exit.class, 'converged');
  assert.equal(wSal.case.exit.anchor.stage, 'salon_turn');

  const cPub = env.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-es-pub',
      template: 'consult',
      projectPath: env.projRoot,
      brief: 'published 退出类别',
      members: [{ id: 'e1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
    project: { projectId: 'p1', root: env.projRoot },
    initialRuns: [],
  });
  const wPub = env.store.transitionCaseWaiting({
    caseId: cPub.receipt.caseId,
    expectedSegment: 1,
    reason: 'published',
  });
  assert.equal(wPub.case.exit.class, 'needs_ruling');
  assert.equal(wPub.case.exit.reason, 'published');
});
