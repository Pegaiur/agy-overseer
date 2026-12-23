// tests/unit/shared/protocol-resume.test.mjs — src/shared/protocol-resume.mjs 盲写三态分流、非写 retry 解耦、圆桌游标重置与只读 continue 收口单测。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compileCasePlan,
  createExitFact,
  projectExitEnvelope,
  resolveResumePlan,
} from '../../../src/shared/protocol.mjs';
import { ERROR_CODES } from '../../../src/shared/validation.mjs';
import { throwsContractError } from '../../support/asserts.mjs';

test('Batch 5A：盲写三态分流、非写 retry 目标绑定解耦、顺序圆桌盲写后游标重置与 turnSettled 三态', () => {
  const salonBlindPlan = compileCasePlan({
    template: 'salon',
    config: { protocolVersion: 1, startMode: 'blind_parallel', maxRounds: 2 },
    members: [
      { id: 's1', role: 'peer', access: 'read' },
      { id: 's2', role: 'peer', access: 'read' },
    ],
  }, { strict: true });
  const blindConsultPlan = compileCasePlan({
    template: 'consult',
    config: { protocolVersion: 1, independentReview: true },
    members: [
      { id: 'e1', role: 'advisor', access: 'read' },
      { id: 'e2', role: 'advisor', access: 'read' },
    ],
  }, { strict: true });
  const openConsultPlan = compileCasePlan({
    template: 'consult',
    config: { protocolVersion: 1, independentReview: false },
    members: [
      { id: 'e1', role: 'advisor', access: 'read' },
      { id: 'e2', role: 'advisor', access: 'read' },
    ],
  }, { strict: true });

  // 1) P1-1：salon_blind / 盲审 consult partial_failure -> review（允许多目标重审）；in_flight 抛 STALE_CONTROL；ready_to_publish 放行
  const salonFailEnv = projectExitEnvelope(createExitFact({
    class: 'fault',
    reason: 'partial_failure',
    anchor: { stage: 'salon_blind', solicitPostId: 10 },
  }));
  for (const nextOpt of [undefined, 'continue']) {
    const reopen = resolveResumePlan({
      plan: salonBlindPlan,
      exitEnvelope: salonFailEnv,
      next: nextOpt,
      targetMembers: ['s1', 's2'],
      blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
      currentSolicitBlind: true,
    });
    assert.equal(reopen.kind, 'review');
    assert.equal(reopen.stage, 'salon_blind');
    assert.deepEqual(reopen.targetMembers, ['s1', 's2']);

    throwsContractError(
      () => resolveResumePlan({
        plan: salonBlindPlan,
        exitEnvelope: salonFailEnv,
        next: nextOpt,
        blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
        currentSolicitBlind: true,
      }),
      ERROR_CODES.STALE_CONTROL,
      (err) => err.details?.reason === 'blind_review_pending',
    );

    const readyCont = resolveResumePlan({
      plan: salonBlindPlan,
      exitEnvelope: salonFailEnv,
      next: nextOpt,
      blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 10 },
      currentSolicitBlind: true,
    });
    assert.equal(readyCont.kind, 'continue');
    assert.equal(readyCont.writesWorkspace, false);
  }

  // 兼容已持久化的旧 needs_ruling / blind_review_pending 退出事实
  const legacyPendingEnv = projectExitEnvelope(createExitFact({
    class: 'needs_ruling',
    reason: 'blind_review_pending',
    anchor: { stage: 'salon_blind', solicitPostId: 10 },
  }));
  const legacyReopen = resolveResumePlan({
    plan: salonBlindPlan,
    exitEnvelope: legacyPendingEnv,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    currentSolicitBlind: true,
  });
  assert.equal(legacyReopen.kind, 'review');
  assert.equal(legacyReopen.stage, 'salon_blind');

  // 普通 consult 显式盲写 Q 失败重开盲审；盲审 consult 发布 B1 后二段非盲 continue 失败不误重开盲审
  const openBlindFail = resolveResumePlan({
    plan: openConsultPlan,
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'fault',
      reason: 'partial_failure',
      anchor: { stage: 'consult', solicitPostId: 20 },
    })),
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 20 },
    currentSolicitBlind: true,
  });
  assert.equal(openBlindFail.kind, 'review');
  assert.equal(openBlindFail.stage, 'consult');

  const postB1ContinueFail = resolveResumePlan({
    plan: blindConsultPlan,
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'fault',
      reason: 'partial_failure',
      anchor: { stage: 'consult', solicitPostId: 30, broadcastPostId: 15 },
    })),
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    currentSolicitBlind: false,
  });
  assert.equal(postB1ContinueFail.kind, 'retry');
  assert.equal(postB1ContinueFail.broadcastPostId, 15);

  // 2) P1-2：非写 retry 目标绑定解耦——单席 fault 与 sourceIsAskReply=true 绑定来源；paused(interrupted) 不强绑
  const faultRetry = resolveResumePlan({
    plan: openConsultPlan,
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'fault',
      reason: 'peer_ask_incomplete',
      anchor: { stage: 'consult', sourceRunId: 'run-e1' },
    })),
    sourceRunAccess: 'read',
    sourceMemberId: 'e1',
  });
  assert.equal(faultRetry.writesWorkspace, false);
  assert.deepEqual(faultRetry.targetMembers, ['e1']);

  const pausedRetry = resolveResumePlan({
    plan: openConsultPlan,
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'interrupted',
      reason: 'paused',
      anchor: { stage: 'consult', sourceRunId: 'run-e2' },
    })),
    sourceRunAccess: 'read',
    sourceMemberId: 'e2',
  });
  assert.equal(pausedRetry.targetMembers, undefined, 'pause 不得无条件绑定活跃席以免跳过他席 returnHold');

  const pausedAskReplyRetry = resolveResumePlan({
    plan: openConsultPlan,
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'interrupted',
      reason: 'run_cancelled',
      anchor: { stage: 'consult', sourceRunId: 'run-ask-reply' },
    })),
    sourceRunAccess: 'read',
    sourceMemberId: 'e1',
    sourceIsAskReply: true,
  });
  assert.deepEqual(pausedAskReplyRetry.targetMembers, ['e1']);

  // 3) P1-3：盲写广播后重置游标至 minRound（超限抛 max_rounds_reached）、turnSettled 三态、历史 failed_incomplete 不污染新 Q2
  const afterBlindEnv = projectExitEnvelope(createExitFact({
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: { stage: 'salon_blind', solicitPostId: 22, broadcastPostId: 25, askerMemberIds: ['s2'] },
  }));
  const afterBlindNext = resolveResumePlan({
    plan: salonBlindPlan,
    exitEnvelope: afterBlindEnv,
    next: 'continue',
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    currentSolicitBlind: true,
    currentSolicitPublished: true,
    salonLastTurn: { runId: 'r-old', memberId: 's2', status: 'completed', stage: 'salon_turn', round: 1, seatIndex: 1, turnSettled: true },
    maxSalonTurnRound: 1,
  });
  assert.equal(afterBlindNext.kind, 'salon_next_turn');
  assert.equal(afterBlindNext.round, 2);
  assert.equal(afterBlindNext.seatIndex, 0);
  assert.deepEqual(afterBlindNext.targetMembers, ['s1']);

  const afterBlindDirected = resolveResumePlan({
    plan: salonBlindPlan,
    exitEnvelope: afterBlindEnv,
    next: 'continue',
    targetMembers: ['s2'],
    currentSolicitBlind: true,
    currentSolicitPublished: true,
    salonLastTurn: { runId: 'r-old', memberId: 's2', status: 'completed', stage: 'salon_turn', round: 1, seatIndex: 1, turnSettled: true },
    maxSalonTurnRound: 1,
  });
  assert.equal(afterBlindDirected.round, 2);
  assert.equal(afterBlindDirected.seatIndex, 1);
  assert.deepEqual(afterBlindDirected.targetMembers, ['s2']);

  throwsContractError(
    () => resolveResumePlan({
      plan: salonBlindPlan,
      exitEnvelope: afterBlindEnv,
      next: 'continue',
      currentSolicitBlind: true,
      currentSolicitPublished: true,
      maxSalonTurnRound: 2,
    }),
    ERROR_CODES.INVALID_INPUT,
    (err) => err.details?.reason === 'max_rounds_reached',
  );

  // 盲写后再次 pause 抹掉 anchor.broadcastPostId 时，仍以客观账本 pendingBlindBroadcastPostId 重置游标并守住 maxRounds
  const seqMax1Plan = compileCasePlan({
    template: 'salon',
    config: { protocolVersion: 1, startMode: 'sequential', maxRounds: 1, salonEnd: 'unanimous' },
    members: [
      { id: 's1', role: 'peer', access: 'read' },
      { id: 's2', role: 'peer', access: 'read' },
    ],
  }, { strict: true });
  throwsContractError(
    () => resolveResumePlan({
      plan: seqMax1Plan,
      exitEnvelope: projectExitEnvelope(createExitFact({
        class: 'interrupted',
        reason: 'paused',
        anchor: { stage: 'salon_blind', solicitPostId: 22 },
      })),
      next: 'continue',
      currentSolicitBlind: true,
      currentSolicitPublished: true,
      salonLastTurn: { runId: 'r-s1', memberId: 's1', status: 'completed', stage: 'salon_turn', round: 1, seatIndex: 0, turnSettled: true },
      maxSalonTurnRound: 1,
      pendingBlindBroadcastPostId: 25,
    }),
    ERROR_CODES.INVALID_INPUT,
    (err) => err.details?.reason === 'max_rounds_reached',
  );

  // blindBlocked=true 绝不被 anchor.broadcastPostId 覆盖；anchor 缺 solicitPostId 且缺 broadcastPostId 时 failed_incomplete 保守为未公开
  throwsContractError(
    () => resolveResumePlan({
      plan: salonBlindPlan,
      exitEnvelope: projectExitEnvelope(createExitFact({
        class: 'interrupted',
        reason: 'paused',
        anchor: { stage: 'salon_blind', broadcastPostId: 9 },
      })),
      blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 12 },
    }),
    ERROR_CODES.STALE_CONTROL,
    (err) => err.details?.reason === 'blind_review_pending',
  );

  const conservativeLegacyFail = resolveResumePlan({
    plan: salonBlindPlan,
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'fault',
      reason: 'partial_failure',
      anchor: { stage: 'salon_blind' },
    })),
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
  });
  assert.equal(conservativeLegacyFail.kind, 'review');

  // turnSettled=false 即使 status=completed 仍原席重试
  const unsettledS1 = resolveResumePlan({
    plan: salonBlindPlan,
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'needs_ruling',
      reason: 'budget_exhausted',
      anchor: { stage: 'salon_turn', sourceRunId: 'r-s1' },
    })),
    extraRuns: 1,
    sourceRunMeta: { runId: 'r-s1', memberId: 's1', status: 'completed', stage: 'salon_turn', round: 2, seatIndex: 0, turnSettled: false },
  });
  assert.deepEqual(unsettledS1.targetMembers, ['s1']);
  assert.equal(unsettledS1.round, 2);

  // P2-1：末处只读 continue 补齐 deliveryPostId / broadcastPostId 透传
  const fallbackCont = resolveResumePlan({
    plan: openConsultPlan,
    exitEnvelope: projectExitEnvelope(createExitFact({
      class: 'converged',
      reason: 'consult_gathered',
      anchor: { stage: 'consult', deliveryPostId: 7, broadcastPostId: 12 },
    })),
    next: 'continue',
  });
  assert.equal(fallbackCont.kind, 'continue');
  assert.equal(fallbackCont.deliveryPostId, 7);
  assert.equal(fallbackCont.broadcastPostId, 12);

  // 4) 盲审复核回归：ready_to_publish 守住圆桌单席约束，自定义 pause(reason='ask_human') 不遮蔽盲写三态
  for (const nextOpt of [undefined, 'continue']) {
    throwsContractError(
      () => resolveResumePlan({
        plan: salonBlindPlan,
        exitEnvelope: salonFailEnv,
        next: nextOpt,
        targetMembers: ['s2', 's1'],
        blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 10 },
        currentSolicitBlind: true,
      }),
      ERROR_CODES.INVALID_INPUT,
      (err) => err.details?.reason === 'salon_single_target_only',
    );
  }

  const customPauseBlindEnv = projectExitEnvelope(createExitFact({
    class: 'interrupted',
    reason: 'ask_human',
    anchor: { stage: 'salon_blind', solicitPostId: 10 },
  }));
  throwsContractError(
    () => resolveResumePlan({
      plan: salonBlindPlan,
      exitEnvelope: customPauseBlindEnv,
      blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
      currentSolicitBlind: true,
    }),
    ERROR_CODES.STALE_CONTROL,
    (err) => err.details?.reason === 'blind_review_pending',
  );
  const customPauseReady = resolveResumePlan({
    plan: salonBlindPlan,
    exitEnvelope: customPauseBlindEnv,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 10 },
    currentSolicitBlind: true,
  });
  assert.equal(customPauseReady.kind, 'continue');
  assert.equal(customPauseReady.writesWorkspace, false);
  const customPauseFailed = resolveResumePlan({
    plan: salonBlindPlan,
    exitEnvelope: customPauseBlindEnv,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    currentSolicitBlind: true,
    currentSolicitPublished: false,
  });
  assert.equal(customPauseFailed.kind, 'review');
  assert.equal(customPauseFailed.stage, 'salon_blind');

  // 5) 复审回归：consult 双向切换盲写属性后的 ask_human 路由 + pause(reason='no_gather_broadcast') 不遮蔽盲写三态
  throwsContractError(
    () => resolveResumePlan({
      plan: openConsultPlan,
      exitEnvelope: projectExitEnvelope(createExitFact({
        class: 'needs_ruling',
        reason: 'ask_human',
        anchor: { stage: 'consult', solicitPostId: 40, broadcastPostId: 41, askerMemberIds: ['e1'], questionPostIds: [42] },
      })),
      currentSolicitBlind: true,
      currentSolicitPublished: true,
    }),
    ERROR_CODES.INVALID_INPUT,
    (err) => err.details?.reason === 'ruling_direction_required',
  );

  for (const nextOpt of [undefined, 'continue']) {
    const openContAsk = resolveResumePlan({
      plan: blindConsultPlan,
      exitEnvelope: projectExitEnvelope(createExitFact({
        class: 'needs_ruling',
        reason: 'ask_human',
        anchor: { stage: 'consult', solicitPostId: 50, broadcastPostId: 51, askerMemberIds: ['e2'], questionPostIds: [52] },
      })),
      next: nextOpt,
      currentSolicitBlind: false,
      currentSolicitPublished: true,
    });
    assert.equal(openContAsk.kind, 'answer_human');
    assert.deepEqual(openContAsk.targetMembers, ['e2']);
  }

  const pauseNoBcEnv = projectExitEnvelope(createExitFact({
    class: 'interrupted',
    reason: 'no_gather_broadcast',
    anchor: { stage: 'salon_blind', solicitPostId: 10 },
  }));
  throwsContractError(
    () => resolveResumePlan({
      plan: salonBlindPlan,
      exitEnvelope: pauseNoBcEnv,
      blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
      currentSolicitBlind: true,
      currentSolicitPublished: false,
    }),
    ERROR_CODES.STALE_CONTROL,
    (err) => err.details?.reason === 'blind_review_pending',
  );
  const pauseNoBcReady = resolveResumePlan({
    plan: salonBlindPlan,
    exitEnvelope: pauseNoBcEnv,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 10 },
    currentSolicitBlind: true,
    currentSolicitPublished: false,
  });
  assert.equal(pauseNoBcReady.kind, 'continue');
  assert.equal(pauseNoBcReady.writesWorkspace, false);
});
