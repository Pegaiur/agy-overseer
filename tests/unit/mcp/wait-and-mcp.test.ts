// tests/unit/mcp/wait-and-mcp.test.ts — MCP 外部边界校验、roots/list、防递归、5 态 overseer_wait 与 512 KiB 4 步裁剪单测

import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  parseWaitId,
  type CaseStatusSnapshotPort,
  type RequestSnapshotPort,
  type RunStatusSnapshotPort,
  type WaitOutput,
} from '@ovsr/protocol';
import {
  InvalidParamsError,
  RootsManager,
  createMcpServer,
  fitWaitOutputToBudget,
  runWaitOrchestrator,
  validateCaseInput,
  validateDispatchInput,
  validateQueryInput,
  validateSubmitWaitInput,
  validateWaitInput,
  type WaitQueryBackend,
} from '@ovsr/mcp';
import { createNonWorkerEnv } from '../../support/test-env.ts';

function makeProtoExit(
  reason: string,
  overrides: Partial<NonNullable<CaseStatusSnapshotPort['exit']>> = {},
): NonNullable<CaseStatusSnapshotPort['exit']> {
  return {
    class: 'converged',
    exitClass: 'converged',
    reason,
    anchor: { stage: 'single' },
    segment: 1,
    revision: 2,
    activeRunCount: 0,
    unresolvedRunIds: [],
    suggestedActions: [],
    ...overrides,
  };
}

function makeCaseSnap(overrides: Partial<CaseStatusSnapshotPort> = {}): CaseStatusSnapshotPort {
  return {
    caseId: 'case-1',
    template: 'single',
    projectId: 'proj-1',
    projectRoot: 'C:/repo',
    title: 'test case',
    state: 'running',
    reason: null,
    revision: 1,
    segment: 1,
    remainingRuns: 0,
    currentV: 0,
    currentQ: 0,
    activeRunCount: 1,
    unresolvedRunIds: [],
    exit: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

function makeRunSnap(overrides: Partial<RunStatusSnapshotPort> = {}): RunStatusSnapshotPort {
  return {
    runId: 'run-1',
    caseId: 'case-1',
    segment: 1,
    memberId: 'm1',
    adapter: 'fake',
    purpose: 'consult',
    access: 'read',
    instanceId: 'sc-1',
    status: 'running',
    reason: null,
    sendState: 'bound',
    activityText: null,
    isUnresolvedUnknown: false,
    stopEvidence: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
    releasedAt: null,
    ...overrides,
  };
}

test('waitId 严格校验与外部边界封闭输入 / salon. 前缀 / 防递归拦截', async () => {
  // 1. waitId 严格解析：<caseId>.s<正安全整数> 无前导零 <= 280
  assert.deepEqual(parseWaitId('case-abc.s1'), {
    caseId: 'case-abc',
    segment: 1,
    waitId: 'case-abc.s1',
  });
  assert.equal(parseWaitId('case-abc.s01'), null);
  assert.equal(parseWaitId('case-abc.s0'), null);
  assert.equal(parseWaitId('case-abc.s-1'), null);
  assert.equal(parseWaitId(`${'a'.repeat(278)}.s1`), null);

  assert.throws(
    () =>
      validateWaitInput({
        targets: [{ kind: 'case', caseId: 'c1', segment: 2, waitId: 'c1.s1' }],
      }),
    InvalidParamsError,
  );
  assert.throws(
    () =>
      validateWaitInput({
        targets: [{ kind: 'run', runId: 'r1', extra: 1 }],
      }),
    InvalidParamsError,
  );

  // 2. 封闭输入拒未知字段 + 外部写 requestId 禁 salon. 前缀（忽略大小写）
  assert.throws(
    () => validateDispatchInput({ brief: 'hi', unknownField: true }),
    InvalidParamsError,
  );
  assert.throws(
    () => validateDispatchInput({ brief: 'hi', requestId: 'salon.auto-1' }),
    InvalidParamsError,
  );
  assert.throws(
    () => validateDispatchInput({ brief: 'hi', requestId: 'SALON.Auto-2' }),
    InvalidParamsError,
  );

  // 3. AGY_OVERSEER_WORKER_ROLE 防递归：非空拦截 -32001/UNSUPPORTED，空串与纯空白放行
  const blockedServer = createMcpServer({
    env: createNonWorkerEnv({ AGY_OVERSEER_WORKER_ROLE: 'implementer' }),
  });
  const blockedResp = await blockedServer.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'overseer_open_board', arguments: {} },
  });
  assert.equal(blockedResp?.error?.code, -32001);
  assert.equal((blockedResp?.error?.data as { code?: string })?.code, ERROR_CODES.UNSUPPORTED);

  for (const allowedVal of ['', '   \t\n  ']) {
    const allowedServer = createMcpServer({
      env: createNonWorkerEnv({ AGY_OVERSEER_WORKER_ROLE: allowedVal }),
    });
    const resp = await allowedServer.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'overseer_open_board', arguments: { unexpected: true } },
    });
    assert.equal(resp?.error?.code, -32602, '空串/空白 Worker 角色必须放行至工具参数校验而非 -32001 防递归拦截');
  }
});

