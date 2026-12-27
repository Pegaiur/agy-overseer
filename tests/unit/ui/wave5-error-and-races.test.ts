// tests/unit/ui/wave5-error-and-races.test.ts — Wave 5 UI 无损 14 字段错误透传、单源原因字典与异步竞态/Bootstrap 守卫单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOARD_TOOL_NAMES,
  lookupCaseExitReasonLabel,
  lookupControlReasonLabel,
  lookupDeliveryReasonLabel,
  lookupReviewBasisUnavailableReasonLabel,
  lookupRunReasonLabel,
  type BoardArtifactSlice,
  type BoardRunDetailProjection,
  type BoardRunProjection,
  type McpErrorResultBranch,
  type PublicErrorCode,
} from '@ovsr/protocol/ui';
import {
  createBoardController,
  createInitialBoardState,
  formatDeliveryAttemptReason,
  formatUnavailableReviewBasisReason,
  type McpAppLike,
  type McpToolResultLike,
} from '@ovsr/ui';
import { parseStructuredToolResult } from '../../../packages/ui/src/controller.ts';
import * as reasonLabelsModule from '../../../packages/ui/src/reason-labels.ts';
import { resetBoardSessionState } from '../../../packages/ui/src/state-store.ts';
import { makeCase, makeCaseDetail, makeRun } from '../../support/ui-fixtures.ts';

function makeRunDetail(base: BoardRunProjection): BoardRunDetailProjection {
  return { ...base, projectRoot: '/demo/repo', caseState: 'running', workspace: null };
}

function errRes(error: Record<string, unknown>): McpToolResultLike {
  return { isError: true, structuredContent: { ok: false, error } };
}

