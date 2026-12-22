// tests/integration/wait/wait-exit.test.mjs — ExitEnvelope、unresolvedRunIds、fault 映射、防跨段串台、512 KiB 预算裁剪与 resume 错误详情集成测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fitWaitResponseBudget, measureFullJsonRpcBytes } from '../../../src/mcp/wait-budget.mjs';
import { createWaitHub } from '../../../src/mcp/wait-hub.mjs';
import { runOverseerWait } from '../../../src/mcp/wait-orchestrator.mjs';
import { ERROR_CODES, NEXT_HINTS, WAIT_RESULT_SCHEMA, parseInput } from '../../../src/shared/contract.mjs';
import { DEFAULT_WORKERS_BY_ID, makeExecutionSnapshot } from '../../../src/shared/workers.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createMcpHarness, makeTestHost } from '../../support/harness/mcp.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

function makeActor(conversationId = 'conv-wait-exit') {
  return { subject: `app-root:${conversationId}`, conversationId, projectIds: ['proj-1'] };
}

test('1. overseer_wait / submit_wait 透传精简 exit 与 unresolvedRunIds，fault 映为 awaiting_human，superseded 不串台新段', async (t) => {
  const pending = new Map();
  const h = createServiceHarness(t, {
    prefix: 'ovsr-wait-exit-',
    instanceId: 'inst-wait-exit',
    withSignals: true,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart(spec, _ctx, { finish }) {
          pending.set(spec.runId, finish);
        },
      }),
      createFakeDriver({ id: 'codex-gpt' }),
    ],
  });
  h.registerBeforeDispose(() => {
    for (const finish of pending.values()) finish({ status: 'cancelled', reason: 'cleanup' });
    pending.clear();
  });
  const waitHub = createWaitHub({ signalsDir: h.signalsDir });
  t.after(() => waitHub.close());
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));

  const actor = makeActor();
  const mcp = await createMcpHarness(t, {
    host: makeTestHost({ pluginRoot: h.rootDir, pluginData: h.rootDir }),
    principal: actor,
    ipc: { call: (req) => h.service.call(req) },
    waitHub,
    waitSlowTickMs: 50,
  });

  // 1a. submit_wait 启动 single/implement 后失败 -> fault 退出经 waiting/awaiting_human 透传（非 error）
  const startRes = await h.call({
    actor,
    op: 'case',
    input: {
      action: 'start',
      requestId: 'req-exit-fault-s1',
      template: 'consult',
      projectPath: h.projRoot,
      brief: '验证 fault 业务退出映射',
      members: [{ id: 'a', alias: 'A', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  assert.equal(startRes.ok, true);
  const caseId = startRes.data.caseId;
  const runId = h.store.getCase(caseId).runs[0].id;

  // running 期 wait 不附 exit
  const pendingResp = await mcp.callTool('overseer_wait', {
    targets: [{ kind: 'case', caseId, segment: 1 }],
    timeoutSec: 1,
  });
  const pendingItem = pendingResp.result.structuredContent.data.items[0];
  assert.equal(pendingItem.state, 'pending');
  assert.equal(Object.hasOwn(pendingItem, 'exit'), false);

  await waitFor(() => pending.has(runId), { label: 'consult run started' });
  pending.get(runId)({ status: 'failed', reason: 'adapter_crash' });
  pending.delete(runId);
  await h.assertIdle();

  const faultResp = await mcp.callTool('overseer_wait', {
    targets: [{ kind: 'case', caseId, segment: 1 }],
    timeoutSec: 5,
  });
  const faultItem = faultResp.result.structuredContent.data.items[0];
  assert.equal(faultItem.state, 'awaiting_human', 'fault 业务退出须映射为 awaiting_human');
  assert.equal(faultResp.result.structuredContent.data.counts.awaiting_human, 1);
  assert.equal(faultResp.result.structuredContent.data.counts.error, 0);
  assert.equal(faultItem.exit.class, 'fault');
  assert.equal(faultItem.exit.reason, 'partial_failure');
  assert.equal(faultItem.exit.anchor.stage, 'consult');
  assert.ok(Array.isArray(faultItem.exit.suggestedActions) && faultItem.exit.suggestedActions.includes('resume'));

  // 1b. resume 推进至 segment 2 后查旧段 1 -> superseded 且严禁附带 segment 2 的 exit
  const resumeRes = await h.call({
    actor,
    op: 'case',
    input: {
      action: 'resume',
      requestId: 'req-exit-fault-s2',
      caseId,
      expectedRevision: h.store.getCase(caseId).revision,
    },
  });
  assert.equal(resumeRes.ok, true);
  const run2Id = await waitFor(
    () => h.store.getCase(caseId).runs.find((r) => r.segment === 2)?.id ?? null,
    { label: 'segment 2 run created' },
  );
  await waitFor(() => pending.has(run2Id), { label: 'segment 2 run started' });
  pending.get(run2Id)({ status: 'completed', reason: 'completed', result: { preview: '段2已收敛' } });
  pending.delete(run2Id);
  await h.assertIdle();

  const supResp = await mcp.callTool('overseer_wait', {
    targets: [{ kind: 'case', caseId, segment: 1 }, { kind: 'case', caseId, segment: 2 }],
    mode: 'all',
    timeoutSec: 5,
  });
  const supItem = supResp.result.structuredContent.data.items.find((i) => i.targetSegment === 1);
  const curItem = supResp.result.structuredContent.data.items.find((i) => i.targetSegment === 2);
  assert.equal(supItem.state, 'superseded');
  assert.equal(Object.hasOwn(supItem, 'exit'), false, 'superseded 旧段严禁串台新段 exit');
  assert.equal(curItem.state, 'awaiting_human');
  assert.equal(curItem.exit.class, 'converged');
  assert.equal(curItem.exit.reason, 'consult_gathered');

  // 1c. 歧义出点省略 next（consult_gathered）经 MCP overseer_case 返回结构化 suggestedActions
  const ambigResp = await mcp.callTool('overseer_case', {
    action: 'resume',
    requestId: 'req-exit-ambig-mcp',
    caseId,
    expectedRevision: h.store.getCase(caseId).revision,
  });
  assert.equal(ambigResp.result.isError, true);
  assert.equal(ambigResp.result.structuredContent.ok, false);
  assert.equal(ambigResp.result.structuredContent.error.code, ERROR_CODES.INVALID_INPUT);
  assert.equal(ambigResp.result.structuredContent.error.reason, 'ruling_direction_required');
  assert.ok(Array.isArray(ambigResp.result.structuredContent.error.suggestedActions));
  assert.ok(ambigResp.result.structuredContent.error.suggestedActions.includes('close'));
});

test('2. submit_wait 刷新权威回执 exit 并在 superseded / pending 时清除陈旧 exit，且 unresolved_runs 经 MCP 返回 unresolvedRunIds', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-sw-exit-');
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const waitHub = createWaitHub({ signalsDir });
  t.after(() => waitHub.close());
  const host = makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir });

  // 2a. superseded 清除初始陈旧 exit；pending 也清除陈旧 exit
  for (const scenario of [
    {
      name: 'superseded_clears_stale_exit',
      submitReceipt: {
        accepted: true,
        caseId: 'c-stale-1',
        requestId: 'req-stale-1',
        segment: 1,
        waitId: 'c-stale-1.s1',
        requestSegment: 1,
        requestWaitId: 'c-stale-1.s1',
        state: 'waiting',
        exit: { class: 'fault', reason: 'stale_old_exit', anchor: { stage: 'consult' }, suggestedActions: ['resume'] },
      },
      requestReceipt: {
        accepted: true,
        caseId: 'c-stale-1',
        requestId: 'req-stale-1',
        segment: 2,
        waitId: 'c-stale-1.s2',
        requestSegment: 1,
        requestWaitId: 'c-stale-1.s1',
        state: 'waiting',
        exit: { class: 'converged', reason: 'new_seg_exit', anchor: { stage: 'consult' }, suggestedActions: ['close'] },
      },
      statusData: {
        caseId: 'c-stale-1',
        segment: 2,
        waitId: 'c-stale-1.s2',
        state: 'waiting',
        exit: { class: 'converged', reason: 'new_seg_exit', segment: 2, anchor: { stage: 'consult' }, suggestedActions: ['close'] },
      },
      expectedWaitState: 'superseded',
    },
    {
      name: 'waiting_refreshes_exit_and_strips_leak',
      submitReceipt: {
        accepted: true,
        caseId: 'c-fresh-1',
        requestId: 'req-fresh-1',
        segment: 1,
        waitId: 'c-fresh-1.s1',
        requestSegment: 1,
        requestWaitId: 'c-fresh-1.s1',
        state: 'waiting',
      },
      requestReceipt: {
        accepted: true,
        caseId: 'c-fresh-1',
        requestId: 'req-fresh-1',
        segment: 1,
        waitId: 'c-fresh-1.s1',
        requestSegment: 1,
        requestWaitId: 'c-fresh-1.s1',
        state: 'waiting',
        exit: { class: 'fault', reason: 'stale_exit', anchor: { stage: 'review' }, suggestedActions: ['resume'] },
      },
      statusData: {
        caseId: 'c-fresh-1',
        segment: 1,
        waitId: 'c-fresh-1.s1',
        state: 'waiting',
        unresolvedRunIds: ['run-u1'],
        exit: {
          class: 'needs_ruling',
          reason: 'ask_human',
          segment: 1,
          anchor: { stage: 'review', question: 'SECRET_LEAK', askerMemberIds: ['rev1'] },
          suggestedActions: ['resume:rework', 'resume:review', 'close'],
        },
      },
      expectedWaitState: 'awaiting_human',
    },
  ]) {
    const mcp = await createMcpHarness(t, {
      host,
      waitHub,
      ipc: {
        async callWithMeta({ op, input }) {
          if (op === 'case') {
            return { writeDispatched: true, aborted: false, result: { ok: true, data: scenario.submitReceipt } };
          }
          if (input.view === 'request') {
            return { writeDispatched: true, aborted: false, result: { ok: true, data: scenario.requestReceipt } };
          }
          return { writeDispatched: true, aborted: false, result: { ok: true, data: scenario.statusData } };
        },
      },
    });
    const reqId = scenario.submitReceipt.requestId;
    const resp = await mcp.callTool('overseer_submit_wait', {
      action: 'start',
      requestId: reqId,
      projectId: 'proj-1',
      template: 'consult',
      brief: 'test',
      members: [{ id: 'a', profile: 'gpt-expert' }],
    });
    const data = resp.result.structuredContent.data;
    assert.equal(data.items[0].state, scenario.expectedWaitState, scenario.name);
    if (scenario.expectedWaitState === 'superseded') {
      assert.equal(Object.hasOwn(data.items[0], 'exit'), false, scenario.name);
      assert.equal(Object.hasOwn(data.receipt, 'exit'), false, scenario.name);
    } else {
      assert.deepEqual(data.items[0].exit, {
        class: 'needs_ruling',
        reason: 'ask_human',
        anchor: { stage: 'review', askerMemberIds: ['rev1'] },
        suggestedActions: ['resume:rework', 'resume:review', 'close'],
      }, scenario.name);
      assert.deepEqual(data.items[0].unresolvedRunIds, ['run-u1'], scenario.name);
      assert.deepEqual(data.receipt.exit, data.items[0].exit, scenario.name);
      assert.equal(JSON.stringify(data).includes('SECRET_LEAK'), false, scenario.name);
    }
  }

  // 2b. recover 遗留 unknown 占位 -> overseer_case(resume) 透传 unresolvedRunIds
  const h = createServiceHarness(t, {
    prefix: 'ovsr-unresolved-err-',
    instanceId: 'inst-old',
    drivers: [createFakeDriver({ id: 'agy-acp' }), createFakeDriver({ id: 'codex-gpt' })],
  });
  const actor = makeActor();
  const started = h.store.startCase({
    actor,
    kind: 'case',
    input: parseInput('case', {
      action: 'start',
      requestId: 'req-unres-1',
      projectId: 'proj-1',
      template: 'consult',
      brief: '测试 unresolved_runs 详情透传',
      members: [{ id: 'a', alias: 'A', profile: 'worker', purpose: 'research', access: 'read' }],
    }),
    project: { projectId: 'proj-1', root: h.projRoot },
    instanceId: 'inst-old',
    initialRuns: [{
      id: 'run-orphan-exit',
      memberId: 'a',
      adapter: 'agy-acp',
      purpose: 'research',
      access: 'read',
      status: 'running',
      input: { turnContext: { stage: 'consult' } },
      execution: makeExecutionSnapshot(DEFAULT_WORKERS_BY_ID.worker, 0),
    }],
  });
  h.store.recover({ instanceId: 'inst-new' });
  const rev = h.store.getCase(started.case.id).revision;
  const mcp2 = await createMcpHarness(t, {
    host,
    principal: actor,
    ipc: { call: (req) => h.service.call(req) },
    waitHub,
  });
  const errResp = await mcp2.callTool('overseer_case', {
    action: 'resume',
    requestId: 'req-unres-resume',
    caseId: started.case.id,
    expectedRevision: rev,
  });
  assert.equal(errResp.result.isError, true);
  assert.equal(errResp.result.structuredContent.error.code, ERROR_CODES.STALE_CONTROL);
  assert.equal(errResp.result.structuredContent.error.reason, 'unresolved_runs');
  assert.deepEqual(errResp.result.structuredContent.error.unresolvedRunIds, [started.runs[0].id]);
});

