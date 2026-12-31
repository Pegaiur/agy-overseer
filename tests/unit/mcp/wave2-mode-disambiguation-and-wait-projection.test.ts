// tests/unit/mcp/wave2-mode-disambiguation-and-wait-projection.test.ts — Wave 2 入口 mode 消歧、Wait 增量观测投影与 512 KiB 预算裁剪单元测试

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type CaseStatusSnapshotPort,
  type RunStatusSnapshotPort,
  type WaitOutput,
} from '@ovsr/protocol';
import {
  InvalidParamsError,
  createMcpServer,
  defaultNextActionForError,
  fitWaitOutputToBudget,
  projectCaseWaitItem,
  projectRunWaitItem,
  validateCaseInput,
  validateDispatchInput,
  validateSubmitWaitInput,
  wrapBusinessError,
} from '@ovsr/mcp';

function createNonWorkerEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  delete env['AGY_OVERSEER_WORKER_ROLE'];
  delete env['AGY_OVERSEER_PARENT_RUN_ID'];
  return env;
}

function makeRunSnapshot(overrides: Partial<RunStatusSnapshotPort> = {}): RunStatusSnapshotPort {
  return {
    runId: 'run-w2-1',
    caseId: 'case-w2-1',
    segment: 1,
    memberId: 'm1',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    instanceId: 'inst-1',
    status: 'running',
    reason: null,
    sendState: 'bound',
    activityText: 'read_file',
    isUnresolvedUnknown: false,
    stopEvidence: null,
    createdAt: '2026-12-28T00:00:00.000Z',
    startedAt: '2026-12-28T00:00:01.000Z',
    updatedAt: '2026-12-28T00:00:05.000Z',
    endedAt: null,
    releasedAt: null,
    ...overrides,
  };
}

function makeCaseSnapshot(overrides: Partial<CaseStatusSnapshotPort> = {}): CaseStatusSnapshotPort {
  return {
    caseId: 'case-w2-1',
    template: 'consult',
    projectId: 'proj-1',
    projectRoot: 'W:/repo',
    title: 'Wave 2 test',
    state: 'running',
    reason: null,
    revision: 2,
    segment: 1,
    remainingRuns: 4,
    currentV: 0,
    currentQ: 1,
    activeRunCount: 1,
    unresolvedRunIds: [],
    exit: null,
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:05.000Z',
    closedAt: null,
    ...overrides,
  };
}

