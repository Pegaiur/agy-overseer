// tests/integration/w3a-r4-regressions.test.ts — Wave 3A R4 增量复审 8 项精确缺陷定向回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  compileCasePlan,
  parseOvsrAction,
  resolveStepPlan,
  type V6RoomConfig,
} from '@ovsr/protocol';
import { openStore } from '@ovsr/store';

function makeTempDb(prefix: string): { readonly dir: string; readonly dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, dbPath: path.join(dir, 'overseer-v4.sqlite') };
}

function makeWorkspace(root: string) {
  return {
    cwd: root,
    checkoutRoot: root,
    checkoutKey: `dir:${root.toLowerCase()}`,
    repoKey: `dir:${root.toLowerCase()}`,
    cwdRel: '.',
    gitState: 'non_git' as const,
  };
}

test('R4 协议回归：1 空格缩进列表内示例围栏绝不逃逸为批准、workspace 嵌套入参封闭校验、hasValidGather 核对 deliveryPostId、salon answer_human 带 round', () => {
  // 1. 1 空格缩进列表内 3 空格缩进 ~~~ovsr-action 示例绝不识别为顶层批准
  const report = [
    '说明：',
    ' - example:',
    '   ~~~ovsr-action',
    '   {"action":"complete","outcome":"approve"}',
    '   ~~~',
  ].join('\n');
  const parsed = parseOvsrAction(report, { turnContext: { stage: 'review' } });
  // 嵌套示例绝不逃逸为顶层 approve；review 阶段缺显式块归隐式缺 outcome，严禁判批准
  assert.equal(parsed.implicit, true);
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.action, { action: 'complete' });

  // 2. workspace 嵌套入参严格封闭（拒绝非对象、未知键、缺 mode）
  for (const badWorkspace of [
    'worktree',
    { mod: 'worktree' },
    { mode: 'direct', scopee: ['src'] },
  ]) {
    assert.throws(
      () =>
        compileCasePlan({
          template: 'single',
          brief: 'test',
          members: [{ id: 'm1', profile: 'worker' }],
          workspace: badWorkspace as never,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
    );
  }

  // 3. resolveStepPlan 两处 hasValidGather 严格核对 deliveryPostId === lastDelivery.postId
  const rlPlan = compileCasePlan({
    template: 'review_loop',
    brief: 'review loop',
    members: [
      { id: 'author', role: 'author', profile: 'worker', access: 'write' },
      { id: 'rev1', role: 'reviewer', profile: 'agy-expert', access: 'read' },
    ],
  });
  const rlRoom: V6RoomConfig = {
    version: 6,
    kind: 'room',
    policy: 'verify_loop',
    blind: true,
    nextInlineSlot: 3,
    rosterRevision: 1,
    removedMemberIds: [],
  };
  const baseReviewBudgetInput = {
    plan: rlPlan,
    v6Room: rlRoom,
    caseState: 'waiting' as const,
    currentV: 20,
    currentQ: 10,
    remainingRuns: 0,
    extraRuns: 2,
    unresolvedRunIds: [] as const,
    exitFact: {
      class: 'needs_ruling' as const,
      reason: 'budget_exhausted',
      anchor: { stage: 'review' as const, deliveryPostId: 20 },
    },
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    lastDelivery: { postId: 20, producerId: 'author' },
    // 旧版 V=5 的广播不得被当作当前 V=20 的有效广播
    validGatherForCurrentV: { solicitPostId: 10, broadcastPostId: 15, deliveryPostId: 5, kind: 'gather' as const },
  };
  const omittedRes = resolveStepPlan(baseReviewBudgetInput);
  assert.equal(omittedRes.kind, 'launch');
  assert.equal(omittedRes.launchKind, 'review');
  assert.deepEqual(omittedRes.targetMembers, ['rev1']);

  const contRes = resolveStepPlan({ ...baseReviewBudgetInput, next: 'continue' });
  assert.equal(contRes.kind, 'launch');
  assert.equal(contRes.launchKind, 'review');
  assert.deepEqual(contRes.targetMembers, ['rev1']);

  // 4. review_loop 评审请求修改后预留 rework 在 SAVEPOINT 回滚（lastRun=rev1）：显式 next='rework' 路由 producer rework
  const spReworkRes = resolveStepPlan({
    plan: rlPlan,
    v6Room: rlRoom,
    caseState: 'waiting',
    currentV: 20,
    currentQ: 10,
    remainingRuns: 3,
    unresolvedRunIds: [],
    exitFact: {
      class: 'fault',
      reason: 'session_busy',
      anchor: { stage: 'rework', cycle: 1, deliveryPostId: 20, broadcastPostId: 15, sourceRunId: 'run-rev1' },
    },
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    lastDelivery: { postId: 20, producerId: 'author' },
    validGatherForCurrentV: { solicitPostId: 10, broadcastPostId: 15, deliveryPostId: 20, kind: 'gather' },
    lastRun: { runId: 'run-rev1', memberId: 'rev1', access: 'read', stage: 'review' },
    next: 'rework',
  });
  assert.equal(spReworkRes.kind, 'launch');
  assert.equal(spReworkRes.launchKind, 'rework');
  assert.equal(spReworkRes.writesWorkspace, true);
  assert.deepEqual(spReworkRes.targetMembers, ['author']);

  // 5. salon_turn 的 answer_human 确认计划必须携带 round
  const salonPlan = compileCasePlan({
    template: 'salon',
    brief: 'salon',
    startMode: 'sequential',
    members: [
      { id: 'p1', profile: 'worker' },
      { id: 'p2', profile: 'agy-expert' },
    ],
  });
  const salonRoom: V6RoomConfig = {
    version: 6,
    kind: 'room',
    policy: 'round_robin',
    blind: false,
    nextInlineSlot: 3,
    rosterRevision: 1,
    removedMemberIds: [],
  };
  const ansRes = resolveStepPlan({
    plan: salonPlan,
    v6Room: salonRoom,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: {
      class: 'needs_ruling',
      reason: 'ask_human',
      anchor: { stage: 'salon_turn', askerMemberIds: ['p2'], questionPostIds: [8] },
    },
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    lastRun: { runId: 'run-p2', memberId: 'p2', access: 'read', stage: 'salon_turn', round: 2 },
    salon: { currentRound: 2, lastMemberId: 'p2', isActionErrorRetry: false, blindPendingUnpublished: false },
    message: '确认细节',
  });
  assert.equal(ansRes.kind, 'launch');
  assert.equal(ansRes.launchKind, 'answer_human');
  assert.equal(ansRes.round, 2);
});

test('R4 账本回归：在途闭案拦截与结算后释放 owner_case_id、stoppedDuringSettlement 交付不标 effective、历史批准不跨段串台、Salon turn 回滚推进下一席与旧 hold 退还', async () => {
  const { dir, dbPath } = makeTempDb('ovsr-w3a-r4-');
  const store = await openStore(dbPath);
  const ws = makeWorkspace(dir);
  try {
    // A. 在途关闭必须被 BUSY/case_has_active_runs 拦截（封堵 case-78df606f）；写者停稳后闭案清除 owner_case_id，同检出新写任务不再 BUSY
    const rl = store.startMultiMemberCase({
      requestId: 'r4-rl-close-1',
      instanceId: 'inst-1',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      planInput: {
        template: 'review_loop',
        brief: 'close while active',
        members: [
          { id: 'author', role: 'author', profile: 'worker', access: 'write' },
          { id: 'rev1', role: 'reviewer', profile: 'agy-expert', access: 'read' },
        ],
      },
    });
    assert.throws(
      () =>
        store.closeCase({
          requestId: 'r4-rl-close-act-blocked',
          caseId: rl.caseId,
          expectedRevision: rl.revision,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'case_has_active_runs',
    );
    const settledRl = store.settleRunAndAdvanceWithSavepoint({
      runId: rl.runIds[0]!,
      instanceId: 'inst-1',
      status: 'completed',
      delivery: { payload: { runId: rl.runIds[0]! } },
    });
    store.closeCase({
      requestId: 'r4-rl-close-act',
      caseId: rl.caseId,
      expectedRevision: settledRl.revision,
    });
    const rl2 = store.startMultiMemberCase({
      requestId: 'r4-rl-after-close',
      instanceId: 'inst-1',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      planInput: {
        template: 'review_loop',
        brief: 'second writer after close',
        members: [
          { id: 'author', role: 'author', profile: 'worker', access: 'write' },
          { id: 'rev1', role: 'reviewer', profile: 'agy-expert', access: 'read' },
        ],
      },
    });
    assert.equal(rl2.accepted, true);

    // B. stoppedDuringSettlement 时交付帖 effective 必须为 false 且不推进 currentV
    const stopSettle = store.settleRunAndAdvanceWithSavepoint({
      runId: rl2.runIds[0]!,
      instanceId: 'inst-1',
      status: 'completed',
      stoppedDuringSettlement: true,
      delivery: { payload: { runId: rl2.runIds[0]! } },
    });
    assert.ok(stopSettle.deliveryPostId);
    assert.equal(stopSettle.currentV, 0, 'stoppedDuringSettlement 不得推进 currentV');
    const stoppedDeliveryPost = store
      .queryCaseDetailAllPosts(rl2.caseId, { viewer: 'internal_gather' })!
      .posts.find((p) => p.id === stopSettle.deliveryPostId)!;
    assert.equal(stoppedDeliveryPost.payload['effective'], false);
    store.closeCase({
      requestId: 'r4-close-rl2',
      caseId: rl2.caseId,
      expectedRevision: stopSettle.revision,
    });

    // C. 顺序 Salon：p1 完成但预留 p2 因 budget_exhausted 在 SAVEPOINT 回滚 -> 加额 step 推进至 p2 而非重跑 p1
    const salon = store.openV6Room({
      requestId: 'r4-salon-turn-sp',
      instanceId: 'inst-1',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      policy: 'round_robin',
      blind: false,
      brief: 'seq salon sp',
      maxRuns: 1,
      members: [
        { id: 'p1', role: 'peer', profile: 'worker', adapter: 'agy-acp' },
        { id: 'p2', role: 'peer', profile: 'agy-expert', adapter: 'agy-acp' },
      ],
    });
    const spTurn = store.settleRunAndAdvanceWithSavepoint({
      runId: salon.runIds[0]!,
      instanceId: 'inst-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'turn',
          stage: 'salon_turn',
          runs: [
            {
              memberId: 'p2',
              adapter: 'agy-acp',
              purpose: 'consult',
              access: 'read',
              turnContext: { stage: 'salon_turn', round: 1 },
            },
          ],
        },
      }),
    });
    assert.equal(spTurn.savepointRolledBack, true);
    const salonResumed = store.stepV6Room({
      requestId: 'r4-salon-turn-step',
      caseId: salon.caseId,
      expectedRevision: spTurn.revision,
      instanceId: 'inst-1',
      next: 'continue',
      extraRuns: 2,
    });
    assert.equal(salonResumed.plan.kind, 'launch');
    assert.equal(salonResumed.plan.launchKind, 'salon_next_turn');
    assert.deepEqual(salonResumed.plan.targetMembers, ['p2']);
    store.settleRunAndAdvanceWithSavepoint({
      runId: salonResumed.runIds![0]!,
      instanceId: 'inst-1',
      status: 'completed',
    });
    store.closeCase({
      requestId: 'r4-salon-turn-close',
      caseId: salon.caseId,
      expectedRevision: store.queryCaseStatus(salon.caseId)!.revision,
    });

    // D. 已齐卷但不再返航的旧 returnHold：显式改派 p2 时旧 hold 退还 remaining_runs 且清空 return_holds_json
    const salonHold = store.openV6Room({
      requestId: 'r4-salon-hold',
      instanceId: 'inst-1',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      policy: 'round_robin',
      blind: false,
      brief: 'hold divert',
      maxRuns: 3, // 启动 p1 剩 2；p1 ask_peer p2 预扣 2 剩 0 且 hold=1
      members: [
        { id: 'p1', role: 'peer', profile: 'worker', adapter: 'agy-acp', canAsk: ['p2'] },
        { id: 'p2', role: 'peer', profile: 'agy-expert', adapter: 'agy-acp' },
      ],
    });
    const askRes = store.settleRunAndAdvanceWithSavepoint({
      runId: salonHold.runIds[0]!,
      instanceId: 'inst-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'ask_peer',
          stage: 'salon_turn',
          triggerPost: {
            kind: 'question',
            fromMember: 'p1',
            toMembers: ['p2'],
            sourceRunId: salonHold.runIds[0]!,
            payload: { kind: 'ask', stage: 'salon_turn', round: 1, originAccess: 'read' },
          },
          runs: [
            {
              memberId: 'p2',
              adapter: 'agy-acp',
              purpose: 'consult',
              access: 'read',
              turnContext: { stage: 'salon_turn', via: 'ask_reply', round: 1 },
            },
          ],
        },
      }),
    });
    const askPostId = store.queryCaseDetail(salonHold.caseId)!.posts.find((p) => p.kind === 'question')!.id;
    // 子答疑齐卷但 ask_return 预留触发 BUSY 回滚 -> 保留 ask_gather 与 hold=1，remaining=0
    const gatherSp = store.settleRunAndAdvanceWithSavepoint({
      runId: askRes.reservedRunIds[0]!,
      instanceId: 'inst-1',
      status: 'completed',
      reply: { refPostId: askPostId, payload: { text: 'answer' } },
      injectSavepointError: () => {
        throw new ContractError(ERROR_CODES.BUSY, 'simulated busy', { reason: 'session_busy' });
      },
      planAdvance: () => ({
        broadcast: { kind: 'ask_gather', refPostId: askPostId, payload: { replyPostIds: [] } },
        reserve: {
          kind: 'ask_return',
          stage: 'salon_turn',
          askReturnPostId: askPostId,
          runs: [{ memberId: 'p1', adapter: 'agy-acp', purpose: 'consult', access: 'read' }],
        },
      }),
    });
    assert.equal(gatherSp.savepointRolledBack, true);
    assert.equal(gatherSp.remainingRuns, 0);

    // 显式改派 p2（不传 extraRuns）：段结转退还旧 hold (+1) 满足预算并清空 return_holds_json
    const divertRes = store.stepV6Room({
      requestId: 'r4-salon-divert-p2',
      caseId: salonHold.caseId,
      expectedRevision: gatherSp.revision,
      instanceId: 'inst-1',
      targetMembers: ['p2'],
    });
    assert.equal(divertRes.plan.kind, 'launch');
    assert.deepEqual(divertRes.plan.targetMembers, ['p2']);
    const detailAfterDivert = store.queryCaseDetail(salonHold.caseId)!;
    assert.equal(detailAfterDivert.remainingRuns, 0);
    assert.deepEqual(detailAfterDivert.returnHolds, {});

    // E. 历史 review_completed 严禁跨 segment 借用上一段全员批准广播
    const legacyCase = store.openV6Room({
      requestId: 'r4-legacy-seg',
      instanceId: 'inst-1',
      projectId: 'p1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      policy: 'verify_loop',
      brief: 'legacy seg boundary',
      maxRuns: 6,
      members: [
        { id: 'author', role: 'author', profile: 'worker', adapter: 'agy-acp', access: 'write' },
        { id: 'rev1', role: 'reviewer', profile: 'agy-expert', adapter: 'agy-acp', access: 'read' },
      ],
    });
    const revStart = store.settleRunAndAdvanceWithSavepoint({
      runId: legacyCase.runIds[0]!,
      instanceId: 'inst-1',
      status: 'completed',
      delivery: { payload: { runId: legacyCase.runIds[0]! } },
      planAdvance: ({ deliveryPostId }) => ({
        reserve: {
          kind: 'solicit',
          stage: 'review',
          setCurrentQ: true,
          independentReview: true,
          triggerPost: {
            kind: 'question',
            toMembers: ['rev1'],
            refPostId: deliveryPostId ?? undefined,
            payload: { independentReview: true, stage: 'review', deliveryPostId },
          },
          runs: [{ memberId: 'rev1', adapter: 'agy-acp', purpose: 'review', access: 'read' }],
        },
      }),
    });
    // Segment 1 写入全员显式 approve 的 gather 广播并暂停
    const seg1Approve = store.settleRunAndAdvanceWithSavepoint({
      runId: revStart.reservedRunIds[0]!,
      instanceId: 'inst-1',
      status: 'completed',
      reply: { refPostId: revStart.currentQ, payload: { action: { action: 'complete', outcome: 'approve' } } },
      planAdvance: () => ({
        broadcast: {
          kind: 'gather',
          refPostId: revStart.currentQ,
          payload: {
            independentReview: true,
            replies: [{ memberId: 'rev1', payload: { action: { action: 'complete', outcome: 'approve' } } }],
          },
        },
        transitionToWaiting: {
          exitFact: { class: 'converged', reason: 'review_approved', anchor: { stage: 'review' } },
        },
      }),
    });
    // 推进至 Segment 2 并以历史 reason='review_completed' 落 waiting（Segment 2 无新广播）
    const seg2 = store.stepV6Room({
      requestId: 'r4-legacy-seg2',
      caseId: legacyCase.caseId,
      expectedRevision: seg1Approve.revision,
      instanceId: 'inst-1',
      next: 'review',
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: seg2.runIds![0]!,
      instanceId: 'inst-1',
      status: 'completed',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: { class: 'needs_ruling', reason: 'review_completed', anchor: { stage: 'review' } },
        },
      }),
    });
    const seg2Status = store.queryCaseStatus(legacyCase.caseId)!;
    assert.equal(seg2Status.exit?.reason, 'review_unverified');
    assert.equal(seg2Status.exit?.exitClass, 'needs_ruling');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