function sliceRes(
  partial: Partial<BoardArtifactSlice> & Pick<BoardArtifactSlice, 'kind' | 'content'>,
): McpToolResultLike {
  const data: BoardArtifactSlice = {
    runId: 'run-art',
    hidden: false,
    blindPending: false,
    offset: 0,
    nextOffset: partial.content?.length ?? 0,
    totalBytes: partial.content?.length ?? 0,
    hasMore: false,
    ...partial,
  };
  return { structuredContent: { ok: true, data } };
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test('W5-1：parseStructuredToolResult 无损解包全部 14 字段并兼容精简 mock（绝不误判 INVALID_RESPONSE）', () => {
  const fullBranch: McpErrorResultBranch = {
    code: 'BUSY',
    message: '工作区被占用',
    next: 'query_status',
    requestId: 'req-w5-14',
    reason: 'workspace_busy',
    projectId: 'proj-w5',
    checkoutRoot: '/repo/demo',
    accepted: false,
    candidates: ['/repo/a', '/repo/b'],
    conflictingRunIds: ['run-conflict-1', 'run-conflict-2'],
    conflictingCaseIds: ['case-conflict-1'],
    alternatives: ['alt-1'],
    suggestedActions: ['query_status', 'stop'],
    unresolvedRunIds: ['run-unk-1'],
  };

  const fullRes = parseStructuredToolResult(
    errRes({ ...fullBranch, extraSecretKey: 'must-be-stripped' }),
  );
  assert.equal(fullRes.ok, false);
  if (!fullRes.ok) {
    assert.equal(fullRes.errorCode, 'BUSY');
    assert.equal(fullRes.errorMessage, '工作区被占用');
    assert.deepEqual(fullRes.error, fullBranch);
    assert.equal(
      Object.prototype.hasOwnProperty.call(fullRes.error ?? {}, 'extraSecretKey'),
      false,
      '越界字段不得透入 Partial<McpErrorResultBranch>',
    );
  }

  // 兼容既有测试精简 mock：缺 next 或非规范测试码（ERR / TRANSIENT / UNKNOWN）绝不误判为 INVALID_RESPONSE
  for (const mockCode of ['ERR', 'TRANSIENT', 'UNKNOWN'] as const) {
    const mockRes = parseStructuredToolResult(errRes({ code: mockCode, message: `mock ${mockCode}` }));
    assert.equal(mockRes.ok, false);
    if (!mockRes.ok) {
      assert.equal(mockRes.errorCode, mockCode);
      assert.equal(mockRes.errorMessage, `mock ${mockCode}`);
      assert.notEqual(mockRes.errorCode, 'INVALID_RESPONSE');
      assert.equal(mockRes.error?.message, `mock ${mockCode}`);
      assert.equal(mockRes.error?.code, undefined);
    }
  }

  // 公开错误码类型重导出自 @ovsr/protocol/ui 可静态约束
  const publicCode: PublicErrorCode = 'STALE_CONTROL';
  const minimalPublic = parseStructuredToolResult({
    structuredContent: { ok: false, error: { code: publicCode, message: 'rev changed' } },
  });
  assert.equal(minimalPublic.ok, false);
  if (!minimalPublic.ok) {
    assert.equal(minimalPublic.errorCode, 'STALE_CONTROL');
    assert.equal(minimalPublic.error?.code, 'STALE_CONTROL');
  }
});

test('W5-2：stopCase / stopRun / openScene 消费 STALE_CONTROL 细因、BUSY 冲突 ID 与公开 write_uncertain 指引', async () => {
  const stopQueue: McpToolResultLike[] = [
    errRes({ code: 'STALE_CONTROL', message: 'revision mismatch', next: 'query_status', reason: 'revision_mismatch' }),
    errRes({ code: 'STALE_CONTROL', message: 'already closed', next: 'query_status', reason: 'case_already_closed' }),
    errRes({
      code: 'STALE_CONTROL',
      message: 'unresolved unknown runs',
      next: 'query_status',
      reason: 'unresolved_runs',
      unresolvedRunIds: ['run-unk-77'],
    }),
    errRes({ code: 'STALE_CONTROL', message: 'already terminal', next: 'query_status', reason: 'run_already_terminal' }),
    errRes({
      code: 'BUSY',
      message: 'busy',
      next: 'query_status',
      reason: 'workspace_busy',
      conflictingRunIds: ['run-busy-1'],
      conflictingCaseIds: ['case-busy-2'],
    }),
    errRes({
      code: 'INTERNAL_ERROR',
      message: 'write uncertain',
      next: 'query_request',
      reason: 'write_uncertain',
      requestId: 'req-stop-uncertain-1',
    }),
  ];

  const openSceneQueue: McpToolResultLike[] = [
    errRes({ code: 'INTERNAL_ERROR', message: 'scene write uncertain', next: 'query_status', reason: 'write_uncertain' }),
    errRes({ code: 'BUSY', message: 'scene busy', next: 'query_status', conflictingRunIds: ['run-scene-busy'] }),
  ];

  let stopCalls = 0;
  let openSceneCalls = 0;
  const activeCase = makeCase({ caseId: 'case-err-1', state: 'running', revision: 3, activeRunCount: 1 });
  const activeRun = makeRun({ runId: 'run-err-1', caseId: 'case-err-1', status: 'running', canStop: true });

  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        return { structuredContent: { ok: true, data: { runs: [activeRun], cases: [activeCase] } } };
      }
      if (name === 'overseer_board_detail') {
        return {
          structuredContent: {
            ok: true,
            data: typeof args['caseId'] === 'string' ? makeCaseDetail(activeCase) : makeRunDetail(activeRun),
          },
        };
      }
      if (name === 'overseer_stop') {
        stopCalls += 1;
        return stopQueue.shift()!;
      }
      if (name === 'overseer_open_scene') {
        openSceneCalls += 1;
        return openSceneQueue.shift()!;
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });
  await controller.refreshList();

  // 1. revision_mismatch
  await controller.stopCase('case-err-1');
  assert.equal(stopCalls, 1, 'STALE_CONTROL 严禁自动重发');
  const b1 = controller.getSnapshot().errorBanner ?? '';
  assert.ok(b1.includes('STALE_CONTROL') && b1.includes(lookupControlReasonLabel('revision_mismatch')!));

  // 2. case_already_closed
  await controller.stopCase('case-err-1');
  assert.equal(stopCalls, 2);
  const b2 = controller.getSnapshot().errorBanner ?? '';
  assert.ok(b2.includes('STALE_CONTROL') && b2.includes(lookupControlReasonLabel('case_already_closed')!));

  // 3. unresolved_runs + unresolvedRunIds
  await controller.stopCase('case-err-1');
  assert.equal(stopCalls, 3);
  const b3 = controller.getSnapshot().errorBanner ?? '';
  assert.ok(
    b3.includes('STALE_CONTROL') &&
      b3.includes(lookupControlReasonLabel('unresolved_runs')!) &&
      b3.includes('run-unk-77'),
  );

  // 4. stopRun: run_already_terminal（选中该 Run 时静默刷新详情也不得覆盖错误提示）
  await controller.selectRun('run-err-1');
  await controller.stopRun('run-err-1');
  assert.equal(stopCalls, 4);
  const b4 = controller.getSnapshot().errorBanner ?? '';
  assert.ok(b4.includes('STALE_CONTROL') && b4.includes(lookupControlReasonLabel('run_already_terminal')!));

  // 5. stopCase: BUSY + conflictingRunIds + conflictingCaseIds
  await controller.stopCase('case-err-1');
  assert.equal(stopCalls, 5);
  const b5 = controller.getSnapshot().errorBanner ?? '';
  assert.ok(
    b5.includes('BUSY') &&
      b5.includes(lookupControlReasonLabel('workspace_busy')!) &&
      b5.includes('run-busy-1') &&
      b5.includes('case-busy-2'),
  );

  // 6. stopRun: 公开 reason === 'write_uncertain' + requestId + query_request
  await controller.stopRun('run-err-1');
  assert.equal(stopCalls, 6, 'write_uncertain 严禁自动重试');
  const b6 = controller.getSnapshot().errorBanner ?? '';
  assert.ok(
    b6.includes(lookupControlReasonLabel('write_uncertain')!) &&
      b6.includes('req-stop-uncertain-1') &&
      b6.includes('query_request'),
  );

  // 7. openScene: 无 requestId 的公开 write_uncertain -> 仅指引 query_status，严禁提示 query_request
  await controller.openScene({ runId: 'run-err-1' });
  assert.equal(openSceneCalls, 1);
  const b7 = controller.getSnapshot().errorBanner ?? '';
  assert.ok(b7.includes(lookupControlReasonLabel('write_uncertain')!) && b7.includes('query_status'));
  assert.equal(b7.includes('query_request'), false);

  // 8. openScene: BUSY + conflictingRunIds
  await controller.openScene({ caseId: 'case-err-1' });
  assert.equal(openSceneCalls, 2);
  const b8 = controller.getSnapshot().errorBanner ?? '';
  assert.ok(b8.includes('BUSY') && b8.includes('run-scene-busy'));
});