test('入口 mode 消歧：dispatch 新建/续问放行驱动 mode 并显式拒收 any/all；case(open/step) 拒收顶层 mode 仅认 members[i].mode', async () => {
  // 1. dispatch 新建/续问与 submit_wait 对应分支放行驱动 mode 且不混淆 workspace.mode
  const d1 = validateDispatchInput({
    brief: '实现功能',
    purpose: 'implement',
    mode: 'auto',
    workspace: { mode: 'worktree' },
  });
  assert.equal(d1['mode'], 'auto');
  assert.deepEqual(d1['workspace'], { mode: 'worktree' });

  const dCont = validateDispatchInput({
    workerId: 'wrk-mode-1',
    brief: '续问模式',
    mode: 'plan',
  });
  assert.equal(dCont['mode'], 'plan');

  const swDisp = validateSubmitWaitInput({
    brief: '实现功能',
    purpose: 'implement',
    mode: 'plan',
    workspace: { mode: 'worktree' },
    projectPath: 'C:/repo',
    timeoutSec: 60,
  });
  assert.equal(swDisp.op, 'dispatch');
  assert.equal(swDisp.payload['mode'], 'plan');
  assert.deepEqual(swDisp.payload['workspace'], { mode: 'worktree' });

  // 2. 显式拒收等待模式保留字 any / all（大小写不敏感）
  for (const reserved of ['any', 'all', 'ANY', 'ALL']) {
    assert.throws(
      () => validateDispatchInput({ brief: 'test', mode: reserved }),
      InvalidParamsError,
    );
    assert.throws(
      () => validateDispatchInput({ workerId: 'wrk-mode-1', brief: 'test', mode: reserved }),
      InvalidParamsError,
    );
    assert.throws(
      () => validateSubmitWaitInput({ brief: 'test', mode: reserved }),
      InvalidParamsError,
    );
    assert.throws(
      () =>
        validateCaseInput({
          action: 'open',
          requestId: `req-res-${reserved}`,
          brief: 'test',
          members: [{ id: 'm1', profile: 'agy-expert', mode: reserved }],
        }),
      InvalidParamsError,
    );
  }

  // 3. case(open) 一律拒收顶层 mode，仅认 members[i].mode 并校验类型
  const topModeOpen = {
    action: 'open',
    requestId: 'req-open-top-mode',
    brief: '多席会诊',
    mode: 'auto',
    members: [{ id: 'm1', role: 'advisor', profile: 'agy-expert' }],
  };
  assert.throws(() => validateCaseInput(topModeOpen), InvalidParamsError);
  assert.throws(() => validateSubmitWaitInput(topModeOpen), InvalidParamsError);

  // 合法 members[i].mode 放行，非法类型/空串拒收
  const validMembersOpen = validateSubmitWaitInput({
    action: 'open',
    requestId: 'req-members-mode-ok',
    brief: '成员级模式',
    members: [{ id: 'm1', profile: 'worker', mode: 'auto' }],
  });
  assert.equal(validMembersOpen.op, 'case');

  // Wave 3：explicit mode: null 放行并原样保留于 dispatch(create/continue)、case(open)、step(addMembers) 与 submit_wait
  const dCreateNull = validateDispatchInput({ brief: '宿主默认', mode: null });
  assert.equal(dCreateNull['mode'], null);
  const dContNull = validateDispatchInput({ workerId: 'wrk-mode-null', brief: '续问宿主默认', mode: null });
  assert.equal(dContNull['mode'], null);
  const swCreateNull = validateSubmitWaitInput({ brief: '宿主默认', mode: null });
  assert.equal(swCreateNull.payload['mode'], null);
  const openNull = validateCaseInput({
    action: 'open',
    requestId: 'req-open-mode-null',
    brief: '成员 null',
    members: [{ id: 'm1', profile: 'worker', mode: null }],
  });
  assert.equal((openNull['members'] as Array<Record<string, unknown>>)[0]?.['mode'], null);
  const stepAddNull = validateCaseInput({
    action: 'step',
    requestId: 'req-step-add-null',
    caseId: 'case-1',
    expectedRevision: 1,
    addMembers: [{ id: 'm2', profile: 'worker', mode: null }],
  });
  assert.equal((stepAddNull['addMembers'] as Array<Record<string, unknown>>)[0]?.['mode'], null);

  // 合法相邻值 accept-edits 与显式 null 均须放行并原样保留
  assert.equal(validateDispatchInput({ brief: '相邻合法', mode: 'accept-edits' })['mode'], 'accept-edits');
  assert.equal(validateDispatchInput({ workerId: 'wrk-mode-ok', brief: '续问合法', mode: 'accept-edits' })['mode'], 'accept-edits');
  assert.equal(validateSubmitWaitInput({ brief: '相邻合法', mode: 'accept-edits' }).payload['mode'], 'accept-edits');
  assert.equal(
    (
      validateCaseInput({
        action: 'open',
        requestId: 'req-open-accept-edits',
        brief: '成员合法',
        members: [{ id: 'm1', profile: 'worker', mode: 'accept-edits' }],
      })['members'] as Array<Record<string, unknown>>
    )[0]?.['mode'],
    'accept-edits',
  );
  assert.equal(
    (
      validateCaseInput({
        action: 'step',
        requestId: 'req-step-accept-edits',
        caseId: 'case-1',
        expectedRevision: 1,
        addMembers: [{ id: 'm2', profile: 'worker', mode: 'accept-edits' }],
      })['addMembers'] as Array<Record<string, unknown>>
    )[0]?.['mode'],
    'accept-edits',
  );

  for (const badMemberMode of [
    '', '   ', 'bad mode', 'ok\nctrl', ' auto', 'auto ', '-leading-dash', 'a'.repeat(65), 123, true,
  ]) {
    assert.throws(
      () => validateDispatchInput({ brief: '非法模式', mode: badMemberMode }),
      InvalidParamsError,
    );
    assert.throws(
      () => validateDispatchInput({ workerId: 'wrk-bad-mode', brief: '非法续问模式', mode: badMemberMode }),
      InvalidParamsError,
    );
    assert.throws(
      () => validateSubmitWaitInput({ brief: '非法模式', mode: badMemberMode }),
      InvalidParamsError,
    );
    assert.throws(
      () =>
        validateCaseInput({
          action: 'open',
          requestId: 'req-bad-member-mode',
          brief: '非法成员模式',
          members: [{ id: 'm1', role: 'advisor', profile: 'agy-expert', mode: badMemberMode }],
        }),
      InvalidParamsError,
    );
    assert.throws(
      () =>
        validateCaseInput({
          action: 'step',
          requestId: 'req-bad-step-member-mode',
          caseId: 'case-1',
          expectedRevision: 1,
          addMembers: [{ id: 'm2', profile: 'worker', mode: badMemberMode }],
        }),
      InvalidParamsError,
    );
  }

  // 4. submit_wait 的 step 分支维持封闭键集（拒收 mode）
  assert.throws(
    () =>
      validateSubmitWaitInput({
        action: 'step',
        requestId: 'req-step-mode',
        caseId: 'case-1',
        expectedRevision: 1,
        mode: 'auto',
      }),
    InvalidParamsError,
  );

  // 5. MCP 层直接返 -32602（零 Sidecar 启动）
  const mcp = createMcpServer({ env: createNonWorkerEnv() });
  const respReserved = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 201,
    method: 'tools/call',
    params: {
      name: 'overseer_submit_wait',
      arguments: { brief: 'test', mode: 'any' },
    },
  });
  assert.equal(respReserved?.error?.code, -32602);

  const respMembersTopMode = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 202,
    method: 'tools/call',
    params: {
      name: 'overseer_submit_wait',
      arguments: {
        action: 'open',
        requestId: 'req-mcp-members-mode',
        brief: 'test',
        mode: 'auto',
        members: [{ id: 'm1', profile: 'worker' }],
      },
    },
  });
  assert.equal(respMembersTopMode?.error?.code, -32602);
});

