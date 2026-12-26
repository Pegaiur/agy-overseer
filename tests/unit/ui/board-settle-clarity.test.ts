// tests/unit/ui/board-settle-clarity.test.ts — Track C（K-04 & K-05）纯单测：停控谓词、中文原因与零反查、LiveTime、4 档泳道排序、建议芯片分离与旧 retry 归一

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SUGGESTED_ACTION_LABELS,
  type BoardCaseDetailProjection,
  type BoardRunDetailProjection,
} from '@ovsr/protocol/ui';
import {
  createBoardController,
  createInitialBoardState,
  deriveCaseDeliverySummary,
  formatDeliveryAttemptReason,
  formatUnavailableReviewBasisReason,
  type McpAppLike,
  type McpToolResultLike,
} from '@ovsr/ui';
import { BLIND_MASK_NOTICE } from '../../../packages/ui/src/blind-visibility.ts';
import { deriveBoardLanes } from '../../../packages/ui/src/conversation-lanes.ts';
import {
  canStopCase,
  extractSuggestedActions,
  formatLocalDateTime,
  resolveCaseExitDisplay,
} from '../../../packages/ui/src/formatters.ts';
import {
  DELIVERY_REASON_LABELS,
  UNAVAILABLE_REASON_LABELS,
  formatCaseExitReasonLabel,
  formatCaseExitSummary,
  formatCaseStateLabel,
  formatRunCardSummary,
  formatRunReasonLabel,
} from '../../../packages/ui/src/reason-labels.ts';
import {
  loadReactUiRenderers,
  makeCase,
  makeCaseDetail,
  makePost,
  makeRun,
} from '../../support/ui-react-test-helpers.ts';

test('K-04：canStopCase 唯一权威谓词与 stopCase 控制器门禁（绝不回退尾页陈旧 running Run）', async () => {
  assert.equal(canStopCase({ state: 'running', activeRunCount: 0 }), true);
  assert.equal(canStopCase({ state: 'running', activeRunCount: 2 }), true);
  assert.equal(canStopCase({ state: 'waiting', activeRunCount: 1 }), true);
  assert.equal(canStopCase({ state: 'waiting', activeRunCount: 0 }), false);
  assert.equal(canStopCase({ state: 'closed', activeRunCount: 0 }), false);
  assert.equal(canStopCase({ state: 'closed', activeRunCount: 3 }), false);

  const stopCalls: Array<Record<string, unknown>> = [];
  const detailCalls: string[] = [];

  const zeroActiveWaiting = makeCase({
    caseId: 'case-wait-zero',
    state: 'waiting',
    revision: 3,
    activeRunCount: 0,
    unresolvedRunIds: ['run-unk-1'],
    exit: { class: 'fault', reason: 'run_unknown', suggestedActions: ['release', 'close'] },
  });
  const missingRevCase = makeCase({
    caseId: 'case-missing-rev',
    state: 'waiting',
    revision: 0,
    activeRunCount: 1,
  });
  const activeWaiting = makeCase({
    caseId: 'case-wait-active',
    state: 'waiting',
    revision: 5,
    activeRunCount: 1,
  });

  const app: McpAppLike = {
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              cases: [zeroActiveWaiting, missingRevCase, activeWaiting],
              // 尾页故意残留属于 case-wait-zero 的陈旧 running Run，严禁误触发停止
              runs: [
                makeRun({
                  runId: 'run-stale-tail',
                  caseId: 'case-wait-zero',
                  status: 'running',
                  canStop: true,
                }),
              ],
            },
          },
        };
      }
      if (name === 'overseer_board_detail' && typeof args['caseId'] === 'string') {
        detailCalls.push(args['caseId']);
        if (args['caseId'] === 'case-missing-rev') {
          // 刷新后权威详情变为零活跃 waiting -> 重新按 canStopCase 判定必须早退禁停
          return {
            structuredContent: {
              ok: true,
              data: makeCaseDetail(
                makeCase({
                  caseId: 'case-missing-rev',
                  state: 'waiting',
                  revision: 4,
                  activeRunCount: 0,
                }),
              ),
            },
          };
        }
        return {
          structuredContent: {
            ok: true,
            data: makeCaseDetail(activeWaiting),
          },
        };
      }
      if (name === 'overseer_stop') {
        stopCalls.push(args);
        return { structuredContent: { ok: true, data: { stopped: true } } };
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const state = createInitialBoardState();
  state.hasServerTools = true;
  const controller = createBoardController({
    app,
    state,
    onRender: () => {},
    isDisposed: () => false,
  });
  await controller.refreshList();

  // 1. 零活跃 waiting（即使带 unresolvedRunIds 且尾页缓存存在陈旧 running Run）直接早退，零 RPC
  await controller.stopCase('case-wait-zero');
  assert.equal(stopCalls.length, 0, '零活跃 waiting Case 严禁回退缓存尾页 runs 发出 overseer_stop');
  assert.equal(detailCalls.length, 0, '已知零活跃 waiting 无需额外拉详情');

  // 2. 缺失 revision 时刷新详情后若变为零活跃 waiting，重新按 canStopCase 判定并早退不发 stop
  await controller.stopCase('case-missing-rev');
  assert.deepEqual(detailCalls, ['case-missing-rev']);
  assert.equal(stopCalls.length, 0, '刷新详情后零活跃 waiting 必须早退禁停');

  // 3. waiting 且 activeRunCount > 0 正常发出 overseer_stop
  await controller.stopCase('case-wait-active');
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0]!['caseId'], 'case-wait-active');
  assert.equal(stopCalls[0]!['expectedRevision'], 5);
});