test('3. wait-budget 4 级降级裁剪：Step 1 保 exit 缩 summary/reason，Step 2 渐进压缩 exit，Step 3 缩最小三元组，Step 4 兜底', () => {
  const exitObj = {
    class: 'needs_ruling',
    reason: 'ask_human',
    anchor: {
      stage: 'review',
      cycle: 1,
      deliveryPostId: 101,
      solicitPostId: 102,
      broadcastPostId: 103,
      questionPostIds: [104, 105],
      askerMemberIds: ['reviewer-alpha', 'reviewer-beta'],
    },
    suggestedActions: ['resume:rework', 'resume:review', 'close'],
  };
  const makeBasePayload = ({ summaryLen = 400, aliasCount = 4 } = {}) => ({
    ok: true,
    data: {
      tool: 'overseer_wait',
      mode: 'any',
      timedOut: false,
      cancelled: false,
      items: [
        {
          ref: 'case-budget.s1',
          kind: 'case',
          state: 'awaiting_human',
          caseState: 'waiting',
          targetSegment: 1,
          currentSegment: 1,
          waitId: 'case-budget.s1',
          summary: '长'.repeat(summaryLen),
          reason: '原'.repeat(Math.floor(summaryLen / 2)),
          exit: exitObj,
          unresolvedRunIds: ['run-unresolved-1'],
        },
      ],
      aliases: Array.from({ length: aliasCount }, (_, i) => ({
        ref: `req-alias-${i}`,
        targetKey: 'case:case-budget:s1',
        caseId: 'case-budget',
        waitId: 'case-budget.s1',
        segment: 1,
      })),
      counts: { total: 1, pending: 0, settled: 0, awaiting_human: 1, superseded: 0, error: 0 },
      nextWait: null,
      advisories: [{ code: 'active_case_overlap', projectIds: ['proj-1'] }],
    },
  });

  // Step 1：压缩 summary/reason，完整保留 exit 与 unresolvedRunIds
  const full1 = makeBasePayload({ summaryLen: 600, aliasCount: 1 });
  const step1OnlyBytes = measureFullJsonRpcBytes(1, {
    ok: true,
    data: {
      ...full1.data,
      items: [{ ...full1.data.items[0], summary: '长'.repeat(40), reason: '原'.repeat(40) }],
      truncated: true,
    },
  });
  const res1 = fitWaitResponseBudget({ rpcId: 1, payload: full1, maxResponseBytes: step1OnlyBytes });
  assert.equal(res1.ok, true);
  assert.equal(res1.data.truncated, true);
  assert.deepEqual(res1.data.items[0].exit, exitObj);
  assert.deepEqual(res1.data.items[0].unresolvedRunIds, ['run-unresolved-1']);

  // Step 2b：裁 aliases/advisories 并将 exit 缩为 { class, reason }
  const full2 = makeBasePayload({ summaryLen: 200, aliasCount: 8 });
  const step2bPayload = {
    ok: true,
    data: {
      tool: 'overseer_wait',
      mode: 'any',
      timedOut: false,
      cancelled: false,
      items: [
        {
          ref: 'case-budget.s1',
          kind: 'case',
          state: 'awaiting_human',
          caseState: 'waiting',
          targetSegment: 1,
          currentSegment: 1,
          waitId: 'case-budget.s1',
          exit: { class: 'needs_ruling', reason: 'ask_human' },
          unresolvedRunIds: ['run-unresolved-1'],
        },
      ],
      aliases: [],
      counts: full2.data.counts,
      nextWait: null,
      truncated: true,
    },
  };
  const step2bBytes = measureFullJsonRpcBytes(2, step2bPayload);
  const res2 = fitWaitResponseBudget({ rpcId: 2, payload: full2, maxResponseBytes: step2bBytes });
  assert.equal(res2.ok, true);
  assert.deepEqual(res2.data.aliases, []);
  assert.equal('advisories' in res2.data, false);
  assert.deepEqual(res2.data.items[0].exit, { class: 'needs_ruling', reason: 'ask_human' });
  assert.deepEqual(WAIT_RESULT_SCHEMA.oneOf[0].properties.data.properties.items.items.properties.exit.required, ['class', 'reason']);

  // Step 3：收缩为最小 { ref, kind, state }
  const step3Payload = {
    ok: true,
    data: {
      tool: 'overseer_wait',
      mode: 'any',
      timedOut: false,
      cancelled: false,
      items: [{ ref: 'case-budget.s1', kind: 'case', state: 'awaiting_human' }],
      aliases: [],
      counts: full2.data.counts,
      nextWait: null,
      truncated: true,
    },
  };
  const res3 = fitWaitResponseBudget({ rpcId: 3, payload: full2, maxResponseBytes: measureFullJsonRpcBytes(3, step3Payload) });
  assert.equal(res3.ok, true);
  assert.deepEqual(res3.data.items, [{ ref: 'case-budget.s1', kind: 'case', state: 'awaiting_human' }]);

  // Step 4：overseer_wait 退 TOO_LARGE；submit_wait 保留最小回执
  const res4Wait = fitWaitResponseBudget({ rpcId: 4, payload: full2, maxResponseBytes: 256 });
  assert.equal(res4Wait.ok, false);
  assert.equal(res4Wait.error.code, ERROR_CODES.TOO_LARGE);
  assert.ok(NEXT_HINTS.includes(res4Wait.error.next));

  const res4Submit = fitWaitResponseBudget({
    rpcId: 4,
    payload: full2,
    isSubmitWait: true,
    submittedRequestId: 'req-sub-4',
    minimalReceipt: { requestId: 'req-sub-4', caseId: 'case-budget', segment: 1, state: 'waiting' },
    maxResponseBytes: 512,
  });
  assert.equal(res4Submit.ok, true);
  assert.equal(res4Submit.data.receipt.requestId, 'req-sub-4');
  assert.equal(res4Submit.data.receipt.caseId, 'case-budget');
});

