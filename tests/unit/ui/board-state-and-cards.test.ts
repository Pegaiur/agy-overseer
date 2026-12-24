// tests/unit/ui/board-state-and-cards.test.ts — 双游标分页防截断、请求竞态与回滚、盲审强制屏蔽、4 类 data-exit-class、建议动作、版本防倒退与独立占位区纯内存单测

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SUGGESTED_ACTION_LABELS,
  type BoardCaseDetailProjection,
  type BoardCaseExitClass,
  type BoardCompactCaseProjection,
  type BoardRunProjection,
} from '@ovsr/protocol/ui';
import { mountBoard, type McpAppLike, type McpToolResultLike } from '@ovsr/ui';
import {
  compareCaseAuthority,
  createInitialBoardState,
  deriveBoardLanes,
  mergeBoardSnapshot,
  mergeCaseProjection,
} from '../../../packages/ui/src/state-store.ts';
import {
  extractSuggestedActions,
  resolveCaseExitDisplay,
  resolveUnresolvedRunIds,
} from '../../../packages/ui/src/primitives.ts';
import { renderCaseDetailPanel } from '../../../packages/ui/src/case-card.ts';
import { MemDocument, MemElement, MemWindow, findAll } from '../../support/mem-dom.ts';

function makeRun(overrides: Partial<BoardRunProjection> & { runId: string; caseId?: string }): BoardRunProjection {
  const ts = overrides.updatedAt ?? '2026-01-02T00:00:00.000Z';
  return {
    id: overrides.runId,
    caseId: overrides.caseId ?? 'case-1',
    segment: 1,
    triggerPostId: null,
    memberId: 'm1',
    workspaceId: 'ws-1',
    adapter: 'agy-acp',
    purpose: 'implement',
    access: 'write',
    instanceId: 'sc-1',
    input: {},
    execution: {},
    binding: {},
    sessionKey: null,
    memoryKey: null,
    turnId: null,
    status: 'completed',
    reason: null,
    sendState: 'bound',
    activityText: 'done',
    result: null,
    createdAt: ts,
    startedAt: ts,
    updatedAt: ts,
    endedAt: ts,
    releasedAt: ts,
    projectId: 'proj-1',
    conversationId: 'conv-1',
    canStop: false,
    hasScene: true,
    canOpenScene: true,
    preview: 'preview text',
    reportPreview: 'report preview',
    reportTruncated: false,
    hasReport: true,
    hasDiff: true,
    reportBytes: 120,
    diffBytes: 40,
    reportPath: 'report.md',
    diffPath: 'diff.patch',
    beforeCount: 0,
    afterCount: 0,
    ...overrides,
  };
}

function makeCase(
  overrides: Partial<BoardCompactCaseProjection> & { caseId: string },
): BoardCompactCaseProjection {
  const ts = overrides.updatedAt ?? '2026-01-02T00:00:00.000Z';
  return {
    template: 'review_loop',
    projectId: 'proj-1',
    projectRoot: 'W:/repo',
    title: overrides.caseId,
    state: 'waiting',
    reason: 'review_approved',
    revision: 1,
    segment: 1,
    waitId: `${overrides.caseId}.s1`,
    remainingRuns: 3,
    blindReviewPending: false,
    blockingBlind: { blocked: false, state: null, solicitPostId: null },
    unresolvedRunIds: [],
    exit: null,
    activeRunCount: 0,
    conversationId: 'conv-1',
    createdAt: ts,
    updatedAt: ts,
    closedAt: null,
    ...overrides,
  };
}

