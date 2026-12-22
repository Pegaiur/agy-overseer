// tests/unit/shared/protocol-decisions.test.mjs — evaluateReviewGather 与 evaluateReworkSettlement（含 validateStageAction 串联）单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOvsrAction, validateStageAction } from '../../../src/shared/peer.mjs';
import {
  compileCasePlan,
  createExitFact,
  createReviewBasis,
  evaluateReviewGather,
  evaluateReworkSettlement,
  projectExitEnvelope,
  resolveResumePlan,
} from '../../../src/shared/protocol.mjs';
import { ERROR_CODES } from '../../../src/shared/validation.mjs';
import { throwsContractError } from '../../support/asserts.mjs';

test('evaluateReviewGather：五级优先级、错误码收敛与零正则猜测矩阵', () => {
  const plan = compileCasePlan({
    template: 'review_loop',
    config: { protocolVersion: 1, maxReworks: 2 },
    members: [
      { id: 'author', role: 'author', access: 'write' },
      { id: 'rev1', role: 'reviewer', access: 'read' },
      { id: 'rev2', role: 'reviewer', access: 'read' },
    ],
  }, { strict: true });
  const frozenOk = createReviewBasis({
    kind: 'frozen',
    filesPath: 'W:\\r\\files.json',
    diffPath: 'W:\\r\\diff.patch',
    hasChanges: true,
    changedCount: 1,
    addedCount: 0,
    deletedCount: 0,
  });

  // ① actionError 优先于 ask_human；duplicate_action 收敛为 invalid_action 并保留原始诊断详情
  const p1 = evaluateReviewGather({
    plan,
    replies: [
      { fromMember: 'rev1', postId: 1, payload: { actionError: { code: 'action_parse_incomplete' } } },
      { fromMember: 'rev2', postId: 2, payload: { action: { action: 'ask_human', question: 'q' } } },
    ],
    reviewBasis: frozenOk,
  });
  assert.equal(p1.exitFact.class, 'needs_ruling');
  assert.equal(p1.exitFact.reason, 'action_parse_incomplete');

  const pDup = evaluateReviewGather({
    plan,
    replies: [
      { fromMember: 'rev1', postId: 1, payload: { actionError: { code: 'duplicate_action' } } },
      { fromMember: 'rev2', postId: 2, payload: { action: { action: 'complete', outcome: 'approve' } } },
    ],
    reviewBasis: frozenOk,
  });
  assert.equal(pDup.exitFact.class, 'needs_ruling');
  assert.equal(pDup.exitFact.reason, 'invalid_action');

  const pIncompleteOverDup = evaluateReviewGather({
    plan,
    replies: [
      { fromMember: 'rev1', postId: 1, payload: { actionError: { code: 'duplicate_action' } } },
      { fromMember: 'rev2', postId: 2, payload: { actionError: { code: 'action_parse_incomplete' } } },
    ],
    reviewBasis: frozenOk,
  });
  assert.equal(pIncompleteOverDup.exitFact.reason, 'action_parse_incomplete');

  // ② ask_human 优先于 unverified，且不泄漏 question 正文
  const p2 = evaluateReviewGather({
    plan,
    replies: [
      { fromMember: 'rev1', postId: 10, payload: { action: { action: 'ask_human', question: '保密问题文本' } } },
      { fromMember: 'rev2', postId: 11, payload: { action: { action: 'complete', outcome: 'unverified' } } },
    ],
    reviewBasis: frozenOk,
  });
  assert.equal(p2.exitFact.class, 'needs_ruling');
  assert.equal(p2.exitFact.reason, 'ask_human');
  assert.deepEqual(p2.exitFact.anchor.questionPostIds, [10]);
  assert.deepEqual(p2.exitFact.anchor.askerMemberIds, ['rev1']);
  assert.equal(JSON.stringify(p2.exitFact).includes('保密问题文本'), false);

  // ③ 任一 unverified 或缺失/非法 outcome（哪怕正文写了 LGTM / 需要返工）-> review_unverified
  for (const reply of [
    { fromMember: 'rev2', payload: { text: 'LGTM, looks good!', action: { action: 'complete', implicit: true } } },
    { fromMember: 'rev2', payload: { text: '需要返工', action: { action: 'complete' } } },
    { fromMember: 'rev2', payload: { action: { action: 'complete', outcome: 'changed' } } },
    { fromMember: 'rev2', payload: { action: { action: 'complete', outcome: 'unverified' } } },
  ]) {
    const p3 = evaluateReviewGather({
      plan,
      replies: [
        { fromMember: 'rev1', payload: { action: { action: 'complete', outcome: 'approve' } } },
        reply,
      ],
      reviewBasis: frozenOk,
    });
    assert.equal(p3.exitFact.class, 'needs_ruling');
    assert.equal(p3.exitFact.reason, 'review_unverified');
  }

  // ④ changes_requested：按 maxReworks 与 remainingRuns >= 1 + reviewers.length 判定
  const crReplies = [
    { fromMember: 'rev1', payload: { action: { action: 'complete', outcome: 'approve' } } },
    { fromMember: 'rev2', payload: { action: { action: 'complete', outcome: 'changes_requested' } } },
  ];
  const autoRework = evaluateReviewGather({
    plan,
    replies: crReplies,
    reworksUsed: 0,
    remainingRuns: 3,
    reviewBasis: frozenOk,
  });
  assert.equal(autoRework.decision, 'rework');
  assert.equal(autoRework.neededRuns, 3);
  assert.equal(autoRework.reworkLead.id, 'author');

  const budgetStop = evaluateReviewGather({
    plan,
    replies: crReplies,
    reworksUsed: 0,
    remainingRuns: 2,
    reviewBasis: frozenOk,
  });
  assert.equal(budgetStop.exitFact.reason, 'budget_exhausted');

  const maxReworkStop = evaluateReviewGather({
    plan,
    replies: crReplies,
    reworksUsed: 2,
    remainingRuns: 10,
    reviewBasis: frozenOk,
  });
  assert.equal(maxReworkStop.exitFact.reason, 'max_reworks_reached');

  // ⑤ 全员显式 approve：frozen/live -> converged/review_approved，unavailable -> needs_ruling/review_unverified
  const approveReplies = [
    { fromMember: 'rev1', payload: { action: { action: 'complete', outcome: 'approve' } } },
    { fromMember: 'rev2', payload: { action: { action: 'complete', outcome: 'approve' } } },
  ];
  const okApprove = evaluateReviewGather({ plan, replies: approveReplies, reviewBasis: frozenOk });
  assert.equal(okApprove.exitFact.class, 'converged');
  assert.equal(okApprove.exitFact.reason, 'review_approved');

  const downgraded = evaluateReviewGather({
    plan,
    replies: approveReplies,
    reviewBasis: createReviewBasis({ kind: 'unavailable', reason: 'git_missing' }),
  });
  assert.equal(downgraded.exitFact.class, 'needs_ruling');
  assert.equal(downgraded.exitFact.reason, 'review_unverified');
});

