// tests/unit/mcp/wait-settlement.test.ts — Wait 结算元数据投影、旧段隔离、Step 2 预算防复活与统一 nextWait 单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type CaseStatusSnapshotPort,
  type ExecutionSummary,
  type RunStatusSnapshotPort,
  type SelectedReport,
  type WaitOutput,
} from '@ovsr/protocol';
import {
  buildMcpSuccessResult,
  fitWaitOutputToBudget,
  measureRpcBytes,
  runSubmitWaitOrchestrator,
  runWaitOrchestrator,
  validateWaitInput,
  type SubmitWaitBackend,
  type WaitQueryBackend,
} from '@ovsr/mcp';
import {
  projectCaseWaitItem,
  projectRunWaitItem,
} from '../../../packages/mcp/src/wait-projection.ts';

const SAMPLE_EXEC_SUMMARY: ExecutionSummary = {
  adapter: 'codex-gpt',
  requested: { model: 'gpt-5.4', effort: 'high' },
  observed: { model: 'gpt-5.4', effort: 'high' },
};

const SAMPLE_REPORTS: readonly SelectedReport[] = [
  {
    kind: 'reply',
    memberId: 'r1',
    runId: 'run-r1',
    postId: 21,
    outcome: 'approve',
    reportBytes: 1280,
    executionSummary: SAMPLE_EXEC_SUMMARY,
  },
  {
    kind: 'reply',
    memberId: 'r2',
    runId: 'run-r2',
    postId: 22,
    outcome: 'changes_requested',
    reportBytes: 2048,
    executionSummary: {
      adapter: 'agy-acp',
      requested: { model: 'gemini-3-pro', effort: 'high' },
      observed: { model: 'gemini-3-pro', effort: 'high' },
    },
  },
];

function makeCaseSnap(overrides: Partial<CaseStatusSnapshotPort> = {}): CaseStatusSnapshotPort {
  return {
    caseId: 'case-ws-1',
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: 'C:/repo',
    title: 'wait settlement',
    state: 'waiting',
    reason: 'review_approved',
    revision: 7,
    segment: 2,
    remainingRuns: 4,
    currentV: 10,
    currentQ: 11,
    activeRunCount: 0,
    unresolvedRunIds: [],
    exit: {
      class: 'converged',
      reason: 'review_approved',
      anchor: { stage: 'review', deliveryPostId: 10, solicitPostId: 11, broadcastPostId: 15 },
      segment: 2,
      revision: 7,
      activeRunCount: 0,
      unresolvedRunIds: [],
      suggestedActions: ['close', 'resume:rework'],
    },
    selectedReports: SAMPLE_REPORTS,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    closedAt: null,
    ...overrides,
  };
}

function makeRunSnap(overrides: Partial<RunStatusSnapshotPort> = {}): RunStatusSnapshotPort {
  return {
    runId: 'run-ws-1',
    caseId: 'case-ws-1',
    segment: 1,
    memberId: 'm1',
    adapter: 'codex-gpt',
    purpose: 'research',
    access: 'read',
    instanceId: 'sc-1',
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: null,
    isUnresolvedUnknown: false,
    stopEvidence: null,
    executionSummary: SAMPLE_EXEC_SUMMARY,
    createdAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:01.000Z',
    updatedAt: '2026-01-01T00:00:05.000Z',
    endedAt: '2026-01-01T00:00:05.000Z',
    releasedAt: null,
    ...overrides,
  };
}