test('W5-3：loadMorePaged 双侧遇 stale_cursor 同步清游标与尾页标志、推进分页代次并刷首屏，后续续翻不被阻断', async () => {
  const listCalls: Array<Record<string, unknown>> = [];
  let runStaleHit = false;
  let caseStaleHit = false;

  const r1 = makeRun({ runId: 'r-p1' });
  const r2 = makeRun({ runId: 'r-p2' });
  const r3 = makeRun({ runId: 'r-p3' });
  const c1 = makeCase({ caseId: 'c-p1' });
  const c2 = makeCase({ caseId: 'c-p2' });
  const c3 = makeCase({ caseId: 'c-p3' });

  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      assert.equal(name, 'overseer_board_list');
      listCalls.push(args);

      if (args['casesCursor'] === 'c-cur-1') {
        return { structuredContent: { ok: true, data: { runs: [], cases: [c2], casesNextCursor: 'c-cur-stale' } } };
      }
      if (args['casesCursor'] === 'c-cur-stale') {
        caseStaleHit = true;
        return errRes({ code: 'STALE_CONTROL', message: 'case cursor stale', next: 'query_status', reason: 'stale_cursor' });
      }
      if (args['casesCursor'] === 'c-cur-fresh') {
        return { structuredContent: { ok: true, data: { runs: [], cases: [c3], casesNextCursor: null } } };
      }
      if (args['cursor'] === 'r-cur-1') {
        return { structuredContent: { ok: true, data: { runs: [r2], cases: [], nextCursor: 'r-cur-stale' } } };
      }
      if (args['cursor'] === 'r-cur-stale') {
        runStaleHit = true;
        return errRes({ code: 'STALE_CONTROL', message: 'run cursor stale', next: 'query_status', reason: 'stale_cursor' });
      }
      if (args['cursor'] === 'r-cur-fresh') {
        return { structuredContent: { ok: true, data: { runs: [r3], cases: [], nextCursor: null } } };
      }
      return {
        structuredContent: {
          ok: true,
          data: {
            runs: [r1],
            cases: [c1],
            nextCursor: runStaleHit ? 'r-cur-fresh' : 'r-cur-1',
            casesNextCursor: caseStaleHit ? 'c-cur-fresh' : 'c-cur-1',
          },
        },
      };
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });

  await controller.refreshList();
  assert.equal(await controller.loadMoreCases(), true);
  assert.equal(await controller.loadMoreRuns(), true);
  assert.equal(state.hasLoadedRunTail, true);
  assert.equal(state.hasLoadedCaseTail, true);

  // 1. runs 侧命中 stale_cursor：清 runs 尾页标志 + 清旧游标 + 推 runPageEpoch + 刷首屏，不影响 cases 侧
  const runEpochBefore = state.runPageEpoch;
  const caseEpochBefore = state.casePageEpoch;
  assert.equal(await controller.loadMoreRuns(), false);
  assert.equal(state.runPageEpoch, runEpochBefore + 1);
  assert.equal(state.casePageEpoch, caseEpochBefore);
  assert.equal(state.hasLoadedRunTail, false, '必须清除 runs 尾页标志防止 state-merge.ts 锁死游标');
  assert.equal(state.nextCursor, 'r-cur-fresh');
  assert.equal(state.hasLoadedCaseTail, true);
  assert.equal(state.casesNextCursor, 'c-cur-stale');
  assert.ok((controller.getSnapshot().errorBanner ?? '').includes(lookupControlReasonLabel('stale_cursor')!));

  // runs 立即用刷新后的新游标续翻成功
  assert.equal(await controller.loadMoreRuns(), true);
  assert.deepEqual(state.runs.map((r) => r.runId), ['r-p1', 'r-p3']);
  assert.equal(controller.getSnapshot().errorBanner, null);

  // 2. cases 侧命中 stale_cursor：清 cases 尾页标志 + 推 casePageEpoch + 刷首屏并恢复续翻
  const caseEpochBefore2 = state.casePageEpoch;
  assert.equal(await controller.loadMoreCases(), false);
  assert.equal(state.casePageEpoch, caseEpochBefore2 + 1);
  assert.equal(state.hasLoadedCaseTail, false);
  assert.equal(state.casesNextCursor, 'c-cur-fresh');
  assert.equal(await controller.loadMoreCases(), true);
  assert.deepEqual(state.cases.map((c) => c.caseId), ['c-p1', 'c-p3']);
  assert.equal(listCalls.some((c) => c['cursor'] === 'r-cur-fresh'), true);
  assert.equal(listCalls.some((c) => c['casesCursor'] === 'c-cur-fresh'), true);
});

