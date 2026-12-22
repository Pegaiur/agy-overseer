// tests/unit/ui/case-exit.test.mjs — 实况看板 4 类出点渲染、旧 review_completed 保守回退、建议动作、未停稳占位与盲审屏蔽单测（零 sqlite/http）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mountBoard } from '../../../src/ui/board.mjs';
import {
  CASE_EXIT_CLASS_META,
  CASE_REASON_LABELS,
  SUGGESTED_ACTION_LABELS,
  formatCaseReasonLabel,
  formatSummaryTime,
  isCaseSettledWaitingReason,
  resolveCaseExitClass,
  resolveCaseExitInfo,
} from '../../../src/ui/primitives.mjs';
import { makeFakeDom, makeResizableWin } from '../../support/fakes/dom.mjs';
import {
  findCaseCard,
  findTrigger,
  makeCase,
  makeCaseDetail,
  makeServerToolsApp,
  makeSnapshot,
  nodeText,
  tick,
} from './_board-fixture.mjs';

test('1. 4 类出点渲染区分、data-exit-class、suggestedActions 中文建议动作与时间前缀对齐', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);

  const cConverged = makeCase({
    caseId: 'c-conv',
    template: 'review_loop',
    title: '已收敛审查',
    state: 'waiting',
    reason: 'review_approved',
    exit: {
      class: 'converged',
      reason: 'review_approved',
      anchor: { stage: 'review' },
      suggestedActions: ['close', 'resume:rework'],
    },
  });
  const cRuling = makeCase({
    caseId: 'c-ruling',
    template: 'review_loop',
    title: '返工无变更',
    state: 'waiting',
    reason: 'rework_no_change',
    exit: {
      class: 'needs_ruling',
      reason: 'rework_no_change',
      anchor: { stage: 'rework' },
      suggestedActions: ['resume:rework', 'resume:review', 'close'],
    },
  });
  const cFault = makeCase({
    caseId: 'c-fault',
    template: 'review_loop',
    title: '崩溃待核实',
    state: 'waiting',
    reason: 'sidecar_crashed_mid_transition',
    unresolvedRunIds: ['run-stuck-1'],
    exit: {
      class: 'fault',
      reason: 'sidecar_crashed_mid_transition',
      anchor: { stage: 'implement' },
      suggestedActions: ['release', 'resume', 'close'],
    },
  });
  const cInterrupted = makeCase({
    caseId: 'c-interrupted',
    template: 'salon',
    title: '交棒中断',
    state: 'waiting',
    reason: 'stopped_during_handover',
    exit: {
      class: 'interrupted',
      reason: 'stopped_during_handover',
      anchor: { stage: 'salon_turn' },
      suggestedActions: ['resume', 'close'],
    },
  });

  const snapshot = makeSnapshot([], [cConverged, cRuling, cFault, cInterrupted]);
  const { app } = makeServerToolsApp({
    snapshot,
    detailByCase: {
      'c-conv': makeCaseDetail(cConverged, { posts: [], runs: [] }),
      'c-ruling': makeCaseDetail(cRuling, { posts: [], runs: [] }),
      'c-fault': makeCaseDetail(cFault, { posts: [], runs: [] }),
      'c-interrupted': makeCaseDetail(cInterrupted, { posts: [], runs: [] }),
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  for (const [id, expectedClass, expectedBadge, expectedTimePrefix, forbidPausePrefix] of [
    ['c-conv', 'converged', '已收敛', '收敛', true],
    ['c-ruling', 'needs_ruling', '待裁决', '暂停', false],
    ['c-fault', 'fault', '异常阻断', '阻断', false],
    ['c-interrupted', 'interrupted', '已中断', '中断', false],
  ]) {
    const card = findCaseCard(root, id);
    assert.ok(card, `应渲染卡片 ${id}`);
    assert.equal(card.getAttribute('data-exit-class'), expectedClass);
    const badge = card.findAll((n) => n.getAttribute('data-testid') === 'case-exit-badge')[0];
    assert.ok(badge && nodeText(badge).trim() === expectedBadge, `${id} 徽章应为 ${expectedBadge}`);
    assert.equal(badge.getAttribute('data-exit-class'), expectedClass);

    const summary = card.findAll((n) => n.getAttribute('data-testid') === 'case-waiting-summary')[0];
    assert.equal(summary.getAttribute('data-exit-class'), expectedClass);
    const summaryText = nodeText(summary);
    if (forbidPausePrefix) {
      assert.equal(summaryText.includes('暂停原因'), false, `${id} 收敛摘要不应硬拼暂停原因`);
    } else {
      assert.ok(summaryText.includes(expectedBadge), `${id} 摘要应标明 ${expectedBadge}`);
    }
    assert.ok(nodeText(card).includes(expectedTimePrefix), `${id} 时间前缀应为 ${expectedTimePrefix}`);
  }

  // 展开故障卡片：验证 data-exit-class、建议动作中文徽章、unresolvedRunIds 警示、零输入框
  const faultCard = findCaseCard(root, 'c-fault');
  assert.ok(nodeText(faultCard).includes('未停稳占位 1 项'));
  findTrigger(faultCard).click();
  await tick();

  const faultPanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'c-fault')[0];
  assert.equal(faultPanel.getAttribute('data-exit-class'), null);
  const waitPanel = faultPanel.findAll((n) => n.getAttribute('data-testid') === 'case-waiting-panel')[0];
  assert.equal(waitPanel.getAttribute('data-exit-class'), 'fault');
  assert.ok(nodeText(waitPanel).includes(CASE_EXIT_CLASS_META.fault.panelTitle));

  const actionRow = waitPanel.findAll((n) => n.getAttribute('data-testid') === 'case-waiting-suggested-actions')[0];
  assert.ok(actionRow);
  const actionBadges = actionRow.findAll((n) => n.getAttribute('data-suggested-action') !== null);
  assert.deepEqual(
    actionBadges.map((n) => nodeText(n).trim()),
    ['释放占用（release）', '继续恢复（resume）', '结案（close）'],
  );

  const unresolvedBox = waitPanel.findAll((n) => n.getAttribute('data-testid') === 'case-waiting-unresolved')[0];
  assert.ok(unresolvedBox && nodeText(unresolvedBox).includes('run-stuck-1'));
  const lingeringSec = faultPanel.findAll((n) => n.getAttribute('data-testid') === 'case-lingering-occupancy')[0];
  assert.ok(lingeringSec && nodeText(lingeringSec).includes('run-stuck-1'));
  assert.equal(faultPanel.findAll((n) => n.tagName === 'INPUT' || n.tagName === 'TEXTAREA').length, 0);

  cleanup();
});