test('projectCaseWaitItem 与 projectRunWaitItem：同段终核附 revision/selectedReports/executionSummary，非终态与旧段严格隔离', () => {
  // 1. 同段 standby -> 附 revision 与 selectedReports
  const standbyItem = projectCaseWaitItem({
    caseId: 'case-ws-1',
    targetSegment: 2,
    outcome: { ok: true, data: makeCaseSnap() },
    isFinalVerify: true,
  });
  assert.equal(standbyItem.state, 'standby');
  assert.equal(standbyItem.revision, 7);
  assert.equal(standbyItem.activeRunCount, undefined);
  assert.deepEqual(standbyItem.selectedReports, SAMPLE_REPORTS);

  // 2. 同段 closed -> settled，附 revision 与 selectedReports
  const settledCaseItem = projectCaseWaitItem({
    caseId: 'case-ws-1',
    targetSegment: 2,
    outcome: {
      ok: true,
      data: makeCaseSnap({ state: 'closed', revision: 9, closedAt: '2026-01-01T00:02:00.000Z' }),
    },
    isFinalVerify: true,
  });
  assert.equal(settledCaseItem.state, 'settled');
  assert.equal(settledCaseItem.revision, 9);
  assert.deepEqual(settledCaseItem.selectedReports, SAMPLE_REPORTS);

  // 3. 附加读失败（selectedReports: null）保留已确认结算态与 revision/exit，不降级 error
  const degradedItem = projectCaseWaitItem({
    caseId: 'case-ws-1',
    targetSegment: 2,
    outcome: { ok: true, data: makeCaseSnap({ selectedReports: null }) },
    isFinalVerify: true,
  });
  assert.equal(degradedItem.state, 'standby');
  assert.equal(degradedItem.revision, 7);
  assert.equal(degradedItem.exit?.reason, 'review_approved');
  assert.equal(degradedItem.selectedReports, null);

  // 4. 旧段 superseded：严禁附带新段 revision / exit / selectedReports
  const supersededItem = projectCaseWaitItem({
    caseId: 'case-ws-1',
    targetSegment: 1,
    outcome: { ok: true, data: makeCaseSnap({ segment: 2, revision: 7 }) },
    isFinalVerify: true,
  });
  assert.equal(supersededItem.state, 'superseded');
  assert.equal(supersededItem.revision, undefined);
  assert.equal(supersededItem.exit, undefined);
  assert.equal(supersededItem.selectedReports, undefined);
  assert.equal('revision' in supersededItem, false);
  assert.equal('selectedReports' in supersededItem, false);

  // 5. running (pending) 与 future_segment (error)：严禁附带 revision / selectedReports
  const pendingCase = projectCaseWaitItem({
    caseId: 'case-ws-1',
    targetSegment: 2,
    outcome: { ok: true, data: makeCaseSnap({ state: 'running', exit: null }) },
    isFinalVerify: true,
  });
  assert.equal(pendingCase.state, 'pending');
  assert.equal('revision' in pendingCase, false);
  assert.equal('selectedReports' in pendingCase, false);

  const futureCase = projectCaseWaitItem({
    caseId: 'case-ws-1',
    targetSegment: 3,
    outcome: { ok: true, data: makeCaseSnap({ segment: 2 }) },
    isFinalVerify: true,
  });
  assert.equal(futureCase.state, 'error');
  assert.equal('revision' in futureCase, false);
  assert.equal('selectedReports' in futureCase, false);

  // 6. 单 Run 终态附 executionSummary 且无顶层 reportBytes；pending 不附 executionSummary
  const settledRun = projectRunWaitItem({
    ref: 'run-ws-1',
    runId: 'run-ws-1',
    outcome: { ok: true, data: makeRunSnap() },
    isFinalVerify: true,
  });
  assert.equal(settledRun.state, 'settled');
  assert.deepEqual(settledRun.executionSummary, SAMPLE_EXEC_SUMMARY);
  assert.equal('reportBytes' in settledRun, false);

  const pendingRun = projectRunWaitItem({
    ref: 'run-ws-1',
    runId: 'run-ws-1',
    outcome: { ok: true, data: makeRunSnap({ status: 'running', endedAt: null }) },
    isFinalVerify: true,
  });
  assert.equal(pendingRun.state, 'pending');
  assert.equal('executionSummary' in pendingRun, false);
});