test('4. 未来段 error 保留非空 unresolvedRunIds 且继续禁止附带 exit', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-future-seg-unres-');
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const waitHub = createWaitHub({ signalsDir });
  t.after(() => waitHub.close());
  const host = makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir });

  const ipc = {
    async call({ op, input }) {
      if (op === 'query' && input.view === 'case_status') {
        return {
          ok: true,
          data: {
            caseId: 'c-future-unres',
            state: 'waiting',
            reason: 'handle_lost',
            segment: 2,
            revision: 5,
            waitId: 'c-future-unres.s2',
            unresolvedRunIds: ['run-lost-s2'],
            exit: {
              class: 'fault',
              reason: 'handle_lost',
              anchor: { stage: 'implement' },
              segment: 2,
              revision: 5,
              activeRunCount: 0,
              unresolvedRunIds: ['run-lost-s2'],
              suggestedActions: ['release', 'resume', 'close'],
            },
          },
        };
      }
      return { ok: false, error: { code: ERROR_CODES.NOT_FOUND, message: 'unexpected' } };
    },
  };
  const mcp = await createMcpHarness(t, { host, ipc, waitHub });
  const resp = await mcp.callTool('overseer_wait', {
    targets: [{ kind: 'case', caseId: 'c-future-unres', segment: 3 }],
    mode: 'any',
    timeoutSec: 5,
  });
  const item = resp.result.structuredContent.data.items[0];
  assert.equal(item.state, 'error');
  assert.equal(item.errorCode, ERROR_CODES.INVALID_INPUT);
  assert.equal(Object.hasOwn(item, 'exit'), false, '未来段 error 严禁附带当前段 exit');
  assert.ok(
    typeof item.reason === 'string' && item.reason.includes('3') && item.reason.includes('2'),
    `未来段 error 应透传真实诊断 reason（当前：${String(item.reason)}）`,
  );
  assert.deepEqual(item.unresolvedRunIds, ['run-lost-s2'], '未来段 error 应诚实保留非空 unresolvedRunIds');
});

