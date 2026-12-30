// tests/unit/protocol/v6-step-plan.test.ts — V6 step-plan 全分支、reconstructPlanFromV6Room、借入持久席复用与共享清票函数单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  compileRunTurnSpec,
  isMessageClearingControlPost,
  reconstructPlanFromV6Room,
  resolveCodexEphemeralPolicy,
  resolveDynamicCanAskForRoster,
  resolveStepPlan,
  shouldPersistCodexDefaultEphemeral,
  validateExternalCodexEphemeralInput,
  type V6RoomConfig,
} from '@ovsr/protocol';
import { isMessageClearingControlPost as isMessageClearingFromUi } from '@ovsr/protocol/ui';

function makeV6RoomConfig(overrides: Partial<V6RoomConfig> = {}): V6RoomConfig {
  return {
    version: 6,
    kind: 'room',
    policy: 'verify_loop',
    blind: true,
    nextInlineSlot: 4,
    rosterRevision: 1,
    removedMemberIds: [],
    ...overrides,
  };
}

function makeVerifyLoopPlan(includeBorrowedAdvisor = false) {
  const v6 = makeV6RoomConfig({ policy: 'verify_loop', blind: true });
  const members: Array<Record<string, unknown>> = [
    {
      id: 'author',
      role: 'author',
      access: 'write',
      purpose: 'implement',
      seatKind: 'inline',
      slotIndex: 1,
      profile: 'codex-gpt',
      adapter: 'codex-gpt',
      inlinePeer: true,
      canAskSpec: true,
      canAsk: includeBorrowedAdvisor ? ['rev1', 'rev2', 'adv'] : ['rev1', 'rev2'],
      ephemeralTriState: 'persistent',
    },
    {
      id: 'rev1',
      role: 'reviewer',
      access: 'read',
      purpose: 'review',
      seatKind: 'inline',
      slotIndex: 2,
      profile: 'agy-acp',
      adapter: 'agy-acp',
      inlinePeer: false,
      canAskSpec: false,
      canAsk: [],
      ephemeralTriState: 'unspecified',
    },
    {
      id: 'rev2',
      role: 'reviewer',
      access: 'read',
      purpose: 'review',
      seatKind: 'inline',
      slotIndex: 3,
      profile: 'codex-gpt',
      adapter: 'codex-gpt',
      inlinePeer: false,
      canAskSpec: false,
      canAsk: [],
      ephemeralTriState: 'unspecified',
    },
  ];
  if (includeBorrowedAdvisor) {
    members.push({
      id: 'adv',
      role: 'advisor',
      access: 'read',
      purpose: 'consult',
      seatKind: 'borrowed',
      workerInstanceId: 'wrk-11111111-2222-3333-4444-555555555555',
      profile: 'agy-expert',
      adapter: 'agy-acp',
      inlinePeer: false,
      canAskSpec: false,
      canAsk: [],
      ephemeralTriState: 'persistent',
      ephemeral: false,
    });
  }
  const plan = reconstructPlanFromV6Room({
    template: 'review_loop',
    brief: '实现核心算法并双审',
    config: { v6, maxRuns: 12, maxReworks: 2, peerMode: 'inline' },
    members,
  });
  return { v6, plan };
}

