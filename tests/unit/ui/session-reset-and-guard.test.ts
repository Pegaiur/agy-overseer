// tests/unit/ui/session-reset-and-guard.test.ts — resetBoardSessionState 与 captureRequestContext 竞态守卫纯单测（零 Node I/O）

import assert from 'node:assert/strict';
import test from 'node:test';
import { createInitialBoardState } from '@ovsr/ui';
import { resetBoardSessionState } from '../../../packages/ui/src/state-model.ts';
import { captureRequestContext } from '../../../packages/ui/src/request-guard.ts';
import { makeCase, makeCaseDetail, makeRun } from '../../support/ui-fixtures.ts';

test('resetBoardSessionState：单点清空全部会话态缓存与 9 个集合，保留宿主能力标志', () => {
  const state = createInitialBoardState();
  state.hasServerTools = true;
  state.canUpdateModelContext = true;
  state.instanceId = 'sc-1';
  state.conversationId = 'conv-a';
  state.conversationContextEstablished = true;
  state.boardListLimit = 7;
  state.runs = [makeRun({ runId: 'r1', caseId: 'c1' })];
  state.cases = [makeCase({ caseId: 'c1' })];
  state.nextCursor = 'cur-r';
  state.casesNextCursor = 'cur-c';
  state.activeRunCount = 2;
  state.activeCaseCount = 1;
  state.waitingCaseCount = 1;
  state.unresolvedUnknownCount = 1;
  state.totalRunCount = 5;
  state.totalCaseCount = 2;
  state.hasConversationContext = true;
  state.hasLoadedRunTail = true;
  state.hasLoadedCaseTail = true;
  state.loadingMoreRuns = true;
  state.loadingMoreCases = true;
  state.tailRecoveryState = 'failed';
  state.lastHistoryLoadFeedback = {
    batchId: 2,
    newLaneCount: 1,
    addedEntryCount: 2,
    addedHiddenCount: 0,
    addedNestedRunCount: 0,
    addedRawRecordCount: 2,
    exhausted: false,
  };
  state.historyLaneOverrides.set('conv-a', 'all');
  state.expandedCaseRunIds.add('c1');
  state.runDetails.set('r1', {
    ...makeRun({ runId: 'r1', caseId: 'c1' }),
    projectRoot: '/repo',
    caseState: 'waiting',
    workspace: null,
  });
  state.caseDetails.set('c1', makeCaseDetail(makeCase({ caseId: 'c1' })));
  state.staleRunDetailIds.add('r1');
  state.staleCaseDetailIds.add('c1');
  state.forceFullCaseDetailIds.add('c1');
  state.incompleteCaseDetailIds.add('c1');
  state.artifactBuffers.set('r1:report', {
    kind: 'report',
    runId: 'r1',
    content: 'hi',
    nextOffset: 2,
    totalBytes: 2,
    hasMore: false,
    hidden: false,
    loading: false,
    error: null,
  });
  state.selected = { kind: 'run', id: 'r1' };
  state.detailAnchorKey = 'case:c1';
  state.originCaseId = 'c1';
  state.originCaseTab = 'runs';
  state.detailError = 'boom';
  state.unknownLoadedOnly = true;
  state.attachedContext = {
    key: 'run:r1',
    label: 'r1',
    description: 'desc',
    text: 'ctx',
    attachedAt: '2026-12-26T00:00:00.000Z',
  };

  resetBoardSessionState(state);

  assert.equal(state.filterGeneration, 1);
  assert.equal(state.runPageEpoch, 1);
  assert.equal(state.casePageEpoch, 1);
  assert.equal(state.boardListLimit, 30);
  assert.equal(state.conversationId, null);
  assert.equal(state.conversationContextEstablished, false);
  assert.deepEqual(state.runs, []);
  assert.deepEqual(state.cases, []);
  assert.equal(state.nextCursor, null);
  assert.equal(state.casesNextCursor, null);
  assert.equal(state.activeRunCount, null);
  assert.equal(state.totalCaseCount, null);
  assert.equal(state.hasLoadedRunTail, false);
  assert.equal(state.hasLoadedCaseTail, false);
  assert.equal(state.loadingMoreRuns, false);
  assert.equal(state.loadingMoreCases, false);
  assert.equal(state.tailRecoveryState, 'idle');
  assert.equal(state.lastHistoryLoadFeedback, null);
  assert.equal(state.historyLaneOverrides.size, 0);
  assert.equal(state.expandedCaseRunIds.size, 0);
  assert.equal(state.runDetails.size, 0);
  assert.equal(state.caseDetails.size, 0);
  assert.equal(state.staleRunDetailIds.size, 0);
  assert.equal(state.staleCaseDetailIds.size, 0);
  assert.equal(state.forceFullCaseDetailIds.size, 0);
  assert.equal(state.incompleteCaseDetailIds.size, 0);
  assert.equal(state.artifactBuffers.size, 0);
  assert.equal(state.selected, null);
  assert.equal(state.detailAnchorKey, null);
  assert.equal(state.originCaseId, null);
  assert.equal(state.originCaseTab, null);
  assert.equal(state.detailError, null);
  assert.equal(state.unknownLoadedOnly, false);
  assert.equal(state.attachedContext, null);
  assert.equal(state.pendingContextDraft, null);
  // 宿主能力标志不受会话重置破坏
  assert.equal(state.hasServerTools, true);
  assert.equal(state.canUpdateModelContext, true);
});

test('captureRequestContext：精确隔离 disposed / instanceId / conversationId / filterGeneration / 双侧分页代次与起始游标', () => {
  const state = createInitialBoardState();
  state.instanceId = 'sc-1';
  state.conversationId = 'conv-1';
  state.nextCursor = 'cur-r1';
  state.casesNextCursor = 'cur-c1';
  let disposed = false;

  const guard = captureRequestContext(state, () => disposed);
  assert.equal(guard.isSessionValid(), true);
  assert.equal(guard.isFilterAndSessionValid(), true);
  assert.equal(guard.isPageValid('runs'), true);
  assert.equal(guard.isPageValid('cases'), true);
  assert.equal(guard.isPageValid('both'), true);

  // 非空游标偏移（首屏新记录导致 cursor 变更）：runs 与 both 失效，cases 仍有效
  state.nextCursor = 'cur-r0';
  assert.equal(guard.isPageValid('runs'), false);
  assert.equal(guard.isPageValid('both'), false);
  assert.equal(guard.isPageValid('cases'), true);
  state.nextCursor = 'cur-r1';
  assert.equal(guard.isPageValid('both'), true);

  // 推进 runPageEpoch 仅令 runs 与 both 分页失效，cases 与详情仍有效
  state.runPageEpoch += 1;
  assert.equal(guard.isPageValid('runs'), false);
  assert.equal(guard.isPageValid('both'), false);
  assert.equal(guard.isPageValid('cases'), true);
  assert.equal(guard.isFilterAndSessionValid(), true);

  // 推进 filterGeneration 令筛选/详情/分页失效，但会话级切片仍有效
  state.filterGeneration += 1;
  assert.equal(guard.isFilterAndSessionValid(), false);
  assert.equal(guard.isPageValid('cases'), false);
  assert.equal(guard.isSessionValid(), true);

  // 切换 conversationId 令会话失效
  state.conversationId = 'conv-2';
  assert.equal(guard.isSessionValid(), false);

  // 恢复 conversationId 但标记 disposed -> 全量失效
  state.conversationId = 'conv-1';
  assert.equal(guard.isSessionValid(), true);
  disposed = true;
  assert.equal(guard.isSessionValid(), false);
});
