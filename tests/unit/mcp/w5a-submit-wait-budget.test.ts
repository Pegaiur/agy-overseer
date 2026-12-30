// tests/unit/mcp/w5a-submit-wait-budget.test.ts — Wave 5A submit_wait 校验零 IPC、512 KiB Step 4 保底回执、14 字段错误透传与旧段防串台单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  type CaseStatusSnapshotPort,
  type RequestSnapshotPort,
  type RunStatusSnapshotPort,
  type WaitOutput,
} from '@ovsr/protocol';
import { buildCanonicalToolDefinitions } from '@ovsr/protocol/tools';
import {
  InvalidParamsError,
  RootsManager,
  SubmitWaitCancelledError,
  buildMcpSuccessResult,
  createMcpServer,
  enforceNormalRpcBudget,
  fitWaitOutputToBudget,
  measureRpcBytes,
  runSubmitWaitOrchestrator,
  validateSubmitWaitInput,
  wrapBusinessError,
  type SubmitWaitBackend,
} from '@ovsr/mcp';
import { createNonWorkerEnv } from '../../support/test-env.ts';

function makeCaseSnap(overrides: Partial<CaseStatusSnapshotPort> = {}): CaseStatusSnapshotPort {
  return {
    caseId: 'case-sw-1',
    template: 'consult',
    projectId: 'proj-1',
    projectRoot: 'C:/repo',
    title: 'submit wait case',
    state: 'running',
    reason: null,
    revision: 1,
    segment: 1,
    remainingRuns: 1,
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
    runId: 'run-sw-1',
    caseId: 'case-sw-1',
    segment: 1,
    memberId: 'm1',
    adapter: 'fake',
    purpose: 'consult',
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
    updatedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:05.000Z',
    releasedAt: null,
    ...overrides,
  };
}

test('overseer_submit_wait 参数校验失败严格零 IPC（拒绝 pause/close/release、自定义 mode、外层包装与非法 timeoutSec）', async () => {
  let writeCalls = 0;
  let queryCalls = 0;
  const zeroIpcBackend: SubmitWaitBackend = {
    async submitWrite() {
      writeCalls += 1;
      return {};
    },
    async queryRequest() {
      queryCalls += 1;
      return null;
    },
    async queryRunStatus() {
      queryCalls += 1;
      return null;
    },
    async queryCaseStatus() {
      queryCalls += 1;
      return null;
    },
  };

  const invalidPayloads: unknown[] = [
    { action: 'start', requestId: 'r0', brief: 'old' },
    { action: 'pause', requestId: 'r1', caseId: 'c1', expectedRevision: 1 },
    { action: 'resume', requestId: 'r1b', caseId: 'c1', expectedRevision: 1 },
    { action: 'close', requestId: 'r2', caseId: 'c1', expectedRevision: 1 },
    { action: 'release', requestId: 'r3', runId: 'run-1' },
    { action: 'retire', requestId: 'r4', workerId: 'wrk-1' },
    { brief: 'hello', mode: 'all' },
    { brief: 'hello', mode: 'any' },
    { dispatch: { brief: 'hello' }, timeoutSec: 30 },
    { brief: 'hello', timeoutSec: 0 },
    { brief: 'hello', timeoutSec: 601 },
    { brief: 'hello', timeoutSec: 12.5 },
    { brief: 'hello', requestId: 'salon.auto-99' },
    { brief: 'hello', unknownExtra: true },
  ];

  for (const payload of invalidPayloads) {
    await assert.rejects(
      () => runSubmitWaitOrchestrator(payload, { backend: zeroIpcBackend }),
      InvalidParamsError,
      `非法入参必须抛 InvalidParamsError：${JSON.stringify(payload)}`,
    );
  }
  assert.equal(writeCalls, 0, '校验失败严禁触发任何写 IPC');
  assert.equal(queryCalls, 0, '校验失败严禁触发任何读 IPC');

  // 合法 dispatch 新建 / workerId 续问 / case.open / case.step 解析
  const vDisp = validateSubmitWaitInput({
    brief: 'check code',
    projectPath: 'C:/repo',
    timeoutSec: 45,
  });
  assert.equal(vDisp.op, 'dispatch');
  assert.equal(vDisp.timeoutSec, 45);
  assert.equal(vDisp.needsWorkspaceRoot, false);
  assert.ok(vDisp.requestId.startsWith('req-'));

  const vCont = validateSubmitWaitInput({
    workerId: 'wrk-00000000-0000-0000-0000-000000000001',
    brief: 'follow up',
    timeoutSec: 30,
  });
  assert.equal(vCont.op, 'dispatch');
  assert.equal(vCont.needsWorkspaceRoot, false);

  const vOpen = validateSubmitWaitInput({
    action: 'open',
    requestId: 'req-case-open-1',
    brief: 'ask advisor',
    members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
  });
  assert.equal(vOpen.op, 'case');
  assert.equal(vOpen.timeoutSec, 300);
  assert.equal(vOpen.needsWorkspaceRoot, true);

  const vStep = validateSubmitWaitInput({
    action: 'step',
    requestId: 'req-case-step-1',
    caseId: 'case-1',
    expectedRevision: 2,
    timeoutSec: 120,
  });
  assert.equal(vStep.op, 'case');
  assert.equal(vStep.timeoutSec, 120);
  assert.equal(vStep.needsWorkspaceRoot, false);

  // 通过 MCP Server 入口验证 -32602 零 Sidecar 拉起
  const mcp = createMcpServer({ env: createNonWorkerEnv() });
  const badResp = await mcp.handleMessage({
    jsonrpc: '2.0',
    id: 101,
    method: 'tools/call',
    params: {
      name: 'overseer_submit_wait',
      arguments: { action: 'close', requestId: 'r-close', caseId: 'c-1', expectedRevision: 1 },
    },
  });
  assert.equal(badResp?.error?.code, -32602);
});