test('双游标独立合并、轮询防截断、确认无续页丢弃尾页、迟到 bootstrap 忽略与单选泳道折叠', () => {
  const state = createInitialBoardState();

  // 1. 首屏拉取（带双游标）
  mergeBoardSnapshot(
    state,
    {
      instanceId: 'sc-1',
      conversationId: 'conv-1',
      runs: [makeRun({ runId: 'r1', caseId: 'c-single' })],
      cases: [
        makeCase({ caseId: 'c-single', template: 'single', state: 'closed' }),
        makeCase({ caseId: 'c-wait', template: 'single', state: 'waiting' }),
      ],
      nextCursor: 'run-cur-1',
      casesNextCursor: 'case-cur-1',
    },
    'refresh',
  );
  assert.equal(state.fullListReceived, true);

  // 2. 完整列表到达后，迟到的 bootstrap 快照直接被忽略
  const lateBootstrap = mergeBoardSnapshot(
    state,
    {
      bootstrapOnly: true,
      runs: [makeRun({ runId: 'r-stale-boot' })],
      cases: [],
    },
    'bootstrap',
  );
  assert.equal(lateBootstrap.applied, false);
  assert.deepEqual(state.runs.map((r) => r.runId), ['r1']);

  // 3. 独立翻页：more_runs 不影响 cases；more_cases 不影响 runs
  mergeBoardSnapshot(
    state,
    { runs: [makeRun({ runId: 'r2' })], nextCursor: 'run-cur-2' },
    'more_runs',
  );
  assert.deepEqual(state.runs.map((r) => r.runId), ['r1', 'r2']);
  assert.equal(state.casesNextCursor, 'case-cur-1');

  mergeBoardSnapshot(
    state,
    { cases: [makeCase({ caseId: 'c-page2', state: 'closed' })], casesNextCursor: null },
    'more_cases',
  );
  assert.deepEqual(state.cases.map((c) => c.caseId), ['c-single', 'c-wait', 'c-page2']);
  assert.equal(state.nextCursor, 'run-cur-2');

  // 4. 轮询 refresh 返回有续页 nextCursor：不得截断已加载尾页 r2！
  mergeBoardSnapshot(
    state,
    {
      runs: [makeRun({ runId: 'r1', caseId: 'c-single', updatedAt: '2026-01-03T00:00:00.000Z' })],
      cases: [makeCase({ caseId: 'c-wait', template: 'single', state: 'waiting' })],
      nextCursor: 'run-cur-fresh',
      casesNextCursor: null, // 明确确认 Case 无续页，才丢弃 Case 失效尾页
    },
    'refresh',
  );
  assert.deepEqual(state.runs.map((r) => r.runId), ['r1', 'r2']);
  assert.deepEqual(state.cases.map((c) => c.caseId), ['c-wait']);

  // 5. 混合视图中已由 Run 展示的 closed single Case 折叠；waiting 或选中例外；委托视图显示全部
  mergeBoardSnapshot(
    state,
    {
      runs: [makeRun({ runId: 'r1', caseId: 'c-single' })],
      cases: [
        makeCase({ caseId: 'c-single', template: 'single', state: 'closed' }),
        makeCase({ caseId: 'c-wait', template: 'single', state: 'waiting' }),
      ],
      nextCursor: null,
      casesNextCursor: null,
    },
    'refresh',
  );
  const mixedLanes = deriveBoardLanes(state);
  assert.equal(mixedLanes.history.some((i) => i.kind === 'case' && i.id === 'c-single'), false);
  assert.equal(mixedLanes.active.some((i) => i.kind === 'case' && i.id === 'c-wait'), true);

  state.selected = { kind: 'case', id: 'c-single' };
  const selectedMixed = deriveBoardLanes(state);
  assert.equal(selectedMixed.history.some((i) => i.kind === 'case' && i.id === 'c-single'), true);

  state.selected = null;
  state.filters = { ...state.filters, viewMode: 'cases' };
  const caseOnlyLanes = deriveBoardLanes(state);
  assert.equal(caseOnlyLanes.history.some((i) => i.kind === 'case' && i.id === 'c-single'), true);
});

