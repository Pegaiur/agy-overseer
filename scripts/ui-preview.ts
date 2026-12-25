// scripts/ui-preview.ts — 基于正式 mountBoard 的离线看板原型预览生成器（单文件 HTML，零服务零持久化）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import {
  OVERSEER_VERSION,
  type BoardArtifactSlice,
  type BoardCaseDetailProjection,
  type BoardCompactCaseProjection,
  type BoardEmbeddedCaseRun,
  type BoardListPayload,
  type BoardPostProjection,
  type BoardRunDetailProjection,
  type BoardRunProjection,
  type BoardSceneResult,
  type BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import type {
  HostContextLike,
  McpAppLike,
  McpToolResultLike,
  MountBoardOptions,
  UiDocumentLike,
  UiElementLike,
  UiWindowLike,
} from '@ovsr/ui';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_PREVIEW_OUT_PATH = path.join(REPO_ROOT, 'dev-temp', 'board-preview.html');

export interface PreviewArtifactBundle { readonly report?: string; readonly diff?: string; }
export interface PreviewScenario {
  readonly id: string; readonly label: string; readonly hint: string;
  readonly instanceId: string; readonly conversationId: string;
  readonly runPages: readonly (readonly BoardRunProjection[])[];
  readonly casePages: readonly (readonly BoardCompactCaseProjection[])[];
  readonly runDetails: Readonly<Record<string, BoardRunDetailProjection>>;
  readonly caseDetails: Readonly<Record<string, BoardCaseDetailProjection>>;
  readonly artifacts: Readonly<Record<string, PreviewArtifactBundle>>;
  readonly staleControlCases: readonly string[];
  readonly failOnFilterOrRefresh?: boolean;
  readonly workerWarnings?: readonly string[];
}
export interface BuildUiPreviewOptions { readonly outPath?: string; readonly repoRoot?: string; }
export interface BuildUiPreviewResult { readonly outPath: string; readonly htmlBytes: number; readonly scenarioCount: number; }

const isoAt = (baseMs: number, offsetSec: number): string => new Date(baseMs + offsetSec * 1000).toISOString();

function makeWs(
  id: string,
  checkoutRoot: string,
  ownerCaseId: string | null = null,
  writerRunId: string | null = null,
  nowMs: number = Date.now(),
): BoardWorkspaceProjection {
  const ts = isoAt(nowMs, -600);
  return {
    id, checkoutKey: `ck-${id}`, checkoutRoot, repoKey: 'demo-workspace/overseer-demo',
    kind: 'worktree', baseCommit: 'a1b2c3d4e5f6', ownerCaseId, writerRunId,
    lifecycle: { managed: true }, createdAt: ts, updatedAt: ts,
  };
}

function makeRun(
  nowMs: number,
  overrides: Partial<BoardRunProjection> &
    Pick<BoardRunProjection, 'runId' | 'caseId' | 'memberId' | 'adapter' | 'status'>,
): BoardRunProjection {
  const createdAt = overrides.createdAt ?? isoAt(nowMs, -240);
  return {
    id: overrides.runId, segment: 1, triggerPostId: null, workspaceId: 'ws-demo-main',
    purpose: 'implement', access: 'write', instanceId: 'preview-inst',
    input: { model: 'demo-model-pro' },
    execution: { model: 'demo-model-pro', observed: { model: 'demo-model-pro' } },
    binding: { requested: { model: 'demo-model-pro' }, observed: { model: 'demo-model-pro' } },
    sessionKey: `sess-${overrides.runId}`, memoryKey: null, turnId: `turn-${overrides.runId}`,
    reason: null, sendState: 'bound', activityText: null, result: null,
    createdAt, startedAt: createdAt, updatedAt: overrides.updatedAt ?? isoAt(nowMs, -15),
    endedAt: null, releasedAt: null, projectId: 'proj-demo', conversationId: 'conv-demo-01',
    isolation: 'worktree', canStop: false, hasScene: true, canOpenScene: true,
    preview: null, reportPreview: null, reportTruncated: false, hasReport: false, hasDiff: false,
    reportBytes: 0, diffBytes: 0, reportPath: null, diffPath: null, beforeCount: 0, afterCount: 0,
    ...overrides,
  };
}

const makeRunDetail = (
  run: BoardRunProjection,
  caseState: 'running' | 'waiting' | 'closed',
  workspace: BoardWorkspaceProjection | null = null,
): BoardRunDetailProjection => ({ ...run, projectRoot: 'demo-workspace/overseer-demo', caseState, workspace });

function makeCase(
  nowMs: number,
  overrides: Partial<BoardCompactCaseProjection> &
    Pick<BoardCompactCaseProjection, 'caseId' | 'template' | 'title' | 'state'>,
): BoardCompactCaseProjection {
  const updatedAt = overrides.updatedAt ?? isoAt(nowMs, -30);
  return {
    projectId: 'proj-demo', projectRoot: 'demo-workspace/overseer-demo',
    reason: null, revision: 2, segment: 1, waitId: `wait-${overrides.caseId}`,
    remainingRuns: 4, blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [], exit: null,
    activeRunCount: overrides.state === 'running' ? 1 : 0,
    conversationId: 'conv-demo-01', createdAt: isoAt(nowMs, -900), updatedAt,
    closedAt: overrides.state === 'closed' ? updatedAt : null,
    ...overrides,
  };
}

const makePost = (
  nowMs: number,
  overrides: Partial<BoardPostProjection> & Pick<BoardPostProjection, 'id' | 'caseId' | 'kind' | 'payload'>,
): BoardPostProjection => ({
  segment: 1, fromMember: 'host', toMembers: null, refPostId: null,
  sourceRunId: null, requestId: `req-${overrides.id}`, receipt: null,
  createdAt: isoAt(nowMs, -120), ...overrides,
});

const makeCaseDetail = (
  base: BoardCompactCaseProjection,
  extra: Pick<BoardCaseDetailProjection, 'brief' | 'members' | 'posts' | 'runs' | 'workspaces'> &
    Partial<Pick<BoardCaseDetailProjection, 'config' | 'currentV' | 'currentQ'>>,
): BoardCaseDetailProjection => ({
  ...base, id: base.caseId, actorSubject: 'demo-host', config: extra.config ?? {},
  returnHolds: {}, currentV: extra.currentV ?? 1, currentQ: extra.currentQ ?? 0,
  brief: extra.brief, members: extra.members, posts: extra.posts, runs: extra.runs, workspaces: extra.workspaces,
});

const toEmbeddedRun = (r: BoardRunProjection): BoardEmbeddedCaseRun => ({
  ...r,
  isUnresolvedUnknown: r.status === 'unknown' && !r.releasedAt,
});