test('512 KiB 4 步裁剪 + Step 4 submit_wait 三级保底回执（最小回执 / 必要回执 / 无回执仅 requestId，且全超限仍返最后候选）', () => {
  const fullSubmitOutput: WaitOutput = {
    tool: 'overseer_submit_wait',
    mode: 'any',
    timedOut: true,
    cancelled: false,
    advisories: ['advisory-' + 'a'.repeat(300)],
    aliases: [{ requestId: 'req-sw-budget', ref: 'case-sw-budget.s1', kind: 'case' }],
    counts: { total: 1, pending: 0, settled: 0, standby: 1, superseded: 0, error: 0 },
    nextWait: {
      mode: 'any',
      timeoutSec: 300,
      targets: [{ kind: 'case', caseId: 'case-sw-budget', segment: 1, waitId: 'case-sw-budget.s1' }],
    },
    receipt: {
      requestId: 'req-sw-budget',
      runId: 'run-sw-budget-1234567890',
      caseId: 'case-sw-budget',
      requestSegment: 1,
      requestWaitId: 'case-sw-budget.s1',
      segment: 1,
      waitId: 'case-sw-budget.s1',
      state: 'waiting',
      status: 'completed',
      revision: 3,
      replayed: false,
      action: 'start',
      runIds: ['run-sw-budget-1234567890', 'run-extra-1', 'run-extra-2'],
    },
    items: [
      {
        ref: 'case-sw-budget.s1',
        kind: 'case',
        state: 'standby',
        caseId: 'case-sw-budget',
        segment: 1,
        currentSegment: 1,
        waitId: 'case-sw-budget.s1',
        status: 'waiting',
        reason: 'r'.repeat(200),
        summary: 's'.repeat(300),
        exit: {
          class: 'needs_ruling',
          reason: 'review_unverified',
          anchor: 'case-sw-budget.s1',
          suggestedActions: ['step:review', 'close'],
        },
        unresolvedRunIds: ['run-u-1'],
      },
    ],
  };

  // 1. 构造精确预算命中 Step 4 最小回执候选（包含 requestSegment/waitId 等，剥离 action/runIds/revision）
  const minimalReceiptProbe = buildMcpSuccessResult({
    tool: 'overseer_submit_wait',
    mode: 'any',
    timedOut: true,
    cancelled: false,
    items: [],
    aliases: [],
    counts: { total: 0, pending: 0, settled: 0, standby: 0, superseded: 0, error: 0 },
    nextWait: null,
    receipt: {
      requestId: 'req-sw-budget',
      runId: 'run-sw-budget-1234567890',
      caseId: 'case-sw-budget',
      requestSegment: 1,
      requestWaitId: 'case-sw-budget.s1',
      segment: 1,
      waitId: 'case-sw-budget.s1',
      state: 'waiting',
      status: 'completed',
    },
    truncated: true,
  });
  const minimalBytes = measureRpcBytes(minimalReceiptProbe, 9);
  const step4MinRes = fitWaitOutputToBudget(fullSubmitOutput, {
    maxBytes: minimalBytes,
    rpcId: 9,
    submittedRequestId: 'req-sw-budget',
  });
  assert.equal(step4MinRes.isError, undefined, 'Step 4 最小回执必须保持 ok:true');
  const minData = (step4MinRes.structuredContent as { ok: true; data: WaitOutput }).data;
  assert.equal(minData.truncated, true);
  assert.equal(minData.timedOut, true);
  assert.deepEqual(minData.items, []);
  assert.equal(minData.counts.total, 0);
  assert.equal(minData.receipt?.requestId, 'req-sw-budget');
  assert.equal(minData.receipt?.requestWaitId, 'case-sw-budget.s1');
  assert.equal((minData.receipt as unknown as Record<string, unknown>)['runIds'], undefined);

  // 2. 预算紧缩至仅容下必要回执 { requestId, runId, caseId }
  const essentialProbe = buildMcpSuccessResult({
    tool: 'overseer_submit_wait',
    mode: 'any',
    timedOut: true,
    cancelled: false,
    items: [],
    aliases: [],
    counts: { total: 0, pending: 0, settled: 0, standby: 0, superseded: 0, error: 0 },
    nextWait: null,
    receipt: {
      requestId: 'req-sw-budget',
      runId: 'run-sw-budget-1234567890',
      caseId: 'case-sw-budget',
    },
    truncated: true,
  });
  const essentialBytes = measureRpcBytes(essentialProbe, 9);
  assert.ok(essentialBytes < minimalBytes);
  const step4EssRes = fitWaitOutputToBudget(fullSubmitOutput, {
    maxBytes: essentialBytes,
    rpcId: 9,
    submittedRequestId: 'req-sw-budget',
  });
  assert.equal(step4EssRes.isError, undefined);
  const essData = (step4EssRes.structuredContent as { ok: true; data: WaitOutput }).data;
  assert.deepEqual(essData.receipt, {
    requestId: 'req-sw-budget',
    runId: 'run-sw-budget-1234567890',
    caseId: 'case-sw-budget',
  });
  assert.equal(essData.counts.total, 0);

  // 3. 无回执但有 submittedRequestId 时返回无回执仅 requestId 项（total=error=1）；极端小预算全超限仍返最后候选
  const noReceiptOutput: WaitOutput = {
    tool: 'overseer_submit_wait',
    mode: 'any',
    timedOut: false,
    cancelled: false,
    items: [
      {
        ref: 'run-huge',
        kind: 'run',
        state: 'settled',
        summary: 'x'.repeat(500),
      },
    ],
    aliases: [],
    counts: { total: 1, pending: 0, settled: 1, standby: 0, superseded: 0, error: 0 },
    nextWait: null,
  };
  const step4NoRecRes = fitWaitOutputToBudget(noReceiptOutput, {
    maxBytes: 20, // 刻意低于一切 JSON-RPC 体积，验证候选均超限仍返最后候选
    rpcId: 9,
    submittedRequestId: 'req-only-id-fallback',
  });
  assert.equal(step4NoRecRes.isError, undefined, 'submit_wait 保底回执即使超限也不得被替换为 TOO_LARGE 错误');
  const noRecData = (step4NoRecRes.structuredContent as { ok: true; data: WaitOutput }).data;
  assert.equal(noRecData.receipt, undefined);
  assert.deepEqual(noRecData.items, [
    {
      ref: 'req-only-id-fallback',
      kind: 'request',
      state: 'error',
      errorCode: ERROR_CODES.TOO_LARGE,
    },
  ]);
  assert.deepEqual(noRecData.counts, {
    total: 1,
    pending: 0,
    settled: 0,
    standby: 0,
    superseded: 0,
    error: 1,
  });

  // 4. 普通工具 512 KiB 门禁超限返回 14 字段 TOO_LARGE / next: "refresh"
  const normalBig = buildMcpSuccessResult({ blob: 'z'.repeat(2048) });
  const gated = enforceNormalRpcBudget(normalBig, { maxBytes: 512, rpcId: 11 });
  assert.equal(gated.isError, true);
  const gatedErr = (gated.structuredContent as unknown as { ok: false; error: Record<string, unknown> }).error;
  assert.equal(gatedErr['code'], ERROR_CODES.TOO_LARGE);
  assert.equal(gatedErr['next'], 'refresh');
});