test('双向 roots/list：500ms 超时、同代单飞、listChanged 缓存与失效、唯一去重本地根判定', async () => {
  const dirA = path.resolve('C:/work/sample-repo');
  const dirB = path.resolve('C:/work');
  let sendCount = 0;
  let rootsToReturn: Array<{ uri: string }> = [
    { uri: pathToFileURL(dirA).href },
    { uri: pathToFileURL(dirA).href }, // 重复根应去重为唯一根
  ];

  const mgr = new RootsManager({
    timeoutMs: 80,
    sendRequest: async () => {
      sendCount += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { roots: rootsToReturn };
    },
  });

  // 未声明能力 -> WORKSPACE_REQUIRED
  await assert.rejects(
    () => mgr.resolveUniqueRoot(),
    (err: unknown) => (err as { code?: string }).code === ERROR_CODES.WORKSPACE_REQUIRED,
  );

  // 声明 listChanged: true -> 同代并发单飞 + 命中缓存
  mgr.setCapabilities({ supported: true, listChanged: true });
  const [r1, r2] = await Promise.all([mgr.resolveUniqueRoot(), mgr.resolveUniqueRoot()]);
  assert.equal(r1, r2);
  assert.equal(sendCount, 1, '同代并发应共享单飞请求');

  const r3 = await mgr.resolveUniqueRoot();
  assert.equal(r3, r1);
  assert.equal(sendCount, 1, 'listChanged: true 时应命中缓存');

  // 收到 list_changed 通知后失效并重查；返回多根 -> WORKSPACE_AMBIGUOUS
  rootsToReturn = [{ uri: pathToFileURL(dirA).href }, { uri: pathToFileURL(dirB).href }];
  mgr.invalidate();
  await assert.rejects(
    () => mgr.resolveUniqueRoot(),
    (err: unknown) => (err as { code?: string }).code === ERROR_CODES.WORKSPACE_AMBIGUOUS,
  );
  assert.equal(sendCount, 2);

  // listChanged: false -> 不缓存
  rootsToReturn = [{ uri: pathToFileURL(dirA).href }];
  mgr.setCapabilities({ supported: true, listChanged: false });
  await mgr.resolveUniqueRoot();
  await mgr.resolveUniqueRoot();
  assert.equal(sendCount, 4, 'listChanged: false 时每次应重新发起 roots/list');

  // 超时 -> 回退 WORKSPACE_REQUIRED
  const timeoutMgr = new RootsManager({
    timeoutMs: 20,
    sendRequest: () => new Promise((_res, rej) => setTimeout(() => rej(new Error('timeout')), 10)),
  });
  timeoutMgr.setCapabilities({ supported: true, listChanged: false });
  await assert.rejects(
    () => timeoutMgr.resolveUniqueRoot(),
    (err: unknown) => (err as { code?: string }).code === ERROR_CODES.WORKSPACE_REQUIRED,
  );
});

