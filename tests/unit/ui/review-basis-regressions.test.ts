// tests/unit/ui/review-basis-regressions.test.ts — Wave 4 异构审查回归：完整性门禁、single 计数防碰撞、缺失补丁证据不足与结算控制帖原因回溯

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import {
  deriveCaseDeliverySummary,
  deriveRunDiffTabMode,
  deriveRunReviewBasis,
} from '@ovsr/ui';

const NOW = '2026-12-25T16:00:00.000Z';

function makeRun(
  overrides: Partial<BoardRunProjection> & { readonly runId: string },
): BoardRunProjection {
  return {
    id: overrides.runId,
    caseId: 'case-reg',
    segment: 1,
    triggerPostId: null,
    memberId: 'author',
    workspaceId: 'ws-1',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    instanceId: 'inst-1',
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
    createdAt: NOW,
    startedAt: NOW,
    updatedAt: NOW,
    endedAt: NOW,
    releasedAt: NOW,
    projectId: 'proj-1',
    conversationId: 'conv-1',
    canStop: false,
    hasScene: true,
    canOpenScene: true,
    preview: null,
    reportPreview: null,
    reportTruncated: false,
    hasReport: true,
    hasDiff: false,
    reportBytes: 128,
    diffBytes: 0,
    reportPath: '/demo/report.md',
    diffPath: null,
    beforeCount: 0,
    afterCount: 0,
    ...overrides,
  };
}

function makeCase(overrides: Partial<BoardCompactCaseProjection> = {}): BoardCompactCaseProjection {
  return {
    caseId: 'case-reg',
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: '/demo/repo',
    title: '回归用例',
    state: 'waiting',
    reason: null,
    revision: 2,
    segment: 2,
    waitId: 'case-reg.s2',
    remainingRuns: 4,
    activeRunCount: 0,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    createdAt: NOW,
    updatedAt: NOW,
    closedAt: null,
    conversationId: 'conv-1',
    ...overrides,
  };
}

function makePost(
  id: number,
  kind: string,
  payload: Readonly<Record<string, unknown>>,
  extra: Partial<BoardPostProjection> = {},
): BoardPostProjection {
  return {
    id,
    caseId: 'case-reg',
    segment: 1,
    kind,
    fromMember: 'author',
    toMembers: null,
    refPostId: null,
    sourceRunId: null,
    requestId: null,
    receipt: null,
    createdAt: NOW,
    payload,
    hidden: false,
    blindPending: false,
    ...extra,
  };
}

function makeDetail(
  compact: BoardCompactCaseProjection,
  opts: Partial<Pick<BoardCaseDetailProjection, 'currentV' | 'currentQ' | 'posts' | 'runs'>> = {},
): BoardCaseDetailProjection {
  return {
    ...compact,
    id: compact.caseId,
    brief: '回归测试',
    actorSubject: 'host',
    config: {},
    members: [],
    returnHolds: {},
    currentV: opts.currentV ?? 0,
    currentQ: opts.currentQ ?? 0,
    posts: opts.posts ?? [],
    runs: opts.runs ?? [],
    workspaces: [],
  };
}