test('14 字段封闭错误透传：保留全部 14 授权键、截断建议动作<=3 并剥离越界未知键', () => {
  const err = new ContractError(ERROR_CODES.BUSY, '检出写锁被占用', {
    reason: 'workspace_busy',
    details: {
      next: 'wait',
      requestId: 'req-err-1',
      projectId: 'proj-abc',
      checkoutRoot: 'C:/repo',
      accepted: false,
      candidates: ['C:/repo', 'C:/repo'],
      conflictingRunIds: ['run-1', 'run-2', 'run-1'],
      conflictingCaseIds: ['case-1', 'case-2', 'case-1'],
      alternatives: ['codex-gpt', 'hermes-acp'],
      suggestedActions: ['wait', 'stop', 'release', 'close', 'wait'],
      unresolvedRunIds: ['run-u1', 'run-u1'],
      secretLeakField: 'MUST_BE_STRIPPED',
      internalStack: 'MUST_BE_STRIPPED',
    },
  });

  const wrapped = wrapBusinessError(err);
  assert.equal(wrapped.isError, true);
  const branch = (wrapped.structuredContent as unknown as { ok: false; error: Record<string, unknown> }).error;
  assert.equal(branch['code'], ERROR_CODES.BUSY);
  assert.equal(branch['message'], '检出写锁被占用');
  assert.equal(branch['next'], 'wait');
  assert.equal(branch['requestId'], 'req-err-1');
  assert.equal(branch['reason'], 'workspace_busy');
  assert.equal(branch['projectId'], 'proj-abc');
  assert.equal(branch['checkoutRoot'], 'C:/repo');
  assert.equal(branch['accepted'], false);
  assert.deepEqual(branch['candidates'], ['C:/repo']);
  assert.deepEqual(branch['conflictingRunIds'], ['run-1', 'run-2']);
  assert.deepEqual(branch['conflictingCaseIds'], ['case-1', 'case-2']);
  assert.deepEqual(branch['alternatives'], ['codex-gpt', 'hermes-acp']);
  assert.deepEqual(branch['suggestedActions'], ['wait', 'stop', 'release']);
  assert.deepEqual(branch['unresolvedRunIds'], ['run-u1']);
  assert.equal('secretLeakField' in branch, false);
  assert.equal('internalStack' in branch, false);
  assert.equal(Object.keys(branch).length, 14);
});