test('evaluateReworkSettlement：串联 validateStageAction 与 parseOvsrAction 覆盖缺失信号及三态依据', () => {
  const liveBasis = createReviewBasis({ kind: 'live', workspaceId: 'ws-direct', scope: null });
  const frozenChanged = createReviewBasis({
    kind: 'frozen',
    filesPath: 'W:\\r\\files.json',
    diffPath: 'W:\\r\\diff.patch',
    hasChanges: true,
    changedCount: 1,
    addedCount: 0,
    deletedCount: 0,
  });
  const frozenEmpty = createReviewBasis({
    kind: 'frozen',
    filesPath: 'W:\\r\\files.json',
    diffPath: 'W:\\r\\diff.patch',
    hasChanges: false,
    changedCount: 0,
    addedCount: 0,
    deletedCount: 0,
  });
  const unavailBasis = createReviewBasis({ kind: 'unavailable', reason: 'snapshot_error' });

  const stageRework = (text, opts) => validateStageAction(parseOvsrAction(text, opts), 'rework');

  const changedEval = stageRework('已修复\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```');
  const disputedEval = stageRework('有异议\n```ovsr-action\n{"action":"complete","outcome":"disputed"}\n```');
  const noChangeEval = stageRework('无需改\n```ovsr-action\n{"action":"complete","outcome":"no_change"}\n```');
  const implicitEval = stageRework('已修复但忘记写控制块');
  const completeNoOutcomeEval = stageRework('```ovsr-action\n{"action":"complete"}\n```');
  const missingEval = stageRework('已修复', { requireBlock: true });
  const badJsonEval = stageRework('已修复\n```ovsr-action\n{bad}\n```');
  const dupBlockEval = stageRework(
    '已修复\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```',
  );
  const wrongStageEval = stageRework('误写评审结论\n```ovsr-action\n{"action":"complete","outcome":"approve"}\n```');

  assert.equal(implicitEval.code, 'missing_outcome');
  assert.equal(completeNoOutcomeEval.code, 'missing_outcome');
  assert.equal(missingEval.code, 'missing_action');

  // ① disputed / no_change / 畸形块 / 重复块 / 跨阶段错写 -> 不推进 current_v
  assert.equal(evaluateReworkSettlement({ actionEval: disputedEval, reviewBasis: frozenChanged }).exitFact.reason, 'rework_disputed');
  assert.equal(evaluateReworkSettlement({ actionEval: noChangeEval, reviewBasis: frozenChanged }).exitFact.reason, 'rework_no_change');
  assert.equal(evaluateReworkSettlement({ actionEval: badJsonEval, reviewBasis: frozenChanged }).exitFact.reason, 'invalid_action');
  assert.equal(evaluateReworkSettlement({ actionEval: dupBlockEval, reviewBasis: frozenChanged }).exitFact.reason, 'invalid_action');
  assert.equal(evaluateReworkSettlement({ actionEval: wrongStageEval, reviewBasis: frozenChanged }).exitFact.reason, 'invalid_action');
  assert.equal(evaluateReworkSettlement({ actionEval: disputedEval, reviewBasis: frozenChanged }).acceptDelivery, false);

  // ② live (direct)：必须显式 changed；经 validateStageAction 串联后漏写 outcome/尾块一律落 rework_outcome_missing
  const liveOk = evaluateReworkSettlement({ actionEval: changedEval, reviewBasis: liveBasis });
  assert.equal(liveOk.decision, 'review');
  assert.equal(liveOk.acceptDelivery, true);
  assert.equal(liveOk.implicitOutcome, false);
  for (const miss of [implicitEval, completeNoOutcomeEval, missingEval]) {
    const res = evaluateReworkSettlement({ actionEval: miss, reviewBasis: liveBasis });
    assert.equal(res.decision, 'wait');
    assert.equal(res.acceptDelivery, false);
    assert.equal(res.exitFact.reason, 'rework_outcome_missing');
  }

  // ③ frozen (worktree/reuse)：零变更一律阻断；有变更时经 validateStageAction 串联后容忍漏写按隐式 changed 复审
  const emptyClaimedChanged = evaluateReworkSettlement({ actionEval: changedEval, reviewBasis: frozenEmpty });
  assert.equal(emptyClaimedChanged.decision, 'wait');
  assert.equal(emptyClaimedChanged.acceptDelivery, false);
  assert.equal(emptyClaimedChanged.exitFact.reason, 'rework_no_change');

  for (const miss of [implicitEval, completeNoOutcomeEval, missingEval]) {
    const res = evaluateReworkSettlement({ actionEval: miss, reviewBasis: frozenChanged });
    assert.equal(res.decision, 'review');
    assert.equal(res.acceptDelivery, true);
    assert.equal(res.implicitOutcome, true);
    assert.equal(res.outcome, 'changed');
  }

  // ④ unavailable 禁止自动复审
  const unavailRes = evaluateReworkSettlement({ actionEval: changedEval, reviewBasis: unavailBasis });
  assert.equal(unavailRes.decision, 'wait');
  assert.equal(unavailRes.acceptDelivery, false);
  assert.equal(unavailRes.exitFact.reason, 'review_unverified');

  // 非 completed 终态
  const cancelledRes = evaluateReworkSettlement({ runStatus: 'cancelled', actionEval: changedEval, reviewBasis: frozenChanged });
  assert.equal(cancelledRes.exitFact.class, 'interrupted');
  assert.equal(cancelledRes.exitFact.reason, 'rework_cancelled');
  const failedRes = evaluateReworkSettlement({ runStatus: 'failed', actionEval: changedEval, reviewBasis: frozenChanged });
  assert.equal(failedRes.exitFact.class, 'fault');
  assert.equal(failedRes.exitFact.reason, 'rework_failed');
});