test('W5-4：reason-labels.ts 消除 4 张手写映射表直连 @ovsr/protocol/ui，保留 ask_human 域差异与交付括号后缀', () => {
  const exportsObj = reasonLabelsModule as Record<string, unknown>;
  for (const deletedTable of [
    'UNAVAILABLE_REASON_LABELS',
    'DELIVERY_REASON_LABELS',
    'CASE_EXIT_REASON_LABELS',
    'RUN_REASON_LABELS',
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(exportsObj, deletedTable),
      false,
      `reason-labels.ts 不得再保留手写表 ${deletedTable}`,
    );
  }

  // 展示域差异：ask_human 在 case_exit 与 delivery 下语义不同
  assert.equal(reasonLabelsModule.formatCaseExitReasonLabel('ask_human'), lookupCaseExitReasonLabel('ask_human'));
  assert.equal(reasonLabelsModule.formatCaseExitReasonLabel('ask_human'), '等待人工回复');
  assert.equal(formatDeliveryAttemptReason('ask_human'), `${lookupDeliveryReasonLabel('ask_human')}（ask_human）`);
  assert.equal(formatDeliveryAttemptReason('ask_human'), '触发人工介入（ask_human）');

  // 其余单源贯通校验
  assert.equal(reasonLabelsModule.formatRunReasonLabel('stop_proof_incomplete'), lookupRunReasonLabel('stop_proof_incomplete'));
  assert.equal(
    formatUnavailableReviewBasisReason('comparison_diff_truncated'),
    lookupReviewBasisUnavailableReasonLabel('comparison_diff_truncated'),
  );
  assert.equal(reasonLabelsModule.lookupUiControlReasonLabel('write_uncertain'), lookupControlReasonLabel('write_uncertain'));
});

