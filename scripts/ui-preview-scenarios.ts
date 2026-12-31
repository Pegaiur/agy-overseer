// scripts/ui-preview-scenarios.ts — 离线看板原型预览 5 组强仿真合成场景（零本机路径、覆盖 Workers/Workspaces/GFM/着色 Diff/盲审/占位）

import type {
  BoardActiveWorkerSummary,
  BoardCaseDetailProjection,
  BoardCompactCaseProjection,
  BoardEmbeddedCaseRun,
  BoardPostProjection,
  BoardRunDetailProjection,
  BoardRunProjection,
  BoardWorkspaceProjection,
} from '@ovsr/protocol/ui';
import { buildReviewBasisPreviewScenario } from './ui-preview-review-basis.ts';
import { buildV6WorkerFirstPreviewScenario } from './ui-preview-v6-scenarios.ts';

export interface PreviewArtifactBundle { readonly report?: string; readonly diff?: string; }

export interface PreviewScenario {
  readonly id: string; readonly label: string; readonly hint: string;
  readonly instanceId: string; readonly conversationId: string;
  readonly hasConversationContext: boolean;
  readonly activeRunCount: number; readonly activeCaseCount: number;
  readonly waitingCaseCount: number; readonly unresolvedUnknownCount: number;
  readonly workers: readonly Readonly<Record<string, unknown>>[];
  readonly activeWorkers?: readonly BoardActiveWorkerSummary[];
  readonly workersStatus: string;
  readonly workspaces: readonly BoardWorkspaceProjection[];
  readonly runPages: readonly (readonly BoardRunProjection[])[];
  readonly casePages: readonly (readonly BoardCompactCaseProjection[])[];
  readonly runDetails: Readonly<Record<string, BoardRunDetailProjection>>;
  readonly caseDetails: Readonly<Record<string, BoardCaseDetailProjection>>;
  readonly artifacts: Readonly<Record<string, PreviewArtifactBundle>>;
  readonly staleControlCases: readonly string[];
  readonly failOnFilterOrRefresh?: boolean;
  readonly workerWarnings?: readonly string[];
}

const isoAt = (baseMs: number, offsetSec: number): string => new Date(baseMs + offsetSec * 1000).toISOString();
const localDayIso = (baseMs: number, daysAgo: number, h: number, m: number): string => { const d = new Date(baseMs); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo, h, m, 0, 0).toISOString(); };

function makeDefaultWorkers(): readonly Readonly<Record<string, unknown>>[] {
  return [
    { id: 'worker', label: 'Worker', adapter: 'agy-acp', model: 'gemini-helium', reasoningEffort: 'high', enabled: true, available: true, capabilities: { inlinePeer: true, supportsWorktree: true, supportsImages: true } },
    { id: 'heavy-worker', label: 'Heavy Worker', adapter: 'agy-acp', model: 'gemini-neon', reasoningEffort: 'high', enabled: true, available: true, capabilities: { inlinePeer: true, supportsWorktree: true, supportsImages: true } },
    { id: 'gpt-expert', label: 'GPT Expert', adapter: 'codex-gpt', model: 'gpt-5-codex', reasoningEffort: 'high', enabled: true, available: true, capabilities: { inlinePeer: false, supportsWorktree: true, supportsImages: true } },
    { id: 'hermes-alt', label: 'Hermes Alt', adapter: 'hermes-acp', model: 'hermes-fast', reasoningEffort: 'medium', enabled: true, available: false, unavailableReason: '未检测到 hermes CLI（已如实降级不可用）', capabilities: { inlinePeer: false, supportsWorktree: true, supportsImages: false } },
  ];
}

function makeWs(
  id: string, checkoutRoot: string, repoKey: string,
  ownerCaseId: string | null = null, writerRunId: string | null = null,
  kind: 'worktree' | 'direct' = 'worktree', nowMs: number = Date.now(),
): BoardWorkspaceProjection {
  const ts = isoAt(nowMs, -600);
  return {
    id, checkoutKey: `ck-${id}`, checkoutRoot, repoKey, kind, baseCommit: 'a1b2c3d4e5f6',
    ownerCaseId, writerRunId, lifecycle: { managed: true }, createdAt: ts, updatedAt: ts,
  };
}

function makeRun(
  nowMs: number,
  overrides: Partial<BoardRunProjection> & Pick<BoardRunProjection, 'runId' | 'caseId' | 'memberId' | 'adapter' | 'status'>,
): BoardRunProjection {
  const createdAt = overrides.createdAt ?? isoAt(nowMs, -240);
  return {
    id: overrides.runId, segment: 1, triggerPostId: null, workspaceId: 'ws-demo-main',
    purpose: 'implement', access: 'write', instanceId: 'preview-inst',
    input: { model: 'demo-model-pro', reasoningEffort: 'high' },
    execution: { model: 'demo-model-pro', observed: { model: 'demo-model-pro', thought_level: 'high' } },
    binding: {
      config: {
        requested: { model: 'demo-model-pro', thought_level: 'high' },
        observed: { model: 'demo-model-pro', thought_level: 'high' },
      },
    },
    sessionKey: `sess-${overrides.runId}`, memoryKey: null, turnId: `turn-${overrides.runId}`,
    reason: null, sendState: 'bound', activityText: null, result: null,
    createdAt, startedAt: createdAt, updatedAt: overrides.updatedAt ?? isoAt(nowMs, -15),
    endedAt: null, releasedAt: null, projectId: 'proj-demo', conversationId: 'a01680b6-demo-01',
    isolation: 'worktree', canStop: false, hasScene: true, canOpenScene: true,
    preview: null, reportPreview: null, reportTruncated: false, hasReport: false, hasDiff: false,
    reportBytes: 0, diffBytes: 0, reportPath: null, diffPath: null, beforeCount: 0, afterCount: 0,
    ...overrides,
  };
}

const makeRunDetail = (
  run: BoardRunProjection, caseState: 'running' | 'waiting' | 'closed',
  workspace: BoardWorkspaceProjection | null = null, projectRoot = '/demo-workspace/overseer-demo',
): BoardRunDetailProjection => ({ ...run, projectRoot, caseState, workspace });

function makeCase(
  nowMs: number,
  overrides: Partial<BoardCompactCaseProjection> & Pick<BoardCompactCaseProjection, 'caseId' | 'template' | 'title' | 'state'>,
): BoardCompactCaseProjection {
  const updatedAt = overrides.updatedAt ?? isoAt(nowMs, -30);
  return {
    projectId: 'proj-demo', projectRoot: '/demo-workspace/overseer-demo',
    reason: null, revision: 2, segment: 1, waitId: `wait-${overrides.caseId}`,
    remainingRuns: 4, blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [], exit: null,
    activeRunCount: overrides.state === 'running' ? 1 : 0,
    conversationId: 'a01680b6-demo-01', createdAt: isoAt(nowMs, -900), updatedAt,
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
  ...r, isUnresolvedUnknown: r.status === 'unknown' && !r.releasedAt,
});

function buildRichLargeReport(targetBytes: number): string {
  const lines = [
    '# Wave 2B-1 综合验证报告（48 KiB+ 切片与 GFM 渲染）', '',
    '[REPORT_START] 本报告包含 GFM 表格、任务清单、围栏代码块与长切片正文。', '',
    '## 门禁核验汇总表', '',
    '| 检查项 | 状态 | 实测指标 |', '| :--- | :---: | ---: |',
    '| `dist/board.html` 压缩体积 | PASS | 基线软告警以内（+8% / 1.5 MiB） |',
    '| 自有源码零 HTML 注入 | PASS | 0 violations |',
    '| 并发 RPC 调度器 | PASS | peak <= 4 |', '',
    '## 任务清单', '',
    '- [x] `markdown-ast.ts` 支持 GFM 表格与任务复选框',
    '- [x] `rpc-queue.ts` 为 `overseer_stop` 保留高优先级通道',
    '- [ ] 后续 Batch 2B-2 清理旧命令式视图文件', '',
    '```ts', 'export function verifySlice(offset: number, limit = 32768): number {', '  return Math.max(0, offset) + limit;', '}', '```', '',
  ];
  let idx = 1;
  let total = Buffer.byteLength(lines.join('\n'), 'utf8');
  while (total < targetBytes) {
    const chunk = `Section ${String(idx).padStart(4, '0')}: module=demo-pkg-${String((idx % 12) + 1).padStart(2, '0')} status=PASS bytes_marker=${String(total).padStart(6, '0')}`;
    lines.push(chunk);
    total += Buffer.byteLength(chunk, 'utf8') + 1;
    idx += 1;
  }
  lines.push('', '[REPORT_EOF] Complete synthetic report reached.');
  return lines.join('\n');
}

function buildRichLargeDiff(targetBytes: number): string {
  const lines = [
    'diff --git a/packages/ui/src/components/DiffViewer.tsx b/packages/ui/src/components/DiffViewer.tsx',
    'new file mode 100644', 'index 0000000..1234567', '--- /dev/null', '+++ b/packages/ui/src/components/DiffViewer.tsx',
    '@@ -0,0 +1,4 @@', '+// [DIFF_START] 新增分文件可折叠着色 Diff 组件', '+export function DiffViewer() {', '+  return null;', '+}',
    'diff --git a/packages/ui/src/controller.ts b/packages/ui/src/controller.ts',
    'index 1111111..2222222 100644', '--- a/packages/ui/src/controller.ts', '+++ b/packages/ui/src/controller.ts',
    '@@ -140,4 +140,5 @@ async function callBoardTool() {', '   if (typeof app.callServerTool !== "function") return { ok: false };',
    '-  const raw = await app.callServerTool({ name: toolName, arguments: args });', '+  // 接入 <=4 并发调度器与 overseer_stop 高优通道',
    '+  const raw = await rpcQueue.callServerTool(toolName, args);', '   return parseStructuredToolResult(raw);', ' }',
    'diff --git a/packages/ui/src/legacy-placeholder.ts b/packages/ui/src/legacy-placeholder.ts',
    'deleted file mode 100644', 'index 3333333..0000000', '--- a/packages/ui/src/legacy-placeholder.ts', '+++ /dev/null',
    '@@ -1,2 +0,0 @@', '-// 删除的过时占位文件', '-export const LEGACY_FLAG = true;',
    'diff --git a/assets/preview-thumb.png b/assets/preview-thumb.png',
    'index 4444444..5555555 100644', 'Binary files a/assets/preview-thumb.png and b/assets/preview-thumb.png differ',
  ];
  let idx = 1;
  let total = Buffer.byteLength(lines.join('\n'), 'utf8');
  while (total < targetBytes) {
    const chunk = `diff --git a/demo-src/mod-${String(idx).padStart(3, '0')}.ts b/demo-src/mod-${String(idx).padStart(3, '0')}.ts\n--- a/demo-src/mod-${String(idx).padStart(3, '0')}.ts\n+++ b/demo-src/mod-${String(idx).padStart(3, '0')}.ts\n@@ -10,3 +10,4 @@ export function sliceAt${idx}(offset: number): number {\n   const base = offset;\n-  return base + 32768;\n+  // checkpoint=${String(total).padStart(6, '0')} file=${idx}\n+  return Math.max(0, base) + 32768;\n }`;
    lines.push(chunk);
    total += Buffer.byteLength(chunk, 'utf8') + 1;
    idx += 1;
  }
  lines.push('+// [DIFF_EOF] End of synthetic unified diff.');
  return lines.join('\n');
}

