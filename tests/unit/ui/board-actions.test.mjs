// tests/unit/ui/board-actions.test.mjs — 实况看板筛选回退、双游标翻页、报告分段加载与 inlinePeer/驱动改绑交互单测。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mountBoard } from '../../../src/ui/board.mjs';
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

test('7. 筛选切换失败自动回退原筛选与 Case/Run 切换互斥及 NOT_FOUND 驱逐', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const r1 = makeRun({ runId: 'r-1', status: 'running', canStop: true });
  const c1 = makeCase({ caseId: 'c-1', template: 'salon', state: 'running' });
  const snapshot = makeSnapshot([r1], [c1]);
  let listCount = 0;

  const { app } = makeServerToolsApp({
    snapshot,
    extra: {
      onList: () => {
        listCount += 1;
        if (listCount === 2) return errRes('SIDECAR_OFFLINE', 'offline');
        return ok(snapshot);
      },
      onDetail: (req) => {
        if (req.arguments.caseId === 'c-1') return errRes('NOT_FOUND', 'missing case');
        return ok({ ...r1, binding: {}, events: [], evidence: [], toolEvents: [] });
      },
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  // 切到「委托」失败 -> 回退至非 caseOnly
  const caseBtn = root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-kind') === 'case')[0];
  caseBtn.click();
  await tick(20);
  assert.ok(nodeText(root).includes('切换筛选失败'));
  assert.ok(findRunCard(root, 'r-1'), '失败回退后应保留原 Run 列表');

  // 展开 c-1 遇到 NOT_FOUND -> 自动驱逐
  findTrigger(findCaseCard(root, 'c-1')).click();
  await tick(20);
  assert.equal(findCaseCard(root, 'c-1'), undefined);
  assert.ok(nodeText(root).includes('NOT_FOUND'));

  cleanup();
});

test('8. P2-2 与 P2-3：已公开 Run 报告预览/全文读取按钮与 offset=0、caseOnly 独立 casesNextCursor 翻页及 ask_human 兼容', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const pubRun = makeRun({
    runId: 'r-pub-1',
    status: 'completed',
    canStop: false,
    canOpenScene: true,
    hasReport: true,
    reportPreview: '已公开报告预览片段…',
    reportTruncated: true,
    reportBytes: 1200,
    updatedAt: 1700000010000,
  });
  const cNew = makeCase({ caseId: 'c-new', template: 'consult', state: 'closed', title: '较新委托', updatedAt: 1700000020000 });
  const cOld = makeCase({ caseId: 'c-old', template: 'salon', state: 'closed', title: '较早委托', updatedAt: 1700000010000 });
  const page1Snap = {
    ...makeSnapshot([pubRun], [cNew]),
    nextCursor: 'run-cur-2',
    casesNextCursor: 'case-cur-2',
  };
  const page2CaseSnap = {
    ...makeSnapshot([pubRun], [cOld]),
    nextCursor: 'run-cur-2',
    casesNextCursor: null,
  };
  const listArgsSeen = [];
  const detailArgsSeen = [];

  const { app } = makeServerToolsApp({
    snapshot: page1Snap,
    extra: {
      onList: (req) => {
        listArgsSeen.push(req.arguments);
        if (req.arguments.casesCursor === 'case-cur-2') {
          return ok(page2CaseSnap);
        }
        return ok(page1Snap);
      },
      onDetail: (req) => {
        detailArgsSeen.push(req.arguments);
        if (req.arguments.artifactKind === 'report') {
          return ok({
            kind: 'report',
            runId: 'r-pub-1',
            offset: req.arguments.offset,
            nextOffset: null,
            totalBytes: 24,
            hasMore: false,
            content: '完整报告原文内容',
          });
        }
        return ok({
          ...pubRun,
          binding: { threadId: 'thr-pub' },
          hasReport: true,
          reportPreview: '已公开报告预览片段…',
          reportTruncated: true,
          reportBytes: 24,
        });
      },
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  // 展开已公开 Run 并点击加载更多正文，确认首次从 offset=0 拉取
  findTrigger(findRunCard(root, 'r-pub-1')).click();
  await tick();
  const runPanel = root.findAll((n) => n.getAttribute('data-testid') === 'detail-drawer')[0];
  assert.ok(nodeText(runPanel).includes('已公开报告预览片段…'));
  const loadReportBtn = runPanel.findAll((n) => n.getAttribute('data-action') === 'load-report-chunk')[0];
  assert.ok(loadReportBtn, '已公开且截断的 Run 必须显示加载正文按钮');
  loadReportBtn.click();
  await tick();
  assert.deepEqual(detailArgsSeen.at(-1), { runId: 'r-pub-1', artifactKind: 'report', offset: 0, limit: 32768 });
  assert.ok(nodeText(runPanel).includes('完整报告原文内容'));

  // 切换到「委托」（caseOnly）模式，应基于 casesNextCursor 显示「加载更多委托记录」并独立翻页
  const caseBtn = root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-kind') === 'case')[0];
  caseBtn.click();
  await tick();
  const loadMoreBtn = root.findAll((n) => n.getAttribute('data-action') === 'load-more')[0];
  assert.ok(loadMoreBtn, 'caseOnly 模式在 casesNextCursor 非空时必须展示加载更多按钮');
  assert.ok(nodeText(loadMoreBtn).includes('委托'));
  loadMoreBtn.click();
  await tick();
  const lastListArg = listArgsSeen.at(-1);
  assert.equal(lastListArg.casesCursor, 'case-cur-2');
  assert.equal(lastListArg.cursor, undefined, 'caseOnly 翻页不应携带 Run cursor');
  assert.ok(findCaseCard(root, 'c-new'), '翻页后保留首页委托');
  assert.ok(findCaseCard(root, 'c-old'), '翻页后追加较早委托');
  assert.equal(root.findAll((n) => n.getAttribute('data-action') === 'load-more').length, 0, 'casesNextCursor 为空后隐藏按钮');

  cleanup();
});

test('9. 回归 Batch B #5：case-card 准确展示 member.inlinePeer 三态、inlinePeerActive 与 end_turn/盲审/canAsk=[] 门禁', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const cInline = makeCase({
    caseId: 'case-inline-ui',
    template: 'consult',
    state: 'running',
    config: { peerMode: 'inline' },
    members: [
      { id: 'disabled-m', alias: '显式禁用', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: false, canAsk: ['active-on'] },
      { id: 'req-no-run', alias: '待启动请求', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['active-on'] },
      { id: 'inherit-no-run', alias: '默认未运行', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: null, canAsk: ['active-on'] },
      { id: 'active-on', alias: '最近已开启', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: null, canAsk: ['active-off'] },
      { id: 'active-off', alias: '最近已关闭', role: 'advisor', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'research', access: 'read', inlinePeer: null, canAsk: ['active-on'] },
      { id: 'active-override-off', alias: '快照开实测关', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['active-on'] },
      { id: 'precheck-blocked', alias: '预检失败未启动', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: null, canAsk: ['active-on'] },
      { id: 'no-can-ask', alias: '空权限名单', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: true, canAsk: [] },
    ],
  });
  const detailInline = makeCaseDetail(cInline, {
    runs: [
      { runId: 'r-dis', memberId: 'disabled-m', status: 'completed', updatedAt: 1000, execution: { inlinePeer: true, inlinePeerActive: true } },
      { runId: 'r-on-old', memberId: 'active-on', status: 'completed', updatedAt: 1000, execution: { inlinePeer: false, inlinePeerActive: false } },
      { runId: 'r-on-new', memberId: 'active-on', status: 'completed', updatedAt: 2000, execution: { inlinePeer: true, inlinePeerActive: true } },
      { runId: 'r-off', memberId: 'active-off', status: 'completed', updatedAt: 1500, execution: { inlinePeer: false } },
      { runId: 'r-ovr', memberId: 'active-override-off', status: 'completed', updatedAt: 2500, execution: { inlinePeer: true, inlinePeerActive: false } },
      { runId: 'r-preblock', memberId: 'precheck-blocked', status: 'blocked', updatedAt: 2500, execution: { inlinePeer: true } },
      { runId: 'r-noask', memberId: 'no-can-ask', status: 'completed', updatedAt: 2500, execution: { inlinePeer: true } },
    ],
  });

  // end_turn 场景：即使预设 execution.inlinePeer=true 且 canAsk 非空，也绝不误报开启
  const cEndTurn = makeCase({
    caseId: 'case-endturn-ui',
    template: 'consult',
    state: 'running',
    config: { peerMode: 'end_turn' },
    members: [
      { id: 'et-m', alias: '回末模式席', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: true, canAsk: ['et-peer'] },
      { id: 'et-peer', alias: '同伴席', role: 'advisor', workerId: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read', inlinePeer: null, canAsk: [] },
    ],
  });
  const detailEndTurn = makeCaseDetail(cEndTurn, {
    runs: [
      { runId: 'r-et', memberId: 'et-m', status: 'completed', updatedAt: 1000, execution: { inlinePeer: true } },
    ],
  });

  // 盲审中且历史 Run 无 inlinePeerActive 场景：绝不误报开启
  const cBlind = makeCase({
    caseId: 'case-blind-inline-ui',
    template: 'review_loop',
    state: 'running',
    blindReviewPending: true,
    config: { peerMode: 'inline' },
    members: [
      { id: 'br-m', alias: '盲审席', role: 'reviewer', workerId: 'worker', adapter: 'agy-acp', purpose: 'review', access: 'read', inlinePeer: true, canAsk: ['br-other'] },
      { id: 'br-other', alias: '另一席', role: 'reviewer', workerId: 'worker', adapter: 'agy-acp', purpose: 'review', access: 'read', inlinePeer: null, canAsk: [] },
    ],
  });
  const detailBlind = makeCaseDetail(cBlind, {
    runs: [
      { runId: 'r-br', memberId: 'br-m', status: 'running', updatedAt: 1000, execution: { inlinePeer: true } },
    ],
  });

  const { app } = makeServerToolsApp({
    snapshot: makeSnapshot([], [cInline, cEndTurn, cBlind]),
    detailByCase: {
      'case-inline-ui': detailInline,
      'case-endturn-ui': detailEndTurn,
      'case-blind-inline-ui': detailBlind,
    },
  });
  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  findTrigger(findCaseCard(root, 'case-inline-ui')).click();
  await tick();
  const membersSec = root.findAll((n) => n.getAttribute('data-testid') === 'case-members')[0];
  assert.ok(membersSec);
  const chips = membersSec.findAll((n) => n.className.includes('ov-case-member-chip'));
  assert.equal(chips.length, 8);
  assert.ok(nodeText(chips[0]).includes('轮内直连: 已禁用'), '成员 inlinePeer=false 应优先显示已禁用');
  assert.ok(nodeText(chips[1]).includes('轮内直连: 请求开启'), '无运行记录且 inlinePeer=true 不应误报开启');
  assert.equal(nodeText(chips[2]).includes('轮内直连'), false, '无运行记录且 inlinePeer=null 不应误报');
  assert.ok(nodeText(chips[3]).includes('轮内直连: 开启'), '应选取 updatedAt 最新的 Run 且 inlinePeerActive=true 展示开启');
  assert.ok(nodeText(chips[4]).includes('轮内直连: 关闭'), '最新 Run execution.inlinePeer=false 应展示关闭');
  assert.ok(nodeText(chips[5]).includes('轮内直连: 关闭'), 'inlinePeerActive=false 应优先于预设 inlinePeer=true 显示关闭');
  assert.ok(nodeText(chips[6]).includes('轮内直连: 请求开启'), '缺少 inlinePeerActive（如预检失败）时仅显示请求开启，不误报开启');
  assert.equal(nodeText(chips[6]).includes('轮内直连: 开启'), false, '缺少 inlinePeerActive 时绝不得误报已开启');
  assert.equal(nodeText(chips[7]).includes('轮内直连: 开启'), false, 'canAsk=[] 绝不得误报开启');

  findTrigger(findCaseCard(root, 'case-endturn-ui')).click();
  await tick();
  const etPanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-endturn-ui')[0];
  const etSec = etPanel.findAll((n) => n.getAttribute('data-testid') === 'case-members')[0];
  assert.ok(etSec);
  const etText = nodeText(etSec);
  assert.equal(etText.includes('轮内直连: 开启'), false, 'peerMode=end_turn 绝不得误报开启');
  assert.ok(etText.includes('轮内直连: 关闭'), 'peerMode=end_turn 应显示关闭');

  findTrigger(findCaseCard(root, 'case-blind-inline-ui')).click();
  await tick();
  const brPanel = root.findAll((n) => n.getAttribute('data-case-detail') === 'case-blind-inline-ui')[0];
  const brSec = brPanel.findAll((n) => n.getAttribute('data-testid') === 'case-members')[0];
  assert.ok(brSec);
  const brText = nodeText(brSec);
  assert.equal(brText.includes('轮内直连: 开启'), false, '盲审期间（无 inlinePeerActive）绝不得误报开启');
  assert.ok(brText.includes('轮内直连: 盲审期间关闭'), '盲审期间无 inlinePeerActive 时应显示盲审期间关闭');

  cleanup();
});

test('10. 回归 N1：gpt-expert 改绑 hermes-acp 且缺 Hermes 时不误报未检测到 Codex', async () => {
  const { root: rootRebound, doc: docRebound } = makeFakeDom();
  const winRebound = makeResizableWin(1200);
  const { app: appRebound } = makeServerToolsApp({
    snapshot: makeSnapshot([], [], {
      workers: [
        { id: 'worker', adapter: 'agy-acp', enabled: true },
        { id: 'gpt-expert', adapter: 'hermes-acp', enabled: true, available: false, memoryScope: 'case' },
      ],
    }),
  });
  const cleanupRebound = await mountBoard({ app: appRebound, root: rootRebound, doc: docRebound, win: winRebound });
  await tick();
  assert.equal(
    rootRebound.findAll((n) => n.getAttribute('data-testid') === 'gpt-worker-notice').length,
    0,
    'gpt-expert 已改绑 hermes-acp 时不得误报未检测到 Codex',
  );
  assert.equal(
    rootRebound.findAll((n) => n.getAttribute('data-testid') === 'hermes-worker-notice').length,
    1,
    '应正常展示 Hermes 不可用提示',
  );
  cleanupRebound();

  const { root: rootCodex, doc: docCodex } = makeFakeDom();
  const winCodex = makeResizableWin(1200);
  const { app: appCodex } = makeServerToolsApp({
    snapshot: makeSnapshot([], [], {
      workers: [
        { id: 'worker', adapter: 'agy-acp', enabled: true },
        { id: 'gpt-expert', adapter: 'codex-gpt', enabled: true, available: false },
      ],
    }),
  });
  const cleanupCodex = await mountBoard({ app: appCodex, root: rootCodex, doc: docCodex, win: winCodex });
  await tick();
  assert.equal(
    rootCodex.findAll((n) => n.getAttribute('data-testid') === 'gpt-worker-notice').length,
    1,
    'gpt-expert 仍绑定 codex-gpt 且不可用时应正常提示未检测到 Codex',
  );
  cleanupCodex();
});

test('11. 回归：exit.anchor 数组字段等值不同引用时多次列表刷新不重复拉取详情', async () => {
  const { root, doc } = makeFakeDom();
  const win = makeResizableWin(1200);
  const makeAnchorCase = () =>
    makeCase({
      caseId: 'c-anchor-eq',
      template: 'review_loop',
      state: 'waiting',
      reason: 'ask_human',
      revision: 4,
      segment: 1,
      updatedAt: 1700000020000,
      exit: {
        class: 'waiting',
        reason: 'ask_human',
        segment: 1,
        revision: 4,
        suggestedActions: ['resume'],
        unresolvedRunIds: [],
        anchor: {
          stage: 'review',
          questionPostIds: [11, 12],
          askerMemberIds: ['rev-a', 'rev-b'],
        },
      },
    });
  let detailCalls = 0;
  const { app } = makeServerToolsApp({
    snapshot: makeSnapshot([], [makeAnchorCase()]),
    extra: {
      onList: () => ok(makeSnapshot([], [makeAnchorCase()])),
      onDetail: (req) => {
        detailCalls += 1;
        return ok(makeCaseDetail(makeAnchorCase(), { caseId: req.arguments.caseId }));
      },
    },
  });

  const cleanup = await mountBoard({ app, root, doc, win });
  await tick();

  findTrigger(findCaseCard(root, 'c-anchor-eq')).click();
  await tick(20);
  assert.equal(detailCalls, 1, '首次展开应拉取 1 次详情');

  const refreshBtn = root.findAll((n) => n.tagName === 'BUTTON' && n.getAttribute('data-action') === 'refresh')[0];
  assert.ok(refreshBtn);
  for (let i = 0; i < 3; i += 1) {
    refreshBtn.click();
    await tick(20);
  }
  assert.equal(detailCalls, 1, '连续 3 次等值但独立数组引用的列表刷新不得重复触发详情查询');

  cleanup();
});
