// tests/unit/ui/board-render.test.mjs — 实况看板渲染、盲审屏蔽、双栏迁移与 Markdown 跨平台单测。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mountBoard } from '../../../src/ui/board.mjs';
import { renderMarkdownDocument, renderPreviewMarkdown } from '../../../src/ui/markdown.mjs';
import {
  CASE_STATUS_META,
  CASE_TEMPLATE_META,
  WARNING_LABELS,
  collectWarnings,
  createSummaryTimeSlot,
  formatDurationReadable,
  formatFullTimestamp,
  formatSummaryTime,
  formatTimestampSmart,
  resolveRunModelAndEffort,
  resolveRunRoleLabel,
} from '../../../src/ui/primitives.mjs';
import { applySnapshotToState, createBoardState, snapshotSignature } from '../../../src/ui/state-store.mjs';
import { makeFakeDom, makeResizableWin } from '../../support/fakes/dom.mjs';
import {
  errRes,
  findCaseCard,
  findRunCard,
  findTrigger,
  makeCase,
  makeCaseDetail,
  makeRun,
  makeServerToolsApp,
  makeSnapshot,
  nodeText,
  ok,
  tick,
} from './_board-fixture.mjs';

test('1. 入口导出契约：board.mjs 与 markdown.mjs 公开符号精确匹配', async () => {
  const boardMod = await import('../../../src/ui/board.mjs');
  const mdMod = await import('../../../src/ui/markdown.mjs');

  assert.deepEqual(
    Object.keys(boardMod).sort(),
    ['applyHostThemeAndStyles', 'canUseAuxPane', 'mountBoard', 'toFileUri'],
  );
  assert.deepEqual(
    Object.keys(mdMod).sort(),
    ['renderMarkdownDocument', 'renderPreviewMarkdown'],
  );
});

