// tests/unit/ui/wave4-runtime-hardening.test.ts — Wave 4 运行期可观测性与轻重投影字段所有权隔离纯单测（零 DOM / 零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCompactCaseProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import {
  createInitialBoardState,
  deriveRunDiffTabMode,
  deriveRunReviewBasis,
} from '@ovsr/ui';
import { deriveRunDiagnostics } from '../../../packages/ui/src/run-observability.ts';
import {
  mergeBoardSnapshot,
  mergeListRunIntoCachedDetail,
  shouldRefreshSelectedDetail,
} from '../../../packages/ui/src/state-merge.ts';
import { buildActiveCaseRunsFingerprint } from '../../../packages/ui/src/run-merge.ts';

function makeRun(
  overrides: Partial<BoardRunProjection> & { runId: string; caseId?: string },
): BoardRunProjection {
  const ts = overrides.updatedAt ?? '2026-12-26T01:00:00.000Z';
  return {
    id: overrides.runId,
    caseId: overrides.caseId ?? 'case-w4h',
    segment: 1,
    triggerPostId: null,
    memberId: 'author',
    workspaceId: 'ws-1',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    instanceId: 'sc-1',
    input: {},
    execution: {},
    binding: {},
    sessionKey: null,
    memoryKey: null,
    turnId: null,
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: null,
    result: null,
    createdAt: '2026-12-26T00:55:00.000Z',
    startedAt: '2026-12-26T00:55:10.000Z',
    updatedAt: ts,
    endedAt: ts,
    releasedAt: null,
    projectId: 'proj-1',
    conversationId: 'conv-1',
    canStop: false,
    hasScene: true,
    canOpenScene: true,
    preview: 'preview',
    reportPreview: 'report preview',
    reportTruncated: false,
    hasReport: true,
    hasDiff: true,
    reportBytes: 120,
    diffBytes: 0,
    reportPath: '/demo/report.md',
    diffPath: '/demo/diff.patch',
    beforeCount: 0,
    afterCount: 0,
    ...overrides,
  };
}

function makeDetail(
  overrides: Partial<BoardRunDetailProjection> & { runId: string; caseId?: string },
): BoardRunDetailProjection {
  return {
    ...makeRun(overrides),
    projectRoot: '/demo/repo',
    caseState: 'waiting',
    workspace: null,
    ...overrides,
  };
}

function makeCase(
  overrides: Partial<BoardCompactCaseProjection> & { caseId: string },
): BoardCompactCaseProjection {
  const ts = overrides.updatedAt ?? '2026-12-26T01:00:00.000Z';
  return {
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: '/demo/repo',
    title: overrides.caseId,
    state: 'running',
    reason: null,
    revision: 2,
    segment: 1,
    waitId: `${overrides.caseId}.s1`,
    remainingRuns: 4,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 1,
    conversationId: 'conv-1',
    createdAt: '2026-12-26T00:50:00.000Z',
    updatedAt: ts,
    closedAt: null,
    ...overrides,
  };
}