test('overseer_wait 精确 5 态（含 unknown->settled、fault->awaiting_human、superseded 不借新段 exit、未来段锁存 error 与隐式锁段）', async () => {
  const runs = new Map<string, RunStatusSnapshotPort>([
    ['run-unknown', makeRunSnap({ runId: 'run-unknown', status: 'unknown', reason: 'handle_lost', isUnresolvedUnknown: true })],
    ['run-pending', makeRunSnap({ runId: 'run-pending', status: 'running' })],
  ]);

  let caseFutureSeg = 1;
  let failOnFinalVerify = false;
  const cases = new Map<string, CaseStatusSnapshotPort>([
    [
      'case-fault',
      makeCaseSnap({
        caseId: 'case-fault',
        state: 'waiting',
        segment: 1,
        reason: 'run_unknown',
        unresolvedRunIds: ['run-unknown', 'run-unknown'],
        // 模拟同 ipcMajor 旧 Sidecar（仅含旧 exitClass、缺 anchor、含 query_detail/retry）
        exit: {
          exitClass: 'fault',
          reason: 'run_unknown',
          suggestedActions: ['query_detail', 'release', 'retry'],
          unresolvedRunIds: ['run-unknown'],
        } as unknown as CaseStatusSnapshotPort['exit'],
      }),
    ],
    [
      'case-superseded',
      makeCaseSnap({
        caseId: 'case-superseded',
        state: 'closed',
        segment: 2,
        exit: makeProtoExit('new_seg_exit_must_not_leak', { segment: 2, anchor: { stage: 'single', sourceRunId: 'run-s2' } }),
      }),
    ],
    [
      'case-closed',
      makeCaseSnap({
        caseId: 'case-closed',
        state: 'closed',
        segment: 1,
        exit: makeProtoExit('single_completed', { anchor: { stage: 'single', sourceRunId: 'run-closed', deliveryPostId: 9 } }),
      }),
    ],
    [
      'case-closed-unresolved',
      makeCaseSnap({
        caseId: 'case-closed-unresolved',
        state: 'closed',
        segment: 1,
        unresolvedRunIds: ['run-ghost'],
        exit: makeProtoExit('manual_close', { class: 'interrupted', exitClass: 'interrupted', unresolvedRunIds: ['run-ghost'], suggestedActions: ['release'] }),
      }),
    ],
  ]);

  const requests = new Map<string, RequestSnapshotPort>([
    [
      'req-both',
      {
        requestId: 'req-both',
        postId: 1,
        caseId: 'case-fault',
        segment: 1,
        action: 'start',
        pending: false,
        payload: {},
        receipt: { runId: 'run-unknown', caseId: 'case-fault', segment: 1 },
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  ]);

  let implicitLockCalls = 0;
  const backend: WaitQueryBackend = {
    async queryRequest(requestId) {
      return requests.get(requestId) ?? null;
    },
    async queryRunStatus(runId) {
      if (failOnFinalVerify) throw new Error('final verify boom');
      return runs.get(runId) ?? null;
    },
    async queryCaseStatus(caseId) {
      if (caseId === 'case-future') {
        const seg = caseFutureSeg;
        caseFutureSeg = 3; // 即使后续段号涨到 3，也不得解除首次 curSeg < targetSeg 的永久 error 锁存
        return makeCaseSnap({ caseId: 'case-future', state: 'closed', segment: seg });
      }
      if (caseId === 'case-missing-lock') {
        implicitLockCalls += 1;
        // 入口锁段返回 null，即使后续出现也不得在终核重绑
        return implicitLockCalls === 1 ? null : makeCaseSnap({ caseId: 'case-missing-lock', state: 'closed', segment: 1 });
      }
      return cases.get(caseId) ?? null;
    },
  };

  const out = await runWaitOrchestrator(
    {
      mode: 'any',
      timeoutSec: 1,
      requestIds: ['req-both'],
      targets: [
        { kind: 'run', runId: 'run-pending' },
        { kind: 'case', caseId: 'case-fault', waitId: 'case-fault.s1' },
        { kind: 'case', caseId: 'case-superseded', segment: 1 },
        { kind: 'case', caseId: 'case-future', segment: 3 },
        { kind: 'case', caseId: 'case-missing-lock' },
        { kind: 'case', caseId: 'case-closed' },
        { kind: 'case', caseId: 'case-closed-unresolved' },
      ],
    },
    { backend, pollFallbackMs: 20 },
  );

  assert.equal(out.tool, 'overseer_wait');
  assert.equal(out.timedOut, false);
  assert.equal(out.cancelled, false);
  // requestIds 同时含 runId/caseId 时优先解析为 Run
  assert.deepEqual(out.aliases, [{ requestId: 'req-both', ref: 'run-unknown', kind: 'run' }]);

  const byRef = new Map(out.items.map((item) => [item.ref, item]));
  // unknown -> settled 且带 unresolvedRunIds
  assert.equal(byRef.get('run-unknown')?.state, 'settled');
  assert.deepEqual(byRef.get('run-unknown')?.unresolvedRunIds, ['run-unknown']);
  // pending Run -> pending 且进入 nextWait
  assert.equal(byRef.get('run-pending')?.state, 'pending');
  assert.deepEqual(out.nextWait, { targets: [{ kind: 'run', runId: 'run-pending' }], mode: 'any', timeoutSec: 1 });
  // fault waiting Case -> awaiting_human，旧 Sidecar 缺 anchor 回退 waitId、剔 query_detail 且 retry -> resume
  const faultItem = byRef.get('case-fault.s1')!;
  assert.equal(faultItem.state, 'awaiting_human');
  assert.equal(faultItem.exit?.class, 'fault');
  assert.equal(faultItem.exit?.anchor, 'case-fault.s1');
  assert.deepEqual(faultItem.exit?.suggestedActions, ['release', 'resume']);
  assert.deepEqual(faultItem.unresolvedRunIds, ['run-unknown']);
  // curSeg > targetSeg -> superseded，保留目标 waitId，绝不借用新段 exit
  const supItem = byRef.get('case-superseded.s1')!;
  assert.equal(supItem.state, 'superseded');
  assert.equal(supItem.waitId, 'case-superseded.s1');
  assert.equal(supItem.exit, undefined, 'superseded 严禁借用新段 exit');
  // curSeg < targetSeg -> 永久锁存 error
  assert.equal(byRef.get('case-future.s3')?.state, 'error');
  assert.equal(byRef.get('case-future.s3')?.reason, 'future_segment');
  // mode=any 亦先完成全部隐式锁段，失败永久 error 不在终核重绑
  assert.equal(byRef.get('case-missing-lock')?.state, 'error');
  assert.equal(implicitLockCalls, 1, '锁段失败绝不得在终核阶段重查重绑');
  // 同段 closed Case -> settled 且附新路径结构化 anchor，空 suggestedActions 省略键
  const closedItem = byRef.get('case-closed.s1')!;
  assert.equal(closedItem.state, 'settled');
  assert.equal(closedItem.exit?.class, 'converged');
  assert.deepEqual(closedItem.exit?.anchor, {
    stage: 'single',
    sourceRunId: 'run-closed',
    deliveryPostId: 9,
  });
  assert.equal('suggestedActions' in (closedItem.exit ?? {}), false, '闭案空动作必须省略 suggestedActions 键');
  // 同段带 unresolvedRunIds 的 closed Case -> 仅保留 ['release']
  const closedUnresolvedItem = byRef.get('case-closed-unresolved.s1')!;
  assert.equal(closedUnresolvedItem.state, 'settled');
  assert.deepEqual(closedUnresolvedItem.unresolvedRunIds, ['run-ghost']);
  assert.deepEqual(closedUnresolvedItem.exit?.suggestedActions, ['release']);

  // 终核重查绕过缓存：若终核阶段后端报错，不得拿旧缓存伪造终态
  let callIdx = 0;
  const verifyFailBackend: WaitQueryBackend = {
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      callIdx += 1;
      if (callIdx === 1) return makeRunSnap({ runId: 'r-x', status: 'completed' });
      throw new Error('backend unavailable on final verify');
    },
    async queryCaseStatus() {
      return null;
    },
  };
  const verifyOut = await runWaitOrchestrator(
    { targets: [{ kind: 'run', runId: 'r-x' }], mode: 'all', timeoutSec: 1 },
    { backend: verifyFailBackend, pollFallbackMs: 10 },
  );
  assert.equal(callIdx, 2, '满足后必须绕过缓存重新终核');
  assert.equal(verifyOut.items[0]?.state, 'error');
});

test('overseer_wait 512 KiB 4 步精确 UTF-8 JSON-RPC 字节预算裁剪', () => {
  const measureRpc = (res: unknown, id = 7) =>
    Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result: res }), 'utf8');

  const bigOutput: WaitOutput = {
    tool: 'overseer_wait',
    mode: 'all',
    timedOut: false,
    cancelled: false,
    aliases: Array.from({ length: 10 }, (_, i) => ({
      requestId: `req-${i}-${'a'.repeat(40)}`,
      ref: `case-${i}.s1`,
      kind: 'case' as const,
    })),
    counts: { total: 4, pending: 0, settled: 0, awaiting_human: 4, superseded: 0, error: 0 },
    nextWait: null,
    items: Array.from({ length: 4 }, (_, i) => ({
      ref: `case-${i}.s1`,
      kind: 'case' as const,
      state: 'awaiting_human' as const,
      caseId: `case-${i}`,
      segment: 1,
      waitId: `case-${i}.s1`,
      status: 'waiting',
      reason: `reason-${'r'.repeat(200)}`,
      summary: `summary-${'s'.repeat(300)}`,
      exit: {
        class: 'fault' as const,
        reason: 'run_unknown',
        anchor: `case-${i}.s1`,
        suggestedActions: ['release', 'resume', 'close'] as const,
      },
      unresolvedRunIds: [`run-u-${i}`],
    })),
  };

  // 0. 宽松预算 -> 原样返回且无 truncated
  const fullRes = fitWaitOutputToBudget(bigOutput, { maxBytes: 512 * 1024, rpcId: 7 });
  assert.equal(fullRes.isError, undefined);
  assert.equal((fullRes.structuredContent as { data: WaitOutput }).data.truncated, undefined);

  // 1. Step 1 命中：压缩 summary/reason，保留 aliases / exit / unresolvedRunIds
  const fullBytes = measureRpc(fullRes, 7);
  const step1Budget = Math.floor(fullBytes * 0.65);
  const step1Res = fitWaitOutputToBudget(bigOutput, { maxBytes: step1Budget, rpcId: 7 });
  assert.equal(step1Res.isError, undefined);
  assert.ok(measureRpc(step1Res, 7) <= step1Budget);
  const step1Data = (step1Res.structuredContent as { data: WaitOutput }).data;
  assert.equal(step1Data.truncated, true);
  assert.ok(step1Data.aliases.length > 0, 'Step 1 保留 aliases');
  assert.ok(step1Data.items[0]?.exit, 'Step 1 保留 exit');
  assert.deepEqual(step1Data.items[0]?.unresolvedRunIds, ['run-u-0']);

  // 2a/2b/2c. Step 2 命中：aliases=[]、删 summary/reason，逐级裁剪 exit / unresolvedRunIds
  const step2aBudget = 3200;
  const step2aRes = fitWaitOutputToBudget(bigOutput, { maxBytes: step2aBudget, rpcId: 7 });
  assert.equal(step2aRes.isError, undefined);
  assert.ok(measureRpc(step2aRes, 7) <= step2aBudget);
  const step2aData = (step2aRes.structuredContent as { data: WaitOutput }).data;
  assert.equal(step2aData.truncated, true);
  assert.deepEqual(step2aData.aliases, []);
  assert.equal(step2aData.items[0]?.summary, undefined);
  assert.ok(step2aData.items[0]?.exit, 'Step 2a 保留 exit');

  const step2cBudget = 1600;
  const step2cRes = fitWaitOutputToBudget(bigOutput, { maxBytes: step2cBudget, rpcId: 7 });
  assert.equal(step2cRes.isError, undefined);
  assert.ok(measureRpc(step2cRes, 7) <= step2cBudget);
  const step2cData = (step2cRes.structuredContent as { data: WaitOutput }).data;
  assert.equal(step2cData.truncated, true);
  assert.equal(step2cData.items[0]?.exit, undefined);
  assert.equal(step2cData.items[0]?.unresolvedRunIds, undefined);

  // 3. Step 3 命中：每项仅留 { ref, kind, state }
  const step3Budget = 1250;
  const step3Res = fitWaitOutputToBudget(bigOutput, { maxBytes: step3Budget, rpcId: 7 });
  assert.equal(step3Res.isError, undefined);
  assert.ok(measureRpc(step3Res, 7) <= step3Budget);
  const step3Data = (step3Res.structuredContent as { data: WaitOutput }).data;
  assert.equal(step3Data.truncated, true);
  assert.deepEqual(Object.keys(step3Data.items[0]!).sort(), ['kind', 'ref', 'state']);

  // 4. Step 4 命中：极端小预算返回 TOO_LARGE, next: 'refresh'
  const step4Res = fitWaitOutputToBudget(bigOutput, { maxBytes: 120, rpcId: 7 });
  assert.equal(step4Res.isError, true);
  const errBranch = (step4Res.structuredContent as { ok: false; error: { code: string; next: string } }).error;
  assert.equal(errBranch.code, ERROR_CODES.TOO_LARGE);
  assert.equal(errBranch.next, 'refresh');
});