function buildLargeAsciiText(kind: 'report' | 'diff', targetBytes: number): string {
  const lines =
    kind === 'report'
      ? ['# Synthetic Verification Report (48 KiB+ ASCII)', '', '[REPORT_START] Pure ASCII artifact validating 32 KiB UTF-8 byte slicing in mountBoard.', '']
      : ['diff --git a/demo-src/board-preview.ts b/demo-src/board-preview.ts', '--- a/demo-src/board-preview.ts', '+++ b/demo-src/board-preview.ts', '@@ -1,2 +1,2 @@', '-// [DIFF_START] previous placeholder', '+// [DIFF_START] synthetic 46 KiB unified diff for 32 KiB slice verification'];
  let idx = 1;
  let total = Buffer.byteLength(lines.join('\n'), 'utf8');
  while (total < targetBytes) {
    const chunk =
      kind === 'report'
        ? `Section ${String(idx).padStart(4, '0')}: module=demo-pkg-${String((idx % 12) + 1).padStart(2, '0')} status=PASS bytes_marker=${String(total).padStart(6, '0')}`
        : `diff --git a/demo-src/mod-${String(idx).padStart(3, '0')}.ts b/demo-src/mod-${String(idx).padStart(3, '0')}.ts\n@@ -10,3 +10,4 @@ export function sliceAt${idx}(offset: number): number {\n-  return offset + 32768;\n+  // checkpoint=${String(total).padStart(6, '0')} file=${idx}\n+  return Math.max(0, offset) + 32768;\n }`;
    lines.push(chunk);
    total += Buffer.byteLength(chunk, 'utf8') + 1;
    idx += 1;
  }
  lines.push(kind === 'report' ? '\n[REPORT_EOF] Complete synthetic report reached.' : '+// [DIFF_EOF] End of synthetic unified diff.');
  return lines.join('\n');
}