test('mergeListRunIntoCachedDetail：保留详情权威重核验字段且列表 diffBytes: 0 不触发 confirmedZeroBytePatch 误判', () => {
  const verifiedResult = {
    summary: 'verified detail',
    stopEvidence: {
      protocolStop: true,
      forced: false,
      killExit: null,
      exitSeen: true,
      closeSeen: true,
      residualRisk: false,
    },
    reviewBasis: {
      kind: 'frozen',
      filesPath: '/demo/files.json',
      diffPath: '/demo/diff.patch',
      hasChanges: true,
      changedCount: 0,
      addedCount: 0,
      deletedCount: 0,
    },
  };
  const verifiedRetention = {
    group: 'retained' as const,
    state: 'available' as const,
    path: '/demo/wt',
    verifiedWorktreePath: '/demo/wt',
  };
  const cached = makeDetail({
    runId: 'run-own-1',
    status: 'completed',
    startedAt: '2026-12-26T00:55:10.000Z',
    updatedAt: '2026-12-26T01:00:00.000Z',
    endedAt: '2026-12-26T01:00:00.000Z',
    releasedAt: null,
    canStop: true,
    reportBytes: 4096,
    diffBytes: 2048,
    worktreeState: 'available',
    worktreeRetentionItem: verifiedRetention,
    input: { prompt: 'detailed prompt' },
    binding: { threadId: 'thr-123' },
    result: verifiedResult,
  });

  // 列表轻投影：diffBytes=0、worktreeState=unchecked、reportBytes=12、result=null，同时更新列表权威字段
  const lightListItem = makeRun({
    runId: 'run-own-1',
    status: 'completed',
    reason: 'done_reason',
    sendState: 'acked',
    activityText: 'settled',
    startedAt: '2026-12-26T00:55:12.000Z',
    updatedAt: '2026-12-26T01:02:00.000Z',
    endedAt: '2026-12-26T01:01:00.000Z',
    releasedAt: '2026-12-26T01:02:00.000Z',
    canStop: false,
    reportBytes: 12,
    diffBytes: 0,
    worktreeState: 'unchecked',
    worktreeRetentionItem: {
      group: 'unknown',
      state: 'unchecked',
      path: '/demo/wt',
      verifiedWorktreePath: null,
    },
    input: {},
    binding: {},
    result: null,
  });

  const merged = mergeListRunIntoCachedDetail(cached, lightListItem);

  // 列表权威字段更新
  assert.equal(merged.status, 'completed');
  assert.equal(merged.reason, 'done_reason');
  assert.equal(merged.sendState, 'acked');
  assert.equal(merged.activityText, 'settled');
  assert.equal(merged.startedAt, '2026-12-26T00:55:12.000Z');
  assert.equal(merged.updatedAt, '2026-12-26T01:02:00.000Z');
  assert.equal(merged.endedAt, '2026-12-26T01:01:00.000Z');
  assert.equal(merged.releasedAt, '2026-12-26T01:02:00.000Z');
  assert.equal(merged.canStop, false);

  // 详情权威重核验字段完整保留
  assert.equal(merged.diffBytes, 2048);
  assert.equal(merged.reportBytes, 4096);
  assert.equal(merged.worktreeState, 'available');
  assert.deepEqual(merged.worktreeRetentionItem, verifiedRetention);
  assert.deepEqual(merged.result, verifiedResult);
  assert.deepEqual(merged.binding, { threadId: 'thr-123' });
  assert.deepEqual(merged.input, { prompt: 'detailed prompt' });

  // deriveRunDiffTabMode 绝不误判为 confirmedZeroBytePatch / frozen_empty_patch
  const basis = deriveRunReviewBasis(merged, false);
  const diffMode = deriveRunDiffTabMode({
    run: merged,
    runDetailLoaded: true,
    reviewBasis: basis,
    diffTotalBytes: merged.diffBytes,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: null,
  });
  assert.equal(diffMode.mode, 'diff_viewer');
});

