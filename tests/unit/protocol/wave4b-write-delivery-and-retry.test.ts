// tests/unit/protocol/wave4b-write-delivery-and-retry.test.ts — Wave 4B 写交付评估、单发结算、显式 next='retry'、原因字典与 Schema 纯协议单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CASE_EXIT_REASON_LABELS,
  ContractError,
  DELIVERY_REASON_LABELS,
  ERROR_CODES,
  PROTOCOL_SUGGESTED_ACTIONS,
  PROTOCOL_VERSION,
  REVIEW_BASIS_UNAVAILABLE_REASON_LABELS,
  RUN_REASON_LABELS,
  SUGGESTED_ACTIONS,
  SUGGESTED_ACTION_LABELS,
  buildProtocolExitFact,
  compileCasePlan,
  computeProtocolSuggestedActions,
  decideSingleSettlement,
  evaluateWriteDelivery,
  normalizeSuggestedActions,
  resolveResumePlan,
  type ReviewBasis,
} from '@ovsr/protocol';
import { buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';
import { normalizeBoardSuggestedActions } from '@ovsr/protocol/ui';

function makeFrozenBasis(hasChanges: boolean): ReviewBasis {
  return {
    kind: 'frozen',
    filesPath: '/tmp/files.json',
    diffPath: '/tmp/diff.patch',
    hasChanges,
    changedCount: hasChanges ? 1 : 0,
    addedCount: 0,
    deletedCount: 0,
  };
}

function makeLiveBasis(): ReviewBasis {
  return {
    kind: 'live',
    workspaceId: 'ws-1',
    note: '主工作区现场',
  };
}

function makeSingleWritePlan() {
  return compileCasePlan({
    template: 'single',
    protocolVersion: PROTOCOL_VERSION,
    brief: '单席写任务',
    maxRuns: 1,
    members: [{ id: 'm1', role: 'worker', access: 'write', purpose: 'implement', workerId: 'agy-acp' }],
  });
}

function makeReviewLoopPlan() {
  return compileCasePlan({
    template: 'review_loop',
    protocolVersion: PROTOCOL_VERSION,
    brief: '写审闭环任务',
    maxRuns: 8,
    maxReworks: 2,
    members: [
      { id: 'author', role: 'author', workerId: 'agy-acp' },
      { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
    ],
  });
}

test('evaluateWriteDelivery：隔离零变更与 direct 写类拒收触发 write_delivery_unverified，保 failed/empty_output 与高优动作优先级', () => {
  // 1. worktree 写轮零变更 -> write_delivery_unverified
  const frozenEmpty = evaluateWriteDelivery({
    access: 'write',
    runStatus: 'completed',
    reviewBasis: makeFrozenBasis(false),
    hasReport: true,
  });
  assert.deepEqual(frozenEmpty, {
    effective: false,
    reason: 'write_delivery_unverified',
    reviewBasisKind: 'frozen',
    hasChanges: false,
    hasReport: true,
  });

  // 2. worktree 写轮有变更 -> effective: true
  const frozenChanged = evaluateWriteDelivery({
    access: 'write',
    runStatus: 'completed',
    reviewBasis: makeFrozenBasis(true),
    hasReport: true,
  });
  assert.deepEqual(frozenChanged, {
    effective: true,
    reviewBasisKind: 'frozen',
    hasChanges: true,
    hasReport: true,
  });

  // 3. rework 冻结零变更或无效返工：deliveryAssessment 严禁误标 effective: true，保留真实返工停靠原因（B3）
  const reworkFrozenZero = evaluateWriteDelivery({
    access: 'write',
    runStatus: 'completed',
    reviewBasis: makeFrozenBasis(false),
    hasReport: true,
    isRework: true,
  });
  assert.equal(reworkFrozenZero.effective, false);
  assert.equal(reworkFrozenZero.reason, 'rework_no_change');
  const reworkMissingOutcome = evaluateWriteDelivery({
    access: 'write',
    runStatus: 'completed',
    reviewBasis: makeLiveBasis(),
    hasReport: true,
    isRework: true,
    reworkWaitReason: 'rework_outcome_missing',
  });
  assert.equal(reworkMissingOutcome.effective, false);
  assert.equal(reworkMissingOutcome.reason, 'rework_outcome_missing');

  // 4. direct 原地写轮观测到 writeDenied > 0 -> write_delivery_unverified
  const directWriteDenied = evaluateWriteDelivery({
    access: 'write',
    runStatus: 'completed',
    reviewBasis: makeLiveBasis(),
    interaction: { consecutiveDenied: 1, totalDenied: 1, writeDenied: 1, lastDeniedTool: 'apply_patch' },
    hasReport: true,
  });
  assert.deepEqual(directWriteDenied, {
    effective: false,
    reason: 'write_delivery_unverified',
    reviewBasisKind: 'live',
    hasReport: true,
  });

  // 5. direct 原地写轮仅普通命令/用户输入拒收（writeDenied === 0）-> 严禁误触发
  const directCmdDeniedOnly = evaluateWriteDelivery({
    access: 'write',
    runStatus: 'completed',
    reviewBasis: makeLiveBasis(),
    interaction: { consecutiveDenied: 2, totalDenied: 4, writeDenied: 0, lastDeniedTool: 'run_command' },
    hasReport: true,
  });
  assert.deepEqual(directCmdDeniedOnly, {
    effective: true,
    reviewBasisKind: 'live',
    hasReport: true,
  });

  // 6. failed/empty_output 绝对优先，绝不升格为 completed 或 write_delivery_unverified
  const failedEmpty = evaluateWriteDelivery({
    access: 'write',
    runStatus: 'failed',
    runReason: 'empty_output',
    reviewBasis: makeFrozenBasis(false),
    hasReport: false,
  });
  assert.equal(failedEmpty.effective, false);
  assert.equal(failedEmpty.reason, 'empty_output');

  // 7. 合法中间动作与高优停靠不被 write_delivery_unverified 覆盖
  for (const [label, extra] of [
    ['ask_human(single)', { ovsrAction: { action: 'ask_human', question: '需确认方案？', valid: true } }],
    ['invalid_action(single)', { ovsrAction: { valid: false } }],
    ['ask_peer(parsed)', { parsedAction: { ok: true, implicit: false, action: { action: 'ask_peer', to: ['rev1'], question: '问询' } } }],
    ['handover(parsed)', { parsedAction: { ok: true, implicit: false, action: { action: 'handover', to: 'author2', nextStep: '继续' } } }],
    ['action_parse_incomplete', { parsedAction: { ok: false, implicit: false, errorCode: 'action_parse_incomplete' } }],
  ] as const) {
    const res = evaluateWriteDelivery({
      access: 'write',
      runStatus: 'completed',
      reviewBasis: makeFrozenBasis(false),
      interaction: { consecutiveDenied: 1, totalDenied: 1, writeDenied: 1 },
      hasReport: true,
      ...(extra as Record<string, unknown>),
    });
    assert.notEqual(res.reason, 'write_delivery_unverified', `${label} 不得被 write_delivery_unverified 覆盖`);
  }

  // 8. 只读回合不受写交付拦截
  const readTurn = evaluateWriteDelivery({
    access: 'read',
    runStatus: 'completed',
    reviewBasis: makeLiveBasis(),
    interaction: { consecutiveDenied: 1, totalDenied: 1, writeDenied: 1 },
    hasReport: true,
  });
  assert.equal(readTurn.effective, true);
});

test('decideSingleSettlement：write_delivery_unverified 落 waiting/needs_ruling 且无 deliveryPostId 锚点，保留 stopped 与 failed 优先级', () => {
  const unverified = decideSingleSettlement({
    runId: 'run-1',
    memberId: 'm1',
    runStatus: 'completed',
    deliveryPostId: 42,
    deliveryAssessment: {
      effective: false,
      reason: 'write_delivery_unverified',
      reviewBasisKind: 'frozen',
      hasChanges: false,
      hasReport: true,
    },
  });
  assert.equal(unverified.nextCaseState, 'waiting');
  assert.equal(unverified.controlAction, 'pause');
  assert.equal(unverified.exitClass, 'needs_ruling');
  assert.equal(unverified.reason, 'write_delivery_unverified');
  assert.equal(unverified.exit.anchor.deliveryPostId, undefined, '未核实写交付禁止写入 deliveryPostId 锚点');
  assert.equal(unverified.exit.anchor.sourceRunId, 'run-1');

  // B1 串联回归：真实 evaluateWriteDelivery -> decideSingleSettlement 在结算期停止 + 零变更/写类拒收时绝不误闭案，
  // 而合法有效交付 + 结算期停止仍保持既有 single_completed 闭案契约
  const assessedZeroWithStop = evaluateWriteDelivery({
    access: 'write',
    runStatus: 'completed',
    reviewBasis: makeFrozenBasis(false),
    hasReport: true,
    stoppedDuringSettlement: true,
  });
  const stoppedZero = decideSingleSettlement({
    runId: 'run-1',
    memberId: 'm1',
    runStatus: 'completed',
    deliveryPostId: 42,
    stoppedDuringSettlement: true,
    deliveryAssessment: assessedZeroWithStop,
  });
  assert.equal(stoppedZero.nextCaseState, 'waiting');
  assert.equal(stoppedZero.controlAction, 'pause');
  assert.equal(stoppedZero.exitClass, 'interrupted');
  assert.equal(stoppedZero.reason, 'stopped_during_settlement');
  assert.equal(stoppedZero.exit.anchor.deliveryPostId, undefined, '未核实写交付遇停止禁止写入 deliveryPostId');

  const assessedValidWithStop = evaluateWriteDelivery({
    access: 'write',
    runStatus: 'completed',
    reviewBasis: makeFrozenBasis(true),
    hasReport: true,
    stoppedDuringSettlement: true,
  });
  const stoppedValid = decideSingleSettlement({
    runId: 'run-1b',
    memberId: 'm1',
    runStatus: 'completed',
    deliveryPostId: 42,
    stoppedDuringSettlement: true,
    deliveryAssessment: assessedValidWithStop,
  });
  assert.equal(stoppedValid.nextCaseState, 'closed');
  assert.equal(stoppedValid.reason, 'single_completed');
  assert.equal(stoppedValid.exit.anchor.deliveryPostId, 42);

  // 正常已核实写交付仍自动闭案并锚定 deliveryPostId
  const verified = decideSingleSettlement({
    runId: 'run-2',
    memberId: 'm1',
    runStatus: 'completed',
    deliveryPostId: 43,
    deliveryAssessment: { effective: true, reviewBasisKind: 'frozen', hasChanges: true, hasReport: true },
  });
  assert.equal(verified.nextCaseState, 'closed');
  assert.equal(verified.controlAction, 'close');
  assert.equal(verified.reason, 'single_completed');
  assert.equal(verified.exit.anchor.deliveryPostId, 43);
});

test('resolveResumePlan：next="retry" 严格限定 write_delivery_unverified、绑定原写成员/原阶段/原 cycle、禁普通 continue 获写权', () => {
  const singlePlan = makeSingleWritePlan();
  const rlPlan = makeReviewLoopPlan();
  const validGather = { solicitPostId: 10, broadcastPostId: 15, deliveryPostId: 5, kind: 'gather' };

  const singleExit = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'write_delivery_unverified',
    anchor: { stage: 'single', sourceRunId: 'run-s1' },
  });

  // 1. write_delivery_unverified 下省略 next 或传 continue 必须拒收并引导 resume:retry / close
  for (const badNext of [undefined, 'continue' as const]) {
    assert.throws(
      () =>
        resolveResumePlan({
          plan: singlePlan,
          caseState: 'waiting',
          currentV: 0,
          currentQ: 0,
          remainingRuns: 1,
          unresolvedRunIds: [],
          exitFact: singleExit,
          next: badNext,
          lastRun: { runId: 'run-s1', memberId: 'm1', access: 'write', stage: 'single' },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'ruling_direction_required' &&
        Array.isArray(err.details?.['suggestedActions']) &&
        (err.details?.['suggestedActions'] as readonly string[]).includes('resume:retry'),
    );
  }

  // 2. 其他退出原因传 next='retry' 必须 Fail-Closed 抛 INVALID_INPUT
  for (const otherExit of [
    buildProtocolExitFact({ class: 'fault', reason: 'run_failed', anchor: { stage: 'single', sourceRunId: 'r1' } }),
    buildProtocolExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'single', sourceRunId: 'r1', askerMemberIds: ['m1'] } }),
    buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_no_change', anchor: { stage: 'rework', cycle: 1, sourceRunId: 'r1' } }),
    buildProtocolExitFact({ class: 'interrupted', reason: 'manual_pause', anchor: { stage: 'single' } }),
    null,
  ]) {
    assert.throws(
      () =>
        resolveResumePlan({
          plan: singlePlan,
          caseState: 'waiting',
          currentV: 0,
          currentQ: 0,
          remainingRuns: 2,
          unresolvedRunIds: [],
          exitFact: otherExit,
          next: 'retry',
          lastRun: { runId: 'r1', memberId: 'm1', access: 'write', stage: 'single' },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'retry_requires_write_delivery_unverified',
    );
  }

  // 3. single 支持凭 extraRuns 补足预算执行 next='retry'
  assert.throws(
    () =>
      resolveResumePlan({
        plan: singlePlan,
        caseState: 'waiting',
        currentV: 0,
        currentQ: 0,
        remainingRuns: 0,
        unresolvedRunIds: [],
        exitFact: singleExit,
        next: 'retry',
        lastRun: { runId: 'run-s1', memberId: 'm1', access: 'write', stage: 'single' },
      }),
    (err: unknown) => err instanceof ContractError && err.reason === 'budget_exhausted',
  );
  const singleRetry = resolveResumePlan({
    plan: singlePlan,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 0,
    extraRuns: 1,
    unresolvedRunIds: [],
    exitFact: singleExit,
    next: 'retry',
    lastRun: { runId: 'run-s1', memberId: 'm1', access: 'write', stage: 'single' },
  });
  assert.equal(singleRetry.kind, 'retry');
  assert.equal(singleRetry.next, 'retry');
  assert.equal(singleRetry.stage, 'single');
  assert.equal(singleRetry.writesWorkspace, true);
  assert.deepEqual(singleRetry.targetMembers, ['m1']);
  assert.equal(singleRetry.extraRuns, 1);

  // 4. review_loop 首轮 implement 无 currentV 保持 stage='implement', cycle=0，且强校验 1+reviewers 预算与原写成员
  const rlImplExit = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'write_delivery_unverified',
    anchor: { stage: 'implement', cycle: 0, sourceRunId: 'run-impl-1' },
  });
  assert.throws(
    () =>
      resolveResumePlan({
        plan: rlPlan,
        caseState: 'waiting',
        currentV: 0,
        currentQ: 0,
        remainingRuns: 4,
        unresolvedRunIds: [],
        exitFact: rlImplExit,
        next: 'retry',
        targetMembers: ['rev1'],
        lastRun: { runId: 'run-impl-1', memberId: 'author', access: 'write', stage: 'implement', cycle: 0 },
      }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'invalid_retry_target',
  );
  assert.throws(
    () =>
      resolveResumePlan({
        plan: rlPlan,
        caseState: 'waiting',
        currentV: 0,
        currentQ: 0,
        remainingRuns: 1,
        unresolvedRunIds: [],
        exitFact: rlImplExit,
        next: 'retry',
        lastRun: { runId: 'run-impl-1', memberId: 'author', access: 'write', stage: 'implement', cycle: 0 },
      }),
    (err: unknown) => err instanceof ContractError && err.reason === 'budget_exhausted',
  );
  const rlImplRetry = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 2,
    unresolvedRunIds: [],
    exitFact: rlImplExit,
    next: 'retry',
    lastRun: { runId: 'run-impl-1', memberId: 'author', access: 'write', stage: 'implement', cycle: 0 },
  });
  assert.equal(rlImplRetry.kind, 'retry');
  assert.equal(rlImplRetry.next, 'retry');
  assert.equal(rlImplRetry.stage, 'implement');
  assert.equal(rlImplRetry.cycle, 0);
  assert.equal(rlImplRetry.writesWorkspace, true);
  assert.deepEqual(rlImplRetry.targetMembers, ['author']);

  // 5. review_loop rework 保持原 cycle=1 并保留 gather 广播与 1+reviewers 预算检查
  const rlReworkExit = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'write_delivery_unverified',
    anchor: { stage: 'rework', cycle: 1, sourceRunId: 'run-rw-1' },
  });
  const rlReworkRetry = resolveResumePlan({
    plan: rlPlan,
    caseState: 'waiting',
    currentV: 5,
    currentQ: 10,
    remainingRuns: 2,
    unresolvedRunIds: [],
    lastDelivery: { postId: 5, producerId: 'author' },
    validGatherForCurrentV: validGather,
    exitFact: rlReworkExit,
    next: 'retry',
    lastRun: { runId: 'run-rw-1', memberId: 'author', access: 'write', stage: 'rework', cycle: 1 },
  });
  assert.equal(rlReworkRetry.kind, 'retry');
  assert.equal(rlReworkRetry.next, 'retry');
  assert.equal(rlReworkRetry.stage, 'rework');
  assert.equal(rlReworkRetry.cycle, 1);
  assert.equal(rlReworkRetry.writesWorkspace, true);
  assert.deepEqual(rlReworkRetry.targetMembers, ['author']);
});

