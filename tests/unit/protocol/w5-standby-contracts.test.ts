// tests/unit/protocol/w5-standby-contracts.test.ts — W5 正交只读待命查询席协议、策略与 MCP 追踪单元测试

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  STANDBY_DEFAULT_MAX_RUNS,
  compileCasePlan,
  compileInitialTurnSpec,
  computeProtocolSuggestedActions,
  decideSingleSettlement,
  isVerifiedStandbyReadyExit,
  normalizeSingleDispatch,
  resolveCodexEphemeralPolicy,
  resolveRequestWaitTrackingKind,
  resolveResumePlan,
  shouldPersistCodexDefaultEphemeral,
  type CaseStatusSnapshotPort,
  type RequestSnapshotPort,
  type RunStatusSnapshotPort,
} from '@ovsr/protocol';
import {
  InvalidParamsError,
  runSubmitWaitOrchestrator,
  runWaitOrchestrator,
  validateCaseInput,
  validateDispatchInput,
  validateSubmitWaitInput,
  type SubmitWaitBackend,
} from '@ovsr/mcp';

function makeCaseSnap(overrides: Partial<CaseStatusSnapshotPort> = {}): CaseStatusSnapshotPort {
  return {
    caseId: 'case-sb-1',
    template: 'single',
    projectId: 'proj-1',
    projectRoot: 'C:/repo',
    title: 'standby seat',
    state: 'waiting',
    reason: 'standby_ready',
    revision: 2,
    segment: 1,
    remainingRuns: 15,
    currentV: 12,
    currentQ: 0,
    activeRunCount: 0,
    unresolvedRunIds: [],
    exit: {
      class: 'converged',
      reason: 'standby_ready',
      segment: 1,
      revision: 2,
      activeRunCount: 0,
      unresolvedRunIds: [],
      anchor: { stage: 'single', deliveryPostId: 12 },
      suggestedActions: ['resume', 'close'],
    },
    selectedReports: [{ kind: 'delivery', memberId: 'm1', runId: 'run-sb-1', postId: 12 }],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:02.000Z',
    closedAt: null,
    ...overrides,
  };
}

function makeRunSnap(overrides: Partial<RunStatusSnapshotPort> = {}): RunStatusSnapshotPort {
  return {
    runId: 'run-sb-1',
    caseId: 'case-sb-1',
    segment: 1,
    memberId: 'm1',
    adapter: 'agy-acp',
    purpose: 'research',
    access: 'read',
    instanceId: 'sc-1',
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: null,
    isUnresolvedUnknown: false,
    stopEvidence: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:02.000Z',
    endedAt: '2026-01-01T00:00:02.000Z',
    releasedAt: null,
    ...overrides,
  };
}