test('mergeListRunIntoCachedDetail：运行期 startedAt/canStop 更新、isUnresolvedUnknown 同步', () => {
  const cached = {
    ...makeDetail({
      runId: 'run-act-1',
      status: 'starting',
      startedAt: null,
      endedAt: null,
      releasedAt: null,
      canStop: true,
      diffBytes: 512,
      worktreeState: 'available',
    }),
    isUnresolvedUnknown: false,
  };
  const listItem = {
    ...makeRun({
      runId: 'run-act-1',
      status: 'running',
      startedAt: '2026-12-26T01:00:05.000Z',
      updatedAt: '2026-12-26T01:00:08.000Z',
      endedAt: null,
      releasedAt: null,
      activityText: 'reading repo',
      canStop: true,
      diffBytes: 0,
      worktreeState: 'unchecked',
    }),
    isUnresolvedUnknown: false,
  };
  const merged = mergeListRunIntoCachedDetail(cached, listItem);
  assert.equal(merged.startedAt, '2026-12-26T01:00:05.000Z');
  assert.equal(merged.activityText, 'reading repo');
  assert.equal(merged.diffBytes, 512);
  assert.equal(merged.worktreeState, 'available');

  // 终态 unknown -> 释放后清除 isUnresolvedUnknown
  const cachedUnk = {
    ...makeDetail({
      runId: 'run-unk-1',
      status: 'unknown',
      releasedAt: null,
      canStop: false,
    }),
    isUnresolvedUnknown: true,
  };
  const listReleased = makeRun({
    runId: 'run-unk-1',
    status: 'unknown',
    releasedAt: '2026-12-26T02:00:00.000Z',
    updatedAt: '2026-12-26T02:00:00.000Z',
    canStop: false,
  });
  const mergedUnk = mergeListRunIntoCachedDetail(cachedUnk, listReleased) as BoardRunDetailProjection & {
    isUnresolvedUnknown?: boolean;
  };
  assert.equal(mergedUnk.releasedAt, '2026-12-26T02:00:00.000Z');
  assert.equal(mergedUnk.isUnresolvedUnknown, false);
});

test('mergeListRunIntoCachedDetail：进入盲审隐藏态立即清空敏感缓存；解除盲审显式清除 visibilityReason 与隐藏标记', () => {
  const visibleCached = makeDetail({
    runId: 'run-blind-flip',
    status: 'completed',
    input: { brief: 'SECRET_INPUT' },
    binding: { threadId: 'SECRET_THREAD' },
    result: {
      summary: 'SECRET_SUMMARY',
      originalReason: 'SECRET_REASON',
      diagnosticMessage: 'SECRET_DIAG',
      stopEvidence: { protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: false },
    },
    execution: { phase: 'done', warnings: ['SECRET_WARN'] },
    reportBytes: 1024,
    diffBytes: 2048,
    reportPath: '/secret/report.md',
    diffPath: '/secret/diff.patch',
    preview: 'SECRET_PREVIEW',
    reportPreview: 'SECRET_REPORT_PREVIEW',
    caseTitle: 'SECRET_TITLE',
    worktreeState: 'available',
    worktreeRetentionItem: { group: 'retained', state: 'available', path: '/secret/wt', verifiedWorktreePath: '/secret/wt' },
    sessionKey: 'codex-thread:SECRET',
    threadId: 'SECRET_THREAD',
  });

  const enteringBlindItem = makeRun({
    runId: 'run-blind-flip',
    status: 'completed',
    updatedAt: '2026-12-26T01:05:00.000Z',
    activityText: '盲审进行中',
    hidden: true,
    blindPending: true,
    visibilityReason: 'blind_review_pending',
    input: {},
    binding: {},
    result: null,
    execution: { phase: 'done' },
  });

  const masked = mergeListRunIntoCachedDetail(visibleCached, enteringBlindItem);
  assert.equal(masked.hidden, true);
  assert.equal(masked.blindPending, true);
  assert.equal(masked.visibilityReason, 'blind_review_pending');
  assert.equal(masked.result, null);
  assert.deepEqual(masked.binding, {});
  assert.deepEqual(masked.input, {});
  assert.equal(masked.reportPath, null);
  assert.equal(masked.diffPath, null);
  assert.equal(masked.reportBytes, 0);
  assert.equal(masked.diffBytes, 0);
  assert.equal(masked.preview, null);
  assert.equal(masked.reportPreview, null);
  assert.equal(masked.caseTitle, null);
  assert.equal(masked.sessionKey, null);
  assert.equal('threadId' in masked, false);
  assert.equal('worktreeState' in masked, false);
  assert.equal('worktreeRetentionItem' in masked, false);
  assert.deepEqual(masked.execution, { phase: 'done' });

  // 解除盲审：listItem 不再携带 hidden / blindPending / visibilityReason
  const unmaskedItem = makeRun({
    runId: 'run-blind-flip',
    status: 'completed',
    updatedAt: '2026-12-26T01:10:00.000Z',
    activityText: '已公开',
    preview: '公开摘要',
    reportBytes: 0,
    diffBytes: 0,
  });
  const unmasked = mergeListRunIntoCachedDetail(masked, unmaskedItem);
  assert.equal('hidden' in unmasked, false);
  assert.equal('blindPending' in unmasked, false);
  assert.equal('visibilityReason' in unmasked, false);
  assert.equal(unmasked.activityText, '已公开');
});