test('overseer_submit_wait 旧段 superseded 防串台与写后取消隔离（不中止在途写、不启动新终核、抑制回包）', async () => {
  // 1. 旧段 superseded：提交在 segment=1，终核时 Case 已推进至 segment=2 且带有新段 exit -> 严禁串入新段 exit！
  let reqQueryCalls = 0;
  const supersededBackend: SubmitWaitBackend = {
    async submitWrite() {
      return {
        accepted: true,
        requestId: 'req-sup-1',
        caseId: 'case-sup-1',
        segment: 1,
        revision: 1,
        waitId: 'case-sup-1.s1',
        replayed: false,
      };
    },
    async queryRequest(requestId): Promise<RequestSnapshotPort> {
      reqQueryCalls += 1;
      return {
        requestId,
        postId: 10,
        caseId: 'case-sup-1',
        segment: 1,
        action: 'start',
        pending: false,
        payload: {},
        receipt: { caseId: 'case-sup-1', segment: 1, waitId: 'case-sup-1.s1' },
        createdAt: '2026-01-01T00:00:00.000Z',
      };
    },
    async queryRunStatus() {
      return null;
    },
    async queryCaseStatus() {
      return makeCaseSnap({
        caseId: 'case-sup-1',
        segment: 2,
        revision: 4,
        state: 'closed',
        exit: {
          class: 'converged',
          exitClass: 'converged',
          reason: 'segment_2_exit_must_never_leak',
          anchor: { stage: 'consult' },
          segment: 2,
          revision: 4,
          activeRunCount: 0,
          unresolvedRunIds: [],
          suggestedActions: [],
        },
      });
    },
  };

  const { output } = await runSubmitWaitOrchestrator(
    {
      action: 'open',
      requestId: 'req-sup-1',
      brief: 'check superseded',
      projectPath: 'C:/repo',
      members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
      timeoutSec: 5,
    },
    { backend: supersededBackend, pollFallbackMs: 10 },
  );

  assert.equal(reqQueryCalls, 1, '终核必须绕过缓存回查 query(request)');
  assert.equal(output.tool, 'overseer_submit_wait');
  assert.equal(output.timedOut, false);
  assert.equal(output.items[0]?.state, 'superseded');
  assert.equal(output.items[0]?.segment, 1);
  assert.equal(output.items[0]?.currentSegment, 2);
  assert.equal(output.items[0]?.waitId, 'case-sup-1.s1');
  assert.equal(output.items[0]?.exit, undefined, '旧段 superseded 严禁串入新段 exit');
  assert.equal(output.receipt?.requestSegment, 1);
  assert.equal(output.receipt?.requestWaitId, 'case-sup-1.s1');
  assert.equal(output.receipt?.segment, 2);
  assert.equal(output.receipt?.waitId, 'case-sup-1.s2');

  // 2. 写已发后外部取消：等待写返回，不中止在途写、不启动终核、抛 SubmitWaitCancelledError 供上层抑制回包
  const abortController = new AbortController();
  let writeFinished = false;
  let verifyQueriesAfterCancel = 0;
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((r) => {
    releaseWrite = r;
  });

  const cancelBackend: SubmitWaitBackend = {
    async submitWrite() {
      await writeGate;
      writeFinished = true;
      return {
        accepted: true,
        requestId: 'req-cancel-after-write',
        caseId: 'case-c1',
        runId: 'run-c1',
        segment: 1,
        revision: 1,
        waitId: 'case-c1.s1',
      };
    },
    async queryRequest() {
      verifyQueriesAfterCancel += 1;
      return null;
    },
    async queryRunStatus() {
      verifyQueriesAfterCancel += 1;
      return makeRunSnap();
    },
    async queryCaseStatus() {
      verifyQueriesAfterCancel += 1;
      return makeCaseSnap();
    },
  };

  const pendingPromise = runSubmitWaitOrchestrator(
    {
      requestId: 'req-cancel-after-write',
      brief: 'cancel while write in flight',
      projectPath: 'C:/repo',
      timeoutSec: 5,
    },
    { backend: cancelBackend, signal: abortController.signal },
  );

  // 写发出期间触发取消 -> 写必须继续完成，返回后才以 SubmitWaitCancelledError 退出且零终核查询
  abortController.abort();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(writeFinished, false, '写已发后取消不得强行中断正在进行的写返回等待');
  releaseWrite();

  await assert.rejects(
    () => pendingPromise,
    (err: unknown) =>
      err instanceof SubmitWaitCancelledError &&
      err.writeIssued === true &&
      err.requestId === 'req-cancel-after-write',
  );
  assert.equal(writeFinished, true);
  assert.equal(verifyQueriesAfterCancel, 0, '写后取消严禁启动新终核查询');
});

