// tests/unit/protocol/w3-directives-and-message-scope.test.ts — W3 一等协调者指令：三态 messageScope、16K 独立预算、清票屏障与入口校验单元测试

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  RESUME_MESSAGE_MAX_CHARS,
  buildProtocolExitFact,
  compileCasePlan,
  decideSalonTurn,
  reconstructSalonRoundVotes,
  resolveResumePlan,
  type ResolveResumePlanInput,
} from '@ovsr/protocol';
import { validateCaseInput, validateSubmitWaitInput } from '@ovsr/mcp';
import type { PostView } from '@ovsr/store';
import {
  MAX_COORDINATOR_DIRECTIVES_TOTAL_CHARS,
  injectBriefDirectivesIntoSections,
  resolveCoordinatorDirectivesForTurn,
} from '../../../packages/sidecar/src/case-prompt-directives.ts';
import {
  extractSalonHistory,
  extractSalonVoteBarrier,
  extractSalonVoteBarrierPostId,
} from '../../../packages/sidecar/src/case-advance-history.ts';
import { parseResumeCaseInput } from '../../../packages/sidecar/src/service-case-multi.ts';
import { deriveSalonConsensusMatrix } from '@ovsr/ui';

function makePost(
  id: number,
  kind: PostView['kind'],
  payload: Readonly<Record<string, unknown>>,
  extra?: Partial<PostView>,
): PostView {
  return {
    id,
    caseId: 'case-w3',
    segment: extra?.segment ?? 1,
    kind,
    fromMember: extra?.fromMember ?? null,
    toMembers: extra?.toMembers ?? null,
    refPostId: extra?.refPostId ?? null,
    sourceRunId: extra?.sourceRunId ?? null,
    requestId: extra?.requestId ?? (kind === 'control' ? `req-${id}` : null),
    payload,
    receipt: extra?.receipt ?? (kind === 'control' ? { accepted: true } : null),
    createdAt: extra?.createdAt ?? '2026-12-29T00:00:00Z',
  };
}