test('W5-U1：retention 资格校验 Fail-Closed、maxRuns=16 默认与 canonicalIntent 区分', () => {
  const standbyAgy = normalizeSingleDispatch({
    brief: 'explore auth module',
    adapter: 'agy-acp',
    purpose: 'research',
    retention: 'standby',
  });
  assert.equal(standbyAgy.retention, 'standby');
  assert.equal(standbyAgy.maxRuns, STANDBY_DEFAULT_MAX_RUNS);
  assert.equal(standbyAgy.maxRuns, 16);

  const standbyCodexReuse = normalizeSingleDispatch({
    brief: 'explore auth module',
    adapter: 'codex-gpt',
    purpose: 'consult',
    retention: 'standby',
    workspace: { mode: 'reuse', workspaceId: 'ws-ro-1' },
    maxRuns: 24,
  });
  assert.equal(standbyCodexReuse.retention, 'standby');
  assert.equal(standbyCodexReuse.maxRuns, 24);

  const closeExplicit = normalizeSingleDispatch({
    brief: 'explore auth module',
    adapter: 'agy-acp',
    purpose: 'research',
    retention: 'close',
  });
  const closeOmitted = normalizeSingleDispatch({
    brief: 'explore auth module',
    adapter: 'agy-acp',
    purpose: 'research',
  });
  assert.equal(closeExplicit.retention, 'close');
  assert.equal(closeExplicit.maxRuns, 1);
  assert.equal(closeExplicit.canonicalIntent, closeOmitted.canonicalIntent);
  assert.notEqual(standbyAgy.canonicalIntent, closeOmitted.canonicalIntent);

  // 同 maxRuns 下仍必须区分 standby 与 close
  const closeMax16 = normalizeSingleDispatch({
    brief: 'explore auth module',
    adapter: 'agy-acp',
    purpose: 'research',
    maxRuns: 16,
  });
  assert.notEqual(standbyAgy.canonicalIntent, closeMax16.canonicalIntent);

  // 单发越权入参必须全部 Fail-Closed
  const invalidDispatches: Array<{ name: string; input: Parameters<typeof normalizeSingleDispatch>[0] }> = [
    {
      name: '写任务 purpose=implement',
      input: { brief: 'edit code', adapter: 'agy-acp', purpose: 'implement', retention: 'standby' },
    },
    {
      name: 'worktree 隔离',
      input: {
        brief: 'explore',
        adapter: 'agy-acp',
        purpose: 'research',
        retention: 'standby',
        workspace: { mode: 'worktree' },
      },
    },
    {
      name: 'legacy isolation=worktree',
      input: {
        brief: 'explore',
        adapter: 'agy-acp',
        purpose: 'research',
        retention: 'standby',
        isolation: 'worktree',
      },
    },
    {
      name: 'hermes-acp 不支持自动会话复用',
      input: { brief: 'explore', adapter: 'hermes-acp', purpose: 'research', retention: 'standby' },
    },
    {
      name: 'fake 驱动不支持',
      input: { brief: 'explore', adapter: 'fake', purpose: 'research', retention: 'standby' },
    },
    {
      name: 'codex ephemeral=true 冲突',
      input: {
        brief: 'explore',
        adapter: 'codex-gpt',
        purpose: 'research',
        retention: 'standby',
        ephemeral: true,
      },
    },
    {
      name: '非法 retention 枚举值',
      input: {
        brief: 'explore',
        adapter: 'agy-acp',
        purpose: 'research',
        retention: 'keep' as unknown as 'standby',
      },
    },
  ];
  for (const item of invalidDispatches) {
    assert.throws(
      () => normalizeSingleDispatch(item.input),
      (err: unknown) =>
        err instanceof ContractError &&
        (err.code === ERROR_CODES.INVALID_INPUT || err.code === ERROR_CODES.UNSUPPORTED),
      `应拒收：${item.name}`,
    );
  }

  // compileCasePlan：合法 single + standby（含持久化 keepSessionDir）与多成员/非 single/写角色/写目的/冲突 config 拒收
  const validCasePlan = compileCasePlan({
    template: 'single',
    brief: 'read architecture',
    retention: 'standby',
    members: [{ id: 'm1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp', keepSessionDir: true }],
  });
  assert.equal(validCasePlan.retention, 'standby');
  assert.equal(validCasePlan.maxRuns, 16);
  assert.equal(validCasePlan.members[0]?.keepSessionDir, true);

  const invalidCasePlans: Array<{ name: string; input: Parameters<typeof compileCasePlan>[0] }> = [
    {
      name: 'consult 模板禁止 standby',
      input: {
        template: 'consult',
        brief: 'ask',
        retention: 'standby',
        members: [{ id: 'm1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' }],
      },
    },
    {
      name: 'review_loop 模板禁止 standby',
      input: {
        template: 'review_loop',
        brief: 'impl',
        retention: 'standby',
        members: [
          { id: 'author', role: 'author', profile: 'agy-acp', adapter: 'agy-acp' },
          { id: 'rev', role: 'reviewer', profile: 'codex-gpt', adapter: 'codex-gpt' },
        ],
      },
    },
    {
      name: 'single 写角色 author 禁止 standby',
      input: {
        template: 'single',
        brief: 'write',
        retention: 'standby',
        members: [{ id: 'm1', role: 'author', profile: 'agy-acp', adapter: 'agy-acp' }],
      },
    },
    {
      name: 'single author+access=read 推导 purpose=implement 仍禁止 standby',
      input: {
        template: 'single',
        brief: 'write disguised',
        retention: 'standby',
        members: [{ id: 'm1', role: 'author', access: 'read', profile: 'agy-acp', adapter: 'agy-acp' }],
      },
    },
    {
      name: 'single purpose=implement+access=read 禁止 standby',
      input: {
        template: 'single',
        brief: 'write purpose',
        retention: 'standby',
        members: [{ id: 'm1', role: 'advisor', purpose: 'implement', access: 'read', profile: 'agy-acp', adapter: 'agy-acp' }],
      },
    },
    {
      name: 'single 顶层 purpose=implement + members(access=read) 禁止 standby',
      input: {
        template: 'single',
        brief: 'write via top purpose',
        retention: 'standby',
        purpose: 'implement',
        members: [{ id: 'm1', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' }],
      },
    },
    {
      name: 'single hermes-acp 禁止 standby',
      input: {
        template: 'single',
        brief: 'read',
        retention: 'standby',
        members: [{ id: 'm1', role: 'advisor', profile: 'hermes-acp', adapter: 'hermes-acp' }],
      },
    },
    {
      name: 'single 成员 ephemeral=true 冲突',
      input: {
        template: 'single',
        brief: 'read',
        retention: 'standby',
        members: [{ id: 'm1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt', ephemeral: true }],
      },
    },
    {
      name: '顶层 retention 与 config.retention 冲突',
      input: {
        template: 'single',
        brief: 'read',
        retention: 'standby',
        config: { retention: 'close' },
        members: [{ id: 'm1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' }],
      },
    },
  ];
  for (const item of invalidCasePlans) {
    assert.throws(
      () => compileCasePlan(item.input),
      (err: unknown) =>
        err instanceof ContractError &&
        (err.code === ERROR_CODES.INVALID_INPUT || err.code === ERROR_CODES.UNSUPPORTED),
      `compileCasePlan 应拒收：${item.name}`,
    );
  }
});

test('W5-U2：Codex standby 默认持久线程（ephemeral: false），不回退 ephemeral: true', () => {
  assert.equal(
    shouldPersistCodexDefaultEphemeral({ template: 'single', retention: 'standby' }),
    false,
  );
  assert.equal(
    shouldPersistCodexDefaultEphemeral({ template: 'single', retention: 'close' }),
    true,
  );

  const policy = resolveCodexEphemeralPolicy({
    template: 'single',
    adapter: 'codex-gpt',
    caseConfig: { retention: 'standby' },
  });
  assert.equal(policy.ephemeral, false);
  assert.equal(policy.reason, 'persistent_default');

  const codexPlan = compileCasePlan({
    template: 'single',
    brief: 'explore auth',
    retention: 'standby',
    members: [{ id: 'm1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' }],
  });
  const turnSpec = compileInitialTurnSpec(codexPlan, { retention: 'standby' });
  assert.equal(turnSpec.retention, 'standby');
  assert.equal(turnSpec.codexPolicy?.ephemeral, false);
  assert.equal(turnSpec.allowSessionResume, true);
});

test('W5-U3：decideSingleSettlement 解耦 effectiveDelivery 与闭案，exit-boundary 输出 resume/close 建议动作', () => {
  const standbyCompleted = decideSingleSettlement({
    runId: 'run-1',
    memberId: 'm1',
    runStatus: 'completed',
    retention: 'standby',
    deliveryPostId: 12,
  });
  assert.equal(standbyCompleted.effectiveDelivery, true);
  assert.equal(standbyCompleted.nextCaseState, 'waiting');
  assert.equal(standbyCompleted.controlAction, 'pause');
  assert.equal(standbyCompleted.exitClass, 'converged');
  assert.equal(standbyCompleted.reason, 'standby_ready');
  assert.equal(standbyCompleted.exit.anchor?.deliveryPostId, 12);

  const closeCompleted = decideSingleSettlement({
    runId: 'run-2',
    memberId: 'm1',
    runStatus: 'completed',
    retention: 'close',
    deliveryPostId: 13,
  });
  assert.equal(closeCompleted.effectiveDelivery, true);
  assert.equal(closeCompleted.nextCaseState, 'closed');
  assert.equal(closeCompleted.controlAction, 'close');
  assert.equal(closeCompleted.exitClass, 'converged');
  assert.equal(closeCompleted.reason, 'single_completed');

  const standbyAskHuman = decideSingleSettlement({
    runId: 'run-3',
    memberId: 'm1',
    runStatus: 'completed',
    retention: 'standby',
    ovsrAction: { action: 'ask_human', valid: true, question: 'which branch?' },
    questionPostId: 14,
  });
  assert.equal(standbyAskHuman.effectiveDelivery, false);
  assert.equal(standbyAskHuman.nextCaseState, 'waiting');
  assert.equal(standbyAskHuman.exitClass, 'needs_ruling');
  assert.equal(standbyAskHuman.reason, 'ask_human');

  const standbyFailed = decideSingleSettlement({
    runId: 'run-4',
    memberId: 'm1',
    runStatus: 'failed',
    retention: 'standby',
  });
  assert.equal(standbyFailed.effectiveDelivery, false);
  assert.equal(standbyFailed.exitClass, 'fault');
  assert.equal(standbyFailed.reason, 'run_failed');

  // 发送前取消（cancelled_before_send）：待命席维持 waiting 可恢复不闭案，普通单发保持 closed
  const standbyCancelledBeforeSend = decideSingleSettlement({
    runId: 'run-5',
    memberId: 'm1',
    runStatus: 'cancelled',
    runReason: 'cancelled_before_send',
    retention: 'standby',
  });
  assert.equal(standbyCancelledBeforeSend.nextCaseState, 'waiting');
  assert.equal(standbyCancelledBeforeSend.controlAction, 'pause');
  assert.equal(standbyCancelledBeforeSend.exitClass, 'interrupted');
  assert.equal(standbyCancelledBeforeSend.reason, 'cancelled_before_send');
  assert.equal(standbyCancelledBeforeSend.effectiveDelivery, false);

  const closeCancelledBeforeSend = decideSingleSettlement({
    runId: 'run-6',
    memberId: 'm1',
    runStatus: 'cancelled',
    runReason: 'cancelled_before_send',
    retention: 'close',
  });
  assert.equal(closeCancelledBeforeSend.nextCaseState, 'closed');
  assert.equal(closeCancelledBeforeSend.controlAction, 'close');

  assert.deepEqual(
    computeProtocolSuggestedActions({
      exit: standbyCompleted.exit,
      caseState: 'waiting',
      unresolvedRunIds: [],
    }),
    ['resume', 'close'],
  );

  assert.deepEqual(
    computeProtocolSuggestedActions({
      exit: standbyCompleted.exit,
      caseState: 'waiting',
      unresolvedRunIds: ['run-u1'],
    }),
    ['release', 'resume', 'close'],
  );
});

test('W5-U4：resume-plan 为真实 standby_ready 提供唯一只读 continue 推导并防 pause 冒充', () => {
  const plan = compileCasePlan({
    template: 'single',
    brief: 'read architecture',
    retention: 'standby',
    members: [{ id: 'm1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' }],
  });

  const verifiedExit = {
    class: 'converged' as const,
    reason: 'standby_ready',
    anchor: { stage: 'single' as const, deliveryPostId: 12 },
  };
  assert.equal(isVerifiedStandbyReadyExit(verifiedExit), true);

  // 省略 next + 非空 message -> 自动推导只读 continue（messageScope 默认 'turn'）
  const autoRes = resolveResumePlan({
    plan,
    caseState: 'waiting',
    currentV: 12,
    currentQ: 0,
    remainingRuns: 15,
    unresolvedRunIds: [],
    exitFact: verifiedExit,
    message: 'Q2: how does cache work?',
  });
  assert.equal(autoRes.kind, 'continue');
  assert.equal(autoRes.next, 'continue');
  assert.equal(autoRes.stage, 'single');
  assert.equal(autoRes.writesWorkspace, false);
  assert.equal(autoRes.autoDerived, true);
  assert.deepEqual(autoRes.targetMembers, ['m1']);
  assert.equal(autoRes.messageScope, 'turn');

  // 显式 next: 'continue' 合法
  const explicitContinue = resolveResumePlan({
    plan,
    caseState: 'waiting',
    currentV: 12,
    currentQ: 0,
    remainingRuns: 15,
    unresolvedRunIds: [],
    exitFact: verifiedExit,
    next: 'continue',
    message: 'Q3: token flow?',
  });
  assert.equal(explicitContinue.kind, 'continue');
  assert.equal(explicitContinue.autoDerived, false);
  assert.equal(explicitContinue.messageScope, 'turn');

  // 省略或空白 message 必须 Fail-Closed
  assert.throws(
    () =>
      resolveResumePlan({
        plan,
        caseState: 'waiting',
        currentV: 12,
        currentQ: 0,
        remainingRuns: 15,
        unresolvedRunIds: [],
        exitFact: verifiedExit,
      }),
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'standby_requires_message',
  );
  assert.throws(
    () =>
      resolveResumePlan({
        plan,
        caseState: 'waiting',
        currentV: 12,
        currentQ: 0,
        remainingRuns: 15,
        unresolvedRunIds: [],
        exitFact: verifiedExit,
        message: '   ',
      }),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
  );

  // 显式 rework/review/retry/publish 全部 Fail-Closed
  for (const badNext of ['rework', 'review', 'retry', 'publish'] as const) {
    assert.throws(
      () =>
        resolveResumePlan({
          plan,
          caseState: 'waiting',
          currentV: 12,
          currentQ: 0,
          remainingRuns: 15,
          unresolvedRunIds: [],
          exitFact: verifiedExit,
          next: badNext,
          ...(badNext !== 'publish' ? { message: 'forbidden' } : {}),
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'standby_forbids_next_action',
      `standby_ready 应拒收 next=${badNext}`,
    );
  }

  // 防 pause(reason: 'standby_ready') 冒充：exit.class 为 interrupted，绝不走 standby_ready 专属分支
  const spoofedPauseExit = {
    class: 'interrupted' as const,
    reason: 'standby_ready',
    anchor: { stage: 'single' as const },
  };
  assert.equal(isVerifiedStandbyReadyExit(spoofedPauseExit), false);
  const pauseRes = resolveResumePlan({
    plan,
    caseState: 'waiting',
    currentV: 0,
    currentQ: 0,
    remainingRuns: 15,
    unresolvedRunIds: [],
    exitFact: spoofedPauseExit,
    lastRun: {
      runId: 'run-p1',
      memberId: 'm1',
      access: 'read',
      stage: 'single',
    },
  });
  // interrupted pause 走 retry 恢复原中断查询，不强制要求新 message
  assert.equal(pauseRes.kind, 'retry');
});

test('W5-U5：MCP 入口校验 Fail-Closed 与 submit_wait / wait(requestIds) 统一留席 Case 段追踪', async () => {
  // 1. MCP 入口校验拒绝越权 standby（零 IPC）
  const badDispatchArgs: unknown[] = [
    { brief: 'edit', purpose: 'implement', adapter: 'agy-acp', retention: 'standby' },
    { brief: 'read', purpose: 'research', adapter: 'hermes-acp', retention: 'standby' },
    {
      brief: 'read',
      purpose: 'research',
      adapter: 'agy-acp',
      retention: 'standby',
      workspace: { mode: 'worktree' },
    },
    {
      brief: 'read',
      purpose: 'research',
      adapter: 'codex-gpt',
      retention: 'standby',
      ephemeral: true,
    },
    { brief: 'read', purpose: 'research', adapter: 'agy-acp', retention: 'forever' },
  ];
  for (const args of badDispatchArgs) {
    assert.throws(() => validateDispatchInput(args), InvalidParamsError);
    assert.throws(() => validateSubmitWaitInput(args), InvalidParamsError);
  }

  assert.throws(
    () =>
      validateCaseInput({
        action: 'start',
        requestId: 'req-c1',
        template: 'consult',
        brief: 'ask',
        retention: 'standby',
        members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
      }),
    InvalidParamsError,
  );
  const topPurposeWriteCase = {
    action: 'start',
    requestId: 'w5-write-top-purpose',
    template: 'single',
    brief: '修改代码',
    retention: 'standby',
    purpose: 'implement',
    members: [{ profile: 'agy-acp', access: 'read' }],
  };
  assert.throws(() => validateCaseInput(topPurposeWriteCase), InvalidParamsError);
  assert.throws(() => validateSubmitWaitInput(topPurposeWriteCase), InvalidParamsError);
  assert.throws(
    () =>
      validateCaseInput({
        action: 'start',
        requestId: 'req-c2',
        template: 'single',
        brief: 'author disguised read',
        retention: 'standby',
        members: [{ id: 'm1', role: 'author', access: 'read', profile: 'agy-acp' }],
      }),
    InvalidParamsError,
  );

  // 共享追踪规则：standby 单发 -> case，普通单发 -> run
  assert.equal(
    resolveRequestWaitTrackingKind({
      op: 'dispatch',
      receipt: { runId: 'r1', caseId: 'c1', retention: 'standby' },
      payload: { retention: 'standby' },
      submittedRunId: 'r1',
      submittedCaseId: 'c1',
    }),
    'case',
  );
  assert.equal(
    resolveRequestWaitTrackingKind({
      op: 'dispatch',
      receipt: { runId: 'r1', caseId: 'c1' },
      payload: {},
      submittedRunId: 'r1',
      submittedCaseId: 'c1',
    }),
    'run',
  );

  // 2. submit_wait 首派与重放均追踪 Case 段并保留 receipt.runId
  const standbyCase = makeCaseSnap();
  let submitCalls = 0;
  const submitBackend: SubmitWaitBackend = {
    async submitWrite() {
      submitCalls += 1;
      return {
        accepted: true,
        requestId: 'req-sb-sw-1',
        caseId: 'case-sb-1',
        runId: 'run-sb-1',
        segment: 1,
        revision: 2,
        waitId: 'case-sb-1.s1',
        retention: 'standby',
        replayed: submitCalls > 1,
      };
    },
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      throw new Error('standby submit_wait 应追踪 Case 段而非 Run');
    },
    async queryCaseStatus() {
      return standbyCase;
    },
  };

  for (const expectedReplayed of [false, true]) {
    const { output: out } = await runSubmitWaitOrchestrator(
      {
        requestId: 'req-sb-sw-1',
        brief: 'explore auth',
        adapter: 'agy-acp',
        purpose: 'research',
        retention: 'standby',
        projectPath: 'C:/repo',
        timeoutSec: 5,
      },
      { backend: submitBackend },
    );
    assert.equal(out.timedOut, false);
    assert.equal(out.receipt?.runId, 'run-sb-1');
    assert.equal(out.receipt?.caseId, 'case-sb-1');
    assert.equal(out.receipt?.replayed, expectedReplayed);
    assert.deepEqual(out.aliases, [{ requestId: 'req-sb-sw-1', ref: 'case-sb-1.s1', kind: 'case' }]);
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0]?.kind, 'case');
    assert.equal(out.items[0]?.state, 'standby');
    assert.equal(out.items[0]?.revision, 2);
    assert.deepEqual(out.items[0]?.exit, {
      class: 'converged',
      reason: 'standby_ready',
      anchor: { stage: 'single', deliveryPostId: 12 },
      suggestedActions: ['resume', 'close'],
    });
    assert.equal(out.items[0]?.selectedReports?.[0]?.postId, 12);
    assert.equal(out.items[0]?.selectedReports?.[0]?.runId, 'run-sb-1');
  }

  // 3. wait(requestIds) 统一追踪 Case 段（经 aliases 关联、无 receipt），且显式 targets:[{kind:'run'}] 仍保持 Run 终态投影
  const reqSnap: RequestSnapshotPort = {
    requestId: 'req-sb-sw-1',
    postId: 1,
    caseId: 'case-sb-1',
    segment: 1,
    action: 'start',
    pending: false,
    payload: { action: 'start', retention: 'standby' },
    receipt: {
      caseId: 'case-sb-1',
      runId: 'run-sb-1',
      segment: 1,
      revision: 1,
      retention: 'standby',
    },
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  let currentCaseSnap: CaseStatusSnapshotPort = standbyCase;
  const runSnap = makeRunSnap();
  const waitBackend: Parameters<typeof runWaitOrchestrator>[1]['backend'] = {
    async queryRequest(reqId: string) {
      return reqId === 'req-sb-sw-1' ? reqSnap : null;
    },
    async queryRunStatus(runId: string) {
      return runId === 'run-sb-1' ? runSnap : null;
    },
    async queryCaseStatus(caseId: string) {
      return caseId === 'case-sb-1' ? currentCaseSnap : null;
    },
  };

  const waitByReq = await runWaitOrchestrator(
    { requestIds: ['req-sb-sw-1'], timeoutSec: 5 },
    { backend: waitBackend },
  );
  assert.equal(waitByReq.receipt, undefined);
  assert.deepEqual(waitByReq.aliases, [
    { requestId: 'req-sb-sw-1', ref: 'case-sb-1.s1', kind: 'case' },
  ]);
  assert.equal(waitByReq.items[0]?.kind, 'case');
  assert.equal(waitByReq.items[0]?.state, 'standby');
  assert.equal(waitByReq.items[0]?.exit?.reason, 'standby_ready');

  // 换段后 wait(requestIds) 准确投影 superseded
  currentCaseSnap = makeCaseSnap({ segment: 2, state: 'running', activeRunCount: 1, exit: null });
  const waitSuperseded = await runWaitOrchestrator(
    { requestIds: ['req-sb-sw-1'], timeoutSec: 5 },
    { backend: waitBackend },
  );
  assert.equal(waitSuperseded.items[0]?.kind, 'case');
  assert.equal(waitSuperseded.items[0]?.state, 'superseded');

  // 显式 targets:[{kind:'run'}] 保持 Run 终态投影
  const waitExplicitRun = await runWaitOrchestrator(
    { targets: [{ kind: 'run', runId: 'run-sb-1' }], timeoutSec: 5 },
    { backend: waitBackend },
  );
  assert.equal(waitExplicitRun.items[0]?.kind, 'run');
  assert.equal(waitExplicitRun.items[0]?.state, 'settled');
});