test('2. 信任服务端 exit.class，缺 exit 保守回退 needs_ruling（含 published），全部新协议原因码具备中文文案', () => {
  assert.equal(resolveCaseExitClass({ state: 'waiting', reason: 'review_completed' }), 'needs_ruling');
  assert.equal(resolveCaseExitClass({ state: 'waiting', reason: 'rework_completed' }), 'needs_ruling');
  assert.equal(resolveCaseExitClass({ state: 'waiting', reason: 'published' }), 'needs_ruling');
  assert.equal(resolveCaseExitClass({ state: 'waiting', reason: 'review_approved' }), 'needs_ruling');
  assert.equal(resolveCaseExitClass({ state: 'waiting', reason: 'run_failed' }), 'needs_ruling');
  assert.equal(resolveCaseExitClass({ state: 'waiting', reason: 'paused' }), 'needs_ruling');
  assert.equal(isCaseSettledWaitingReason('review_completed'), false);
  assert.equal(isCaseSettledWaitingReason('published'), false);
  assert.equal(isCaseSettledWaitingReason('review_approved'), false);
  assert.equal(isCaseSettledWaitingReason('review_completed', { class: 'converged' }), true);
  assert.equal(
    resolveCaseExitClass({ state: 'waiting', reason: 'review_completed', exit: { class: 'converged', reason: 'review_approved' } }),
    'converged',
  );

  const legacyReviewTime = formatSummaryTime(
    { createdAt: 1000, updatedAt: 5000, state: 'waiting', reason: 'review_completed' },
    { kind: 'case', isLive: false, nowMs: 10000 },
  );
  assert.equal(legacyReviewTime.timePrefix, '暂停');

  const convergedTime = formatSummaryTime(
    { createdAt: 1000, updatedAt: 5000, state: 'waiting', reason: 'review_approved', exit: { class: 'converged' } },
    { kind: 'case', isLive: false, nowMs: 10000 },
  );
  assert.equal(convergedTime.timePrefix, '收敛');

  const faultTime = formatSummaryTime(
    { createdAt: 1000, updatedAt: 5000, state: 'waiting', reason: 'run_failed', exit: { class: 'fault' } },
    { kind: 'case', isLive: false, nowMs: 10000 },
  );
  assert.equal(faultTime.timePrefix, '阻断');

  const interruptedTime = formatSummaryTime(
    { createdAt: 1000, updatedAt: 5000, state: 'waiting', reason: 'stopped_during_settlement', exit: { class: 'interrupted' } },
    { kind: 'case', isLive: false, nowMs: 10000 },
  );
  assert.equal(interruptedTime.timePrefix, '中断');

  const requiredReasons = [
    'review_approved',
    'review_unverified',
    'review_incomplete',
    'rework_disputed',
    'rework_no_change',
    'rework_outcome_missing',
    'salon_converged',
    'max_rounds_reached',
    'single_completed',
    'published',
    'already_published',
    'invalid_action',
    'action_parse_incomplete',
    'sidecar_crashed_mid_transition',
    'worker_preset_missing',
    'run_failed',
    'run_blocked',
    'run_unknown',
    'run_cancelled',
    'stopped_during_settlement',
    'stopped_during_handover',
  ];
  for (const code of requiredReasons) {
    assert.ok(Object.hasOwn(CASE_REASON_LABELS, code), `缺少原因码中文标签：${code}`);
    assert.notEqual(formatCaseReasonLabel(code), code, `原因码不应回退裸英文：${code}`);
  }
  assert.ok(Object.keys(SUGGESTED_ACTION_LABELS).length === 6);

  // resolveCaseExitInfo：忽略非法动作与跨段 fallback exit
  const info = resolveCaseExitInfo(
    { segment: 2, reason: 'review_completed' },
    { segment: 1, exit: { class: 'converged', reason: 'review_approved', suggestedActions: ['close'] } },
  );
  assert.equal(info.exitClass, 'needs_ruling');
  assert.deepEqual(info.suggestedActions, []);
});