test('P1-2 回归：postsIncomplete / detailStale 门禁优先，绝不将未同步旧交付标为当前有效交付或最近尝试', () => {
  const rl = makeCase({ template: 'review_loop', state: 'waiting' });
  const detailTruncated = makeDetail(rl, {
    currentV: 7,
    posts: [
      makePost(2, 'delivery', {
        runId: 'run-v1',
        stage: 'implement',
        status: 'completed',
        effective: true,
        reviewBasis: {
          kind: 'frozen',
          filesPath: 'f1',
          diffPath: 'd1',
          hasChanges: true,
          changedCount: 1,
          addedCount: 0,
          deletedCount: 0,
        },
      }, { sourceRunId: 'run-v1' }),
      makePost(4, 'delivery', {
        runId: 'run-v2',
        stage: 'rework',
        status: 'completed',
        effective: false,
        reviewBasis: { kind: 'live' },
      }, { sourceRunId: 'run-v2' }),
    ],
    runs: [
      { runId: 'run-v1', memberId: 'author', adapter: 'agy-acp', status: 'completed', access: 'write' },
      { runId: 'run-v2', memberId: 'author', adapter: 'agy-acp', status: 'completed', access: 'write' },
    ],
  });

  const incompleteSummary = deriveCaseDeliverySummary({
    compact: rl,
    full: detailTruncated,
    postsIncomplete: true,
  })!;
  assert.equal(incompleteSummary.incompleteOrStale, true);
  assert.equal(incompleteSummary.currentDelivery, null);
  assert.equal(incompleteSummary.latestIneffectiveAttempt, null);
  assert.equal(incompleteSummary.currentDeliveryBlindHidden, false);
  assert.ok(incompleteSummary.incompleteNotice?.includes('未完整续页'));

  const staleDetail = makeDetail(rl, {
    currentV: 7,
    posts: [
      makePost(7, 'delivery', {
        runId: 'run-v7',
        status: 'completed',
        effective: true,
        reviewBasis: { kind: 'live' },
      }, { sourceRunId: 'run-v7' }),
    ],
    runs: [{ runId: 'run-v7', memberId: 'author', adapter: 'agy-acp', status: 'completed' }],
  });
  const staleSummary = deriveCaseDeliverySummary({
    compact: rl,
    full: staleDetail,
    detailStale: true,
  })!;
  assert.equal(staleSummary.incompleteOrStale, true);
  assert.equal(staleSummary.currentDelivery, null);
  assert.equal(staleSummary.latestIneffectiveAttempt, null);
  assert.ok(staleSummary.incompleteNotice?.includes('尚未同步至最新'));
});

test('P1-3 回归：single 递增计数 currentV 与历史 Post ID 碰撞不选错交付，显式 close(acceptVersion) 仍按指定版本回选', () => {
  const singleCase = makeCase({ template: 'single', state: 'closed' });

  const afterFailThenOk = deriveCaseDeliverySummary({
    compact: singleCase,
    full: makeDetail(singleCase, {
      currentV: 2,
      posts: [
        makePost(2, 'delivery', {
          runId: 'run-s1',
          status: 'failed',
          reason: 'run_failed',
          reviewBasis: { kind: 'live' },
        }, { segment: 1, sourceRunId: 'run-s1' }),
        makePost(6, 'delivery', {
          runId: 'run-s2',
          status: 'completed',
          reviewBasis: { kind: 'live', workspaceId: 'ws-2' },
        }, { segment: 2, sourceRunId: 'run-s2' }),
      ],
      runs: [
        { runId: 'run-s1', memberId: 'm1', adapter: 'agy-acp', status: 'failed', access: 'write' },
        { runId: 'run-s2', memberId: 'm1', adapter: 'agy-acp', status: 'completed', access: 'write' },
      ],
    }),
  })!;
  assert.equal(afterFailThenOk.currentDelivery?.postId, 6, '绝不可被失败帖 #2 的 ID 碰撞阻断');
  assert.equal(afterFailThenOk.currentDelivery?.sourceRunId, 'run-s2');
  assert.equal(afterFailThenOk.currentV, 2);

  const afterAskHuman = deriveCaseDeliverySummary({
    compact: singleCase,
    full: makeDetail(singleCase, {
      currentV: 2,
      posts: [
        makePost(2, 'delivery', {
          runId: 'run-ask',
          status: 'completed',
          reviewBasis: { kind: 'live', note: 'first' },
        }, { segment: 1, sourceRunId: 'run-ask' }),
        makePost(7, 'delivery', {
          runId: 'run-final',
          status: 'completed',
          reviewBasis: { kind: 'live', note: 'final' },
        }, { segment: 2, sourceRunId: 'run-final' }),
      ],
      runs: [
        { runId: 'run-ask', memberId: 'm1', adapter: 'agy-acp', status: 'completed', access: 'write' },
        { runId: 'run-final', memberId: 'm1', adapter: 'agy-acp', status: 'completed', access: 'write' },
      ],
    }),
  })!;
  assert.equal(afterAskHuman.currentDelivery?.postId, 7, '计数模式应选择最新完成态最终交付 #7');
  assert.equal(afterAskHuman.currentDelivery?.basis?.note, 'final');

  const explicitAdopt = deriveCaseDeliverySummary({
    compact: singleCase,
    full: makeDetail(singleCase, {
      currentV: 2,
      posts: [
        makePost(2, 'delivery', {
          runId: 'run-v1',
          status: 'completed',
          reviewBasis: { kind: 'live', note: 'adopted-old' },
        }, { segment: 1, sourceRunId: 'run-v1' }),
        makePost(7, 'delivery', {
          runId: 'run-v2',
          status: 'completed',
          reviewBasis: { kind: 'live', note: 'newer' },
        }, { segment: 2, sourceRunId: 'run-v2' }),
        makePost(8, 'control', {
          action: 'close',
          acceptedVersion: 2,
          reason: 'manual_close',
          exit: { class: 'converged', reason: 'manual_close', anchor: { stage: 'single', deliveryPostId: 2 } },
        }, { segment: 2, fromMember: null }),
      ],
      runs: [
        { runId: 'run-v1', memberId: 'm1', adapter: 'agy-acp', status: 'completed', access: 'write' },
        { runId: 'run-v2', memberId: 'm1', adapter: 'agy-acp', status: 'completed', access: 'write' },
      ],
    }),
  })!;
  assert.equal(explicitAdopt.currentDelivery?.postId, 2, '显式 numeric acceptVersion 应遵循指定版本 #2');
  assert.equal(explicitAdopt.currentDelivery?.basis?.note, 'adopted-old');

  const waitingSingle = makeCase({ template: 'single', state: 'waiting' });
  const onlyFailed = deriveCaseDeliverySummary({
    compact: waitingSingle,
    full: makeDetail(waitingSingle, {
      currentV: 1,
      posts: [
        makePost(2, 'delivery', { runId: 'run-f1', status: 'failed' }, { sourceRunId: 'run-f1' }),
      ],
      runs: [{ runId: 'run-f1', memberId: 'm1', adapter: 'agy-acp', status: 'failed' }],
    }),
  })!;
  assert.equal(onlyFailed.currentDelivery, null);
  assert.equal(onlyFailed.currentV, 1);
});