test('MCP 边界必填参 -32602、wait 截止线强制终核防旧缓存伪造、64->32 二次去重与公开错误码映射', async () => {
  // 1. 按 action / view 缺失目标必填字段必须在本地边界直接抛 InvalidParamsError (-32602)
  assert.throws(() => validateCaseInput({ action: 'pause' }), InvalidParamsError);
  assert.throws(() => validateCaseInput({ action: 'close' }), InvalidParamsError);
  assert.throws(() => validateCaseInput({ action: 'release' }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'request' }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'status' }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'detail' }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'case_status' }), InvalidParamsError);
  assert.throws(() => validateQueryInput({ view: 'case_detail' }), InvalidParamsError);

  const server = createMcpServer({ env: createNonWorkerEnv() });
  const missingResp = await server.handleMessage({
    jsonrpc: '2.0',
    id: 50,
    method: 'tools/call',
    params: { name: 'overseer_query', arguments: { view: 'status' } },
  });
  assert.equal(missingResp?.error?.code, -32602);

  // 2. 注入单调时钟：timeoutSec=1、首查耗时 32s（超过 finalVerifyDeadline=31s）绝不能用首查缓存伪造 settled
  let clock = 0;
  let pollCount = 0;
  const slowBackend: WaitQueryBackend = {
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      pollCount += 1;
      clock += 32_000;
      return makeRunSnap({ runId: 'run-slow', status: 'completed' });
    },
    async queryCaseStatus() {
      return null;
    },
  };
  const timeoutOut = await runWaitOrchestrator(
    { targets: [{ kind: 'run', runId: 'run-slow' }], mode: 'all', timeoutSec: 1 },
    { backend: slowBackend, nowMs: () => clock },
  );
  assert.equal(pollCount, 1);
  assert.equal(timeoutOut.items[0]?.state, 'error', '超越 finalVerifyDeadline 必须显式落 error，禁止沿用旧缓存伪造终态');
  assert.equal(timeoutOut.items[0]?.reason, 'final_verify_timeout');
  assert.equal(timeoutOut.items[0]?.errorCode, ERROR_CODES.INTERNAL_ERROR);

  // 3. 32 个 Case 各传隐式目标 + 同段显式目标（原始 64、二次去重后精确 32）必须放行
  const targets64: Array<{ kind: 'case'; caseId: string; segment?: number }> = [];
  for (let i = 0; i < 32; i += 1) {
    targets64.push({ kind: 'case', caseId: `c-${i}` });
    targets64.push({ kind: 'case', caseId: `c-${i}`, segment: 1 });
  }
  const dedupBackend: WaitQueryBackend = {
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      return null;
    },
    async queryCaseStatus(caseId) {
      return makeCaseSnap({ caseId, state: 'closed', segment: 1, exit: makeProtoExit('single_completed') });
    },
  };
  const dedupOut = await runWaitOrchestrator(
    { targets: targets64, mode: 'all', timeoutSec: 1 },
    { backend: dedupBackend },
  );
  assert.equal(dedupOut.items.length, 32, '原始 64 条经锁段二次去重为 32 条后必须放行');
  assert.equal(dedupOut.items.every((item) => item.state === 'settled'), true);

  // 4. 内部错误码（如 SIDECAR_UNAVAILABLE）写入 WaitItem.errorCode 时必须映射为公开错误码
  const errMapBackend: WaitQueryBackend = {
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      throw new ContractError(ERROR_CODES.SIDECAR_UNAVAILABLE, 'offline');
    },
    async queryCaseStatus() {
      return null;
    },
  };
  const errMapOut = await runWaitOrchestrator(
    { targets: [{ kind: 'run', runId: 'r-offline' }], mode: 'all', timeoutSec: 1 },
    { backend: errMapBackend },
  );
  assert.equal(errMapOut.items[0]?.state, 'error');
  assert.equal(
    errMapOut.items[0]?.errorCode,
    ERROR_CODES.SIDECAR_OFFLINE,
    '内部 SIDECAR_UNAVAILABLE 必须映射为公开 SIDECAR_OFFLINE',
  );

  // 5. 隐式锁段时已观察到 curSeg=1 < targetSeg=2：即使后续轮询推进到 segment=2，显式未来段仍须永久锁存 error
  let segNow = 1;
  const futureLatchBackend: WaitQueryBackend = {
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      return null;
    },
    async queryCaseStatus() {
      const current = segNow;
      segNow = 2;
      return makeCaseSnap({
        caseId: 'c-future-mix',
        state: current === 1 ? 'running' : 'closed',
        segment: current,
        exit: current === 2 ? makeProtoExit('single_completed', { segment: 2 }) : null,
      });
    },
  };
  const futureMixOut = await runWaitOrchestrator(
    {
      mode: 'any',
      timeoutSec: 1,
      targets: [
        { kind: 'case', caseId: 'c-future-mix' },
        { kind: 'case', caseId: 'c-future-mix', segment: 2 },
      ],
    },
    { backend: futureLatchBackend },
  );
  const s2Item = futureMixOut.items.find((item) => item.ref === 'c-future-mix.s2');
  assert.equal(s2Item?.state, 'error', '入口锁段已观察到 curSeg < targetSeg 时必须永久锁存未来段错误');
  assert.equal(s2Item?.reason, 'future_segment');

  // 6. 终核返回时刻复核单调截止线：首查 0ms 完成，终核回调返回时时钟推进至 32s (> 31s) 必须落 error 不采纳超期结果
  let verifyClock = 0;
  let verifyCalls = 0;
  const lateVerifyBackend: WaitQueryBackend = {
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      verifyCalls += 1;
      if (verifyCalls === 2) {
        verifyClock = 32_000;
      }
      return makeRunSnap({ runId: 'r-late-verify', status: 'completed' });
    },
    async queryCaseStatus() {
      return null;
    },
  };
  const lateVerifyOut = await runWaitOrchestrator(
    { targets: [{ kind: 'run', runId: 'r-late-verify' }], mode: 'all', timeoutSec: 1 },
    { backend: lateVerifyBackend, nowMs: () => verifyClock },
  );
  assert.equal(verifyCalls, 2);
  assert.equal(lateVerifyOut.items[0]?.state, 'error', '终核返回已超 finalVerifyDeadline 时必须拒收并落 error');
  assert.equal(lateVerifyOut.items[0]?.reason, 'final_verify_timeout');
});