export function buildPreviewScenarios(nowMs: number = Date.now()): readonly PreviewScenario[] {
  const defaultWorkers = makeDefaultWorkers();
  const demoRepo = 'git:/demo-workspace/overseer-demo/.git';
  const audioRepo = 'git:/demo-workspace/audio-lab/.git';

  // 1. 活跃双泳道、多项目筛选与双游标分页
  const s1WsMain = makeWs('ws-s1-main', '/demo-workspace/overseer-demo', demoRepo, null, null, 'direct', nowMs);
  const s1WsWt = makeWs('ws-s1-wt', '/demo-workspace/worktrees/case-dual-01', demoRepo, 'case-dual-01', 'run-dual-active-1', 'worktree', nowMs);
  const s1WsAudio = makeWs('ws-s1-audio', '/demo-workspace/audio-lab', audioRepo, 'case-audio-01', null, 'direct', nowMs);

  const s1RunImpl1 = makeRun(nowMs, {
    runId: 'run-dual-s1-impl', caseId: 'case-dual-01', caseTemplate: 'review_loop', caseTitle: 'React 19 双形态看板 MVP 与双游标联调', segment: 1, triggerPostId: 101,
    memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', status: 'completed',
    startedAt: isoAt(nowMs, -300), endedAt: isoAt(nowMs, -240), updatedAt: isoAt(nowMs, -240),
    preview: 'Segment 1 初稿实现完成，提交评审',
  });
  const s1RunRev1 = makeRun(nowMs, {
    runId: 'run-dual-s1-rev', caseId: 'case-dual-01', caseTemplate: 'review_loop', caseTitle: 'React 19 双形态看板 MVP 与双游标联调', segment: 1, triggerPostId: 1025,
    memberId: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read', status: 'completed',
    ephemeral: true, canOpenScene: false,
    startedAt: isoAt(nowMs, -230), endedAt: isoAt(nowMs, -180), updatedAt: isoAt(nowMs, -180),
    preview: 'Segment 1 独立复核：发现尾页告警未清除，建议返工',
  });
  const s1Run1 = makeRun(nowMs, {
    runId: 'run-dual-active-1', caseId: 'case-dual-01', caseTemplate: 'review_loop', caseTitle: 'React 19 双形态看板 MVP 与双游标联调', segment: 2, triggerPostId: 104, memberId: 'author', adapter: 'agy-acp', status: 'running',
    canStop: true, activityText: '正在装配双泳道列表与独立游标分页校验…',
    startedAt: isoAt(nowMs, -95), updatedAt: isoAt(nowMs, -3),
    changedCount: 4, addedCount: 2, deletedCount: 1, beforeCount: 1, afterCount: 2, worktreeState: 'available',
    worktreeRetentionItem: { group: 'active', state: 'available', path: s1WsWt.checkoutRoot, verifiedWorktreePath: s1WsWt.checkoutRoot },
  });
  const s1Run2 = makeRun(nowMs, {
    runId: 'run-dual-active-2', caseId: 'case-dual-01', caseTemplate: 'review_loop', caseTitle: 'React 19 双形态看板 MVP 与双游标联调', segment: 2, triggerPostId: 106, memberId: 'reviewer', adapter: 'codex-gpt',
    purpose: 'review', access: 'read', status: 'starting', ephemeral: true, canStop: true, canOpenScene: false,
    activityText: '正在准备只读评审上下文…', startedAt: isoAt(nowMs, -22), updatedAt: isoAt(nowMs, -2),
  });
  const s1RunSingleAct = makeRun(nowMs, {
    runId: 'run-single-active-1', caseId: 'case-single-act-01', caseTemplate: 'single', caseTitle: '单任务快速排查：校验主题变量映射', segment: 1,
    memberId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', status: 'running',
    canStop: true, activityText: '正在扫描 packages/ui 主题变量映射完整性…',
    startedAt: isoAt(nowMs, -38), updatedAt: isoAt(nowMs, -15),
  });
  const s1CaseSingleAct = makeCase(nowMs, {
    caseId: 'case-single-act-01', template: 'single', title: '单任务快速排查：校验主题变量映射',
    state: 'running', revision: 1, segment: 1, activeRunCount: 1, updatedAt: isoAt(nowMs, -15),
  });
  const s1RunOtherAct = makeRun(nowMs, {
    runId: 'run-other-conv-active', caseId: 'case-other-conv-act', caseTemplate: 'consult', caseTitle: '另一根会话实时诊断与状态聚合', segment: 1,
    memberId: 'analyst', adapter: 'agy-acp', purpose: 'consult', access: 'read', status: 'running',
    conversationId: 'b42e91f0-demo-02', canStop: true, activityText: '正在交叉核验另一根会话工作树状态…',
    startedAt: isoAt(nowMs, -48), updatedAt: isoAt(nowMs, -8),
  });
  const s1Hist1 = makeRun(nowMs, {
    runId: 'run-dual-hist-1', caseId: 'case-audio-01', caseTemplate: 'consult', caseTitle: '音频谱面管线性能会诊（跨项目示例）', projectId: 'proj-audio', memberId: 'analyst', adapter: 'hermes-acp',
    purpose: 'consult', access: 'read', status: 'completed',
    startedAt: isoAt(nowMs, -1800), endedAt: isoAt(nowMs, -1520), updatedAt: isoAt(nowMs, -1520),
    hasReport: true, reportBytes: 1280, reportPath: '/demo-workspace/audio-lab/runs/run-dual-hist-1/report.md',
    reportPreview: '### 会诊结论\n- 跨项目 Workspaces 按 `projectPath` 精准过滤。\n- 离线预览复用正式 `mountReactBoard`。',
    result: {
      warnings: ['演示提示：当前为跨项目只读会诊记录'],
      toolEvents: [{ title: 'read_file packages/ui/src/BoardApp.tsx', status: 'completed' }],
      stopEvidence: { protocolStop: true, forced: false, killExit: false, exitSeen: true, closeSeen: true, residualRisk: false },
      endTurnReceived: true,
    },
  });
  const s1HistOther = makeRun(nowMs, {
    runId: 'run-dual-hist-2', caseId: 'case-dual-hist-2', caseTemplate: 'salon', caseTitle: '双游标合并策略讨论', memberId: 'author', adapter: 'agy-acp', status: 'completed',
    conversationId: 'b42e91f0-demo-02', startedAt: isoAt(nowMs, -3600), endedAt: isoAt(nowMs, -3320), updatedAt: isoAt(nowMs, -3320), preview: '另一会话历史沙龙归档',
  });
  const s1HistEarlier = makeRun(nowMs, {
    runId: 'run-dual-hist-earlier', caseId: 'case-dual-earlier', caseTemplate: 'single', caseTitle: '更早历史会话：发布校验归档', memberId: 'author', adapter: 'agy-acp', status: 'completed',
    conversationId: 'c78d14a2-demo-03', startedAt: localDayIso(nowMs, 1, 18, 50), endedAt: localDayIso(nowMs, 1, 18, 55), updatedAt: localDayIso(nowMs, 1, 18, 55), preview: '昨日历史会话归档，验证卡头「昨天」时间印记',
  });
  const s1HistUnknown = makeRun(nowMs, {
    runId: 'run-dual-hist-unknown', caseId: 'case-dual-unknown', caseTemplate: 'single', caseTitle: '缺少会话标识的历史孤儿记录', memberId: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read', status: 'completed',
    ephemeral: true, canOpenScene: false, conversationId: null, startedAt: localDayIso(nowMs, 2, 16, 15), endedAt: localDayIso(nowMs, 2, 16, 20), updatedAt: localDayIso(nowMs, 2, 16, 20), preview: '无 conversationId 记录归入底部「其他记录」泳道',
  });
  const s1Hist2 = makeRun(nowMs, { runId: 'run-dual-hist-p2a', caseId: 'case-dual-hist-3', caseTemplate: 'review_loop', caseTitle: '静态包 11 文件白名单核对（第 2 页）', memberId: 'author', adapter: 'agy-acp', status: 'completed', conversationId: 'b42e91f0-demo-02', startedAt: localDayIso(nowMs, 3, 15, 5), endedAt: localDayIso(nowMs, 3, 15, 10), updatedAt: localDayIso(nowMs, 3, 15, 10), preview: '第二页历史 Run 归档' });
  const s1Hist3 = makeRun(nowMs, { runId: 'run-dual-hist-3', caseId: 'case-dual-hist-4', caseTemplate: 'consult', caseTitle: '旧会话中断归档（第 2 页）', memberId: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read', status: 'cancelled', ephemeral: true, canOpenScene: false, conversationId: 'b42e91f0-demo-02', startedAt: localDayIso(nowMs, 10, 11, 35), endedAt: localDayIso(nowMs, 10, 11, 40), updatedAt: localDayIso(nowMs, 10, 11, 40), preview: '历史评审运行已取消' });

  const s1CaseAct = makeCase(nowMs, { caseId: 'case-dual-01', template: 'review_loop', title: 'React 19 双形态看板 MVP 与双游标联调', state: 'running', revision: 3, segment: 2, activeRunCount: 2, updatedAt: isoAt(nowMs, -5) });
  const s1CaseOtherAct = makeCase(nowMs, { caseId: 'case-other-conv-act', template: 'consult', title: '另一根会话实时诊断与状态聚合', state: 'running', revision: 2, segment: 1, activeRunCount: 1, conversationId: 'b42e91f0-demo-02', updatedAt: isoAt(nowMs, -10) });
  const s1CaseAudio = makeCase(nowMs, { caseId: 'case-audio-01', projectId: 'proj-audio', projectRoot: '/demo-workspace/audio-lab', template: 'consult', title: '音频谱面管线性能会诊（跨项目示例）', state: 'waiting', revision: 4, exit: { class: 'needs_ruling', reason: 'ask_human', suggestedActions: ['resume', 'close'] }, updatedAt: isoAt(nowMs, -120) });
  const s1CaseH2 = makeCase(nowMs, { caseId: 'case-dual-hist-2', template: 'salon', title: '双游标合并策略讨论', state: 'closed', revision: 5, segment: 2, conversationId: 'b42e91f0-demo-02', exit: { class: 'converged', reason: 'salon_converged', suggestedActions: [] }, updatedAt: isoAt(nowMs, -3200) });
  const s1CaseEarlier = makeCase(nowMs, { caseId: 'case-dual-earlier', template: 'single', title: '更早历史会话：发布校验归档', state: 'closed', revision: 2, segment: 1, conversationId: 'c78d14a2-demo-03', exit: { class: 'converged', reason: 'single_completed', suggestedActions: [] }, updatedAt: localDayIso(nowMs, 1, 18, 55) });
  const s1CaseUnknown = makeCase(nowMs, { caseId: 'case-dual-unknown', template: 'single', title: '缺少会话标识的历史孤儿记录', state: 'closed', revision: 1, segment: 1, conversationId: null, exit: { class: 'converged', reason: 'single_completed', suggestedActions: [] }, updatedAt: localDayIso(nowMs, 2, 16, 20) });
  const s1SalonRunArch = makeRun(nowMs, {
    runId: 'run-salon-arch-2', caseId: s1CaseH2.caseId, caseTemplate: 'salon', caseTitle: s1CaseH2.title, segment: 2, memberId: 'architect', adapter: 'agy-acp',
    purpose: 'consult', access: 'read', status: 'completed', conversationId: 'b42e91f0-demo-02',
    startedAt: isoAt(nowMs, -3500), endedAt: isoAt(nowMs, -3380), updatedAt: isoAt(nowMs, -3380),
  });
  const s1SalonRunRev = makeRun(nowMs, {
    runId: 'run-salon-rev-2', caseId: s1CaseH2.caseId, caseTemplate: 'salon', caseTitle: s1CaseH2.title, segment: 2, memberId: 'reviewer', adapter: 'codex-gpt',
    purpose: 'consult', access: 'read', status: 'completed', ephemeral: true, canOpenScene: false, conversationId: 'b42e91f0-demo-02',
    startedAt: isoAt(nowMs, -3460), endedAt: isoAt(nowMs, -3340), updatedAt: isoAt(nowMs, -3340),
  });
  const s1SalonRunOps = makeRun(nowMs, {
    runId: 'run-salon-ops-2', caseId: s1CaseH2.caseId, caseTemplate: 'salon', caseTitle: s1CaseH2.title, segment: 2, memberId: 'ops', adapter: 'hermes-acp',
    purpose: 'consult', access: 'read', status: 'completed', conversationId: 'b42e91f0-demo-02',
    startedAt: isoAt(nowMs, -3420), endedAt: isoAt(nowMs, -3300), updatedAt: isoAt(nowMs, -3300),
  });
  const s1CaseH3 = makeCase(nowMs, { caseId: 'case-dual-hist-3', template: 'review_loop', title: '静态包 11 文件白名单核对（第 2 页）', state: 'closed', revision: 6, conversationId: 'b42e91f0-demo-02', exit: { class: 'converged', reason: 'review_approved', suggestedActions: [] }, updatedAt: localDayIso(nowMs, 3, 15, 10) });
  const s1CaseH4 = makeCase(nowMs, { caseId: 'case-dual-hist-4', template: 'consult', title: '旧会话中断归档（第 2 页）', state: 'closed', revision: 2, conversationId: 'b42e91f0-demo-02', exit: { class: 'interrupted', reason: 'user_cancelled', suggestedActions: [] }, updatedAt: localDayIso(nowMs, 10, 11, 40) });

  // 2. 盲审在途轻提示（进度条轻提示 + 已完成成员报告直出 + 在途成员实时活动/工具轨迹直出）
  const s2Ws = makeWs('ws-s2', '/demo-workspace/worktrees/case-blind-01', demoRepo, 'case-blind-01', null, 'worktree', nowMs);
  const s2Case = makeCase(nowMs, {
    caseId: 'case-blind-01', template: 'review_loop', title: '独立双盲审齐卷中（轻提示直出）',
    state: 'running', reason: null, revision: 4, segment: 2, activeRunCount: 1,
    blindReviewPending: true, blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 202 },
    updatedAt: isoAt(nowMs, -40),
  });
  const s2RunPub = makeRun(nowMs, { runId: 'run-blind-author-1', caseId: s2Case.caseId, caseTemplate: 'review_loop', caseTitle: s2Case.title, segment: 1, triggerPostId: 201, memberId: 'author', adapter: 'agy-acp', status: 'completed', startedAt: isoAt(nowMs, -600), endedAt: isoAt(nowMs, -320), updatedAt: isoAt(nowMs, -320), preview: '已完成初稿实现并交付独立盲审' });
  const s2RunBlindA = makeRun(nowMs, { runId: 'run-blind-review-a', caseId: s2Case.caseId, caseTemplate: 'review_loop', caseTitle: s2Case.title, segment: 2, triggerPostId: 202, memberId: 'reviewer-a', adapter: 'codex-gpt', purpose: 'review', access: 'read', status: 'completed', ephemeral: true, canOpenScene: false, hasReport: true, reportBytes: 1280, reportPath: '/demo-workspace/runs/run-blind-review-a/report.md', reportPreview: '### 盲审席 A 评审报告\n- 核心边界检查通过，建议补充跨段重试单测。', preview: '已完成独立评审：建议补充跨段重试单测', startedAt: isoAt(nowMs, -260), endedAt: isoAt(nowMs, -120), updatedAt: isoAt(nowMs, -120) });
  const s2RunBlindB = makeRun(nowMs, { runId: 'run-blind-review-b', caseId: s2Case.caseId, caseTemplate: 'review_loop', caseTitle: s2Case.title, segment: 2, triggerPostId: 202, memberId: 'reviewer-b', adapter: 'hermes-acp', purpose: 'review', access: 'read', status: 'running', ephemeral: true, canStop: true, canOpenScene: false, activityText: '正在核验 template-visuals 交卷态与跨段聚合逻辑…', preview: '在途评审中：已读取 3 份核心模块', result: { toolEvents: [{ title: 'read_file packages/ui/src/template-visuals.ts', status: 'completed' }, { title: 'read_file packages/ui/src/review-loop-visuals.ts', status: 'running' }] }, startedAt: isoAt(nowMs, -120), updatedAt: isoAt(nowMs, -10) });
  const s2Posts: readonly BoardPostProjection[] = [
    makePost(nowMs, { id: 201, caseId: s2Case.caseId, segment: 1, kind: 'brief', toMembers: ['author'], createdAt: isoAt(nowMs, -610), payload: { text: '先提交实现方案，再由 `reviewer-a` 与 `reviewer-b` 开展独立盲审。' } }),
    makePost(nowMs, { id: 2011, caseId: s2Case.caseId, segment: 1, kind: 'control', fromMember: null, createdAt: isoAt(nowMs, -580), payload: { action: 'dispatch', text: '系统控制记录：Segment #1 派发 author 开始初稿实现。' } }),
    makePost(nowMs, { id: 2012, caseId: s2Case.caseId, segment: 1, kind: 'reply', fromMember: 'author', toMembers: ['host'], refPostId: 201, sourceRunId: s2RunPub.runId, createdAt: isoAt(nowMs, -320), payload: { text: '已完成初稿实现并自测通过。', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approved' } } } }),
    makePost(nowMs, { id: 202, caseId: s2Case.caseId, segment: 2, kind: 'solicit', toMembers: ['reviewer-a', 'reviewer-b'], createdAt: isoAt(nowMs, -280), payload: { independentReview: true, text: '已发起独立盲审征询（Worker 侧物理隔离，看板直接展示进度与报告）。' } }),
    makePost(nowMs, { id: 2021, caseId: s2Case.caseId, segment: 2, kind: 'control', fromMember: null, createdAt: isoAt(nowMs, -275), payload: { action: 'solicit_dispatched', text: '系统控制记录：Segment #2 独立盲审征询已投递至两位评审席。' } }),
    makePost(nowMs, { id: 203, caseId: s2Case.caseId, segment: 2, kind: 'reply', fromMember: 'reviewer-a', toMembers: ['host'], refPostId: 202, sourceRunId: s2RunBlindA.runId, createdAt: isoAt(nowMs, -120), payload: { text: '席 A 报告直出：核心边界检查通过，建议补充跨段同 `solicitPostId` 重试单测。', parsedAction: { ok: true, action: { action: 'complete', outcome: 'changes_requested' } } } }),
    makePost(nowMs, { id: 205, caseId: s2Case.caseId, segment: 2, kind: 'question', fromMember: 'author', toMembers: ['host'], refPostId: 201, sourceRunId: s2RunPub.runId, createdAt: isoAt(nowMs, -45), payload: { kind: 'ask_human', question: '席 A 已提交报告、席 B 仍在评审中。齐卷后是否立即执行 **公开答卷（publish）**？', options: [{ label: '齐卷后立即公开', description: '广播两位评审意见并进入汇总结算' }, { label: '先补充边界单测再公开', description: '在当前工作树补齐回归用例后复核' }, '暂缓公开，等待人工补充需求'] } }),
  ];

  // 3. unknown 未停稳占位核查演练（零活跃隐藏停止按钮，引导挂载停稳核查清单与 release）
  const s3Case = makeCase(nowMs, {
    caseId: 'case-unknown-01', projectId: 'proj-audio', projectRoot: '/demo-workspace/audio-lab',
    template: 'review_loop', title: '未停稳占位核查与释放占用演练',
    state: 'waiting', reason: 'unverified_stop_hold', revision: 5, segment: 2, activeRunCount: 0,
    unresolvedRunIds: ['run-unknown-01'],
    exit: { class: 'fault', reason: 'unverified_stop_hold', segment: 2, revision: 5, activeRunCount: 0, unresolvedRunIds: ['run-unknown-01'], suggestedActions: ['release', 'close'] },
    updatedAt: isoAt(nowMs, -75),
  });
  const s3Ws = makeWs('ws-unknown-01', '/demo-workspace/worktrees/case-unknown-01', audioRepo, s3Case.caseId, 'run-unknown-01', 'worktree', nowMs);
  const s3RunUnknown = makeRun(nowMs, {
    runId: 'run-unknown-01', caseId: s3Case.caseId, caseTemplate: 'review_loop', caseTitle: s3Case.title, projectId: 'proj-audio', segment: 2, memberId: 'author', adapter: 'agy-acp',
    status: 'unknown', reason: 'stop_window_expired', canStop: false, releasedAt: null,
    startedAt: isoAt(nowMs, -420), endedAt: isoAt(nowMs, -80), updatedAt: isoAt(nowMs, -75),
    preview: '8s 停稳窗口内未观测到彻底退出，保留写锁占位等待人工 release',
    result: {
      warnings: ['进程退出证据不完整，看板绝不自动清除写锁占位。'],
      stopEvidence: { protocolStop: true, forced: true, killExit: false, exitSeen: false, closeSeen: false, residualRisk: true },
      endTurnReceived: false,
    },
  });

  // 4. 32 KiB+ GFM 报告 + 多文件着色 Diff（新增/修改/删除/二进制/addedFiles/outOfScope/scopeGaps）
  const largeReport = buildRichLargeReport(48 * 1024);
  const largeDiff = buildRichLargeDiff(48 * 1024);
  const reportBytes = Buffer.byteLength(largeReport, 'utf8');
  const diffBytes = Buffer.byteLength(largeDiff, 'utf8');
  const s4Ws = makeWs('ws-artifact-01', '/demo-workspace/worktrees/case-artifact-01', demoRepo, 'case-artifact-01', null, 'worktree', nowMs);
  const s4Run = makeRun(nowMs, {
    runId: 'run-artifact-01', caseId: 'case-artifact-01', caseTemplate: 'single', caseTitle: '32 KiB+ GFM 报告与多文件着色 Diff 审阅演练', memberId: 'author', adapter: 'agy-acp', status: 'completed',
    startedAt: isoAt(nowMs, -520), endedAt: isoAt(nowMs, -60), updatedAt: isoAt(nowMs, -60),
    hasReport: true, hasDiff: true, reportTruncated: true, reportBytes, diffBytes,
    reportPath: '/demo-workspace/runs/run-artifact-01/report.md',
    diffPath: '/demo-workspace/runs/run-artifact-01/changes.diff',
    changedCount: 5, addedCount: 2, deletedCount: 1, beforeCount: 2, afterCount: 3,
    preview: `合成产物就绪（report ${Math.round(reportBytes / 1024)} KiB / diff ${Math.round(diffBytes / 1024)} KiB），点查看详情体验 GFM 与着色 Diff`,
    reportPreview: '# 产物切片预览片段\n\n点击上方「加载完整报告（32 KiB）」或「侧栏打开报告」体验 GFM 表格、代码块与 fileView。',
    result: {
      manifest: {
        changed: ['packages/ui/src/controller.ts'],
        added: ['packages/ui/src/components/DiffViewer.tsx', 'packages/ui/src/untracked-notes.md'],
        deleted: ['packages/ui/src/legacy-placeholder.ts'],
        addedFiles: [
          { path: 'packages/ui/src/components/DiffViewer.tsx', frozenPath: 'added/DiffViewer.tsx', truncated: false, bytes: 12480 },
          { path: 'packages/ui/src/untracked-notes.md', frozenPath: 'added/untracked-notes.md', truncated: false, bytes: 1536 },
        ],
        outOfScope: ['scripts/temp-probe.mjs'],
        scopeGaps: [
          {
            kind: 'rename',
            oldPath: 'scripts/old-helper.ts',
            newPath: 'packages/ui/src/helper.ts',
            oldInScope: false,
            newInScope: true,
            direction: 'out_to_in',
            reason: '跨范围重命名，旧路径位于 scope 外',
          },
        ],
      },
      usageSummary: {
        source: 'acp_wire_partial',
        inputTokens: 18420,
        cachedReadTokens: 48600,
        outputTokens: 3120,
        totalTokens: 70140,
        maxContextTokens: 82400,
        steps: 6,
        cacheHitRate: 0.7252,
      },
      toolEvents: [
        { title: 'read_file packages/ui/src/components/RunDetailView.tsx', status: 'completed' },
        { title: 'write_file packages/ui/src/components/DiffViewer.tsx', status: 'completed' },
        { title: 'grep_search DiffViewer packages/ui/src', status: 'completed' },
        { title: 'find_by_name *.tsx packages/ui/src', status: 'completed' },
        { title: 'run_command pnpm run typecheck', status: 'completed' },
        { title: 'mcp:ovsr-peer/ask_peer reviewer', status: 'completed' },
        { title: 'custom_metric_snapshot', status: 'running' },
      ],
      evidence: [{ kind: 'screenshot', label: 'demo-workspace/evidence/before-narrow.png' }, { kind: 'screenshot', label: 'demo-workspace/evidence/after-wide.png' }],
      stopEvidence: { protocolStop: false, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: false },
      endTurnReceived: true,
    },
  });
  const s4Case = makeCase(nowMs, { caseId: 'case-artifact-01', template: 'single', title: '32 KiB+ GFM 报告与多文件着色 Diff 审阅演练', state: 'closed', revision: 2, exit: { class: 'converged', reason: 'single_completed', suggestedActions: [] }, updatedAt: isoAt(nowMs, -60) });

  return [
    {
      id: 'dual-lane-paging', label: '1. Case 聚合下属 Worker、根会话泳道与分页',
      hint: '验证方案 B 紧凑附庸清单、本会话置顶、历史卡头时间印记与底部统一时间节点（单次双游标推进与终态收口）。',
      instanceId: 'preview-inst-dual', conversationId: 'a01680b6-demo-01', hasConversationContext: true,
      activeRunCount: 4, activeCaseCount: 3, waitingCaseCount: 1, unresolvedUnknownCount: 0,
      workers: defaultWorkers, workersStatus: 'ok', workspaces: [s1WsMain, s1WsWt, s1WsAudio],
      runPages: [
        [
          s1Run1, s1Run2, s1RunImpl1, s1RunRev1, s1RunSingleAct, s1RunOtherAct,
          s1Hist1, s1HistOther, s1SalonRunArch, s1SalonRunRev, s1SalonRunOps,
          s1HistEarlier, s1HistUnknown,
        ],
        [s1Hist2, s1Hist3],
      ],
      casePages: [
        [s1CaseAct, s1CaseSingleAct, s1CaseOtherAct, s1CaseAudio, s1CaseH2, s1CaseEarlier, s1CaseUnknown],
        [s1CaseH3, s1CaseH4],
      ],
      runDetails: {
        [s1RunImpl1.runId]: makeRunDetail(s1RunImpl1, 'running', s1WsWt),
        [s1RunRev1.runId]: makeRunDetail(s1RunRev1, 'running', s1WsWt),
        [s1Run1.runId]: makeRunDetail(s1Run1, 'running', s1WsWt),
        [s1Run2.runId]: makeRunDetail(s1Run2, 'running', s1WsWt),
        [s1RunSingleAct.runId]: makeRunDetail(s1RunSingleAct, 'running', s1WsMain),
        [s1RunOtherAct.runId]: makeRunDetail(s1RunOtherAct, 'running', s1WsMain),
        [s1Hist1.runId]: makeRunDetail(s1Hist1, 'waiting', s1WsAudio, '/demo-workspace/audio-lab'),
        [s1HistOther.runId]: makeRunDetail(s1HistOther, 'closed'),
        [s1HistEarlier.runId]: makeRunDetail(s1HistEarlier, 'closed'),
        [s1HistUnknown.runId]: makeRunDetail(s1HistUnknown, 'closed'),
        [s1Hist2.runId]: makeRunDetail(s1Hist2, 'closed'),
        [s1Hist3.runId]: makeRunDetail(s1Hist3, 'closed'),
        [s1SalonRunArch.runId]: makeRunDetail(s1SalonRunArch, 'closed', s1WsMain),
        [s1SalonRunRev.runId]: makeRunDetail(s1SalonRunRev, 'closed', s1WsMain),
        [s1SalonRunOps.runId]: makeRunDetail(s1SalonRunOps, 'closed', s1WsMain),
      },
      caseDetails: {
        [s1CaseAct.caseId]: makeCaseDetail(s1CaseAct, {
          brief: '验证活跃双泳道、当前对话优先排序、以及底部统一历史加载节点单次联发 cursor / casesCursor 续页。',
          members: [
            { id: 'author', alias: '主实现席', role: 'author', workerId: 'heavy-worker', adapter: 'agy-acp', model: 'gemini-neon', thoughtLevel: 'high', access: 'write', inlinePeer: true },
            { id: 'reviewer', alias: '独立复核席', role: 'reviewer', workerId: 'gpt-expert', adapter: 'codex-gpt', model: 'gpt-5-codex', thoughtLevel: 'high', access: 'read', inlinePeer: false },
          ],
          posts: [
            makePost(nowMs, { id: 101, caseId: s1CaseAct.caseId, segment: 1, kind: 'brief', toMembers: ['author', 'reviewer'], createdAt: isoAt(nowMs, -300), payload: { text: '已启动双泳道与统一历史加载联调，点击底部「加载更多记录」可验证单次双游标续页与终态收口。' } }),
            makePost(nowMs, { id: 102, caseId: s1CaseAct.caseId, segment: 1, kind: 'control', fromMember: null, createdAt: isoAt(nowMs, -260), payload: { action: 'dispatch', text: '系统控制记录：Segment #1 派发 author 写入隔离工作树。' } }),
            makePost(nowMs, { id: 1025, caseId: s1CaseAct.caseId, segment: 1, kind: 'solicit', toMembers: ['reviewer'], createdAt: isoAt(nowMs, -235), payload: { text: 'Segment #1 初稿已完成，发起首轮评审。' } }),
            makePost(nowMs, { id: 103, caseId: s1CaseAct.caseId, segment: 1, kind: 'reply', fromMember: 'reviewer', toMembers: ['author'], refPostId: 1025, sourceRunId: s1RunRev1.runId, createdAt: isoAt(nowMs, -180), payload: { stage: 'review', cycle: 0, text: '第 1 轮核验发现分页尾页偶发告警未清除，请返工补齐。', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'changes_requested' } } } }),
            makePost(nowMs, { id: 104, caseId: s1CaseAct.caseId, segment: 2, kind: 'control', fromMember: null, createdAt: isoAt(nowMs, -110), payload: { action: 'rework', text: '系统控制记录：切入 Segment #2 执行原树返工。' } }),
            makePost(nowMs, { id: 105, caseId: s1CaseAct.caseId, segment: 2, kind: 'reply', fromMember: 'author', toMembers: ['reviewer'], refPostId: 103, sourceRunId: s1Run1.runId, createdAt: isoAt(nowMs, -25), payload: { text: '已补齐目录跳过与退避复位，进入复审。', parsedAction: { ok: true, implicit: true, action: { action: 'complete', outcome: 'approved' } }, actionError: { code: 'WARN_TAIL', message: '示例动作提示：旧游标已在切换筛选时重置' } } }),
            makePost(nowMs, { id: 106, caseId: s1CaseAct.caseId, segment: 2, kind: 'solicit', toMembers: ['reviewer'], createdAt: isoAt(nowMs, -24), payload: { text: 'Segment #2 返工已交付，进入第 2 轮复核。' } }),
          ],
          runs: [toEmbeddedRun(s1RunImpl1), toEmbeddedRun(s1RunRev1), toEmbeddedRun(s1Run1), toEmbeddedRun(s1Run2)], workspaces: [s1WsWt], currentV: 2,
        }),
        [s1CaseAudio.caseId]: makeCaseDetail(s1CaseAudio, {
          brief: '跨项目音频管线会诊，用于在项目筛选器中验证 Workspaces 按 projectPath 过滤。',
          members: [{ id: 'analyst', role: '分析者', adapter: 'hermes-acp', access: 'read' }],
          posts: [makePost(nowMs, { id: 111, caseId: s1CaseAudio.caseId, kind: 'question', fromMember: 'analyst', createdAt: isoAt(nowMs, -140), payload: { kind: 'ask_human', question: '是否优先优化频谱缓存切片大小？' } })],
          runs: [toEmbeddedRun(s1Hist1)], workspaces: [s1WsAudio], currentV: 1,
        }),
        [s1CaseH2.caseId]: makeCaseDetail(s1CaseH2, {
          brief: '三席多轮沙龙讨论双游标合并与切换筛选复位策略，验证全员一致共识矩阵。',
          config: { salonEnd: 'unanimous' },
          members: [
            { id: 'architect', alias: '架构席', role: 'architect', workerId: 'heavy-worker', adapter: 'agy-acp', model: 'gemini-neon', access: 'read', inlinePeer: true },
            { id: 'reviewer', alias: '复核席', role: 'reviewer', workerId: 'gpt-expert', adapter: 'codex-gpt', model: 'gpt-5-codex', access: 'read', inlinePeer: false },
            { id: 'ops', alias: '运维席', role: 'ops', workerId: 'hermes-alt', adapter: 'hermes-acp', model: 'hermes-fast', access: 'read', inlinePeer: false },
          ],
          posts: [
            makePost(nowMs, { id: 121, caseId: s1CaseH2.caseId, segment: 1, kind: 'brief', toMembers: ['architect', 'reviewer', 'ops'], createdAt: isoAt(nowMs, -4200), payload: { text: '讨论双游标分页在多项目筛选切换时的合并与复位边界。' } }),
            makePost(nowMs, { id: 122, caseId: s1CaseH2.caseId, segment: 1, kind: 'reply', fromMember: 'architect', createdAt: isoAt(nowMs, -4000), payload: { stage: 'salon_turn', round: 1, explicitComplete: false, text: '建议 `runs` 与 `cases` 保持独立游标，切换筛选条件时清零双游标。', parsedAction: { ok: true, implicit: true, action: { action: 'complete' } } } }),
            makePost(nowMs, { id: 123, caseId: s1CaseH2.caseId, segment: 1, kind: 'reply', fromMember: 'reviewer', createdAt: isoAt(nowMs, -3900), payload: { stage: 'salon_turn', round: 1, explicitComplete: false, text: '同意独立游标，同时需对已缓存 Case 详情在尾页推进版本时标脏。', parsedAction: { ok: true, implicit: true, action: { action: 'complete' } } } }),
            makePost(nowMs, { id: 124, caseId: s1CaseH2.caseId, segment: 1, kind: 'reply', fromMember: 'ops', createdAt: isoAt(nowMs, -3800), payload: { stage: 'salon_turn', round: 1, explicitComplete: false, text: '建议补齐离线预览双游标场景与退避复位回归单测。', parsedAction: { ok: true, implicit: true, action: { action: 'complete' } } } }),
            makePost(nowMs, { id: 125, caseId: s1CaseH2.caseId, segment: 2, kind: 'reply', fromMember: 'architect', sourceRunId: s1SalonRunArch.runId, createdAt: isoAt(nowMs, -3380), payload: { stage: 'salon_turn', round: 2, explicitComplete: true, text: '已吸纳标脏与单测建议，方案达成一致。', parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } } }),
            makePost(nowMs, { id: 126, caseId: s1CaseH2.caseId, segment: 2, kind: 'reply', fromMember: 'reviewer', sourceRunId: s1SalonRunRev.runId, createdAt: isoAt(nowMs, -3340), payload: { stage: 'salon_turn', round: 2, explicitComplete: true, text: '确认无遗留风险，同意结案。', parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } } }),
            makePost(nowMs, { id: 127, caseId: s1CaseH2.caseId, segment: 2, kind: 'reply', fromMember: 'ops', sourceRunId: s1SalonRunOps.runId, createdAt: isoAt(nowMs, -3300), payload: { stage: 'salon_turn', round: 2, explicitComplete: true, text: '确认可落地，同意结案。', parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } } }),
          ],
          runs: [toEmbeddedRun(s1SalonRunArch), toEmbeddedRun(s1SalonRunRev), toEmbeddedRun(s1SalonRunOps)],
          workspaces: [s1WsMain],
          currentV: 2,
        }),
      },
      artifacts: { [s1Hist1.runId]: { report: '### 会诊完整报告\n\n已确认 7 包单向 DAG、三层 tsconfig 与 11 文件静态包边界隔离。\n' } },
      staleControlCases: [],
    },
    {
      id: 'blind-review', label: '2. 盲审在途轻提示（报告直出）',
      hint: '点开 Case 详情核验：进度条轻提示「盲审齐卷中（在途轻提示）」、席 A 报告与 #203 直出、席 B 在途活动与工具轨迹直出（临时轮仍禁打开现场）。',
      instanceId: 'preview-inst-blind', conversationId: 'a01680b6-demo-01', hasConversationContext: true,
      activeRunCount: 1, activeCaseCount: 1, waitingCaseCount: 0, unresolvedUnknownCount: 0,
      workers: defaultWorkers, workersStatus: 'ok', workspaces: [s2Ws],
      runPages: [[s2RunBlindA, s2RunBlindB, s2RunPub]], casePages: [[s2Case]],
      runDetails: { [s2RunPub.runId]: makeRunDetail(s2RunPub, 'running'), [s2RunBlindA.runId]: makeRunDetail(s2RunBlindA, 'running'), [s2RunBlindB.runId]: makeRunDetail(s2RunBlindB, 'running') },
      caseDetails: {
        [s2Case.caseId]: makeCaseDetail(s2Case, {
          brief: '验证盲审去遮罩后的在途轻提示进度条、已完成成员报告直出与在途成员实时活动/工具轨迹直出。',
          config: { blindReview: true },
          members: [
            { id: 'author', alias: '主写作者', role: 'author', workerId: 'heavy-worker', adapter: 'agy-acp', model: 'gemini-neon', thoughtLevel: 'high', access: 'write', inlinePeer: true },
            { id: 'reviewer-a', alias: '盲审席 A', role: 'reviewer', workerId: 'gpt-expert', adapter: 'codex-gpt', model: 'gpt-5-codex', thoughtLevel: 'high', access: 'read', inlinePeer: false },
            { id: 'reviewer-b', alias: '盲审席 B', role: 'reviewer', workerId: 'hermes-alt', adapter: 'hermes-acp', model: 'hermes-fast', thoughtLevel: 'medium', access: 'read', inlinePeer: false },
          ],
          posts: s2Posts, runs: [toEmbeddedRun(s2RunPub), toEmbeddedRun(s2RunBlindA), toEmbeddedRun(s2RunBlindB)], workspaces: [s2Ws], currentQ: 202,
        }),
      },
      artifacts: {
        [s2RunBlindA.runId]: {
          report:
            '### 盲审席 A 评审报告（齐卷前直出）\n\n- 核心边界检查通过，Worker 侧仍严格保持物理隔离。\n- 建议补充跨段同 `solicitPostId` 补跑单测，并验证闭案后清零 `blockingBlind`。\n',
        },
      },
      staleControlCases: [],
    },
    {
      id: 'unknown-stale', label: '3. unknown 占位核查与释放',
      hint: '点击顶部红色「⚠ 未停稳 1（已加载范围）」体验定位；零活跃 waiting 隐藏「停止协作」，在 Case 详情核查 .ov-case-occupancy 红框与「挂载停稳核查清单 / release」。',
      instanceId: 'preview-inst-unknown', conversationId: 'a01680b6-demo-01', hasConversationContext: true,
      activeRunCount: 0, activeCaseCount: 0, waitingCaseCount: 1, unresolvedUnknownCount: 1,
      workers: defaultWorkers, workersStatus: 'ok', workspaces: [s3Ws],
      runPages: [[s3RunUnknown]], casePages: [[s3Case]],
      runDetails: { [s3RunUnknown.runId]: makeRunDetail(s3RunUnknown, 'waiting', s3Ws, '/demo-workspace/audio-lab') },
      caseDetails: {
        [s3Case.caseId]: makeCaseDetail(s3Case, {
          brief: '当前无活跃运行（activeRunCount=0），不显示「停止协作」按钮；请通过顶栏「挂载停稳核查清单」或下方「释放占用（release）」完成人工停稳确认。',
          config: { stopGraceMs: 8000 }, members: [{ id: 'author', alias: '写作者', role: 'author', workerId: 'worker', adapter: 'agy-acp', model: 'gemini-helium', thoughtLevel: 'high', access: 'write', inlinePeer: true }],
          posts: [
            makePost(nowMs, { id: 301, caseId: s3Case.caseId, segment: 2, kind: 'brief', toMembers: ['author'], createdAt: isoAt(nowMs, -400), payload: { text: '执行写操作时遭遇停稳超时，已记录 `run-unknown-01` 占位。' } }),
            makePost(nowMs, { id: 302, caseId: s3Case.caseId, segment: 2, kind: 'control', fromMember: null, sourceRunId: s3RunUnknown.runId, requestId: null, createdAt: isoAt(nowMs, -75), payload: { text: '当前 `revision=5`、无活跃运行。请在确认进程已停稳后于主对话执行 `overseer_case(action: "release")`。', parsedAction: { ok: false, error: { code: 'STOP_WINDOW_EXPIRED', message: '停稳窗口超时，需人工核实后 release' } } } }),
          ],
          runs: [toEmbeddedRun(s3RunUnknown)], workspaces: [s3Ws], currentV: 2,
        }),
      },
      artifacts: {}, staleControlCases: [],
    },
    {
      id: 'large-artifact', label: '4. GFM 报告与多文件着色 Diff',
      hint: '点开 run-artifact-01，切换「报告」「变更 Diff」Tab 体验 GFM 表格、代码块复制、多文件着色 Diff、未追踪 addedFiles/outOfScope 披露与 toggle-aux-pane(fileView) 模拟。',
      instanceId: 'preview-inst-artifact', conversationId: 'a01680b6-demo-01', hasConversationContext: true,
      activeRunCount: 0, activeCaseCount: 0, waitingCaseCount: 0, unresolvedUnknownCount: 0,
      workers: defaultWorkers, workersStatus: 'ok', workspaces: [s4Ws],
      runPages: [[s4Run]], casePages: [[s4Case]],
      runDetails: { [s4Run.runId]: makeRunDetail(s4Run, 'closed', s4Ws) }, caseDetails: {},
      artifacts: { [s4Run.runId]: { report: largeReport, diff: largeDiff } }, staleControlCases: [],
    },
    {
      id: 'empty-error', label: '5. 空态 / 无会话与错误回滚',
      hint: 'hasConversationContext=false 自动禁用「当前对话」；切换驱动/状态或点「刷新」验证服务端失败与条件回滚，打开 Workers 抽屉查看不可用驱动。',
      instanceId: 'preview-inst-empty', conversationId: '', hasConversationContext: false,
      activeRunCount: 0, activeCaseCount: 0, waitingCaseCount: 0, unresolvedUnknownCount: 0,
      workers: defaultWorkers, workersStatus: 'degraded', workspaces: [],
      runPages: [[]], casePages: [[]], runDetails: {}, caseDetails: {}, artifacts: {}, staleControlCases: [],
      failOnFilterOrRefresh: true,
      workerWarnings: ['hermes-alt 驱动不可用：未检测到 hermes CLI。', '当前场景无会话上下文，切换筛选将模拟服务端失败回滚。'],
    },
    buildReviewBasisPreviewScenario(nowMs, defaultWorkers),
    ...buildWave4HardeningPreviewScenarios(nowMs, defaultWorkers),
    buildV6WorkerFirstPreviewScenario(nowMs, defaultWorkers),
  ];
}