test('5. waitForEntriesLoop 与终核不再吞掉单次非预期编程错误', async () => {
  const boom = new TypeError('unexpected_wait_loop_bug');

  // 5a. 轮询阶段仅抛一次 TypeError 后恢复返回 settled，仍必须原样抛出
  let loopCalls = 0;
  await assert.rejects(
    () =>
      runOverseerWait({
        input: {
          targets: [{ kind: 'run', runId: 'run-boom-loop' }],
          mode: 'any',
          timeoutSec: 5,
        },
        actor: { subject: 'desktop' },
        ipc: {
          async call() {
            loopCalls += 1;
            if (loopCalls === 1) throw boom;
            return { ok: true, data: { runId: 'run-boom-loop', status: 'completed' } };
          },
        },
        waitHub: null,
        entryMonoMs: 0,
        nowMono: () => 0,
      }),
    (err) => err === boom,
  );
  assert.equal(loopCalls, 1);

  // 5b. 终核阶段 queryRunState 仅抛一次 TypeError，不得被误报为 SIDECAR_OFFLINE
  let finalRunCalls = 0;
  await assert.rejects(
    () =>
      runOverseerWait({
        input: {
          targets: [{ kind: 'run', runId: 'run-boom-final' }],
          mode: 'any',
          timeoutSec: 5,
        },
        actor: { subject: 'desktop' },
        ipc: {
          async call() {
            finalRunCalls += 1;
            if (finalRunCalls === 2) throw boom;
            return { ok: true, data: { runId: 'run-boom-final', status: 'completed' } };
          },
        },
        waitHub: null,
        entryMonoMs: 0,
        nowMono: () => 0,
      }),
    (err) => err === boom,
  );
  assert.equal(finalRunCalls, 2);

  // 5c. 终核阶段 resolveRequestQuery 仅抛一次 TypeError，不得被误报为 SIDECAR_OFFLINE
  let finalReqCalls = 0;
  await assert.rejects(
    () =>
      runOverseerWait({
        input: {
          requestIds: ['req-boom-final'],
          mode: 'any',
          timeoutSec: 5,
        },
        actor: { subject: 'desktop' },
        ipc: {
          async call({ input }) {
            if (input.view === 'request') {
              finalReqCalls += 1;
              if (finalReqCalls === 2) throw boom;
              return { ok: true, data: { requestId: 'req-boom-final', runId: 'run-boom-req', status: 'completed' } };
            }
            return { ok: true, data: { runId: 'run-boom-req', status: 'completed' } };
          },
        },
        waitHub: null,
        entryMonoMs: 0,
        nowMono: () => 0,
      }),
    (err) => err === boom,
  );
  assert.equal(finalReqCalls, 2);
});