function makeSalonPlan() {
  return compileCasePlan({
    template: 'salon',
    brief: '原始圆桌议题',
    startMode: 'sequential',
    salonEnd: 'unanimous',
    members: [
      { id: 'p1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
      { id: 'p2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read' },
    ],
  });
}

function makeReviewLoopPlan() {
  return compileCasePlan({
    template: 'review_loop',
    brief: '原始开发任务',
    maxReworks: 2,
    members: [
      { id: 'author', role: 'author', workerId: 'worker', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
      { id: 'rev1', role: 'reviewer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
      { id: 'rev2', role: 'reviewer', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'review', access: 'read' },
    ],
  });
}

function makeConsultPlan(independentReview: boolean) {
  return compileCasePlan({
    template: 'consult',
    brief: '原始核验议题',
    independentReview,
    members: [
      { id: 'c1', role: 'peer', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
      { id: 'c2', role: 'peer', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read' },
    ],
  });
}

function makeSinglePlan() {
  return compileCasePlan({
    template: 'single',
    brief: '单席任务',
    members: [
      { id: 'm1', role: 'worker', workerId: 'agy-expert', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
    ],
  });
}

test('W3-1：resolveResumePlan 三态 messageScope 默认推导矩阵全覆盖', () => {
  const salonPlan = makeSalonPlan();
  const baseSalon: ResolveResumePlanInput = {
    plan: salonPlan,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 6,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'interrupted',
      reason: 'manual_pause',
      anchor: { stage: 'salon_turn' },
    }),
    salon: { currentRound: 1, lastMemberId: 'p1', lastSeatIndex: 0 },
  };

  // 1. salon 公开轮恢复（无定向与定向指定新段首棒）均默认 public
  const salonDefault = resolveResumePlan({ ...baseSalon, message: '补充议题边界' });
  assert.equal(salonDefault.messageScope, 'public');
  const salonTargeted = resolveResumePlan({
    ...baseSalon,
    targetMembers: ['p2'],
    message: '指定 p2 领跑新段',
  });
  assert.equal(salonTargeted.messageScope, 'public');
  // 显式 turn 覆盖默认
  const salonExplicitTurn = resolveResumePlan({
    ...baseSalon,
    message: '仅提醒当前棒',
    messageScope: 'turn',
  });
  assert.equal(salonExplicitTurn.messageScope, 'turn');

  // 2. salon 与非 salon 的 answer_human 默认 turn
  const salonAskHuman = resolveResumePlan({
    ...baseSalon,
    exitFact: buildProtocolExitFact({
      class: 'needs_ruling',
      reason: 'ask_human',
      anchor: { stage: 'salon_turn', askerMemberIds: ['p2'] },
    }),
    message: '选方案 A',
  });
  assert.equal(salonAskHuman.kind, 'answer_human');
  assert.equal(salonAskHuman.messageScope, 'turn');

  // 3. standby_ready（仅限 single + converged）与 self_only 默认 turn；自定义 pause(reason='standby_ready') 绝不误判待命
  const singlePlan = makeSinglePlan();
  const standbyResume = resolveResumePlan({
    plan: singlePlan,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'converged',
      reason: 'standby_ready',
      anchor: { stage: 'single' },
    }),
    next: 'continue',
    message: '再查一下配置入口',
  });
  assert.equal(standbyResume.messageScope, 'turn');

  // 自定义 pause(reason: 'standby_ready') 产生 interrupted 出口：salon 仍默认 public，single 非 converged 也按非盲无定向默认 public
  const salonFakeStandbyPause = resolveResumePlan({
    ...baseSalon,
    exitFact: buildProtocolExitFact({
      class: 'interrupted',
      reason: 'standby_ready',
      anchor: { stage: 'salon_turn' },
    }),
    message: '自定义暂停原因恢复',
  });
  assert.equal(salonFakeStandbyPause.messageScope, 'public');

  const singleFakeStandbyPause = resolveResumePlan({
    plan: singlePlan,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'interrupted',
      reason: 'standby_ready',
      anchor: { stage: 'single' },
    }),
    next: 'continue',
    message: '中断恢复非待命',
  });
  assert.equal(singleFakeStandbyPause.messageScope, 'public');

  const selfOnlyResume = resolveResumePlan({
    plan: makeConsultPlan(true),
    caseState: 'waiting',
    currentV: 0,
    currentQ: 10,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'converged',
      reason: 'consult_gathered',
      anchor: { stage: 'consult', solicitPostId: 10, broadcastPostId: 11 },
    }),
    next: 'continue',
    targetMembers: ['c1'],
    historyScope: 'self_only',
    selfOnlyContext: {
      solicitPostId: 10,
      broadcastPostId: 11,
      stage: 'consult',
      requiredMembers: ['c1', 'c2'],
      memberStates: {
        c1: {
          memberId: 'c1',
          adapter: 'agy-acp',
          eligible: true,
          seedRunId: 'run-c1-seed',
        },
      },
    },
    message: '请仅复核你自己的判断',
  });
  assert.equal(selfOnlyResume.messageScope, 'turn');

  // 4. 非 salon 显式定向默认 turn，无定向非盲默认 public
  const consultOpen = makeConsultPlan(false);
  const consultBase: ResolveResumePlanInput = {
    plan: consultOpen,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 10,
    remainingRuns: 4,
    unresolvedRunIds: [],
    exitFact: buildProtocolExitFact({
      class: 'converged',
      reason: 'consult_gathered',
      anchor: { stage: 'consult', solicitPostId: 10, broadcastPostId: 11 },
    }),
    next: 'continue',
  };
  assert.equal(resolveResumePlan({ ...consultBase, message: '全体补充核查' }).messageScope, 'public');
  assert.equal(
    resolveResumePlan({ ...consultBase, targetMembers: ['c1'], message: '仅 c1 补充' }).messageScope,
    'turn',
  );

  // 5. 新建盲审 Q2 默认 turn，显式 brief 允许，显式 public 拒收
  const rlPlan = makeReviewLoopPlan();
  const rlReviewBase: ResolveResumePlanInput = {
    plan: rlPlan,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 0,
    remainingRuns: 6,
    unresolvedRunIds: [],
    lastDelivery: { postId: 5, producerId: 'author' },
    exitFact: buildProtocolExitFact({
      class: 'converged',
      reason: 'review_approved',
      anchor: { stage: 'review', deliveryPostId: 5, cycle: 0 },
    }),
    next: 'review',
  };
  assert.equal(resolveResumePlan({ ...rlReviewBase, message: '本轮重点审鉴权' }).messageScope, 'turn');
  assert.equal(
    resolveResumePlan({ ...rlReviewBase, message: '共同验收新约束', messageScope: 'brief' }).messageScope,
    'brief',
  );

  // 6. 无 message 时 messageScope 保持 undefined
  const noMsg = resolveResumePlan(baseSalon);
  assert.equal(noMsg.messageScope, undefined);
});