test('3. 等待面板屏蔽未公开盲审 ask_human.question（即使 post 缺 hidden 标记）', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const SECRET_Q = 'TOP_SECRET_UNPUBLISHED_BLIND_QUESTION';
  const cBlind = makeCase({
    caseId: 'c-blind-q',
    template: 'review_loop',
    state: 'waiting',
    reason: 'ask_human',
    currentQ: 40,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 40 },
    exit: {
      class: 'needs_ruling',
      reason: 'ask_human',
      anchor: { stage: 'review', solicitPostId: 40 },
      suggestedActions: ['resume:rework', 'resume:review', 'close'],
    },
  });
  const detailBlind = makeCaseDetail(cBlind, {
    posts: [
      {
        id: 41,
        segment: 1,
        kind: 'reply',
        fromMember: 'rev-1',
        refPostId: 40,
        payload: { action: { action: 'ask_human', question: SECRET_Q } },
        createdAt: 1700000005000,
      },
    ],
  });
  const snapshot = makeSnapshot([], [cBlind]);
  const { app } = makeServerToolsApp({ snapshot, detailByCase: { 'c-blind-q': detailBlind } });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  findTrigger(findCaseCard(root, 'c-blind-q')).click();
  await tick();
  const waitPanel = root.findAll((n) => n.getAttribute('data-testid') === 'case-waiting-panel')[0];
  assert.ok(waitPanel);
  assert.equal(nodeText(waitPanel).includes(SECRET_Q), false, '未公开盲审 ask_human.question 绝不可泄漏');

  cleanup();
});

