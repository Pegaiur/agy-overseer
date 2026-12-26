// tests/integration/ui-react-wave4-hardening.test.ts — Wave 4 React 19 集成测试（activityText、原始诊断展示与盲审二次屏蔽、轻重投影保护 Diff 与自动刷新）

import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardRunDetailProjection, BoardRunProjection } from '@ovsr/protocol/ui';
import {
  createBoardController,
  createInitialBoardState,
  type McpAppLike,
  type McpToolResultLike,
} from '@ovsr/ui';
import {
  createReactDomTestEnv,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import {
  loadReactUiRenderers,
  makeCase,
  makeCaseDetail,
  makeRun,
} from '../support/ui-react-test-helpers.ts';

test('Wave 4 加固 1：RunDetailView 渲染非盲审当前活动与原始诊断（含无 stopEvidence 场景），盲审二次屏蔽零泄漏且占位红框零按钮', async () => {
  const ui = await loadReactUiRenderers();
  const state = createInitialBoardState();
  state.isWideLayout = true;
  const controller = createBoardController({ app: {}, state, onRender: () => {}, isDisposed: () => false });

  const diagRun: BoardRunDetailProjection = {
    ...makeRun({
      runId: 'run-win-diag',
      caseId: 'case-win-diag',
      status: 'unknown',
      reason: 'descendants_unverified',
      releasedAt: null,
      activityText: '进程树强杀后等待人工核实退出',
      result: {
        originalStatus: 'blocked',
        originalReason: 'interaction_unavailable',
        diagnosticMessage: 'Windows taskkill /T /F 返回退出码 0，无法证明子进程已退出。',
        stopEvidence: {
          protocolStop: 'cancelled',
          forced: true,
          killExit: 0,
          exitSeen: true,
          closeSeen: false,
          residualRisk: 'descendants_unverified',
        },
      },
    }),
    projectRoot: '/demo/repo',
    caseState: 'waiting',
    workspace: null,
  };
  const blindDiagRun: BoardRunDetailProjection = {
    ...diagRun,
    id: 'run-win-blind',
    runId: 'run-win-blind',
    hidden: true,
    blindPending: true,
    visibilityReason: 'blind_review_pending',
    activityText: 'SECRET_BLIND_ACTIVITY',
    result: {
      originalStatus: 'blocked',
      originalReason: 'SECRET_BLIND_ORIG_REASON',
      diagnosticMessage: 'SECRET_BLIND_DIAG_MSG',
      stopEvidence: { protocolStop: 'cancelled', forced: true, killExit: 0, exitSeen: true, closeSeen: false, residualRisk: 'descendants_unverified' },
    },
  };
  const noStopEvDiagRun: BoardRunDetailProjection = {
    ...makeRun({
      runId: 'run-diag-only',
      caseId: 'case-win-diag',
      status: 'unknown',
      reason: 'missing_terminal_frame',
      activityText: '无停稳证据仍展示诊断说明',
      result: {
        originalStatus: 'failed',
        originalReason: 'stdout_eof',
        diagnosticMessage: '已送达 prompt 但未收到终帧。',
      },
    }),
    projectRoot: '/demo/repo',
    caseState: 'waiting',
    workspace: null,
  };
  const occCase = makeCase({
    caseId: 'case-win-diag',
    state: 'waiting',
    reason: 'descendants_unverified',
    unresolvedRunIds: ['run-win-diag'],
    exit: { class: 'fault', reason: 'descendants_unverified', suggestedActions: ['release', 'close'] },
  });

  state.cases = [occCase];
  state.caseDetails.set(
    occCase.caseId,
    makeCaseDetail(occCase, {
      runs: [{ runId: 'run-win-diag', memberId: 'author', adapter: 'hermes-acp', status: 'unknown', releasedAt: null }],
    }),
  );
  state.runs = [diagRun, blindDiagRun, noStopEvDiagRun];
  state.runDetails.set(diagRun.runId, diagRun);
  state.runDetails.set(blindDiagRun.runId, blindDiagRun);
  state.runDetails.set(noStopEvDiagRun.runId, noStopEvDiagRun);

  // 1. 非盲审 unknown 诊断 + 当前活动渲染
  state.selected = { kind: 'run', id: diagRun.runId };
  state.activeRunTab = 'overview';
  state.stateVersion += 1;
  const html = ui.renderBoardApp(controller);
  assert.ok(html.includes('当前活动'));
  assert.ok(html.includes('data-field="activity-text"') && html.includes('进程树强杀后等待人工核实退出'));
  assert.ok(html.includes('data-section="run-diagnostics"'));
  assert.ok(html.includes('原始状态') && html.includes('已阻断 (blocked)'));
  assert.ok(html.includes('原始原因') && html.includes('interaction_unavailable'));
  assert.ok(html.includes('诊断说明') && html.includes('Windows taskkill /T /F 返回退出码 0'));

  // 2. 无 stopEvidence 仅诊断信息时仍渲染诊断说明
  state.selected = { kind: 'run', id: noStopEvDiagRun.runId };
  state.stateVersion += 1;
  const diagOnlyHtml = ui.renderBoardApp(controller);
  assert.ok(diagOnlyHtml.includes('data-section="run-diagnostics"'));
  assert.ok(diagOnlyHtml.includes('已送达 prompt 但未收到终帧。'));

  // 3. 盲审隐藏 Run 二次屏蔽：严禁渲染 activityText 与任何原始诊断字段
  state.selected = { kind: 'run', id: blindDiagRun.runId };
  state.stateVersion += 1;
  const blindHtml = ui.renderBoardApp(controller);
  assert.ok(blindHtml.includes('data-blind-masked="true"'));
  for (const secret of [
    'SECRET_BLIND_ACTIVITY',
    'SECRET_BLIND_ORIG_REASON',
    'SECRET_BLIND_DIAG_MSG',
    'data-field="activity-text"',
    'data-section="run-diagnostics"',
    'data-section="stop-evidence"',
  ]) {
    assert.equal(blindHtml.includes(secret), false, `盲审隐藏 Run 严禁渲染 ${secret}`);
  }

  // 4. Case 占位区 .ov-case-occupancy 保持零 <button>
  state.selected = { kind: 'case', id: occCase.caseId };
  state.stateVersion += 1;
  const caseHtml = ui.renderBoardApp(controller);
  const occSection = /<section[^>]*data-occupancy-section="true"[^>]*>([\s\S]*?)<\/section>/.exec(caseHtml);
  assert.ok(occSection);
  assert.equal(occSection[1]!.includes('<button'), false);
});

test('Wave 4 加固 2：真实挂载轮询中轻投影 diffBytes:0 不误藏有效 Diff，且 Run activityText 与 Case 多活跃子 Run 推进自动刷新详情', async () => {
  const env = createReactDomTestEnv(1200);
  const detailCalls: Array<Record<string, unknown>> = [];

  let listPollPhase = 1;
  const runDoneBase: BoardRunProjection = makeRun({
    runId: 'run-diff-keep',
    caseId: 'case-diff-keep',
    status: 'completed',
    hasDiff: true,
    diffBytes: 0,
    diffPath: '/demo/diff.patch',
    updatedAt: '2026-12-26T01:00:00.000Z',
    result: {
      reviewBasis: {
        kind: 'frozen',
        filesPath: '/demo/files.json',
        diffPath: '/demo/diff.patch',
        hasChanges: true,
        changedCount: 0,
        addedCount: 0,
        deletedCount: 0,
      },
    },
  });
  const caseLive = makeCase({
    caseId: 'case-live-agg',
    state: 'running',
    revision: 2,
    segment: 1,
    activeRunCount: 2,
    updatedAt: '2026-12-26T01:00:00.000Z',
  });
  const child1 = makeRun({
    runId: 'run-child-1',
    caseId: 'case-live-agg',
    status: 'running',
    endedAt: null,
    canStop: true,
    updatedAt: '2026-12-26T01:00:00.000Z',
    activityText: 'step-A1',
  });
  const child2 = makeRun({
    runId: 'run-child-2',
    caseId: 'case-live-agg',
    status: 'running',
    endedAt: null,
    canStop: true,
    updatedAt: '2026-12-26T01:00:00.000Z',
    activityText: 'step-B1',
  });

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
        const doneItem: BoardRunProjection =
          listPollPhase >= 2
            ? { ...runDoneBase, updatedAt: '2026-12-26T01:02:00.000Z', diffBytes: 0, worktreeState: 'unchecked' }
            : runDoneBase;
        const c1Item: BoardRunProjection =
          listPollPhase >= 3 ? { ...child1, activityText: 'step-A2' } : child1;
        const c2Item: BoardRunProjection =
          listPollPhase >= 4 ? { ...child2, activityText: 'step-B2' } : child2;
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-w4h',
              conversationId: 'conv-w4h',
              runs: [doneItem, c1Item, c2Item],
              cases: [caseLive],
              nextCursor: null,
              casesNextCursor: null,
              hasConversationContext: true,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        detailCalls.push(args);
        if (args['runId'] === 'run-diff-keep') {
          return {
            structuredContent: {
              ok: true,
              data: {
                ...runDoneBase,
                updatedAt: '2026-12-26T01:02:00.000Z',
                diffBytes: 1280,
                worktreeState: 'available',
                projectRoot: '/demo/repo',
                caseState: 'closed',
                workspace: null,
              },
            },
          };
        }
        if (args['runId'] === 'run-child-1') {
          const text = listPollPhase >= 3 ? 'step-A2' : 'step-A1';
          return {
            structuredContent: {
              ok: true,
              data: {
                ...child1,
                activityText: text,
                projectRoot: '/demo/repo',
                caseState: 'running',
                workspace: null,
              },
            },
          };
        }
        if (args['caseId'] === 'case-live-agg') {
          return {
            structuredContent: {
              ok: true,
              data: makeCaseDetail(caseLive, {
                runs: [
                  { ...child1, activityText: listPollPhase >= 3 ? 'step-A2' : 'step-A1' },
                  { ...child2, activityText: listPollPhase >= 4 ? 'step-B2' : 'step-B1' },
                ],
              }),
            },
          };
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
      () => Boolean(env.root.querySelector('article[data-run-id="run-diff-keep"]')),
      '渲染 run-diff-keep',
    );
    env.root.querySelector('article[data-run-id="run-diff-keep"]')!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-detail-run-id="run-diff-keep"]')),
      '选中 run-diff-keep',
    );
    env.root.querySelector('button[data-run-tab="diff"]')!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('button[data-action="load-diff"]')),
      'Diff Tab 处于 diff_viewer 模式',
    );

    // 轮询返回 updatedAt 前进但 diffBytes=0 的轻投影 -> Diff Tab 仍保留 diff_viewer，绝不误判空补丁
    listPollPhase = 2;
    env.win.fireIntervals(3_000);
    await waitForDomCondition(
      () => env.root.collectText().includes('1.3 KiB') || env.root.collectText().includes('1280'),
      '保留已核验 diffBytes',
    );
    assert.ok(env.root.querySelector('button[data-action="load-diff"]'), '轻投影 diffBytes:0 绝不得隐藏有效 Diff 入口');

    // 选中 running 子 Run，仅 activityText 变更（updatedAt 不变）-> 触发详情刷新并更新页面展示
    env.root.querySelector('article[data-run-id="run-child-1"]')!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-field="activity-text"]')?.collectText() === 'step-A1',
      '展示初始 activityText step-A1',
    );
    const runChildCallsBefore = detailCalls.filter((c) => c['runId'] === 'run-child-1').length;
    listPollPhase = 3;
    env.win.fireIntervals(3_000);
    await waitForDomCondition(
      () =>
        detailCalls.filter((c) => c['runId'] === 'run-child-1').length > runChildCallsBefore &&
        env.root.querySelector('[data-field="activity-text"]')?.collectText() === 'step-A2',
      'activityText 变更触发 Run 详情刷新',
    );

    // 选中母 Case，仅子 Run run-child-2 activityText 变更（母 Case 未变）-> 触发 Case 详情刷新
    env.root.querySelector('article[data-case-id="case-live-agg"]')!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-detail-case-id="case-live-agg"]')),
      '选中 case-live-agg',
    );
    const caseCallsBefore = detailCalls.filter((c) => c['caseId'] === 'case-live-agg').length;
    listPollPhase = 4;
    env.win.fireIntervals(3_000);
    await waitForDomCondition(
      () => detailCalls.filter((c) => c['caseId'] === 'case-live-agg').length > caseCallsBefore,
      '子 Run 活动推进触发 Case 详情刷新',
    );
  } finally {
    cleanup?.();
    env.restoreGlobals();
  }
});