test('mergeBoardSnapshot：进入终态与盲审切换标记 staleRunDetailIds，防未核验 diffBytes:0 误判且在进入隐藏态时无视旧时间戳立即清缓存', () => {
  const state = createInitialBoardState();
  const runningCached = makeDetail({
    runId: 'run-trans-1',
    status: 'running',
    canStop: true,
    updatedAt: '2026-12-26T01:00:00.000Z',
    endedAt: null,
    diffBytes: 0,
    input: { prompt: 'p' },
    result: { reviewBasis: { kind: 'frozen', filesPath: '', diffPath: '', hasChanges: true, changedCount: 0, addedCount: 0, deletedCount: 0 } },
  });
  state.runs = [runningCached];
  state.runDetails.set(runningCached.runId, runningCached);

  // 1. 列表推进到终态 completed（轻投影 diffBytes: 0）
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'sc-1',
      runs: [
        makeRun({
          runId: 'run-trans-1',
          status: 'completed',
          canStop: false,
          updatedAt: '2026-12-26T01:01:00.000Z',
          endedAt: '2026-12-26T01:01:00.000Z',
          diffBytes: 0,
        }),
      ],
      cases: [],
      nextCursor: null,
      casesNextCursor: null,
    },
    'refresh',
  );
  assert.equal(state.staleRunDetailIds.has('run-trans-1'), true);
  assert.equal(state.runDetails.get('run-trans-1')?.status, 'completed');
  assert.equal(state.runDetails.get('run-trans-1')?.canStop, false);

  // 2. 已缓存明文详情即使列表时间戳未前进，进入盲审隐藏态也必须立即清缓存并标陈旧
  const visRun = makeDetail({
    runId: 'run-sec-1',
    status: 'completed',
    updatedAt: '2026-12-26T01:05:00.000Z',
    result: { diagnosticMessage: 'SENSITIVE' },
    input: { brief: 'SENSITIVE' },
    binding: { threadId: 'SENSITIVE' },
  });
  state.runDetails.set('run-sec-1', visRun);
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'sc-1',
      runs: [
        makeRun({
          runId: 'run-sec-1',
          status: 'completed',
          updatedAt: '2026-12-26T01:04:00.000Z',
          hidden: true,
          blindPending: true,
          visibilityReason: 'blind_review_pending',
        }),
      ],
      cases: [],
      nextCursor: null,
      casesNextCursor: null,
    },
    'refresh',
  );
  assert.equal(state.staleRunDetailIds.has('run-sec-1'), true);
  assert.equal(state.runDetails.get('run-sec-1')?.result, null);
  assert.deepEqual(state.runDetails.get('run-sec-1')?.input, {});
  assert.deepEqual(state.runDetails.get('run-sec-1')?.binding, {});
});

