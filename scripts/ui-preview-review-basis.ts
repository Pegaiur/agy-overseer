// scripts/ui-preview-review-basis.ts — Wave 2 离线看样专用场景：ReviewBasis 三态（live 写/只读、frozen 0B/返工无变化、unavailable 共存补丁与缺基线、盲审双保险遮罩）

import type {
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardEmbeddedCaseRun,
  BoardPostProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import type { PreviewScenario } from './ui-preview-scenarios.ts';

const isoAt = (baseMs: number, offsetSec: number): string =>
  new Date(baseMs + offsetSec * 1000).toISOString();

function makeWs(
  id: string, checkoutRoot: string, repoKey: string, ownerCaseId: string | null,
  kind: 'worktree' | 'direct', baseCommit: string | null, nowMs: number,
): BoardWorkspaceProjection {
  const ts = isoAt(nowMs, -600);
  return {
    id, checkoutKey: `ck-${id}`, checkoutRoot, repoKey, kind, baseCommit,
    ownerCaseId, writerRunId: null, lifecycle: { managed: true }, createdAt: ts, updatedAt: ts,
  };
}

function makeRun(
  nowMs: number,
  overrides: Partial<BoardRunProjection> &
    Pick<BoardRunProjection, 'runId' | 'caseId' | 'memberId' | 'adapter' | 'status'>,
): BoardRunProjection {
  const createdAt = overrides.createdAt ?? isoAt(nowMs, -300);
  const tsEnd = overrides.updatedAt ?? isoAt(nowMs, -30);
  return {
    id: overrides.runId, segment: 1, triggerPostId: null, workspaceId: 'ws-rb-main',
    purpose: 'implement', access: 'write', instanceId: 'preview-inst-rb',
    input: { model: 'demo-model-pro', reasoningEffort: 'high' },
    execution: { model: 'demo-model-pro', observed: { model: 'demo-model-pro', thought_level: 'high' } },
    binding: { config: { requested: { model: 'demo-model-pro', thought_level: 'high' }, observed: { model: 'demo-model-pro', thought_level: 'high' } } },
    sessionKey: `sess-${overrides.runId}`, memoryKey: null, turnId: `turn-${overrides.runId}`,
    reason: null, sendState: 'bound', activityText: null, result: null,
    createdAt, startedAt: createdAt, updatedAt: tsEnd, endedAt: overrides.endedAt ?? tsEnd,
    releasedAt: overrides.releasedAt ?? tsEnd, projectId: 'proj-demo', conversationId: 'a01680b6-demo-01',
    isolation: 'worktree', canStop: false, hasScene: true, canOpenScene: true,
    preview: null, reportPreview: null, reportTruncated: false, hasReport: true, hasDiff: false,
    reportBytes: 512, diffBytes: 0, reportPath: `/demo-workspace/runs/${overrides.runId}/report.md`,
    diffPath: null, beforeCount: 0, afterCount: 0, ...overrides,
  };
}

const makeRunDetail = (
  run: BoardRunProjection, caseState: 'running' | 'waiting' | 'closed', workspace: BoardWorkspaceProjection | null,
): BoardRunDetailProjection => ({ ...run, projectRoot: '/demo-workspace/overseer-demo', caseState, workspace });

function makeCase(
  nowMs: number,
  overrides: Partial<BoardCompactCaseProjection> &
    Pick<BoardCompactCaseProjection, 'caseId' | 'template' | 'title' | 'state'>,
): BoardCompactCaseProjection {
  const updatedAt = overrides.updatedAt ?? isoAt(nowMs, -30);
  return {
    projectId: 'proj-demo', projectRoot: '/demo-workspace/overseer-demo', reason: null,
    revision: 3, segment: 1, waitId: `wait-${overrides.caseId}`, remainingRuns: 4,
    blindReviewPending: false, blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [], exit: null, activeRunCount: 0, conversationId: 'a01680b6-demo-01',
    createdAt: isoAt(nowMs, -900), updatedAt, closedAt: overrides.state === 'closed' ? updatedAt : null,
    ...overrides,
  };
}

const makePost = (
  nowMs: number,
  overrides: Partial<BoardPostProjection> & Pick<BoardPostProjection, 'id' | 'caseId' | 'kind' | 'payload'>,
): BoardPostProjection => ({
  segment: 1, fromMember: 'author', toMembers: null, refPostId: null,
  sourceRunId: null, requestId: `req-${overrides.id}`, receipt: null,
  createdAt: isoAt(nowMs, -120), ...overrides,
});

const toEmbedded = (r: BoardRunProjection): BoardEmbeddedCaseRun => ({
  ...r, isUnresolvedUnknown: r.status === 'unknown' && !r.releasedAt,
});

const TRUNCATED_SAMPLE_DIFF = [
  'diff --git a/packages/ui/src/review-basis.ts b/packages/ui/src/review-basis.ts',
  'index 1111111..2222222 100644',
  '--- a/packages/ui/src/review-basis.ts',
  '+++ b/packages/ui/src/review-basis.ts',
  '@@ -10,3 +10,5 @@ export function deriveRunReviewBasis() {',
  '   if (blindHidden) return null;',
  '-  return null;',
  '+  // 保留可读补丁入口：即使 comparison_diff_truncated 也不应丢失 DiffViewer',
  '+  return formatReviewBasisDisplay(parsed);',
  ' }',
  '... [diff truncated at 4 MiB limit] ...',
].join('\n');

export function buildReviewBasisPreviewScenario(
  nowMs: number,
  defaultWorkers: readonly Readonly<Record<string, unknown>>[],
): PreviewScenario {
  const demoRepo = 'git:/demo-workspace/overseer-demo/.git';
  const wsDirect = makeWs('ws-rb-direct', '/demo-workspace/overseer-demo', demoRepo, null, 'direct', 'a1b2c3d4e5f6', nowMs);
  const wsFrozen0b = makeWs('ws-rb-wt-0b', '/demo-workspace/worktrees/case-rb-0b', demoRepo, 'case-rb-0b', 'worktree', 'a1b2c3d4e5f6', nowMs);
  const wsRework = makeWs('ws-rb-wt-rework', '/demo-workspace/worktrees/case-rb-rework', demoRepo, 'case-rb-rework', 'worktree', 'a1b2c3d4e5f6', nowMs);
  const wsUnavail = makeWs('ws-rb-wt-unavail', '/demo-workspace/worktrees/case-rb-unavail', demoRepo, 'case-rb-unavail', 'worktree', null, nowMs);
  const wsBlind = makeWs('ws-rb-wt-blind', '/demo-workspace/worktrees/case-rb-blind', demoRepo, 'case-rb-blind', 'worktree', 'a1b2c3d4e5f6', nowMs);

  // 1. direct 写运行（live + access: 'write' + 无 diffPath）
  const runLiveWrite = makeRun(nowMs, {
    runId: 'run-rb-live-write', caseId: 'case-rb-live', caseTemplate: 'single',
    caseTitle: '1) direct 写运行与只读运行（live 写/只读分流）', workspaceId: wsDirect.id,
    memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', isolation: 'direct',
    status: 'completed', updatedAt: isoAt(nowMs, -20),
    preview: 'direct 写运行直接在主工作区修改，未生成冻结 Diff 快照',
    result: {
      reviewBasis: {
        kind: 'live', workspaceId: wsDirect.id, scope: ['packages/ui/src'],
        note: '主工作区未冻结且可能持续演进，请直接核实现场，严禁假定 0/0/0 变更。',
      },
    },
  });

  // 2. direct 只读运行（live + access: 'read'）
  const runLiveRead = makeRun(nowMs, {
    runId: 'run-rb-live-read', caseId: 'case-rb-live', caseTemplate: 'single',
    caseTitle: '1) direct 写运行与只读运行（live 写/只读分流）', workspaceId: wsDirect.id,
    memberId: 'reviewer', adapter: 'codex-gpt', purpose: 'consult', access: 'read', isolation: 'direct',
    ephemeral: true, canOpenScene: false, status: 'completed', updatedAt: isoAt(nowMs, -25),
    preview: 'direct 只读运行中性态提示（不误报文件修改）',
    result: {
      reviewBasis: { kind: 'live', workspaceId: wsDirect.id, scope: ['docs/specs'], note: '只读核查主工作区现状。' },
    },
  });

  // 3. worktree 冻结 0 B diff.patch（hasDiff: true, diffBytes: 0 + 仅未追踪 addedFiles + outOfScope + scopeGaps）
  const runFrozen0b = makeRun(nowMs, {
    runId: 'run-rb-frozen-0b', caseId: 'case-rb-0b', caseTemplate: 'single',
    caseTitle: '2) worktree 冻结 0 B 补丁（仅新增文件 + 越界 + 裁剪缺口）', workspaceId: wsFrozen0b.id,
    memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', status: 'completed',
    hasDiff: true, diffBytes: 0, diffPath: '/demo-workspace/runs/run-rb-frozen-0b/diff.patch',
    changedCount: 0, addedCount: 2, deletedCount: 0, updatedAt: isoAt(nowMs, -30),
    preview: '0 B diff.patch：仅未追踪新增文件 + 越界路径 + 跨范围裁剪缺口',
    result: {
      reviewBasis: {
        kind: 'frozen', filesPath: '/demo-workspace/runs/run-rb-frozen-0b/files.json',
        diffPath: '/demo-workspace/runs/run-rb-frozen-0b/diff.patch',
        hasChanges: true, changedCount: 0, addedCount: 2, deletedCount: 0, outOfScopeCount: 1, scopeGapsCount: 1,
      },
      manifest: {
        changed: [], added: ['packages/ui/src/review-basis.ts', 'packages/ui/src/components/ReviewBasisSection.tsx'], deleted: [],
        addedFiles: [
          { path: 'packages/ui/src/review-basis.ts', frozenPath: 'added/review-basis.ts', truncated: false, bytes: 9420 },
          { path: 'packages/ui/src/components/ReviewBasisSection.tsx', frozenPath: 'added/ReviewBasisSection.tsx', truncated: false, bytes: 8160 },
        ],
        outOfScope: ['scripts/local-scratch.mjs'],
        scopeGaps: [{
          kind: 'rename', oldPath: 'docs/draft-basis.md', newPath: 'packages/ui/src/review-basis.ts',
          oldInScope: false, newInScope: true, direction: 'out_to_in', reason: '跨范围重命名，旧路径位于 scope 外',
        }],
      },
    },
  });

  // 4. review_loop 返工无实质变化（V1 有效 + V2 返工 hasChanges: false 但相对基线有计数 + effective: false）
  const runReworkV1 = makeRun(nowMs, {
    runId: 'run-rb-rework-v1', caseId: 'case-rb-rework', caseTemplate: 'review_loop',
    caseTitle: '3) review_loop 返工无实质变化（当前有效交付 + 未生效尝试）', workspaceId: wsRework.id,
    segment: 1, memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', status: 'completed',
    hasDiff: true, diffBytes: 2480, diffPath: '/demo-workspace/runs/run-rb-rework-v1/diff.patch',
    changedCount: 2, addedCount: 1, deletedCount: 0, updatedAt: isoAt(nowMs, -180),
    preview: '首轮有效交付 V1（2 修改 / 1 新增）',
    result: {
      reviewBasis: {
        kind: 'frozen', filesPath: '/demo-workspace/runs/run-rb-rework-v1/files.json',
        diffPath: '/demo-workspace/runs/run-rb-rework-v1/diff.patch',
        hasChanges: true, changedCount: 2, addedCount: 1, deletedCount: 0,
      },
    },
  });

  const runReworkNoChange = makeRun(nowMs, {
    runId: 'run-rb-rework-nochange', caseId: 'case-rb-rework', caseTemplate: 'review_loop',
    caseTitle: '3) review_loop 返工无实质变化（当前有效交付 + 未生效尝试）', workspaceId: wsRework.id,
    segment: 2, memberId: 'author', adapter: 'agy-acp', purpose: 'rework', access: 'write', status: 'completed',
    hasDiff: true, diffBytes: Buffer.byteLength(TRUNCATED_SAMPLE_DIFF, 'utf8'),
    diffPath: '/demo-workspace/runs/run-rb-rework-nochange/diff.patch',
    changedCount: 2, addedCount: 1, deletedCount: 0, updatedAt: isoAt(nowMs, -40),
    preview: '返工运行：相对基线 2/1/0，但相对上版 run-rb-rework-v1 无实质变化（hasChanges=false）',
    result: {
      reviewBasis: {
        kind: 'frozen', filesPath: '/demo-workspace/runs/run-rb-rework-nochange/files.json',
        diffPath: '/demo-workspace/runs/run-rb-rework-nochange/diff.patch',
        hasChanges: false, changedCount: 2, addedCount: 1, deletedCount: 0, comparedToRunId: 'run-rb-rework-v1',
      },
    },
  });

  // 5. unavailable 共存可读补丁（comparison_diff_truncated + hasDiff: true）与无补丁（missing_baseline_commit）
  const runUnavailTrunc = makeRun(nowMs, {
    runId: 'run-rb-unavail-trunc', caseId: 'case-rb-unavail', caseTemplate: 'review_loop',
    caseTitle: '4) unavailable：截断共存补丁 vs 缺基线不可用', workspaceId: wsUnavail.id,
    segment: 2, memberId: 'author', adapter: 'agy-acp', purpose: 'rework', access: 'write', status: 'completed',
    hasDiff: true, diffBytes: Buffer.byteLength(TRUNCATED_SAMPLE_DIFF, 'utf8'),
    diffPath: '/demo-workspace/runs/run-rb-unavail-trunc/diff.patch',
    changedCount: 1, addedCount: 0, deletedCount: 0, updatedAt: isoAt(nowMs, -50),
    preview: 'unavailable(comparison_diff_truncated) 但保留可读补丁入口（零重复披露）',
    result: {
      reviewBasis: { kind: 'unavailable', reason: 'comparison_diff_truncated' },
      manifest: { changed: ['packages/ui/src/review-basis.ts'], added: [], deleted: [], addedFiles: [], outOfScope: ['README.md'], scopeGaps: [], diffTruncated: true },
    },
  });

  const runUnavailNoBase = makeRun(nowMs, {
    runId: 'run-rb-unavail-nobase', caseId: 'case-rb-unavail', caseTemplate: 'review_loop',
    caseTitle: '4) unavailable：截断共存补丁 vs 缺基线不可用', workspaceId: wsUnavail.id,
    segment: 1, memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', status: 'completed',
    updatedAt: isoAt(nowMs, -90), preview: 'unavailable(missing_baseline_commit) 且无补丁产物',
    result: { reviewBasis: { kind: 'unavailable', reason: 'missing_baseline_commit' } },
  });

  // 6. 盲审屏蔽 Run 与盲审交付（公开作者 V1 不被整案 blindReviewPending 误遮；盲审 Run 与缺 hidden 盲审交付零泄漏）
  const runBlindAuthor = makeRun(nowMs, {
    runId: 'run-rb-blind-author', caseId: 'case-rb-blind', caseTemplate: 'review_loop',
    caseTitle: '5) 盲审双保险遮罩（公开交付可见 + 盲审交付/Run 零泄漏）', workspaceId: wsBlind.id,
    segment: 1, triggerPostId: 900, memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write',
    status: 'completed', hasDiff: true, diffBytes: 1024, diffPath: '/demo-workspace/runs/run-rb-blind-author/diff.patch',
    changedCount: 1, addedCount: 0, deletedCount: 0, updatedAt: isoAt(nowMs, -160),
    preview: '已公开的作者 V1 交付（整案盲审中仍可见）',
    result: {
      reviewBasis: {
        kind: 'frozen', filesPath: '/demo-workspace/runs/run-rb-blind-author/files.json',
        diffPath: '/demo-workspace/runs/run-rb-blind-author/diff.patch',
        hasChanges: true, changedCount: 1, addedCount: 0, deletedCount: 0,
      },
    },
  });

  const runBlindReviewer = makeRun(nowMs, {
    runId: 'run-rb-blind-secret', caseId: 'case-rb-blind', caseTemplate: 'review_loop', caseTitle: null,
    workspaceId: wsBlind.id, segment: 2, triggerPostId: 902, memberId: 'reviewer-blind', adapter: 'codex-gpt',
    purpose: 'review', access: 'read', status: 'completed', hidden: true, blindPending: true,
    visibilityReason: 'blind_review_pending', updatedAt: isoAt(nowMs, -60),
    preview: '[机密盲审正文：不应暴露]',
    result: { reviewBasis: { kind: 'unavailable', reason: 'SECRET_BLIND_REASON_NEVER_LEAK' } },
  });

  const caseLive = makeCase(nowMs, {
    caseId: 'case-rb-live', template: 'single', title: '1) direct 写运行与只读运行（live 写/只读分流）',
    state: 'closed', exit: { class: 'converged', reason: 'single_completed', suggestedActions: [] }, updatedAt: isoAt(nowMs, -20),
  });
  const case0b = makeCase(nowMs, {
    caseId: 'case-rb-0b', template: 'single', title: '2) worktree 冻结 0 B 补丁（仅新增文件 + 越界 + 裁剪缺口）',
    state: 'closed', exit: { class: 'converged', reason: 'single_completed', suggestedActions: [] }, updatedAt: isoAt(nowMs, -30),
  });
  const caseRework = makeCase(nowMs, {
    caseId: 'case-rb-rework', template: 'review_loop', title: '3) review_loop 返工无实质变化（当前有效交付 + 未生效尝试）',
    state: 'waiting', segment: 2, reason: 'rework_no_change',
    exit: { class: 'needs_ruling', reason: 'rework_no_change', segment: 2, revision: 3, suggestedActions: ['resume:rework', 'resume:review', 'close'] },
    updatedAt: isoAt(nowMs, -40),
  });
  const caseUnavail = makeCase(nowMs, {
    caseId: 'case-rb-unavail', template: 'review_loop', title: '4) unavailable：截断共存补丁 vs 缺基线不可用',
    state: 'waiting', segment: 2, reason: 'review_unverified',
    exit: { class: 'needs_ruling', reason: 'review_unverified', segment: 2, revision: 3, suggestedActions: ['resume:review', 'close'] },
    updatedAt: isoAt(nowMs, -50),
  });
  const caseBlind = makeCase(nowMs, {
    caseId: 'case-rb-blind', template: 'review_loop', title: '5) 盲审双保险遮罩（公开交付可见 + 盲审交付/Run 零泄漏）',
    state: 'waiting', segment: 2, blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 902 },
    exit: { class: 'needs_ruling', reason: 'blind_review_pending', segment: 2, revision: 3, suggestedActions: ['resume:publish', 'close'] },
    updatedAt: isoAt(nowMs, -60),
  });

  const makeCaseDetailObj = (
    base: BoardCompactCaseProjection,
    extra: Pick<BoardCaseDetailProjection, 'brief' | 'members' | 'posts' | 'runs' | 'workspaces' | 'currentV' | 'currentQ'>,
  ): BoardCaseDetailProjection => ({ ...base, id: base.caseId, actorSubject: 'demo-host', config: {}, returnHolds: {}, ...extra });

  return {
    id: 'review-basis-states',
    label: '6. ReviewBasis 三态与证据缺口',
    hint: '覆盖 direct 写/只读（live）、0 B 冻结补丁（仅新增+越界+裁剪缺口）、review_loop 返工无实质变化（当前有效交付+未生效尝试）、unavailable 共存补丁与缺基线，以及盲审双保险零泄漏。',
    instanceId: 'preview-inst-rb', conversationId: 'a01680b6-demo-01', hasConversationContext: true,
    activeRunCount: 0, activeCaseCount: 0, waitingCaseCount: 3, unresolvedUnknownCount: 0,
    workers: defaultWorkers, workersStatus: 'ok',
    workspaces: [wsDirect, wsFrozen0b, wsRework, wsUnavail, wsBlind],
    runPages: [[
      runLiveWrite, runLiveRead, runFrozen0b, runReworkNoChange,
      runReworkV1, runUnavailTrunc, runUnavailNoBase, runBlindAuthor, runBlindReviewer,
    ]],
    casePages: [[caseRework, caseUnavail, caseBlind, case0b, caseLive]],
    runDetails: {
      [runLiveWrite.runId]: makeRunDetail(runLiveWrite, 'closed', wsDirect),
      [runLiveRead.runId]: makeRunDetail(runLiveRead, 'closed', wsDirect),
      [runFrozen0b.runId]: makeRunDetail(runFrozen0b, 'closed', wsFrozen0b),
      [runReworkV1.runId]: makeRunDetail(runReworkV1, 'waiting', wsRework),
      [runReworkNoChange.runId]: makeRunDetail(runReworkNoChange, 'waiting', wsRework),
      [runUnavailTrunc.runId]: makeRunDetail(runUnavailTrunc, 'waiting', wsUnavail),
      [runUnavailNoBase.runId]: makeRunDetail(runUnavailNoBase, 'waiting', wsUnavail),
      [runBlindAuthor.runId]: makeRunDetail(runBlindAuthor, 'waiting', wsBlind),
      [runBlindReviewer.runId]: makeRunDetail(runBlindReviewer, 'waiting', wsBlind),
    },
    caseDetails: {
      [caseLive.caseId]: makeCaseDetailObj(caseLive, {
        brief: '验证 direct 写运行（琥珀警告）与 direct 只读运行（中性信息态）在概览、Diff Tab 与 Case 交付摘要的清晰区分。',
        members: [
          { id: 'author', role: 'author', adapter: 'agy-acp', access: 'write' },
          { id: 'reviewer', role: 'reviewer', adapter: 'codex-gpt', access: 'read' },
        ],
        posts: [makePost(nowMs, {
          id: 610, caseId: caseLive.caseId, kind: 'delivery', fromMember: 'author', sourceRunId: runLiveWrite.runId,
          payload: { runId: runLiveWrite.runId, stage: 'single', status: 'completed', effective: true, reviewBasis: runLiveWrite.result!['reviewBasis'] },
        })],
        runs: [toEmbedded(runLiveWrite), toEmbedded(runLiveRead)], workspaces: [wsDirect], currentV: 1, currentQ: 0,
      }),
      [case0b.caseId]: makeCaseDetailObj(case0b, {
        brief: '验证 worktree 冻结 0 B diff.patch 不再提示「尚未加载 32 KiB 切片」，直接展示未追踪新增文件、越界路径与跨范围裁剪缺口。',
        members: [{ id: 'author', role: 'author', adapter: 'agy-acp', access: 'write' }],
        posts: [makePost(nowMs, {
          id: 620, caseId: case0b.caseId, kind: 'delivery', fromMember: 'author', sourceRunId: runFrozen0b.runId,
          payload: { runId: runFrozen0b.runId, stage: 'single', status: 'completed', effective: true, reviewBasis: runFrozen0b.result!['reviewBasis'] },
        })],
        runs: [toEmbedded(runFrozen0b)], workspaces: [wsFrozen0b], currentV: 620, currentQ: 0,
      }),
      [caseRework.caseId]: makeCaseDetailObj(caseRework, {
        brief: '验证 review_loop 返工无实质变化：当前有效交付仍停留在 V1（#701），下方单独展示最近一次未生效交付尝试（#703，rework_no_change）及来源 Run 直达。',
        members: [
          { id: 'author', role: 'author', adapter: 'agy-acp', access: 'write' },
          { id: 'reviewer', role: 'reviewer', adapter: 'codex-gpt', access: 'read' },
        ],
        posts: [
          makePost(nowMs, {
            id: 701, caseId: caseRework.caseId, segment: 1, kind: 'delivery', fromMember: 'author', sourceRunId: runReworkV1.runId,
            payload: { runId: runReworkV1.runId, stage: 'implement', cycle: 0, status: 'completed', effective: true, reviewBasis: runReworkV1.result!['reviewBasis'] },
          }),
          makePost(nowMs, {
            id: 703, caseId: caseRework.caseId, segment: 2, kind: 'delivery', fromMember: 'author', sourceRunId: runReworkNoChange.runId,
            payload: { runId: runReworkNoChange.runId, stage: 'rework', cycle: 1, status: 'completed', effective: false, reviewBasis: runReworkNoChange.result!['reviewBasis'] },
          }),
          makePost(nowMs, {
            id: 704, caseId: caseRework.caseId, segment: 2, kind: 'control', fromMember: null,
            payload: {
              action: 'pause',
              source: 'settlement',
              exit: {
                class: 'needs_ruling',
                reason: 'rework_no_change',
                anchor: { stage: 'rework', deliveryPostId: 703 },
              },
            },
          }),
        ],
        runs: [toEmbedded(runReworkV1), toEmbedded(runReworkNoChange)], workspaces: [wsRework], currentV: 701, currentQ: 0,
      }),
      [caseUnavail.caseId]: makeCaseDetailObj(caseUnavail, {
        brief: '验证 unavailable（comparison_diff_truncated 共存可读补丁、missing_baseline_commit 无补丁）的诚实披露。',
        members: [{ id: 'author', role: 'author', adapter: 'agy-acp', access: 'write' }],
        posts: [
          makePost(nowMs, {
            id: 801, caseId: caseUnavail.caseId, segment: 1, kind: 'delivery', fromMember: 'author', sourceRunId: runUnavailNoBase.runId,
            payload: { runId: runUnavailNoBase.runId, stage: 'implement', cycle: 0, status: 'completed', effective: true, reviewBasis: runUnavailNoBase.result!['reviewBasis'] },
          }),
          makePost(nowMs, {
            id: 802, caseId: caseUnavail.caseId, segment: 2, kind: 'delivery', fromMember: 'author', sourceRunId: runUnavailTrunc.runId,
            payload: { runId: runUnavailTrunc.runId, stage: 'rework', cycle: 1, status: 'completed', effective: false, reviewBasis: runUnavailTrunc.result!['reviewBasis'] },
          }),
          makePost(nowMs, {
            id: 803, caseId: caseUnavail.caseId, segment: 2, kind: 'control', fromMember: null,
            payload: {
              action: 'pause',
              source: 'settlement',
              exit: {
                class: 'needs_ruling',
                reason: 'review_unverified',
                anchor: { stage: 'rework', deliveryPostId: 802 },
              },
            },
          }),
        ],
        runs: [toEmbedded(runUnavailNoBase), toEmbedded(runUnavailTrunc)], workspaces: [wsUnavail], currentV: 801, currentQ: 0,
      }),
      [caseBlind.caseId]: makeCaseDetailObj(caseBlind, {
        brief: '验证整案盲审期间已公开作者交付（#901）正常展示，而关联盲审 Run 的交付尝试（#903，即使缺显式 hidden）严格展示 🔒 盲审遮罩零泄漏。',
        members: [
          { id: 'author', role: 'author', adapter: 'agy-acp', access: 'write' },
          { id: 'reviewer-blind', role: 'reviewer', adapter: 'codex-gpt', access: 'read' },
        ],
        posts: [
          makePost(nowMs, { id: 900, caseId: caseBlind.caseId, segment: 1, kind: 'brief', fromMember: 'host', payload: { text: '作者先提交 V1，再由 reviewer-blind 独立盲审。' } }),
          makePost(nowMs, {
            id: 901, caseId: caseBlind.caseId, segment: 1, kind: 'delivery', fromMember: 'author', sourceRunId: runBlindAuthor.runId,
            payload: { runId: runBlindAuthor.runId, stage: 'implement', cycle: 0, status: 'completed', effective: true, reviewBasis: runBlindAuthor.result!['reviewBasis'] },
          }),
          makePost(nowMs, { id: 902, caseId: caseBlind.caseId, segment: 2, kind: 'solicit', fromMember: 'host', toMembers: ['reviewer-blind'], payload: { independentReview: true, text: '独立盲审征询（齐卷前屏蔽）。' } }),
          makePost(nowMs, {
            id: 903, caseId: caseBlind.caseId, segment: 2, kind: 'delivery', fromMember: 'reviewer-blind', sourceRunId: null,
            payload: { runId: runBlindReviewer.runId, stage: 'rework', effective: false, reason: 'SECRET_DELIVERY_REASON_NEVER_LEAK', reviewBasis: { kind: 'unavailable', reason: 'SECRET_BLIND_REASON_NEVER_LEAK' } },
          }),
        ],
        runs: [toEmbedded(runBlindAuthor), toEmbedded(runBlindReviewer)], workspaces: [wsBlind], currentV: 901, currentQ: 902,
      }),
    },
    artifacts: {
      [runFrozen0b.runId]: { diff: '' },
      [runReworkNoChange.runId]: { diff: TRUNCATED_SAMPLE_DIFF },
      [runUnavailTrunc.runId]: { diff: TRUNCATED_SAMPLE_DIFF },
      [runReworkV1.runId]: { diff: TRUNCATED_SAMPLE_DIFF },
      [runBlindAuthor.runId]: { diff: TRUNCATED_SAMPLE_DIFF },
    },
    staleControlCases: [],
  };
}