function buildWave4HardeningPreviewScenarios(nowMs: number, defaultWorkers: readonly Readonly<Record<string, unknown>>[]): readonly PreviewScenario[] {
  const demoRepo = 'git:/demo-workspace/overseer-demo/.git';

  // 7. 运行中长时任务：实时 activityText + 进行中 toolEvents 轨迹 + 多活跃子 Run
  const s7WsWt = makeWs('ws-live-obs-wt', '/demo-workspace/worktrees/case-live-obs-01', demoRepo, 'case-live-obs-01', 'run-live-obs-1', 'worktree', nowMs);
  const s7Case = makeCase(nowMs, {
    caseId: 'case-live-obs-01', template: 'review_loop', title: '长时运行实时活动与进行中工具轨迹',
    state: 'running', revision: 2, segment: 1, activeRunCount: 2, updatedAt: isoAt(nowMs, -3),
  });
  const s7RunAuthor = makeRun(nowMs, {
    runId: 'run-live-obs-1', caseId: s7Case.caseId, caseTemplate: 'review_loop', caseTitle: s7Case.title,
    workspaceId: s7WsWt.id, memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write',
    status: 'running', canStop: true, activityText: '正在执行 pnpm run typecheck 并核验轻重投影字段所有权隔离…',
    startedAt: isoAt(nowMs, -145), updatedAt: isoAt(nowMs, -2),
    preview: '长时任务进行中：已写入 run-merge.ts，正在跑全仓类型检查与回归单测',
    worktreeState: 'available', hasDiff: true, diffBytes: 3420, diffPath: '/demo-workspace/runs/run-live-obs-1/diff.patch',
    worktreeRetentionItem: { group: 'active', state: 'available', path: s7WsWt.checkoutRoot, verifiedWorktreePath: s7WsWt.checkoutRoot },
    result: {
      usageSummary: { source: 'acp_wire_partial', inputTokens: 14200, cachedReadTokens: 31800, outputTokens: 2150, steps: 4, cacheHitRate: 0.6913 },
      toolEvents: [
        { title: 'read_file packages/ui/src/state-merge.ts', status: 'completed' },
        { title: 'grep_search mergeBoardSnapshot packages/ui/src', status: 'completed' },
        { title: 'write_file packages/ui/src/run-merge.ts', status: 'completed' },
        { title: 'edit_file packages/ui/src/components/RunDetailView.tsx', status: 'completed' },
        { title: 'run_command pnpm run typecheck', status: 'running' },
        { title: 'run_command pnpm run test:portable', status: 'in_progress' },
      ],
    },
  });
  const s7RunAdvisor = makeRun(nowMs, {
    runId: 'run-live-obs-2', caseId: s7Case.caseId, caseTemplate: 'review_loop', caseTitle: s7Case.title,
    workspaceId: s7WsWt.id, memberId: 'advisor', adapter: 'hermes-acp', purpose: 'consult', access: 'read',
    status: 'running', canStop: true, activityText: '正在核查盲审遮罩字段清单与 stopEvidence 展示边界…',
    startedAt: isoAt(nowMs, -42), updatedAt: isoAt(nowMs, -4), preview: '并行只读顾问正在核验盲审边界',
    result: { toolEvents: [{ title: 'read_file docs/specs/case-protocol.md', status: 'completed' }, { title: 'read_file packages/ui/src/blind-visibility.ts', status: 'running' }] },
  });

  // 8. Windows 强杀降级 unknown/descendants_unverified 诊断展示 + 缺卷双席直出
  const s8WsKill = makeWs('ws-win-kill-01', '/demo-workspace/worktrees/case-win-kill-01', demoRepo, 'case-win-kill-01', 'run-win-kill-unknown', 'worktree', nowMs);
  const s8WsBlind = makeWs('ws-win-kill-blind', '/demo-workspace/worktrees/case-win-kill-blind', demoRepo, 'case-win-kill-blind', 'run-win-kill-blind', 'worktree', nowMs);
  const s8CaseKill = makeCase(nowMs, { caseId: 'case-win-kill-01', template: 'review_loop', title: 'Windows 强杀降级 unknown 诊断核查', state: 'waiting', reason: 'descendants_unverified', revision: 4, segment: 2, activeRunCount: 0, unresolvedRunIds: ['run-win-kill-unknown'], updatedAt: isoAt(nowMs, -25), exit: { class: 'fault', reason: 'descendants_unverified', segment: 2, revision: 4, activeRunCount: 0, unresolvedRunIds: ['run-win-kill-unknown'], suggestedActions: ['release', 'close'] } });
  const s8RunKill = makeRun(nowMs, {
    runId: 'run-win-kill-unknown', caseId: s8CaseKill.caseId, caseTemplate: 'review_loop', caseTitle: s8CaseKill.title,
    workspaceId: s8WsKill.id, segment: 2, memberId: 'author', adapter: 'hermes-acp', status: 'unknown', reason: 'descendants_unverified',
    canStop: false, releasedAt: null, activityText: '进程树强杀后保留占位，等待人工核实退出并 release',
    startedAt: isoAt(nowMs, -380), endedAt: isoAt(nowMs, -25), updatedAt: isoAt(nowMs, -25),
    preview: '原 blocked/interaction_unavailable 经 Windows 强杀降级为 unknown/descendants_unverified',
    binding: {
      config: { requested: { model: 'demo-model-pro', thought_level: 'high' }, observed: { model: 'demo-model-pro', thought_level: 'high' } },
      configDiagnostics: {
        mode: { requested: 'auto', observed: 'default', status: 'unsupported', allowedValues: ['default', 'accept-edits', 'plan'], allowedValuesTruncated: true, allowedValuesTotal: 36 },
        model: { requested: 'demo-model-pro', observed: 'demo-model-pro', status: 'confirmed', allowedValues: ['demo-model-pro', 'demo-model-flash', 'demo-model-lite'] },
      },
    },
    result: {
      warnings: ['descendants_unverified', 'permission_denial_limit_exceeded'],
      originalStatus: 'blocked', originalReason: 'interaction_unavailable',
      diagnosticMessage: 'Windows taskkill /T /F 返回退出码 0，但无法证明全部子进程已退出；已保留写锁与会话占位等待人工确认停稳后执行 release。原始阻断原因：权限交互不可用（未提供 reject_once）。',
      stopEvidence: { protocolStop: 'cancelled', forced: true, killExit: 0, exitSeen: true, closeSeen: false, residualRisk: 'descendants_unverified' },
      endTurnReceived: false,
    },
  });
  const s8CaseBlind = makeCase(nowMs, {
    caseId: 'case-win-kill-blind', template: 'review_loop', title: '盲审缺卷诊断直出（可补跑或显式公开）',
    state: 'waiting', reason: 'run_unknown', revision: 3, segment: 2, activeRunCount: 0,
    blindReviewPending: false, blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 802 },
    unresolvedRunIds: ['run-win-kill-blind'], updatedAt: isoAt(nowMs, -55),
    exit: { class: 'fault', reason: 'descendants_unverified', segment: 2, revision: 3, activeRunCount: 0, unresolvedRunIds: ['run-win-kill-blind'], suggestedActions: ['release', 'close'] },
  });
  const s8RunBlindOkReport = '### 席 A 评审报告（已交卷直出）\n\n- 核心停稳边界与释放路径校验通过。\n- 席 B 遭遇强杀降级，建议人工核实后补跑或显式公开。';
  const s8RunBlindOk = makeRun(nowMs, {
    runId: 'run-win-kill-blind-ok', caseId: s8CaseBlind.caseId, caseTemplate: 'review_loop', caseTitle: s8CaseBlind.title, workspaceId: s8WsBlind.id, segment: 2, triggerPostId: 802, memberId: 'reviewer-ok', adapter: 'codex-gpt', purpose: 'review', access: 'read', status: 'completed', ephemeral: true, canOpenScene: false,
    hasReport: true, reportBytes: Buffer.byteLength(s8RunBlindOkReport, 'utf8'), reportPath: '/demo-workspace/runs/run-win-kill-blind-ok/report.md', reportPreview: s8RunBlindOkReport, preview: '已交卷：核心停稳边界校验通过，等待缺卷席补跑或显式公开', startedAt: isoAt(nowMs, -220), endedAt: isoAt(nowMs, -95), updatedAt: isoAt(nowMs, -95),
  });
  const s8RunBlind = makeRun(nowMs, {
    runId: 'run-win-kill-blind', caseId: s8CaseBlind.caseId, caseTemplate: 'review_loop', caseTitle: s8CaseBlind.title,
    workspaceId: s8WsBlind.id, segment: 2, triggerPostId: 802, memberId: 'reviewer-blind', adapter: 'hermes-acp',
    purpose: 'review', access: 'read', status: 'unknown', reason: 'descendants_unverified',
    ephemeral: true, canStop: false, canOpenScene: false, releasedAt: null,
    activityText: '进程树强杀后等待人工核实退出并 release', startedAt: isoAt(nowMs, -210), endedAt: isoAt(nowMs, -55), updatedAt: isoAt(nowMs, -55),
    preview: '缺卷席位异常原因与工具轨迹直出，便于协调者补跑或显式公开',
    result: {
      originalStatus: 'blocked', originalReason: 'interaction_unavailable', diagnosticMessage: '权限交互不可用，强杀后保留占位等待人工确认停稳。',
      toolEvents: [{ title: 'read_file packages/ui/src/blind-visibility.ts', status: 'completed' }, { title: 'run_command pnpm run typecheck', status: 'failed' }],
      stopEvidence: { protocolStop: 'cancelled', forced: true, killExit: 0, exitSeen: true, closeSeen: false, residualRisk: 'descendants_unverified' },
    },
  });

  return [
    {
      id: 'live-activity', label: '7. 运行中实时活动与工具轨迹',
      hint: '点开 run-live-obs-1 查看概览区「当前活动」实时文案、部分用量摘要及 6 条含进行中状态的工具调用轨迹；也可观察母 Case 聚合视图。',
      instanceId: 'preview-inst-live-obs', conversationId: 'a01680b6-demo-01', hasConversationContext: true,
      activeRunCount: 2, activeCaseCount: 1, waitingCaseCount: 0, unresolvedUnknownCount: 0,
      workers: defaultWorkers, workersStatus: 'ok', workspaces: [s7WsWt],
      runPages: [[s7RunAuthor, s7RunAdvisor]], casePages: [[s7Case]],
      runDetails: { [s7RunAuthor.runId]: makeRunDetail(s7RunAuthor, 'running', s7WsWt), [s7RunAdvisor.runId]: makeRunDetail(s7RunAdvisor, 'running', s7WsWt) },
      caseDetails: {
        [s7Case.caseId]: makeCaseDetail(s7Case, {
          brief: '验证运行中长时任务的实时 activityText 展示、进行中 toolEvents 轨迹与 Case 多活跃子 Run 刷新感知。',
          members: [{ id: 'author', alias: '主实现席', role: 'author', adapter: 'agy-acp', access: 'write' }, { id: 'advisor', alias: '核查顾问', role: 'advisor', adapter: 'hermes-acp', access: 'read' }],
          posts: [makePost(nowMs, { id: 701, caseId: s7Case.caseId, kind: 'brief', toMembers: ['author', 'advisor'], payload: { text: '长时任务正在运行，请切换查看实时活动文案与进行中工具轨迹。' } })],
          runs: [toEmbeddedRun(s7RunAuthor), toEmbeddedRun(s7RunAdvisor)], workspaces: [s7WsWt], currentV: 1,
        }),
      },
      artifacts: { [s7RunAuthor.runId]: { diff: 'diff --git a/packages/ui/src/run-merge.ts b/packages/ui/src/run-merge.ts\n--- /dev/null\n+++ b/packages/ui/src/run-merge.ts\n@@ -0,0 +1,2 @@\n+// 轻重投影字段所有权隔离\n+export function mergeListRunIntoCachedDetail() {}\n' } },
      staleControlCases: [],
    },
    {
      id: 'windows-kill-diagnostics', label: '8. Windows 强杀 unknown 与缺卷直出',
      hint: '核查 failed_incomplete 进度条轻提示：run-win-kill-blind-ok 已完成报告与 run-win-kill-blind 原始状态/原因/诊断及工具轨迹同时直出，临时轮仍禁打开现场。',
      instanceId: 'preview-inst-win-kill', conversationId: 'a01680b6-demo-01', hasConversationContext: true,
      activeRunCount: 0, activeCaseCount: 0, waitingCaseCount: 2, unresolvedUnknownCount: 2,
      workers: defaultWorkers, workersStatus: 'ok', workspaces: [s8WsKill, s8WsBlind],
      runPages: [[s8RunKill, s8RunBlindOk, s8RunBlind]], casePages: [[s8CaseKill, s8CaseBlind]],
      runDetails: { [s8RunKill.runId]: makeRunDetail(s8RunKill, 'waiting', s8WsKill), [s8RunBlindOk.runId]: makeRunDetail(s8RunBlindOk, 'waiting', s8WsBlind), [s8RunBlind.runId]: makeRunDetail(s8RunBlind, 'waiting', s8WsBlind) },
      caseDetails: {
        [s8CaseKill.caseId]: makeCaseDetail(s8CaseKill, {
          brief: 'Windows taskkill /T /F 返回退出码 0 仍标记 descendants_unverified，保留原始阻断状态/原因与诊断说明等待人工 release。',
          members: [{ id: 'author', alias: '实现席', role: 'author', adapter: 'hermes-acp', access: 'write' }],
          posts: [
            makePost(nowMs, { id: 801, caseId: s8CaseKill.caseId, segment: 2, kind: 'control', fromMember: null, sourceRunId: s8RunKill.runId, payload: { text: '强杀降级为 unknown/descendants_unverified，禁止自动清除写锁占位。' } }),
            makePost(nowMs, { id: 8011, caseId: s8CaseKill.caseId, segment: 2, kind: 'reply', fromMember: 'author', sourceRunId: s8RunKill.runId, payload: { text: 'reply 动作解析失败示例（字符串 actionError + parsedAction.errorMessage）。', actionError: 'duplicate_action', parsedAction: { ok: false, implicit: false, errorCode: 'duplicate_action', errorReason: 'invalid_action', errorMessage: '检测到 2 个 ovsr-action 围栏块，仅允许末尾唯一 1 个。' } } }),
            makePost(nowMs, { id: 8012, caseId: s8CaseKill.caseId, segment: 2, kind: 'delivery', fromMember: 'author', sourceRunId: s8RunKill.runId, payload: { text: 'delivery 动作解析失败示例（无 actionError，仅 parsedAction 协议错误字段）。', parsedAction: { ok: false, implicit: false, errorCode: 'missing_outcome', errorReason: 'invalid_action', errorMessage: 'rework 阶段 complete 动作缺少必填 outcome 字段。' } } }),
          ],
          runs: [toEmbeddedRun(s8RunKill)], workspaces: [s8WsKill], currentV: 1,
        }),
        [s8CaseBlind.caseId]: makeCaseDetail(s8CaseBlind, {
          brief: '缺卷（failed_incomplete）轻提示：已完成席 A 报告与缺卷席 B 原始状态/原因/诊断及工具轨迹同时直出，便于补跑或显式公开。',
          members: [{ id: 'reviewer-ok', alias: '盲审席 A', role: 'reviewer', adapter: 'codex-gpt', access: 'read' }, { id: 'reviewer-blind', alias: '盲审席 B', role: 'reviewer', adapter: 'hermes-acp', access: 'read' }],
          posts: [makePost(nowMs, { id: 802, caseId: s8CaseBlind.caseId, segment: 2, kind: 'solicit', toMembers: ['reviewer-ok', 'reviewer-blind'], payload: { independentReview: true, text: '独立盲审征询（缺卷可补跑或显式公开）。' } }), makePost(nowMs, { id: 803, caseId: s8CaseBlind.caseId, segment: 2, kind: 'reply', fromMember: 'reviewer-ok', toMembers: ['host'], refPostId: 802, sourceRunId: s8RunBlindOk.runId, createdAt: isoAt(nowMs, -95), payload: { text: '席 A 报告直出：核心停稳边界校验通过。', parsedAction: { ok: true, action: { action: 'complete', outcome: 'approved' } } } })],
          runs: [toEmbeddedRun(s8RunBlindOk), toEmbeddedRun(s8RunBlind)], workspaces: [s8WsBlind], currentQ: 802,
        }),
      },
      artifacts: { [s8RunBlindOk.runId]: { report: s8RunBlindOkReport } }, staleControlCases: [],
    },
    buildSettleClarityPreviewScenario(nowMs, defaultWorkers),
  ];
}