test('2. 委托三态四模板、额度、current_v/current_q、waiting 暂停原因与下一步、遗留未核实占用与操作契约', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const cWaiting = makeCase({
    caseId: 'case-wait-1',
    template: 'review_loop',
    state: 'waiting',
    reason: 'ask_human',
    revision: 4,
    segment: 2,
    remainingRuns: 1,
    currentV: 15,
    currentQ: 16,
  });
  const detailWaiting = makeCaseDetail(cWaiting, {
    workspaces: [
      { id: 'ws-stale', kind: 'worktree', checkoutRoot: 'C:\\wt\\stale', baseCommit: '112233445566', ownerCaseId: 'case-wait-1', writerRunId: 'run-lost-1' },
    ],
    runs: [
      { runId: 'run-lost-1', status: 'unknown', reason: 'handle_lost', memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', releasedAt: null, updatedAt: 1700000004000 },
    ],
    posts: [
      { id: 15, segment: 1, kind: 'delivery', fromMember: 'author', toMembers: [], payload: { summary: '完成初稿 V1' }, createdAt: 1700000002000 },
      { id: 16, segment: 2, kind: 'control', payload: { action: 'pause' }, createdAt: 1700000004000 },
      { id: 17, segment: 2, kind: 'reply', fromMember: 'reviewer', payload: { action: { action: 'ask_human', question: '是否确认继续执行后端动作？' } }, createdAt: 1700000005000 },
    ],
  });

  const cSalonDone = makeCase({
    caseId: 'case-salon-done',
    template: 'salon',
    title: '规则瘦身研讨',
    state: 'waiting',
    reason: 'salon_completed',
    revision: 2,
    segment: 1,
    remainingRuns: 2,
    activeRunCount: 0,
    exit: {
      class: 'converged',
      reason: 'salon_completed',
      anchor: { stage: 'salon_turn' },
      suggestedActions: ['close'],
    },
  });
  const detailSalonDone = makeCaseDetail(cSalonDone, { runs: [], posts: [] });
  const cDraining = makeCase({
    caseId: 'case-draining-1',
    template: 'review_loop',
    title: '收尾中委托',
    state: 'waiting',
    reason: 'stopped',
    revision: 4,
    segment: 2,
    remainingRuns: 1,
    activeRunCount: 1,
  });
  const detailDraining = makeCaseDetail(cDraining, {
    runs: [{ runId: 'run-stopping-1', status: 'stopping', memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', updatedAt: 1700000004000 }],
    posts: [],
  });

  const snapshot = makeSnapshot([], [cWaiting, cSalonDone, cDraining]);
  let stopCall = null;
  let sceneCall = null;
  const { app, toolCalls } = makeServerToolsApp({
    snapshot,
    detailByCase: {
      'case-wait-1': detailWaiting,
      'case-salon-done': detailSalonDone,
      'case-draining-1': detailDraining,
    },
    extra: {
      onStop: (req) => {
        stopCall = req.arguments;
        return errRes('STALE_CONTROL', 'revision expired');
      },
      onOpenScene: (req) => {
        sceneCall = req.arguments;
        return ok({ caseId: 'case-wait-1', scene: { kind: 'worktree', opened: true, label: 'C:\\wt\\stale', copyId: 'C:\\wt\\stale' } });
      },
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  const headerText = nodeText(root.findAll((n) => n.tagName === 'HEADER')[0]);
  assert.ok(headerText.includes('3 项待决策'), `顶栏应显示待决策计数，实际：${headerText}`);

  const caseCard = findCaseCard(root, 'case-wait-1');
  assert.ok(caseCard);
  const summaryText = nodeText(caseCard);
  assert.ok(summaryText.includes('待决策'));
  assert.ok(summaryText.includes('返工盲审'));
  assert.ok(summaryText.includes('额度 1'));
  assert.ok(summaryText.includes('r4 · s2'));
  assert.ok(summaryText.includes('V:#15'));
  assert.ok(summaryText.includes('Q:#16'));
  assert.equal(caseCard.findAll((n) => n.getAttribute('data-live-start') !== null).length, 0, 'waiting 绝不挂 live-start');
  assert.equal(caseCard.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 0, '无活跃 Run 的 waiting 卡片不应显示空转停止按钮');

  // 研讨自然收敛卡片：中文原因、时间标「收敛」、无「暂停原因」与无停止按钮
  const salonCard = findCaseCard(root, 'case-salon-done');
  assert.ok(salonCard);
  const salonSummary = nodeText(salonCard);
  assert.ok(salonSummary.includes('研讨已收敛，待确认结案'));
  assert.ok(salonSummary.includes('收敛'));
  assert.equal(salonSummary.includes('暂停原因'), false, '自然收敛不应硬拼暂停原因');
  assert.equal(salonSummary.includes('salon_completed'), false, '不应裸露英文枚举码');
  assert.equal(salonCard.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 0, '已收敛沙龙不应显示停止按钮');
  findTrigger(salonCard).click();
  await tick();
  const salonPanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-salon-done')[0];
  assert.ok(nodeText(salonPanel).includes('阶段已收敛，等待主对话决策'));
  assert.ok(nodeText(salonPanel).includes('通知协调者'));
  assert.equal(salonPanel.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 0);

  // 展开委托详情（调用 overseer_board_detail({ caseId })）
  findTrigger(caseCard).click();
  await tick();

  const detailReq = toolCalls.find((c) => c.name === 'overseer_board_detail' && c.arguments?.caseId === 'case-wait-1');
  assert.deepEqual(detailReq.arguments, { caseId: 'case-wait-1' });

  const panel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-wait-1')[0];
  assert.ok(panel);
  const panelText = nodeText(panel);
  assert.ok(panelText.includes('current_v: #15 ｜ current_q: #16'));
  assert.ok(panelText.includes('暂停等待人工决策'));
  assert.ok(panelText.includes('是否确认继续执行后端动作？'), '应优先读取后端写入的 payload.action.question');
  assert.ok(panelText.includes('遗留未核实占用'));
  assert.ok(panelText.includes('run-lost-1'));
  assert.ok(panelText.includes('release'));
  assert.equal(panel.findAll((n) => n.tagName === 'INPUT' || n.tagName === 'TEXTAREA').length, 0, 'waiting 区零输入框');
  assert.equal(panel.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 0, '无活跃 Run 的 waiting 详情不应显示停止按钮');

  // 点击打开现场 -> overseer_open_scene({ caseId })
  const openBtn = panel.findAll((n) => n.getAttribute('data-action') === 'open-case-scene')[0];
  openBtn.click();
  await tick();
  assert.deepEqual(sceneCall, { caseId: 'case-wait-1' });

  // 仍有活跃子 Run（stopping）的 waiting 委托保留停止按钮 -> overseer_stop({ requestId, caseId, expectedRevision: 4 })，STALE_CONTROL 仅刷新不重发
  const drainingCard = findCaseCard(root, 'case-draining-1');
  assert.equal(drainingCard.findAll((n) => n.getAttribute('data-action') === 'stop-case').length, 1);
  findTrigger(drainingCard).click();
  await tick();
  const drainingPanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-draining-1')[0];
  const stopBtn = drainingPanel.findAll((n) => n.getAttribute('data-action') === 'stop-case')[0];
  stopBtn.click();
  await tick(20);
  assert.equal(typeof stopCall?.requestId, 'string');
  assert.ok(stopCall.requestId.length > 0, 'stop 必须自动携带稳定唯一 requestId');
  assert.equal(stopCall.caseId, 'case-draining-1');
  assert.equal(stopCall.expectedRevision, 4);
  assert.equal(toolCalls.filter((c) => c.name === 'overseer_stop').length, 1, 'STALE_CONTROL 不自动重发');
  assert.ok(nodeText(root).includes('未自动重发停止指令'));

  cleanup();
});

test('3. single 模板自然折叠减轻负担，点击顶部「委托」按钮展示全部模板委托（含 single）', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const singleRun = makeRun({ runId: 'r-single', caseId: 'c-single', title: '单发修复任务' });
  const singleCase = makeCase({
    caseId: 'c-single',
    template: 'single',
    state: 'closed',
    title: '单发修复任务',
    closedAt: 1700000005000,
  });
  const consultCase = makeCase({
    caseId: 'c-consult',
    template: 'consult',
    state: 'running',
    title: '方案征询',
  });
  const snapshot = makeSnapshot([singleRun], [singleCase, consultCase]);
  const { app } = makeServerToolsApp({ snapshot });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  assert.ok(findRunCard(root, 'r-single'), '默认视图应展示单发 Run 卡片');
  assert.equal(findCaseCard(root, 'c-single'), undefined, '默认视图应自然折叠已由 Run 卡片承载的 single Case');
  assert.ok(findCaseCard(root, 'c-consult'), '默认视图应展示协作模板 Case');

  const caseFilterBtn = root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-kind') === 'case')[0];
  assert.ok(caseFilterBtn);
  assert.equal(nodeText(caseFilterBtn).trim(), '委托');
  caseFilterBtn.click();
  await tick();

  assert.equal(findRunCard(root, 'r-single'), undefined, '「委托」视图下隐藏独立 Run 卡片');
  assert.ok(findCaseCard(root, 'c-single'), '「委托」视图下展示 single Case');
  assert.ok(findCaseCard(root, 'c-consult'), '「委托」视图下展示 consult Case');

  cleanup();
});

test('4. 未公开独立盲审严格屏蔽：Run 卡片不渲染 preview/reportPreview/报告按钮，Case posts 不渲染正文/预览', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const SECRET_LEAK = 'TOP_SECRET_BLIND_REVIEW_FINDING_XYZ';
  const blindRun = makeRun({
    runId: 'r-blind',
    caseId: 'c-blind',
    title: '盲审席位 A',
    status: 'completed',
    blindPending: true,
    hidden: true,
    preview: SECRET_LEAK,
    activityText: '盲审进行中（齐卷广播前已屏蔽内容）',
    changedCount: 2,
    addedCount: 1,
    deletedCount: 0,
  });
  const blindRunDetail = {
    ...blindRun,
    reportPreview: SECRET_LEAK,
    reportTruncated: true,
    reportBytes: 1200,
    hasDiff: true,
    diffBytes: 300,
    result: { changed: ['secret.mjs'], added: [], deleted: [] },
    events: [],
    evidence: [],
    toolEvents: [],
    hidden: true,
    blindPending: true,
  };
  const blindCase = makeCase({
    caseId: 'c-blind',
    template: 'review_loop',
    blindReviewPending: true,
  });
  const blindCaseDetail = makeCaseDetail(blindCase, {
    posts: [
      {
        id: 21,
        segment: 1,
        kind: 'reply',
        fromMember: 'rev-a',
        refPostId: 20,
        sourceRunId: 'r-blind',
        hidden: true,
        blindPending: true,
        payload: { text: SECRET_LEAK, preview: SECRET_LEAK, reportPreview: SECRET_LEAK },
        createdAt: 1700000003000,
      },
    ],
  });

  const snapshot = makeSnapshot([blindRun], [blindCase]);
  const { app } = makeServerToolsApp({
    snapshot,
    detailByRun: { 'r-blind': blindRunDetail },
    detailByCase: { 'c-blind': blindCaseDetail },
  });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  // Run 摘要零泄漏
  const runCard = findRunCard(root, 'r-blind');
  assert.ok(runCard);
  assert.equal(nodeText(runCard).includes(SECRET_LEAK), false, '盲审 Run 摘要严禁渲染 preview');
  assert.ok(nodeText(runCard).includes('盲审进行中'));
  assert.equal(nodeText(runCard).includes('改 2'), false, '盲审 Run 摘要严禁渲染文件计数');

  // 展开 Run 详情零泄漏
  findTrigger(runCard).click();
  await tick();
  const runPanel = root.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.equal(nodeText(runPanel).includes(SECRET_LEAK), false, '盲审 Run 详情严禁渲染 reportPreview');
  assert.equal(runPanel.findAll((n) => n.getAttribute('data-action') === 'load-report-chunk').length, 0);
  assert.equal(runPanel.findAll((n) => n.getAttribute('data-action') === 'copy-report').length, 0);
  assert.equal(runPanel.findAll((n) => n.getAttribute('data-action') === 'load-diff-chunk').length, 0);
  assert.ok(nodeText(runPanel).includes('独立盲审答卷尚未齐卷公开'));

  // 切换展开 Case 详情：posts 零泄漏且无查看 report.md 按钮
  findTrigger(findCaseCard(root, 'c-blind')).click();
  await tick();
  const casePanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'c-blind')[0];
  assert.equal(nodeText(casePanel).includes(SECRET_LEAK), false, '盲审 Case 帖严禁渲染正文/预览');
  assert.equal(casePanel.findAll((n) => n.getAttribute('data-action') === 'toggle-post-report').length, 0);
  assert.ok(casePanel.findAll((n) => n.getAttribute('data-testid') === 'post-blind-masked').length === 1);

  cleanup();
});

test('5. Hermes 可用性诚实披露、stopEvidence 6 键与 requested/observed、扁平 v4 board_detail 归一化及 920px 双栏迁移', async () => {
  const { root, doc, focusCalls } = makeFakeDom();
  const win = makeResizableWin(1200);
  const hermesRun = makeRun({
    runId: 'r-hermes',
    adapter: 'hermes-acp',
    role: 'hermes',
    workerId: 'custom-hermes',
    title: 'Hermes 协作分析',
    status: 'unknown',
    reason: 'executable_not_found',
    execution: {
      workerId: 'custom-hermes',
      label: 'Hermes 专家',
      adapter: 'hermes-acp',
      memoryScope: 'case',
      requested: { model: 'h-model', effort: 'high' },
      observed: { model: null, effort: null },
    },
    result: {
      stopEvidence: {
        protocolStop: false,
        forced: true,
        killExit: 0,
        exitSeen: true,
        closeSeen: false,
        residualRisk: true,
      },
    },
  });
  const flatDetail = {
    ...hermesRun,
    id: hermesRun.runId,
    projectId: 'agy-overseer',
    projectRoot: 'W:\\demo',
    caseState: 'waiting',
    workspace: null,
  };
  const snapshot = makeSnapshot([hermesRun], [], {
    workers: [
      { id: 'worker', adapter: 'agy-acp', enabled: true },
      { id: 'custom-hermes', adapter: 'hermes-acp', enabled: true, available: false, memoryScope: 'case' },
    ],
    workerWarnings: ['custom-preset-warn'],
  });

  const { app } = makeServerToolsApp({
    snapshot,
    detailByRun: { 'r-hermes': flatDetail },
  });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  const hermesNotices = root.findAll((n) => n.getAttribute('data-testid') === 'hermes-worker-notice');
  assert.equal(hermesNotices.length, 1);
  assert.ok(nodeText(hermesNotices[0]).includes('未检测到 Hermes CLI'));
  assert.equal(nodeText(hermesNotices[0]).includes('实机联通待装机验证'), false, '看板不应保留过时的 Hermes 待装机验证文案');
  assert.ok(root.findAll((n) => n.getAttribute('data-testid') === 'worker-warnings').length === 1);
  assert.ok(root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-adapter') === 'hermes-acp').length === 1);

  const card = findRunCard(root, 'r-hermes');
  assert.ok(card.findAll((n) => n.getAttribute('data-testid') === 'run-hermes-unavailable').length === 1);

  findTrigger(card).click();
  await tick();
  const splitPane = root.findAll((n) => n.getAttribute('data-testid') === 'split-detail-pane')[0];
  const panel = splitPane.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.ok(panel, '920px+ 应将详情挂入右栏');
  const text = nodeText(panel);
  assert.ok(text.includes('未观察到'));
  assert.ok(text.includes('memoryScope=case'));
  assert.ok(text.includes('executable_not_found'));
  assert.ok(text.includes('protocolStop=false'));
  assert.ok(text.includes('residualRisk=true'));

  // 缩窄至 <920px 时同一 panelEl 迁移回卡内，并验证 resetSubtreeOnMove 滚动复位与焦点恢复
  const closeBtn = panel.findAll((n) => n.getAttribute('data-action') === 'close-detail')[0];
  assert.ok(closeBtn, '详情面板应包含 close-detail 按钮');
  closeBtn.focus();
  assert.equal(doc.activeElement, closeBtn);
  panel.scrollTop = 42;
  const focusBefore = focusCalls.length;
  win.resizeTo(700);
  await tick();
  assert.equal(splitPane.childNodes.length, 0);
  assert.ok(card.contains(panel));
  assert.equal(panel.scrollTop, 0, '跨父容器移动后 Fake DOM 应复位 scrollTop');
  assert.equal(doc.activeElement, closeBtn, '跨父容器移动后应将焦点恢复至原聚焦按钮');
  assert.ok(focusCalls.length > focusBefore, '换栏恢复焦点必须实际触发 focus() 调用');
  const restoreCall = focusCalls.at(-1);
  assert.equal(restoreCall.node, closeBtn);
  assert.equal(restoreCall.opts?.preventScroll, true, '焦点恢复必须传入 preventScroll: true');

  cleanup();
  assert.equal(win.listenerCount('resize'), 0);
});

test('6. Case 时间原语、告警文案映射、Safe Markdown 与 workspaces[] 排序/bootstrapOnly 静态只读降级', async () => {
  assert.equal(CASE_STATUS_META.running.label, '进行中');
  assert.equal(CASE_STATUS_META.waiting.label, '待决策');
  assert.equal(CASE_STATUS_META.closed.label, '已结案');
  assert.equal(CASE_TEMPLATE_META.review_loop.label, '返工盲审');
  assert.ok(WARNING_LABELS.hermes_not_installed);
  assert.ok(WARNING_LABELS.blind_review_pending);
  assert.ok(WARNING_LABELS.handle_lost);
  assert.ok(WARNING_LABELS.active_case_overlap);

  assert.equal(formatDurationReadable(1000, 46000), '45秒');
  assert.equal(formatDurationReadable(1000, 66000), '1分05秒');
  assert.ok(formatFullTimestamp(1700000000000));
  assert.ok(formatTimestampSmart(1700000000000, 1700000001000));

  const waitTime = formatSummaryTime(
    { createdAt: 1000, updatedAt: 6000, state: 'waiting' },
    { kind: 'case', isLive: false, nowMs: 999999 },
  );
  assert.equal(waitTime.liveStart, null);
  assert.equal(waitTime.timePrefix, '暂停');

  const closedTime = formatSummaryTime(
    { createdAt: 1000, updatedAt: 4000, closedAt: 8000, state: 'closed' },
    { kind: 'case', isLive: false, nowMs: 999999 },
  );
  assert.equal(closedTime.timePrefix, '结案');

  const { doc, root } = makeFakeDom();
  const slot = createSummaryTimeSlot(doc, waitTime);
  assert.ok(nodeText(slot).includes('暂停'));
  const md = renderMarkdownDocument(doc, '[bad](javascript:alert(1)) **ok**');
  assert.equal(md.findAll((n) => n.tagName === 'A').length, 0);
  const pv = renderPreviewMarkdown(doc, '### 标题 [file.mjs](file:///C:/a/file.mjs)');
  assert.ok(nodeText(pv).includes('file.mjs'));

  assert.equal(resolveRunRoleLabel({ adapter: 'hermes-acp' }), 'Hermes');
  assert.equal(resolveRunModelAndEffort({ adapter: 'hermes-acp', model: null, effort: null }).modelLabel, 'Hermes');

  // 静态只读 bootstrapOnly
  const state = createBoardState();
  applySnapshotToState(state, { instanceId: 'i1', runs: [], cases: [] }, 1, { isFullReplace: true });
  assert.ok(snapshotSignature(state.snapshot));

  const staticApp = {
    async connect() {},
    getHostCapabilities() { return {}; },
    getHostContext() { return {}; },
    async callServerTool() { throw new Error('no server tools'); },
  };
  const win = makeResizableWin(800);
  const cleanup = await mountBoard({ app: staticApp, root, doc, win });
  await tick();
  assert.ok(nodeText(root).includes('静态只读'));
  cleanup();
});

test('7. TD-P0-9：临时轮摘要卡与详情抽屉均不暴露 threadId/codex://，ephemeral_unsupported 保留真实 threadId', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);

  const ephRun = makeRun({
    runId: 'r-gpt-eph',
    adapter: 'codex-gpt',
    role: 'gpt',
    workerId: 'gpt-expert',
    title: '临时模式调研',
    status: 'completed',
    canOpenScene: false,
    hasScene: true,
    ephemeral: true,
    threadId: 'thr-ephemeral-must-hide',
    input: { ephemeral: true },
    binding: { threadId: 'thr-ephemeral-must-hide', ephemeral: true },
  });
  const ephDetail = {
    ...ephRun,
    id: ephRun.runId,
    projectId: 'agy-overseer',
    projectRoot: 'W:\\demo',
    caseState: 'closed',
    workspace: null,
  };

  const degradedRun = makeRun({
    runId: 'r-gpt-degraded',
    adapter: 'codex-gpt',
    role: 'gpt',
    workerId: 'gpt-expert',
    title: '服务端降级持久线程',
    status: 'failed',
    reason: 'ephemeral_unsupported',
    canOpenScene: false,
    hasScene: true,
    threadId: 'thr-degraded-real-99',
    input: { ephemeral: true },
    binding: { threadId: 'thr-degraded-real-99', ephemeral: false },
  });
  const degradedDetail = {
    ...degradedRun,
    id: degradedRun.runId,
    projectId: 'agy-overseer',
    projectRoot: 'W:\\demo',
    caseState: 'waiting',
    workspace: null,
  };

  const snapshot = makeSnapshot([ephRun, degradedRun], []);
  const { app } = makeServerToolsApp({
    snapshot,
    detailByRun: {
      'r-gpt-eph': ephDetail,
      'r-gpt-degraded': degradedDetail,
    },
  });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  // 临时轮摘要卡：不渲染 codex://、不渲染复制 Thread ID、不暴露 threadId
  const ephCard = findRunCard(root, 'r-gpt-eph');
  assert.ok(ephCard);
  assert.equal(nodeText(ephCard).includes('thr-ephemeral-must-hide'), false);
  assert.equal(nodeText(ephCard).includes('codex://threads/'), false);
  assert.equal(ephCard.findAll((n) => n.getAttribute('data-action') === 'copy-thread-id').length, 0);
  assert.equal(ephCard.findAll((n) => n.getAttribute('data-action') === 'open-thread-uri').length, 0);

  // 展开临时轮详情：显示临时模式提示，同样不渲染 codex:// 或 threadId
  findTrigger(ephCard).click();
  await tick();
  const splitPane = root.findAll((n) => n.getAttribute('data-testid') === 'split-detail-pane')[0];
  assert.equal(nodeText(splitPane).includes('thr-ephemeral-must-hide'), false);
  assert.equal(nodeText(splitPane).includes('codex://threads/'), false);
  assert.equal(splitPane.findAll((n) => n.getAttribute('data-testid') === 'detail-ephemeral-note').length, 1);

  // ephemeral_unsupported（binding.ephemeral === false）：摘要卡与详情均保留真实 threadId 与 codex:// 链接
  const degCard = findRunCard(root, 'r-gpt-degraded');
  assert.ok(degCard);
  assert.ok(nodeText(degCard).includes('thr-degraded-real-99'));
  assert.ok(nodeText(degCard).includes('codex://threads/thr-degraded-real-99'));
  assert.equal(degCard.findAll((n) => n.getAttribute('data-action') === 'copy-thread-id').length, 1);

  findTrigger(degCard).click();
  await tick();
  assert.ok(nodeText(splitPane).includes('thr-degraded-real-99'));
  assert.ok(nodeText(splitPane).includes('codex://threads/thr-degraded-real-99'));
  assert.equal(splitPane.findAll((n) => n.getAttribute('data-testid') === 'detail-ephemeral-note').length, 0);

  cleanup();
});

test('8. TD-P1-1：v4 嵌套 result.warnings/evidence/toolEvents 回退读取与盲审严格归零', async () => {
  assert.deepEqual(
    collectWarnings({ result: { warnings: ['dirty_baseline', 'out_of_scope'] } }),
    ['dirty_baseline', 'out_of_scope'],
  );
  assert.deepEqual(
    collectWarnings({ hidden: true, warnings: ['dirty_baseline'], result: { warnings: ['out_of_scope'] } }),
    [],
    '盲审屏蔽 Run 的 collectWarnings 必须返回空数组',
  );

  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const nestedRun = makeRun({
    runId: 'r-v4-nested',
    title: 'v4 嵌套产物卡',
    status: 'completed',
    result: {
      warnings: ['dirty_baseline'],
      toolEvents: [{ id: 't1', title: 'run_cmd pnpm test', status: 'completed' }],
      evidence: [{ id: 'ev1', kind: 'report', label: '完整报告', locator: 'C:\\runs\\r-v4-nested\\report.md' }],
    },
  });
  const nestedBlindRun = makeRun({
    runId: 'r-v4-blind-nested',
    title: 'v4 盲审嵌套屏蔽',
    status: 'completed',
    hidden: true,
    blindPending: true,
    warnings: ['dirty_baseline'],
    result: {
      warnings: ['out_of_scope'],
      toolEvents: [{ id: 't-sec', title: 'SECRET_TOOL', status: 'completed' }],
      evidence: [{ id: 'ev-sec', kind: 'report', label: 'SECRET_EV', locator: 'C:\\secret\\report.md' }],
    },
  });

  const { app } = makeServerToolsApp({
    snapshot: makeSnapshot([nestedRun, nestedBlindRun], []),
    detailByRun: {
      'r-v4-nested': { ...nestedRun, id: nestedRun.runId },
      'r-v4-blind-nested': { ...nestedBlindRun, id: nestedBlindRun.runId },
    },
  });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  const card = findRunCard(root, 'r-v4-nested');
  assert.equal(card.findAll((n) => n.getAttribute('data-warning') === 'dirty_baseline').length, 1);
  findTrigger(card).click();
  await tick();
  const drawer = root.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.ok(nodeText(drawer).includes('工具活动（1 条）'));
  assert.ok(nodeText(drawer).includes('run_cmd pnpm test'));
  assert.ok(nodeText(drawer).includes('产物与现场证据'));
  assert.ok(nodeText(drawer).includes('完整报告'));

  const blindCard = findRunCard(root, 'r-v4-blind-nested');
  assert.equal(blindCard.findAll((n) => n.getAttribute('data-testid') === 'run-warnings').length, 0);
  findTrigger(blindCard).click();
  await tick();
  const blindDrawer = root.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.equal(nodeText(blindDrawer).includes('SECRET_TOOL'), false);
  assert.equal(nodeText(blindDrawer).includes('SECRET_EV'), false);
  assert.equal(blindDrawer.findAll((n) => n.getAttribute('data-testid') === 'detail-warnings').length, 0);

  cleanup();
});