test('overseer_submit_wait：旧段 superseded 隔离仅限 WaitItem，实时 receipt 语义保持不变', async () => {
  const backend: SubmitWaitBackend = {
    async submitWrite() {
      return { caseId: 'case-sw-sup', segment: 1, revision: 1 };
    },
    async queryRequest(requestId) {
      return {
        requestId,
        postId: 1,
        caseId: 'case-sw-sup',
        segment: 1,
        action: 'start',
        pending: false,
        payload: {},
        receipt: { caseId: 'case-sw-sup', segment: 1, revision: 1 },
        createdAt: '2026-01-01T00:00:00.000Z',
      };
    },
    async queryRunStatus() {
      return null;
    },
    async queryCaseStatus() {
      return makeCaseSnap({
        caseId: 'case-sw-sup',
        segment: 2,
        revision: 5,
        state: 'waiting',
      });
    },
  };

  const { output } = await runSubmitWaitOrchestrator(
    {
      action: 'start',
      requestId: 'req-sw-sup',
      template: 'consult',
      brief: 'test superseded receipt',
      projectPath: 'C:/repo',
      members: [
        { id: 'r1', role: 'advisor', workerId: 'agy-acp' },
        { id: 'r2', role: 'advisor', workerId: 'codex-gpt' },
      ],
      timeoutSec: 1,
    },
    { backend, pollFallbackMs: 10 },
  );

  assert.equal(output.items[0]!.state, 'superseded');
  assert.equal(output.items[0]!.revision, undefined);
  assert.equal(output.items[0]!.selectedReports, undefined);
  assert.equal(output.items[0]!.exit, undefined);
  // 实时 receipt 仍如实保留当前段号与 revision
  assert.equal(output.receipt?.requestSegment, 1);
  assert.equal(output.receipt?.segment, 2);
  assert.equal(output.receipt?.revision, 5);
});