test('缺陷 6 回归：overseer_wait 首查临时离线、终核重连恢复 running 后继续等待并在截止线前返回 settled', async () => {
  let queryCalls = 0;
  const recoveringBackend: WaitQueryBackend = {
    async queryRequest() {
      return null;
    },
    async queryRunStatus(runId) {
      queryCalls += 1;
      if (queryCalls === 1) {
        // 第 1 次（首查）：临时离线报错
        throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'transient reconnect');
      }
      if (queryCalls === 2) {
        // 第 2 次（首次终核）：重连恢复，目标仍在 running（pending）
        return makeRunSnap({ runId, status: 'running' });
      }
      // 第 3 次及最终权威终核：自然完成
      return makeRunSnap({ runId, status: 'completed' });
    },
    async queryCaseStatus() {
      return null;
    },
  };

  const startedAt = Date.now();
  const out = await runWaitOrchestrator(
    { targets: [{ kind: 'run', runId: 'r-recover' }], mode: 'all', timeoutSec: 5 },
    { backend: recoveringBackend, pollFallbackMs: 20 },
  );
  const elapsed = Date.now() - startedAt;

  assert.equal(out.timedOut, false, '终核恢复为 pending 且仍在等待预算内时绝不可提前返回 timedOut: true');
  assert.equal(out.items[0]?.state, 'settled');
  assert.equal(out.items[0]?.status, 'completed');
  assert.equal(out.nextWait, null);
  assert.ok(queryCalls >= 4, `期望经历首查离线 -> 终核恢复 pending -> 续等完成 -> 权威终核，实测 ${queryCalls} 次`);
  assert.ok(elapsed < 2_000, `应在截止线前迅速收敛，实测 ${elapsed}ms`);
});