test('P1-4 回归：补丁缺失/不可读或与清单计数矛盾时返回 patch_missing_or_empty，绝不误报 no_baseline_changes', () => {
  const changedBasis = deriveRunReviewBasis(
    makeRun({
      runId: 'r-missing-patch',
      result: {
        reviewBasis: {
          kind: 'frozen',
          filesPath: 'f',
          diffPath: 'd',
          hasChanges: true,
          changedCount: 2,
          addedCount: 0,
          deletedCount: 0,
        },
      },
    }),
    false,
  );
  const m1 = deriveRunDiffTabMode({
    run: { hasDiff: true, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: changedBasis,
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: null,
  });
  assert.equal(m1.mode, 'frozen_empty_patch');
  assert.equal(m1.emptyReason, 'patch_missing_or_empty');
  assert.ok(m1.description.includes('2 处修改'));

  const delBasis = deriveRunReviewBasis(
    makeRun({
      runId: 'r-del-nodiff',
      result: {
        reviewBasis: {
          kind: 'frozen',
          filesPath: 'f',
          diffPath: 'd',
          hasChanges: true,
          changedCount: 0,
          addedCount: 0,
          deletedCount: 1,
        },
      },
    }),
    false,
  );
  const m2 = deriveRunDiffTabMode({
    run: { hasDiff: false, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: delBasis,
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: null,
  });
  assert.equal(m2.mode, 'frozen_empty_patch');
  assert.equal(m2.emptyReason, 'patch_missing_or_empty');

  const uaBasis = deriveRunReviewBasis(
    makeRun({
      runId: 'r-ua-empty',
      result: { reviewBasis: { kind: 'unavailable', reason: 'comparison_diff_unreadable' } },
    }),
    false,
  );
  const m3 = deriveRunDiffTabMode({
    run: { hasDiff: true, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: uaBasis,
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: true,
    disclosure: null,
  });
  assert.equal(m3.mode, 'frozen_empty_patch');
  assert.equal(m3.emptyReason, 'patch_missing_or_empty');

  const truncZeroBasis = deriveRunReviewBasis(
    makeRun({
      runId: 'r-trunc-zero',
      result: {
        reviewBasis: {
          kind: 'frozen',
          filesPath: 'f',
          diffPath: 'd',
          hasChanges: true,
          changedCount: 0,
          addedCount: 0,
          deletedCount: 0,
          truncated: true,
        },
      },
    }),
    false,
  );
  const m4 = deriveRunDiffTabMode({
    run: { hasDiff: true, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: truncZeroBasis,
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: true,
    disclosure: null,
  });
  assert.equal(m4.mode, 'frozen_empty_patch');
  assert.equal(m4.emptyReason, 'patch_missing_or_empty');

  const zeroBasis = deriveRunReviewBasis(
    makeRun({
      runId: 'r-err',
      result: {
        reviewBasis: {
          kind: 'frozen',
          filesPath: 'f',
          diffPath: 'd',
          hasChanges: false,
          changedCount: 0,
          addedCount: 0,
          deletedCount: 0,
        },
      },
    }),
    false,
  );
  const m5 = deriveRunDiffTabMode({
    run: { hasDiff: true, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: zeroBasis,
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    diffBufferError: '网络超时',
    disclosure: null,
  });
  assert.equal(m5.mode, 'diff_viewer');
});

test('P1-5 回归：未生效交付无 payload.reason 时自可见结算控制帖提取裁决原因，且不把 unavailable.reason 混写为裁决原因', () => {
  const rl = makeCase({ template: 'review_loop', state: 'waiting' });
  const summary = deriveCaseDeliverySummary({
    compact: rl,
    full: makeDetail(rl, {
      currentV: 3,
      posts: [
        makePost(3, 'delivery', {
          runId: 'run-v1',
          stage: 'implement',
          cycle: 0,
          status: 'completed',
          effective: true,
          reviewBasis: { kind: 'live', workspaceId: 'ws-1' },
        }, { segment: 1, sourceRunId: 'run-v1' }),
        makePost(7, 'delivery', {
          runId: 'run-v2',
          stage: 'rework',
          cycle: 1,
          status: 'completed',
          effective: false,
          reviewBasis: { kind: 'live', workspaceId: 'ws-1' },
        }, { segment: 2, sourceRunId: 'run-v2' }),
        makePost(8, 'control', {
          action: 'pause',
          source: 'settlement',
          exit: {
            class: 'needs_ruling',
            reason: 'rework_outcome_missing',
            anchor: { stage: 'rework', deliveryPostId: 7 },
          },
        }, { segment: 2, fromMember: null }),
      ],
      runs: [
        { runId: 'run-v1', memberId: 'author', adapter: 'agy-acp', status: 'completed', access: 'write' },
        { runId: 'run-v2', memberId: 'author', adapter: 'agy-acp', status: 'completed', access: 'write' },
      ],
    }),
  })!;
  assert.equal(summary.currentDelivery?.postId, 3);
  assert.equal(summary.latestIneffectiveAttempt?.postId, 7);
  assert.equal(summary.latestIneffectiveAttempt?.reason, 'rework_outcome_missing');

  const unavailOnly = deriveCaseDeliverySummary({
    compact: rl,
    full: makeDetail(rl, {
      currentV: 0,
      posts: [
        makePost(9, 'delivery', {
          runId: 'run-ua',
          stage: 'rework',
          status: 'completed',
          effective: false,
          reviewBasis: { kind: 'unavailable', reason: 'comparison_diff_truncated' },
        }, { sourceRunId: 'run-ua' }),
      ],
      runs: [{ runId: 'run-ua', memberId: 'author', adapter: 'agy-acp', status: 'completed' }],
    }),
  })!;
  assert.equal(unavailOnly.latestIneffectiveAttempt?.reason, null);
  assert.equal(unavailOnly.latestIneffectiveAttempt?.basis?.reasonCode, 'comparison_diff_truncated');
});