test('fitWaitOutputToBudget：精确命中 Step 2 时同样排除 selectedReports/executionSummary（绝不复活）且保住 revision 与精简 exit', () => {
  const heavyReports: SelectedReport[] = Array.from({ length: 12 }, (_, idx) => ({
    kind: 'reply',
    memberId: `reviewer-${idx + 1}`,
    runId: `run-heavy-${idx + 1}`,
    postId: 100 + idx,
    outcome: 'approve',
    reportBytes: 4096 + idx,
    executionSummary: SAMPLE_EXEC_SUMMARY,
  }));

  const fullOutput: WaitOutput = {
    tool: 'overseer_wait',
    mode: 'any',
    timedOut: false,
    cancelled: false,
    items: [
      {
        ref: 'case-budget.s2',
        kind: 'case',
        state: 'standby',
        caseId: 'case-budget',
        segment: 2,
        currentSegment: 2,
        waitId: 'case-budget.s2',
        revision: 11,
        status: 'waiting',
        reason: 'review_approved',
        summary: 'S'.repeat(300),
        exit: {
          class: 'converged',
          reason: 'review_approved',
          anchor: { stage: 'review', deliveryPostId: 10, solicitPostId: 11, broadcastPostId: 15 },
          suggestedActions: ['close', 'resume:rework'],
        },
        selectedReports: heavyReports,
      },
      {
        ref: 'run-budget-1',
        kind: 'run',
        state: 'settled',
        runId: 'run-budget-1',
        caseId: 'case-budget',
        segment: 2,
        status: 'completed',
        executionSummary: SAMPLE_EXEC_SUMMARY,
      },
    ],
    aliases: Array.from({ length: 8 }, (_, idx) => ({
      requestId: `req-alias-padding-${idx}-${'a'.repeat(40)}`,
      ref: 'case-budget.s2',
      kind: 'case' as const,
    })),
    counts: { total: 2, pending: 0, settled: 1, standby: 1, superseded: 0, error: 0 },
    nextWait: null,
    advisories: [`advisory-${'x'.repeat(220)}`],
  };

  // 计算 Step 1 最紧凑形态（含 aliases & advisories、无 selectedReports/executionSummary/summary/reason）的字节数
  const step1MinCandidate: WaitOutput = {
    ...fullOutput,
    items: [
      {
        ref: 'case-budget.s2',
        kind: 'case',
        state: 'standby',
        caseId: 'case-budget',
        segment: 2,
        currentSegment: 2,
        waitId: 'case-budget.s2',
        revision: 11,
        status: 'waiting',
        exit: fullOutput.items[0]!.exit,
      },
      {
        ref: 'run-budget-1',
        kind: 'run',
        state: 'settled',
        runId: 'run-budget-1',
        caseId: 'case-budget',
        segment: 2,
        status: 'completed',
      },
    ],
    truncated: true,
  };
  // 计算 Step 2 compact exit 形态（无 aliases/advisories/selectedReports/executionSummary，保留 revision 与精简 exit）的字节数
  const step2CompactCandidate: WaitOutput = {
    tool: 'overseer_wait',
    mode: 'any',
    timedOut: false,
    cancelled: false,
    items: [
      {
        ref: 'case-budget.s2',
        kind: 'case',
        state: 'standby',
        caseId: 'case-budget',
        segment: 2,
        currentSegment: 2,
        waitId: 'case-budget.s2',
        revision: 11,
        status: 'waiting',
        exit: { class: 'converged', reason: 'review_approved' },
      },
      {
        ref: 'run-budget-1',
        kind: 'run',
        state: 'settled',
        runId: 'run-budget-1',
        caseId: 'case-budget',
        segment: 2,
        status: 'completed',
      },
    ],
    aliases: [],
    counts: fullOutput.counts,
    nextWait: null,
    truncated: true,
  };

  const step1MinBytes = measureRpcBytes(buildMcpSuccessResult(step1MinCandidate), 1);
  const step2CompactBytes = measureRpcBytes(buildMcpSuccessResult(step2CompactCandidate), 1);
  assert.ok(step2CompactBytes < step1MinBytes, '预算构造须保证 Step 2 严格小于 Step 1 最小体积');

  // 精确设 maxBytes = step2CompactBytes，确保 Step 1 必然超限、精确命中 Step 2 且未跌落 Step 3
  const fitted = fitWaitOutputToBudget(fullOutput, { maxBytes: step2CompactBytes, rpcId: 1 });
  assert.equal(fitted.structuredContent.ok, true);
  if (!fitted.structuredContent.ok) return;
  const data = fitted.structuredContent.data as WaitOutput;
  assert.equal(data.truncated, true);
  assert.deepEqual(data.aliases, []);
  assert.equal('advisories' in data, false);

  const caseItem = data.items[0]!;
  const runItem = data.items[1]!;
  // Step 2 严禁复活 selectedReports 或 executionSummary
  assert.equal('selectedReports' in caseItem, false);
  assert.equal('executionSummary' in runItem, false);
  // Step 2 必须保住 revision 与精简 exit（未击穿到 Step 3）
  assert.equal(caseItem.revision, 11);
  assert.deepEqual(caseItem.exit, { class: 'converged', reason: 'review_approved' });
  assert.equal(runItem.status, 'completed');
});