test('K-05：reason-labels 单源中文映射、同态子因拼接、盲审零反查与 formatRunCardSummary 四态规则', () => {
  // review-basis.ts 与 reason-labels.ts 共用唯一字典，保留原导出行为
  assert.equal(
    formatUnavailableReviewBasisReason('missing_baseline_commit'),
    UNAVAILABLE_REASON_LABELS['missing_baseline_commit'],
  );
  assert.equal(
    formatDeliveryAttemptReason('rework_no_change'),
    DELIVERY_REASON_LABELS['rework_no_change'],
  );
  assert.equal(formatCaseStateLabel('waiting'), '等待处理');
  assert.equal(formatCaseStateLabel('custom_state'), 'custom_state');
  assert.equal(formatCaseExitReasonLabel('unknown_token_xyz'), 'unknown_token_xyz');
  assert.equal(formatRunReasonLabel('unknown_run_reason'), 'unknown_run_reason');

  // 异常出口含服务端已验证 triggerRunReason -> 拼出「主因 · 具体子因」与 rawTitle
  const blockedWithSub = formatCaseExitSummary(
    makeCase({
      caseId: 'c-blk',
      state: 'waiting',
      exit: {
        class: 'fault',
        reason: 'run_blocked',
        triggerRunId: 'r-blk',
        triggerRunStatus: 'blocked',
        triggerRunReason: 'interaction_unavailable',
      },
    }),
  )!;
  assert.equal(blockedWithSub.text, '子运行被阻断 · 需人工交互或权限未放行');
  assert.equal(blockedWithSub.rawTitle, 'run_blocked (interaction_unavailable)');

  // 服务端省略 triggerRunReason（盲审隐藏或异态不匹配）-> 仅显示主因，零前端反查
  const blockedWithoutSub = formatCaseExitSummary(
    makeCase({
      caseId: 'c-blk-blind',
      state: 'waiting',
      exit: {
        class: 'fault',
        reason: 'run_blocked',
        triggerRunId: 'r-hidden',
      },
    }),
  )!;
  assert.equal(blockedWithoutSub.text, '子运行被阻断');
  assert.equal(blockedWithoutSub.triggerReasonLabel, null);
  assert.equal(blockedWithoutSub.rawTitle, 'run_blocked');

  // 非异常出口不拼接 triggerRunReason；running 返回 null
  const convergedExit = formatCaseExitSummary(
    makeCase({
      caseId: 'c-conv',
      state: 'waiting',
      exit: {
        class: 'converged',
        reason: 'consult_gathered',
        triggerRunReason: 'end_turn',
      },
    }),
  )!;
  assert.equal(convergedExit.text, '会诊意见已汇齐');
  assert.equal(convergedExit.rawTitle, 'consult_gathered');
  assert.equal(formatCaseExitSummary(makeCase({ caseId: 'c-run', state: 'running' })), null);

  // formatRunCardSummary 四态规则
  assert.equal(
    formatRunCardSummary(
      makeRun({
        runId: 'r-blind',
        status: 'failed',
        reason: 'SECRET_REASON',
        activityText: 'SECRET_ACT',
        preview: 'SECRET_PREVIEW',
      }),
      true,
    ),
    BLIND_MASK_NOTICE,
  );
  assert.equal(
    formatRunCardSummary(
      makeRun({
        runId: 'r-active',
        status: 'running',
        activityText: '正在运行全量单测',
        preview: '旧预览',
      }),
      false,
    ),
    '正在运行全量单测',
  );
  assert.equal(
    formatRunCardSummary(
      makeRun({
        runId: 'r-done',
        status: 'completed',
        activityText: '执行完成',
        preview: '已完成 K-04/K-05 实现并通过回归',
      }),
      false,
    ),
    '已完成 K-04/K-05 实现并通过回归',
  );
  assert.equal(
    formatRunCardSummary(
      makeRun({
        runId: 'r-done-empty',
        status: 'completed',
        activityText: 'GPT 回复已完成',
        preview: '   ',
      }),
      false,
    ),
    'GPT 回复已完成',
  );
  assert.equal(
    formatRunCardSummary(
      makeRun({
        runId: 'r-blocked',
        status: 'blocked',
        reason: 'interaction_unavailable',
        activityText: '已阻塞',
        preview: '需放行目录写入权限',
      }),
      false,
    ),
    '需人工交互或权限未放行 · 需放行目录写入权限',
  );
  assert.equal(
    formatRunCardSummary(
      makeRun({
        runId: 'r-failed-generic',
        status: 'failed',
        reason: 'artifact_write_failed',
        activityText: '执行失败',
        preview: '执行失败',
      }),
      false,
    ),
    '本地产物写入失败',
  );
  assert.equal(
    formatRunCardSummary(
      makeRun({
        runId: 'r-failed-no-reason',
        status: 'failed',
        reason: null,
        activityText: '自定义异常活动',
        preview: null,
      }),
      false,
    ),
    '自定义异常活动',
  );
});