export function buildPreviewScenarios(nowMs: number = Date.now()): readonly PreviewScenario[] {
  // 1. 活跃双泳道与双游标分页
  const s1Ws = makeWs('ws-s1', 'demo-workspace/worktrees/case-dual-01', 'case-dual-01', 'run-dual-active-1', nowMs);
  const s1Run1 = makeRun(nowMs, {
    runId: 'run-dual-active-1', caseId: 'case-dual-01', memberId: 'author', adapter: 'agy-acp', status: 'running',
    canStop: true, activityText: '正在装配双泳道列表与独立游标分页校验…',
    startedAt: isoAt(nowMs, -95), updatedAt: isoAt(nowMs, -3),
    changedCount: 4, addedCount: 2, deletedCount: 1, beforeCount: 1, afterCount: 2, worktreeState: 'available',
    worktreeRetentionItem: { group: 'active', state: 'available', path: s1Ws.checkoutRoot, verifiedWorktreePath: s1Ws.checkoutRoot },
  });
  const s1Run2 = makeRun(nowMs, {
    runId: 'run-dual-active-2', caseId: 'case-dual-01', memberId: 'reviewer', adapter: 'codex-gpt',
    purpose: 'review', access: 'read', status: 'starting', ephemeral: true, canStop: true, canOpenScene: false,
    activityText: '正在准备只读评审上下文…', startedAt: isoAt(nowMs, -22), updatedAt: isoAt(nowMs, -2),
  });
  const s1Hist1 = makeRun(nowMs, {
    runId: 'run-dual-hist-1', caseId: 'case-dual-hist-1', memberId: 'analyst', adapter: 'hermes-acp',
    purpose: 'consult', access: 'read', status: 'completed',
    startedAt: isoAt(nowMs, -1800), endedAt: isoAt(nowMs, -1520), updatedAt: isoAt(nowMs, -1520),
    hasReport: true, reportBytes: 1280,
    reportPreview: '### 会诊结论\n- 三层 `tsconfig` 边界校验通过。\n- 离线预览直接复用正式 `mountBoard`。',
    result: {
      warnings: ['演示提示：当前为只读会诊记录'],
      toolEvents: [{ title: 'read_file packages/ui/src/index.ts', status: 'completed' }],
      stopEvidence: { protocolStop: true, forced: false, killExit: false, exitSeen: true, closeSeen: true, residualRisk: false },
      endTurnReceived: true,
    },
  });
  const s1Hist2 = makeRun(nowMs, { runId: 'run-dual-hist-2', caseId: 'case-dual-hist-2', memberId: 'author', adapter: 'agy-acp', status: 'completed', conversationId: 'conv-demo-02', startedAt: isoAt(nowMs, -3600), endedAt: isoAt(nowMs, -3320), updatedAt: isoAt(nowMs, -3320), preview: '第二页历史 Run 归档' });
  const s1Hist3 = makeRun(nowMs, { runId: 'run-dual-hist-3', caseId: 'case-dual-hist-3', memberId: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read', status: 'cancelled', ephemeral: true, canOpenScene: false, conversationId: 'conv-demo-02', startedAt: isoAt(nowMs, -5400), endedAt: isoAt(nowMs, -5100), updatedAt: isoAt(nowMs, -5100), preview: '历史评审运行已取消' });
  const s1CaseAct = makeCase(nowMs, { caseId: 'case-dual-01', template: 'review_loop', title: '离线看板原型预览与双泳道联调', state: 'running', revision: 3, segment: 2, activeRunCount: 2, updatedAt: isoAt(nowMs, -5) });
  const s1CaseH1 = makeCase(nowMs, { caseId: 'case-dual-hist-1', template: 'consult', title: '7 包单向 DAG 与隔离守卫复核', state: 'closed', revision: 4, exit: { class: 'converged', reason: 'consult_converged', suggestedActions: [] }, updatedAt: isoAt(nowMs, -1500) });
  const s1CaseH2 = makeCase(nowMs, { caseId: 'case-dual-hist-2', template: 'salon', title: '双游标合并策略讨论', state: 'closed', revision: 5, exit: { class: 'converged', reason: 'salon_converged', suggestedActions: [] }, updatedAt: isoAt(nowMs, -3200) });
  const s1CaseH3 = makeCase(nowMs, { caseId: 'case-dual-hist-3', template: 'review_loop', title: '静态包 11 文件白名单核对（第 2 页）', state: 'closed', revision: 6, conversationId: 'conv-demo-02', exit: { class: 'converged', reason: 'review_approved', suggestedActions: [] }, updatedAt: isoAt(nowMs, -5000) });
  const s1CaseH4 = makeCase(nowMs, { caseId: 'case-dual-hist-4', template: 'consult', title: '旧会话中断归档（第 2 页）', state: 'closed', revision: 2, conversationId: 'conv-demo-02', exit: { class: 'interrupted', reason: 'user_cancelled', suggestedActions: [] }, updatedAt: isoAt(nowMs, -7200) });

  // 2. 盲审屏蔽待决策（awaiting_human）
  const s2Case = makeCase(nowMs, {
    caseId: 'case-blind-01', template: 'review_loop', title: '独立双盲审对齐与待人工决策',
    state: 'waiting', reason: 'awaiting_human', revision: 4, segment: 2, activeRunCount: 0,
    blindReviewPending: true, blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 202 },
    exit: { class: 'needs_ruling', reason: 'awaiting_human', segment: 2, revision: 4, activeRunCount: 0, suggestedActions: ['resume:publish', 'resume:rework', 'close'] },
    updatedAt: isoAt(nowMs, -40),
  });
  const s2RunPub = makeRun(nowMs, { runId: 'run-blind-author-1', caseId: s2Case.caseId, segment: 1, triggerPostId: 201, memberId: 'author', adapter: 'agy-acp', status: 'completed', startedAt: isoAt(nowMs, -600), endedAt: isoAt(nowMs, -320), updatedAt: isoAt(nowMs, -320), preview: '已完成初稿实现并交付独立盲审' });
  const s2RunBlindA = makeRun(nowMs, { runId: 'run-blind-review-a', caseId: s2Case.caseId, segment: 2, triggerPostId: 202, memberId: 'reviewer-a', adapter: 'codex-gpt', purpose: 'review', access: 'read', status: 'completed', hidden: true, blindPending: true, visibilityReason: 'blind_review_pending', hasReport: true, reportBytes: 4096, preview: '[敏感盲审正文：不应在齐卷公开前暴露]', startedAt: isoAt(nowMs, -260), endedAt: isoAt(nowMs, -120), updatedAt: isoAt(nowMs, -120) });
  const s2RunBlindB = makeRun(nowMs, { runId: 'run-blind-review-b', caseId: s2Case.caseId, segment: 2, triggerPostId: 202, memberId: 'reviewer-b', adapter: 'hermes-acp', purpose: 'review', access: 'read', status: 'completed', hasReport: true, reportBytes: 3200, preview: '[靠 triggerPostId=202 关联屏蔽的盲审正文]', startedAt: isoAt(nowMs, -250), endedAt: isoAt(nowMs, -95), updatedAt: isoAt(nowMs, -95) });
  const s2Posts: readonly BoardPostProjection[] = [
    makePost(nowMs, { id: 201, caseId: s2Case.caseId, kind: 'brief', toMembers: ['author'], createdAt: isoAt(nowMs, -610), payload: { text: '先提交实现方案，再由 `reviewer-a` 与 `reviewer-b` 开展独立盲审。' } }),
    makePost(nowMs, { id: 202, caseId: s2Case.caseId, segment: 2, kind: 'solicit', toMembers: ['reviewer-a', 'reviewer-b'], createdAt: isoAt(nowMs, -280), payload: { independentReview: true, text: '已发起独立盲审征询（齐卷广播前所有答卷严格屏蔽）。' } }),
    makePost(nowMs, { id: 203, caseId: s2Case.caseId, segment: 2, kind: 'reply', fromMember: 'reviewer-a', toMembers: ['host'], refPostId: 202, sourceRunId: s2RunBlindA.runId, hidden: true, blindPending: true, createdAt: isoAt(nowMs, -120), payload: { text: '【机密盲审意见 A：未广播前严禁展示】' } }),
    makePost(nowMs, { id: 204, caseId: s2Case.caseId, segment: 2, kind: 'reply', fromMember: 'reviewer-b', toMembers: ['host'], refPostId: 202, sourceRunId: s2RunBlindB.runId, createdAt: isoAt(nowMs, -95), payload: { text: '【机密盲审意见 B：无显式 hidden 也须关联屏蔽】' } }),
    makePost(nowMs, { id: 205, caseId: s2Case.caseId, segment: 2, kind: 'question', fromMember: 'author', toMembers: ['host'], refPostId: 201, sourceRunId: s2RunPub.runId, createdAt: isoAt(nowMs, -45), payload: { kind: 'ask_human', question: '两位评审均已提交独立盲审答卷。是否立即执行 **公开答卷（publish）**，或在公开前先补充边界用例？' } }),
  ];

  // 3. unknown 未停稳占位 + STALE_CONTROL 停案演练
  const s3Case = makeCase(nowMs, {
    caseId: 'case-unknown-01', template: 'review_loop', title: '未停稳占位核查与 STALE_CONTROL 演练',
    state: 'waiting', reason: 'unverified_stop_hold', revision: 5, segment: 2, activeRunCount: 0,
    unresolvedRunIds: ['run-unknown-01'],
    exit: { class: 'fault', reason: 'unverified_stop_hold', segment: 2, revision: 5, activeRunCount: 0, unresolvedRunIds: ['run-unknown-01'], suggestedActions: ['release', 'close'] },
    updatedAt: isoAt(nowMs, -75),
  });
  const s3Ws = makeWs('ws-unknown-01', 'demo-workspace/worktrees/case-unknown-01', s3Case.caseId, 'run-unknown-01', nowMs);
  const s3RunUnknown = makeRun(nowMs, {
    runId: 'run-unknown-01', caseId: s3Case.caseId, segment: 2, memberId: 'author', adapter: 'agy-acp',
    status: 'unknown', reason: 'stop_window_expired', canStop: false, releasedAt: null,
    startedAt: isoAt(nowMs, -420), endedAt: isoAt(nowMs, -80), updatedAt: isoAt(nowMs, -75),
    preview: '8s 停稳窗口内未观测到彻底退出，保留写锁占位等待人工 release',
    result: {
      warnings: ['进程退出证据不完整，看板绝不自动清除写锁占位。'],
      stopEvidence: { protocolStop: true, forced: true, killExit: false, exitSeen: false, closeSeen: false, residualRisk: true },
      endTurnReceived: false,
    },
  });

  // 4. 32 KiB+ 产物切片加载
  const largeReport = buildLargeAsciiText('report', 48 * 1024);
  const largeDiff = buildLargeAsciiText('diff', 46 * 1024);
  const reportBytes = Buffer.byteLength(largeReport, 'utf8');
  const diffBytes = Buffer.byteLength(largeDiff, 'utf8');
  const s4Ws = makeWs('ws-artifact-01', 'demo-workspace/worktrees/case-artifact-01', 'case-artifact-01', null, nowMs);
  const s4Run = makeRun(nowMs, {
    runId: 'run-artifact-01', caseId: 'case-artifact-01', memberId: 'author', adapter: 'agy-acp', status: 'completed',
    startedAt: isoAt(nowMs, -520), endedAt: isoAt(nowMs, -60), updatedAt: isoAt(nowMs, -60),
    hasReport: true, hasDiff: true, reportTruncated: true, reportBytes, diffBytes,
    reportPath: 'demo-workspace/runs/run-artifact-01/report.md', diffPath: 'demo-workspace/runs/run-artifact-01/changes.diff',
    changedCount: 18, addedCount: 640, deletedCount: 112, beforeCount: 2, afterCount: 3,
    preview: `合成产物就绪（report ${Math.round(reportBytes / 1024)} KiB / diff ${Math.round(diffBytes / 1024)} KiB），点查看详情逐片加载`,
    reportPreview: '# 产物切片预览片段\n\n点击上方「加载完整报告（32 KiB）」并继续追加，直至 `[REPORT_EOF]`。',
    result: {
      toolEvents: [{ title: 'write_file demo-src/board-preview.ts', status: 'completed' }, { title: 'run_command pnpm run typecheck', status: 'completed' }],
      evidence: [{ kind: 'screenshot', label: 'demo-workspace/evidence/before-narrow.png' }, { kind: 'screenshot', label: 'demo-workspace/evidence/after-wide.png' }],
    },
  });
  const s4Case = makeCase(nowMs, { caseId: 'case-artifact-01', template: 'single', title: '32 KiB+ 大产物报告与 Diff 切片演练', state: 'closed', revision: 2, exit: { class: 'converged', reason: 'single_completed', suggestedActions: [] }, updatedAt: isoAt(nowMs, -60) });

  return [
    {
      id: 'dual-lane-paging', label: '1. 活跃双泳道与双游标分页',
      hint: '同时展示活跃 Run 与活跃 Case；分别点击「加载更多运行」与「加载更多协作」验证 cursor / casesCursor 双游标独立翻页。',
      instanceId: 'preview-inst-dual', conversationId: 'conv-demo-01',
      runPages: [[s1Run1, s1Run2, s1Hist1], [s1Hist2, s1Hist3]],
      casePages: [[s1CaseAct, s1CaseH1, s1CaseH2], [s1CaseH3, s1CaseH4]],
      runDetails: { [s1Run1.runId]: makeRunDetail(s1Run1, 'running', s1Ws), [s1Run2.runId]: makeRunDetail(s1Run2, 'running', s1Ws), [s1Hist1.runId]: makeRunDetail(s1Hist1, 'closed'), [s1Hist2.runId]: makeRunDetail(s1Hist2, 'closed'), [s1Hist3.runId]: makeRunDetail(s1Hist3, 'closed') },
      caseDetails: {
        [s1CaseAct.caseId]: makeCaseDetail(s1CaseAct, {
          brief: '验证活跃双泳道、当前对话优先排序、以及 cursor / casesCursor 双游标独立加载更多。',
          members: [{ id: 'author', role: '实现者', adapter: 'agy-acp', access: 'write' }, { id: 'reviewer', role: '复核者', adapter: 'codex-gpt', access: 'read' }],
          posts: [makePost(nowMs, { id: 101, caseId: s1CaseAct.caseId, kind: 'brief', toMembers: ['author', 'reviewer'], createdAt: isoAt(nowMs, -300), payload: { text: '已启动双泳道与双游标分页联调，请分别点击分页按钮验证互不干扰。' } })],
          runs: [toEmbeddedRun(s1Run1), toEmbeddedRun(s1Run2)], workspaces: [s1Ws], currentV: 2,
        }),
      },
      artifacts: { [s1Hist1.runId]: { report: '### 会诊完整报告\n\n已确认 7 包单向 DAG、三层 tsconfig 与 11 文件静态包边界隔离。\n' } },
      staleControlCases: [],
    },
    {
      id: 'blind-review', label: '2. 盲审屏蔽待决策',
      hint: '点开 Case 详情查看 waiting + blockingBlind 活跃态：#203/#204 与盲审 Run 严格遮罩，可见 #205 ask_human 提问与建议动作正常展示。',
      instanceId: 'preview-inst-blind', conversationId: 'conv-demo-01',
      runPages: [[s2RunBlindA, s2RunBlindB, s2RunPub]], casePages: [[s2Case]],
      runDetails: { [s2RunPub.runId]: makeRunDetail(s2RunPub, 'waiting'), [s2RunBlindA.runId]: makeRunDetail(s2RunBlindA, 'waiting'), [s2RunBlindB.runId]: makeRunDetail(s2RunBlindB, 'waiting') },
      caseDetails: {
        [s2Case.caseId]: makeCaseDetail(s2Case, {
          brief: '验证 waiting + blockingBlind 活跃态盲审遮罩、关联 triggerPostId 隐藏与可见 ask_human 提问展示。',
          config: { blindReview: true },
          members: [{ id: 'author', role: '实现者', adapter: 'agy-acp', access: 'write' }, { id: 'reviewer-a', role: '盲审席 A', adapter: 'codex-gpt', access: 'read' }, { id: 'reviewer-b', role: '盲审席 B', adapter: 'hermes-acp', access: 'read' }],
          posts: s2Posts, runs: [toEmbeddedRun(s2RunPub), toEmbeddedRun(s2RunBlindA), toEmbeddedRun(s2RunBlindB)],
          workspaces: [makeWs('ws-s2', 'demo-workspace/worktrees/case-blind-01', s2Case.caseId, null, nowMs)], currentQ: 202,
        }),
      },
      artifacts: {}, staleControlCases: [],
    },
    {
      id: 'unknown-stale', label: '3. unknown 占位与 STALE_CONTROL',
      hint: '查看 Case 详情的 .ov-case-occupancy 独立占位区；首次点「停止协作」返回 STALE_CONTROL 并推进 revision 到 6，再次点击完成停止。',
      instanceId: 'preview-inst-unknown', conversationId: 'conv-demo-01',
      runPages: [[s3RunUnknown]], casePages: [[s3Case]],
      runDetails: { [s3RunUnknown.runId]: makeRunDetail(s3RunUnknown, 'waiting', s3Ws) },
      caseDetails: {
        [s3Case.caseId]: makeCaseDetail(s3Case, {
          brief: '点击「停止协作」首次将返回 STALE_CONTROL 并推进服务端 revision 至 6，自动刷新且保留冲突提示条；确认后再点一次可完成停止。',
          config: { stopGraceMs: 8000 }, members: [{ id: 'author', role: '写作者', adapter: 'agy-acp', access: 'write' }],
          posts: [
            makePost(nowMs, { id: 301, caseId: s3Case.caseId, segment: 2, kind: 'brief', toMembers: ['author'], createdAt: isoAt(nowMs, -400), payload: { text: '执行写操作时遭遇停稳超时，已记录 `run-unknown-01` 占位。' } }),
            makePost(nowMs, { id: 302, caseId: s3Case.caseId, segment: 2, kind: 'system', fromMember: null, sourceRunId: s3RunUnknown.runId, requestId: null, createdAt: isoAt(nowMs, -75), payload: { text: '当前 `revision=5`。点击「停止协作」验证首次 `STALE_CONTROL` 冲突告警与版本自动推进。' } }),
          ],
          runs: [toEmbeddedRun(s3RunUnknown)], workspaces: [s3Ws], currentV: 2,
        }),
      },
      artifacts: {}, staleControlCases: [s3Case.caseId],
    },
    {
      id: 'large-artifact', label: '4. 32 KiB+ 产物切片加载',
      hint: '点开 run-artifact-01 详情，分别点击「加载完整报告（32 KiB）」与「加载变更 Diff（32 KiB）」，连续追加直至 EOF 尾部。',
      instanceId: 'preview-inst-artifact', conversationId: 'conv-demo-01',
      runPages: [[s4Run]], casePages: [[s4Case]],
      runDetails: { [s4Run.runId]: makeRunDetail(s4Run, 'closed', s4Ws) }, caseDetails: {},
      artifacts: { [s4Run.runId]: { report: largeReport, diff: largeDiff } }, staleControlCases: [],
    },
    {
      id: 'empty-error', label: '5. 空态与筛选/刷新错误态',
      hint: '当前展示空看板提示；主动切换任意筛选（驱动/状态/当前对话）验证错误条与条件回滚，点击「刷新」验证服务端失败告警。',
      instanceId: 'preview-inst-empty', conversationId: 'conv-demo-01',
      runPages: [[]], casePages: [[]], runDetails: {}, caseDetails: {}, artifacts: {},
      staleControlCases: [], failOnFilterOrRefresh: true,
      workerWarnings: ['演示场景：空看板，切换筛选或点击「刷新」即可触发服务端失败与筛选回滚。'],
    },
  ];
}

/** 浏览器端离线预览引导函数（严格零外部自由变量闭包，经 Node 原生擦除后 .toString() 注入 esbuild）。 */
function bootstrapPreviewBrowser(
  mountBoardFn: (options?: MountBoardOptions) => Promise<() => void>,
  scenarios: readonly PreviewScenario[],
  overseerVersion: string,
): void {
  interface PreviewEl extends UiElementLike {
    readonly style?: { setProperty?(name: string, value: string): void; colorScheme?: string; width?: string; maxWidth?: string };
    closest?(selector: string): UiElementLike | null;
    addEventListener?(type: string, listener: (ev: unknown) => void, capture?: boolean): void;
  }
  interface PreviewDoc extends UiDocumentLike {
    readonly readyState?: string;
    getElementById?(id: string): PreviewEl | null;
  }
  interface PreviewWin extends UiWindowLike {
    dispatchEvent?(event: unknown): boolean;
    Event?: new (type: string) => unknown;
  }
  interface MutableScenario {
    instanceId: string; conversationId: string;
    runPages: BoardRunProjection[][]; casePages: BoardCompactCaseProjection[][];
    runDetails: Record<string, BoardRunDetailProjection>; caseDetails: Record<string, BoardCaseDetailProjection>;
    artifacts: Record<string, PreviewArtifactBundle>; staleControlCases: string[];
    failOnFilterOrRefresh?: boolean; workerWarnings?: string[];
  }

  const g = globalThis as unknown as { readonly document?: PreviewDoc; readonly window?: PreviewWin };
  const doc = g.document;
  const win = g.window;
  if (!doc || !win || scenarios.length === 0) return;

  const start = (): void => {
    const barHost = doc.getElementById?.('preview-topbar');
    const stageEl = doc.getElementById?.('preview-stage');
    const rootEl = doc.getElementById?.('overseer-root');
    if (!barHost || !stageEl || !rootEl) return;

    let activeScenarioId = scenarios[0]!.id;
    let activeTheme: 'light' | 'dark' = 'light';
    let activeWidthPx = 1240;
    let currentCleanup: (() => void) | null = null;
    let currentApp: McpAppLike | null = null;
    let mountPromise: Promise<(() => void) | null> | null = null;
    let mountToken = 0;
    let manualRefreshPending = false;

    const getHostContext = (): HostContextLike => ({
      theme: activeTheme, displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'],
      containerDimensions: { width: activeWidthPx, maxWidth: activeWidthPx },
    });
    const el = (tag: string, attrs: Readonly<Record<string, string>>, text?: string): PreviewEl => {
      const node = doc.createElement(tag) as PreviewEl;
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      if (text !== undefined) node.textContent = text;
      return node;
    };
    const makeBtn = (attrs: Readonly<Record<string, string>>, text: string, onClick: () => void): PreviewEl => {
      const btn = el('button', { type: 'button', class: 'ov-preview-btn', ...attrs }, text);
      btn.addEventListener?.('click', onClick);
      return btn;
    };

    const createScenarioApp = (scenario: PreviewScenario): McpAppLike => {
      const cloned = JSON.parse(JSON.stringify(scenario)) as MutableScenario;
      const staleFired = new Set<string>();
      let errorLatched: { readonly code: string; readonly message: string } | null = null;
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const okRes = (data: unknown): McpToolResultLike => ({ structuredContent: { ok: true, data } });
      const errRes = (code: string, message: string): McpToolResultLike => ({ structuredContent: { ok: false, error: { code, message } } });

      const runStatusSet = new Set(['starting', 'running', 'stopping', 'completed', 'blocked', 'failed', 'cancelled', 'unknown']);
      const caseStateSet = new Set(['running', 'waiting', 'closed']);
      const runPageSize = Math.max(1, cloned.runPages[0]?.length ?? 30);
      const casePageSize = Math.max(1, cloned.casePages[0]?.length ?? 30);

      const resolveStatusFilters = (a: Readonly<Record<string, unknown>>) => {
        const raw = typeof a['status'] === 'string' && a['status'].length > 0 ? a['status'] : null;
        return {
          runStatus: raw && runStatusSet.has(raw) ? raw : null,
          caseState: raw && caseStateSet.has(raw) ? raw : null,
        };
      };
      const filterRuns = (list: readonly BoardRunProjection[], a: Readonly<Record<string, unknown>>): BoardRunProjection[] => {
        const { runStatus } = resolveStatusFilters(a);
        return list.filter((r) => (a['scope'] !== 'conversation' || r.conversationId === cloned.conversationId) && (!a['adapter'] || r.adapter === a['adapter']) && (!runStatus || r.status === runStatus));
      };
      const filterCases = (list: readonly BoardCompactCaseProjection[], a: Readonly<Record<string, unknown>>): BoardCompactCaseProjection[] => {
        const { caseState } = resolveStatusFilters(a);
        return list.filter((c) => (a['scope'] !== 'conversation' || c.conversationId === cloned.conversationId) && (!caseState || c.state === caseState));
      };
      const findRun = (id: string): BoardRunProjection | null => cloned.runPages.flatMap((p) => p).find((r) => r.runId === id) ?? null;
      const findCase = (id: string): BoardCompactCaseProjection | null => cloned.casePages.flatMap((p) => p).find((c) => c.caseId === id) ?? null;
      const isLinkedBlindRun = (r: BoardRunProjection): boolean => {
        const parent = findCase(r.caseId);
        return Boolean(parent?.blockingBlind?.blocked && typeof r.triggerPostId === 'number' && r.triggerPostId === parent.blockingBlind.solicitPostId);
      };
      const maskBlindRun = <T extends BoardRunProjection>(r: T): T => ({
        ...r, hidden: true, blindPending: true, visibilityReason: 'blind_review_pending',
        preview: null, reportPreview: null, canOpenScene: false,
      });
      const guardListRuns = (runs: readonly BoardRunProjection[], returnedCaseIds: ReadonlySet<string>): BoardRunProjection[] =>
        runs.map((r) => (isLinkedBlindRun(r) && !returnedCaseIds.has(r.caseId) ? maskBlindRun(r) : r));
      const slicePage = <T>(items: readonly T[], pageIdx: number, size: number, prefix: string): { readonly page: T[]; readonly nextCursor: string | null } => {
        const start = Math.max(0, pageIdx) * size;
        const end = start + size;
        return { page: items.slice(start, end), nextCursor: end < items.length ? `${prefix}${pageIdx + 2}` : null };
      };
      const patchPages = <T>(pages: T[][], pred: (x: T) => boolean, next: T): void => {
        for (const p of pages) { const i = p.findIndex(pred); if (i >= 0) p[i] = next; }
      };
      const listOk = (nowIso: string, runs: BoardRunProjection[], cases: BoardCompactCaseProjection[], nextCursor: string | null, casesNextCursor: string | null, warnings?: readonly string[]): McpToolResultLike =>
        okRes({ instanceId: cloned.instanceId, conversationId: cloned.conversationId, asOf: nowIso, runs, cases, nextCursor, casesNextCursor, ...(warnings ? { workerWarnings: warnings } : {}) } satisfies BoardListPayload);

      return {
        async connect() { return { preview: true }; },
        getHostCapabilities() { return { serverTools: {} }; },
        getHostContext,
        async requestDisplayMode({ mode }) { if (mode === 'fullscreen') applyWidth(activeWidthPx >= 920 ? 720 : 1240); return { mode }; },
        async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
          const args = rawArgs ?? {};
          const nowIso = new Date().toISOString();

          if (name === 'overseer_board_list') {
            const hasFilter = (typeof args['scope'] === 'string' && args['scope'] !== 'all') || Boolean(args['adapter'] || args['status'] || args['projectId'] || args['threadId']);
            if (cloned.failOnFilterOrRefresh) {
              if (hasFilter) {
                errorLatched = { code: 'PREVIEW_FILTER_FAILED', message: '模拟服务端筛选查询失败（点击「重置状态」可恢复空态）' };
                return errRes(errorLatched.code, errorLatched.message);
              }
              if (manualRefreshPending) {
                manualRefreshPending = false;
                errorLatched = { code: 'PREVIEW_REFRESH_FAILED', message: '模拟服务端离线，刷新看板列表失败（点击「重置状态」可恢复空态）' };
                return errRes(errorLatched.code, errorLatched.message);
              }
              return errorLatched ? errRes(errorLatched.code, errorLatched.message) : listOk(nowIso, [], [], null, null, cloned.workerWarnings);
            }
            const matchedRuns = filterRuns(cloned.runPages.flatMap((p) => p), args);
            const matchedCases = filterCases(cloned.casePages.flatMap((p) => p), args);
            if (typeof args['cursor'] === 'string') {
              const idx = Number(args['cursor'].replace('runs-page-', '')) - 1;
              const { page, nextCursor } = slicePage(matchedRuns, idx, runPageSize, 'runs-page-');
              return listOk(nowIso, guardListRuns(page, new Set()), [], nextCursor, null);
            }
            if (typeof args['casesCursor'] === 'string') {
              const idx = Number(args['casesCursor'].replace('cases-page-', '')) - 1;
              const { page, nextCursor } = slicePage(matchedCases, idx, casePageSize, 'cases-page-');
              return listOk(nowIso, [], page, null, nextCursor);
            }
            const rFirst = slicePage(matchedRuns, 0, runPageSize, 'runs-page-');
            const cFirst = slicePage(matchedCases, 0, casePageSize, 'cases-page-');
            const returnedCaseIds = new Set(cFirst.page.map((c) => c.caseId));
            return listOk(nowIso, guardListRuns(rFirst.page, returnedCaseIds), cFirst.page, rFirst.nextCursor, cFirst.nextCursor, cloned.workerWarnings);
          }

          if (name === 'overseer_board_detail') {
            // 优先判断 artifactKind，按 UTF-8 字节偏移精准切片
            const artifactKind = args['artifactKind'];
            if (artifactKind === 'report' || artifactKind === 'diff') {
              const runId = typeof args['runId'] === 'string' ? args['runId'] : '';
              const targetRun = cloned.runDetails[runId] ?? findRun(runId);
              if (!targetRun) return errRes('NOT_FOUND', `未找到运行：${runId}`);
              const isBlind = Boolean(targetRun.hidden || targetRun.blindPending || targetRun.visibilityReason === 'blind_review_pending' || isLinkedBlindRun(targetRun));
              if (isBlind) {
                return okRes({ kind: artifactKind, runId, hidden: true, blindPending: true, offset: null, nextOffset: null, totalBytes: null, hasMore: false, content: null } satisfies BoardArtifactSlice);
              }
              const bytes = encoder.encode(cloned.artifacts[runId]?.[artifactKind] ?? '');
              const totalBytes = bytes.byteLength;
              const startOffset = Math.max(0, Math.min(totalBytes, typeof args['offset'] === 'number' ? Math.floor(args['offset']) : 0));
              const endOffset = Math.min(totalBytes, startOffset + Math.max(1, typeof args['limit'] === 'number' ? Math.floor(args['limit']) : 32768));
              const hasMore = endOffset < totalBytes;
              return okRes({ kind: artifactKind, runId, hidden: false, blindPending: false, offset: startOffset, nextOffset: hasMore ? endOffset : null, totalBytes, hasMore, content: decoder.decode(bytes.subarray(startOffset, endOffset)) } satisfies BoardArtifactSlice);
            }
            if (typeof args['runId'] === 'string') {
              const runId = args['runId'];
              const detail = cloned.runDetails[runId];
              const resolved = detail ?? (() => {
                const compact = findRun(runId);
                return compact ? ({ ...compact, projectRoot: 'demo-workspace/overseer-demo', caseState: 'running', workspace: null } satisfies BoardRunDetailProjection) : null;
              })();
              if (!resolved) return errRes('NOT_FOUND', `未找到运行详情：${runId}`);
              const needMask = Boolean(resolved.hidden || resolved.blindPending || resolved.visibilityReason === 'blind_review_pending' || isLinkedBlindRun(resolved));
              return okRes(needMask ? maskBlindRun(resolved) : resolved);
            }
            if (typeof args['caseId'] === 'string') {
              const caseId = args['caseId'];
              const detail = cloned.caseDetails[caseId];
              if (detail) {
                const afterId = typeof args['afterPostId'] === 'number' ? args['afterPostId'] : null;
                const limit = typeof args['limit'] === 'number' && args['limit'] > 0 ? Math.floor(args['limit']) : 500;
                const posts = (afterId !== null ? detail.posts.filter((p) => p.id > afterId) : detail.posts).slice(0, limit);
                return okRes({ ...detail, posts });
              }
              const compact = findCase(caseId);
              return compact ? okRes({ ...compact, id: compact.caseId, brief: compact.title, actorSubject: 'demo-host', config: {}, members: [], returnHolds: {}, currentV: 1, currentQ: 0, posts: [], runs: [], workspaces: [] } satisfies BoardCaseDetailProjection) : errRes('NOT_FOUND', `未找到协作详情：${caseId}`);
            }
            return errRes('INVALID_ARGUMENT', '缺少 runId 或 caseId。');
          }

          if (name === 'overseer_stop') {
            if (typeof args['caseId'] === 'string') {
              const caseId = args['caseId'];
              const expectedRev = typeof args['expectedRevision'] === 'number' ? args['expectedRevision'] : null;
              const target = findCase(caseId);
              if (!target) return errRes('NOT_FOUND', `未找到协作：${caseId}`);
              if (target.state === 'closed') return okRes({ caseId, stopped: true, revision: target.revision });

              const firstStale = cloned.staleControlCases.includes(caseId) && !staleFired.has(caseId);
              if (firstStale || (expectedRev !== null && expectedRev !== target.revision)) {
                staleFired.add(caseId);
                const bumpedRev = target.revision + 1;
                const updated: BoardCompactCaseProjection = { ...target, revision: bumpedRev, updatedAt: nowIso, exit: target.exit ? { ...target.exit, revision: bumpedRev } : target.exit };
                patchPages(cloned.casePages, (c) => c.caseId === caseId, updated);
                const detail = cloned.caseDetails[caseId];
                if (detail) {
                  const nextId = detail.posts.length > 0 ? detail.posts[detail.posts.length - 1]!.id + 1 : 1;
                  cloned.caseDetails[caseId] = { ...detail, ...updated, posts: [...detail.posts, { id: nextId, caseId, segment: detail.segment, kind: 'system', fromMember: null, toMembers: null, refPostId: null, sourceRunId: null, requestId: null, receipt: null, createdAt: nowIso, payload: { text: `服务端版本已推进至 rev=${bumpedRev}（模拟并发 STALE_CONTROL 冲突同步）。` } }] };
                }
                return errRes('STALE_CONTROL', `协作版本已推进至 rev=${bumpedRev}，请确认后再手动停止。`);
              }
              const nextRev = target.revision + 1;
              const stopped: BoardCompactCaseProjection = {
                ...target, state: 'waiting', reason: 'interrupted_by_user', revision: nextRev, activeRunCount: 0, updatedAt: nowIso,
                exit: { class: 'interrupted', reason: 'interrupted_by_user', segment: target.segment, revision: nextRev, activeRunCount: 0, unresolvedRunIds: target.unresolvedRunIds, suggestedActions: target.unresolvedRunIds.length > 0 ? ['release', 'close'] : ['resume', 'close'] },
              };
              patchPages(cloned.casePages, (c) => c.caseId === caseId, stopped);
              if (cloned.caseDetails[caseId]) cloned.caseDetails[caseId] = { ...cloned.caseDetails[caseId]!, ...stopped };
              return okRes({ caseId, stopped: true, revision: nextRev });
            }
            if (typeof args['runId'] === 'string') {
              const runId = args['runId'];
              const target = findRun(runId);
              if (!target) return errRes('NOT_FOUND', `未找到运行：${runId}`);
              const stoppedRun: BoardRunProjection = { ...target, status: 'cancelled', reason: 'cancelled_by_preview', canStop: false, endedAt: nowIso, updatedAt: nowIso };
              patchPages(cloned.runPages, (r) => r.runId === runId, stoppedRun);
              if (cloned.runDetails[runId]) cloned.runDetails[runId] = { ...cloned.runDetails[runId]!, ...stoppedRun };
              const parentDetail = cloned.caseDetails[target.caseId];
              if (parentDetail) cloned.caseDetails[target.caseId] = { ...parentDetail, runs: parentDetail.runs.map((r) => (r.runId === runId ? { ...r, status: 'cancelled', canStop: false, endedAt: nowIso, updatedAt: nowIso } : r)) };
              return okRes({ runId, stopped: true });
            }
            return errRes('INVALID_ARGUMENT', '缺少 stop 目标。');
          }

          if (name === 'overseer_open_scene') {
            const targetId = typeof args['runId'] === 'string' ? args['runId'] : typeof args['caseId'] === 'string' ? args['caseId'] : 'demo-target';
            return okRes({ scene: { kind: 'worktree', opened: true, label: '离线预览工作现场', copyId: targetId, fallback: `demo-workspace/worktrees/${targetId}` } satisfies BoardSceneResult });
          }
          return errRes('UNKNOWN_TOOL', `不支持的看板工具：${name}`);
        },
      };
    };

    const syncTopbarUi = (): void => {
      scenarioSelect.value = activeScenarioId;
      for (const [id, btn] of scenarioBtns.entries()) btn.setAttribute('aria-pressed', String(id === activeScenarioId));
      lightBtn.setAttribute('aria-pressed', String(activeTheme === 'light'));
      darkBtn.setAttribute('aria-pressed', String(activeTheme === 'dark'));
      wideBtn.setAttribute('aria-pressed', String(activeWidthPx >= 920));
      narrowBtn.setAttribute('aria-pressed', String(activeWidthPx < 920));
      hintEl.textContent = scenarios.find((s) => s.id === activeScenarioId)?.hint ?? '';
    };

    const applyTheme = (theme: 'light' | 'dark'): void => {
      activeTheme = theme;
      syncTopbarUi();
      currentApp?.onhostcontextchanged?.(getHostContext());
    };

    const applyWidth = (widthPx: number): void => {
      activeWidthPx = widthPx;
      if (stageEl.style) { stageEl.style.width = `${widthPx}px`; stageEl.style.maxWidth = `${widthPx}px`; }
      stageEl.setAttribute('data-preview-width', String(widthPx));
      syncTopbarUi();
      if (typeof win.dispatchEvent === 'function' && typeof win.Event === 'function') win.dispatchEvent(new win.Event('resize'));
      currentApp?.onhostcontextchanged?.(getHostContext());
    };

    const mountScenario = async (scenarioId: string): Promise<void> => {
      const scenario = scenarios.find((s) => s.id === scenarioId) ?? scenarios[0]!;
      activeScenarioId = scenario.id;
      manualRefreshPending = false;
      syncTopbarUi();
      const token = ++mountToken;
      if (mountPromise) {
        try { const prev = await mountPromise; if (prev) prev(); } catch { /* 忽略前次挂载异常 */ }
        mountPromise = null;
      }
      if (currentCleanup) { currentCleanup(); currentCleanup = null; }
      if (token !== mountToken) return;

      const app = createScenarioApp(scenario);
      currentApp = app;
      const pending = mountBoardFn({ app, root: rootEl, doc, win });
      mountPromise = pending;
      const cleanup = await pending;
      if (token !== mountToken) { cleanup(); return; }
      mountPromise = null;
      currentCleanup = cleanup;
    };

    // 在捕获阶段拦截点击，确保在按钮自身触发 callServerTool 之前置位 manualRefreshPending
    rootEl.addEventListener?.(
      'click',
      (ev: unknown) => {
        const target = ev && typeof ev === 'object' ? (ev as { readonly target?: PreviewEl | null }).target : null;
        if (target?.closest?.('[data-action="refresh"]')) manualRefreshPending = true;
      },
      true,
    );

    const topRow = el('div', { class: 'ov-preview-row' });
    const titleGroup = el('div', { class: 'ov-preview-brand' });
    titleGroup.appendChild(el('strong', {}, 'OVSR 看板离线原型预览'));
    titleGroup.appendChild(el('span', { class: 'ov-preview-tag' }, `v${overseerVersion} · mountReactBoard`));
    topRow.appendChild(titleGroup);

    const scenarioSelect = el('select', { class: 'ov-preview-select', 'aria-label': '选择预览场景', 'data-preview-control': 'scenario-select' });
    const scenarioBtns = new Map<string, PreviewEl>();
    const scenarioBar = el('div', { class: 'ov-preview-scenarios' });
    for (const sc of scenarios) {
      scenarioSelect.appendChild(el('option', { value: sc.id }, sc.label));
      const btn = makeBtn({ 'data-preview-scenario': sc.id }, sc.label, () => { void mountScenario(sc.id); });
      scenarioBtns.set(sc.id, btn);
      scenarioBar.appendChild(btn);
    }
    scenarioSelect.addEventListener?.('change', () => { void mountScenario(scenarioSelect.value ?? scenarios[0]!.id); });

    const lightBtn = makeBtn({ 'data-preview-theme': 'light' }, '浅色', () => applyTheme('light'));
    const darkBtn = makeBtn({ 'data-preview-theme': 'dark' }, '深色', () => applyTheme('dark'));
    const wideBtn = makeBtn({ 'data-preview-width-btn': '1240' }, '宽屏 1240px', () => applyWidth(1240));
    const narrowBtn = makeBtn({ 'data-preview-width-btn': '720' }, '窄屏 720px', () => applyWidth(720));
    const resetBtn = makeBtn({ 'data-preview-action': 'reset' }, '重置状态', () => { void mountScenario(activeScenarioId); });
    const controlsGroup = el('div', { class: 'ov-preview-actions' });
    for (const ctrl of [scenarioSelect, lightBtn, darkBtn, wideBtn, narrowBtn, resetBtn]) controlsGroup.appendChild(ctrl);
    topRow.appendChild(controlsGroup);

    const hintEl = el('p', { class: 'ov-preview-hint', 'data-preview-hint': 'true' }, '');
    barHost.replaceChildren(topRow, scenarioBar, hintEl);
    applyWidth(activeWidthPx);
    void mountScenario(activeScenarioId);
  };

  if (doc.readyState === 'loading') doc.addEventListener?.('DOMContentLoaded', start);
  else start();
}

