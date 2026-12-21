// tests/unit/shared/protocol-decisions.test.mjs — evaluateReviewGather 与 evaluateReworkSettlement（含 validateStageAction 串联）单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseOvsrAction, validateStageAction } from '../../../src/shared/peer.mjs';
import {
  compileCasePlan,
  createReviewBasis,
  evaluateReviewGather,
  evaluateReworkSettlement,
} from '../../../src/shared/protocol.mjs';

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
  assert.deepEqual(pDup.errorMemberIds, ['rev1']);
  assert.deepEqual(pDup.errorDetails, [{ memberId: 'rev1', code: 'duplicate_action' }]);

  const pIncompleteOverDup = evaluateReviewGather({
    plan,
    replies: [
      { fromMember: 'rev1', postId: 1, payload: { actionError: { code: 'duplicate_action' } } },
      { fromMember: 'rev2', postId: 2, payload: { actionError: { code: 'action_parse_incomplete' } } },
    ],
    reviewBasis: frozenOk,
  });
  assert.equal(pIncompleteOverDup.exitFact.reason, 'action_parse_incomplete');
  assert.deepEqual(pIncompleteOverDup.errorDetails, [
    { memberId: 'rev1', code: 'duplicate_action' },
    { memberId: 'rev2', code: 'action_parse_incomplete' },
  ]);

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
