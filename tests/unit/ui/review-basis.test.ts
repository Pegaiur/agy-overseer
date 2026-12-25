// tests/unit/ui/review-basis.test.ts — ReviewBasis 三态、Diff 三路分流与 Case 有效交付纯可移植单测（零 node:* 业务依赖，接入 test:portable）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardPostProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
} from '@ovsr/protocol/ui';
import {
  deriveCaseDeliverySummary,
  deriveRunDiffTabMode,
  deriveRunReviewBasis,
  parseReviewBasis,
} from '@ovsr/ui';

function makeRun(
  overrides: Partial<BoardRunProjection> & { readonly runId: string },
): BoardRunProjection {
  const ts = '2026-12-25T00:00:00.000Z';
  return {
    id: overrides.runId,
    caseId: 'case-1',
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
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    endedAt: ts,
    releasedAt: ts,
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

function makeCase(
  overrides: Partial<BoardCompactCaseProjection> = {},
): BoardCompactCaseProjection {
  const ts = '2026-12-25T00:00:00.000Z';
  return {
    caseId: 'case-1',
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: '/demo/repo',
    title: 'Case 1',
    state: 'waiting',
    reason: null,
    revision: 2,
    segment: 1,
    waitId: 'case-1.s1',
    remainingRuns: 3,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: ts,
    updatedAt: ts,
    closedAt: null,
    ...overrides,
  };
}

function makeDetail(
  base: BoardCompactCaseProjection,
  extra: Partial<Pick<BoardCaseDetailProjection, 'currentV' | 'currentQ' | 'posts' | 'runs'>> = {},
): BoardCaseDetailProjection {
  return {
    ...base,
    id: base.caseId,
    brief: 'brief',
    actorSubject: 'host',
    config: {},
    members: [],
    returnHolds: {},
    currentV: extra.currentV ?? 0,
    currentQ: extra.currentQ ?? 0,
    posts: extra.posts ?? [],
    runs: extra.runs ?? [],
    workspaces: [],
  };
}

function makePost(
  id: number,
  kind: string,
  payload: Record<string, unknown>,
  extra: Partial<BoardPostProjection> = {},
): BoardPostProjection {
  return {
    id,
    caseId: 'case-1',
    segment: 1,
    kind,
    fromMember: 'author',
    toMembers: null,
    refPostId: null,
    sourceRunId: null,
    requestId: null,
    payload,
    receipt: null,
    createdAt: '2026-12-25T00:00:00.000Z',
    ...extra,
  };
}

test('parseReviewBasis 与 deriveRunReviewBasis：blindHidden 严格短路、live 写/只读分流、frozen 基线与上版分离、unavailable 中文说明与缺失不伪造', () => {
  assert.equal(parseReviewBasis(null), null);
  assert.equal(parseReviewBasis({ kind: 'unknown' }), null);
  assert.equal(parseReviewBasis({ kind: 'frozen', changedCount: 1 }), null);

  // 1. 缺失 reviewBasis 不伪造推断
  const missingRun = makeRun({ runId: 'r-miss', result: {} });
  assert.equal(deriveRunReviewBasis(missingRun, false), null);

  // 2. blindHidden === true 严格短路返回 null
  const blindRun = makeRun({
    runId: 'r-blind',
    result: {
      reviewBasis: {
        kind: 'unavailable',
        reason: 'SECRET_REASON',
      },
    },
  });
  assert.equal(deriveRunReviewBasis(blindRun, true), null);

  // 3. live 写运行 vs 只读运行
  const liveWriteRun = makeRun({
    runId: 'r-live-w',
    access: 'write',
    result: {
      reviewBasis: {
        kind: 'live',
        workspaceId: 'ws-main',
        scope: ['packages/ui/src'],
        note: '主工作区未冻结',
      },
    },
  });
  const liveWrite = deriveRunReviewBasis(liveWriteRun, false)!;
  assert.equal(liveWrite.kind, 'live');
  assert.equal(liveWrite.access, 'write');
  assert.equal(liveWrite.tone, 'amber');
  assert.ok(liveWrite.badgeLabel.includes('现场未冻结'));
  assert.ok(liveWrite.summary.includes('严禁按 0 变更解读'));
  assert.deepEqual(liveWrite.scope, ['packages/ui/src']);
  assert.equal(liveWrite.note, '主工作区未冻结');

  const liveReadRun = makeRun({
    runId: 'r-live-r',
    access: 'read',
    result: {
      reviewBasis: {
        kind: 'live',
        workspaceId: 'ws-main',
        scope: ['docs/specs'],
        note: '只读观察现场',
      },
    },
  });
  const liveRead = deriveRunReviewBasis(liveReadRun, false)!;
  assert.equal(liveRead.kind, 'live');
  assert.equal(liveRead.access, 'read');
  assert.equal(liveRead.tone, 'info');
  assert.ok(liveRead.badgeLabel.includes('direct 只读'));
  assert.ok(liveRead.summary.includes('只读运行未生成冻结 Diff 快照'));
  assert.equal(liveRead.summary.includes('修改'), false);

  // 4. frozen：区分相对基线文件计数与相对上版 hasChanges + 截断/缺口/越界徽章
  const frozenNoChange = deriveRunReviewBasis(
    makeRun({
      runId: 'r-frz-nc',
      result: {
        reviewBasis: {
          kind: 'frozen',
          filesPath: '/runs/r/files.json',
          diffPath: '/runs/r/diff.patch',
          hasChanges: false,
          changedCount: 3,
          addedCount: 1,
          deletedCount: 0,
          truncated: true,
          scopeGapsCount: 2,
          outOfScopeCount: 4,
          comparedToRunId: 'r-prev-1',
        },
      },
    }),
    false,
  )!;
  assert.equal(frozenNoChange.kind, 'frozen');
  assert.equal(frozenNoChange.tone, 'amber');
  assert.equal(frozenNoChange.changedCount, 3);
  assert.equal(frozenNoChange.addedCount, 1);
  assert.equal(frozenNoChange.deletedCount, 0);
  assert.equal(frozenNoChange.baselineTotalCount, 4);
  assert.equal(frozenNoChange.hasChanges, false);
  assert.equal(frozenNoChange.comparedToRunId, 'r-prev-1');
  assert.equal(frozenNoChange.comparisonLabel, '相对上版无实质变化');
  assert.equal(frozenNoChange.truncated, true);
  assert.equal(frozenNoChange.scopeGapsCount, 2);
  assert.equal(frozenNoChange.outOfScopeCount, 4);

  const frozenChanged = deriveRunReviewBasis(
    makeRun({
      runId: 'r-frz-chg',
      result: {
        reviewBasis: {
          kind: 'frozen',
          filesPath: '/runs/r2/files.json',
          diffPath: '/runs/r2/diff.patch',
          hasChanges: true,
          changedCount: 2,
          addedCount: 0,
          deletedCount: 1,
          comparedToRunId: 'r-prev-1',
        },
      },
    }),
    false,
  )!;
  assert.equal(frozenChanged.tone, 'green');
  assert.equal(frozenChanged.comparisonLabel, '相对上版存在实质变化');

  // 5. unavailable：不同规范 reason 映射与红/琥珀色区分
  const unavailBase = deriveRunReviewBasis(
    makeRun({ runId: 'r-ua-1', result: { reviewBasis: { kind: 'unavailable', reason: 'missing_baseline_commit' } } }),
    false,
  )!;
  assert.equal(unavailBase.kind, 'unavailable');
  assert.equal(unavailBase.tone, 'red');
  assert.equal(unavailBase.reasonCode, 'missing_baseline_commit');
  assert.ok(unavailBase.summary.includes('missing_baseline_commit'));

  const unavailTrunc = deriveRunReviewBasis(
    makeRun({ runId: 'r-ua-2', result: { reviewBasis: { kind: 'unavailable', reason: 'comparison_diff_truncated' } } }),
    false,
  )!;
  assert.equal(unavailTrunc.kind, 'unavailable');
  assert.equal(unavailTrunc.tone, 'amber');
  assert.equal(unavailTrunc.reasonCode, 'comparison_diff_truncated');
  assert.ok(unavailTrunc.summary.includes('截断'));
});

test('deriveRunDiffTabMode：严格三路分流（路 A 可读补丁/未证实 0B、路 B 已证实 0B 四类精细空态、路 C 无产物四子态）', () => {
  // 路 A：unavailable + hasDiff=true + diffBytes > 0 -> 保留 DiffViewer
  const uaBasis = deriveRunReviewBasis(
    makeRun({ runId: 'r1', result: { reviewBasis: { kind: 'unavailable', reason: 'comparison_diff_truncated' } } }),
    false,
  );
  assert.equal(
    deriveRunDiffTabMode({
      run: { hasDiff: true, access: 'write' },
      runDetailLoaded: true,
      reviewBasis: uaBasis,
      diffTotalBytes: 2048,
      diffBufferContent: '',
      diffBufferLoaded: false,
      disclosure: null,
    }).mode,
    'diff_viewer',
  );

  // 路 A：runDetail 尚未加载且 diffBuffer 未加载时，diffBytes=0 不误判已证实 0B
  assert.equal(
    deriveRunDiffTabMode({
      run: { hasDiff: true, access: 'write' },
      runDetailLoaded: false,
      reviewBasis: null,
      diffTotalBytes: 0,
      diffBufferContent: '',
      diffBufferLoaded: false,
      disclosure: null,
    }).mode,
    'diff_viewer',
  );

  // 路 B-1：0 B rework_no_change（相对基线无修改/删除且相对上版无实质变化）
  const ncBasis = deriveRunReviewBasis(
    makeRun({
      runId: 'r-nc',
      result: {
        reviewBasis: {
          kind: 'frozen',
          filesPath: 'f',
          diffPath: 'd',
          hasChanges: false,
          changedCount: 0,
          addedCount: 0,
          deletedCount: 0,
          comparedToRunId: 'r-v1',
        },
      },
    }),
    false,
  );
  const b1 = deriveRunDiffTabMode({
    run: { hasDiff: true, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: ncBasis,
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: null,
  });
  assert.equal(b1.mode, 'frozen_empty_patch');
  assert.equal(b1.emptyReason, 'rework_no_change');

  // 路 B-2：仅未追踪 addedFiles
  const addedBasis = deriveRunReviewBasis(
    makeRun({
      runId: 'r-add',
      result: {
        reviewBasis: {
          kind: 'frozen',
          filesPath: 'f',
          diffPath: 'd',
          hasChanges: true,
          changedCount: 0,
          addedCount: 1,
          deletedCount: 0,
        },
      },
    }),
    false,
  );
  const b2 = deriveRunDiffTabMode({
    run: { hasDiff: true, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: addedBasis,
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: {
      changedFiles: 0,
      addedFilesCount: 1,
      deletedFilesCount: 0,
      diffTruncated: false,
      addedFilesList: [{ path: 'a.ts', bytes: 100, truncated: false }],
      outOfScope: [],
      scopeGaps: [],
    },
  });
  assert.equal(b2.mode, 'frozen_empty_patch');
  assert.equal(b2.emptyReason, 'untracked_added_only');

  // 路 B-3：变更全在 outOfScope / scopeGaps
  const b3 = deriveRunDiffTabMode({
    run: { hasDiff: false, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: deriveRunReviewBasis(
      makeRun({
        runId: 'r-oos',
        result: {
          reviewBasis: {
            kind: 'frozen',
            filesPath: 'f',
            diffPath: 'd',
            hasChanges: false,
            changedCount: 0,
            addedCount: 0,
            deletedCount: 0,
            outOfScopeCount: 2,
          },
        },
      }),
      false,
    ),
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: {
      changedFiles: 0,
      addedFilesCount: 0,
      deletedFilesCount: 0,
      diffTruncated: false,
      addedFilesList: [],
      outOfScope: ['README.md'],
      scopeGaps: [],
    },
  });
  assert.equal(b3.mode, 'frozen_empty_patch');
  assert.equal(b3.emptyReason, 'out_of_scope_or_gaps_only');

  // 路 B-4：相对基线确无变更
  const b4 = deriveRunDiffTabMode({
    run: { hasDiff: true, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: deriveRunReviewBasis(
      makeRun({
        runId: 'r-zero',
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
    ),
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: null,
  });
  assert.equal(b4.mode, 'frozen_empty_patch');
  assert.equal(b4.emptyReason, 'no_baseline_changes');

  // 路 C：live write / live read / unavailable / no_artifact
  const cWrite = deriveRunDiffTabMode({
    run: { hasDiff: false, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: deriveRunReviewBasis(
      makeRun({ runId: 'lw', access: 'write', result: { reviewBasis: { kind: 'live' } } }),
      false,
    ),
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: null,
  });
  assert.equal(cWrite.mode, 'no_diff_artifact');
  assert.equal(cWrite.reason, 'live_write');

  const cRead = deriveRunDiffTabMode({
    run: { hasDiff: false, access: 'read' },
    runDetailLoaded: true,
    reviewBasis: deriveRunReviewBasis(
      makeRun({ runId: 'lr', access: 'read', result: { reviewBasis: { kind: 'live' } } }),
      false,
    ),
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: null,
  });
  assert.equal(cRead.mode, 'no_diff_artifact');
  assert.equal(cRead.reason, 'live_read');

  const cUa = deriveRunDiffTabMode({
    run: { hasDiff: false, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: uaBasis,
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: null,
  });
  assert.equal(cUa.mode, 'no_diff_artifact');
  assert.equal(cUa.reason, 'unavailable');

  const cNone = deriveRunDiffTabMode({
    run: { hasDiff: false, access: 'write' },
    runDetailLoaded: true,
    reviewBasis: null,
    diffTotalBytes: 0,
    diffBufferContent: '',
    diffBufferLoaded: false,
    disclosure: null,
  });
  assert.equal(cNone.mode, 'no_diff_artifact');
  assert.equal(cNone.reason, 'no_artifact');
});

test('deriveCaseDeliverySummary：consult/salon 无交付返回 null、single 计数 currentV、review_loop effective:false、acceptVersion 重采纳与不借旧版依据', () => {
  // 1. consult 无交付不渲染空卡片
  const consultCase = makeCase({ template: 'consult' });
  assert.equal(
    deriveCaseDeliverySummary({
      compact: consultCase,
      full: makeDetail(consultCase, { posts: [makePost(1, 'reply', { text: 'ok' })], currentV: 0 }),
    }),
    null,
  );

  // 2. single 首轮 currentV=1 计数语义（postId=50 != 1）
  const singleCase = makeCase({ template: 'single', state: 'closed' });
  const singleSummary = deriveCaseDeliverySummary({
    compact: singleCase,
    full: makeDetail(singleCase, {
      currentV: 1,
      posts: [
        makePost(50, 'delivery', {
          runId: 'run-s1',
          stage: 'single',
          status: 'completed',
          effective: true,
          reviewBasis: { kind: 'live', workspaceId: 'ws-1' },
        }, { sourceRunId: 'run-s1' }),
      ],
      runs: [{ runId: 'run-s1', memberId: 'author', adapter: 'agy-acp', status: 'completed', access: 'write' }],
    }),
  })!;
  assert.equal(singleSummary.currentDelivery?.postId, 50);
  assert.equal(singleSummary.currentDelivery?.basis?.kind, 'live');
  assert.equal(singleSummary.latestIneffectiveAttempt, null);

  // 3. review_loop：当前有效 V1 + 最新 effective:false（rework_no_change）+ 渐进 disclosure
  const rlCase = makeCase({ template: 'review_loop' });
  const v1RunDetail: BoardRunDetailProjection = {
    ...makeRun({
      runId: 'run-v1',
      result: {
        manifest: {
          changed: ['a.ts'],
          added: [],
          deleted: [],
          addedFiles: [],
          outOfScope: ['outside.md'],
          scopeGaps: [],
        },
      },
    }),
    projectRoot: '/demo/repo',
    caseState: 'waiting',
    workspace: null,
  };
  const rlSummary = deriveCaseDeliverySummary({
    compact: rlCase,
    full: makeDetail(rlCase, {
      currentV: 10,
      posts: [
        makePost(10, 'delivery', {
          runId: 'run-v1',
          stage: 'implement',
          cycle: 0,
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
            outOfScopeCount: 1,
          },
        }, { sourceRunId: 'run-v1' }),
        makePost(20, 'delivery', {
          runId: 'run-v2',
          stage: 'rework',
          cycle: 1,
          status: 'completed',
          effective: false,
          reason: 'rework_no_change',
          reviewBasis: {
            kind: 'frozen',
            filesPath: 'f2',
            diffPath: 'd2',
            hasChanges: false,
            changedCount: 1,
            addedCount: 0,
            deletedCount: 0,
            comparedToRunId: 'run-v1',
          },
        }, { segment: 2, sourceRunId: 'run-v2' }),
      ],
      runs: [
        { runId: 'run-v1', memberId: 'author', adapter: 'agy-acp', status: 'completed', access: 'write' },
        { runId: 'run-v2', memberId: 'author', adapter: 'agy-acp', status: 'completed', access: 'write' },
      ],
    }),
    runDetails: { 'run-v1': v1RunDetail },
  })!;
  assert.equal(rlSummary.currentDelivery?.postId, 10);
  assert.deepEqual(rlSummary.currentDelivery?.disclosure?.outOfScope, ['outside.md']);
  assert.equal(rlSummary.latestIneffectiveAttempt?.postId, 20);
  assert.equal(rlSummary.latestIneffectiveAttempt?.reason, 'rework_no_change');
  assert.equal(rlSummary.latestIneffectiveAttempt?.basis?.comparedToRunId, 'run-v1');

  // 4. 结案 acceptVersion 重采纳旧版本（currentV=10, 存在更新的有效 post#20）且不借旧版 reviewBasis
  const closedCase = makeCase({ template: 'review_loop', state: 'closed' });
  const acceptOldSummary = deriveCaseDeliverySummary({
    compact: closedCase,
    full: makeDetail(closedCase, {
      currentV: 10,
      posts: [
        makePost(10, 'delivery', {
          runId: 'run-v1',
          status: 'completed',
          effective: true,
          // 刻意缺少 reviewBasis：绝不可借用其他版本
        }, { sourceRunId: 'run-v1' }),
        makePost(20, 'delivery', {
          runId: 'run-v2',
          status: 'completed',
          effective: true,
          reviewBasis: {
            kind: 'frozen',
            filesPath: 'f2',
            diffPath: 'd2',
            hasChanges: true,
            changedCount: 9,
            addedCount: 0,
            deletedCount: 0,
          },
        }, { sourceRunId: 'run-v2' }),
      ],
      runs: [
        { runId: 'run-v1', memberId: 'author', adapter: 'agy-acp', status: 'completed' },
        { runId: 'run-v2', memberId: 'author', adapter: 'agy-acp', status: 'completed' },
      ],
    }),
  })!;
  assert.equal(acceptOldSummary.currentDelivery?.postId, 10);
  assert.equal(acceptOldSummary.currentDelivery?.basis, null, '缺失 reviewBasis 绝不借用其他版本');
  assert.equal(acceptOldSummary.latestIneffectiveAttempt, null, '更新的有效交付绝不误报未生效尝试');

  // 5. currentV === 0 不伪造当前有效交付，仍保留最新未生效尝试
  const zeroV = deriveCaseDeliverySummary({
    compact: rlCase,
    full: makeDetail(rlCase, {
      currentV: 0,
      posts: [
        makePost(30, 'delivery', {
          runId: 'run-fail',
          effective: false,
          reason: 'rework_outcome_missing',
          reviewBasis: { kind: 'live' },
        }, { sourceRunId: 'run-fail' }),
      ],
      runs: [{ runId: 'run-fail', memberId: 'author', adapter: 'agy-acp', status: 'completed' }],
    }),
  })!;
  assert.equal(zeroV.currentDelivery, null);
  assert.equal(zeroV.latestIneffectiveAttempt?.postId, 30);
  assert.equal(zeroV.latestIneffectiveAttempt?.reason, 'rework_outcome_missing');
});

test('deriveCaseDeliverySummary：盲审双保险遮罩（含仅 payload.runId 缺 hidden、不误遮公开作者交付、不借全局缓存绕过）与 postsIncomplete/detailStale 保护', () => {
  const blindCase = makeCase({
    template: 'review_loop',
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 200 },
  });

  // 即使全局 runs 缓存中有非 hidden 版本的 run-blind-x，也绝不能绕过当前详情盲审遮罩
  const staleGlobalRun = makeRun({
    runId: 'run-blind-x',
    hidden: false,
    blindPending: false,
    result: {
      manifest: {
        changed: ['SECRET_FILE.ts'],
        added: [],
        deleted: [],
        addedFiles: [],
        outOfScope: ['SECRET_OOS.ts'],
        scopeGaps: [],
      },
    },
  });

  const summary = deriveCaseDeliverySummary({
    compact: blindCase,
    full: makeDetail(blindCase, {
      currentV: 100,
      currentQ: 200,
      posts: [
        makePost(100, 'delivery', {
          runId: 'run-author-pub',
          stage: 'implement',
          status: 'completed',
          effective: true,
          reviewBasis: {
            kind: 'frozen',
            filesPath: 'f-pub',
            diffPath: 'd-pub',
            hasChanges: true,
            changedCount: 2,
            addedCount: 0,
            deletedCount: 0,
          },
        }, { segment: 1, sourceRunId: 'run-author-pub' }),
        makePost(200, 'solicit', { independentReview: true }, { segment: 2, fromMember: 'host', toMembers: ['rev-blind'] }),
        // 故意缺少 hidden/blindPending 且 sourceRunId=null，仅 payload.runId 指向盲审 Run
        makePost(205, 'delivery', {
          runId: 'run-blind-x',
          stage: 'rework',
          effective: false,
          reason: 'SECRET_BLIND_REASON',
          reviewBasis: { kind: 'unavailable', reason: 'SECRET_UNAVAIL_CODE' },
        }, { segment: 2, fromMember: 'rev-blind', sourceRunId: null }),
      ],
      runs: [
        { runId: 'run-author-pub', memberId: 'author', adapter: 'agy-acp', segment: 1, triggerPostId: 90, status: 'completed' },
        { runId: 'run-blind-x', memberId: 'rev-blind', adapter: 'codex-gpt', segment: 2, triggerPostId: 200, status: 'completed' },
      ],
    }),
    runs: [staleGlobalRun],
  })!;

  // 公开作者交付绝不因整案 blindReviewPending 被误遮
  assert.equal(summary.currentDeliveryBlindHidden, false);
  assert.equal(summary.currentDelivery?.postId, 100);
  assert.equal(summary.currentDelivery?.basis?.changedCount, 2);

  // 盲审交付（仅 payload.runId 命中）必须被彻底遮罩，零泄漏
  assert.equal(summary.latestIneffectiveAttempt?.blindHidden, true);
  assert.equal(summary.latestIneffectiveAttempt?.basis, null);
  assert.equal(summary.latestIneffectiveAttempt?.reason, null);
  assert.equal(summary.latestIneffectiveAttempt?.sourceRunId, null);
  assert.equal(summary.latestIneffectiveAttempt?.disclosure, null);

  // postsIncomplete 完整性门禁优先：未到达末页时绝不把旧帖标为当前有效交付或最近尝试
  const incompleteOnly = deriveCaseDeliverySummary({
    compact: blindCase,
    full: makeDetail(blindCase, {
      currentV: 100,
      posts: [
        makePost(100, 'delivery', { runId: 'run-author-pub', effective: true }, { sourceRunId: 'run-author-pub' }),
      ],
      runs: [{ runId: 'run-author-pub', memberId: 'author', adapter: 'agy-acp', status: 'completed' }],
    }),
    postsIncomplete: true,
  })!;
  assert.equal(incompleteOnly.incompleteOrStale, true);
  assert.equal(incompleteOnly.currentDelivery, null);
  assert.equal(incompleteOnly.latestIneffectiveAttempt, null);
  assert.ok(incompleteOnly.incompleteNotice?.includes('未完整续页'));

  // detailStale 陈旧门禁优先：详情过期时绝不呈现当前有效交付
  const staleOnly = deriveCaseDeliverySummary({
    compact: blindCase,
    full: makeDetail(blindCase, {
      currentV: 100,
      posts: [
        makePost(100, 'delivery', { runId: 'run-author-pub', effective: true }, { sourceRunId: 'run-author-pub' }),
      ],
      runs: [{ runId: 'run-author-pub', memberId: 'author', adapter: 'agy-acp', status: 'completed' }],
    }),
    detailStale: true,
  })!;
  assert.equal(staleOnly.incompleteOrStale, true);
  assert.equal(staleOnly.currentDelivery, null);
  assert.equal(staleOnly.latestIneffectiveAttempt, null);
  assert.ok(staleOnly.incompleteNotice?.includes('尚未同步至最新'));
});
