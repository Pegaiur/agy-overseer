// tests/unit/protocol/v6-step-plan-guards.test.ts — V6 step-plan 与 Codex 借入顾问持久复用专项边界单测（P1#6 / P1#9）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  compileRunTurnSpec,
  reconstructPlanFromV6Room,
  resolveStepPlan,
  type V6RoomConfig,
} from '@ovsr/protocol';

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

test('P1#9：Codex 借入持久顾问在公开 review 续谈的 ask_reply 与 continue 保持持久复用，且轮内与盲审隔离不变', () => {
  const v6 = makeV6RoomConfig({ policy: 'verify_loop', blind: true });
  const plan = reconstructPlanFromV6Room({
    template: 'review_loop',
    brief: '实现并评审含借入顾问',
    config: { v6, maxRuns: 12, maxReworks: 2, peerMode: 'inline' },
    members: [
      { id: 'author', role: 'author', access: 'write', seatKind: 'inline', slotIndex: 1, profile: 'codex-gpt', adapter: 'codex-gpt' },
      { id: 'rev1', role: 'reviewer', access: 'read', seatKind: 'inline', slotIndex: 2, profile: 'agy-acp', adapter: 'agy-acp' },
      { id: 'rev2', role: 'reviewer', access: 'read', seatKind: 'inline', slotIndex: 3, profile: 'codex-gpt', adapter: 'codex-gpt' },
      {
        id: 'adv',
        role: 'advisor',
        access: 'read',
        purpose: 'consult',
        seatKind: 'borrowed',
        workerInstanceId: 'wrk-codex-adv-1',
        profile: 'gpt-expert',
        adapter: 'codex-gpt',
        inlinePeer: false,
        canAskSpec: false,
        canAsk: [],
        ephemeralTriState: 'persistent',
        ephemeral: false,
      },
    ],
  });
  const advMember = plan.members.find((m) => m.id === 'adv')!;

  // 1. 公开 review 续谈 ask_reply（无论此前是否已有持久历史）均提前确定持久复用，绝不落入盲审 seed 分支
  for (const hasPriorPersistentHistory of [false, true]) {
    const codexReviewAskReply = compileRunTurnSpec({
      plan,
      member: advMember,
      memberId: 'adv',
      adapter: 'codex-gpt',
      turnContext: { stage: 'review', via: 'ask_reply', cycle: 0 },
      isBorrowedPersistentWorker: true,
      hasPriorPersistentHistory,
      codexDefaultEphemeral: true,
    });
    assert.equal(codexReviewAskReply.forceIndependentSession, false);
    assert.equal(codexReviewAskReply.sessionLifespan, 'persistent_reuse');
    assert.equal(codexReviewAskReply.allowSessionResume, true);
    assert.equal(codexReviewAskReply.codexPolicy?.ephemeral, false);
    assert.equal(codexReviewAskReply.codexPolicy?.isBlindSeed, false);
  }

  // 2. 公开 review 续谈 continue（resumeKind: 'continue'）同样保持持久复用
  const codexReviewContinue = compileRunTurnSpec({
    plan,
    member: advMember,
    memberId: 'adv',
    adapter: 'codex-gpt',
    turnContext: { stage: 'review', cycle: 0 },
    resumeKind: 'continue',
    isBorrowedPersistentWorker: true,
    hasPriorPersistentHistory: true,
  });
  assert.equal(codexReviewContinue.forceIndependentSession, false);
  assert.equal(codexReviewContinue.sessionLifespan, 'persistent_reuse');
  assert.equal(codexReviewContinue.allowSessionResume, true);
  assert.equal(codexReviewContinue.codexPolicy?.ephemeral, false);

  // 3. 轮内子轮（isInlineChild: true）仍强制独立隔离，不享受借入持久复用豁免
  const codexInlineChild = compileRunTurnSpec({
    plan,
    member: advMember,
    memberId: 'adv',
    adapter: 'codex-gpt',
    turnContext: { stage: 'review', via: 'ask_reply', cycle: 0 },
    isInlineChild: true,
    isBorrowedPersistentWorker: true,
  });
  assert.equal(codexInlineChild.forceIndependentSession, true);
  assert.equal(codexInlineChild.sessionLifespan, 'ephemeral');
  assert.equal(codexInlineChild.allowSessionResume, false);
  assert.equal(codexInlineChild.codexPolicy?.ephemeral, true);

  // 4. 正式盲审内联 reviewer 统一走强制临时隔离（forced_review，不再建持久盲审 seed）
  const formalBlindReviewer = compileRunTurnSpec({
    plan,
    memberId: 'rev2',
    adapter: 'codex-gpt',
    turnContext: { stage: 'review', cycle: 0 },
  });
  assert.equal(formalBlindReviewer.blindIsolated, true);
  assert.equal(formalBlindReviewer.forceIndependentSession, true);
  assert.equal(formalBlindReviewer.sessionLifespan, 'ephemeral');
  assert.equal(formalBlindReviewer.codexPolicy?.isBlindSeed, false);
  assert.equal(formalBlindReviewer.codexPolicy?.forcedIsolated, true);
  assert.equal(formalBlindReviewer.codexPolicy?.reason, 'forced_review');
});