test('W3-2：resolveResumePlan / MCP / Sidecar Fail-Closed 拒收规则全覆盖', () => {
  const rlPlan = makeReviewLoopPlan();
  const baseBlindReady: ResolveResumePlanInput = {
    plan: rlPlan,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 10,
    remainingRuns: 6,
    unresolvedRunIds: [],
    lastDelivery: { postId: 5, producerId: 'author' },
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 10 },
    exitFact: buildProtocolExitFact({
      class: 'needs_ruling',
      reason: 'blind_review_pending',
      anchor: { stage: 'review', deliveryPostId: 5, solicitPostId: 10 },
    }),
  };

  // 1. 未传 message 禁传 messageScope
  assert.throws(
    () => resolveResumePlan({ ...baseBlindReady, next: 'review', blockingBlind: null, messageScope: 'turn' }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'message_scope_requires_message',
  );

  // 2. next='publish' 禁传 message 或 messageScope
  assert.throws(
    () => resolveResumePlan({ ...baseBlindReady, next: 'publish', message: '不该传' }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'publish_forbids_message',
  );
  assert.throws(
    () => resolveResumePlan({ ...baseBlindReady, next: 'publish', messageScope: 'public' }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // 3. 盲审轮（review / salon_blind / 独立盲审 consult）禁传 public
  assert.throws(
    () => resolveResumePlan({
      ...baseBlindReady,
      blockingBlind: null,
      next: 'review',
      message: '禁止 public',
      messageScope: 'public',
    }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'message_scope_forbidden_for_blind',
  );
  assert.throws(
    () => resolveResumePlan({
      plan: makeSalonPlan(),
      caseState: 'waiting',
      currentV: 0,
      currentQ: 0,
      remainingRuns: 6,
      unresolvedRunIds: [],
      exitFact: buildProtocolExitFact({ class: 'converged', reason: 'salon_converged', anchor: { stage: 'salon_turn' } }),
      next: 'review',
      message: '中段盲写禁 public',
      messageScope: 'public',
    }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'message_scope_forbidden_for_blind',
  );
  assert.throws(
    () => resolveResumePlan({
      plan: makeConsultPlan(true),
      caseState: 'waiting',
      currentV: 0,
      currentQ: 10,
      remainingRuns: 6,
      unresolvedRunIds: [],
      exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult', solicitPostId: 10, broadcastPostId: 11 } }),
      next: 'review',
      message: '独立盲咨禁 public',
      messageScope: 'public',
    }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'message_scope_forbidden_for_blind',
  );

  // 4. self_only 禁传 public
  assert.throws(
    () => resolveResumePlan({
      plan: makeConsultPlan(false),
      caseState: 'waiting',
      currentV: 0,
      currentQ: 10,
      remainingRuns: 6,
      unresolvedRunIds: [],
      exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult', solicitPostId: 10, broadcastPostId: 11 } }),
      next: 'continue',
      targetMembers: ['c1'],
      historyScope: 'self_only',
      message: 'self_only 禁 public',
      messageScope: 'public',
    }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'message_scope_forbidden_for_self_only',
  );

  // 5. 原盲审 Q1 缺卷补跑严禁附带任何 message 篡改原冻结输入
  for (const scope of [undefined, 'turn', 'brief', 'public'] as const) {
    assert.throws(
      () => resolveResumePlan({
        plan: rlPlan,
        caseState: 'waiting',
        currentV: 5,
        currentQ: 10,
        remainingRuns: 6,
        unresolvedRunIds: [],
        lastDelivery: { postId: 5, producerId: 'author' },
        blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 10 },
        incompleteBlindSolicit: {
          solicitPostId: 10,
          stage: 'review',
          requiredMembers: ['rev1', 'rev2'],
          repliedMembers: ['rev1'],
          missingMembers: ['rev2'],
          deliveryPostId: 5,
          cycle: 0,
          hasValidReply: true,
        },
        exitFact: buildProtocolExitFact({
          class: 'fault',
          reason: 'review_incomplete',
          anchor: { stage: 'review', deliveryPostId: 5, solicitPostId: 10 },
        }),
        message: '企图篡改 Q1',
        ...(scope ? { messageScope: scope } : {}),
      }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'reuse_solicit_forbids_message',
    );
  }

  // 6. 非法 messageScope 与空白/超长 message 一律报 INVALID_INPUT
  assert.throws(
    () => resolveResumePlan({
      ...baseBlindReady,
      blockingBlind: null,
      next: 'review',
      message: 'ok',
      messageScope: 'global' as unknown as 'public',
    }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_message_scope',
  );
  assert.throws(
    () => resolveResumePlan({
      ...baseBlindReady,
      blockingBlind: null,
      next: 'review',
      message: '   \n\t  ',
    }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_message',
  );

  // 7. V6 单轨 MCP validateCaseInput / validateSubmitWaitInput 显式拒收废弃 resume 与 messageScope；Sidecar 内部 parseResumeCaseInput 留待 W3B 清删
  const baseResumeCall = {
    action: 'resume',
    requestId: 'req-mcp-1',
    caseId: 'case-1',
    expectedRevision: 2,
  };
  const baseStepCall = {
    action: 'step',
    requestId: 'req-mcp-step-1',
    caseId: 'case-1',
    expectedRevision: 2,
  };
  assert.throws(() => validateCaseInput({ ...baseResumeCall, messageScope: 'public' }), /已废弃 action="resume"/);
  assert.throws(() => validateCaseInput({ ...baseStepCall, message: 'hi', messageScope: 'public' }), /已废弃参数 "messageScope"/);
  assert.throws(() => validateCaseInput({ ...baseStepCall, next: 'publish', message: 'hi' }), /已废弃 next="publish"/);
  assert.throws(() => validateSubmitWaitInput({ ...baseStepCall, next: 'publish', message: 'hi', timeoutSec: 30 }), /已废弃 next="publish"/);
  assert.throws(() => validateCaseInput({ ...baseStepCall, message: '   ' }), /不能为空白/);
  assert.throws(
    () => parseResumeCaseInput({ ...baseResumeCall, message: 'hi', messageScope: 'bad' }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_message_scope',
  );
  // 不可转字符串对象（如 { toString: 'x' } / Object.create(null)）绝不得抛 TypeError，须稳定报 INVALID_INPUT
  for (const poisoned of [{ toString: 'x' }, Object.create(null)] as unknown[]) {
    assert.throws(
      () => resolveResumePlan({ ...baseBlindReady, blockingBlind: null, next: 'review', message: 'ok', messageScope: poisoned as 'public' }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_message_scope',
    );
    assert.throws(() => validateCaseInput({ ...baseStepCall, message: 'hi', messageScope: poisoned }), /已废弃参数 "messageScope"/);
    assert.throws(() => validateSubmitWaitInput({ ...baseStepCall, message: 'hi', messageScope: poisoned, timeoutSec: 30 }), /已废弃参数 "messageScope"/);
    assert.throws(
      () => parseResumeCaseInput({ ...baseResumeCall, message: 'hi', messageScope: poisoned }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_message_scope',
    );
  }
  const parsedOk = parseResumeCaseInput({ ...baseResumeCall, message: 'ok', messageScope: 'brief' });
  assert.equal(parsedOk.message, 'ok');
  assert.equal(parsedOk.messageScope, 'brief');
});

test('W3-3：case-prompt-directives 独立 16,384 字零截断、作用域隔离、Q1/Q2 边界、delta 去重与历史兜底', () => {
  assert.equal(MAX_COORDINATOR_DIRECTIVES_TOTAL_CHARS, RESUME_MESSAGE_MAX_CHARS);

  // 1. 单条合法 16,384 汉字指令完整零截断
  const exact16k = `头标${'中'.repeat(16380)}尾标`;
  assert.equal(exact16k.length, 16384);
  const posts16k: PostView[] = [
    makePost(10, 'control', { action: 'resume', message: exact16k, messageScope: 'public' }),
  ];
  const res16k = resolveCoordinatorDirectivesForTurn({
    posts: posts16k,
    isBlindTurn: false,
    historyVisibility: 'public_history',
  });
  assert.ok(res16k.instructionSection?.includes(exact16k), '16,384 汉字指令必须完整零截断');
  assert.deepEqual(res16k.deliveredDirectivePostIds, [10]);
  assert.deepEqual(res16k.omittedDirectivePostIds, []);

  // 2. 多条超总预算：优先保当轮与最新指令，诚实披露省略旧指令 #postId，且不把省略项计入 deliveredDirectivePostIds
  const msgOld = `旧指令-${'A'.repeat(9000)}`;
  const msgMid = `中指令-${'B'.repeat(9000)}`;
  const msgNow = `当轮指令-${'C'.repeat(2000)}`;
  const multiPosts: PostView[] = [
    makePost(10, 'control', { action: 'resume', message: msgOld, messageScope: 'public' }),
    makePost(12, 'control', { action: 'resume', message: msgMid, messageScope: 'public' }),
    makePost(15, 'control', { action: 'resume', message: msgNow, messageScope: 'turn' }),
  ];
  const resMulti = resolveCoordinatorDirectivesForTurn({
    posts: multiPosts,
    runDirectivePostId: 15,
    isBlindTurn: false,
    historyVisibility: 'public_history',
  });
  assert.ok(resMulti.instructionSection?.includes(msgNow));
  assert.ok(resMulti.instructionSection?.includes(msgMid));
  assert.equal(resMulti.instructionSection?.includes(msgOld), false);
  assert.ok(resMulti.instructionSection?.includes('#10'), '必须诚实披露被省略旧指令 #10');
  assert.deepEqual(resMulti.deliveredDirectivePostIds, [12, 15]);
  assert.deepEqual(resMulti.omittedDirectivePostIds, [10]);

  // 3. 作用域隔离：turn 仅限 runDirectivePostId；public 严禁进盲审；brief 进新盲 Q2 不进早于控制帖的 Q1
  const scopePosts: PostView[] = [
    makePost(3, 'control', { action: 'resume', message: '早期共同约束', messageScope: 'brief' }),
    makePost(5, 'question', { kind: 'solicit', stage: 'review', independentReview: true }),
    makePost(8, 'control', { action: 'resume', message: '仅首棒私信', messageScope: 'turn' }),
    makePost(12, 'control', { action: 'resume', message: '公开讨论裁决', messageScope: 'public' }),
    makePost(20, 'control', { action: 'resume', message: '新盲 Q2 共同约束', messageScope: 'brief' }),
    makePost(21, 'question', { kind: 'solicit', stage: 'review', independentReview: true }),
  ];

  // (a) 原 Q1 (id=5) 补卷：仅见早于 Q1 的 #3，绝不见晚于 Q1 的 #20，也不见 #8/#12
  const q1Refill = resolveCoordinatorDirectivesForTurn({
    posts: scopePosts,
    isBlindTurn: true,
    historyVisibility: 'isolated',
    solicitPostId: 5,
  });
  assert.ok(q1Refill.briefSection?.includes('早期共同约束'));
  assert.equal(q1Refill.briefSection?.includes('新盲 Q2 共同约束'), false);
  assert.equal(q1Refill.instructionSection, null);
  assert.deepEqual(q1Refill.deliveredDirectivePostIds, [3]);

  // (b) 新盲 Q2 (id=21)：见 #3 与 #20 (brief)，绝不见 #8 (turn) 与 #12 (public)
  const q2Blind = resolveCoordinatorDirectivesForTurn({
    posts: scopePosts,
    runDirectivePostId: 20,
    isBlindTurn: true,
    historyVisibility: 'isolated',
    solicitPostId: 21,
  });
  assert.ok(q2Blind.briefSection?.includes('早期共同约束'));
  assert.ok(q2Blind.briefSection?.includes('新盲 Q2 共同约束'));
  assert.equal(q2Blind.instructionSection, null);
  assert.deepEqual(q2Blind.deliveredDirectivePostIds, [3, 20]);

  // (c) 后续公开席（无 runDirectivePostId）：见 #3/#20 (brief) 与 #12 (public)，绝不见 #8 (turn)
  const publicSeat2 = resolveCoordinatorDirectivesForTurn({
    posts: scopePosts,
    isBlindTurn: false,
    historyVisibility: 'public_history',
  });
  assert.ok(publicSeat2.briefSection?.includes('新盲 Q2 共同约束'));
  assert.ok(publicSeat2.instructionSection?.includes('公开讨论裁决'));
  assert.equal(publicSeat2.instructionSection?.includes('仅首棒私信'), false);
  assert.deepEqual(publicSeat2.deliveredDirectivePostIds, [3, 12, 20]);

  // (d) 同连续链 delta 去重：已交付 [3, 12, 20] 后零重复注入
  const publicSeat2Delta = resolveCoordinatorDirectivesForTurn({
    posts: scopePosts,
    isBlindTurn: false,
    historyVisibility: 'public_history',
    deliveredDirectivePostIds: new Set([3, 12, 20]),
  });
  assert.equal(publicSeat2Delta.briefSection, null);
  assert.equal(publicSeat2Delta.instructionSection, null);
  assert.deepEqual(publicSeat2Delta.deliveredDirectivePostIds, []);

  // 4. injectBriefDirectivesIntoSections 紧跟 [委托简报] 之后，不改写原简报正文
  const mergedSections = injectBriefDirectivesIntoSections(
    ['[协作上下文] caseId=c1', '[委托简报]\n原始简报不变', '[静态指南]\n指南'],
    q2Blind.briefSection,
  );
  assert.equal(mergedSections[1], '[委托简报]\n原始简报不变');
  assert.ok(mergedSections[2]?.startsWith('[共同约束补充]'));

  // 5. 历史旧案 input.resumeMessage 只读兜底
  const legacyRes = resolveCoordinatorDirectivesForTurn({
    posts: [],
    legacyResumeMessage: '历史旧案残留指令',
    isBlindTurn: false,
    historyVisibility: 'required_only',
  });
  assert.equal(legacyRes.usedLegacyResumeMessage, true);
  assert.ok(legacyRes.instructionSection?.includes('历史旧案残留指令'));
  assert.deepEqual(legacyRes.deliveredDirectivePostIds, []);
});

test('W3-4：salon 新 public/brief 裁决构成清票屏障，turn 与无正文恢复保留旧票（协议 + Sidecar + UI 同步）', () => {
  const plan = makeSalonPlan();
  const baseReplyP1 = makePost(
    10,
    'reply',
    {
      stage: 'salon_turn',
      round: 1,
      explicitComplete: true,
      parsedAction: { ok: true, implicit: false, action: { action: 'complete' } },
    },
    { fromMember: 'p1', segment: 1 },
  );

  for (const scope of ['public', 'brief'] as const) {
    const barrierPost = makePost(
      15,
      'control',
      { action: 'resume', message: `新${scope}裁决`, messageScope: scope },
      { segment: 2 },
    );
    const posts = [baseReplyP1, barrierPost];
    const history = extractSalonHistory(posts);
    const barrierId = extractSalonVoteBarrierPostId(posts);
    assert.equal(barrierId, 15);
    assert.deepEqual(reconstructSalonRoundVotes(['p1', 'p2'], 1, history, { voteBarrierPostId: barrierId }), []);

    const dec = decideSalonTurn({
      plan,
      stage: 'salon_turn',
      currentRound: 1,
      currentMemberId: 'p2',
      parsedAction: { ok: true, implicit: false, action: { action: 'complete' } },
      historyInRound: history,
      voteBarrierPostId: barrierId,
    });
    assert.equal(dec.kind, 'next_turn', `scope=${scope} 清票屏障后 p2 单票严禁与旧 p1 票凑成假收敛`);

    const uiMatrix = deriveSalonConsensusMatrix(
      {
        template: 'salon',
        segment: 2,
        blindReviewPending: false,
        blockingBlind: { blocked: false, state: null, solicitPostId: null },
      },
      {
        config: { salonEnd: 'unanimous' },
        members: [
          { id: 'p1', role: 'peer', access: 'read' },
          { id: 'p2', role: 'peer', access: 'read' },
        ],
        posts,
        runs: [],
      },
    );
    assert.equal(uiMatrix?.consentedCount, 0, `UI 共识矩阵在 scope=${scope} 清票屏障后也应清零旧票`);
  }

  // 无 message 与 messageScope='turn' 均维持保票
  for (const nonBarrierPayload of [
    { action: 'resume' },
    { action: 'resume', message: '仅私信提醒', messageScope: 'turn' },
  ] as const) {
    const ctrlPost = makePost(15, 'control', nonBarrierPayload, { segment: 2 });
    const posts = [baseReplyP1, ctrlPost];
    const history = extractSalonHistory(posts);
    const barrierId = extractSalonVoteBarrierPostId(posts);
    assert.equal(barrierId, null);
    assert.deepEqual(reconstructSalonRoundVotes(['p1', 'p2'], 1, history), ['p1']);

    const dec = decideSalonTurn({
      plan,
      stage: 'salon_turn',
      currentRound: 1,
      currentMemberId: 'p2',
      parsedAction: { ok: true, implicit: false, action: { action: 'complete' } },
      historyInRound: history,
      voteBarrierPostId: barrierId,
    });
    assert.equal(dec.kind, 'wait');
    assert.equal(dec.exitFact.reason, 'salon_converged');
  }

  // P1 回归：旧段（segment=1）迟到答卷虽 postId > 屏障帖 ID，仍须按 segment < barrierSegment 拦截，严禁跨新裁决凑假收敛
  for (const scope of ['public', 'brief'] as const) {
    const barrierPost = makePost(
      15,
      'control',
      { action: 'resume', message: `段2新${scope}裁决`, messageScope: scope },
      { segment: 2 },
    );
    const lateReplyP1 = makePost(
      18,
      'reply',
      {
        stage: 'salon_turn',
        round: 1,
        explicitComplete: true,
        parsedAction: { ok: true, implicit: false, action: { action: 'complete' } },
      },
      { fromMember: 'p1', segment: 1 },
    );
    const posts = [barrierPost, lateReplyP1];
    const history = extractSalonHistory(posts);
    const barrier = extractSalonVoteBarrier(posts);
    assert.deepEqual(barrier, { postId: 15, segment: 2 });
    assert.deepEqual(
      reconstructSalonRoundVotes(['p1', 'p2'], 1, history, {
        voteBarrierPostId: barrier.postId,
        voteBarrierSegment: barrier.segment,
      }),
      [],
    );
    const dec = decideSalonTurn({
      plan,
      stage: 'salon_turn',
      currentRound: 1,
      currentMemberId: 'p2',
      parsedAction: { ok: true, implicit: false, action: { action: 'complete' } },
      historyInRound: history,
      voteBarrierPostId: barrier.postId,
      voteBarrierSegment: barrier.segment,
    });
    assert.equal(dec.kind, 'next_turn', `scope=${scope} 旧段迟到 p1 票严禁跨越段 2 屏障与 p2 凑成假收敛`);

    for (const salonEnd of ['unanimous', 'explicit'] as const) {
      const uiMatrix = deriveSalonConsensusMatrix(
        {
          template: 'salon',
          segment: 2,
          blindReviewPending: false,
          blockingBlind: { blocked: false, state: null, solicitPostId: null },
        },
        {
          config: { salonEnd },
          members: [
            { id: 'p1', role: 'peer', access: 'read' },
            { id: 'p2', role: 'peer', access: 'read' },
          ],
          posts,
          runs: [],
        },
      );
      assert.equal(uiMatrix?.consentedCount, 0, `UI(${salonEnd}, scope=${scope}) 旧段迟到答卷严禁计入段 2 屏障后共识`);
    }
  }
});
