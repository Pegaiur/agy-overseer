// tests/unit/mcp/wait-budget.test.mjs — fitWaitResponseBudget 4 级降级裁剪纯函数单元测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { fitWaitResponseBudget, measureFullJsonRpcBytes } from '../../../src/mcp/wait-budget.mjs';
import { ERROR_CODES, NEXT_HINTS, WAIT_RESULT_SCHEMA } from '../../../src/shared/contract.mjs';

test('wait-budget 4 级降级裁剪：Step 1 保 exit 缩 summary/reason，Step 2 渐进压缩 exit，Step 3 缩最小三元组，Step 4 兜底', () => {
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