test('P1#6：round_robin（salon）ask_human 严格绑定原提问者且显式 next:"continue" 按公开轮转路由', () => {
  const salonV6 = makeV6RoomConfig({ policy: 'round_robin', blind: false });
  const salonPlan = reconstructPlanFromV6Room({
    template: 'salon',
    brief: '圆桌方案讨论',
    config: { v6: salonV6, maxRuns: 10, startMode: 'sequential', salonEnd: 'explicit' },
    members: [
      { id: 'p1', role: 'peer', access: 'read', seatKind: 'inline', slotIndex: 1, profile: 'agy-acp', adapter: 'agy-acp' },
      { id: 'p2', role: 'peer', access: 'read', seatKind: 'inline', slotIndex: 2, profile: 'codex-gpt', adapter: 'codex-gpt' },
    ],
  });
  const askExit = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: { stage: 'salon_turn', askerMemberIds: ['p1'], questionPostIds: [4] },
  });

  // 缺省 next + 改派 p2 -> 拒绝 invalid_answer_human_target
  assert.throws(
    () =>
      resolveStepPlan({
        plan: salonPlan,
        v6Room: salonV6,
        caseState: 'waiting',
        currentV: 0,
        currentQ: 0,
        remainingRuns: 6,
        unresolvedRunIds: [],
        exitFact: askExit,
        salon: { currentRound: 1, lastMemberId: 'p1', lastSeatIndex: 0 },
        message: '改派给 p2',
        targetMembers: ['p2'],
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'invalid_answer_human_target',
  );

  // 显式 next:'continue' + message -> 按公开轮转路由至 salon_next_turn（p2）
  const explicitNext = resolveStepPlan({
    plan: salonPlan,
    v6Room: salonV6,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 6,
    unresolvedRunIds: [],
    exitFact: askExit,
    salon: { currentRound: 1, lastMemberId: 'p1', lastSeatIndex: 0 },
    next: 'continue',
    message: '直接轮到下一席发言',
  });
  assert.equal(explicitNext.kind, 'launch');
  if (explicitNext.kind === 'launch') {
    assert.equal(explicitNext.launchKind, 'salon_next_turn');
    assert.deepEqual(explicitNext.targetMembers, ['p2']);
  }

  // R2-P1#2：两席圆桌第 2 轮 p2 回合末问 p1、p1 发起 ask_human（游标仍在 p2），
  // 无论省略或显式指定 targetMembers:['p1'] 均保持第 2 轮（即使 maxRounds:2 也不误增至第 3 轮）
  const salonMax2 = reconstructPlanFromV6Room({
    template: 'salon',
    brief: '圆桌两轮封顶',
    config: { v6: salonV6, maxRuns: 10, maxRounds: 2, startMode: 'sequential', salonEnd: 'explicit' },
    members: [
      { id: 'p1', role: 'peer', access: 'read', seatKind: 'inline', slotIndex: 1, profile: 'agy-acp', adapter: 'agy-acp' },
      { id: 'p2', role: 'peer', access: 'read', seatKind: 'inline', slotIndex: 2, profile: 'codex-gpt', adapter: 'codex-gpt' },
    ],
  });
  for (const explicitTargets of [undefined, ['p1'] as const]) {
    const ans = resolveStepPlan({
      plan: salonMax2,
      v6Room: salonV6,
      caseState: 'waiting',
      currentV: 0,
      currentQ: 0,
      remainingRuns: 6,
      unresolvedRunIds: [],
      exitFact: askExit,
      salon: { currentRound: 2, lastMemberId: 'p2', lastSeatIndex: 1 },
      message: '答复 p1 的问题',
      ...(explicitTargets ? { targetMembers: explicitTargets } : {}),
    });
    assert.equal(ans.kind, 'launch');
    if (ans.kind === 'launch') {
      assert.equal(ans.launchKind, 'answer_human');
      assert.deepEqual(ans.targetMembers, ['p1']);
      assert.equal(ans.round, 2, '答复原提问席必须严格保留原逻辑轮次');
    }
  }
});