test('Rework 回归：写期取消遇抛错抑制回包、写超硬截止线返 WRITE_UNCERTAIN/query_request、跨代 roots 重拉一次、Step 4 有回执保底与 Schema/配置核验', async () => {
  // 1. 写期取消且在途写抛错 -> 仍抛 SubmitWaitCancelledError 抑制错误包
  const abortOnReject = new AbortController();
  let rejectWrite!: (err: Error) => void;
  const rejectBackend: SubmitWaitBackend = {
    submitWrite() {
      return new Promise((_, reject) => {
        rejectWrite = reject;
      });
    },
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      return null;
    },
    async queryCaseStatus() {
      return null;
    },
  };
  const pendingRej = runSubmitWaitOrchestrator(
    { requestId: 'req-cancel-err', brief: 'hi', projectPath: 'C:/repo', timeoutSec: 5 },
    { backend: rejectBackend, signal: abortOnReject.signal },
  );
  abortOnReject.abort();
  rejectWrite(new ContractError(ERROR_CODES.BUSY, 'busy'));
  await assert.rejects(
    () => pendingRej,
    (err: unknown) => err instanceof SubmitWaitCancelledError && err.writeIssued === true,
  );

  // 2. 未取消但 submitWrite 超硬截止线 -> 映射为 WRITE_UNCERTAIN + requestId + next: "query_request"
  let clock = 0;
  const hardTimeoutBackend: SubmitWaitBackend = {
    async submitWrite() {
      clock += 700_000;
      return { caseId: 'c1', runId: 'r1' };
    },
    async queryRequest() {
      return null;
    },
    async queryRunStatus() {
      return null;
    },
    async queryCaseStatus() {
      return null;
    },
  };
  await assert.rejects(
    () =>
      runSubmitWaitOrchestrator(
        { requestId: 'req-hard-to', brief: 'slow write', projectPath: 'C:/repo', timeoutSec: 5 },
        { backend: hardTimeoutBackend, nowMs: () => clock },
      ),
    (err: unknown) => {
      if (!(err instanceof ContractError)) return false;
      return (
        err.code === ERROR_CODES.WRITE_UNCERTAIN &&
        err.details?.['requestId'] === 'req-hard-to' &&
        err.details?.['next'] === 'query_request'
      );
    },
  );

  // 3. RootsManager 在途跨代 list_changed 最多重拉一次并返回新根
  const dirOld = path.resolve('C:/work');
  const dirNew = path.resolve('C:/work/sample-repo');
  let rootCalls = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => {
    releaseFirst = r;
  });
  const rootsMgr = new RootsManager({
    timeoutMs: 500,
    sendRequest: async () => {
      rootCalls += 1;
      if (rootCalls === 1) {
        await firstGate;
        return { roots: [{ uri: pathToFileURL(dirOld).href }] };
      }
      return { roots: [{ uri: pathToFileURL(dirNew).href }] };
    },
  });
  rootsMgr.setCapabilities({ supported: true, listChanged: true });
  const rootPromise = rootsMgr.resolveUniqueRoot();
  rootsMgr.invalidate(); // 在途跨代变更
  releaseFirst();
  const resolvedRoot = await rootPromise;
  assert.equal(rootCalls, 2, '在途跨代必须重拉一次获取最新工作区根');
  assert.equal(resolvedRoot.toLowerCase(), dirNew.toLowerCase());

  // 4. Step 4 有回执时极端 64 字节预算必须保留 { requestId, runId, caseId } 绝不覆写为无回执错误项
  const receiptOutput: WaitOutput = {
    tool: 'overseer_submit_wait',
    mode: 'any',
    timedOut: false,
    cancelled: false,
    items: [{ ref: 'run-keep-1', kind: 'run', state: 'settled', summary: 'x'.repeat(400) }],
    aliases: [],
    counts: { total: 1, pending: 0, settled: 1, standby: 0, superseded: 0, error: 0 },
    nextWait: null,
    receipt: {
      requestId: 'req-keep-1',
      runId: 'run-keep-1',
      caseId: 'case-keep-1',
      requestSegment: 1,
      segment: 1,
    },
  };
  const tightRes = fitWaitOutputToBudget(receiptOutput, {
    maxBytes: 64,
    rpcId: 1,
    submittedRequestId: 'req-keep-1',
  });
  assert.equal(tightRes.isError, undefined);
  const tightData = (tightRes.structuredContent as { ok: true; data: WaitOutput }).data;
  assert.deepEqual(tightData.receipt, {
    requestId: 'req-keep-1',
    runId: 'run-keep-1',
    caseId: 'case-keep-1',
  });
  assert.deepEqual(tightData.items, []);

  // 5. step 携带 brief/members 必须被封闭校验拒绝；submit_wait 4 路动作 oneOf Schema 与 mcp_config.json 660s/background 配置就位
  assert.throws(
    () =>
      validateSubmitWaitInput({
        action: 'step',
        requestId: 'req-bad-step',
        caseId: 'c1',
        expectedRevision: 1,
        brief: 'forbidden on step',
        members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }],
      }),
    InvalidParamsError,
  );
  const swDef = buildCanonicalToolDefinitions('next').find((d) => d.name === 'overseer_submit_wait')!;
  const swBranches = (swDef.inputSchema.oneOf ?? []) as readonly Record<string, unknown>[];
  assert.equal(swBranches.length, 4, 'overseer_submit_wait 须暴露 4 个封闭 V6 动作分支');
  assert.ok(swBranches.some((b) => !(b['properties'] as Record<string, unknown> | undefined)?.['action'] && !((b['required'] as readonly string[] | undefined) ?? []).includes('workerId')));
  assert.ok(swBranches.some((b) => !(b['properties'] as Record<string, unknown> | undefined)?.['action'] && ((b['required'] as readonly string[] | undefined) ?? []).includes('workerId')));
  assert.ok(swBranches.some((b) => ((b['properties'] as Record<string, Record<string, unknown>> | undefined)?.['action']?.['const']) === 'open'));
  assert.ok(swBranches.some((b) => ((b['properties'] as Record<string, Record<string, unknown>> | undefined)?.['action']?.['const']) === 'step'));

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const mcpConfig = JSON.parse(
    fs.readFileSync(path.join(repoRoot, 'plugin', 'mcp_config.json'), 'utf8'),
  ) as {
    mcpServers: Record<
      string,
      { timeoutSeconds?: number; tools?: Record<string, { background?: string }> }
    >;
  };
  const srv = Object.values(mcpConfig.mcpServers)[0]!;
  assert.equal(srv.timeoutSeconds, 660);
  assert.equal(srv.tools?.['overseer_wait']?.background, 'always');
  assert.equal(srv.tools?.['overseer_submit_wait']?.background, 'always');

  // 6. R2 回归：roots 连续 A->B->C 跨代变更（重试期间再次 list_changed）绝不返回陈旧根 B，必须拒绝
  let seqCalls = 0;
  let release1!: () => void;
  let release2!: () => void;
  const g1 = new Promise<void>((r) => { release1 = r; });
  const g2 = new Promise<void>((r) => { release2 = r; });
  const staleMgr = new RootsManager({
    timeoutMs: 500,
    sendRequest: async () => {
      seqCalls += 1;
      await (seqCalls === 1 ? g1 : g2);
      return { roots: [{ uri: pathToFileURL(seqCalls === 1 ? dirOld : dirNew).href }] };
    },
  });
  staleMgr.setCapabilities({ supported: true, listChanged: true });
  const stalePromise = staleMgr.resolveUniqueRoot();
  staleMgr.invalidate();
  release1();
  await new Promise((r) => setTimeout(r, 15));
  staleMgr.invalidate();
  release2();
  await assert.rejects(
    () => stalePromise,
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.WORKSPACE_REQUIRED,
  );
  assert.equal(seqCalls, 2);

  // 7. R2 回归：非数组 members 与 ephemeral:true + threadId 在 MCP 入口零 IPC 拦截
  for (const bad of [
    { action: 'open', requestId: 'r-bm', brief: 'hi', members: 'bad', projectPath: 'C:/repo' },
    { brief: 'hi', ephemeral: true, threadId: 'thr_conflict_1234', projectPath: 'C:/repo' },
    { action: 'open', requestId: 'r-bme', brief: 'hi', projectPath: 'C:/repo', members: [{ id: 'm1', role: 'advisor', adapter: 'codex-gpt', ephemeral: true, threadId: 'thr_m1_1234' }] },
  ]) {
    assert.throws(() => validateSubmitWaitInput(bad), InvalidParamsError);
  }

  // 8. R2 回归：终核 queryCaseStatus 离线失败时，回执保留 requestSegment/requestWaitId 但严禁拿旧段伪装当前 segment/revision
  let caseCalls = 0;
  const offlineVerifyBackend: SubmitWaitBackend = {
    async submitWrite() {
      return { accepted: true, requestId: 'req-replay-s1', caseId: 'case-r2-off', segment: 1, revision: 1, waitId: 'case-r2-off.s1', replayed: true };
    },
    async queryRequest(requestId) {
      return { requestId, postId: 1, caseId: 'case-r2-off', segment: 1, action: 'open', pending: false, payload: {}, receipt: { caseId: 'case-r2-off', segment: 1, waitId: 'case-r2-off.s1' }, createdAt: '2026-01-01T00:00:00.000Z' };
    },
    async queryRunStatus() { return null; },
    async queryCaseStatus() {
      caseCalls += 1;
      if (caseCalls === 1) return makeCaseSnap({ caseId: 'case-r2-off', segment: 2, revision: 4, state: 'closed' });
      throw new ContractError(ERROR_CODES.SIDECAR_OFFLINE, 'offline on final verify');
    },
  };
  const { output: offlineOut } = await runSubmitWaitOrchestrator(
    { action: 'open', requestId: 'req-replay-s1', brief: 'offline', projectPath: 'C:/repo', members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp' }], timeoutSec: 5 },
    { backend: offlineVerifyBackend, pollFallbackMs: 10 },
  );
  assert.equal(offlineOut.receipt?.requestSegment, 1);
  assert.equal(offlineOut.receipt?.requestWaitId, 'case-r2-off.s1');
  assert.equal(offlineOut.receipt?.segment, undefined);
  assert.equal(offlineOut.receipt?.waitId, undefined);
  assert.equal(offlineOut.receipt?.revision, undefined);
});