test('6. mode=all 首次判定未来段后若目标推进至该段 waiting/ask_human，终核保留首次未来段诊断', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wait-future-reason-');
  const signalsDir = path.join(tmpDir, 'signals');
  fs.mkdirSync(signalsDir, { recursive: true });
  const waitHub = createWaitHub({ signalsDir });
  t.after(() => waitHub.close());
  const host = makeTestHost({ pluginRoot: tmpDir, pluginData: tmpDir });
  const keepAlive = setInterval(() => {}, 20);
  t.after(() => clearInterval(keepAlive));

  let caseQueries = 0;
  let runQueries = 0;
  const ipc = {
    async call({ op, input }) {
      if (op === 'query' && input.view === 'status') {
        runQueries += 1;
        // 首次轮询保持 running，触发二次轮询时 Case 已推进到段 3 且等待人工
        return { ok: true, data: { runId: 'run-sib-adv', status: runQueries === 1 ? 'running' : 'completed' } };
      }
      if (op === 'query' && input.view === 'case_status') {
        caseQueries += 1;
        if (caseQueries === 1) {
          return {
            ok: true,
            data: {
              caseId: 'c-future-adv',
              state: 'running',
              segment: 2,
              revision: 2,
              waitId: 'c-future-adv.s2',
            },
          };
        }
        return {
          ok: true,
          data: {
            caseId: 'c-future-adv',
            state: 'waiting',
            reason: 'ask_human',
            segment: 3,
            revision: 4,
            waitId: 'c-future-adv.s3',
            exit: {
              class: 'waiting',
              reason: 'ask_human',
              anchor: { stage: 'review' },
              segment: 3,
              revision: 4,
              activeRunCount: 0,
              unresolvedRunIds: [],
              suggestedActions: ['resume'],
            },
          },
        };
      }
      return { ok: false, error: { code: ERROR_CODES.NOT_FOUND, message: 'unexpected' } };
    },
  };
  const mcp = await createMcpHarness(t, { host, ipc, waitHub, waitSlowTickMs: 25 });
  const resp = await mcp.callTool('overseer_wait', {
    targets: [
      { kind: 'case', caseId: 'c-future-adv', segment: 3 },
      { kind: 'run', runId: 'run-sib-adv' },
    ],
    mode: 'all',
    timeoutSec: 5,
  });
  const caseItem = resp.result.structuredContent.data.items.find((i) => i.ref === 'c-future-adv.s3');
  assert.equal(caseItem.state, 'error');
  assert.equal(caseItem.errorCode, ERROR_CODES.INVALID_INPUT);
  assert.equal(Object.hasOwn(caseItem, 'exit'), false, '未来段 error 严禁附带 exit');
  assert.ok(
    typeof caseItem.reason === 'string' && caseItem.reason.includes('3') && caseItem.reason.includes('2'),
    `应保留首次未来段诊断（实际：${String(caseItem.reason)}）`,
  );
  assert.notEqual(caseItem.reason, 'ask_human', '不得被后续段 3 的 ask_human 覆盖');
});