test('K-05：extractSuggestedActions 兼容旧 retry -> resume 与 review-basis-delivery 优先读 sourceRunId 且盲审不回填', () => {
  const normalized = extractSuggestedActions(
    makeCase({
      caseId: 'c-legacy-retry',
      state: 'waiting',
      exit: {
        class: 'fault',
        reason: 'run_failed',
        suggestedActions: ['query_detail', 'retry', 'close', 'retry'],
      },
    }),
  );
  assert.deepEqual(normalized, [
    { action: 'resume', label: SUGGESTED_ACTION_LABELS.resume },
    { action: 'close', label: SUGGESTED_ACTION_LABELS.close },
  ]);

  // review-basis-delivery 优先匹配 anchor.sourceRunId（无 deliveryPostId）
  const cMain = makeCase({ caseId: 'c-deliv-src', template: 'review_loop', state: 'waiting' });
  const detail: BoardCaseDetailProjection = makeCaseDetail(cMain, {
    currentV: 0,
    posts: [
      makePost(10, cMain.caseId, 'delivery', { effective: false, stage: 'rework', cycle: 1 }, {
        fromMember: 'author',
        sourceRunId: 'run-rework-src',
      }),
      makePost(11, cMain.caseId, 'control', {
        exit: {
          class: 'needs_ruling',
          reason: 'rework_no_change',
          anchor: { stage: 'rework', sourceRunId: 'run-rework-src', triggerRunId: 'run-other' },
        },
      }),
    ],
    runs: [
      { runId: 'run-rework-src', memberId: 'author', adapter: 'agy-acp', status: 'completed' },
    ],
  });
  const summary = deriveCaseDeliverySummary({ compact: cMain, full: detail });
  assert.equal(summary?.latestIneffectiveAttempt?.reason, 'rework_no_change');

  // 若 anchor.sourceRunId 属于盲审隐藏 Run，严禁回填其原因
  const cBlind = makeCase({
    caseId: 'c-deliv-blind',
    template: 'review_loop',
    state: 'waiting',
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 20 },
  });
  const blindDetail: BoardCaseDetailProjection = makeCaseDetail(cBlind, {
    currentV: 0,
    posts: [
      makePost(20, cBlind.caseId, 'question', { independentReview: true }),
      makePost(21, cBlind.caseId, 'delivery', { effective: false }, {
        fromMember: 'reviewer',
        sourceRunId: 'run-blind-deliv',
      }),
      makePost(22, cBlind.caseId, 'control', {
        exit: {
          class: 'needs_ruling',
          reason: 'SECRET_BLIND_DELIVERY_REASON',
          anchor: { stage: 'review', sourceRunId: 'run-blind-deliv' },
        },
      }),
    ],
    runs: [
      {
        runId: 'run-blind-deliv',
        memberId: 'reviewer',
        adapter: 'agy-acp',
        triggerPostId: 20,
        status: 'completed',
      },
    ],
  });
  const blindSummary = deriveCaseDeliverySummary({ compact: cBlind, full: blindDetail });
  assert.equal(blindSummary?.latestIneffectiveAttempt?.blindHidden, true);
  assert.equal(blindSummary?.latestIneffectiveAttempt?.reason, null);
});

