// tests/integration/ui-react-board.test.ts — React 19 BoardApp / SafeMarkdown / DiffViewer 全量视图回归与真实挂载/交互/卸载闭环测试

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BOARD_EXIT_CLASS_META,
  SUGGESTED_ACTION_LABELS,
  type BoardCaseExitClass,
  type BoardRunDetailProjection,
} from '@ovsr/protocol/ui';
import {
  createBoardController,
  createInitialBoardState,
  type McpAppLike,
  type McpToolResultLike,
} from '@ovsr/ui';
import {
  createReactDomTestEnv,
  flushReactDom,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import {
  loadReactUiRenderers,
  makeCase,
  makeCaseDetail,
  makePost,
  makeRun,
  makeWs,
} from '../support/ui-react-test-helpers.ts';

test('React 19 视图回归 1：4 类 data-exit-class 徽章/等待面板标题与 6 项中文 suggestedActions 全量渲染', async () => {
  const ui = await loadReactUiRenderers();
  const state = createInitialBoardState();
  state.isWideLayout = true;
  const controller = createBoardController({ app: {}, state, onRender: () => {}, isDisposed: () => false });

  const classes: readonly BoardCaseExitClass[] = ['converged', 'needs_ruling', 'fault', 'interrupted'];
  const allActions = [
    ['release', 'resume:rework', 'resume:review'],
    ['resume:publish', 'resume', 'close'],
  ] as const;

  for (let i = 0; i < classes.length; i += 1) {
    const cls = classes[i]!;
    const c = makeCase({
      caseId: `case-exit-${cls}`,
      state: 'waiting',
      exit: { class: cls, reason: `reason_${cls}`, suggestedActions: [...allActions[i % 2]!] },
    });
    state.cases = [c];
    state.caseDetails.set(c.caseId, makeCaseDetail(c));
    state.selected = { kind: 'case', id: c.caseId };
    state.stateVersion += 1;

    const html = ui.renderBoardApp(controller);
    const meta = BOARD_EXIT_CLASS_META[cls];
    assert.ok(html.includes(`data-exit-class="${cls}"`));
    assert.ok(html.includes(meta.badge), `应渲染出点徽章 ${meta.badge}`);
    assert.ok(html.includes(meta.waitingPanelTitle), `应渲染等待面板标题 ${meta.waitingPanelTitle}`);
    for (const act of allActions[i % 2]!) {
      assert.ok(html.includes(`data-suggested-action="${act}"`));
      assert.ok(html.includes(SUGGESTED_ACTION_LABELS[act]));
    }
  }

  // 遗留 review_completed 无结构化 exit 保守回退 needs_ruling
  const legacy = makeCase({ caseId: 'case-legacy', state: 'waiting', reason: 'review_completed', exit: null });
  state.cases = [legacy];
  state.caseDetails.set(legacy.caseId, makeCaseDetail(legacy));
  state.selected = { kind: 'case', id: legacy.caseId };
  state.stateVersion += 1;
  const legacyHtml = ui.renderBoardApp(controller);
  assert.ok(legacyHtml.includes('data-exit-class="needs_ruling"'));
  assert.ok(legacyHtml.includes('待裁决'));
});

test('React 19 视图回归 2：盲审防泄全闭环、R2 不误伤已公开 R1、Run 详情零泄漏、SafeMarkdown 与 DiffViewer 渲染', async () => {
  const ui = await loadReactUiRenderers();
  const state = createInitialBoardState();
  state.isWideLayout = true;
  const controller = createBoardController({ app: {}, state, onRender: () => {}, isDisposed: () => false });

  // 2a. 缺 hidden 标记关联答卷 + 传递隐藏闭包（Q=10 -> ask=11 -> child Run -> reply=12）+ 最新可见 ask_human.question
  const transCase = makeCase({
    caseId: 'case-blind-trans',
    state: 'waiting',
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
    exit: { class: 'needs_ruling', reason: 'ask_human' },
  });
  const transDetail = makeCaseDetail(transCase, {
    posts: [
      makePost(5, transCase.caseId, 'reply', { action: { action: 'ask_human', question: 'VISIBLE_HUMAN_QUESTION' } }, { fromMember: 'author' }),
      makePost(10, transCase.caseId, 'question', { kind: 'solicit', independentReview: true }, { fromMember: 'host' }),
      makePost(11, transCase.caseId, 'question', { kind: 'ask', text: 'SECRET_ASK_11' }, { refPostId: 10, sourceRunId: 'run-rev-parent' }),
      makePost(
        12,
        transCase.caseId,
        'reply',
        { text: 'SECRET_CHILD_REPLY_12', parsedAction: { ok: true, action: { action: 'ask_human', question: 'SECRET_CHILD_QUESTION_12' } } },
        { refPostId: 11, sourceRunId: 'run-child-ask' },
      ),
    ],
    runs: [
      { runId: 'run-rev-parent', memberId: 'rev1', adapter: 'agy-acp', status: 'completed', triggerPostId: 10 },
      { runId: 'run-child-ask', memberId: 'advisor', adapter: 'agy-acp', status: 'completed', triggerPostId: 11 },
    ],
  });
  state.cases = [transCase];
  state.caseDetails.set(transCase.caseId, transDetail);
  state.selected = { kind: 'case', id: transCase.caseId };
  state.activeCaseTab = 'timeline';
  state.stateVersion += 1;

  const transTimelineHtml = ui.renderBoardApp(controller);
  assert.ok(transTimelineHtml.includes('VISIBLE_HUMAN_QUESTION'));
  assert.equal(transTimelineHtml.includes('SECRET_ASK_11'), false);
  assert.equal(transTimelineHtml.includes('SECRET_CHILD_REPLY_12'), false);
  assert.equal(transTimelineHtml.includes('SECRET_CHILD_QUESTION_12'), false);
  assert.match(transTimelineHtml, /data-post-id="11"[^>]*data-blind-hidden="true"/);
  assert.match(transTimelineHtml, /data-post-id="12"[^>]*data-blind-hidden="true"/);

  state.activeCaseTab = 'runs';
  state.stateVersion += 1;
  assert.match(ui.renderBoardApp(controller), /data-embedded-run-id="run-child-ask"[^>]*data-blind-hidden="true"/);

  // 续页不完整时抑制旧提问并展示 data-posts-incomplete="true"
  state.incompleteCaseDetailIds.add(transCase.caseId);
  state.stateVersion += 1;
  const incompleteHtml = ui.renderBoardApp(controller);
  assert.ok(incompleteHtml.includes('data-posts-incomplete="true"'));
  assert.equal(incompleteHtml.includes('data-ask-human-question="true"'), false);
  state.incompleteCaseDetailIds.clear();

  // 2b. R2 未公开盲审绝不误伤已 gather 公开的 R1 评审 Run 与答卷
  const r2Case = makeCase({
    caseId: 'case-r2',
    state: 'waiting',
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 20 },
    exit: { class: 'needs_ruling', reason: 'ask_human' },
  });
  const r2Detail = makeCaseDetail(r2Case, {
    posts: [
      makePost(10, r2Case.caseId, 'question', { independentReview: true, question: 'R1' }, { fromMember: 'host' }),
      makePost(11, r2Case.caseId, 'reply', { summary: 'R1_PUBLIC_SUMMARY', parsedAction: { ok: true, action: { action: 'ask_human', question: 'R1_VISIBLE_Q' } } }, { refPostId: 10, sourceRunId: 'run-r1-pub' }),
      makePost(12, r2Case.caseId, 'gather', { kind: 'review_gather' }, { refPostId: 10, fromMember: 'host' }),
      makePost(20, r2Case.caseId, 'question', { independentReview: true, question: 'R2' }, { fromMember: 'host' }),
      makePost(21, r2Case.caseId, 'delivery', { summary: 'SECRET_R2_DELIVERY' }, { sourceRunId: 'run-r2-blind' }),
    ],
    runs: [
      { runId: 'run-r1-pub', memberId: 'rev1', adapter: 'agy-acp', purpose: 'review', triggerPostId: 10, status: 'completed' },
      { runId: 'run-r2-blind', memberId: 'rev1', adapter: 'agy-acp', purpose: 'review', triggerPostId: 20, status: 'completed' },
    ],
  });
  state.cases = [r2Case];
  state.caseDetails.set(r2Case.caseId, r2Detail);
  state.selected = { kind: 'case', id: r2Case.caseId };
  state.activeCaseTab = 'timeline';
  state.stateVersion += 1;

  const r2TimelineHtml = ui.renderBoardApp(controller);
  assert.ok(r2TimelineHtml.includes('R1_VISIBLE_Q'));
  assert.ok(r2TimelineHtml.includes('R1_PUBLIC_SUMMARY'));
  assert.equal(r2TimelineHtml.includes('SECRET_R2_DELIVERY'), false);

  state.activeCaseTab = 'runs';
  state.stateVersion += 1;
  const r2RunsHtml = ui.renderBoardApp(controller);
  assert.match(r2RunsHtml, /data-embedded-run-id="run-r1-pub"[^>]*data-blind-hidden="false"/);
  assert.match(r2RunsHtml, /data-embedded-run-id="run-r2-blind"[^>]*data-blind-hidden="true"/);

  // 2c. Run 详情：公开 Run 渲染 warnings/toolEvents/evidence/fileView；盲审隐藏 Run 全出口严格零渲染
  const visibleRun: BoardRunDetailProjection = {
    ...makeRun({
      runId: 'run-vis',
      caseId: 'case-plain',
      execution: { warnings: ['exec_warn_dup', 'exec_warn_only'] },
      result: {
        warnings: ['result_warn_1', 'exec_warn_dup'],
        toolEvents: [{ title: 'read_file', status: 'ok' }],
        evidence: [{ kind: 'after', label: 'screenshot-after.png' }],
      },
    }),
    projectRoot: '/demo/repo',
    caseState: 'closed',
    workspace: null,
  };
  const blindRun: BoardRunDetailProjection = {
    ...visibleRun,
    id: 'run-blind',
    runId: 'run-blind',
    hidden: true,
    blindPending: true,
  };
  state.runs = [visibleRun, blindRun];
  state.runDetails.set(visibleRun.runId, visibleRun);
  state.runDetails.set(blindRun.runId, blindRun);
  state.selected = { kind: 'run', id: visibleRun.runId };
  state.activeRunTab = 'overview';
  state.stateVersion += 1;

  const visRunHtml = ui.renderBoardApp(controller);
  assert.ok(visRunHtml.includes('data-section="warnings"') && visRunHtml.includes('告警（3）'));
  assert.ok(visRunHtml.includes('data-section="tool-events"') && visRunHtml.includes('read_file [ok]'));
  assert.ok(visRunHtml.includes('data-section="evidence"') && visRunHtml.includes('after: screenshot-after.png'));
  assert.ok(visRunHtml.includes('data-action="detail-open-scene"'));

  // 公开 Run 切换 report / diff Tab 时必须真实渲染 fileView 按钮（确保盲审断言非空验证）
  state.activeRunTab = 'report';
  state.stateVersion += 1;
  assert.ok(ui.renderBoardApp(controller).includes('data-action="open-file-report"'));
  state.activeRunTab = 'diff';
  state.stateVersion += 1;
  assert.ok(ui.renderBoardApp(controller).includes('data-action="open-file-diff"'));

  state.selected = { kind: 'run', id: blindRun.runId };
  for (const runTab of ['overview', 'report', 'diff'] as const) {
    state.activeRunTab = runTab;
    state.stateVersion += 1;
    const blindRunHtml = ui.renderBoardApp(controller);
    assert.ok(blindRunHtml.includes('data-blind-masked="true"'));
    for (const forbidden of [
      'data-section="warnings"',
      'data-section="tool-events"',
      'data-section="evidence"',
      'data-action="open-file-report"',
      'data-action="open-file-diff"',
      'data-action="detail-open-scene"',
    ]) {
      assert.equal(blindRunHtml.includes(forbidden), false, `盲审隐藏 Run(${runTab}) 严禁渲染 ${forbidden}`);
    }
  }

  // 2d. SafeMarkdown 与 DiffViewer 直接 JSX 渲染断言
  const mdHtml = ui.renderSafeMarkdown(
    '# 标题\n\n[ok](https://example.com) [bad](javascript:alert(1))\n\n- [x] done <script>alert(1)</script>\n\n| A | B |\n| :--- | ---: |\n| 1 | 2 |',
  );
  assert.ok(mdHtml.includes('href="https://example.com"'));
  assert.equal(mdHtml.includes('javascript:'), false);
  assert.equal(mdHtml.includes('<script>'), false);
  assert.ok(mdHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(mdHtml.includes('ov-md-table') && mdHtml.includes('ov-md-task-box'));
  assert.ok(ui.renderSafeMarkdown('x'.repeat(40), { maxChars: 10 }).includes('data-md-fallback="char_limit"'));

  const diffHtml = ui.renderDiffViewer({
    run: visibleRun,
    content: 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n',
    hasMore: false,
    sliceLoaded: true,
    loading: false,
    totalBytes: 80,
    loadedBytes: 80,
  });
  assert.ok(diffHtml.includes('ov-diff-index') && diffHtml.includes('ov-diff-line is-add'));
  assert.ok(diffHtml.includes('ov-diff-line is-del') && diffHtml.includes('ov-diff-line is-hunk'));
});

test('React 19 视图回归 3：.ov-case-occupancy 独立红框（无自动清除按钮）且排除活跃正常写锁与跨 Case 写锁', async () => {
  const ui = await loadReactUiRenderers();
  const state = createInitialBoardState();
  state.isWideLayout = true;
  const controller = createBoardController({ app: {}, state, onRender: () => {}, isDisposed: () => false });

  // 3a. 存在未释放 unknown + 额外 unresolved + 遗留 writerRunId -> 展示红框且零 button
  const occCase = makeCase({
    caseId: 'case-occ',
    state: 'waiting',
    unresolvedRunIds: ['run-unk-1', 'run-extra-2'],
    exit: { class: 'fault', reason: 'handle_lost', suggestedActions: ['release', 'close'] },
  });
  state.cases = [occCase];
  state.caseDetails.set(
    occCase.caseId,
    makeCaseDetail(occCase, {
      runs: [{ runId: 'run-unk-1', memberId: 'author', adapter: 'agy-acp', status: 'unknown', releasedAt: null }],
      workspaces: [makeWs('ws-legacy', 'case-occ', 'run-writer-legacy')],
    }),
  );
  state.selected = { kind: 'case', id: occCase.caseId };
  state.stateVersion += 1;

  const occHtml = ui.renderBoardApp(controller);
  const occSection = /<section[^>]*data-occupancy-section="true"[^>]*>([\s\S]*?)<\/section>/.exec(occHtml);
  assert.ok(occSection, '必须渲染独立占位红框 .ov-case-occupancy');
  assert.ok(occSection[1]!.includes('run-unk-1') && occSection[1]!.includes('run-extra-2'));
  assert.ok(occSection[1]!.includes('run-writer-legacy') && occSection[1]!.includes('release'));
  assert.equal(occSection[1]!.includes('<button'), false, '占位红框严禁自动清除按钮');

  // 3b. 活跃 running 的正常写锁绝不误报
  const liveCase = makeCase({ caseId: 'case-live-write', state: 'running', activeRunCount: 1 });
  state.cases = [liveCase];
  state.caseDetails.set(
    liveCase.caseId,
    makeCaseDetail(liveCase, {
      runs: [{ runId: 'run-live-writer', memberId: 'author', adapter: 'agy-acp', status: 'running', releasedAt: null }],
      workspaces: [makeWs('ws-live', 'case-live-write', 'run-live-writer')],
    }),
  );
  state.selected = { kind: 'case', id: liveCase.caseId };
  state.stateVersion += 1;
  assert.equal(ui.renderBoardApp(controller).includes('data-occupancy-section="true"'), false);

  // 3c. 跨 Case 共享工作区其他 Case 的写锁绝不在当前只读 Case 误报
  const crossCase = makeCase({ caseId: 'case-B-readonly', state: 'waiting', unresolvedRunIds: [] });
  state.cases = [crossCase];
  state.caseDetails.set(
    crossCase.caseId,
    makeCaseDetail(crossCase, {
      runs: [{ runId: 'run-B-read', memberId: 'advisor', adapter: 'agy-acp', status: 'completed', releasedAt: '2026-12-25T00:01:00.000Z' }],
      workspaces: [makeWs('ws-shared', 'case-A-writer', 'run-A-writing', '/shared/repo')],
    }),
  );
  state.selected = { kind: 'case', id: crossCase.caseId };
  state.stateVersion += 1;
  assert.equal(ui.renderBoardApp(controller).includes('data-occupancy-section="true"'), false);
});

test('React 19 视图回归 4：Run 详情 requested/observed 模型与 thought_level 严格分离 + 6 键 stopEvidence 全量渲染', async () => {
  const ui = await loadReactUiRenderers();
  const state = createInitialBoardState();
  state.isWideLayout = true;
  const controller = createBoardController({ app: {}, state, onRender: () => {}, isDisposed: () => false });

  const reqOnlyRun: BoardRunDetailProjection = {
    ...makeRun({
      runId: 'run-req-only',
      input: { workerId: 'agy-expert', thought_level: 'high' },
      execution: { model: 'gemini-3-pro' },
      binding: {},
      result: {
        endTurnReceived: false,
        stopEvidence: {
          protocolStop: 'sent',
          forced: true,
          killExit: 0,
          exitSeen: true,
          closeSeen: false,
          residualRisk: 'close_not_seen',
        },
      },
    }),
    projectRoot: '/demo/repo',
    caseState: 'waiting',
    workspace: null,
  };
  state.runs = [reqOnlyRun];
  state.runDetails.set(reqOnlyRun.runId, reqOnlyRun);
  state.selected = { kind: 'run', id: reqOnlyRun.runId };
  state.activeRunTab = 'overview';
  state.stateVersion += 1;

  const html1 = ui.renderBoardApp(controller);
  assert.ok(html1.includes('gemini-3-pro (high)'));
  assert.match(html1, /模型（Observed）<\/dt><dd[^>]*>—<\/dd>/, '缺 observed 时严禁以 requested 冒充');
  assert.ok(html1.includes('data-section="stop-evidence"'));
  for (const key of ['protocolStop', 'forced', 'killExit', 'exitSeen', 'closeSeen', 'residualRisk', 'endTurnReceived']) {
    assert.ok(html1.includes(key), `stopEvidence 必须渲染规范键 ${key}`);
  }
  assert.ok(html1.includes('close_not_seen'));

  const obsRun: BoardRunDetailProjection = {
    ...makeRun({
      runId: 'run-obs-both',
      execution: { model: 'req-slot', observed: { model: 'actual-served-model', thought_level: 'medium' } },
      binding: { config: { requested: { model: 'req-acp', thought_level: 'high' }, observed: { model: 'obs-acp', thought_level: 'low' } } },
    }),
    projectRoot: '/demo/repo',
    caseState: 'closed',
    workspace: null,
  };
  state.runs = [obsRun];
  state.runDetails.set(obsRun.runId, obsRun);
  state.selected = { kind: 'run', id: obsRun.runId };
  state.stateVersion += 1;
  const html2 = ui.renderBoardApp(controller);
  assert.ok(html2.includes('req-acp (high)') && html2.includes('actual-served-model (medium)'));
});

test('React 19 视图回归 5：窄栏 <920px Drill-down 粘性返回栏（防失明徽章、返回所属协作、加载/失败态）与宽屏双栏', async () => {
  const ui = await loadReactUiRenderers();
  const state = createInitialBoardState();
  state.isWideLayout = false;
  state.waitingCaseCount = 2;
  state.unresolvedUnknownCount = 1;
  const c1 = makeCase({ caseId: 'case-drill-1', state: 'waiting' });
  const r1 = makeRun({ runId: 'run-drill-1', caseId: 'case-drill-1' });
  state.cases = [c1];
  state.runs = [r1];
  state.caseDetails.set(c1.caseId, makeCaseDetail(c1));
  state.runDetails.set(r1.runId, { ...r1, projectRoot: '/demo', caseState: 'waiting', workspace: null });
  const controller = createBoardController({ app: {}, state, onRender: () => {}, isDisposed: () => false });

  await controller.selectCase('case-drill-1');
  controller.setCaseTab('runs');
  const narrowCaseHtml = ui.renderBoardApp(controller);
  assert.ok(narrowCaseHtml.includes('data-layout="narrow"') && narrowCaseHtml.includes('data-narrow-view="detail"'));
  assert.ok(narrowCaseHtml.includes('data-drill-bar="case"') && narrowCaseHtml.includes('← 返回列表'));
  assert.ok(narrowCaseHtml.includes('待决 2') && narrowCaseHtml.includes('⚠ 占位 1'));

  await controller.selectRun('run-drill-1', { fromCaseId: 'case-drill-1' });
  const narrowRunHtml = ui.renderBoardApp(controller);
  assert.ok(narrowRunHtml.includes('data-drill-bar="run"') && narrowRunHtml.includes('← 返回所属协作'));

  controller.goBackNarrow();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(controller.getSnapshot().selected?.kind, 'case');
  assert.equal(controller.getSnapshot().activeCaseTab, 'runs');

  // 未加载详情（加载中/失败态）均保留粘性返回栏与重试加载按钮
  state.selected = { kind: 'run', id: 'run-not-loaded' };
  state.narrowDetailOpen = true;
  state.detailError = null;
  state.stateVersion += 1;
  const loadingHtml = ui.renderBoardApp(controller);
  assert.ok(loadingHtml.includes('data-drill-bar="run"') && loadingHtml.includes('运行详情加载中'));

  state.detailError = 'NOT_FOUND';
  state.stateVersion += 1;
  const failHtml = ui.renderBoardApp(controller);
  assert.ok(failHtml.includes('data-drill-bar="run"') && failHtml.includes('重试加载'));

  // 宽屏 >=920px 自动切双栏主从，隐藏窄栏返回条
  controller.syncHostState({ isWideLayout: true });
  const wideHtml = ui.renderBoardApp(controller);
  assert.ok(wideHtml.includes('data-layout="wide"'));
  assert.equal(wideHtml.includes('data-drill-bar='), false);
});

test('React 19 视图回归 6：mountReactBoard 真实挂载、useSyncExternalStore 订阅驱动更新、分页/报告切片/Diff 快速跳转交互与 root.unmount()', async () => {
  const env = createReactDomTestEnv(780);
  const realDateNow = Date.now;
  let mockNow = Date.parse('2026-12-25T10:00:10.000Z');
  Date.now = () => mockNow;
  const startedAt = '2026-12-25T10:00:00.000Z';
  const twoFileDiff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,1 +1,1 @@',
    '-oldA',
    '+newA',
    'diff --git a/src/b.ts b/src/b.ts',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -1,1 +1,1 @@',
    '-oldB',
    '+newB',
  ].join('\n');

  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const run1 = makeRun({
    runId: 'run-live-sub',
    caseId: 'case-page-1',
    status: 'running',
    startedAt,
    endedAt: null,
    canStop: true,
    reportBytes: 11,
    diffBytes: twoFileDiff.length,
  });
  const run2 = makeRun({ runId: 'run-page-2', caseId: 'case-page-1', status: 'completed' });
  const case1 = makeCase({ caseId: 'case-page-1', state: 'running', activeRunCount: 1 });
  const case2 = makeCase({ caseId: 'case-page-2', state: 'closed' });

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'light' };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      toolCalls.push({ name, args });
      if (name === 'overseer_board_list') {
        if (args['cursor'] === 'cur-run-1') {
          return {
            structuredContent: {
              ok: true,
              data: { instanceId: 'sc-sub', runs: [run2], cases: [], nextCursor: null, casesNextCursor: null },
            },
          };
        }
        if (args['casesCursor'] === 'cur-case-1') {
          return {
            structuredContent: {
              ok: true,
              data: { instanceId: 'sc-sub', runs: [], cases: [case2], nextCursor: null, casesNextCursor: null },
            },
          };
        }
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-sub',
              runs: [run1],
              cases: [case1],
              nextCursor: 'cur-run-1',
              casesNextCursor: 'cur-case-1',
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        if (args['artifactKind'] === 'report') {
          const offset = Number(args['offset'] ?? 0);
          return {
            structuredContent: {
              ok: true,
              data:
                offset === 0
                  ? { runId: 'run-live-sub', kind: 'report', offset: 0, nextOffset: 6, content: 'PART1_', hasMore: true, totalBytes: 11 }
                  : { runId: 'run-live-sub', kind: 'report', offset: 6, nextOffset: 11, content: 'PART2', hasMore: false, totalBytes: 11 },
            },
          };
        }
        if (args['artifactKind'] === 'diff') {
          return {
            structuredContent: {
              ok: true,
              data: {
                runId: 'run-live-sub',
                kind: 'diff',
                offset: 0,
                nextOffset: twoFileDiff.length,
                content: twoFileDiff,
                hasMore: false,
                totalBytes: twoFileDiff.length,
              },
            },
          };
        }
        return {
          structuredContent: {
            ok: true,
            data: { ...run1, projectRoot: '/demo/repo', caseState: 'running', workspace: null },
          },
        };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });
    await flushReactDom();

    // 1. 真实 createRoot 挂载后应自动由 useSyncExternalStore 渲染窄栏与 10s 耗时
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-renderer="react19"]')) && env.root.collectText().includes('10s'),
      'mountReactBoard 初始渲染 10s',
    );
    const boardNode = env.root.querySelector('[data-renderer="react19"]');
    assert.ok(boardNode, 'mountReactBoard 必须真实挂载 data-renderer="react19" 根节点');
    assert.equal(boardNode.getAttribute('data-layout'), 'narrow');

    // 2. 1s 定时器驱动 liveClock -> React useSyncExternalStore 自动更新为 11s
    mockNow += 1_000;
    env.win.fireIntervals(1_000);
    await waitForDomCondition(() => env.root.collectText().includes('11s'), 'liveClock 1s tick 更新 11s');

    // 3. 窗口 resize -> controller.syncHostState -> React useSyncExternalStore 自动切换宽屏布局
    env.root.clientWidth = 1120;
    env.win.dispatchResize(1120);
    await waitForDomCondition(
      () => env.root.querySelector('[data-renderer="react19"]')?.getAttribute('data-layout') === 'wide',
      'resize 切换宽屏',
    );

    // 4. 真实点击双游标分页按钮「加载更多运行」与「加载更多协作」
    const moreRunsBtn = env.root.querySelector('button[data-action="load-more-runs"]');
    const moreCasesBtn = env.root.querySelector('button[data-action="load-more-cases"]');
    assert.ok(moreRunsBtn && !moreRunsBtn.disabled, '存在 nextCursor 时必须渲染可用「加载更多运行」按钮');
    assert.ok(moreCasesBtn && !moreCasesBtn.disabled, '存在 casesNextCursor 时必须渲染可用「加载更多协作」按钮');
    moreRunsBtn.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('button[data-action="toggle-case-runs"][data-case-id="case-page-1"]')),
      '分页加载 run-page-2 并聚合至 case-page-1 历史折叠条',
    );
    env.root.querySelector('button[data-action="toggle-case-runs"][data-case-id="case-page-1"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('[data-run-id="run-page-2"]')), '展开折叠条渲染 run-page-2');
    assert.ok(toolCalls.some((c) => c.name === 'overseer_board_list' && c.args['cursor'] === 'cur-run-1'));

    moreCasesBtn.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('[data-case-id="case-page-2"]')), '分页加载 case-page-2');
    assert.ok(toolCalls.some((c) => c.name === 'overseer_board_list' && c.args['casesCursor'] === 'cur-case-1'));

    // 5. 真实点击 Run 卡片 -> 报告 Tab -> 连续加载两段 32 KiB 切片并验证渲染展示 PART1_PART2
    const runCard = env.root.querySelector('article[data-run-id="run-live-sub"]');
    assert.ok(runCard);
    runCard.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('[data-detail-run-id="run-live-sub"]')), '选中 run-live-sub');
    const reportTab = env.root.querySelector('button[data-run-tab="report"]');
    assert.ok(reportTab);
    reportTab.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('button[data-action="load-report"]')), '切换报告 Tab');
    env.root.querySelector('button[data-action="load-report"]')!.click();
    await waitForDomCondition(() => env.root.collectText().includes('PART1_'), '首段报告切片 PART1_');
    env.root.querySelector('button[data-action="load-report"]')!.click();
    await waitForDomCondition(() => env.root.collectText().includes('PART1_PART2'), '完整拼接报告 PART1_PART2');

    // 6. 切换变更 Diff Tab -> 折叠 src/b.ts -> 点击 Diff 文件索引按钮验证自动展开并调用 scrollIntoView 快速跳转
    const diffTab = env.root.querySelector('button[data-run-tab="diff"]');
    assert.ok(diffTab);
    diffTab.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('button[data-action="load-diff"]')), '切换 Diff Tab');
    env.root.querySelector('button[data-action="load-diff"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('[data-diff-file="src/b.ts"]')), '渲染 src/b.ts Diff');

    const fileBCard = env.root.querySelector('[data-diff-file="src/b.ts"]')!;
    const fileBHead = fileBCard.querySelector('.ov-diff-file-head')!;
    fileBHead.click();
    await waitForDomCondition(() => fileBHead.getAttribute('aria-expanded') === 'false', '折叠 src/b.ts');

    const indexJumpB = env.root.querySelector('button[data-diff-index-target="src/b.ts"]');
    assert.ok(indexJumpB, 'Diff 索引区必须渲染 src/b.ts 跳转按钮');
    indexJumpB.click();
    await waitForDomCondition(
      () => fileBHead.getAttribute('aria-expanded') === 'true' && fileBCard.scrollIntoViewCalls.length >= 1,
      '点击 Diff 索引展开并 scrollIntoView',
    );

    // 7. cleanup() 必须真实调用 reactRoot.unmount() 清空 DOM 且停止一切定时器/事件订阅推送
    const listCallsBeforeUnmount = toolCalls.filter((c) => c.name === 'overseer_board_list').length;
    cleanup();
    cleanup = undefined;
    await waitForDomCondition(() => env.root.childNodes.length === 0, 'root.unmount 清空 DOM');
    mockNow += 5_000;
    env.win.fireIntervals(1_000);
    env.win.fireIntervals(3_000);
    env.win.dispatchResize(600);
    await flushReactDom();
    assert.equal(env.root.childNodes.length, 0, '卸载后任何定时器/resize 严禁重新渲染');
    assert.equal(
      toolCalls.filter((c) => c.name === 'overseer_board_list').length,
      listCallsBeforeUnmount,
      '卸载后严禁继续触发轮询 RPC',
    );
  } finally {
    cleanup?.();
    Date.now = realDateNow;
    env.restoreGlobals();
  }
});