test('4. 详情刷新跨段同步最新 exit 与同段 release 清除 unresolvedRunIds（绝不沿用陈旧出点或占位）', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);

  // 初始列表停在段 1 已收敛（review_approved），但服务端详情已推进至段 2 故障（handle_lost + unresolvedRunIds）
  const staleListCase = makeCase({
    caseId: 'c-sync-1',
    template: 'review_loop',
    title: '跨段刷新同步',
    state: 'waiting',
    reason: 'review_approved',
    revision: 3,
    segment: 1,
    updatedAt: 1700000003000,
    unresolvedRunIds: [],
    exit: {
      class: 'converged',
      reason: 'review_approved',
      anchor: { stage: 'review' },
      segment: 1,
      revision: 3,
      suggestedActions: ['close', 'resume:rework'],
    },
  });
  let currentDetail = makeCaseDetail(staleListCase, {
    state: 'waiting',
    reason: 'handle_lost',
    revision: 5,
    segment: 2,
    waitId: 'c-sync-1.s2',
    updatedAt: 1700000005000,
    unresolvedRunIds: ['run-lost-s2'],
    exit: {
      class: 'fault',
      reason: 'handle_lost',
      anchor: { stage: 'implement' },
      segment: 2,
      revision: 5,
      unresolvedRunIds: ['run-lost-s2'],
      suggestedActions: ['release', 'resume', 'close'],
    },
    runs: [
      { runId: 'run-lost-s2', status: 'unknown', reason: 'handle_lost', memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', releasedAt: null, updatedAt: 1700000005000 },
    ],
    posts: [],
  });

  const snapshot = makeSnapshot([], [staleListCase]);
  const { app } = makeServerToolsApp({
    snapshot,
    extra: {
      onDetail: () => ({ structuredContent: { ok: true, data: currentDetail } }),
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  // 展开详情触发拉取，详情最新段 2 的 fault/handle_lost 必须同步覆写摘要列表行
  findTrigger(findCaseCard(root, 'c-sync-1')).click();
  await tick();

  const cardAfterFault = findCaseCard(root, 'c-sync-1');
  assert.equal(cardAfterFault.getAttribute('data-exit-class'), 'fault');
  const cardTextAfterFault = nodeText(cardAfterFault);
  assert.ok(cardTextAfterFault.includes('r5 · s2'));
  assert.ok(cardTextAfterFault.includes('异常阻断'));
  assert.equal(cardTextAfterFault.includes('盲审全员通过'), false, '绝不可在段 2 摘要沿用段 1 的 review_approved 出点');
  assert.ok(cardTextAfterFault.includes('未停稳占位 1 项'));

  // 同段 release 后 revision 递增至 6，unresolvedRunIds 清空，再次刷新列表与详情绝不残留已释放占位
  const releasedCase = makeCase({
    ...staleListCase,
    state: 'waiting',
    reason: 'handle_lost',
    revision: 6,
    segment: 2,
    waitId: 'c-sync-1.s2',
    updatedAt: 1700000006000,
    unresolvedRunIds: [],
    exit: {
      class: 'fault',
      reason: 'handle_lost',
      anchor: { stage: 'implement' },
      segment: 2,
      revision: 6,
      unresolvedRunIds: [],
      suggestedActions: ['resume', 'close'],
    },
  });
  const releasedDetail = makeCaseDetail(releasedCase, {
    runs: [
      { runId: 'run-lost-s2', status: 'unknown', reason: 'handle_lost', memberId: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write', releasedAt: 1700000006000, updatedAt: 1700000006000 },
    ],
    posts: [],
  });
  currentDetail = releasedDetail;

  // 纯函数防回退校验：新版本空 unresolvedRunIds 绝不从同段旧版本合并陈旧占位
  const freshExitInfo = resolveCaseExitInfo(releasedCase, {
    ...staleListCase,
    revision: 5,
    segment: 2,
    unresolvedRunIds: ['run-lost-s2'],
  });
  assert.deepEqual(freshExitInfo.unresolvedRunIds, []);

  // 收起再展开触发按最新详情覆写列表行
  findTrigger(findCaseCard(root, 'c-sync-1')).click();
  await tick();
  findTrigger(findCaseCard(root, 'c-sync-1')).click();
  await tick();

  const cardAfterRelease = findCaseCard(root, 'c-sync-1');
  assert.equal(nodeText(cardAfterRelease).includes('未停稳占位'), false, '同段 release 后摘要不应残留未停稳占位');
  const detailPanelAfterRelease = root.findAll((n) => n.getAttribute('data-case-detail') === 'c-sync-1')[0];
  assert.equal(
    detailPanelAfterRelease.findAll((n) => n.getAttribute('data-testid') === 'case-waiting-unresolved').length,
    0,
    '同段 release 后等待面板不应残留未停稳占位',
  );
  assert.equal(
    detailPanelAfterRelease.findAll((n) => n.getAttribute('data-testid') === 'case-lingering-occupancy').length,
    0,
    '同段 release 后占用面板不应残留已释放占位',
  );

  cleanup();
});

test('5. 已结案（closed）委托在具备结构化 exit 时展示出点分类与原因并保留「结案」时间语义', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);

  const cSingleOk = makeCase({
    caseId: 'c-closed-ok',
    template: 'single',
    title: '单发正常收敛',
    state: 'closed',
    reason: 'single_completed',
    createdAt: 1700000000000,
    updatedAt: 1700000005000,
    closedAt: 1700000005000,
    exit: {
      class: 'converged',
      reason: 'single_completed',
      anchor: { stage: 'single' },
      suggestedActions: ['close'],
    },
  });
  const cSingleCancelled = makeCase({
    caseId: 'c-closed-cancel',
    template: 'single',
    title: '发送前取消',
    state: 'closed',
    reason: 'cancelled_before_send',
    createdAt: 1700000000000,
    updatedAt: 1700000006000,
    closedAt: 1700000006000,
    exit: {
      class: 'interrupted',
      reason: 'cancelled_before_send',
      anchor: { stage: 'single' },
      suggestedActions: ['close'],
    },
  });

  const snapshot = makeSnapshot([], [cSingleOk, cSingleCancelled]);
  const { app } = makeServerToolsApp({
    snapshot,
    detailByCase: {
      'c-closed-ok': makeCaseDetail(cSingleOk, { posts: [], runs: [] }),
      'c-closed-cancel': makeCaseDetail(cSingleCancelled, { posts: [], runs: [] }),
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  // 切换到「委托」视图以展示 single 模板委托
  const caseToggle = root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-kind') === 'case')[0];
  assert.ok(caseToggle);
  caseToggle.click();
  await tick();

  const okCard = findCaseCard(root, 'c-closed-ok');
  const cancelCard = findCaseCard(root, 'c-closed-cancel');
  assert.ok(okCard && cancelCard);

  assert.equal(okCard.getAttribute('data-exit-class'), 'converged');
  assert.ok(nodeText(okCard).includes('已收敛'));
  assert.ok(nodeText(okCard).includes('单发任务已完成'));
  assert.ok(nodeText(okCard).includes('结案'), '已结案卡片应保留结案时间语义');

  assert.equal(cancelCard.getAttribute('data-exit-class'), 'interrupted');
  assert.ok(nodeText(cancelCard).includes('已中断'));
  assert.ok(nodeText(cancelCard).includes('派发前已取消'));
  assert.ok(nodeText(cancelCard).includes('结案'), '中断结案卡片同样应保留结案时间语义');

  cleanup();
});