test('MCP 写边界 conversationId 统一封口（dispatch / case(start) / submit_wait 拒收非法值，query 筛选放行历史超长串）', () => {
  const valid256 = 'a'.repeat(256);
  const validEmoji129 = '🚀'.repeat(129);
  const validEmoji256 = '🚀'.repeat(256);
  const over257 = 'a'.repeat(257);
  const invalidValues: unknown[] = ['', '   ', over257, '🚀'.repeat(257), 'bad id', '\tconv', 'bad\nid', 'bad\x00id', 123];

  // 合法边界（含首尾空白、256 ASCII 与多字节代理对码点）在三类写入口全部放行
  assert.doesNotThrow(() =>
    validateDispatchInput({ brief: 'ok', requestId: 'req-conv-d1', conversationId: `  ${valid256}  ` }),
  );
  assert.doesNotThrow(() =>
    validateDispatchInput({ brief: 'ok', requestId: 'req-conv-d2', conversationId: validEmoji129 }),
  );
  assert.doesNotThrow(() =>
    validateCaseInput({ action: 'start', brief: 'ok', requestId: 'req-conv-c1', conversationId: `  ${validEmoji256}  ` }),
  );
  assert.doesNotThrow(() =>
    validateSubmitWaitInput({ brief: 'ok', requestId: 'req-conv-sw1', conversationId: validEmoji129 }),
  );
  assert.doesNotThrow(() =>
    validateSubmitWaitInput({
      action: 'start',
      brief: 'ok',
      requestId: 'req-conv-sw2',
      conversationId: valid256,
    }),
  );

  // 非法值在三类写入口一律抛 InvalidParamsError(-32602, reason=invalid_conversation_id)
  const isInvalidConvErr = (err: unknown): boolean =>
    err instanceof InvalidParamsError &&
    err.code === -32602 &&
    err.details?.['reason'] === 'invalid_conversation_id';

  for (const bad of invalidValues) {
    assert.throws(
      () => validateDispatchInput({ brief: 'ok', requestId: 'req-bad-d', conversationId: bad }),
      isInvalidConvErr,
    );
    assert.throws(
      () => validateCaseInput({ action: 'start', brief: 'ok', requestId: 'req-bad-c', conversationId: bad }),
      isInvalidConvErr,
    );
    assert.throws(
      () => validateSubmitWaitInput({ brief: 'ok', requestId: 'req-bad-swd', conversationId: bad }),
      isInvalidConvErr,
    );
    assert.throws(
      () =>
        validateSubmitWaitInput({
          action: 'start',
          brief: 'ok',
          requestId: 'req-bad-swc',
          conversationId: bad,
        }),
      isInvalidConvErr,
    );
  }

  // query(list / case_list) 筛选入参放行历史超长 conversationId
  const longLegacy = 'legacy-'.repeat(120);
  assert.doesNotThrow(() => validateQueryInput({ view: 'list', conversationId: longLegacy }));
  assert.doesNotThrow(() => validateQueryInput({ view: 'case_list', conversationId: longLegacy }));
});