test('4 类 data-exit-class 精确徽章/时间前缀/等待面板标题、保守回退、6 项中文 suggestedActions 与 Case 版本防倒退', () => {
  const classes: BoardCaseExitClass[] = ['converged', 'needs_ruling', 'fault', 'interrupted'];
  for (const cls of classes) {
    const c = makeCase({
      caseId: `c-${cls}`,
      state: 'waiting',
      exit: { class: cls, reason: `reason_${cls}` },
    });
    const d = resolveCaseExitDisplay(c)!;
    assert.equal(d.exitClass, cls);
    assert.equal(d.isFallback, false);
  }

  // 缺合法结构化出点（含旧 review_completed / published）保守回退 needs_ruling
  const legacyReview = resolveCaseExitDisplay(
    makeCase({ caseId: 'c-leg-1', state: 'waiting', reason: 'review_completed', exit: null }),
  )!;
  assert.equal(legacyReview.exitClass, 'needs_ruling');
  assert.equal(legacyReview.meta.badge, '待裁决');
  assert.equal(legacyReview.isFallback, true);

  const legacyPub = resolveCaseExitDisplay(
    makeCase({ caseId: 'c-leg-2', state: 'waiting', reason: 'published', exit: null }),
  )!;
  assert.equal(legacyPub.exitClass, 'needs_ruling');

  // closed 有结构化 exit 保留「结案」时间语义；无结构化 exit 不伪造徽章；running 清除旧出点
  const closedWithExit = resolveCaseExitDisplay(
    makeCase({
      caseId: 'c-closed-ok',
      state: 'closed',
      exit: { class: 'converged', reason: 'single_completed' },
    }),
  )!;
  assert.equal(closedWithExit.timePrefix, '结案');
  assert.equal(closedWithExit.exitClass, 'converged');

  assert.equal(
    resolveCaseExitDisplay(makeCase({ caseId: 'c-closed-plain', state: 'closed', exit: null })),
    null,
  );
  assert.equal(
    resolveCaseExitDisplay(
      makeCase({
        caseId: 'c-running',
        state: 'running',
        exit: { class: 'fault', reason: 'old_fault' },
      }),
    ),
    null,
  );

  // 6 项中文 suggestedActions 按顺序去重最多 3 项，忽略未知枚举
  const actions = extractSuggestedActions(
    makeCase({
      caseId: 'c-act',
      state: 'waiting',
      exit: {
        class: 'needs_ruling',
        reason: 'ruling',
        suggestedActions: [
          'invalid_act',
          'release',
          'resume:rework',
          'release',
          'resume:review',
          'close',
        ],
      },
    }),
  );
  assert.deepEqual(actions, [
    { action: 'release', label: SUGGESTED_ACTION_LABELS.release },
    { action: 'resume:rework', label: SUGGESTED_ACTION_LABELS['resume:rework'] },
    { action: 'resume:review', label: SUGGESTED_ACTION_LABELS['resume:review'] },
  ]);

  // unresolvedRunIds 空数组具有明确清除语义（绝不回退 exit.unresolvedRunIds）
  assert.deepEqual(
    resolveUnresolvedRunIds({
      unresolvedRunIds: [],
      exit: { unresolvedRunIds: ['run-old-unknown'] },
    }),
    [],
  );
  assert.deepEqual(
    resolveUnresolvedRunIds({
      unresolvedRunIds: undefined,
      exit: { unresolvedRunIds: ['run-fallback-1', 'run-fallback-1'] },
    }),
    ['run-fallback-1'],
  );

  // Case 权威版本比较 revision -> segment -> updatedAt：严禁从旧版本恢复旧 exit 或已 release 占位
  const newer = makeCase({
    caseId: 'c-ver',
    revision: 3,
    segment: 2,
    state: 'waiting',
    unresolvedRunIds: [],
    exit: { class: 'converged', reason: 'released_ok' },
    updatedAt: '2026-01-03T00:00:00.000Z',
  });
  const older = makeCase({
    caseId: 'c-ver',
    revision: 2,
    segment: 1,
    state: 'waiting',
    unresolvedRunIds: ['run-released'],
    exit: { class: 'fault', reason: 'old_fault' },
    updatedAt: '2026-01-04T00:00:00.000Z',
  });
  assert.ok(compareCaseAuthority(newer, older) > 0);
  const merged = mergeCaseProjection(newer, older);
  assert.equal(merged.revision, 3);
  assert.deepEqual(merged.unresolvedRunIds, []);
  assert.equal(merged.exit?.class, 'converged');
});