test('A-06：entryPriorityRank 4 档泳道排序（需处置 waiting=0 -> running=1 -> 静默 waiting=2 -> 历史=3）', () => {
  const conv = 'conv-rank-4tier';
  const cases = [
    // 时间戳刻意倒置：静默 waiting 最新，需处置 fault 最旧，验证优先级严格高于时间
    makeCase({
      caseId: 'c-conv-quiet',
      template: 'consult',
      state: 'waiting',
      activeRunCount: 0,
      unresolvedRunIds: [],
      conversationId: conv,
      exit: { class: 'converged', reason: 'consult_gathered' },
      updatedAt: '2026-12-26T10:06:00.000Z',
    }),
    makeCase({
      caseId: 'c-int-quiet',
      template: 'salon',
      state: 'waiting',
      activeRunCount: 0,
      unresolvedRunIds: [],
      conversationId: conv,
      exit: { class: 'interrupted', reason: 'paused' },
      updatedAt: '2026-12-26T10:05:00.000Z',
    }),
    makeCase({
      caseId: 'c-running',
      template: 'review_loop',
      state: 'running',
      activeRunCount: 1,
      conversationId: conv,
      updatedAt: '2026-12-26T10:04:00.000Z',
    }),
    makeCase({
      caseId: 'c-conv-with-unk',
      template: 'consult',
      state: 'waiting',
      activeRunCount: 0,
      unresolvedRunIds: ['run-unk-escalated'],
      conversationId: conv,
      exit: { class: 'converged', reason: 'consult_gathered' },
      updatedAt: '2026-12-26T10:03:00.000Z',
    }),
    makeCase({
      caseId: 'c-needs-ruling',
      template: 'review_loop',
      state: 'waiting',
      activeRunCount: 0,
      conversationId: conv,
      exit: { class: 'needs_ruling', reason: 'ask_human' },
      updatedAt: '2026-12-26T10:02:00.000Z',
    }),
    makeCase({
      caseId: 'c-fault',
      template: 'review_loop',
      state: 'waiting',
      activeRunCount: 0,
      conversationId: conv,
      exit: { class: 'fault', reason: 'run_blocked' },
      updatedAt: '2026-12-26T10:01:00.000Z',
    }),
    makeCase({
      caseId: 'c-closed-hist',
      template: 'consult',
      state: 'closed',
      activeRunCount: 0,
      conversationId: conv,
      exit: { class: 'converged', reason: 'consult_gathered' },
      updatedAt: '2026-12-26T10:07:00.000Z',
      closedAt: '2026-12-26T10:07:00.000Z',
    }),
  ];

  for (const viewMode of ['mixed', 'cases'] as const) {
    const lanes = deriveBoardLanes({
      runs: [],
      cases,
      filters: { scope: 'all', viewMode, projectId: '', adapter: '', status: '', threadId: '' },
      selected: null,
      conversationId: conv,
      showAllHistory: false,
    });
    assert.deepEqual(
      lanes.activeLanes[0]!.entries.map((e) => e.id),
      ['c-conv-with-unk', 'c-needs-ruling', 'c-fault', 'c-running', 'c-conv-quiet', 'c-int-quiet'],
      `${viewMode} 视图必须严格遵守 4 档排序：需处置 waiting -> running -> 静默 waiting`,
    );
    assert.deepEqual(
      lanes.historyLanes[0]!.entries.map((e) => e.id),
      ['c-closed-hist'],
      `${viewMode} 视图历史终态单独落入历史泳道`,
    );
  }
});

