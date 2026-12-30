// tests/unit/sidecar/wave1-settlement-guard.test.ts — Wave 1 结算守卫单测（B3 getter 现读与 B5 重试现读停止标志）
import assert from 'node:assert/strict';
import test from 'node:test';
import { DriverRegistry } from '@ovsr/drivers';
import { projectBoardRun } from '../../../packages/store/src/board-projection.ts';
import { queryListRunsView } from '../../../packages/store/src/queries-views.ts';
import { resolveSettlementPreviews } from '../../../packages/sidecar/src/settlement-diagnostics.ts';
import {
  commitSingleOutcomeWithGuard,
  executeSettlementWithGuard,
} from '../../../packages/sidecar/src/settlement-guard.ts';
import { settleMultiMemberRun } from '../../../packages/sidecar/src/case-engine-multi.ts';

test('Wave 1（B4 回归）：DriverRegistry.disposeAll 并发触发所有适配器 dispose，慢 AGY 停稳绝不延迟 Codex 同步置位', async () => {
  const order: string[] = [];
  let releaseAgy!: () => void;
  const agyGate = new Promise<void>((r) => { releaseAgy = r; });

  const reg = new DriverRegistry({ enableProbeCache: false });
  reg.registerAdapter({
    id: 'agy-acp',
    label: 'Slow AGY',
    transport: 'fake',
    implemented: true,
    capabilities: { stop: 'process' },
    async start() { throw new Error('unused'); },
    async dispose() {
      order.push('agy_start');
      await agyGate;
      order.push('agy_done');
    },
  });
  reg.registerAdapter({
    id: 'codex-gpt',
    label: 'Fast Codex',
    transport: 'fake',
    implemented: true,
    capabilities: { stop: 'external' },
    async start() { throw new Error('unused'); },
    async dispose() {
      order.push('codex_disposed');
    },
  });

  const task = reg.disposeAll();
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(order.includes('codex_disposed'), 'Codex dispose 必须在 AGY 停稳前即并发执行');
  assert.ok(!order.includes('agy_done'));
  releaseAgy();
  await task;
  assert.ok(order.includes('agy_done'));
});

test('Wave 1（B3 回归）：DB 持续不可写时从 knownInlineParentRunId getter 现读最新父 Run ID 并立即通知父方', async () => {
  let discoveredParentId: string | null = null;
  const notified: Array<{ childRunId: string; parentRunId: string; status: string; reason: string }> = [];

  const res = await executeSettlementWithGuard<null>({
    runId: 'run-child-b3',
    caseId: 'case-b3',
    segment: 1,
    instanceId: 'sc-b3',
    store: {
      commitSettlementFallback() {
        throw new Error('disk_readonly');
      },
    } as never,
    signals: {} as never,
    enqueueRunOp: async (_runId, op) => op(),
    retryBackoffMs: 0,
    get knownInlineParentRunId() {
      return discoveredParentId;
    },
    onInlineChildFallback: (info) => {
      notified.push(info);
    },
    attempt: () => {
      // 模拟首次 attempt 内部才查到父 Run ID，随后主事务失败
      discoveredParentId = 'run-parent-b3';
      throw new Error('primary_write_failed');
    },
  });

  assert.equal(res.kind, 'unwritable');
  assert.deepEqual(notified, [
    {
      childRunId: 'run-child-b3',
      parentRunId: 'run-parent-b3',
      status: 'unknown',
      reason: 'settlement_failed',
    },
  ]);
});