test('reconstructPlanFromV6Room 直接消费持久化 V6 冻结名册且拒绝历史 V5 配置', () => {
  const { plan } = makeVerifyLoopPlan(true);
  assert.deepEqual(plan.producers, ['author']);
  assert.deepEqual(plan.reviewers, ['rev1', 'rev2']);
  assert.deepEqual(plan.advisors, ['adv']);
  const adv = plan.members.find((m) => m.id === 'adv')!;
  assert.equal(adv.seatKind, 'borrowed');
  assert.equal(adv.workerInstanceId, 'wrk-11111111-2222-3333-4444-555555555555');
  assert.equal(adv.ephemeralTriState, 'persistent');
  assert.equal(adv.inlinePeer, false);
  assert.equal(plan.members.find((m) => m.id === 'author')?.slotIndex, 1);

  assert.throws(
    () =>
      reconstructPlanFromV6Room({
        template: 'consult',
        brief: 'legacy',
        config: { protocolVersion: 1 },
        members: [{ id: 'm1', adapter: 'agy-acp' }],
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.UNSUPPORTED &&
      err.reason === 'legacy_v5_case_readonly',
  );

  // P0#1：verify_loop 拒绝借入持久 Worker 担任正式 reviewer
  assert.throws(
    () =>
      reconstructPlanFromV6Room({
        template: 'review_loop',
        brief: 'verify_loop 借入审校拦截',
        config: { v6: makeV6RoomConfig({ policy: 'verify_loop', blind: true }), maxRuns: 12 },
        members: [
          {
            id: 'author',
            role: 'author',
            access: 'write',
            seatKind: 'inline',
            slotIndex: 1,
            profile: 'codex-gpt',
            adapter: 'codex-gpt',
          },
          {
            id: 'rev_borrowed',
            role: 'reviewer',
            access: 'read',
            seatKind: 'borrowed',
            workerInstanceId: 'wrk-borrowed-rev-1',
            profile: 'agy-acp',
            adapter: 'agy-acp',
          },
        ],
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.UNSUPPORTED &&
      err.reason === 'persistent_worker_blind_unsupported',
  );
});

test('resolveDynamicCanAskForRoster 按 canAskSpec 在增删成员后动态重解析白名单', () => {
  const initial = [
    { id: 'a', canAskSpec: 'default' as const },
    { id: 'b', canAskSpec: true },
    { id: 'c', canAskSpec: ['a', 'removed_seat'] as const },
    { id: 'd', canAskSpec: false },
  ];
  const resolvedSalon = resolveDynamicCanAskForRoster(initial, 'salon');
  assert.deepEqual(resolvedSalon[0]!.canAsk, ['b', 'c', 'd']);
  assert.deepEqual(resolvedSalon[1]!.canAsk, ['a', 'c', 'd']);
  assert.deepEqual(resolvedSalon[2]!.canAsk, ['a']);
  assert.deepEqual(resolvedSalon[3]!.canAsk, []);

  const resolvedConsult = resolveDynamicCanAskForRoster(initial, 'consult');
  assert.deepEqual(resolvedConsult[0]!.canAsk, []);
  assert.deepEqual(resolvedConsult[1]!.canAsk, ['a', 'c', 'd']);
});

test('resolveStepPlan：mutate_only、缺卷原 Q 补跑（仅补仍在册缺席、禁注 message）与局部 publish', () => {
  const { v6, plan } = makeVerifyLoopPlan(false);
  const exitIncomplete = buildProtocolExitFact({
    class: 'fault',
    reason: 'review_incomplete',
    anchor: { stage: 'review', solicitPostId: 10, deliveryPostId: 5, cycle: 0 },
  });
  const incompleteHint = {
    solicitPostId: 10,
    stage: 'review' as const,
    requiredMembers: ['rev1', 'rev2'],
    repliedMembers: ['rev1'],
    missingMembers: ['rev2'],
    deliveryPostId: 5,
    cycle: 0,
    hasValidReply: true,
  };

  // 1. 纯调席 -> mutate_only
  const mutateOnly = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 10,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: exitIncomplete,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    incompleteBlindSolicit: incompleteHint,
    lastDelivery: { postId: 5, producerId: 'author' },
    hasRosterChanges: true,
  });
  assert.equal(mutateOnly.kind, 'mutate_only');
  assert.equal(mutateOnly.publish, false);

  // 2. 纯 publish -> mutate_only(publish:true)；0 有效回复拒收 blind_review_empty
  const pubOnly = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 10,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: exitIncomplete,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    incompleteBlindSolicit: incompleteHint,
    lastDelivery: { postId: 5, producerId: 'author' },
    publish: true,
  });
  assert.equal(pubOnly.kind, 'mutate_only');
  assert.equal(pubOnly.publish, true);
  assert.equal(pubOnly.publishSolicitPostId, 10);

  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: v6,
        caseState: 'waiting',
        currentV: 5,
        currentQ: 10,
        remainingRuns: 4,
        unresolvedRunIds: [],
        exitFact: exitIncomplete,
        blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
        incompleteBlindSolicit: { ...incompleteHint, hasValidReply: false, repliedMembers: [] },
        lastDelivery: { postId: 5, producerId: 'author' },
        publish: true,
      }),
    (err: unknown) => err instanceof ContractError && err.reason === 'blind_review_empty',
  );

  // 3. 缺卷原 Q 补跑：仅补仍在册原缺席 rev2；禁注新 message
  const refill = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 10,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: exitIncomplete,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    incompleteBlindSolicit: incompleteHint,
    lastDelivery: { postId: 5, producerId: 'author' },
  });
  assert.equal(refill.kind, 'launch');
  if (refill.kind === 'launch') {
    assert.equal(refill.launchKind, 'reuse_blind_solicit');
    assert.equal(refill.reuseSolicitPostId, 10);
    assert.deepEqual(refill.targetMembers, ['rev2']);
  }

  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: v6,
        caseState: 'waiting',
        currentV: 5,
        currentQ: 10,
        remainingRuns: 4,
        unresolvedRunIds: [],
        exitFact: exitIncomplete,
        blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
        incompleteBlindSolicit: incompleteHint,
        lastDelivery: { postId: 5, producerId: 'author' },
        message: '新增约束',
      }),
    (err: unknown) =>
      err instanceof ContractError && err.reason === 'incomplete_blind_refill_forbids_message',
  );

  // 原缺席成员已被移出名册时，拒绝换人顶替并提示改用 publish 或 blind:true
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: v6,
        caseState: 'waiting',
        currentV: 5,
        currentQ: 10,
        remainingRuns: 4,
        unresolvedRunIds: [],
        exitFact: exitIncomplete,
        blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
        incompleteBlindSolicit: {
          ...incompleteHint,
          requiredMembers: ['rev1', 'rev_removed'],
          missingMembers: ['rev_removed'],
        },
        lastDelivery: { postId: 5, producerId: 'author' },
      }),
    (err: unknown) => err instanceof ContractError && err.reason === 'no_surviving_missing_members',
  );

  // P1#5：缺卷原 Q 补跑显式 targetMembers 禁止包含已交卷成员 rev1，仅允许 survivingMissing 非空子集
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: v6,
        caseState: 'waiting',
        currentV: 5,
        currentQ: 10,
        remainingRuns: 4,
        unresolvedRunIds: [],
        exitFact: exitIncomplete,
        blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
        incompleteBlindSolicit: incompleteHint,
        lastDelivery: { postId: 5, producerId: 'author' },
        targetMembers: ['rev1'],
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'target_already_replied',
  );
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: v6,
        caseState: 'waiting',
        currentV: 5,
        currentQ: 10,
        remainingRuns: 4,
        unresolvedRunIds: [],
        exitFact: exitIncomplete,
        blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
        incompleteBlindSolicit: incompleteHint,
        lastDelivery: { postId: 5, producerId: 'author' },
        targetMembers: ['rev1', 'rev2'],
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'target_already_replied',
  );
  const explicitMissingRefill = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 10,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: exitIncomplete,
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
    incompleteBlindSolicit: incompleteHint,
    lastDelivery: { postId: 5, producerId: 'author' },
    targetMembers: ['rev2'],
  });
  assert.equal(explicitMissingRefill.kind, 'launch');
  if (explicitMissingRefill.kind === 'launch') {
    assert.equal(explicitMissingRefill.launchKind, 'reuse_blind_solicit');
    assert.deepEqual(explicitMissingRefill.targetMembers, ['rev2']);
  }
});