test('runWaitOrchestrator：all 超时 / any 部分满足 / 无 pending 统一 nextWait 且可直接通过 validateWaitInput', async () => {
  const makeBackend = (run1Status: 'running' | 'completed', run2Status: 'running' | 'completed'): WaitQueryBackend => ({
    async queryRequest() {
      return null;
    },
    async queryRunStatus(runId) {
      if (runId === 'run-nw-1') return makeRunSnap({ runId, status: run1Status });
      if (runId === 'run-nw-2') return makeRunSnap({ runId, status: run2Status });
      return null;
    },
    async queryCaseStatus() {
      return null;
    },
  });

  // 1. mode='all' 超时：保留 mode='all' 与 timeoutSec=12
  let tick = 0;
  const allTimeout = await runWaitOrchestrator(
    {
      mode: 'all',
      timeoutSec: 12,
      targets: [
        { kind: 'run', runId: 'run-nw-1' },
        { kind: 'run', runId: 'run-nw-2' },
      ],
    },
    {
      backend: makeBackend('completed', 'running'),
      pollFallbackMs: 5,
      nowMs: () => {
        tick += 1;
        return tick <= 2 ? 0 : 12_500;
      },
    },
  );
  assert.equal(allTimeout.timedOut, true);
  assert.deepEqual(allTimeout.nextWait, {
    targets: [{ kind: 'run', runId: 'run-nw-2' }],
    mode: 'all',
    timeoutSec: 12,
  });
  const revalidatedAll = validateWaitInput(allTimeout.nextWait);
  assert.equal(revalidatedAll.mode, 'all');
  assert.equal(revalidatedAll.timeoutSec, 12);

  // 2. mode='any' 部分满足仍有 pending：保留 mode='any' 与 timeoutSec=45
  const anyPartial = await runWaitOrchestrator(
    {
      mode: 'any',
      timeoutSec: 45,
      targets: [
        { kind: 'run', runId: 'run-nw-1' },
        { kind: 'run', runId: 'run-nw-2' },
      ],
    },
    { backend: makeBackend('completed', 'running'), pollFallbackMs: 10 },
  );
  assert.equal(anyPartial.timedOut, false);
  assert.deepEqual(anyPartial.nextWait, {
    targets: [{ kind: 'run', runId: 'run-nw-2' }],
    mode: 'any',
    timeoutSec: 45,
  });
  const revalidatedAny = validateWaitInput(anyPartial.nextWait);
  assert.equal(revalidatedAny.mode, 'any');
  assert.equal(revalidatedAny.timeoutSec, 45);

  // 3. 全部完成无 pending：nextWait === null
  const allDone = await runWaitOrchestrator(
    {
      mode: 'all',
      timeoutSec: 30,
      targets: [
        { kind: 'run', runId: 'run-nw-1' },
        { kind: 'run', runId: 'run-nw-2' },
      ],
    },
    { backend: makeBackend('completed', 'completed'), pollFallbackMs: 10 },
  );
  assert.equal(allDone.timedOut, false);
  assert.equal(allDone.nextWait, null);
});