test('shouldRefreshSelectedDetail：感知 Run activityText、staleRunDetailIds 及 Case 多活跃子 Run 指纹推进', () => {
  const state = createInitialBoardState();

  // 1. Run 选中态：仅 activityText 变更（updatedAt 不变）也必须触发刷新
  const rPrev = makeRun({ runId: 'r-live', status: 'running', updatedAt: '2026-12-26T01:00:00.000Z', activityText: 'step 1', endedAt: null });
  const rNext = makeRun({ runId: 'r-live', status: 'running', updatedAt: '2026-12-26T01:00:00.000Z', activityText: 'step 2', endedAt: null });
  state.selected = { kind: 'run', id: 'r-live' };
  state.runs = [rNext];
  assert.equal(shouldRefreshSelectedDetail(state, [rPrev], []), true);

  // 无变更时不刷新
  assert.equal(shouldRefreshSelectedDetail(state, [rNext], []), false);

  // 标记陈旧时必须刷新
  state.staleRunDetailIds.add('r-live');
  assert.equal(shouldRefreshSelectedDetail(state, [rNext], []), true);
  state.staleRunDetailIds.clear();

  // 2. Case 选中态：母 Case 字段未变化，但任意活跃子 Run 活动推进即触发刷新
  const c1 = makeCase({ caseId: 'case-multi', state: 'running', revision: 2, segment: 1, updatedAt: '2026-12-26T01:00:00.000Z' });
  const childA1 = makeRun({ runId: 'child-a', caseId: 'case-multi', status: 'running', updatedAt: '2026-12-26T01:00:00.000Z', activityText: 'A1', endedAt: null });
  const childB1 = makeRun({ runId: 'child-b', caseId: 'case-multi', status: 'running', updatedAt: '2026-12-26T01:00:00.000Z', activityText: 'B1', endedAt: null });
  const childB2 = makeRun({ runId: 'child-b', caseId: 'case-multi', status: 'running', updatedAt: '2026-12-26T01:00:00.000Z', activityText: 'B2', endedAt: null });
  const otherDone = makeRun({ runId: 'child-done', caseId: 'case-multi', status: 'completed', updatedAt: '2026-12-26T01:00:00.000Z', activityText: 'old' });
  const otherDone2 = makeRun({ runId: 'child-done', caseId: 'case-multi', status: 'completed', updatedAt: '2026-12-26T01:00:05.000Z', activityText: 'new' });

  state.selected = { kind: 'case', id: 'case-multi' };
  state.cases = [c1];
  state.runs = [childA1, childB2, otherDone];
  assert.equal(shouldRefreshSelectedDetail(state, [childA1, childB1, otherDone], [c1]), true);

  // 仅已终态子 Run 变动不影响活跃指纹
  state.runs = [childA1, childB2, otherDone2];
  assert.equal(shouldRefreshSelectedDetail(state, [childA1, childB2, otherDone], [c1]), false);

  // 排序稳定性：列表顺序颠倒不误触发刷新
  assert.equal(
    buildActiveCaseRunsFingerprint([childB1, childA1], 'case-multi'),
    buildActiveCaseRunsFingerprint([childA1, childB1], 'case-multi'),
  );
});

test('deriveRunDiagnostics：提取原始状态/原因/诊断说明并在盲审隐藏时强制短路返回 null', () => {
  assert.equal(deriveRunDiagnostics({ result: null }, false), null);
  assert.equal(deriveRunDiagnostics({ result: { originalStatus: '   ', originalReason: '', diagnosticMessage: ' ' } }, false), null);

  const diag = deriveRunDiagnostics(
    {
      result: {
        originalStatus: ' blocked ',
        originalReason: 'interaction_unavailable',
        diagnosticMessage: 'taskkill returned 0 but descendants unverified',
      },
    },
    false,
  );
  assert.deepEqual(diag, {
    originalStatus: 'blocked',
    originalReason: 'interaction_unavailable',
    diagnosticMessage: 'taskkill returned 0 but descendants unverified',
  });

  // 盲审隐藏必须返回 null
  assert.equal(
    deriveRunDiagnostics(
      {
        result: {
          originalStatus: 'blocked',
          originalReason: 'interaction_unavailable',
          diagnosticMessage: 'SECRET',
        },
      },
      true,
    ),
    null,
  );
});