test('W5-5：loadArtifactSlice 缓存槽凭据防竞态（去重、reset=true 先保正文与失败复原、旧请求成功/失败与会话切换严禁回写）', async () => {
  const pending: Array<{
    readonly args: Record<string, unknown>;
    readonly gate: ReturnType<typeof deferred<McpToolResultLike>>;
  }> = [];

  const app: McpAppLike = {
    callServerTool({ arguments: rawArgs }): Promise<McpToolResultLike> {
      const gate = deferred<McpToolResultLike>();
      pending.push({ args: (rawArgs ?? {}) as Record<string, unknown>, gate });
      return gate.promise;
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });

  // 1. 首次加载成功；reset=false 且 loading=true 时严格去重
  const p1 = controller.loadArtifactSlice('run-art', 'report', false);
  const p1Dup = controller.loadArtifactSlice('run-art', 'report', false);
  assert.equal(pending.length, 1, 'loading=true 且 reset=false 必须去重');
  pending[0]!.gate.resolve(sliceRes({ kind: 'report', offset: 0, nextOffset: 10, totalBytes: 20, hasMore: true, content: 'CHUNK_OLD' }));
  await Promise.all([p1, p1Dup]);
  assert.equal(state.artifactBuffers.get('run-art:report')?.content, 'CHUNK_OLD');

  // 2. 发起续页（req2）与 reset=true（req3）及更新 reset=true（req4）：请求发出前保留原正文/游标/totalBytes/hasMore
  const p2 = controller.loadArtifactSlice('run-art', 'report', false);
  assert.equal(pending[1]!.args['offset'], 10);

  const p3 = controller.loadArtifactSlice('run-art', 'report', true);
  assert.equal(pending[2]!.args['offset'], 0);
  const midSlot = state.artifactBuffers.get('run-art:report');
  assert.equal(midSlot?.loading, true);
  assert.equal(midSlot?.error, null);
  assert.equal(midSlot?.content, 'CHUNK_OLD', 'reset=true 在途期必须保留原正文');
  assert.equal(midSlot?.nextOffset, 10);
  assert.equal(midSlot?.totalBytes, 20);
  assert.equal(midSlot?.hasMore, true);

  const p4 = controller.loadArtifactSlice('run-art', 'report', true);
  assert.equal(pending.length, 4);

  // 旧请求 req2 迟到成功、req3 迟到失败 -> 均与最新缓存槽凭据不符，静默丢弃绝不回写！
  pending[1]!.gate.resolve(sliceRes({ kind: 'report', offset: 10, nextOffset: 20, totalBytes: 20, hasMore: false, content: '_STALE' }));
  pending[2]!.gate.resolve(errRes({ code: 'ERR', message: 'stale fail must not leak' }));
  await Promise.all([p2, p3]);
  assert.equal(state.artifactBuffers.get('run-art:report')?.loading, true);
  assert.equal(state.artifactBuffers.get('run-art:report')?.content, 'CHUNK_OLD');
  assert.equal(state.artifactBuffers.get('run-art:report')?.error, null);

  // 当前最新 req4 失败 -> 复原 loading=false、保留原正文/游标并展示 error
  pending[3]!.gate.resolve(errRes({ code: 'SIDECAR_OFFLINE', message: 'reset failed' }));
  await p4;
  const afterFail = state.artifactBuffers.get('run-art:report');
  assert.equal(afterFail?.loading, false);
  assert.equal(afterFail?.content, 'CHUNK_OLD', 'reset=true 失败必须保留既有正文');
  assert.equal(afterFail?.nextOffset, 10);
  assert.equal(afterFail?.totalBytes, 20);
  assert.equal(afterFail?.hasMore, true);
  assert.equal(afterFail?.error, 'reset failed');

  // 3. 再次 reset=true（req5）成功返回真实末页（nextOffset: null）-> 原子替换，随后重载失败必须完整保留 nextOffset === null
  const p5 = controller.loadArtifactSlice('run-art', 'report', true);
  pending[4]!.gate.resolve(sliceRes({ kind: 'report', offset: 0, nextOffset: null, totalBytes: 9, hasMore: false, content: 'CHUNK_NEW' }));
  await p5;
  const afterSuccess = state.artifactBuffers.get('run-art:report');
  assert.equal(afterSuccess?.loading, false);
  assert.equal(afterSuccess?.content, 'CHUNK_NEW');
  assert.equal(afterSuccess?.nextOffset, null);
  assert.equal(afterSuccess?.totalBytes, 9);
  assert.equal(afterSuccess?.hasMore, false);
  assert.equal(afterSuccess?.error, null);

  const p5b = controller.loadArtifactSlice('run-art', 'report', true);
  assert.equal(state.artifactBuffers.get('run-art:report')?.nextOffset, null, '真实末页重载在途期不得把 null 游标改写为 0');
  pending[5]!.gate.resolve(errRes({ code: 'SIDECAR_OFFLINE', message: 'last page reload failed' }));
  await p5b;
  const afterLastPageFail = state.artifactBuffers.get('run-art:report');
  assert.equal(afterLastPageFail?.loading, false);
  assert.equal(afterLastPageFail?.content, 'CHUNK_NEW');
  assert.equal(afterLastPageFail?.nextOffset, null, '真实末页重载失败后仍必须保留 nextOffset === null');
  assert.equal(afterLastPageFail?.hasMore, false);

  // 4. 会话切换清空缓存（即使原 instanceId/conversationId 均为 null）后，在途成功与失败均不得回写
  const p6 = controller.loadArtifactSlice('run-art', 'diff', true);
  const p7 = controller.loadArtifactSlice('run-art', 'report', true);
  resetBoardSessionState(state);
  assert.equal(state.artifactBuffers.size, 0);

  pending[6]!.gate.resolve(sliceRes({ kind: 'diff', content: 'LEAK_DIFF' }));
  pending[7]!.gate.resolve(errRes({ code: 'ERR', message: 'LEAK_ERR' }));
  await Promise.all([p6, p7]);
  assert.equal(state.artifactBuffers.size, 0, '会话重置清空缓存后旧请求成功/失败均严禁回写');
});