test('resolveResumePlan 单一真相源：未知 targetMembers 整批拒收、圆桌单席与轮次连续性、single 写委托恢复守权', () => {
  const rlPlan = compileCasePlan({
    template: 'review_loop',
    config: { protocolVersion: 1, maxReworks: 2 },
    members: [
      { id: 'author', role: 'author', access: 'write' },
      { id: 'adv', role: 'advisor', access: 'read' },
      { id: 'r1', role: 'reviewer', access: 'read' },
    ],
  }, { strict: true });
  const salonPlan = compileCasePlan({
    template: 'salon',
    config: { protocolVersion: 1, startMode: 'sequential', maxRounds: 2 },
    members: [
      { id: 's1', role: 'peer', access: 'read' },
      { id: 's2', role: 'peer', access: 'read' },
      { id: 'adv', role: 'advisor', access: 'read' },
    ],
  }, { strict: true });
  const singleWritePlan = compileCasePlan({
    template: 'single',
    config: { protocolVersion: 1 },
    members: [{ id: 'm1', role: 'worker', purpose: 'implement', access: 'write' }],
  }, { strict: true });
  const singleReadPlan = compileCasePlan({
    template: 'single',
    config: { protocolVersion: 1 },
    members: [{ id: 'm1', role: 'worker', purpose: 'research', access: 'read' }],
  }, { strict: true });

  // 1) TD-P0-2：显式 targetMembers 含任一未知成员（纯未知、部分失配或空数组）均在控制边界 Fail-Closed
  const reworkFailedEnv = projectExitEnvelope(createExitFact({
    class: 'fault',
    reason: 'rework_failed',
    anchor: { stage: 'rework', sourceRunId: 'run-rw-1', deliveryPostId: 2, broadcastPostId: 4 },
  }));
  for (const badTargets of [['review-typo'], ['author', 'review-typo'], []]) {
    throwsContractError(
      () => resolveResumePlan({
        plan: rlPlan,
        caseState: 'waiting',
        exitEnvelope: reworkFailedEnv,
        targetMembers: badTargets,
        sourceRunAccess: 'write',
        sourceMemberId: 'author',
      }),
      ERROR_CODES.INVALID_INPUT,
      (err) => err.details?.reason === 'unknown_target_member',
    );
  }

  // 合法多目标（含可写作者）统一在 resolveResumePlan 内收敛为 writesWorkspace: false
  const validMultiTarget = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: reworkFailedEnv,
    targetMembers: ['author', 'adv'],
    sourceRunAccess: 'write',
    sourceMemberId: 'author',
  });
  assert.equal(validMultiTarget.writesWorkspace, false);
  assert.deepEqual(validMultiTarget.targetMembers, ['author', 'adv']);

  // 2) TD-P0-3：顺序圆桌拒收多目标，单席定向/默认恢复完整守恒 round / seatIndex / sourceRunId
  const salonFailedLastSeatEnv = projectExitEnvelope(createExitFact({
    class: 'fault',
    reason: 'run_failed',
    anchor: { stage: 'salon_turn', sourceRunId: 'run-s2-r2' },
  }));
  const failedS2Meta = {
    runId: 'run-s2-r2',
    memberId: 's2',
    status: 'failed',
    stage: 'salon_turn',
    round: 2,
    seatIndex: 1,
  };
  for (const nextOpt of [undefined, 'continue']) {
    throwsContractError(
      () => resolveResumePlan({
        plan: salonPlan,
        caseState: 'waiting',
        exitEnvelope: salonFailedLastSeatEnv,
        next: nextOpt,
        targetMembers: ['s1', 's2'],
        sourceRunMeta: failedS2Meta,
        salonLastTurn: failedS2Meta,
      }),
      ERROR_CODES.INVALID_INPUT,
      (err) => err.details?.reason === 'salon_single_target_only',
    );
  }

  const directedS2 = resolveResumePlan({
    plan: salonPlan,
    caseState: 'waiting',
    exitEnvelope: salonFailedLastSeatEnv,
    targetMembers: ['s2'],
    sourceRunMeta: failedS2Meta,
    salonLastTurn: failedS2Meta,
  });
  assert.equal(directedS2.kind, 'salon_next_turn');
  assert.equal(directedS2.round, 2);
  assert.equal(directedS2.seatIndex, 1);
  assert.equal(directedS2.sourceRunId, 'run-s2-r2');
  assert.deepEqual(directedS2.targetMembers, ['s2']);

  const defaultRetryS2 = resolveResumePlan({
    plan: salonPlan,
    caseState: 'waiting',
    exitEnvelope: salonFailedLastSeatEnv,
    sourceRunMeta: failedS2Meta,
    salonLastTurn: failedS2Meta,
  });
  assert.equal(defaultRetryS2.round, 2);
  assert.equal(defaultRetryS2.seatIndex, 1);
  assert.deepEqual(defaultRetryS2.targetMembers, ['s2']);

  // 已完成 s1@r2 遇预算耗尽，默认自动推进至同轮下一席 s2@r2
  const completedS1Meta = {
    runId: 'run-s1-r2',
    memberId: 's1',
    status: 'completed',
    stage: 'salon_turn',
    round: 2,
    seatIndex: 0,
  };
  const budgetNextSeat = resolveResumePlan({
    plan: salonPlan,
    caseState: 'waiting',
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'needs_ruling',
      reason: 'budget_exhausted',
      anchor: { stage: 'salon_turn', sourceRunId: 'run-s1-r2' },
    })),
    extraRuns: 1,
    sourceRunMeta: completedS1Meta,
    salonLastTurn: completedS1Meta,
  });
  assert.equal(budgetNextSeat.kind, 'salon_next_turn');
  assert.equal(budgetNextSeat.round, 2);
  assert.equal(budgetNextSeat.seatIndex, 1);
  assert.deepEqual(budgetNextSeat.targetMembers, ['s2']);

  // 3) TD-P0-5：single 写委托在 retry / answer_human / budget_exhausted 保持 writesWorkspace: true；只读 single 与只读源 Run 保持 false
  const singleEnvs = [
    projectExitEnvelope(createExitFact({ class: 'fault', reason: 'run_failed', anchor: { stage: 'single', sourceRunId: 'run-s1' } })),
    projectExitEnvelope(createExitFact({ class: 'interrupted', reason: 'paused', anchor: { stage: 'single', sourceRunId: 'run-s1' } })),
    projectExitEnvelope(createExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'single', sourceRunId: 'run-s1', askerMemberIds: ['m1'] } })),
    projectExitEnvelope(createExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: { stage: 'single', sourceRunId: 'run-s1' } })),
  ];
  for (const env of singleEnvs) {
    for (const nextOpt of [undefined, 'continue']) {
      const wPlan = resolveResumePlan({
        plan: singleWritePlan,
        caseState: 'waiting',
        exitEnvelope: env,
        next: nextOpt,
        extraRuns: 1,
        sourceRunAccess: 'write',
        sourceMemberId: 'm1',
      });
      assert.equal(wPlan.writesWorkspace, true, `single 写委托 (${env.reason}, next=${String(nextOpt)}) 须保持可写`);

      const roPlan = resolveResumePlan({
        plan: singleReadPlan,
        caseState: 'waiting',
        exitEnvelope: env,
        next: nextOpt,
        extraRuns: 1,
        sourceRunAccess: 'read',
        sourceMemberId: 'm1',
      });
      assert.equal(roPlan.writesWorkspace, false, `single 只读委托 (${env.reason}) 须保持只读`);

      const roSourceOnWrite = resolveResumePlan({
        plan: singleWritePlan,
        caseState: 'waiting',
        exitEnvelope: env,
        next: nextOpt,
        extraRuns: 1,
        sourceRunAccess: 'read',
        sourceMemberId: 'm1',
      });
      assert.equal(roSourceOnWrite.writesWorkspace, false, `只读来源 Run (${env.reason}) 不得升格为写盘`);
    }
  }

  // 4) 盲审回归 1A/1B/3/4：peer_ask_incomplete 按真实来源权限判定、review 预算耗尽显式只读目标不转 rework、next=continue 保盲审、salon 守 maxRounds
  const peerAskIncEnv = projectExitEnvelope(createExitFact({
    class: 'fault',
    reason: 'peer_ask_incomplete',
    anchor: { stage: 'implement', sourceRunId: 'run-ask-reply-1' },
  }));
  assert.equal(
    resolveResumePlan({
      plan: rlPlan,
      caseState: 'waiting',
      exitEnvelope: peerAskIncEnv,
      sourceRunAccess: 'read',
      sourceMemberId: 'adv',
    }).writesWorkspace,
    false,
    '只读顾问发起求助失败不得升格写盘',
  );
  assert.equal(
    resolveResumePlan({
      plan: rlPlan,
      caseState: 'waiting',
      exitEnvelope: peerAskIncEnv,
      sourceRunAccess: 'write',
      sourceMemberId: 'author',
    }).writesWorkspace,
    true,
    '可写作者发起求助失败默认恢复保持可写',
  );

  const reviewBudgetWithBcEnv = projectExitEnvelope(createExitFact({
    class: 'needs_ruling',
    reason: 'budget_exhausted',
    anchor: { stage: 'review', deliveryPostId: 2, broadcastPostId: 5 },
  }));
  const roTargetsOnReviewBudget = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: reviewBudgetWithBcEnv,
    extraRuns: 2,
    targetMembers: ['r1', 'adv'],
  });
  assert.equal(roTargetsOnReviewBudget.kind, 'continue');
  assert.equal(roTargetsOnReviewBudget.writesWorkspace, false);
  assert.deepEqual(roTargetsOnReviewBudget.targetMembers, ['r1', 'adv']);

  for (const badReworkTargets of [['r1', 'adv'], ['adv']]) {
    throwsContractError(
      () => resolveResumePlan({
        plan: rlPlan,
        caseState: 'waiting',
        exitEnvelope: reviewBudgetWithBcEnv,
        next: 'rework',
        targetMembers: badReworkTargets,
      }),
      ERROR_CODES.INVALID_INPUT,
      (err) => err.details?.reason === 'rework_target_not_writable',
    );
  }

  const reviewBudgetNoBcEnv = projectExitEnvelope(createExitFact({
    class: 'needs_ruling',
    reason: 'budget_exhausted',
    anchor: { stage: 'review', deliveryPostId: 2 },
  }));
  const explicitContBlindReview = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: reviewBudgetNoBcEnv,
    next: 'continue',
    extraRuns: 2,
  });
  assert.equal(explicitContBlindReview.kind, 'review');
  assert.equal(explicitContBlindReview.stage, 'review');

  const salonMax1Plan = compileCasePlan({
    template: 'salon',
    config: { protocolVersion: 1, startMode: 'sequential', maxRounds: 1 },
    members: [
      { id: 's1', role: 'peer', access: 'read' },
      { id: 's2', role: 'peer', access: 'read' },
    ],
  }, { strict: true });
  const doneS1R1 = { runId: 'run-s1-r1', memberId: 's1', status: 'completed', stage: 'salon_turn', round: 1, seatIndex: 0 };
  throwsContractError(
    () => resolveResumePlan({
      plan: salonMax1Plan,
      caseState: 'waiting',
      exitEnvelope: projectExitEnvelope(createExitFact({
        class: 'needs_ruling',
        reason: 'budget_exhausted',
        anchor: { stage: 'salon_turn', sourceRunId: 'run-s1-r1' },
      })),
      extraRuns: 1,
      targetMembers: ['s1'],
      sourceRunMeta: doneS1R1,
      salonLastTurn: doneS1R1,
    }),
    ERROR_CODES.INVALID_INPUT,
    (err) => err.details?.reason === 'max_rounds_reached',
  );

  // 盲审第二轮回归：顺序圆桌末席失败后回绕已完成首席须推进到下一轮并受 maxRounds 约束；重试失败末席本身留在本轮
  const failedS2R1 = { runId: 'run-s2-r1', memberId: 's2', status: 'failed', stage: 'salon_turn', round: 1, seatIndex: 1 };
  const s2FailEnv = projectExitEnvelope(createExitFact({
    class: 'fault',
    reason: 'salon_turn_failed',
    anchor: { stage: 'salon_turn', sourceRunId: 'run-s2-r1' },
  }));
  throwsContractError(
    () => resolveResumePlan({
      plan: salonMax1Plan,
      caseState: 'waiting',
      exitEnvelope: s2FailEnv,
      targetMembers: ['s1'],
      sourceRunMeta: failedS2R1,
      salonLastTurn: failedS2R1,
    }),
    ERROR_CODES.INVALID_INPUT,
    (err) => err.details?.reason === 'max_rounds_reached',
  );
  const retryFailedS2 = resolveResumePlan({
    plan: salonMax1Plan,
    caseState: 'waiting',
    exitEnvelope: s2FailEnv,
    targetMembers: ['s2'],
    sourceRunMeta: failedS2R1,
    salonLastTurn: failedS2R1,
  });
  assert.equal(retryFailedS2.kind, 'salon_next_turn');
  assert.equal(retryFailedS2.round, 1);
  assert.equal(retryFailedS2.seatIndex, 1);
  assert.deepEqual(retryFailedS2.targetMembers, ['s2']);

  // 盲审第二轮回归：review_unverified 指定单名 reviewer 保持定向盲审；指定非 reviewer 走只读 continue；显式 next='review' 拒收非 reviewer
  const unverifiedEnv = projectExitEnvelope(createExitFact({
    class: 'needs_ruling',
    reason: 'review_unverified',
    anchor: { stage: 'review', deliveryPostId: 2, broadcastPostId: 5 },
  }));
  const singleRev = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: unverifiedEnv,
    targetMembers: ['r1'],
  });
  assert.equal(singleRev.kind, 'review');
  assert.equal(singleRev.writesWorkspace, false);
  assert.deepEqual(singleRev.targetMembers, ['r1']);

  const advOnUnverified = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    exitEnvelope: unverifiedEnv,
    targetMembers: ['adv'],
  });
  assert.equal(advOnUnverified.kind, 'continue');
  assert.equal(advOnUnverified.writesWorkspace, false);
  assert.deepEqual(advOnUnverified.targetMembers, ['adv']);

  throwsContractError(
    () => resolveResumePlan({
      plan: rlPlan,
      caseState: 'waiting',
      exitEnvelope: unverifiedEnv,
      next: 'review',
      targetMembers: ['author'],
    }),
    ERROR_CODES.INVALID_INPUT,
    (err) => err.details?.reason === 'review_target_not_reviewer',
  );

  // R3 #3：顺序圆桌末席持有未消费 returnHold 时视为原席位未完成，默认恢复与定向原席均留在本轮，向前回绕仍受 maxRounds 拦截
  const completedS2R1 = { runId: 'run-s2-r1-ask', memberId: 's2', status: 'completed', stage: 'salon_turn', round: 1, seatIndex: 1 };
  const holdFailEnv = projectExitEnvelope(createExitFact({
    class: 'fault',
    reason: 'worker_preset_missing',
    anchor: { stage: 'salon_turn', sourceRunId: 'run-s1-ask-reply' },
  }));
  const holdDefault = resolveResumePlan({
    plan: salonMax1Plan,
    caseState: 'waiting',
    exitEnvelope: holdFailEnv,
    salonLastTurn: completedS2R1,
    hasPendingReturnHold: true,
  });
  assert.equal(holdDefault.kind, 'salon_next_turn');
  assert.equal(holdDefault.round, 1);
  assert.equal(holdDefault.seatIndex, 1);
  assert.deepEqual(holdDefault.targetMembers, ['s2']);

  const holdDirectedS2 = resolveResumePlan({
    plan: salonMax1Plan,
    caseState: 'waiting',
    exitEnvelope: holdFailEnv,
    targetMembers: ['s2'],
    salonLastTurn: completedS2R1,
    hasPendingReturnHold: true,
  });
  assert.equal(holdDirectedS2.round, 1);
  assert.equal(holdDirectedS2.seatIndex, 1);
  assert.deepEqual(holdDirectedS2.targetMembers, ['s2']);

  throwsContractError(
    () => resolveResumePlan({
      plan: salonMax1Plan,
      caseState: 'waiting',
      exitEnvelope: holdFailEnv,
      targetMembers: ['s1'],
      salonLastTurn: completedS2R1,
      hasPendingReturnHold: true,
    }),
    ERROR_CODES.INVALID_INPUT,
    (err) => err.details?.reason === 'max_rounds_reached',
  );
});