const serializeSafeJson = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
const escapeInlineCss = (cssText: string): string => cssText.replace(/<\/style/gi, '<\\/style');
const escapeInlineJs = (jsCode: string): string => jsCode.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');

const PREVIEW_CHROME_CSS = [
  '.ov-preview-shell { min-height: 100vh; display: flex; flex-direction: column; background: var(--ov-bg); }',
  '.ov-preview-topbar { position: sticky; top: 0; z-index: 20; padding: 10px 14px; border-bottom: 1px solid var(--ov-border); background: var(--ov-surface); display: flex; flex-direction: column; gap: 8px; }',
  '.ov-preview-row, .ov-preview-brand, .ov-preview-actions, .ov-preview-scenarios { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }',
  '.ov-preview-row { justify-content: space-between; }',
  '.ov-preview-tag { font-size: 0.76rem; font-family: var(--ov-font-mono); color: var(--ov-text-muted); }',
  '.ov-preview-btn, .ov-preview-select { font: inherit; font-size: 0.82rem; padding: 4px 9px; border-radius: 7px; border: 1px solid var(--ov-border); background: var(--ov-surface-alt); color: var(--ov-text); cursor: pointer; }',
  '.ov-preview-btn[aria-pressed="true"] { border-color: var(--ov-accent); background: color-mix(in srgb, var(--ov-accent) 16%, var(--ov-surface)); font-weight: 600; }',
  '.ov-preview-hint { margin: 0; font-size: 0.82rem; color: var(--ov-text-muted); }',
  '.ov-preview-viewport { flex: 1 1 auto; overflow-x: auto; padding: 10px 12px 16px; }',
  '.ov-preview-stage { margin: 0 auto; border: 1px dashed var(--ov-border); border-radius: var(--ov-radius); overflow: hidden; transition: width 120ms ease; }',
  '.ov-preview-stage .ov-board { min-height: calc(100vh - 132px); }',
  '.ov-preview-stage .ov-board[data-layout="wide"] { height: calc(100vh - 132px); max-height: calc(100vh - 132px); }',
].join('\n');