test('B5-2：pause/close/release 可选说明字段放行空串与纯空白串，仍拒收非字符串及 release.workspaceId 空串', () => {
  const basePause = { action: 'pause', requestId: 'req-b52-p', caseId: 'c1', expectedRevision: 1 };
  const baseClose = { action: 'close', requestId: 'req-b52-c', caseId: 'c1', expectedRevision: 1 };
  const baseRelease = { action: 'release', requestId: 'req-b52-r', caseId: 'c1', runId: 'r1', expectedRevision: 1 };

  for (const empty of ['', '   \t']) {
    assert.doesNotThrow(() => validateCaseInput({ ...basePause, reason: empty }));
    assert.doesNotThrow(() => validateCaseInput({ ...baseClose, reason: empty, summary: empty }));
    assert.doesNotThrow(() => validateCaseInput({ ...baseRelease, reason: empty, note: empty }));
    // start / resume 严禁放宽 reason 校验
    assert.throws(
      () => validateCaseInput({ action: 'start', requestId: 'req-b52-s', brief: 'hi', reason: empty }),
      InvalidParamsError,
    );
    assert.throws(
      () => validateCaseInput({ action: 'resume', requestId: 'req-b52-rm', caseId: 'c1', expectedRevision: 1, reason: empty }),
      InvalidParamsError,
    );
    // 硬红线：release.workspaceId 严格保持非空校验
    assert.throws(
      () => validateCaseInput({ ...baseRelease, workspaceId: empty }),
      InvalidParamsError,
    );
  }

  for (const bad of [123, null, [], {}, true]) {
    assert.throws(() => validateCaseInput({ ...basePause, reason: bad }), InvalidParamsError);
    assert.throws(() => validateCaseInput({ ...baseClose, reason: bad }), InvalidParamsError);
    assert.throws(() => validateCaseInput({ ...baseClose, summary: bad }), InvalidParamsError);
    assert.throws(() => validateCaseInput({ ...baseRelease, reason: bad }), InvalidParamsError);
    assert.throws(() => validateCaseInput({ ...baseRelease, note: bad }), InvalidParamsError);
  }
});