test('W5-7：静默轮询及其关联详情刷新不得清除 write_uncertain 核实指引与 requestId，仅显式关闭或手动刷新清除', async () => {
  const listGate = deferred<McpToolResultLike>();
  const detailGate = deferred<McpToolResultLike>();
  let listCalls = 0;

  const caseBefore = makeCase({
    caseId: 'c-sticky',
    state: 'running',
    revision: 3,
    activeRunCount: 1,
    updatedAt: '2026-12-27T00:00:01.000Z',
  });
  const caseAfter = makeCase({
    caseId: 'c-sticky',
    state: 'running',
    revision: 4,
    activeRunCount: 1,
    updatedAt: '2026-12-27T00:00:05.000Z',
  });

  const app: McpAppLike = {
    callServerTool({ name }): Promise<McpToolResultLike> {
      if (name === BOARD_TOOL_NAMES.list) {
        listCalls += 1;
        if (listCalls === 1) return listGate.promise;
        return Promise.resolve({
          structuredContent: { ok: true, data: { runs: [], cases: [caseAfter], nextCursor: null, casesNextCursor: null } },
        });
      }
      if (name === BOARD_TOOL_NAMES.detail) {
        return detailGate.promise;
      }
      if (name === BOARD_TOOL_NAMES.stop) {
        return Promise.resolve(
          errRes({
            code: 'INTERNAL_ERROR',
            reason: 'write_uncertain',
            next: 'query_request',
            requestId: 'req-sticky-999',
            message: '写后连接断开',
          }),
        );
      }
      return Promise.resolve({ structuredContent: { ok: true, data: {} } });
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  state.cases = [caseBefore];
  state.selected = { kind: 'case', id: 'c-sticky' };
  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });

  // 1. 静默轮询先发出并在途
  const pollPromise = controller.refreshList({ silent: true });
  // 2. 在途期间用户触发 stopCase 并收到 write_uncertain + requestId
  await controller.stopCase('c-sticky');
  assert.ok(state.errorBanner?.includes('req-sticky-999'));
  assert.equal(state.errorBannerSticky, true);

  // 3. 旧静默轮询成功返回，并触发选中 Case 关联详情刷新 -> 均不得清除核实指引
  listGate.resolve({
    structuredContent: { ok: true, data: { runs: [], cases: [caseAfter], nextCursor: null, casesNextCursor: null } },
  });
  await pollPromise;
  detailGate.resolve({ structuredContent: { ok: true, data: makeCaseDetail(caseAfter) } });
  await new Promise((r) => setTimeout(r, 10));

  assert.ok(state.errorBanner?.includes('req-sticky-999'), '静默轮询及关联详情刷新绝不能抹掉 write_uncertain 与 requestId');
  assert.equal(state.errorBannerSticky, true);

  // 4. 用户显式点击关闭或执行手动非静默刷新 -> 正常清除
  await controller.refreshList({ silent: false });
  assert.equal(state.errorBanner, null);
  assert.equal(state.errorBannerSticky, false);
});