test('wait-projection 增量观测投影与 wait-budget Step 1/2 剥离及 Step 4 保底回执', () => {
  // 1. pending Run 透出 updatedAt 与白名单 liveness
  const pendingRun = projectRunWaitItem({
    ref: 'run-w2-1',
    runId: 'run-w2-1',
    isFinalVerify: false,
    outcome: {
      ok: true,
      data: makeRunSnapshot({
        status: 'running',
        updatedAt: '2026-12-28T00:05:00.000Z',
        liveness: {
          phase: 'streaming',
          lastProgressAt: '2026-12-28T00:04:58.000Z',
          lastKind: 'tool_call',
          remoteState: 'active',
        },
      }),
    },
  });
  assert.equal(pendingRun.state, 'pending');
  assert.equal(pendingRun.updatedAt, '2026-12-28T00:05:00.000Z');
  assert.deepEqual(pendingRun.liveness, {
    phase: 'streaming',
    lastProgressAt: '2026-12-28T00:04:58.000Z',
    lastKind: 'tool_call',
    remoteState: 'active',
  });

  // 2. pending Case 透出精简 activeRuns
  const pendingCase = projectCaseWaitItem({
    caseId: 'case-w2-1',
    targetSegment: 1,
    isFinalVerify: false,
    outcome: {
      ok: true,
      data: makeCaseSnapshot({
        state: 'running',
        activeRuns: [
          {
            runId: 'run-w2-1',
            memberId: 'm1',
            status: 'running',
            activityText: 'search_files',
            updatedAt: '2026-12-28T00:05:00.000Z',
            liveness: { phase: 'streaming', lastKind: 'tool_call' },
          },
        ],
      }),
    },
  });
  assert.equal(pendingCase.state, 'pending');
  assert.equal(pendingCase.activeRunCount, 1);
  assert.equal(pendingCase.activeRuns?.length, 1);
  assert.equal(pendingCase.activeRuns?.[0]?.runId, 'run-w2-1');
  assert.equal(pendingCase.activeRuns?.[0]?.liveness?.phase, 'streaming');

  // 3. settled Run 透出有界 warnings (<=8) 与精简 configDiagnostics（confirmed 省略 allowedValues，unsupported 保留）
  const settledRun = projectRunWaitItem({
    ref: 'run-w2-2',
    runId: 'run-w2-2',
    isFinalVerify: true,
    outcome: {
      ok: true,
      data: makeRunSnapshot({
        runId: 'run-w2-2',
        status: 'completed',
        reason: 'end_turn',
        warnings: Array.from({ length: 12 }, (_, i) => `warn-${i + 1}`),
        configDiagnostics: {
          model: {
            requested: 'gemini-pro',
            observed: 'gemini-pro',
            status: 'confirmed',
            allowedValues: ['gemini-pro', 'gemini-flash'],
          },
          mode: {
            requested: 'bad-mode',
            observed: 'auto',
            status: 'unsupported',
            allowedValues: ['default', 'auto', 'plan'],
          },
        },
      }),
    },
  });
  assert.equal(settledRun.state, 'settled');
  assert.equal(settledRun.warnings?.length, 8);
  assert.equal(settledRun.configDiagnostics?.model?.status, 'confirmed');
  assert.equal(settledRun.configDiagnostics?.model?.allowedValues, undefined);
  assert.equal(settledRun.configDiagnostics?.mode?.status, 'unsupported');
  assert.deepEqual(settledRun.configDiagnostics?.mode?.allowedValues, ['default', 'auto', 'plan']);

  // 4. 错误项严守 11 码契约，不夹带观测字段
  const errItem = projectRunWaitItem({
    ref: 'run-missing',
    runId: 'run-missing',
    isFinalVerify: true,
    outcome: { ok: true, data: null },
  });
  assert.equal(errItem.state, 'error');
  assert.equal(errItem.errorCode, ERROR_CODES.NOT_FOUND);
  assert.equal(errItem.warnings, undefined);
  assert.equal(errItem.configDiagnostics, undefined);

  // 5. wait-budget Step 1/2 剥离全部新增观测字段并守住预算与 Step 4 保底回执
  const heavyOutput: WaitOutput = {
    tool: 'overseer_submit_wait',
    mode: 'any',
    timedOut: true,
    cancelled: false,
    items: [
      {
        ...pendingCase,
        activeRunCount: 3,
        updatedAt: '2026-12-28T00:05:00.000Z',
        liveness: { phase: 'streaming', lastFrameAt: '2026-12-28T00:05:00.000Z' },
        warnings: ['w1', 'w2'],
        configDiagnostics: {
          mode: {
            requested: 'x',
            observed: 'auto',
            status: 'unsupported',
            allowedValues: Array.from({ length: 16 }, (_, i) => `mode-option-${i}-${'z'.repeat(40)}`),
          },
        },
        activeRuns: Array.from({ length: 8 }, (_, i) => ({
          runId: `run-heavy-${i}`,
          memberId: `m${i + 1}`,
          status: 'running',
          activityText: 'step-' + 'a'.repeat(120),
          updatedAt: '2026-12-28T00:05:00.000Z',
          liveness: { phase: 'streaming', lastKind: 'tool_call' },
        })),
      },
    ],
    aliases: [{ requestId: 'req-heavy-1', ref: 'case-w2-1.s1', kind: 'case' }],
    counts: { total: 1, pending: 1, settled: 0, standby: 0, superseded: 0, error: 0 },
    nextWait: {
      mode: 'any',
      timeoutSec: 300,
      targets: [{ kind: 'case', caseId: 'case-w2-1', segment: 1, waitId: 'case-w2-1.s1' }],
    },
    receipt: {
      requestId: 'req-heavy-1',
      caseId: 'case-w2-1',
      requestSegment: 1,
      requestWaitId: 'case-w2-1.s1',
      segment: 1,
      waitId: 'case-w2-1.s1',
      state: 'running',
      revision: 2,
    },
  };

  // 预算迫使触发 Step 1 剥离：应剥离全部新增观测字段，但保留结构化回执与 nextWait
  const step1Res = fitWaitOutputToBudget(heavyOutput, { maxBytes: 1800, rpcId: 1 });
  assert.notEqual(step1Res.isError, true);
  const step1Data = (step1Res.structuredContent as { data: WaitOutput }).data;
  assert.equal(step1Data.truncated, true);
  assert.equal(step1Data.items[0]?.activeRunCount, undefined);
  assert.equal(step1Data.items[0]?.activeRuns, undefined);
  assert.equal(step1Data.items[0]?.liveness, undefined);
  assert.equal(step1Data.items[0]?.updatedAt, undefined);
  assert.equal(step1Data.items[0]?.warnings, undefined);
  assert.equal(step1Data.items[0]?.configDiagnostics, undefined);

  // 预算迫使穿过 Step 1 进入 Step 2：应清空 aliases、删除 advisories/观测字段，但绝不复活剥离字段且保住 revision 与 exit
  const step2HeavyOutput: WaitOutput = {
    ...heavyOutput,
    items: [
      {
        ...heavyOutput.items[0]!,
        state: 'standby',
        revision: 7,
        exit: {
          class: 'needs_ruling',
          reason: 'review_unverified',
          suggestedActions: ['step', 'close'],
        },
      },
    ],
    aliases: Array.from({ length: 12 }, (_, i) => ({
      requestId: `req-heavy-${i}-${'r'.repeat(40)}`,
      ref: `case-w2-1.s${i + 1}`,
      kind: 'case' as const,
    })),
    advisories: Array.from({ length: 6 }, (_, i) => `advisory-${i}-${'a'.repeat(120)}`),
  };
  const step2Res = fitWaitOutputToBudget(step2HeavyOutput, { maxBytes: 1850, rpcId: 3 });
  assert.notEqual(step2Res.isError, true);
  const step2Data = (step2Res.structuredContent as { data: WaitOutput }).data;
  assert.equal(step2Data.truncated, true);
  assert.deepEqual(step2Data.aliases, []);
  assert.equal(step2Data.advisories, undefined);
  assert.equal(step2Data.items[0]?.revision, 7);
  assert.equal(step2Data.items[0]?.exit?.class, 'needs_ruling');
  assert.equal(step2Data.items[0]?.exit?.reason, 'review_unverified');
  assert.equal(step2Data.items[0]?.activeRunCount, undefined);
  assert.equal(step2Data.items[0]?.activeRuns, undefined);
  assert.equal(step2Data.items[0]?.liveness, undefined);
  assert.equal(step2Data.items[0]?.updatedAt, undefined);
  assert.equal(step2Data.items[0]?.warnings, undefined);
  assert.equal(step2Data.items[0]?.configDiagnostics, undefined);

  // 极端小预算触发 Step 4 保底回执：绝不丢弃 submit_wait 已受理事实
  const step4Res = fitWaitOutputToBudget(heavyOutput, {
    maxBytes: 120,
    rpcId: 2,
    submittedRequestId: 'req-heavy-1',
  });
  assert.notEqual(step4Res.isError, true);
  const step4Data = (step4Res.structuredContent as { data: WaitOutput }).data;
  assert.equal(step4Data.truncated, true);
  assert.equal(step4Data.receipt?.requestId, 'req-heavy-1');
  assert.equal(step4Data.receipt?.caseId, 'case-w2-1');
});