test('resolveStepPlan：ask_human 恢复、写后预算耗尽直评 current_v、retry/rework 与借入持久席禁入盲审', () => {
  const { v6, plan } = makeVerifyLoopPlan(false);

  // 1. 答复 ask_human（implement 阶段）：恢复原提问者/写权/周期并校验配对预算（1 + 2 = 3）
  const exitAsk = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: { stage: 'implement', cycle: 0, askerMemberIds: ['author'], questionPostIds: [7] },
  });
  const answer = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 3,
    unresolvedRunIds: [],
    exitFact: exitAsk,
    lastRun: { runId: 'run-a1', memberId: 'author', access: 'write', stage: 'implement', cycle: 0 },
    message: '请采用方案 A 继续实现',
  });
  assert.equal(answer.kind, 'launch');
  if (answer.kind === 'launch') {
    assert.equal(answer.launchKind, 'answer_human');
    assert.equal(answer.stage, 'implement');
    assert.equal(answer.writesWorkspace, true);
    assert.deepEqual(answer.targetMembers, ['author']);
    assert.equal(answer.cycle, 0);
  }

  // 配对预算不足（仅 2 < 3）拒收 budget_exhausted
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: v6,
        caseState: 'waiting',
        currentV: 0,
        currentQ: 0,
        remainingRuns: 2,
        unresolvedRunIds: [],
        exitFact: exitAsk,
        lastRun: { runId: 'run-a1', memberId: 'author', access: 'write', stage: 'implement', cycle: 0 },
        message: '继续',
      }),
    (err: unknown) => err instanceof ContractError && err.reason === 'budget_exhausted',
  );

  // 2. 写后预算耗尽补预算直评 current_v（绝不重复写）
  const exitBudgetAfterWrite = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'budget_exhausted',
    anchor: { stage: 'review', deliveryPostId: 12, cycle: 0 },
  });
  const directReview = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 12,
    currentQ: 0,
    remainingRuns: 0,
    extraRuns: 2,
    unresolvedRunIds: [],
    exitFact: exitBudgetAfterWrite,
    lastDelivery: { postId: 12, producerId: 'author' },
  });
  assert.equal(directReview.kind, 'launch');
  if (directReview.kind === 'launch') {
    assert.equal(directReview.launchKind, 'review');
    assert.equal(directReview.stage, 'review');
    assert.equal(directReview.blind, true);
    assert.equal(directReview.writesWorkspace, false);
    assert.equal(directReview.deliveryPostId, 12);
    assert.deepEqual(directReview.targetMembers, ['rev1', 'rev2']);
  }

  // 3. 写后 retry 与 rework
  const retryPlan = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 3,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'needs_ruling',
      reason: 'write_delivery_unverified',
      anchor: { stage: 'implement', cycle: 0, sourceRunId: 'run-w1' },
    }),
    lastRun: { runId: 'run-w1', memberId: 'author', access: 'write', stage: 'implement', cycle: 0 },
    next: 'retry',
  });
  assert.equal(retryPlan.kind, 'launch');
  if (retryPlan.kind === 'launch') {
    assert.equal(retryPlan.launchKind, 'retry');
    assert.equal(retryPlan.writesWorkspace, true);
    assert.equal(retryPlan.cycle, 0);
  }

  const reworkPlan = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 12,
    currentQ: 13,
    remainingRuns: 3,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'needs_ruling',
      reason: 'max_reworks_reached',
      anchor: { stage: 'review', cycle: 0, deliveryPostId: 12, solicitPostId: 13, broadcastPostId: 14 },
    }),
    lastDelivery: { postId: 12, producerId: 'author' },
    validGatherForCurrentV: { solicitPostId: 13, broadcastPostId: 14, deliveryPostId: 12, kind: 'gather' },
    nextReworkCycle: 1,
    next: 'rework',
  });
  assert.equal(reworkPlan.kind, 'launch');
  if (reworkPlan.kind === 'launch') {
    assert.equal(reworkPlan.launchKind, 'rework');
    assert.equal(reworkPlan.cycle, 1);
    assert.equal(reworkPlan.writesWorkspace, true);
  }

  // 4. 借入持久 Worker 禁止进入正式盲审批次（含 consult 传 blind:true）
  const consultV6 = makeV6RoomConfig({ policy: null, blind: false });
  const consultWithBorrowed = reconstructPlanFromV6Room({
    template: 'consult',
    brief: '公开收集含借入持久顾问',
    config: { v6: consultV6, maxRuns: 8 },
    members: [
      { id: 'm1', role: 'advisor', access: 'read', seatKind: 'inline', slotIndex: 1, profile: 'agy-acp', adapter: 'agy-acp', canAskSpec: false, canAsk: [] },
      { id: 'adv', role: 'advisor', access: 'read', seatKind: 'borrowed', workerInstanceId: 'wrk-adv-1', profile: 'codex-gpt', adapter: 'codex-gpt', canAskSpec: false, canAsk: [] },
    ],
  });
  assert.throws(
    () =>
      resolveStepPlan({
        plan: consultWithBorrowed,
        v6Room: consultV6,
        caseState: 'waiting',
        currentV: 0,
        currentQ: 0,
        remainingRuns: 4,
        unresolvedRunIds: [],
        exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult' } }),
        blind: true,
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.UNSUPPORTED &&
      err.reason === 'persistent_worker_blind_unsupported',
  );

  // 5. P1#6：ask_human 严格绑定原提问者，禁止改派其他作者获写权；显式 next:'continue' 走显式方向而非 answer_human
  const twoAuthorsV6 = makeV6RoomConfig({ policy: 'verify_loop', blind: true });
  const twoAuthorsPlan = reconstructPlanFromV6Room({
    template: 'review_loop',
    brief: '双作者写审',
    config: { v6: twoAuthorsV6, maxRuns: 12, maxReworks: 2 },
    members: [
      { id: 'author', role: 'author', access: 'write', seatKind: 'inline', slotIndex: 1, profile: 'codex-gpt', adapter: 'codex-gpt' },
      { id: 'author2', role: 'author', access: 'write', seatKind: 'inline', slotIndex: 2, profile: 'agy-acp', adapter: 'agy-acp' },
      { id: 'rev1', role: 'reviewer', access: 'read', seatKind: 'inline', slotIndex: 3, profile: 'agy-acp', adapter: 'agy-acp' },
    ],
  });
  assert.throws(
    () =>
      resolveStepPlan({
        plan: twoAuthorsPlan,
        v6Room: twoAuthorsV6,
        caseState: 'waiting',
        currentV: 0,
        currentQ: 0,
        remainingRuns: 4,
        unresolvedRunIds: [],
        exitFact: exitAsk,
        lastRun: { runId: 'run-a1', memberId: 'author', access: 'write', stage: 'implement', cycle: 0 },
        message: '改派给 author2',
        targetMembers: ['author2'],
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'invalid_answer_human_target',
  );

  const explicitContinueAfterAsk = resolveStepPlan({
    plan: twoAuthorsPlan,
    v6Room: twoAuthorsV6,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: exitAsk,
    lastRun: { runId: 'run-a1', memberId: 'author', access: 'write', stage: 'implement', cycle: 0 },
    next: 'continue',
    message: '显式转公开续谈',
    targetMembers: ['rev1'],
  });
  assert.equal(explicitContinueAfterAsk.kind, 'launch');
  if (explicitContinueAfterAsk.kind === 'launch') {
    assert.equal(explicitContinueAfterAsk.launchKind, 'continue');
    assert.equal(explicitContinueAfterAsk.writesWorkspace, false);
    assert.deepEqual(explicitContinueAfterAsk.targetMembers, ['rev1']);
  }

  // 6. P1#7：同一步 step({ publish: true, next: 'rework' }) 识别同事务待公开的当前版本盲审 Q
  const publishAndReworkReady = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 12,
    currentQ: 13,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'needs_ruling',
      reason: 'blind_review_pending',
      anchor: { stage: 'review', cycle: 0, deliveryPostId: 12, solicitPostId: 13 },
    }),
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 13 },
    publishableSolicit: { solicitPostId: 13, stage: 'review', deliveryPostId: 12, cycle: 0, hasValidReply: true },
    lastDelivery: { postId: 12, producerId: 'author' },
    nextReworkCycle: 1,
    publish: true,
    next: 'rework',
  });
  assert.equal(publishAndReworkReady.kind, 'launch');
  if (publishAndReworkReady.kind === 'launch') {
    assert.equal(publishAndReworkReady.launchKind, 'rework');
    assert.equal(publishAndReworkReady.publish, true);
    assert.equal(publishAndReworkReady.publishSolicitPostId, 13);
    assert.equal(publishAndReworkReady.solicitPostId, 13);
    assert.equal(publishAndReworkReady.deliveryPostId, 12);
    assert.equal(publishAndReworkReady.writesWorkspace, true);
  }

  const publishAndReworkIncomplete = resolveStepPlan({
    plan,
    v6Room: v6,
    caseState: 'waiting',
    currentV: 12,
    currentQ: 13,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'fault',
      reason: 'review_incomplete',
      anchor: { stage: 'review', cycle: 0, deliveryPostId: 12, solicitPostId: 13 },
    }),
    blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 13 },
    incompleteBlindSolicit: {
      solicitPostId: 13,
      stage: 'review',
      requiredMembers: ['rev1', 'rev2'],
      repliedMembers: ['rev1'],
      missingMembers: ['rev2'],
      deliveryPostId: 12,
      cycle: 0,
      hasValidReply: true,
    },
    lastDelivery: { postId: 12, producerId: 'author' },
    nextReworkCycle: 1,
    publish: true,
    next: 'rework',
  });
  assert.equal(publishAndReworkIncomplete.kind, 'launch');
  if (publishAndReworkIncomplete.kind === 'launch') {
    assert.equal(publishAndReworkIncomplete.launchKind, 'rework');
    assert.equal(publishAndReworkIncomplete.publish, true);
    assert.equal(publishAndReworkIncomplete.solicitPostId, 13);
  }
});