test('W5-8：非粘滞新错误覆写必清零 errorBannerSticky，且静默详情在途期间产生粘滞指引后失败也不覆盖', async () => {
  let failNextList = false;
  let failNextDetail = false;
  let staleCursorNext = false;
  let gatedDetail: ReturnType<typeof deferred<McpToolResultLike>> | null = null;
  let stopRequestId = 'req-sticky-reset';
  let caseRev = 3;

  const currentCase = () =>
    makeCase({
      caseId: 'c-sticky-2',
      state: 'running',
      revision: caseRev,
      activeRunCount: 1,
      updatedAt: `2026-12-27T00:00:0${caseRev}.000Z`,
    });

  const app: McpAppLike = {
    callServerTool({ name, arguments: args }): Promise<McpToolResultLike> {
      if (name === BOARD_TOOL_NAMES.stop) {
        return Promise.resolve(
          errRes({
            code: 'INTERNAL_ERROR',
            reason: 'write_uncertain',
            next: 'query_request',
            requestId: stopRequestId,
            message: '写后连接断开',
          }),
        );
      }
      if (name === BOARD_TOOL_NAMES.list) {
        if (staleCursorNext && args?.['cursor']) {
          staleCursorNext = false;
          return Promise.resolve(
            errRes({
              code: 'STALE_CONTROL',
              reason: 'stale_cursor',
              message: 'cursor expired',
            }),
          );
        }
        if (failNextList) {
          failNextList = false;
          return Promise.resolve(errRes({ code: 'INTERNAL_ERROR', message: '筛选临时失败' }));
        }
        return Promise.resolve({
          structuredContent: {
            ok: true,
            data: {
              runs: [],
              cases: [currentCase()],
              nextCursor: 'cur-run-1',
              casesNextCursor: null,
            },
          },
        });
      }
      if (name === BOARD_TOOL_NAMES.detail) {
        if (gatedDetail) {
          const gate = gatedDetail;
          gatedDetail = null;
          return gate.promise;
        }
        if (failNextDetail) {
          failNextDetail = false;
          return Promise.resolve(errRes({ code: 'INTERNAL_ERROR', message: '详情临时失败' }));
        }
        return Promise.resolve({
          structuredContent: { ok: true, data: makeCaseDetail(currentCase()) },
        });
      }
      return Promise.resolve({ structuredContent: { ok: true, data: {} } });
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  state.cases = [currentCase()];
  state.nextCursor = 'cur-run-1';
  state.selected = { kind: 'case', id: 'c-sticky-2' };
  const controller = createBoardController({ app, state, onRender: () => {}, isDisposed: () => false });

  // 1. 触发 write_uncertain -> 粘滞位为 true
  await controller.stopCase('c-sticky-2');
  assert.ok(state.errorBanner?.includes('req-sticky-reset'));
  assert.equal(state.errorBannerSticky, true);

  // 2. 静默轮询推进版本并触发关联详情刷新失败 -> 保留粘滞核实指引，详情错落入 detailError
  caseRev = 4;
  failNextDetail = true;
  await controller.refreshList({ silent: true });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(state.errorBanner?.includes('req-sticky-reset'));
  assert.equal(state.errorBannerSticky, true);
  assert.ok(controller.getSnapshot().detailError?.includes('详情临时失败'));

  // 3. 用户显式触发筛选且失败 -> 覆写为普通非粘滞错并清零 errorBannerSticky
  failNextList = true;
  await controller.updateFilters({ adapter: 'codex-gpt' });
  assert.ok(state.errorBanner?.includes('筛选临时失败'));
  assert.equal(state.errorBannerSticky, false);

  // 4. 后续静默轮询成功 -> 非粘滞普通错可正常自动消退
  await controller.refreshList({ silent: true });
  assert.equal(state.errorBanner, null);
  assert.equal(state.errorBannerSticky, false);

  // 5. 再次进入粘滞态后，用户触发分页 stale_cursor -> 必清零 errorBannerSticky
  await controller.stopCase('c-sticky-2');
  assert.equal(state.errorBannerSticky, true);
  staleCursorNext = true;
  await controller.loadMoreRuns();
  assert.ok(controller.getSnapshot().errorBanner?.includes('STALE_CONTROL'));
  assert.equal(state.errorBannerSticky, false);
  await controller.refreshList({ silent: true });
  assert.equal(controller.getSnapshot().errorBanner, null);

  // 6. 静默轮询提交瞬间无粘滞态 -> 关联详情请求在途期间产生 write_uncertain -> 迟到详情失败绝不覆盖核实指引
  caseRev = 5;
  const detailGate = deferred<McpToolResultLike>();
  gatedDetail = detailGate;
  await controller.refreshList({ silent: true });
  stopRequestId = 'req-in-flight-detail';
  await controller.stopCase('c-sticky-2');
  assert.ok(controller.getSnapshot().errorBanner?.includes('req-in-flight-detail'));
  assert.equal(state.errorBannerSticky, true);
  detailGate.resolve(errRes({ code: 'INTERNAL_ERROR', message: '迟到静默详情失败' }));
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(controller.getSnapshot().errorBanner?.includes('req-in-flight-detail'));
  assert.equal(state.errorBannerSticky, true);
  assert.ok(controller.getSnapshot().detailError?.includes('迟到静默详情失败'));
});

test('W5-6：handleBootstrapResult 最小结构守卫验收 board-service.ts 精简返回、拒收无关工具并保持 fullListReceived 保护', () => {
  let renderCount = 0;
  const state = createInitialBoardState();
  const controller = createBoardController({
    app: {},
    state,
    onRender: () => {
      renderCount += 1;
    },
    isDisposed: () => false,
  });

  // 1. 拒绝其他工具返回（overseer_stop / open_scene / board_detail run / board_detail case / artifact / query / 畸形载荷）
  const unrelatedResults: McpToolResultLike[] = [
    { structuredContent: { ok: true, data: { stopped: true, requestId: 'req-1' } } },
    { structuredContent: { ok: true, data: { scene: { kind: 'workspace', opened: true, label: '工作区', copyId: '/repo' } } } },
    { structuredContent: { ok: true, data: makeRunDetail(makeRun({ runId: 'r-only' })) } },
    { structuredContent: { ok: true, data: makeCaseDetail(makeCase({ caseId: 'c-detail-only' })) } },
    { structuredContent: { ok: true, data: { kind: 'report', runId: 'r-1', content: 'hi', hasMore: false } } },
    { structuredContent: { ok: true, data: { projects: [], workspaces: [] } } },
    { structuredContent: { ok: true, data: { runs: [], cases: [] } } },
    { structuredContent: { ok: true, data: { bootstrapOnly: true, runs: [{ bad: 1 }], cases: [] } } },
    { structuredContent: { ok: true, data: { bootstrapOnly: 'true', runs: [], cases: [] } } },
  ];

  for (const raw of unrelatedResults) {
    controller.handleBootstrapResult(raw);
  }
  assert.equal(renderCount, 0, '无关或畸形工具结果严禁触发看板刷新');
  assert.equal(state.bootstrapReceived, false);
  assert.equal(state.fullListReceived, false);

  // 2. 精确验收 board-service.ts:177-197 handleOpenBoard 真实精简返回结构（无 casesNextCursor）
  controller.handleBootstrapResult({
    structuredContent: {
      ok: true,
      data: {
        instanceId: 'inst-open-board',
        conversationId: 'conv-open-1',
        asOf: '2026-12-27T00:00:00.000Z',
        workspaces: [],
        worktreeBuffer: { total: 0 },
        activeCount: 1,
        activeRunCount: 1,
        activeCaseCount: 1,
        waitingCaseCount: 0,
        unresolvedUnknownCount: 0,
        totalRunCount: 1,
        totalCaseCount: 1,
        hasConversationContext: true,
        runs: [makeRun({ runId: 'r-boot-1', caseId: 'c-boot-1' })],
        cases: [makeCase({ caseId: 'c-boot-1' })],
        bootstrapOnly: true,
        nextCursor: null,
        blockedBy: [],
        workers: [],
        workerWarnings: [],
        workersStatus: 'ok',
        driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
      },
    },
  });
  assert.equal(renderCount, 1);
  assert.equal(state.bootstrapReceived, true);
  assert.equal(state.fullListReceived, false);
  assert.deepEqual(state.runs.map((r) => r.runId), ['r-boot-1']);

  // 3. 完整列表到达后保持 fullListReceived 保护：迟到合法 bootstrapOnly: true 必须被忽略
  state.fullListReceived = true;
  controller.handleBootstrapResult({
    structuredContent: {
      ok: true,
      data: {
        instanceId: 'inst-open-board',
        conversationId: 'conv-open-1',
        asOf: '2026-12-26T23:59:00.000Z',
        runs: [makeRun({ runId: 'r-late-boot' })],
        cases: [],
        bootstrapOnly: true,
        nextCursor: null,
      },
    },
  });
  assert.equal(renderCount, 1, 'fullListReceived=true 后迟到 bootstrap 必须被忽略');
  assert.deepEqual(state.runs.map((r) => r.runId), ['r-boot-1']);
});