test('A-05 / C-03 / B-05(UI)：LiveTime「前缀于」与 title、静态芯片与详情按钮分离、零活跃停控隐藏及盲审 Run 详情零 reason 泄漏', async () => {
  const ui = await loadReactUiRenderers();
  const state = createInitialBoardState();
  state.isWideLayout = true;
  const nowIso = '2026-12-26T03:38:14.000Z';
  const liveClock = ui.createLiveClock(Date.parse(nowIso));

  const faultCase = makeCase({
    caseId: 'case-ui-fault',
    template: 'review_loop',
    state: 'waiting',
    activeRunCount: 0,
    updatedAt: nowIso,
    exit: {
      class: 'fault',
      reason: 'run_blocked',
      triggerRunId: 'run-ui-blk',
      triggerRunStatus: 'blocked',
      triggerRunReason: 'interaction_unavailable',
      suggestedActions: ['retry', 'close'],
    },
  });
  // 数据字段原值保持「阻断」，不破坏既有契约
  assert.equal(resolveCaseExitDisplay(faultCase)?.timePrefix, '阻断');

  const blindRunDetail: BoardRunDetailProjection = {
    ...makeRun({
      runId: 'run-ui-blind-secret',
      caseId: faultCase.caseId,
      status: 'failed',
      reason: 'SECRET_BLIND_REASON_TOKEN',
      hidden: true,
      blindPending: true,
      visibilityReason: 'blind_review_pending',
      preview: 'SECRET_BLIND_PREVIEW_TOKEN',
    }),
    projectRoot: '/demo/repo',
    caseState: 'waiting',
    workspace: null,
  };

  state.cases = [faultCase];
  state.caseDetails.set(faultCase.caseId, makeCaseDetail(faultCase));
  state.runs = [blindRunDetail];
  state.runDetails.set(blindRunDetail.runId, blindRunDetail);
  state.selected = { kind: 'case', id: faultCase.caseId };
  state.stateVersion += 1;

  const controller = createBoardController({
    app: {},
    state,
    onRender: () => {},
    isDisposed: () => false,
  });

  // 1. 混合视图 + Case 详情：LiveTime「阻断于」、完整本地 title、列表静态 .ov-suggested-chip、详情 .ov-suggested-btn、零红停按钮
  const caseHtml = ui.renderBoardApp(controller, liveClock);
  const fullLocal = formatLocalDateTime(nowIso)!;
  assert.ok(caseHtml.includes('data-time-prefix="阻断"'), '保留原始 data-time-prefix 数据属性');
  assert.ok(caseHtml.includes(`title="阻断于 ${fullLocal}"`), 'LiveTime 必须挂载完整本地日期时间 title');
  assert.match(caseHtml, />阻断于 \d{2}:\d{2}:\d{2}</, 'LiveTime 有前缀时必须渲染为「阻断于 HH:MM:SS」');
  assert.ok(caseHtml.includes('子运行被阻断 · 需人工交互或权限未放行'));
  assert.ok(caseHtml.includes('title="run_blocked (interaction_unavailable)"'));
  assert.ok(caseHtml.includes('class="ov-badge ov-suggested-chip" data-suggested-action="resume"'));
  assert.ok(caseHtml.includes('class="ov-badge ov-suggested-btn" data-suggested-action="resume"'));
  assert.equal(caseHtml.includes('ov-suggested-badge'), false, '不再使用旧虚线混合类名 ov-suggested-badge');
  assert.equal(caseHtml.includes('data-action="stop-case"'), false, '零活跃 waiting 列表卡严禁渲染 stop-case');
  assert.equal(caseHtml.includes('data-action="detail-stop-case"'), false, '零活跃 waiting 详情严禁渲染 detail-stop-case');

  // 2. 切换到仅协作视图（CaseCardItem）：同样满足零红停与静态芯片
  state.filters = { ...state.filters, viewMode: 'cases' };
  state.stateVersion += 1;
  const casesOnlyHtml = ui.renderBoardApp(controller, liveClock);
  assert.ok(casesOnlyHtml.includes('class="ov-badge ov-suggested-chip" data-suggested-action="resume"'));
  assert.equal(casesOnlyHtml.includes('data-action="stop-case"'), false);

  // 3. 选中盲审隐藏 Run 详情：严禁在正文、摘要或 title 透出隐藏 run.reason
  state.selected = { kind: 'run', id: blindRunDetail.runId };
  state.stateVersion += 1;
  const blindRunHtml = ui.renderBoardApp(controller, liveClock);
  assert.ok(blindRunHtml.includes('data-blind-masked="true"'));
  assert.ok(blindRunHtml.includes('已失败'));
  assert.equal(blindRunHtml.includes('SECRET_BLIND_REASON_TOKEN'), false, '盲审隐藏 Run 严禁泄漏 reason');
  assert.equal(blindRunHtml.includes('SECRET_BLIND_PREVIEW_TOKEN'), false, '盲审隐藏 Run 严禁泄漏 preview');
});