test('Sidecar 单源结算预览：回落 rawReport 剥离顶层 ovsr-action，保 180/400 上限与 inline fullReportText 语义', async () => {
  const trailingFence = '```ovsr-action\n{"action":"complete"}\n```';

  // 1. resolveSettlementPreviews 纯函数边界
  const shortFallback = resolveSettlementPreviews({ rawReport: `短报告\n\n${trailingFence}` });
  assert.equal(shortFallback.summary, '短报告');
  assert.equal(shortFallback.preview, '短报告');

  const pureFenceFallback = resolveSettlementPreviews({ rawReport: trailingFence });
  assert.equal(pureFenceFallback.summary, undefined);
  assert.equal(pureFenceFallback.preview, undefined);

  const nestedBody = '````md\n```ovsr-action\n{"action":"complete"}\n```\n````';
  const nestedFallback = resolveSettlementPreviews({ rawReport: `${nestedBody}\n\n${trailingFence}` });
  assert.equal(nestedFallback.summary, nestedBody);
  assert.equal(nestedFallback.preview, nestedBody);

  const longBody = '丙'.repeat(450);
  const longFallback = resolveSettlementPreviews({ rawReport: `${longBody}\n\n${trailingFence}` });
  assert.equal(longFallback.summary?.length, 180);
  assert.ok(longFallback.summary?.endsWith('…'));
  assert.equal(longFallback.preview?.length, 400);
  assert.ok(longFallback.preview?.endsWith('…'));
  assert.equal(longFallback.preview?.includes('ovsr-action'), false);

  // 2. 单发结算回落 rawReport（driver 省略 summary/preview）：账本写入剥离后 summary/preview
  let singleCommitted: Record<string, unknown> | null = null;
  await commitSingleOutcomeWithGuard({
    runId: 'run-single-fallback',
    caseId: 'case-single-fallback',
    segment: 1,
    instanceId: 'sc-test',
    store: {
      queryRunStatus: () => ({
        runId: 'run-single-fallback',
        caseId: 'case-single-fallback',
        status: 'running',
        sendState: 'bound',
        startedAt: '2026-01-01T00:00:00.000Z',
        turnId: 'turn-1',
        access: 'read',
      }),
      commitRunSettlementAndAdvance: (input: Record<string, unknown>) => {
        singleCommitted = input;
        return {
          runId: 'run-single-fallback',
          runStatus: 'completed',
          caseId: 'case-single-fallback',
          caseState: 'closed',
        };
      },
    } as never,
    signals: { writeDone: async () => 'ok', readDone: () => null, prune: () => 0 },
    enqueueRunOp: async (_id, op) => op(),
    retryBackoffMs: 0,
    emitCommittedSignals: async () => {},
    outcome: {
      status: 'completed',
      reason: 'completed',
      reportText: `单发短结论\n\n${trailingFence}`,
      endTurnReceived: true,
    },
    recordedStopEvidence: undefined,
    artifactPath: null,
    artifactWriteFailed: false,
    freezeResult: null,
    reviewBasis: null,
    rawReport: `单发短结论\n\n${trailingFence}`,
    isStoppedDuringSettlement: () => false,
  });
  assert.ok(singleCommitted);
  const singleCommittedObj = singleCommitted as unknown as {
    result: Record<string, unknown>;
    deliveryPayload: Record<string, unknown> | null;
  };
  assert.equal(singleCommittedObj.result['summary'], '单发短结论');
  assert.equal(singleCommittedObj.result['preview'], '单发短结论');
  assert.equal(singleCommittedObj.deliveryPayload?.['summary'], '单发短结论');
  assert.equal(singleCommittedObj.deliveryPayload?.['preview'], '单发短结论');

  // 3. 多席结算（含 inline 子 Run）：回落 rawReport 剥离围栏（result 与 reply 一致），同时 notifyInlineChildSettled 仍保留完整 fullReportText
  const multiRawReport = `子成员回复\n\n${trailingFence}`;
  let multiResultPayload: Record<string, unknown> | null = null;
  let multiReplyPayload: Record<string, unknown> | null = null;
  let notifiedFullReport: string | null = null;
  await settleMultiMemberRun({
    req: {
      runId: 'run-inline-child',
      caseId: 'case-multi-fallback',
      segment: 1,
      memberId: 'reviewer',
      role: 'reviewer',
      adapter: 'codex-gpt',
      purpose: 'review',
      access: 'read',
      brief: 'check',
      ephemeralTriState: 'persistent',
      cwd: process.cwd(),
      isMultiMember: true,
    } as never,
    instanceId: 'sc-test',
    store: {
      queryRunDetail: () => ({
        runId: 'run-inline-child',
        caseId: 'case-multi-fallback',
        segment: 1,
        memberId: 'reviewer',
        adapter: 'codex-gpt',
        purpose: 'review',
        access: 'read',
        status: 'running',
        sendState: 'bound',
        startedAt: '2026-01-01T00:00:00.000Z',
        turnId: 'turn-c',
        workspaceId: null,
        triggerPostId: 1,
        input: { inlinePeerAsk: true, parentRunId: 'run-parent-1', askPostId: 1 },
        binding: {},
        result: null,
      }),
      queryCaseDetailAllPosts: () => ({
        caseId: 'case-multi-fallback',
        template: 'review_loop',
        brief: 'check',
        title: 't',
        config: { protocolVersion: 2 },
        members: [
          { id: 'author', role: 'author', adapter: 'fake', access: 'write', purpose: 'implement' },
          { id: 'reviewer', role: 'reviewer', adapter: 'codex-gpt', access: 'read', purpose: 'review' },
        ],
        posts: [],
        runs: [],
        currentQ: 1,
        currentV: 0,
        segment: 1,
        state: 'running',
      }),
      settleRunAndAdvanceWithSavepoint: (input: {
        result: Record<string, unknown>;
        reply: { payload: Record<string, unknown> } | null;
      }) => {
        multiResultPayload = input.result;
        multiReplyPayload = input.reply?.payload ?? null;
        return {
          runId: 'run-inline-child',
          runStatus: 'completed',
          reason: 'completed',
          caseId: 'case-multi-fallback',
          caseState: 'running',
          replyPostId: 2,
          reservedRunIds: [],
        };
      },
    } as never,
    drivers: {} as never,
    signals: { writeDone: async () => 'ok', readDone: () => null, prune: () => 0 },
    peerInline: {
      notifyInlineChildSettled: (info: { fullReportText: string }) => {
        notifiedFullReport = info.fullReportText;
      },
      cleanupParent: () => {},
    } as never,
    outcome: {
      status: 'completed',
      reason: 'completed',
      reportText: multiRawReport,
      endTurnReceived: true,
    },
    recordedStopEvidence: undefined,
    artifactPath: null,
    artifactWriteFailed: false,
    artifactErrorMsg: undefined,
    freezeResult: null,
    reviewBasis: null,
    rawReport: multiRawReport,
    isStoppedDuringSettlement: () => false,
    isCaseStoppedOrFrozen: () => false,
    enqueueRunOp: async (_id, op) => op(),
    trackSignal: () => {},
    launchStoredRun: () => {},
    settlementRetryBackoffMs: 0,
  });
  assert.ok(multiResultPayload);
  assert.equal((multiResultPayload as unknown as Record<string, unknown>)['summary'], '子成员回复');
  assert.equal((multiResultPayload as unknown as Record<string, unknown>)['preview'], '子成员回复');
  assert.equal((multiReplyPayload as unknown as Record<string, unknown> | null)?.['summary'], '子成员回复');
  assert.equal((multiReplyPayload as unknown as Record<string, unknown> | null)?.['preview'], '子成员回复');
  assert.equal(notifiedFullReport, multiRawReport, 'peerInline.notifyInlineChildSettled 必须保留完整 fullReportText');

  // 4. 下游实际投影消费验证：board-projection.ts 与 queries-views.ts 对剥离结果与纯围栏结果均不透出顶层动作围栏
  const makeRunRow = (id: string, resultObj: Record<string, unknown>) => ({
    id,
    case_id: 'case-proj-1',
    segment: 1,
    trigger_post_id: null,
    member_id: 'reviewer',
    workspace_id: null,
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    instance_id: 'sc-test',
    input_json: '{}',
    execution_json: '{}',
    binding_json: '{}',
    session_key: null,
    memory_key: null,
    turn_id: 'turn-p',
    status: 'completed',
    reason: 'completed',
    send_state: 'bound',
    activity_text: null,
    result_json: JSON.stringify(resultObj),
    created_at: '2026-01-01T00:00:00.000Z',
    started_at: '2026-01-01T00:00:01.000Z',
    updated_at: '2026-01-01T00:00:02.000Z',
    ended_at: '2026-01-01T00:00:02.000Z',
    released_at: null,
    _case_conversation_id: null,
    _case_project_root: process.cwd(),
    _case_config_json: '{}',
    _ws_checkout_root: null,
    _ws_lifecycle_json: null,
  });

  // 2b. 纯动作围栏经真实单发结算（省略 summary/preview）：账本与下游投影均不得透出顶层围栏
  let pureCommitted: Record<string, unknown> | null = null;
  await commitSingleOutcomeWithGuard({
    runId: 'run-pure-fence',
    caseId: 'case-pure-fence',
    segment: 1,
    instanceId: 'sc-test',
    store: {
      queryRunStatus: () => ({
        runId: 'run-pure-fence',
        caseId: 'case-pure-fence',
        status: 'running',
        sendState: 'bound',
        startedAt: '2026-01-01T00:00:00.000Z',
        turnId: 'turn-pure',
        access: 'read',
      }),
      commitRunSettlementAndAdvance: (input: Record<string, unknown>) => {
        pureCommitted = input;
        return {
          runId: 'run-pure-fence',
          runStatus: 'completed',
          caseId: 'case-pure-fence',
          caseState: 'closed',
        };
      },
    } as never,
    signals: { writeDone: async () => 'ok', readDone: () => null, prune: () => 0 },
    enqueueRunOp: async (_id, op) => op(),
    retryBackoffMs: 0,
    emitCommittedSignals: async () => {},
    outcome: {
      status: 'completed',
      reason: 'completed',
      reportText: trailingFence,
      endTurnReceived: true,
    },
    recordedStopEvidence: undefined,
    artifactPath: null,
    artifactWriteFailed: false,
    freezeResult: null,
    reviewBasis: null,
    rawReport: trailingFence,
    isStoppedDuringSettlement: () => false,
  });
  assert.ok(pureCommitted);
  const pureCommittedObj = pureCommitted as unknown as { result: Record<string, unknown> };
  assert.equal('summary' in pureCommittedObj.result, false);
  assert.equal('preview' in pureCommittedObj.result, false);

  const rowsById = new Map<string, Record<string, unknown>>([
    ['run-single-fallback', makeRunRow('run-single-fallback', singleCommittedObj.result)],
    [
      'run-multi-fallback',
      makeRunRow('run-multi-fallback', multiResultPayload as unknown as Record<string, unknown>),
    ],
    ['run-pure-fence', makeRunRow('run-pure-fence', pureCommittedObj.result)],
  ]);

  const fakeDb = {
    prepare(sql: string) {
      return {
        get(arg: unknown) {
          if (sql.includes('FROM cases')) {
            return { template: 'single', config_json: '{}' };
          }
          return rowsById.get(String(arg));
        },
        all() {
          return [...rowsById.values()];
        },
      };
    },
  };

  const emptyVis = {
    blockingBlind: { blocked: false, pendingRunIds: [] },
    hiddenPostIds: new Set<number>(),
    hiddenRunIds: new Set<string>(),
  };

  const boardSingle = projectBoardRun({
    db: fakeDb as never,
    row: rowsById.get('run-single-fallback')!,
    projectId: 'proj-1',
    projectRoot: process.cwd(),
    conversationId: null,
    workspace: null,
    vis: emptyVis as never,
  });
  assert.equal(boardSingle.preview, '单发短结论');
  assert.equal(boardSingle.reportPreview, '单发短结论');
  assert.equal(String(boardSingle.preview).includes('ovsr-action'), false);

  const boardMulti = projectBoardRun({
    db: fakeDb as never,
    row: rowsById.get('run-multi-fallback')!,
    projectId: 'proj-1',
    projectRoot: process.cwd(),
    conversationId: null,
    workspace: null,
    vis: emptyVis as never,
  });
  assert.equal(boardMulti.preview, '子成员回复');
  assert.equal(boardMulti.reportPreview, '子成员回复');

  const boardPure = projectBoardRun({
    db: fakeDb as never,
    row: rowsById.get('run-pure-fence')!,
    projectId: 'proj-1',
    projectRoot: process.cwd(),
    conversationId: null,
    workspace: null,
    vis: emptyVis as never,
  });
  assert.equal(boardPure.preview, null);
  assert.equal(boardPure.reportPreview, null);
  assert.equal(String(boardPure.preview).includes('ovsr-action'), false);

  const listCompact = queryListRunsView(fakeDb as never, { detail: 'compact', limit: 10 });
  const previewById = new Map(
    listCompact.runs.map((r) => [r.runId, (r as { preview: string | null }).preview]),
  );
  assert.equal(previewById.get('run-single-fallback'), '单发短结论');
  assert.equal(previewById.get('run-multi-fallback'), '子成员回复');
  assert.equal(previewById.get('run-pure-fence'), null);
  for (const pv of previewById.values()) {
    assert.equal(String(pv ?? '').includes('ovsr-action'), false);
  }
});