test('W1 standby 语义：活跃暂停透出 activeRunCount、旧段/未来段不透出、混合 any/all 5 态计数精确', async () => {
  // 1. 活跃暂停（waiting + activeRunCount > 0）映射 standby 并透出全案 activeRunCount；为 0 时省略
  const activePaused = projectCaseWaitItem({
    caseId: 'case-pause-1',
    targetSegment: 2,
    outcome: {
      ok: true,
      data: makeCaseSnap({
        caseId: 'case-pause-1',
        state: 'waiting',
        reason: 'manual_pause',
        activeRunCount: 2,
        exit: {
          class: 'interrupted',
          reason: 'manual_pause',
          anchor: { stage: 'review' },
          segment: 2,
          revision: 7,
          activeRunCount: 2,
          unresolvedRunIds: [],
          suggestedActions: ['resume', 'close'],
        },
      }),
    },
    isFinalVerify: true,
  });
  assert.equal(activePaused.state, 'standby');
  assert.equal(activePaused.activeRunCount, 2);

  // 2. 旧段 superseded 与未来段 error 严禁透出 activeRunCount
  const supWithActive = projectCaseWaitItem({
    caseId: 'case-pause-1',
    targetSegment: 1,
    outcome: { ok: true, data: makeCaseSnap({ caseId: 'case-pause-1', segment: 2, activeRunCount: 2 }) },
    isFinalVerify: true,
  });
  assert.equal(supWithActive.state, 'superseded');
  assert.equal('activeRunCount' in supWithActive, false);

  const futureWithActive = projectCaseWaitItem({
    caseId: 'case-pause-1',
    targetSegment: 3,
    outcome: { ok: true, data: makeCaseSnap({ caseId: 'case-pause-1', segment: 2, activeRunCount: 2 }) },
    isFinalVerify: true,
  });
  assert.equal(futureWithActive.state, 'error');
  assert.equal('activeRunCount' in futureWithActive, false);

  // 3. 混合 5 态（pending + standby + settled + superseded + error）在 any 与 all 模式下的行为与计数
  let pendingRunDone = false;
  const mixedBackend: WaitQueryBackend = {
    async queryRequest() {
      return null;
    },
    async queryRunStatus(runId) {
      if (runId === 'run-mix-1') {
        return makeRunSnap({
          runId,
          status: pendingRunDone ? 'completed' : 'running',
          endedAt: pendingRunDone ? '2026-01-01T00:00:10.000Z' : null,
        });
      }
      return null;
    },
    async queryCaseStatus(caseId) {
      if (caseId === 'case-mix-standby') {
        return makeCaseSnap({
          caseId,
          segment: 1,
          state: 'waiting',
          reason: 'manual_pause',
          activeRunCount: 2,
        });
      }
      if (caseId === 'case-mix-closed') {
        return makeCaseSnap({
          caseId,
          segment: 1,
          state: 'closed',
          reason: 'single_completed',
          activeRunCount: 1,
        });
      }
      if (caseId === 'case-mix-sup') {
        return makeCaseSnap({ caseId, segment: 2, state: 'waiting', activeRunCount: 1 });
      }
      if (caseId === 'case-mix-future') {
        return makeCaseSnap({ caseId, segment: 1, state: 'running', activeRunCount: 1 });
      }
      return null;
    },
  };

  const mixedTargets = [
    { kind: 'run' as const, runId: 'run-mix-1' },
    { kind: 'case' as const, caseId: 'case-mix-standby', segment: 1 },
    { kind: 'case' as const, caseId: 'case-mix-closed', segment: 1 },
    { kind: 'case' as const, caseId: 'case-mix-sup', segment: 1 },
    { kind: 'case' as const, caseId: 'case-mix-future', segment: 3 },
  ];

  // mode: 'any' -> 立即满足，精确统计 5 态计数，nextWait 仅留 pending
  const anyRes = await runWaitOrchestrator(
    { mode: 'any', timeoutSec: 2, targets: mixedTargets },
    { backend: mixedBackend, pollFallbackMs: 10 },
  );
  assert.equal(anyRes.timedOut, false);
  assert.deepEqual(anyRes.counts, {
    total: 5,
    pending: 1,
    settled: 1,
    standby: 1,
    superseded: 1,
    error: 1,
  });
  const byRef = new Map(anyRes.items.map((it) => [it.ref, it]));
  assert.equal(byRef.get('case-mix-standby.s1')?.state, 'standby');
  assert.equal(byRef.get('case-mix-standby.s1')?.activeRunCount, 2);
  assert.equal(byRef.get('case-mix-closed.s1')?.state, 'settled');
  assert.equal(byRef.get('case-mix-closed.s1')?.activeRunCount, 1);
  assert.equal(byRef.get('case-mix-sup.s1')?.state, 'superseded');
  assert.equal('activeRunCount' in (byRef.get('case-mix-sup.s1') ?? {}), false);
  assert.deepEqual(anyRes.nextWait?.targets, [{ kind: 'run', runId: 'run-mix-1' }]);

  // mode: 'all' -> 存在 pending 时等待直至该 Run 完成，最终无 pending 且 nextWait === null
  setTimeout(() => {
    pendingRunDone = true;
  }, 25);
  const allRes = await runWaitOrchestrator(
    { mode: 'all', timeoutSec: 2, targets: mixedTargets },
    { backend: mixedBackend, pollFallbackMs: 10 },
  );
  assert.equal(allRes.timedOut, false);
  assert.deepEqual(allRes.counts, {
    total: 5,
    pending: 0,
    settled: 2,
    standby: 1,
    superseded: 1,
    error: 1,
  });
  assert.equal(allRes.nextWait, null);
});