test('盲审补测：陈旧尾页 running Run 不得在 mixed 视图把静默 waiting 提升至 running 之上，且未生效交付原因回退中文映射', () => {
  const conv = 'conv-stale-rank';
  const quietWaitingCase = makeCase({
    caseId: 'c-quiet-stale-tail',
    template: 'consult',
    state: 'waiting',
    activeRunCount: 0,
    unresolvedRunIds: [],
    conversationId: conv,
    exit: { class: 'converged', reason: 'consult_gathered' },
    updatedAt: '2026-12-26T10:20:00.000Z',
  });
  const liveRunningCase = makeCase({
    caseId: 'c-live-running',
    template: 'review_loop',
    state: 'running',
    activeRunCount: 1,
    conversationId: conv,
    updatedAt: '2026-12-26T10:10:00.000Z',
  });
  // 模拟尾页滞留的陈旧 running Run 仍挂在已收敛零活跃 Case 下
  const staleTailRun = makeRun({
    runId: 'run-stale-tail-running',
    caseId: quietWaitingCase.caseId,
    status: 'running',
    conversationId: conv,
    updatedAt: '2026-12-26T10:25:00.000Z',
  });

  for (const viewMode of ['mixed', 'cases'] as const) {
    const lanes = deriveBoardLanes({
      runs: [staleTailRun],
      cases: [quietWaitingCase, liveRunningCase],
      filters: { scope: 'all', viewMode, projectId: '', adapter: '', status: '', threadId: '' },
      selected: null,
      conversationId: conv,
      showAllHistory: false,
    });
    assert.deepEqual(
      lanes.activeLanes[0]!.entries.map((e) => e.id),
      [liveRunningCase.caseId, quietWaitingCase.caseId],
      `${viewMode} 视图必须统一按权威 activeRunCount 分档，陈旧尾页 running Run 不可将静默 waiting 升到 running 之上`,
    );
  }

  // 未生效交付原因：优先既有交付字典，再回退单源 Run 原因中文映射，未知码原样保留
  assert.equal(formatDeliveryAttemptReason('rework_no_change'), DELIVERY_REASON_LABELS.rework_no_change);
  assert.equal(formatDeliveryAttemptReason('interaction_unavailable'), formatRunReasonLabel('interaction_unavailable'));
  assert.equal(formatDeliveryAttemptReason('unknown_custom_token'), 'unknown_custom_token');
});