test('建议动作、原因中文标签与 MCP Tool Schema 对 resume:retry 与新原因全量对齐', () => {
  assert.equal(PROTOCOL_SUGGESTED_ACTIONS.includes('resume:retry'), true);
  assert.equal(SUGGESTED_ACTIONS.includes('resume:retry'), true);
  assert.equal(SUGGESTED_ACTIONS.includes('retry'), true);
  assert.deepEqual(normalizeSuggestedActions(['resume:retry', 'retry', 'close']), [
    'resume:retry',
    'retry',
    'close',
  ]);
  assert.equal(SUGGESTED_ACTION_LABELS['resume:retry'], '重试当前写阶段');
  // 看板归一化保持裸 retry -> resume 历史语义独立，同时完整放行 resume:retry
  assert.deepEqual([...normalizeBoardSuggestedActions(['resume:retry', 'close'])], [
    'resume:retry',
    'close',
  ]);
  assert.deepEqual([...normalizeBoardSuggestedActions(['retry', 'close'])], ['resume', 'close']);

  const exit = buildProtocolExitFact({
    class: 'needs_ruling',
    reason: 'write_delivery_unverified',
    anchor: { stage: 'implement', cycle: 0, sourceRunId: 'r-1' },
  });
  assert.deepEqual([...computeProtocolSuggestedActions({ exit })], ['resume:retry', 'close']);
  assert.deepEqual(
    [...computeProtocolSuggestedActions({ exit, unresolvedRunIds: ['run-u1'] })],
    ['release', 'resume:retry', 'close'],
  );

  // 原因字典全量覆盖
  assert.ok(REVIEW_BASIS_UNAVAILABLE_REASON_LABELS['previous_delivery_missing']);
  assert.ok(DELIVERY_REASON_LABELS['write_delivery_unverified']);
  assert.ok(CASE_EXIT_REASON_LABELS['write_delivery_unverified']);
  for (const key of [
    'mode_unsupported',
    'sandbox_readonly',
    'readonly_sandbox_downgraded',
    'readonly_policy_unverified',
    'observed_policy_drift',
    'write_delivery_unverified',
  ] as const) {
    assert.ok(RUN_REASON_LABELS[key], `RUN_REASON_LABELS 缺少 ${key}`);
  }

  // overseer_case(step) 与 overseer_submit_wait(step) 的 next 枚举包含 retry（publish 已转为独立布尔键）
  const defs = buildCanonicalToolDefinitions('next');
  const caseDef = defs.find((d) => d.name === 'overseer_case')!;
  const caseStep = (caseDef.inputSchema.oneOf ?? []).find(
    (b) => ((b['properties'] as Record<string, Record<string, unknown>>)?.['action']?.['const'] === 'step'),
  ) as { readonly properties: Record<string, Record<string, unknown>> };
  assert.deepEqual(caseStep.properties['next']?.['enum'], [
    'continue',
    'retry',
    'review',
    'rework',
  ]);
  assert.equal(caseStep.properties['publish']?.['type'], 'boolean');

  const swDef = defs.find((d) => d.name === 'overseer_submit_wait')!;
  const swStep = (swDef.inputSchema.oneOf ?? []).find(
    (b) => ((b['properties'] as Record<string, Record<string, unknown>>)?.['action']?.['const'] === 'step'),
  ) as { readonly properties: Record<string, Record<string, unknown>> };
  assert.deepEqual(swStep.properties['next']?.['enum'], [
    'continue',
    'retry',
    'review',
    'rework',
  ]);
  assert.equal(swStep.properties['publish']?.['type'], 'boolean');
});