function buildSettleClarityPreviewScenario(nowMs: number, defaultWorkers: readonly Readonly<Record<string, unknown>>[]): PreviewScenario {
  const demoRepo = 'git:/demo-workspace/overseer-demo/.git';
  const convId = 'd93f20c4-clarity-01';
  const wsClarity = makeWs('ws-clarity-01', '/demo-workspace/worktrees/case-clarity-01', demoRepo, 'case-clarity-running', 'run-clarity-running', 'worktree', nowMs);

  // 1) 异常阻断含服务端验证同态子因（零活跃无红停按钮、阻断于 HH:MM:SS、静态芯片 vs 详情实线按钮）
  const cBlocked = makeCase(nowMs, {
    caseId: 'case-clarity-blocked', template: 'single', title: '异常阻断含触发子因（零活跃无红停）',
    state: 'waiting', reason: 'run_blocked', revision: 3, segment: 1, activeRunCount: 0, conversationId: convId,
    updatedAt: isoAt(nowMs, -90),
    exit: { class: 'fault', reason: 'run_blocked', segment: 1, revision: 3, activeRunCount: 0, triggerRunId: 'run-clarity-blocked', triggerRunStatus: 'blocked', triggerRunReason: 'interaction_unavailable', suggestedActions: ['resume', 'close'] },
  });
  const rBlocked = makeRun(nowMs, {
    runId: 'run-clarity-blocked', caseId: cBlocked.caseId, caseTemplate: 'single', caseTitle: cBlocked.title,
    memberId: 'author', adapter: 'agy-acp', status: 'blocked', reason: 'interaction_unavailable', canStop: false,
    conversationId: convId, activityText: '已阻塞', preview: '权限请求被拒：需人工确认放行文件写入',
    startedAt: isoAt(nowMs, -180), endedAt: isoAt(nowMs, -90), updatedAt: isoAt(nowMs, -90),
  });

  // 2) 同泳道在途 running（排在静默 waiting/converged 之前，且已完成子 Run 优先展示 preview 而非「执行完成」）
  const cRunning = makeCase(nowMs, {
    caseId: 'case-clarity-running', template: 'review_loop', title: '同泳道在途协作（应排在静默收敛前）',
    state: 'running', revision: 2, segment: 2, activeRunCount: 1, conversationId: convId, updatedAt: isoAt(nowMs, -60),
  });
  const rRunning = makeRun(nowMs, {
    runId: 'run-clarity-running', caseId: cRunning.caseId, caseTemplate: 'review_loop', caseTitle: cRunning.title,
    segment: 2, memberId: 'author', adapter: 'agy-acp', status: 'running', canStop: true, conversationId: convId,
    activityText: '正在核验 K-04/K-05 停控门禁与中文原因单测…', startedAt: isoAt(nowMs, -55), updatedAt: isoAt(nowMs, -5),
  });
  const rDonePreview = makeRun(nowMs, {
    runId: 'run-clarity-done', caseId: cRunning.caseId, caseTemplate: 'review_loop', caseTitle: cRunning.title,
    segment: 1, memberId: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read', status: 'completed',
    reason: 'end_turn', canStop: false, ephemeral: true, canOpenScene: false, conversationId: convId,
    activityText: '执行完成', preview: '初轮评审已通过：确认未破坏 29 项公开导出与 CSS 守卫',
    startedAt: isoAt(nowMs, -240), endedAt: isoAt(nowMs, -150), updatedAt: isoAt(nowMs, -150),
  });

  // 3) 同泳道静默 waiting/converged（更新时间更晚，但按 4 档排序必须排在 running 之后，且零活跃无红停按钮）
  const cConverged = makeCase(nowMs, {
    caseId: 'case-clarity-converged', template: 'consult', title: '同泳道静默已收敛（排在在途运行后且无红停）',
    state: 'waiting', reason: 'consult_gathered', revision: 2, segment: 1, activeRunCount: 0, conversationId: convId,
    updatedAt: isoAt(nowMs, -12),
    exit: { class: 'converged', reason: 'consult_gathered', segment: 1, revision: 2, activeRunCount: 0, suggestedActions: ['close', 'resume'] },
  });

  // 4) 缺卷失败 Run 原因直出对照（无遮罩墙，直接呈现 failure reason 与 preview）
  const cBlind = makeCase(nowMs, {
    caseId: 'case-clarity-blind', template: 'review_loop', title: '盲审缺卷异常直出对照',
    state: 'waiting', reason: 'run_failed', revision: 2, segment: 1, activeRunCount: 0, conversationId: convId,
    blindReviewPending: false, blockingBlind: { blocked: false, state: 'failed_incomplete', solicitPostId: 902 },
    updatedAt: isoAt(nowMs, -110),
    exit: { class: 'fault', reason: 'run_failed', segment: 1, revision: 2, activeRunCount: 0, triggerRunId: 'run-clarity-blind', triggerRunStatus: 'failed', triggerRunReason: 'turn_timeout', suggestedActions: ['resume', 'close'] },
  });
  const rBlindOkReport = '### 席 A 评审报告（已交卷直出）\n\n- 4 档排序与零活跃禁停断言通过。\n- 缺卷席 B 因 `turn_timeout` 失败，可原地补跑或显式公开已交卷部分。';
  const rBlindOk = makeRun(nowMs, {
    runId: 'run-clarity-blind-ok', caseId: cBlind.caseId, caseTemplate: 'review_loop', caseTitle: cBlind.title, segment: 1, triggerPostId: 902, memberId: 'reviewer-ok', adapter: 'codex-gpt', purpose: 'review', access: 'read', status: 'completed', ephemeral: true, canOpenScene: false,
    hasReport: true, reportBytes: Buffer.byteLength(rBlindOkReport, 'utf8'), reportPath: '/demo-workspace/runs/run-clarity-blind-ok/report.md', reportPreview: rBlindOkReport, preview: '已交卷：4 档排序与零活跃禁停校验通过', conversationId: convId, startedAt: isoAt(nowMs, -210), endedAt: isoAt(nowMs, -135), updatedAt: isoAt(nowMs, -135),
  });
  const rBlind = makeRun(nowMs, {
    runId: 'run-clarity-blind', caseId: cBlind.caseId, caseTemplate: 'review_loop', caseTitle: cBlind.title,
    segment: 1, triggerPostId: 902, memberId: 'reviewer-blind', adapter: 'hermes-acp', purpose: 'review', access: 'read',
    status: 'failed', reason: 'turn_timeout', ephemeral: true, canOpenScene: false,
    activityText: '回合静默超时', preview: '缺卷席位超时失败，可原地补跑或显式公开已交卷部分',
    result: { originalReason: 'turn_timeout', diagnosticMessage: '超过回合静默阈值未返回终态回复，保留已完成席 A 报告直出。' },
    conversationId: convId, startedAt: isoAt(nowMs, -200), endedAt: isoAt(nowMs, -110), updatedAt: isoAt(nowMs, -110),
  });

  return {
    id: 'settle-clarity', label: '9. 结算清晰度、4 档排序与零活跃禁停',
    hint: '核验：阻断于 HH:MM:SS 与中文主因·子因、零活跃 waiting 无红停、running 排在静默 converged 前、已完成 Run 直出 preview、缺卷进度条轻提示及席 A 报告与席 B 失败子因同时直出。',
    instanceId: 'preview-inst-clarity', conversationId: convId, hasConversationContext: true,
    activeRunCount: 1, activeCaseCount: 1, waitingCaseCount: 3, unresolvedUnknownCount: 0,
    workers: defaultWorkers, workersStatus: 'ok', workspaces: [wsClarity],
    runPages: [[rRunning, rDonePreview, rBlocked, rBlindOk, rBlind]],
    casePages: [[cConverged, cRunning, cBlocked, cBlind]],
    runDetails: {
      [rBlocked.runId]: makeRunDetail(rBlocked, 'waiting', wsClarity), [rRunning.runId]: makeRunDetail(rRunning, 'running', wsClarity),
      [rDonePreview.runId]: makeRunDetail(rDonePreview, 'running', wsClarity), [rBlindOk.runId]: makeRunDetail(rBlindOk, 'waiting', wsClarity), [rBlind.runId]: makeRunDetail(rBlind, 'waiting', wsClarity),
    },
    caseDetails: {
      [cBlocked.caseId]: makeCaseDetail(cBlocked, {
        brief: '验证零活跃异常阻断 Case：顶栏与列表卡均不显示红停按钮，等待面板显示「子运行被阻断 · 需人工交互或权限未放行」与实线建议按钮。',
        members: [{ id: 'author', alias: '执行席', role: 'author', adapter: 'agy-acp', access: 'write' }],
        posts: [makePost(nowMs, { id: 901, caseId: cBlocked.caseId, kind: 'brief', toMembers: ['author'], payload: { text: '尝试写入工作区时遇到权限交互阻断。' } })],
        runs: [toEmbeddedRun(rBlocked)], workspaces: [wsClarity], currentV: 0,
      }),
      [cRunning.caseId]: makeCaseDetail(cRunning, {
        brief: '验证同泳道 4 档排序（fault/needs_ruling -> running -> 静默 converged）与已完成 Run 展示 preview。',
        members: [{ id: 'author', role: 'author', adapter: 'agy-acp', access: 'write' }, { id: 'reviewer', role: 'reviewer', adapter: 'codex-gpt', access: 'read' }],
        posts: [], runs: [toEmbeddedRun(rDonePreview), toEmbeddedRun(rRunning)], workspaces: [wsClarity], currentV: 1,
      }),
      [cConverged.caseId]: makeCaseDetail(cConverged, {
        brief: '静默已收敛协作：无红停按钮，且即便更新时间最新也排在在途 running 之后。',
        members: [{ id: 'advisor', role: 'advisor', adapter: 'agy-acp', access: 'read' }],
        posts: [], runs: [], workspaces: [], currentV: 1,
      }),
      [cBlind.caseId]: makeCaseDetail(cBlind, {
        brief: '缺卷直出对照：进度条轻提示「缺卷可补跑或显式公开」，同时直出席 A 已交卷报告与席 B 失败子因（turn_timeout）。',
        members: [{ id: 'reviewer-ok', alias: '盲审席 A', role: 'reviewer', adapter: 'codex-gpt', access: 'read' }, { id: 'reviewer-blind', alias: '盲审席 B', role: 'reviewer', adapter: 'hermes-acp', access: 'read' }],
        posts: [
          makePost(nowMs, { id: 902, caseId: cBlind.caseId, kind: 'solicit', toMembers: ['reviewer-ok', 'reviewer-blind'], payload: { independentReview: true, text: '独立盲审征询（缺卷可补跑或显式公开）' } }),
          makePost(nowMs, { id: 903, caseId: cBlind.caseId, kind: 'reply', fromMember: 'reviewer-ok', toMembers: ['host'], refPostId: 902, sourceRunId: rBlindOk.runId, createdAt: isoAt(nowMs, -135), payload: { text: '席 A 报告直出：4 档排序与零活跃禁停校验通过。', parsedAction: { ok: true, action: { action: 'complete', outcome: 'approved' } } } }),
        ],
        runs: [toEmbeddedRun(rBlindOk), toEmbeddedRun(rBlind)], workspaces: [], currentQ: 902,
      }),
    },
    artifacts: { [rBlindOk.runId]: { report: rBlindOkReport } }, staleControlCases: [],
  };
}
