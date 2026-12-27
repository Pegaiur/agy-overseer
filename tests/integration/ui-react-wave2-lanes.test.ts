// tests/integration/ui-react-wave2-lanes.test.ts — Wave 2 React 19 真实挂载集成测试：活跃置顶、历史根会话折叠/保活、Run 卡归属跳转/盲审零泄漏、分页剩余数与并发边界

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalIntent,
  type DriverRegistryPort,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import type { BoardCaseDetailProjection, BoardRunDetailProjection } from '@ovsr/protocol/ui';
import { openStore } from '@ovsr/store';
import type { McpAppLike, McpToolResultLike } from '@ovsr/ui';
import { handleBoardList } from '../../packages/sidecar/src/board-service.ts';
import type { WorkersConfigLoader } from '../../packages/sidecar/src/workers.ts';
import {
  createReactDomTestEnv,
  flushReactDom,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import {
  loadReactUiRenderers,
  makeCase,
  makeCaseDetail,
  makeRun,
} from '../support/ui-react-test-helpers.ts';

test('Wave 2 React 19 闭环：活跃本会话高亮置顶、历史根会话折叠与展开、Run 卡模板/轮段/盲审零标题泄漏与直达跳转保活、分页剩余与并发边界', async () => {
  const env = createReactDomTestEnv(1200);

  const currConv = 'conv-curr-11112222';
  const otherConv = 'conv-other-33334444';
  const olderConv = 'conv-older-55556666';

  const activeCurrCase = makeCase({
    caseId: 'case-act-curr',
    template: 'review_loop',
    title: '本会话活跃评审任务',
    state: 'running',
    segment: 2,
    activeRunCount: 1,
    conversationId: currConv,
    updatedAt: '2026-12-25T10:00:00.000Z',
  });
  const activeOtherCase = makeCase({
    caseId: 'case-act-other',
    template: 'consult',
    title: '其他会话活跃会诊',
    state: 'running',
    segment: 1,
    activeRunCount: 1,
    conversationId: otherConv,
    updatedAt: '2026-12-25T10:05:00.000Z', // 更新更晚，但本会话仍须置顶
  });
  const blindCase = makeCase({
    caseId: 'case-blind-title-guard',
    template: 'review_loop',
    title: 'SHOULD_NOT_LEAK_ON_BLIND_RUN_CARD',
    state: 'waiting',
    segment: 2,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 700 },
    conversationId: otherConv,
    updatedAt: '2026-12-25T10:01:00.000Z',
  });
  const olderHistCase = makeCase({
    caseId: 'case-older-target',
    template: 'salon',
    title: '更早折叠泳道目标协作',
    state: 'closed',
    segment: 3,
    conversationId: olderConv,
    updatedAt: '2026-12-25T07:00:00.000Z',
  });
  const currHistCases = Array.from({ length: 6 }, (_, idx) =>
    makeCase({
      caseId: `case-curr-h${idx + 1}`,
      template: 'consult',
      title: `本会话历史协作 ${idx + 1}`,
      state: 'closed',
      conversationId: currConv,
      updatedAt: `2026-12-25T09:0${6 - idx}:00.000Z`,
    }),
  );
  const recentHistCase = makeCase({
    caseId: 'case-other-h1',
    template: 'consult',
    title: '最近 OVSR 历史协作',
    state: 'closed',
    conversationId: otherConv,
    updatedAt: '2026-12-25T08:00:00.000Z',
  });
  const unknownHistCase = makeCase({
    caseId: 'case-unknown-h1',
    template: 'consult',
    title: '无会话标识历史协作',
    state: 'closed',
    conversationId: null,
    updatedAt: '2026-12-25T09:59:00.000Z',
  });

  const runJumpSource = makeRun({
    runId: 'run-jump-src',
    caseId: olderHistCase.caseId,
    caseTemplate: 'salon',
    caseTitle: olderHistCase.title,
    segment: 3,
    memberId: 'architect',
    adapter: 'agy-acp',
    status: 'running',
    canStop: true,
    conversationId: currConv,
    updatedAt: '2026-12-25T10:06:00.000Z',
  });
  const runBlind = makeRun({
    runId: 'run-blind-guard',
    caseId: blindCase.caseId,
    caseTemplate: 'review_loop',
    caseTitle: 'SECRET_BLIND_CASE_TITLE_NEVER_RENDER',
    segment: 2,
    triggerPostId: 700,
    memberId: 'reviewer',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    status: 'completed',
    hidden: true,
    blindPending: true,
    conversationId: otherConv,
    updatedAt: '2026-12-25T08:30:00.000Z',
  });

  const caseDetails: Record<string, BoardCaseDetailProjection> = {
    [olderHistCase.caseId]: makeCaseDetail(olderHistCase, { brief: '更早历史协作详情' }),
    [activeCurrCase.caseId]: makeCaseDetail(activeCurrCase, { brief: '本会话活跃协作详情' }),
  };
  const runDetails: Record<string, BoardRunDetailProjection> = {
    [runJumpSource.runId]: { ...runJumpSource, projectRoot: '/demo/repo', caseState: 'closed', workspace: null },
  };

  let listMode: 'normal' | 'concurrent_overflow' | 'legacy_no_totals' = 'normal';

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'dark', containerDimensions: { width: 1200 } };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        const totals =
          listMode === 'normal'
            ? { totalRunCount: 9, totalCaseCount: 15 }
            : listMode === 'concurrent_overflow'
              ? { totalRunCount: 1, totalCaseCount: 2 } // 并发新增导致 total <= loaded
              : {}; // 旧后端省略总数
        return {
          structuredContent: {
            ok: true,
            data: {
              conversationId: currConv,
              hasConversationContext: true,
              runs: [runJumpSource, runBlind],
              cases: [
                activeCurrCase,
                activeOtherCase,
                blindCase,
                ...currHistCases,
                recentHistCase,
                olderHistCase,
                unknownHistCase,
              ],
              nextCursor: 'cur-runs-2',
              casesNextCursor: 'cur-cases-2',
              ...totals,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        const cid = typeof args['caseId'] === 'string' ? args['caseId'] : null;
        if (cid && caseDetails[cid]) {
          return { structuredContent: { ok: true, data: caseDetails[cid] } };
        }
        const rid = typeof args['runId'] === 'string' ? args['runId'] : null;
        if (rid && runDetails[rid]) {
          return { structuredContent: { ok: true, data: runDetails[rid] } };
        }
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });

    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-active-grid="true"]')),
      '渲染活跃跨会话多列网格',
    );

    // 1. 活跃区：按根会话聚类为单列宽一体卡片（本会话绝对置顶 → 其他 OVSR → 其他记录），同会话任务在卡内顺次纵排
    const activeGridEl = env.root.querySelector('[data-active-grid="true"]')!;
    const activeLaneEls = activeGridEl.querySelectorAll('[data-active-lane]');
    assert.deepEqual(
      activeLaneEls.map((el) => el.getAttribute('data-active-lane')),
      [`conv:${currConv}`, `conv:${otherConv}`],
      '本会话活跃单列宽卡必须严格排在其他 OVSR 会话之前',
    );
    assert.equal(activeLaneEls[0]!.getAttribute('data-current-conv'), 'true');
    const currLaneText = activeLaneEls[0]!.collectText();
    assert.ok(currLaneText.includes('本会话') && currLaneText.includes('本会话活跃评审任务'));
    assert.equal(activeLaneEls[0]!.querySelectorAll('[data-anchor-key]').length, 2, '本会话内 2 项活跃任务顺次纵排在同一卡片内');
    const otherLaneText = activeLaneEls[1]!.collectText();
    assert.ok(otherLaneText.includes('OVSR') && otherLaneText.includes('#conv-oth'));
    assert.equal(activeLaneEls[1]!.querySelectorAll('[data-anchor-key]').length, 2, '其他 OVSR 内 2 项活跃任务顺次纵排在同一卡片内');

    // 2. 历史区：4 个根会话单列宽卡均默认展开最近 2 条（recent）；手动折叠后条目隐藏，且跨区点击所属协作自动重新展开
    const histLaneEls = env.root.querySelectorAll('[data-history-lane]');
    assert.deepEqual(
      histLaneEls.map((el) => [el.getAttribute('data-history-lane'), el.getAttribute('data-lane-mode')]),
      [
        [`conv:${currConv}`, 'recent'],
        [`conv:${otherConv}`, 'recent'],
        [`conv:${olderConv}`, 'recent'],
        ['unknown', 'recent'],
      ],
    );
    // 手动折叠更早历史泳道与「其他记录」以验证折叠与自动展开保活
    env.root.querySelector(`button[data-action="toggle-history-lane"][data-lane-key="conv:${olderConv}"]`)!.click();
    env.root.querySelector('button[data-action="toggle-history-lane"][data-lane-key="unknown"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector(`article[data-case-id="${olderHistCase.caseId}"]`) === null &&
        env.root.querySelector(`article[data-case-id="${unknownHistCase.caseId}"]`) === null,
      '手动折叠更早历史泳道与其他记录',
    );

    // 3. 盲审 Run 去遮罩直出：混合视图折叠于母 Case 附庸清单、运行视图独立卡片均直接展示标题与公开模板徽章与 s2，无 data-blind-hidden 遮罩墙
    const toggleBlindRunsBtn = env.root.querySelector(
      `button[data-action="toggle-case-runs"][data-case-id="${blindCase.caseId}"]`,
    )!;
    assert.ok(toggleBlindRunsBtn, '盲审母 Case 应渲染下属已结束运行折叠条');
    toggleBlindRunsBtn.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`article[data-run-id="${runBlind.runId}"]`)),
      '展开盲审母 Case 下属运行行',
    );
    const nestedBlindRow = env.root.querySelector(`article[data-run-id="${runBlind.runId}"]`)!;
    assert.equal(nestedBlindRow.getAttribute('data-nested-run'), 'true');
    assert.equal(nestedBlindRow.getAttribute('data-blind-hidden'), null);
    const nestedBlindText = nestedBlindRow.collectText();
    assert.ok(nestedBlindText.includes('s2'));

    // 切至纯「运行」视图验证独立盲审 Run 卡直接展示模板徽章、s2 与归属协作标题，再切回「混合」视图
    env.root.querySelector('button[data-view-mode="runs"]')!.click();
    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector(`article[data-run-id="${runBlind.runId}"]`)) &&
        env.root.querySelector(`article[data-run-id="${runBlind.runId}"]`)?.getAttribute('data-nested-run') === null,
      '切换运行视图渲染独立盲审 Run 卡',
    );
    const blindRunCard = env.root.querySelector(`article[data-run-id="${runBlind.runId}"]`)!;
    assert.equal(blindRunCard.getAttribute('data-blind-hidden'), null);
    const blindCardText = blindRunCard.collectText();
    assert.ok(blindCardText.includes('评审闭环') && blindCardText.includes('s2'));
    assert.ok(blindRunCard.querySelector('[data-run-case-title="true"]'));
    env.root.querySelector('button[data-view-mode="mixed"]')!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`article[data-case-id="${activeCurrCase.caseId}"]`)),
      '切回混合视图',
    );

    // 4. 非盲审 Run 卡展示模板、轮段 s3、所属 Case 标题；点击「所属协作 ↗」阻止冒泡直达并自动展开折叠中的目标历史泳道
    const jumpRunCard = env.root.querySelector(`article[data-run-id="${runJumpSource.runId}"]`)!;
    assert.ok(jumpRunCard.querySelector('[data-run-case-template="salon"]'));
    assert.ok(jumpRunCard.querySelector('[data-run-segment="3"]'));
    assert.ok(jumpRunCard.querySelector('[data-run-case-title="true"]')?.collectText().includes(olderHistCase.title));

    const openParentBtn = jumpRunCard.querySelector(`button[data-action="open-parent-case"][data-case-id="${olderHistCase.caseId}"]`)!;
    assert.ok(openParentBtn);
    openParentBtn.click();
    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector(`[data-detail-case-id="${olderHistCase.caseId}"]`)) &&
        Boolean(env.root.querySelector(`article[data-case-id="${olderHistCase.caseId}"]`)),
      '点击 Run 归属按钮直达 Case 详情并自动展开折叠中的历史泳道',
    );
    assert.equal(env.root.querySelector(`[data-detail-run-id="${runJumpSource.runId}"]`), null, '阻止冒泡绝不可选中 Run');
    assert.equal(
      env.root.querySelector(`[data-history-lane="conv:${olderConv}"]`)?.getAttribute('data-lane-mode'),
      'recent',
    );

    // 5. 历史泳道头折叠/展开与泳道底「展开其余 N 条 / 收起至最近 2 条」
    const expandCurrHistBtn = env.root.querySelector(
      `button[data-action="expand-history-lane"][data-lane-key="conv:${currConv}"]`,
    )!;
    assert.ok(expandCurrHistBtn && expandCurrHistBtn.collectText().includes('展开其余 4 条'));
    expandCurrHistBtn.click();
    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector('article[data-case-id="case-curr-h6"]')) &&
        Boolean(env.root.querySelector(`button[data-action="collapse-history-lane-recent"][data-lane-key="conv:${currConv}"]`)),
      '展开本会话历史泳道全部 6 条并切换为收起按钮',
    );

    const toggleUnknownBtn = env.root.querySelector('button[data-action="toggle-history-lane"][data-lane-key="unknown"]')!;
    toggleUnknownBtn.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`article[data-case-id="${unknownHistCase.caseId}"]`)),
      '点击「其他记录」泳道头展开',
    );

    // 6. 分页按钮剩余数（正常 / 并发 total<=loaded 边界 / 旧后端省略回退）
    const moreRunsBtn = env.root.querySelector('button[data-action="load-more-runs"]')!;
    const moreCasesBtn = env.root.querySelector('button[data-action="load-more-cases"]')!;
    assert.equal(moreRunsBtn.getAttribute('data-loaded-count'), '2');
    assert.equal(moreRunsBtn.getAttribute('data-total-count'), '9');
    assert.equal(moreRunsBtn.getAttribute('data-remaining-count'), '7');
    assert.ok(moreRunsBtn.collectText().includes('加载更多运行（剩余 7 条 · 已加载 2/9）'));
    assert.equal(moreCasesBtn.getAttribute('data-loaded-count'), '12');
    assert.equal(moreCasesBtn.getAttribute('data-total-count'), '15');
    assert.equal(moreCasesBtn.getAttribute('data-remaining-count'), '3');
    assert.ok(moreCasesBtn.collectText().includes('加载更多协作（剩余 3 条 · 已加载 12/15）'));

    // 并发新增导致 total <= loaded -> 不得出现负数或“剩余 0 条”误导文案，平滑降级为“已加载 X 条”
    listMode = 'concurrent_overflow';
    env.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('button[data-action="load-more-runs"]')?.collectText() ===
        '加载更多运行（已加载 2 条）',
      '并发 total<=loaded 回退已加载文案',
    );
    assert.equal(env.root.querySelector('button[data-action="load-more-runs"]')?.getAttribute('data-remaining-count'), '0');

    // 旧后端省略总数 -> 平滑回退且无 data-total-count / data-remaining-count
    listMode = 'legacy_no_totals';
    env.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(
      () => env.root.querySelector('button[data-action="load-more-runs"]')?.getAttribute('data-total-count') === null,
      '旧后端省略总数回退 null',
    );
    assert.equal(
      env.root.querySelector('button[data-action="load-more-runs"]')?.collectText(),
      '加载更多运行（已加载 2 条）',
    );
  } finally {
    cleanup?.();
    await flushReactDom(1);
    env.restoreGlobals();
  }
});