test('盲审回归（P2-4 / P2-5）：首屏轮询不拿保留旧盲审尾页覆写已解封终态详情，选中 Case 离页仍感知活跃子 Run 进度', () => {
  // P2-4：尾页保留旧盲审 running 记录，详情已刷新为解封 completed；下一次首屏轮询不含该 Run 时绝不倒覆盖详情
  const state = createInitialBoardState();
  const tailBlindRun = makeRun({
    runId: 'run-tail-1',
    caseId: 'case-tail',
    status: 'running',
    canStop: true,
    hidden: true,
    blindPending: true,
    visibilityReason: 'blind_review_pending',
    endedAt: null,
    updatedAt: '2026-12-26T01:00:00.000Z',
  });
  const headRun = makeRun({
    runId: 'run-head-1',
    caseId: 'case-head',
    status: 'running',
    updatedAt: '2026-12-26T01:05:00.000Z',
    endedAt: null,
  });

  // 首屏 + 翻尾页
  mergeBoardSnapshot(
    state,
    {
      runs: [headRun],
      cases: [],
      nextCursor: 'cursor-p2',
      casesNextCursor: null,
    },
    'refresh',
  );
  mergeBoardSnapshot(
    state,
    {
      runs: [tailBlindRun],
      cases: [],
      nextCursor: null,
      casesNextCursor: null,
    },
    'more_runs',
  );

  // 详情已拉到解封后的 completed 状态
  const completedDetail = makeDetail({
    runId: 'run-tail-1',
    caseId: 'case-tail',
    status: 'completed',
    canStop: false,
    hidden: false,
    blindPending: false,
    visibilityReason: undefined,
    updatedAt: '2026-12-26T01:06:00.000Z',
    endedAt: '2026-12-26T01:06:00.000Z',
  });
  state.runDetails.set('run-tail-1', completedDetail);

  // 无关首屏轮询（保留尾页，但 incomingRuns 仅含 headRun）
  mergeBoardSnapshot(
    state,
    {
      runs: [{ ...headRun, updatedAt: '2026-12-26T01:06:30.000Z' }],
      cases: [],
      nextCursor: 'cursor-p2',
      casesNextCursor: null,
    },
    'refresh',
  );

  const afterRefresh = state.runDetails.get('run-tail-1')!;
  assert.equal(afterRefresh.status, 'completed');
  assert.equal(afterRefresh.canStop, false);
  assert.equal(afterRefresh.hidden, false);
  assert.equal(state.staleRunDetailIds.has('run-tail-1'), false);

  // 即便新收列表项将已缓存 completed 遮罩为盲审旧 running，清空敏感字段同时绝不倒退终态与 canStop
  const maskedDetail = mergeListRunIntoCachedDetail(completedDetail, tailBlindRun);
  assert.equal(maskedDetail.result, null);
  assert.equal(maskedDetail.status, 'completed');
  assert.equal(maskedDetail.canStop, false);

  // P2-5：选中 Case 不在当前 Case 页，但所属活跃子 Run 仍在 Run 页并推进活动，仍须返回 true
  const s2 = createInitialBoardState();
  const child1 = makeRun({
    runId: 'r-offpage-child',
    caseId: 'case-offpage',
    status: 'running',
    activityText: 'step-1',
    updatedAt: '2026-12-26T01:00:00.000Z',
    endedAt: null,
  });
  const child2 = makeRun({
    runId: 'r-offpage-child',
    caseId: 'case-offpage',
    status: 'running',
    activityText: 'step-2',
    updatedAt: '2026-12-26T01:00:05.000Z',
    endedAt: null,
  });
  s2.selected = { kind: 'case', id: 'case-offpage' };
  s2.cases = []; // 选中 Case 已滑出当前 Case 页
  s2.runs = [child2];
  assert.equal(shouldRefreshSelectedDetail(s2, [child1], []), true);
});
