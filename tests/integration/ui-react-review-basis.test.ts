// tests/integration/ui-react-review-basis.test.ts — Wave 2 React 19 真实挂载集成测试（ReviewBasis 三态概览、Diff 顶部条与三路分流、Case 交付摘要与盲审零泄漏）

import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BoardCaseDetailProjection,
  BoardRunDetailProjection,
} from '@ovsr/protocol/ui';
import type { McpAppLike, McpToolResultLike } from '@ovsr/ui';
import {
  createReactDomTestEnv,
  waitForDomCondition,
} from '../support/react-dom-env.ts';
import {
  loadReactUiRenderers,
  makeCase,
  makeCaseDetail,
  makePost,
  makeRun,
} from '../support/ui-react-test-helpers.ts';

const SAMPLE_UNIFIED_DIFF = [
  'diff --git a/packages/ui/src/review-basis.ts b/packages/ui/src/review-basis.ts',
  'index 1111111..2222222 100644',
  '--- a/packages/ui/src/review-basis.ts',
  '+++ b/packages/ui/src/review-basis.ts',
  '@@ -1,2 +1,3 @@',
  ' export const a = 1;',
  '-export const b = 2;',
  '+export const b = 3;',
].join('\n');

test('Wave 2 React 集成：RunDetailView 概览/Diff 顶部条/0B 补丁三路分流/hasDiff+unavailable 零重复披露 + CaseDetailView 交付摘要/来源直达/盲审零泄漏', async () => {
  const env = createReactDomTestEnv(1280);

  // 1. direct 写运行（live write）与 direct 只读运行（live read）
  const runLiveWrite = makeRun({
    runId: 'run-rb-live-w',
    caseId: 'case-rb-main',
    memberId: 'author',
    access: 'write',
    isolation: 'direct',
    hasDiff: false,
    diffBytes: 0,
    diffPath: null,
    result: {
      reviewBasis: {
        kind: 'live',
        workspaceId: 'ws-main',
        scope: ['packages/ui/src'],
        note: '直接修改主工作区，请核实现场。',
      },
    },
  });
  const runLiveRead = makeRun({
    runId: 'run-rb-live-r',
    caseId: 'case-rb-main',
    memberId: 'reviewer',
    adapter: 'codex-gpt',
    purpose: 'consult',
    access: 'read',
    isolation: 'direct',
    hasDiff: false,
    diffBytes: 0,
    diffPath: null,
    result: {
      reviewBasis: {
        kind: 'live',
        workspaceId: 'ws-main',
        scope: ['docs/specs'],
        note: '只读核查现场。',
      },
    },
  });

  // 2. worktree 冻结 0 B diff.patch（仅未追踪新增 + 越界 + 裁剪缺口）
  const runFrozen0b = makeRun({
    runId: 'run-rb-frz-0b',
    caseId: 'case-rb-main',
    memberId: 'author',
    access: 'write',
    isolation: 'worktree',
    hasDiff: true,
    diffBytes: 0,
    diffPath: '/demo/runs/run-rb-frz-0b/diff.patch',
    changedCount: 0,
    addedCount: 1,
    deletedCount: 0,
    result: {
      reviewBasis: {
        kind: 'frozen',
        filesPath: '/demo/runs/run-rb-frz-0b/files.json',
        diffPath: '/demo/runs/run-rb-frz-0b/diff.patch',
        hasChanges: true,
        changedCount: 0,
        addedCount: 1,
        deletedCount: 0,
        outOfScopeCount: 1,
        scopeGapsCount: 1,
      },
      manifest: {
        changed: [],
        added: ['packages/ui/src/new-file.ts'],
        deleted: [],
        addedFiles: [
          { path: 'packages/ui/src/new-file.ts', frozenPath: 'added/new-file.ts', truncated: false, bytes: 2048 },
        ],
        outOfScope: ['scripts/extra.ts'],
        scopeGaps: [
          {
            kind: 'rename',
            oldPath: 'old/x.ts',
            newPath: 'packages/ui/src/new-file.ts',
            oldInScope: false,
            newInScope: true,
            direction: 'out_to_in',
            reason: '跨范围重命名',
          },
        ],
      },
    },
  });

  // 3. unavailable（comparison_diff_truncated）+ hasDiff=true（保留 DiffViewer 且不重复展开路径列表）
  const runUnavailTrunc = makeRun({
    runId: 'run-rb-ua-trunc',
    caseId: 'case-rb-main',
    memberId: 'author',
    access: 'write',
    isolation: 'worktree',
    hasDiff: true,
    diffBytes: Buffer.byteLength(SAMPLE_UNIFIED_DIFF, 'utf8'),
    diffPath: '/demo/runs/run-rb-ua-trunc/diff.patch',
    changedCount: 1,
    addedCount: 0,
    deletedCount: 0,
    result: {
      reviewBasis: {
        kind: 'unavailable',
        reason: 'comparison_diff_truncated',
      },
      manifest: {
        changed: ['packages/ui/src/review-basis.ts'],
        added: [],
        deleted: [],
        addedFiles: [],
        outOfScope: ['UNIQUE_OOS_TOKEN_42.md'],
        scopeGaps: [
          {
            kind: 'copy',
            oldPath: 'a/UNIQUE_GAP_OLD.ts',
            newPath: 'packages/ui/src/UNIQUE_GAP_NEW.ts',
            oldInScope: false,
            newInScope: true,
            direction: 'out_to_in',
            reason: '跨范围复制',
          },
        ],
        diffTruncated: true,
      },
    },
  });

  // 4. 盲审隐藏 Run（含敏感 reviewBasis）
  const runBlindSecret = makeRun({
    runId: 'run-rb-blind-sec',
    caseId: 'case-rb-blind',
    segment: 2,
    triggerPostId: 500,
    memberId: 'rev-blind',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    hidden: true,
    blindPending: true,
    visibilityReason: 'blind_review_pending',
    hasDiff: false,
    diffBytes: 0,
    diffPath: null,
    result: {
      reviewBasis: {
        kind: 'unavailable',
        reason: 'SECRET_BLIND_RUN_REASON',
      },
    },
  });

  // Cases: 1) review_loop 含有效交付 + 未生效交付尝试；2) consult 无交付不渲染空卡片；3) 盲审 Case（公开作者交付 + 缺失 hidden 盲审交付）
  const caseMain = makeCase({
    caseId: 'case-rb-main',
    template: 'review_loop',
    title: 'Wave 2 交付摘要主案',
    state: 'waiting',
    segment: 2,
    reason: 'rework_no_change',
  });
  const caseMainDetail: BoardCaseDetailProjection = {
    ...makeCaseDetail(caseMain, {
      members: [{ id: 'author', role: 'author', access: 'write', adapter: 'agy-acp' }],
      posts: [
        makePost(
          101,
          caseMain.caseId,
          'delivery',
          {
            runId: runFrozen0b.runId,
            stage: 'implement',
            cycle: 0,
            status: 'completed',
            effective: true,
            reviewBasis: runFrozen0b.result!['reviewBasis'],
          },
          { segment: 1, fromMember: 'author', sourceRunId: runFrozen0b.runId },
        ),
        makePost(
          102,
          caseMain.caseId,
          'delivery',
          {
            runId: runUnavailTrunc.runId,
            stage: 'rework',
            cycle: 1,
            status: 'completed',
            effective: false,
            reviewBasis: {
              kind: 'frozen',
              filesPath: '/demo/f2',
              diffPath: '/demo/d2',
              hasChanges: false,
              changedCount: 1,
              addedCount: 1,
              deletedCount: 0,
              comparedToRunId: runFrozen0b.runId,
            },
          },
          { segment: 2, fromMember: 'author', sourceRunId: runUnavailTrunc.runId },
        ),
        makePost(
          103,
          caseMain.caseId,
          'control',
          {
            action: 'pause',
            source: 'settlement',
            exit: {
              class: 'needs_ruling',
              reason: 'rework_no_change',
              anchor: { stage: 'rework', deliveryPostId: 102 },
            },
          },
          { segment: 2, fromMember: null },
        ),
      ],
      runs: [
        { runId: runFrozen0b.runId, memberId: 'author', adapter: 'agy-acp', segment: 1, status: 'completed', access: 'write' },
        { runId: runUnavailTrunc.runId, memberId: 'author', adapter: 'agy-acp', segment: 2, status: 'completed', access: 'write' },
      ],
    }),
    currentV: 101,
    currentQ: 0,
  };

  const caseConsult = makeCase({
    caseId: 'case-rb-consult',
    template: 'consult',
    title: '无交付会诊案',
    state: 'closed',
  });
  const caseConsultDetail: BoardCaseDetailProjection = {
    ...makeCaseDetail(caseConsult, {
      members: [{ id: 'advisor', role: 'advisor', access: 'read', adapter: 'hermes-acp' }],
      posts: [makePost(201, caseConsult.caseId, 'reply', { text: '只读会诊意见' }, { fromMember: 'advisor' })],
      runs: [],
    }),
    currentV: 0,
    currentQ: 0,
  };

  const caseBlind = makeCase({
    caseId: 'case-rb-blind',
    template: 'review_loop',
    title: 'Wave 2 盲审双保险交付案',
    state: 'waiting',
    segment: 2,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 500 },
  });
  const caseBlindDetail: BoardCaseDetailProjection = {
    ...makeCaseDetail(caseBlind, {
      members: [
        { id: 'author', role: 'author', access: 'write', adapter: 'agy-acp' },
        { id: 'rev-blind', role: 'reviewer', access: 'read', adapter: 'codex-gpt' },
      ],
      posts: [
        makePost(
          499,
          caseBlind.caseId,
          'delivery',
          {
            runId: runLiveWrite.runId,
            stage: 'implement',
            status: 'completed',
            effective: true,
            reviewBasis: { kind: 'live', workspaceId: 'ws-main' },
          },
          { segment: 1, fromMember: 'author', sourceRunId: runLiveWrite.runId },
        ),
        makePost(
          500,
          caseBlind.caseId,
          'solicit',
          { independentReview: true },
          { segment: 2, fromMember: 'host', toMembers: ['rev-blind'] },
        ),
        // 故意缺显式 hidden 与 sourceRunId，仅靠 payload.runId 关联盲审 Run
        makePost(
          505,
          caseBlind.caseId,
          'delivery',
          {
            runId: runBlindSecret.runId,
            stage: 'rework',
            effective: false,
            reason: 'SECRET_DELIVERY_LEAK_REASON',
            reviewBasis: { kind: 'unavailable', reason: 'SECRET_DELIVERY_BASIS_CODE' },
          },
          { segment: 2, fromMember: 'rev-blind', sourceRunId: null },
        ),
      ],
      runs: [
        { runId: runLiveWrite.runId, memberId: 'author', adapter: 'agy-acp', segment: 1, status: 'completed' },
        { runId: runBlindSecret.runId, memberId: 'rev-blind', adapter: 'codex-gpt', segment: 2, triggerPostId: 500, status: 'completed', hidden: true, blindPending: true },
      ],
    }),
    currentV: 499,
    currentQ: 500,
  };

  const runDetailsMap: Record<string, BoardRunDetailProjection> = {
    [runLiveWrite.runId]: { ...runLiveWrite, projectRoot: '/demo', caseState: 'waiting', workspace: null },
    [runLiveRead.runId]: { ...runLiveRead, projectRoot: '/demo', caseState: 'waiting', workspace: null },
    [runFrozen0b.runId]: { ...runFrozen0b, projectRoot: '/demo', caseState: 'waiting', workspace: null },
    [runUnavailTrunc.runId]: { ...runUnavailTrunc, projectRoot: '/demo', caseState: 'waiting', workspace: null },
    [runBlindSecret.runId]: { ...runBlindSecret, projectRoot: '/demo', caseState: 'waiting', workspace: null },
  };
  const caseDetailsMap: Record<string, BoardCaseDetailProjection> = {
    [caseMain.caseId]: caseMainDetail,
    [caseConsult.caseId]: caseConsultDetail,
    [caseBlind.caseId]: caseBlindDetail,
  };

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    getHostContext() {
      return { theme: 'dark', containerDimensions: { width: 1280 } };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      if (name === 'overseer_board_list') {
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-rb',
              conversationId: 'conv-rb',
              runs: [runLiveWrite, runLiveRead, runFrozen0b, runUnavailTrunc, runBlindSecret],
              cases: [caseMain, caseConsult, caseBlind],
              nextCursor: null,
              casesNextCursor: null,
              hasConversationContext: true,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        if (args['artifactKind'] === 'diff') {
          const rid = String(args['runId'] ?? '');
          const content = rid === runUnavailTrunc.runId ? SAMPLE_UNIFIED_DIFF : '';
          const totalBytes = Buffer.byteLength(content, 'utf8');
          return {
            structuredContent: {
              ok: true,
              data: {
                kind: 'diff',
                runId: rid,
                hidden: false,
                blindPending: false,
                offset: 0,
                nextOffset: null,
                totalBytes,
                hasMore: false,
                content,
              },
            },
          };
        }
        if (typeof args['runId'] === 'string' && runDetailsMap[args['runId']]) {
          return { structuredContent: { ok: true, data: runDetailsMap[args['runId']] } };
        }
        if (typeof args['caseId'] === 'string' && caseDetailsMap[args['caseId']]) {
          return { structuredContent: { ok: true, data: caseDetailsMap[args['caseId']] } };
        }
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });

    // 1. 展开主案与盲审案的下属已结束运行折叠条（混合视图下按母 Case 聚合），然后验证 direct 写运行（概览 + Diff 路 C）
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`button[data-action="toggle-case-runs"][data-case-id="${caseMain.caseId}"]`)),
      '渲染主案下属已结束运行折叠条',
    );
    env.root.querySelector(`button[data-action="toggle-case-runs"][data-case-id="${caseMain.caseId}"]`)!.click();
    const toggleBlindBtn = env.root.querySelector(
      `button[data-action="toggle-case-runs"][data-case-id="${caseBlind.caseId}"]`,
    );
    toggleBlindBtn?.click();
    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector(`article[data-run-id="${runLiveWrite.runId}"]`)) &&
        Boolean(env.root.querySelector(`article[data-run-id="${runBlindSecret.runId}"]`)),
      '展开母案下属运行并渲染 live write 与盲审 Run 行',
    );
    const expandMoreBtn = env.root.querySelector('button[data-action="expand-history-lane"]');
    if (expandMoreBtn) {
      expandMoreBtn.click();
      await waitForDomCondition(
        () => Boolean(env.root.querySelector(`article[data-case-id="${caseConsult.caseId}"]`)),
        '展开历史泳道全部卡片',
      );
    }
    env.root.querySelector(`article[data-run-id="${runLiveWrite.runId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-section="review-basis"]')?.getAttribute('data-review-basis-kind') === 'live',
      '渲染 live write ReviewBasisSection',
    );
    const liveWriteText = env.root.querySelector('[data-section="review-basis"]')!.collectText();
    assert.ok(liveWriteText.includes('现场未冻结（direct 写运行）'));
    assert.ok(liveWriteText.includes('严禁按 0 变更解读'));

    env.root.querySelector('button[data-run-tab="diff"]')!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-diff-route="no_diff_artifact"]') !== null,
      '切换至 live write Diff Tab 路 C',
    );
    assert.equal(
      env.root.querySelector('[data-diff-route="no_diff_artifact"]')?.getAttribute('data-diff-no-artifact-reason'),
      'live_write',
    );
    assert.equal(env.root.collectText().includes('当前运行无变更 Diff 产物。'), false);

    // 2. direct 只读运行：中性只读提示（绝不误报发生文件修改）
    env.root.querySelector(`article[data-run-id="${runLiveRead.runId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-detail-run-id="run-rb-live-r"]') !== null,
      '切换至 live read Run',
    );
    env.root.querySelector('button[data-run-tab="diff"]')!.click();
    await waitForDomCondition(
      () =>
        env.root
          .querySelector('[data-diff-route="no_diff_artifact"]')
          ?.getAttribute('data-diff-no-artifact-reason') === 'live_read',
      '渲染 live read 路 C',
    );
    const liveReadBar = env.root.querySelector('[data-review-basis-bar="diff-top"]')!;
    assert.ok(liveReadBar.collectText().includes('direct 只读'));
    assert.equal(liveReadBar.collectText().includes('严禁按 0 变更解读'), false);

    // 3. worktree 冻结 0 B diff.patch：路 B（不显示「尚未加载 32 KiB 切片」，直接展示新增文件/越界/裁剪缺口）
    env.root.querySelector(`article[data-run-id="${runFrozen0b.runId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-detail-run-id="run-rb-frz-0b"]') !== null,
      '切换至 0 B frozen Run',
    );
    env.root.querySelector('button[data-run-tab="diff"]')!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-diff-route="frozen_empty_patch"]') !== null,
      '渲染 0 B 补丁路 B',
    );
    const emptyRoute = env.root.querySelector('[data-diff-route="frozen_empty_patch"]')!;
    assert.equal(emptyRoute.getAttribute('data-diff-empty-reason'), 'untracked_added_only');
    assert.equal(env.root.querySelector('button[data-action="load-diff"]'), null, '已证实 0 B 不应再误显加载 32 KiB 按钮');
    const emptyRouteText = emptyRoute.collectText();
    assert.equal(emptyRouteText.includes('尚未加载 Diff 切片'), false);
    assert.ok(emptyRouteText.includes('packages/ui/src/new-file.ts'));
    assert.ok(emptyRouteText.includes('scripts/extra.ts'));
    assert.ok(emptyRouteText.includes('跨范围重命名'));

    // 4. unavailable（comparison_diff_truncated）+ hasDiff=true：路 A 顶部状态条 + DiffViewer，且无重复展开路径明细
    env.root.querySelector(`article[data-run-id="${runUnavailTrunc.runId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-detail-run-id="run-rb-ua-trunc"]') !== null,
      '切换至 unavailable+hasDiff Run',
    );
    env.root.querySelector('button[data-run-tab="diff"]')!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-review-basis-bar="diff-top"]')?.getAttribute('data-review-basis-kind') ===
          'unavailable' &&
        env.root.querySelector('[data-diff-viewer="true"]') !== null,
      '同时渲染顶部 unavailable 状态条与 DiffViewer',
    );
    const diffSectionText = env.root.querySelector('[data-artifact-kind="diff"]')!.collectText();
    assert.ok(diffSectionText.includes('comparison_diff_truncated'));
    // 验证 UNIQUE_OOS_TOKEN_42.md 与 UNIQUE_GAP_NEW.ts 仅在 DiffViewer 内出现 1 次（顶部状态条不重复展开路径列表）
    assert.equal(diffSectionText.split('UNIQUE_OOS_TOKEN_42.md').length - 1, 1);
    assert.equal(diffSectionText.split('UNIQUE_GAP_NEW.ts').length - 1, 1);

    // 5. 去遮罩后盲审 Run 正常渲染 review-basis 与 reason
    env.root.querySelector(`article[data-run-id="${runBlindSecret.runId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-detail-run-id="run-rb-blind-sec"]') !== null,
      '切换至盲审 Run',
    );
    assert.ok(env.root.querySelector('[data-section="review-basis"]'));
    assert.ok(env.root.collectText().includes('SECRET_BLIND_RUN_REASON'));

    // 6. CaseDetailView：consult 无交付不渲染空卡片
    env.root.querySelector(`article[data-case-id="${caseConsult.caseId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-detail-case-id="case-rb-consult"]') !== null,
      '切换至无交付 consult Case',
    );
    assert.equal(env.root.querySelector('[data-section="case-delivery-summary"]'), null);

    // 7. CaseDetailView：盲审案去遮罩后直接展示当前交付与最新未生效交付尝试
    env.root.querySelector(`article[data-case-id="${caseBlind.caseId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-detail-case-id="case-rb-blind"]') !== null,
      '切换至盲审 Case',
    );
    const blindSummaryBox = env.root.querySelector('[data-section="case-delivery-summary"]')!;
    assert.ok(blindSummaryBox.querySelector('[data-delivery-current="true"]'));
    assert.ok(blindSummaryBox.querySelector('[data-delivery-ineffective="true"]'));
    assert.equal(
      blindSummaryBox.querySelector('[data-delivery-ineffective="true"]')?.getAttribute('data-blind-masked'),
      null,
    );
    const blindCaseText = env.root.collectText();
    assert.ok(blindCaseText.includes('SECRET_DELIVERY_LEAK_REASON'));
    assert.ok(blindCaseText.includes('SECRET_DELIVERY_BASIS_CODE'));

    // 8. CaseDetailView：主案（当前有效交付 + 最近未生效交付尝试 + 点击来源 Run 直达）
    env.root.querySelector(`article[data-case-id="${caseMain.caseId}"]`)!.click();
    await waitForDomCondition(
      () =>
        env.root.querySelector('[data-detail-case-id="case-rb-main"]') !== null &&
        env.root.querySelector('[data-delivery-ineffective="true"]') !== null,
      '渲染主案交付摘要与未生效尝试',
    );
    const mainSummary = env.root.querySelector('[data-section="case-delivery-summary"]')!;
    assert.ok(mainSummary.collectText().includes('相对上版无实质变化'));
    assert.ok(mainSummary.collectText().includes('rework_no_change'));
    const jumpBtn = mainSummary.querySelector('button[data-action="select-delivery-run"]')!;
    assert.equal(jumpBtn.getAttribute('data-run-id'), runFrozen0b.runId);
    jumpBtn.click();
    await waitForDomCondition(
      () => env.root.querySelector(`[data-detail-run-id="${runFrozen0b.runId}"]`) !== null,
      '点击来源 Run 按钮直达对应 Run 详情',
    );
  } finally {
    cleanup?.();
    env.restoreGlobals();
  }
});