test('isBorrowedPersistentWorker 解除 forced_ask_reply 与 implement 复用限制并冻结持久态', () => {
  const { plan } = makeVerifyLoopPlan(true);
  const advMember = plan.members.find((m) => m.id === 'adv')!;

  // 1. Codex 借入持久顾问在作者 implement 阶段回合末 ask_reply：免除 forced_ask_reply、允许复用
  const codexBorrowedSpec = compileRunTurnSpec({
    plan,
    member: { ...advMember, adapter: 'codex-gpt' },
    memberId: 'adv',
    adapter: 'codex-gpt',
    turnContext: { stage: 'implement', via: 'ask_reply', cycle: 0 },
    isBorrowedPersistentWorker: true,
    codexDefaultEphemeral: true,
  });
  assert.equal(codexBorrowedSpec.forceIndependentSession, false);
  assert.equal(codexBorrowedSpec.sessionLifespan, 'persistent_reuse');
  assert.equal(codexBorrowedSpec.allowSessionResume, true);
  assert.equal(codexBorrowedSpec.codexPolicy?.ephemeral, false);

  // 2. AGY 借入持久顾问在 implement 阶段回合末 ask_reply：同样解除限制
  const agyBorrowedSpec = compileRunTurnSpec({
    plan,
    member: advMember,
    memberId: 'adv',
    adapter: 'agy-acp',
    turnContext: { stage: 'implement', via: 'ask_reply', cycle: 0 },
    isBorrowedPersistentWorker: true,
  });
  assert.equal(agyBorrowedSpec.forceIndependentSession, false);
  assert.equal(agyBorrowedSpec.sessionLifespan, 'persistent_reuse');
  assert.equal(agyBorrowedSpec.allowSessionResume, true);

  // 3. 普通内联席 ask_reply 仍维持强制独立会话（防回退）
  const normalAskReply = compileRunTurnSpec({
    plan,
    memberId: 'rev1',
    adapter: 'codex-gpt',
    turnContext: { stage: 'implement', via: 'ask_reply', cycle: 0 },
  });
  assert.equal(normalAskReply.forceIndependentSession, true);
  assert.equal(normalAskReply.sessionLifespan, 'ephemeral');
  assert.equal(normalAskReply.allowSessionResume, false);
  assert.equal(normalAskReply.codexPolicy?.reason, 'forced_ask_reply');

  // 4. V6 keep:true 独立 Worker 默认 Codex 持久且禁传 ephemeral:true
  assert.equal(shouldPersistCodexDefaultEphemeral({ template: 'single', keep: true }), false);
  assert.throws(
    () => validateExternalCodexEphemeralInput({ adapter: 'codex-gpt', keep: true, ephemeral: true }),
    (err: unknown) => err instanceof ContractError && err.reason === 'keep_forbids_ephemeral',
  );
  const keepPolicy = resolveCodexEphemeralPolicy({
    adapter: 'codex-gpt',
    template: 'single',
    stage: 'single',
    caseConfig: { codexDefaultEphemeral: true, v6Keep: true },
  });
  assert.equal(keepPolicy.ephemeral, false);
});

test('isMessageClearingControlPost 统一识别 V6 control(step) 与历史 V5 control(resume) 且由 ./ui 共享导出', () => {
  assert.equal(isMessageClearingControlPost, isMessageClearingFromUi);
  assert.equal(
    isMessageClearingControlPost({ kind: 'control', payload: { action: 'step', message: '请收束分歧' } }),
    true,
  );
  assert.equal(
    isMessageClearingControlPost({ kind: 'control', payload: { action: 'step', message: '   ' } }),
    false,
  );
  assert.equal(
    isMessageClearingControlPost({ kind: 'control', payload: { action: 'resume', message: '公开裁决', messageScope: 'public' } }),
    true,
  );
  assert.equal(
    isMessageClearingControlPost({ kind: 'control', payload: { action: 'resume', message: '补充背景', messageScope: 'brief' } }),
    true,
  );
  assert.equal(
    isMessageClearingControlPost({ kind: 'control', payload: { action: 'resume', message: '单席私信', messageScope: 'turn' } }),
    false,
  );
  assert.equal(
    isMessageClearingControlPost({ kind: 'note', payload: { action: 'step', message: '非控制帖' } }),
    false,
  );
});