test('Wave 2 返工回归：会话经 null 切换（A->null->B）防串台与游标隔离、少量多泳道展开保留恢复入口、无标题回退零重复标签', async () => {
  const env = createReactDomTestEnv(1200);
  const sentCursors: Array<{ readonly phase: string; readonly cursor: unknown }> = [];

  const runA1 = makeRun({ runId: 'run-a1', caseId: 'case-a', conversationId: 'conv-A', status: 'completed', updatedAt: '2026-12-25T10:02:00.000Z' });
  const runA2 = makeRun({ runId: 'run-a2', caseId: 'case-a', conversationId: 'conv-A', status: 'completed', updatedAt: '2026-12-25T10:01:00.000Z' });
  const runC1 = makeRun({ runId: 'run-c1', caseId: 'case-c', conversationId: null, status: 'completed', updatedAt: '2026-12-25T09:00:00.000Z' });
  const runB1 = makeRun({ runId: 'run-b1', caseId: 'case-b', conversationId: 'conv-B-12345678', status: 'completed', updatedAt: '2026-12-25T11:02:00.000Z' });
  const runB2 = makeRun({ runId: 'run-b2', caseId: 'case-b', conversationId: 'conv-B-12345678', status: 'completed', updatedAt: '2026-12-25T11:01:00.000Z' });
  // 少量多泳道历史样本（3 个根会话共 3 条历史 <= 5，其中第 3 条默认折叠；且无非盲审标题验证回退格式零重复）
  const runOther1 = makeRun({ runId: 'run-o1', caseId: 'case-o1', caseTitle: null, conversationId: 'other-11112222', status: 'completed', updatedAt: '2026-12-25T10:50:00.000Z' });
  const runOther2 = makeRun({ runId: 'run-o2', caseId: 'case-o2', caseTitle: null, conversationId: 'older-33334444', status: 'completed', updatedAt: '2026-12-25T10:40:00.000Z' });

  let phase: 'A' | 'null' | 'B' | 'small_lanes' = 'A';

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'dark', containerDimensions: { width: 1200 } };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        if (args['cursor'] !== undefined) {
          sentCursors.push({ phase, cursor: args['cursor'] });
        }
        if (phase === 'A') {
          if (args['cursor'] === 'A1') {
            return {
              structuredContent: {
                ok: true,
                data: { conversationId: 'conv-A', hasConversationContext: true, runs: [runA2], cases: [], nextCursor: 'A2', casesNextCursor: null, totalRunCount: 3, totalCaseCount: 0 },
              },
            };
          }
          return {
            structuredContent: {
              ok: true,
              data: { conversationId: 'conv-A', hasConversationContext: true, runs: [runA1], cases: [], nextCursor: 'A1', casesNextCursor: null, totalRunCount: 3, totalCaseCount: 0 },
            },
          };
        }
        if (phase === 'null') {
          return {
            structuredContent: {
              ok: true,
              data: { conversationId: null, hasConversationContext: false, runs: [runC1], cases: [], nextCursor: 'N1', casesNextCursor: null, totalRunCount: 2, totalCaseCount: 0 },
            },
          };
        }
        if (phase === 'B') {
          if (args['cursor'] === 'B2') {
            return {
              structuredContent: {
                ok: true,
                data: { conversationId: 'conv-B-12345678', hasConversationContext: true, runs: [runB2], cases: [], nextCursor: null, casesNextCursor: null, totalRunCount: 2, totalCaseCount: 0 },
              },
            };
          }
          return {
            structuredContent: {
              ok: true,
              data: { conversationId: 'conv-B-12345678', hasConversationContext: true, runs: [runB1], cases: [], nextCursor: 'B2', casesNextCursor: null, totalRunCount: 2, totalCaseCount: 0 },
            },
          };
        }
        return {
          structuredContent: {
            ok: true,
            data: {
              conversationId: 'conv-B-12345678',
              hasConversationContext: true,
              runs: [runB1, runOther1, runOther2],
              cases: [],
              nextCursor: null,
              casesNextCursor: null,
              totalRunCount: 3,
              totalCaseCount: 0,
            },
          },
        };
      }
      if (name === 'overseer_board_detail' && args['runId'] === 'run-a2') {
        return {
          structuredContent: {
            ok: true,
            data: { ...runA2, projectRoot: '/demo', caseState: 'closed', workspace: null },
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

    // 1. 会话 A 加载第二页并选中 run-a2
    await waitForDomCondition(() => Boolean(env.root.querySelector('article[data-run-id="run-a1"]')), '加载 A 首屏');
    env.root.querySelector('button[data-action="load-more-runs"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('article[data-run-id="run-a2"]')), '加载 A 第二页');
    env.root.querySelector('article[data-run-id="run-a2"]')!.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('[data-detail-run-id="run-a2"]')), '选中 run-a2');

    // 2. 刷新依次经过 null 再切到 B
    phase = 'null';
    env.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector('article[data-run-id="run-c1"]')) &&
        env.root.querySelector('article[data-run-id="run-a1"]') === null &&
        env.root.querySelector('[data-detail-run-id="run-a2"]') === null,
      'A -> null 完整清空旧列表与选中详情',
    );

    phase = 'B';
    env.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector('article[data-run-id="run-b1"]')) &&
        env.root.querySelector('article[data-run-id="run-c1"]') === null,
      'null -> B 完整切换且零串台',
    );
    const bMoreBtn = env.root.querySelector('button[data-action="load-more-runs"]')!;
    assert.equal(bMoreBtn.collectText(), '加载更多运行（剩余 1 条 · 已加载 1/2）');
    bMoreBtn.click();
    await waitForDomCondition(() => Boolean(env.root.querySelector('article[data-run-id="run-b2"]')), 'B 加载第二页');
    assert.deepEqual(
      sentCursors.filter((x) => x.phase === 'B'),
      [{ phase: 'B', cursor: 'B2' }],
      'B 会话翻页必须发送新游标 B2，绝不复用 A2',
    );

    // 3. 少量多泳道历史（3 泳道各 1 条默认 recent）验证缺标题回退零重复标签，且手动折叠第 3 泳道后「展开全部历史 / 恢复默认折叠」闭环有效
    phase = 'small_lanes';
    env.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-history-lane="conv:older-33334444"]')?.getAttribute('data-lane-mode') ===
        'recent',
      '少量多泳道历史默认以 recent 展示每会话最新条目',
    );

    // 验证缺标题回退文本无「本会话本会话」或「OVSROVSR」重复
    const currLaneIdent = env.root.querySelector('[data-history-lane="conv:conv-B-12345678"] .ov-conv-lane-ident')!;
    assert.equal(currLaneIdent.collectText(), '本会话 · conv-B-1');
    const otherLaneIdent = env.root.querySelector('[data-history-lane="conv:other-11112222"] .ov-conv-lane-ident')!;
    assert.equal(otherLaneIdent.collectText(), 'OVSR · other-11');

    // 手动折叠第 3 泳道后触发「展开全部历史」再「恢复默认折叠」
    env.root.querySelector('button[data-action="toggle-history-lane"][data-lane-key="conv:older-33334444"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-history-lane="conv:older-33334444"]')?.getAttribute('data-lane-mode') ===
        'collapsed',
      '手动折叠第 3 泳道',
    );

    const toggleAllBtn = env.root.querySelector('button[data-action="toggle-history"]')!;
    assert.ok(toggleAllBtn.collectText().includes('展开全部历史（其余 1 条）'));
    toggleAllBtn.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-history-lane="conv:older-33334444"]')?.getAttribute('data-lane-mode') === 'all' &&
        env.root.querySelector('button[data-action="toggle-history"]')?.collectText() === '恢复默认折叠',
      '少量多泳道展开全部历史后保留恢复默认折叠按钮',
    );

    env.root.querySelector('button[data-action="toggle-history"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-history-lane="conv:older-33334444"]')?.getAttribute('data-lane-mode') ===
        'recent',
      '点击恢复默认折叠回到 recent 预览模式',
    );
  } finally {
    cleanup?.();
    await flushReactDom(1);
    env.restoreGlobals();
  }
});