test('R2-P1#1：verify_loop 公开 review 续谈单人 ask_human 允许恢复原席与只读权限，正式盲审与多人 ask_human 仍拒收', () => {
  const v6 = makeV6RoomConfig({ policy: 'verify_loop', blind: true });
  const plan = reconstructPlanFromV6Room({
    template: 'review_loop',
    brief: '公开 review 续谈 ask_human',
    config: { v6, maxRuns: 12, maxReworks: 2, peerMode: 'inline' },
    members: [
      { id: 'author', role: 'author', access: 'write', seatKind: 'inline', slotIndex: 1, profile: 'agy-acp', adapter: 'agy-acp' },
      { id: 'rev1', role: 'reviewer', access: 'read', seatKind: 'inline', slotIndex: 2, profile: 'codex-gpt', adapter: 'codex-gpt' },
      {
        id: 'adv',
        role: 'advisor',
        access: 'read',
        purpose: 'consult',
        seatKind: 'borrowed',
        workerInstanceId: 'wrk-adv-review-1',
        profile: 'gpt-expert',
        adapter: 'codex-gpt',
        inlinePeer: false,
        canAskSpec: false,
        canAsk: [],
        ephemeralTriState: 'persistent',
        ephemeral: false,
      },
    ],
  });
  const singleAskExit = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: { stage: 'review', askerMemberIds: ['adv'], questionPostIds: [11] },
  });

  // 公开 review 续谈（currentSolicitBlind: false）单人 ask_human -> 无论省略还是显式指定原提问者均恢复原席与只读权限
  for (const explicitTargets of [undefined, ['adv'] as const]) {
    const res = resolveStepPlan({
      plan,
      v6Room: v6,
      caseState: 'waiting',
      currentV: 5,
      currentQ: 10,
      currentSolicitBlind: false,
      remainingRuns: 6,
      unresolvedRunIds: [],
      exitFact: singleAskExit,
      message: '补充说明给顾问',
      ...(explicitTargets ? { targetMembers: explicitTargets } : {}),
    });
    assert.equal(res.kind, 'launch');
    if (res.kind === 'launch') {
      assert.equal(res.launchKind, 'answer_human');
      assert.equal(res.stage, 'review');
      assert.equal(res.writesWorkspace, false);
      assert.equal(res.blind, false);
      assert.deepEqual(res.targetMembers, ['adv']);
    }
  }

  // 正式盲审 review（currentSolicitBlind: true 或缺省）-> 仍报 ruling_direction_required
  for (const blindFlag of [true, undefined]) {
    assert.throws(
      () =>
        resolveStepPlan({
          plan,
          v6Room: v6,
          caseState: 'waiting',
          currentV: 5,
          currentQ: 10,
          ...(blindFlag !== undefined ? { currentSolicitBlind: blindFlag } : {}),
          remainingRuns: 6,
          unresolvedRunIds: [],
          exitFact: singleAskExit,
          message: '试图直接答复盲审',
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'ruling_direction_required',
    );
  }

  // 公开 review 多人 ask_human -> 仍报 ruling_direction_required
  const multiAskExit = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: { stage: 'review', askerMemberIds: ['adv', 'rev1'], questionPostIds: [11, 12] },
  });
  assert.throws(
    () =>
      resolveStepPlan({
        plan,
        v6Room: v6,
        caseState: 'waiting',
        currentV: 5,
        currentQ: 10,
        currentSolicitBlind: false,
        remainingRuns: 6,
        unresolvedRunIds: [],
        exitFact: multiAskExit,
        message: '多人歧义',
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'ruling_direction_required',
  );
});