test('盲审防泄（含缺 hidden 标记关联答卷屏蔽 + 最新可见 ask_human.question）与 .ov-case-occupancy 独立占位区', () => {
  const doc = new MemDocument();
  const detail: BoardCaseDetailProjection = {
    ...makeCase({
      caseId: 'case-blind-ui',
      state: 'waiting',
      blindReviewPending: true,
      blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 10 },
      unresolvedRunIds: ['run-unk-1', 'run-extra-2'],
      exit: {
        class: 'needs_ruling',
        reason: 'ask_human',
        suggestedActions: ['release', 'resume:publish', 'close'],
      },
    }),
    id: 'case-blind-ui',
    brief: 'brief',
    actorSubject: null,
    config: {},
    members: [{ id: 'r1', role: 'reviewer', adapter: 'agy-acp', access: 'read' }],
    returnHolds: {},
    currentV: 1,
    currentQ: 10,
    posts: [
      {
        id: 5,
        caseId: 'case-blind-ui',
        segment: 1,
        kind: 'reply',
        fromMember: 'author',
        toMembers: null,
        refPostId: null,
        sourceRunId: null,
        requestId: null,
        payload: { action: { action: 'ask_human', question: 'VISIBLE_HUMAN_QUESTION' } },
        receipt: null,
        createdAt: '2026-01-02T00:00:00.000Z',
      },
      {
        id: 10,
        caseId: 'case-blind-ui',
        segment: 1,
        kind: 'solicit',
        fromMember: 'host',
        toMembers: ['r1'],
        refPostId: null,
        sourceRunId: null,
        requestId: null,
        payload: { independentReview: true, text: 'solicit' },
        receipt: null,
        createdAt: '2026-01-02T00:01:00.000Z',
      },
      // 刻意缺 hidden/blindPending 标记，但 refPostId=10 指向未公开盲审征询，必须强制屏蔽！
      {
        id: 11,
        caseId: 'case-blind-ui',
        segment: 1,
        kind: 'reply',
        fromMember: 'r1',
        toMembers: null,
        refPostId: 10,
        sourceRunId: 'run-blind-rev',
        requestId: null,
        payload: {
          text: 'SECRET_BLIND_ANSWER_LEAK',
          action: { action: 'ask_human', question: 'SECRET_BLIND_QUESTION' },
        },
        receipt: null,
        createdAt: '2026-01-02T00:02:00.000Z',
      },
    ],
    runs: [
      {
        runId: 'run-unk-1',
        memberId: 'author',
        adapter: 'agy-acp',
        status: 'unknown',
        releasedAt: null,
      },
      {
        runId: 'run-blind-rev',
        memberId: 'r1',
        adapter: 'agy-acp',
        purpose: 'review',
        triggerPostId: 10,
        status: 'completed',
      },
    ],
    workspaces: [
      {
        id: 'ws-legacy-writer',
        checkoutKey: 'k',
        checkoutRoot: 'W:/repo',
        repoKey: 'r',
        kind: 'direct',
        baseCommit: null,
        ownerCaseId: 'case-blind-ui',
        writerRunId: 'run-writer-legacy',
        lifecycle: {},
        createdAt: '2026-01-02T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ],
  };

  const panel = renderCaseDetailPanel(doc, detail, Date.now(), {
    onSelectCase: () => {},
    onSelectRun: () => {},
    onStopCase: () => {},
    onOpenSceneCase: () => {},
  }) as MemElement;

  const fullText = panel.collectText();
  assert.equal(fullText.includes('SECRET_BLIND_ANSWER_LEAK'), false, '缺 hidden 标记的盲审关联答卷仍必须强制屏蔽');
  assert.equal(fullText.includes('SECRET_BLIND_QUESTION'), false, '等待面板绝不得提取盲审隐藏帖的 ask_human.question');
  assert.ok(fullText.includes('VISIBLE_HUMAN_QUESTION'), '等待面板应提取最新可见的 ask_human.question');

  const occ = findAll(panel, (el) => el.getAttribute('data-occupancy-section') === 'true')[0];
  assert.ok(occ, '必须渲染独立占位区 .ov-case-occupancy');
  const occText = occ.collectText();
  assert.ok(occText.includes('run-unk-1'));
  assert.ok(occText.includes('run-extra-2'));
  assert.ok(occText.includes('run-writer-legacy'));
  assert.ok(occText.includes('release'));
  assert.equal(findAll(occ, (el) => el.tagName === 'button').length, 0, '占位区严禁自动清除按钮');
});

test('控制器端到端交互：筛选失败回滚、双游标独立发参、32KiB 产物切片追加、Case 停止 STALE_CONTROL 不重发与 closed 禁停', async () => {
  const doc = new MemDocument();
  const win = new MemWindow(1024);
  const root = doc.createElement('main');
  root.setAttribute('id', 'overseer-root');

  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let failNextAdapterFilter = true;
  let stopCaseAttempts = 0;

  const app: McpAppLike = {
    async connect() {
      return {};
    },
    getHostCapabilities() {
      return { serverTools: {} };
    },
    async callServerTool({ name, arguments: rawArgs }): Promise<McpToolResultLike> {
      const args = (rawArgs ?? {}) as Record<string, unknown>;
      calls.push({ name, args });

      if (name === 'overseer_board_list') {
        if (args['adapter'] === 'codex-gpt' && failNextAdapterFilter) {
          failNextAdapterFilter = false;
          return {
            isError: true,
            structuredContent: { ok: false, error: { code: 'INVALID_INPUT', message: 'filter err' } },
          };
        }
        if (args['cursor'] === 'run-c1') {
          return {
            structuredContent: {
              ok: true,
              data: { runs: [makeRun({ runId: 'run-p2' })], cases: [], nextCursor: null, casesNextCursor: null },
            },
          };
        }
        if (args['casesCursor'] === 'case-c1') {
          return {
            structuredContent: {
              ok: true,
              data: { runs: [], cases: [makeCase({ caseId: 'case-p2', state: 'closed' })], nextCursor: null, casesNextCursor: null },
            },
          };
        }
        return {
          structuredContent: {
            ok: true,
            data: {
              runs: [makeRun({ runId: 'run-p1', canStop: true })],
              cases: [
                makeCase({ caseId: 'case-open', state: 'waiting', revision: 4 }),
                makeCase({ caseId: 'case-closed', state: 'closed', revision: 2 }),
              ],
              nextCursor: 'run-c1',
              casesNextCursor: 'case-c1',
            },
          },
        };
      }

      if (name === 'overseer_board_detail') {
        if (args['artifactKind'] === 'report') {
          const offset = Number(args['offset'] ?? 0);
          if (offset === 0) {
            return {
              structuredContent: {
                ok: true,
                data: {
                  kind: 'report',
                  runId: 'run-p1',
                  hidden: false,
                  blindPending: false,
                  offset: 0,
                  nextOffset: 32768,
                  totalBytes: 40000,
                  hasMore: true,
                  content: 'PART1_',
                },
              },
            };
          }
          return {
            structuredContent: {
              ok: true,
              data: {
                kind: 'report',
                runId: 'run-p1',
                hidden: false,
                blindPending: false,
                offset: 32768,
                nextOffset: null,
                totalBytes: 40000,
                hasMore: false,
                content: 'PART2',
              },
            },
          };
        }
        if (args['runId'] === 'run-p1') {
          return {
            structuredContent: {
              ok: true,
              data: {
                ...makeRun({ runId: 'run-p1', hasReport: true }),
                projectRoot: 'W:/repo',
                caseState: 'waiting',
                workspace: null,
              },
            },
          };
        }
        return {
          structuredContent: {
            ok: true,
            data: {
              ...makeCase({ caseId: 'case-open', state: 'waiting', revision: 5 }),
              id: 'case-open',
              brief: 'b',
              actorSubject: null,
              config: {},
              members: [],
              returnHolds: {},
              currentV: 0,
              currentQ: 0,
              posts: [],
              runs: [],
              workspaces: [],
            },
          },
        };
      }

      if (name === 'overseer_stop') {
        stopCaseAttempts += 1;
        return {
          isError: true,
          structuredContent: {
            ok: false,
            error: { code: 'STALE_CONTROL', message: 'revision changed' },
          },
        };
      }

      return { structuredContent: { ok: true, data: {} } };
    },
  };

  const cleanup = await mountBoard({ app, root, doc, win });
  try {
    // 1. 筛选失败回滚
    const adapterSelect = findAll(root, (el) => el.getAttribute('data-filter') === 'adapter')[0]!;
    adapterSelect.value = 'codex-gpt';
    for (const fn of adapterSelect.listeners.get('change') ?? []) fn({});
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(adapterSelect.value, '', '筛选失败必须自动回滚到之前的值');

    // 2. 双游标独立分页：加载更多运行仅发 cursor，加载更多协作仅发 casesCursor
    const moreRunsBtn = findAll(root, (el) => el.getAttribute('data-action') === 'load-more-runs')[0]!;
    moreRunsBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    const runPageCall = calls.find((c) => c.args['cursor'] === 'run-c1')!;
    assert.equal('casesCursor' in runPageCall.args, false);

    const moreCasesBtn = findAll(root, (el) => el.getAttribute('data-action') === 'load-more-cases')[0]!;
    moreCasesBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    const casePageCall = calls.find((c) => c.args['casesCursor'] === 'case-c1')!;
    assert.equal('cursor' in casePageCall.args, false);

    // 3. 选中 Run 并按 32 KiB 切片连续加载拼接报告
    const selectRunBtn = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'select-run' && el.getAttribute('data-run-id') === 'run-p1',
    )[0]!;
    selectRunBtn.click();
    await new Promise((r) => setTimeout(r, 15));

    const loadRep1 = findAll(root, (el) => el.getAttribute('data-action') === 'load-report')[0]!;
    loadRep1.click();
    await new Promise((r) => setTimeout(r, 15));

    const loadRep2 = findAll(root, (el) => el.getAttribute('data-action') === 'load-report')[0]!;
    loadRep2.click();
    await new Promise((r) => setTimeout(r, 15));

    const artCalls = calls.filter((c) => c.args['artifactKind'] === 'report');
    assert.equal(artCalls.length, 2);
    assert.equal(artCalls[0]!.args['offset'], 0);
    assert.equal(artCalls[0]!.args['limit'], 32768);
    assert.equal(artCalls[1]!.args['offset'], 32768);
    assert.ok(root.collectText().includes('PART1_PART2'));

    // 4. closed Case 不渲染停止按钮；open Case 停止遇 STALE_CONTROL 刷新且绝不自动重发
    const closedStopBtns = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'stop-case' && el.getAttribute('data-case-id') === 'case-closed',
    );
    assert.equal(closedStopBtns.length, 0, 'closed Case 必须禁停');

    const openStopBtn = findAll(
      root,
      (el) => el.getAttribute('data-action') === 'stop-case' && el.getAttribute('data-case-id') === 'case-open',
    )[0]!;
    openStopBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(stopCaseAttempts, 1, 'STALE_CONTROL 仅刷新状态，绝不自动重发 stop');
    const stopCall = calls.find((c) => c.name === 'overseer_stop')!;
    assert.equal(typeof stopCall.args['requestId'], 'string');
    assert.equal(stopCall.args['expectedRevision'], 4);
  } finally {
    cleanup();
  }
});