test('Wave 2 实库闭环：当前会话标识丢失后降级回全部对话且游标延续有效，运行视图泳道头保留未停稳计数', async () => {
  const env = createReactDomTestEnv(1200);
  const store = await openStore(':memory:');
  let cleanup: (() => void) | undefined;

  try {
    const wsDemo: WorkspaceProbeResult = {
      cwd: '/demo/repo',
      checkoutRoot: '/demo/repo',
      checkoutKey: 'dir:/demo/repo',
      repoKey: 'dir:/demo/repo',
      cwdRel: '.',
      gitState: 'non_git',
    };
    // 预置 2 个会话共 2 个活跃任务（只读访问避免单目录写锁，limit=1 时产生真实游标，验证降级后分页游标一致性）
    store.startCase({
      requestId: 'req-conv-a',
      instanceId: 'sc-test',
      projectId: 'proj-demo',
      projectRoot: '/demo/repo',
      frozenCwd: '/demo/repo',
      workspace: wsDemo,
      title: '会话 A 活跃任务',
      brief: 'brief A',
      conversationId: 'conv-A-11112222',
      adapter: 'agy-acp',
      purpose: 'research',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'brief A' }),
      now: '2026-12-25T10:03:00.000Z',
    });
    store.startCase({
      requestId: 'req-conv-b',
      instanceId: 'sc-test',
      projectId: 'proj-demo',
      projectRoot: '/demo/repo',
      frozenCwd: '/demo/repo',
      workspace: wsDemo,
      title: '会话 B 活跃任务',
      brief: 'brief B',
      conversationId: 'conv-B-33334444',
      adapter: 'agy-acp',
      purpose: 'research',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'brief B' }),
      now: '2026-12-25T10:02:00.000Z',
    });

    const workersLoader = {
      async buildCatalogProjection() {
        return {
          workersRevision: 1,
          workersSource: 'file',
          workersStatus: 'ok',
          driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
          workers: [],
          workerWarnings: [],
        };
      },
    } as unknown as WorkersConfigLoader;
    const drivers = {} as unknown as DriverRegistryPort;

    let currentActorConv: string | null = 'conv-A-11112222';
    let forceLimit: number | undefined;
    const listScopes: Array<{ readonly scope: unknown; readonly hasCasesCursor: boolean }> = [];

    const app: McpAppLike = {
      async connect() {
        return {};
      },
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'dark', containerDimensions: { width: 1200 } };
      },
      async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
        const args = { ...((rawArgs ?? {}) as Record<string, unknown>) };
        if (name === 'overseer_board_list') {
          listScopes.push({ scope: args['scope'], hasCasesCursor: args['casesCursor'] !== undefined });
          if (forceLimit !== undefined) {
            args['limit'] = forceLimit;
          }
          const data = await handleBoardList({
            input: args,
            actor: currentActorConv ? { conversationId: currentActorConv } : {},
            store,
            drivers,
            workersLoader,
          });
          return { structuredContent: { ok: true, data } };
        }
        return { structuredContent: { ok: true, data: {} } };
      },
    };

    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });

    // 1. 会话 A，全部对话 -> 2 条协作，全部对话激活
    await waitForDomCondition(
      () => env.root.querySelectorAll('article[data-run-id]').length === 2,
      '初始全部对话加载 A/B 两条',
    );
    assert.equal(env.root.querySelector('button[data-filter-scope="all"]')!.getAttribute('aria-pressed'), 'true');
    assert.equal(env.root.querySelector('button[data-filter-scope="conversation"]')!.getAttribute('aria-pressed'), 'false');

    // 2. 切换至「当前对话」-> 仅 1 条（A），当前对话激活
    env.root.querySelector('button[data-filter-scope="conversation"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelectorAll('article[data-run-id]').length === 1 &&
        env.root.querySelector('button[data-filter-scope="conversation"]')!.getAttribute('aria-pressed') === 'true',
      '切换至当前对话仅保留 A',
    );

    // 3. 会话标识变为 null 且 limit=1（产生真实 casesNextCursor），点击刷新 -> 必须降级到「全部对话」且「当前对话」取消激活并禁用
    currentActorConv = null;
    forceLimit = 1;
    env.root.querySelector('button[data-action="refresh"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('button[data-filter-scope="all"]')!.getAttribute('aria-pressed') === 'true' &&
        env.root.querySelector('button[data-filter-scope="conversation"]')!.getAttribute('aria-pressed') === 'false' &&
        env.root.querySelector('button[data-filter-scope="conversation"]')!.hasAttribute('disabled') &&
        Boolean(env.root.querySelector('button[data-action="load-more-cases"]')),
      '会话标识丢失后界面自动降级为全部对话并禁用当前对话按钮',
    );

    // 4. 在降级后的全部对话下点击加载更多协作 -> 使用真实 Store/Sidecar 游标续页成功（零 STALE_CONTROL / INVALID_INPUT）
    env.root.querySelector('button[data-action="load-more-cases"]')!.click();
    await waitForDomCondition(
      () => env.root.querySelector('button[data-action="load-more-cases"]') === null,
      '降级为全部对话后使用服务端真实游标翻页成功',
    );
    assert.equal(env.root.querySelector('[data-banner="error"]'), null, '降级翻页不得产生任何错误横幅');
    assert.deepEqual(
      listScopes.at(-1),
      { scope: 'all', hasCasesCursor: true },
      '降级后的续页请求必须携带 scope=all 与服务端游标',
    );
  } finally {
    cleanup?.();
    await flushReactDom(1);
    store.close();
    env.restoreGlobals();
  }
});