test('NOT_FOUND 默认与结构化 MCP 错误 next 映射为 query_status，避免诱导对错 ID 盲重试', () => {
  // 1. 直接函数映射（有无 requestId 均返回 query_status）
  assert.equal(defaultNextActionForError(ERROR_CODES.NOT_FOUND), 'query_status');
  assert.equal(defaultNextActionForError(ERROR_CODES.NOT_FOUND, 'req-nf-1'), 'query_status');

  // 2. MCP 结构化错误输出（默认 hasQueryableRequestId=true 与显式 false 均保持 NOT_FOUND + query_status）
  const wrapped = wrapBusinessError(
    new ContractError(ERROR_CODES.NOT_FOUND, '找不到运行：run-missing', {
      reason: 'run_not_found',
    }),
  );
  assert.equal(wrapped.isError, true);
  assert.equal(wrapped.structuredContent.ok, false);
  assert.deepEqual(wrapped.structuredContent.error, {
    code: ERROR_CODES.NOT_FOUND,
    message: '找不到运行：run-missing',
    next: 'query_status',
    reason: 'run_not_found',
  });

  const wrappedNoReq = wrapBusinessError(
    new ContractError(ERROR_CODES.NOT_FOUND, '找不到运行：run-missing', {
      reason: 'run_not_found',
    }),
    { hasQueryableRequestId: false },
  );
  assert.equal(wrappedNoReq.structuredContent.ok, false);
  assert.equal(wrappedNoReq.structuredContent.error.code, ERROR_CODES.NOT_FOUND);
  assert.equal(wrappedNoReq.structuredContent.error.next, 'query_status');

  // 3. 相邻边界不变：REQUEST_CONFLICT 仍返回 query_request；INTERNAL_ERROR 默认仍返回 retry
  assert.equal(defaultNextActionForError(ERROR_CODES.REQUEST_CONFLICT), 'query_request');
  assert.equal(defaultNextActionForError(ERROR_CODES.INTERNAL_ERROR), 'retry');
});