export async function buildUiPreview(options: BuildUiPreviewOptions = {}): Promise<BuildUiPreviewResult> {
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);
  const outPath = path.resolve(options.outPath ?? DEFAULT_PREVIEW_OUT_PATH);
  const scenarios = buildPreviewScenarios();

  const stdinContents = [
    "import { mountReactBoard } from './packages/ui/src/react-mount.tsx';",
    `const SCENARIOS = ${serializeSafeJson(scenarios)};`,
    `const OVERSEER_VERSION = ${serializeSafeJson(OVERSEER_VERSION)};`,
    `const bootstrapPreviewBrowser = ${bootstrapPreviewBrowser.toString()};`,
    'bootstrapPreviewBrowser(mountReactBoard, SCENARIOS, OVERSEER_VERSION);',
    '',
  ].join('\n');

  const bundled = await esbuild.build({
    stdin: { contents: stdinContents, resolveDir: repoRoot, loader: 'js' },
    bundle: true, platform: 'browser', format: 'iife', target: 'es2022', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, write: false,
  });

  const jsOutput = bundled.outputFiles[0];
  if (!jsOutput) throw new Error('[ui:preview] esbuild 未生成浏览器预览脚本。');

  const boardCss = fs.readFileSync(path.join(repoRoot, 'packages', 'ui', 'src', 'board.css'), 'utf8');
  const safeCss = escapeInlineCss(`${boardCss.trim()}\n${PREVIEW_CHROME_CSS}`);
  const safeJs = escapeInlineJs(jsOutput.text.trim());

  const html = [
    '<!doctype html>', '<html lang="zh-CN">', '<head>',
    '  <meta charset="utf-8">', '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>AGY Overseer v${OVERSEER_VERSION} · 离线看板原型预览</title>`,
    `  <style>\n${safeCss}\n  </style>`, '</head>', '<body>',
    '  <div class="ov-preview-shell">',
    '    <header id="preview-topbar" class="ov-preview-topbar"></header>',
    '    <div class="ov-preview-viewport">',
    '      <div id="preview-stage" class="ov-preview-stage">',
    '        <main id="overseer-root" data-preview="offline"></main>',
    '      </div>', '    </div>', '  </div>',
    `  <script>\n${safeJs}\n  </script>`, '</body>', '</html>', '',
  ].join('\n');

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, 'utf8');
  return { outPath, htmlBytes: Buffer.byteLength(html, 'utf8'), scenarioCount: scenarios.length };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const result = await buildUiPreview();
  const relOut = path.relative(REPO_ROOT, result.outPath).replaceAll('\\', '/');
  console.log(`[ui:preview] 已生成离线看板预览：${relOut} (${result.htmlBytes} B, ${result.scenarioCount} scenarios)`);
}
