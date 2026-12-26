// tests/integration/ui-react-wave4.test.ts — Wave 4 React 19 真实挂载集成测试（3 类模板微图、盲审零泄漏、toolEvents 折叠与切 Run 重置、agy-acp usageSummary 与零 sendMessage）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_SRC_DIR = path.resolve(__dirname, '..', '..', 'packages', 'ui', 'src');

function collectUiSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectUiSourceFiles(full));
    else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      out.push(full);
    }
  }
  return out;
}

test('Wave 4 静态红线：新增模块全量扫描保持零 sendMessage 与 board.css 零 .ov-salon- 遗留选择器', () => {
  for (const filePath of collectUiSourceFiles(UI_SRC_DIR)) {
    const content = fs.readFileSync(filePath, 'utf8');
    assert.equal(
      content.includes('sendMessage'),
      false,
      `packages/ui/src 严禁包含 sendMessage：${path.relative(UI_SRC_DIR, filePath)}`,
    );
  }
  const css = fs.readFileSync(path.join(UI_SRC_DIR, 'board.css'), 'utf8');
  assert.equal(css.includes('.ov-salon-'), false, 'board.css 严禁包含 .ov-salon- 遗留选择器');
});

test('Wave 4 真实挂载闭环：blockingBlind 三态、review_loop 阶段轨、salon 共识矩阵、盲审零泄漏、toolEvents >5 折叠与切 Run 重置、agy-acp usageSummary', async () => {
  const env = createReactDomTestEnv(1200);

  // 1. review_loop Case（I1 经 ask_peer->ask_return->handover 合并 3 次 -> R1 两席 approve+unverified 落待核实 -> I2 返工 -> R2 2 席盲审 ready_to_publish）
  const caseReview = makeCase({
    caseId: 'case-w4-rl',
    template: 'review_loop',
    title: 'Wave 4 评审阶段轨与盲审齐卷',
    state: 'waiting',
    revision: 4,
    segment: 2,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'ready_to_publish', solicitPostId: 200 },
    exit: { class: 'needs_ruling', reason: 'awaiting_human', suggestedActions: ['resume:publish', 'close'] },
  });
  const caseReviewDetail: BoardCaseDetailProjection = makeCaseDetail(caseReview, {
    members: [
      { id: 'author', role: 'author', access: 'write', adapter: 'agy-acp' },
      { id: 'author2', role: 'author', access: 'write', adapter: 'agy-acp' },
      { id: 'advisor', role: 'advisor', access: 'read', adapter: 'hermes-acp' },
      { id: 'rev-a', role: 'reviewer', access: 'read', adapter: 'codex-gpt' },
      { id: 'rev-b', role: 'reviewer', access: 'read', adapter: 'hermes-acp' },
    ],
    posts: [
      makePost(90, caseReview.caseId, 'brief', { stage: 'implement', text: '初始简报' }, { segment: 1, fromMember: 'host' }),
      makePost(91, caseReview.caseId, 'question', { kind: 'ask', stage: 'implement', cycle: 0, question: '请顾问协助核对' }, { segment: 1, fromMember: 'author', toMembers: ['advisor'] }),
      makePost(92, caseReview.caseId, 'question', { kind: 'ask_return', stage: 'implement', via: 'ask_return', cycle: 0 }, { segment: 1, fromMember: 'host', toMembers: ['author'] }),
      makePost(93, caseReview.caseId, 'question', { kind: 'handover', stage: 'implement', via: 'handover', cycle: 0 }, { segment: 1, fromMember: 'author', toMembers: ['author2'] }),
      makePost(100, caseReview.caseId, 'solicit', { stage: 'review', cycle: 0, independentReview: true }, { segment: 1, fromMember: 'host', toMembers: ['rev-a', 'rev-b'] }),
      makePost(
        101,
        caseReview.caseId,
        'reply',
        { stage: 'review', text: 'R1 席位 A 批准', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } },
        { segment: 1, fromMember: 'rev-a', refPostId: 100, sourceRunId: 'run-rl-r1a' },
      ),
      makePost(
        1015,
        caseReview.caseId,
        'reply',
        { stage: 'review', text: 'R1 席位 B 待核实', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'unverified' } } },
        { segment: 1, fromMember: 'rev-b', refPostId: 100, sourceRunId: 'run-rl-r1b' },
      ),
      makePost(102, caseReview.caseId, 'gather', { kind: 'review_gather' }, { segment: 1, fromMember: 'host', refPostId: 100 }),
      makePost(150, caseReview.caseId, 'question', { kind: 'rework', stage: 'rework', cycle: 1 }, { segment: 2, fromMember: 'host', toMembers: ['author2'] }),
      makePost(200, caseReview.caseId, 'solicit', { stage: 'review', cycle: 1, independentReview: true }, { segment: 2, fromMember: 'host', toMembers: ['rev-a', 'rev-b'] }),
      makePost(
        201,
        caseReview.caseId,
        'reply',
        {
          stage: 'review',
          text: 'SECRET_WAVE4_BLIND_VERDICT_A',
          parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'blocked' } },
        },
        { segment: 2, fromMember: 'rev-a', refPostId: 200, sourceRunId: 'run-rl-r2a', hidden: true, blindPending: true },
      ),
      makePost(
        202,
        caseReview.caseId,
        'reply',
        {
          stage: 'review',
          text: 'SECRET_WAVE4_BLIND_VERDICT_B',
          parsedAction: { ok: true, implicit: false, action: { action: 'ask_human', question: 'SECRET_BLIND_Q', options: ['SECRET_BLIND_OPT'] } },
        },
        { segment: 2, fromMember: 'rev-b', refPostId: 200, sourceRunId: 'run-rl-r2b' },
      ),
    ],
    runs: [
      { runId: 'run-rl-i1', memberId: 'author', adapter: 'agy-acp', segment: 1, triggerPostId: 90, purpose: 'implement', access: 'write', status: 'completed', createdAt: '2026-12-25T00:01:00.000Z' },
      { runId: 'run-rl-ask', memberId: 'advisor', adapter: 'hermes-acp', segment: 1, triggerPostId: 91, purpose: 'consult', access: 'read', status: 'completed', createdAt: '2026-12-25T00:01:10.000Z' },
      { runId: 'run-rl-i1-ret', memberId: 'author', adapter: 'agy-acp', segment: 1, triggerPostId: 92, purpose: 'implement', access: 'write', status: 'completed', createdAt: '2026-12-25T00:01:20.000Z' },
      { runId: 'run-rl-i1-ho', memberId: 'author2', adapter: 'agy-acp', segment: 1, triggerPostId: 93, purpose: 'implement', access: 'write', status: 'completed', createdAt: '2026-12-25T00:01:30.000Z' },
      { runId: 'run-rl-r1a', memberId: 'rev-a', adapter: 'codex-gpt', segment: 1, purpose: 'review', triggerPostId: 100, status: 'completed', createdAt: '2026-12-25T00:02:00.000Z' },
      { runId: 'run-rl-r1b', memberId: 'rev-b', adapter: 'hermes-acp', segment: 1, purpose: 'review', triggerPostId: 100, status: 'completed', createdAt: '2026-12-25T00:02:05.000Z' },
      { runId: 'run-rl-i2', memberId: 'author2', adapter: 'agy-acp', segment: 2, triggerPostId: 150, purpose: 'rework', access: 'write', status: 'completed', createdAt: '2026-12-25T00:03:00.000Z' },
      { runId: 'run-rl-r2a', memberId: 'rev-a', adapter: 'codex-gpt', segment: 2, purpose: 'review', triggerPostId: 200, status: 'completed', hidden: true, blindPending: true, createdAt: '2026-12-25T00:04:00.000Z' },
      { runId: 'run-rl-r2b', memberId: 'rev-b', adapter: 'hermes-acp', segment: 2, purpose: 'review', triggerPostId: 200, status: 'completed', createdAt: '2026-12-25T00:04:10.000Z' },
    ],
  });

  // 2. salon Case（真实公开轮次 round:2 跨 segment 恢复不丢显式票 + 已广播 salon_blind 不混入 + 顾问席不计分母 + 盲审屏蔽席）
  const caseSalon = makeCase({
    caseId: 'case-w4-salon',
    template: 'salon',
    title: 'Wave 4 多席沙龙共识矩阵',
    state: 'running',
    revision: 3,
    segment: 3,
    blindReviewPending: true,
    blockingBlind: { blocked: true, state: 'in_flight', solicitPostId: 300 },
  });
  const caseSalonDetail: BoardCaseDetailProjection = {
    ...makeCaseDetail(caseSalon, {
      members: [
        { id: 'arch', alias: '架构席', role: 'architect', access: 'read', adapter: 'agy-acp' },
        { id: 'rev', alias: '复核席', role: 'reviewer', access: 'read', adapter: 'codex-gpt' },
        { id: 'sec', alias: '盲审安全席', role: 'security', access: 'read', adapter: 'hermes-acp' },
        { id: 'adv', alias: '外聘顾问', role: 'advisor', access: 'read', adapter: 'hermes-acp' },
      ],
      posts: [
        makePost(290, caseSalon.caseId, 'question', { kind: 'solicit', stage: 'salon_blind', independentReview: true }, { segment: 1, fromMember: 'host', toMembers: ['arch', 'rev'] }),
        makePost(291, caseSalon.caseId, 'reply', { stage: 'salon_blind', round: 1, explicitComplete: true, parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } }, { segment: 1, fromMember: 'rev', refPostId: 290 }),
        makePost(292, caseSalon.caseId, 'broadcast', { kind: 'salon_blind_broadcast' }, { segment: 1, fromMember: 'host', refPostId: 290 }),
        makePost(300, caseSalon.caseId, 'solicit', { independentReview: true }, { segment: 3, fromMember: 'host', toMembers: ['sec'] }),
        makePost(
          302,
          caseSalon.caseId,
          'reply',
          { stage: 'salon_turn', round: 2, explicitComplete: true, text: 'seg2 arch ok', parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } },
          { segment: 2, fromMember: 'arch' },
        ),
        makePost(
          3025,
          caseSalon.caseId,
          'reply',
          { stage: 'salon_turn', round: 2, explicitComplete: false, text: 'seg2 rev ask', parsedAction: { ok: true, implicit: false, action: { action: 'ask_human', question: '请裁决细节' } } },
          { segment: 2, fromMember: 'rev' },
        ),
        makePost(
          303,
          caseSalon.caseId,
          'reply',
          { stage: 'salon_turn', round: 2, explicitComplete: true, text: 'SECRET_SALON_COMPLETE', parsedAction: { ok: true, implicit: false, action: { action: 'complete' } } },
          { segment: 3, fromMember: 'sec', refPostId: 300, hidden: true, blindPending: true },
        ),
      ],
      runs: [
        { runId: 'sr-arch', memberId: 'arch', adapter: 'agy-acp', segment: 2, status: 'completed' },
        { runId: 'sr-rev', memberId: 'rev', adapter: 'codex-gpt', segment: 3, status: 'running' },
        { runId: 'sr-sec', memberId: 'sec', adapter: 'hermes-acp', segment: 3, triggerPostId: 300, status: 'completed', hidden: true, blindPending: true },
      ],
    }),
    config: { salonEnd: 'unanimous' },
  };

  // 3. 3 条 Run：agy-acp 含 7 条 toolEvents + acp_wire_partial；codex-gpt 含 3 条 toolEvents + 伪造 usageSummary；盲审隐藏 agy-acp Run
  const runAgyLong = makeRun({
    runId: 'run-w4-agy-long',
    caseId: caseReview.caseId,
    memberId: 'author',
    adapter: 'agy-acp',
    status: 'completed',
    result: {
      usageSummary: {
        source: 'acp_wire_partial',
        inputTokens: 18420,
        cachedReadTokens: 48600,
        outputTokens: 3120,
        totalTokens: 70140,
        steps: 6,
        cacheHitRate: 0.7252,
      },
      toolEvents: [
        { title: 'read_file packages/ui/src/BoardApp.tsx', status: 'completed' },
        { title: 'write_file packages/ui/src/template-visuals.ts', status: 'completed' },
        { title: 'grep_search BoardApp packages/ui', status: 'completed' },
        { title: 'find_by_name *.tsx packages/ui', status: 'completed' },
        { title: 'run_command pnpm run typecheck', status: 'completed' },
        { title: 'mcp:ovsr-peer/ask_peer rev-a', status: 'failed' },
        { title: 'custom_snapshot_probe', status: 'running' },
      ],
    },
  });
  const runCodexShort = makeRun({
    runId: 'run-w4-codex-short',
    caseId: caseReview.caseId,
    segment: 1,
    triggerPostId: 100,
    memberId: 'rev-a',
    adapter: 'codex-gpt',
    purpose: 'review',
    access: 'read',
    status: 'completed',
    result: {
      usageSummary: {
        source: 'acp_wire',
        inputTokens: 9999,
        totalTokens: 12345,
      },
      toolEvents: [
        { title: 'read_file packages/ui/src/index.ts', status: 'completed' },
        { title: 'run_command pnpm run test:portable', status: 'completed' },
        { title: 'grep_search usageSummary packages/ui', status: 'completed' },
      ],
    },
  });
  const runBlindAgy = makeRun({
    runId: 'run-w4-blind-agy',
    caseId: caseReview.caseId,
    memberId: 'rev-b',
    adapter: 'agy-acp',
    purpose: 'review',
    access: 'read',
    status: 'completed',
    hidden: true,
    blindPending: true,
    result: {
      usageSummary: {
        source: 'acp_wire',
        inputTokens: 77777,
        totalTokens: 88888,
      },
      toolEvents: [{ title: 'SECRET_BLIND_TOOL_EVENT', status: 'completed' }],
    },
  });

  const runDetailsMap: Record<string, BoardRunDetailProjection> = {
    [runAgyLong.runId]: { ...runAgyLong, projectRoot: '/demo/w4', caseState: 'waiting', workspace: null },
    [runCodexShort.runId]: { ...runCodexShort, projectRoot: '/demo/w4', caseState: 'waiting', workspace: null },
    [runBlindAgy.runId]: { ...runBlindAgy, projectRoot: '/demo/w4', caseState: 'waiting', workspace: null },
  };
  const caseDetailsMap: Record<string, BoardCaseDetailProjection> = {
    [caseReview.caseId]: caseReviewDetail,
    [caseSalon.caseId]: caseSalonDetail,
  };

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
        return {
          structuredContent: {
            ok: true,
            data: {
              instanceId: 'sc-w4',
              conversationId: 'conv-w4',
              runs: [runAgyLong, runCodexShort, runBlindAgy],
              cases: [caseReview, caseSalon],
              nextCursor: null,
              casesNextCursor: null,
              hasConversationContext: true,
            },
          },
        };
      }
      if (name === 'overseer_board_detail') {
        const cid = typeof args['caseId'] === 'string' ? args['caseId'] : null;
        if (cid && caseDetailsMap[cid]) {
          return { structuredContent: { ok: true, data: caseDetailsMap[cid] } };
        }
        const rid = typeof args['runId'] === 'string' ? args['runId'] : null;
        if (rid && runDetailsMap[rid]) {
          return { structuredContent: { ok: true, data: runDetailsMap[rid] } };
        }
      }
      return { structuredContent: { ok: true, data: {} } };
    },
  };

  let cleanup: (() => void) | undefined;
  try {
    const ui = await loadReactUiRenderers();
    cleanup = await ui.mountReactBoard({ app, doc: env.doc, win: env.win, root: env.root });

    // 1. 选中 review_loop Case：验证 blockingBlind 三态进度条 + I1 续跑归并 3 次 + R1 approve+unverified 落待核实 + 零盲审泄漏
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`article[data-case-id="${caseReview.caseId}"]`)),
      '渲染 review_loop 卡片',
    );
    env.root.querySelector(`article[data-case-id="${caseReview.caseId}"]`)!.click();
    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector('[data-template-visual="blocking-blind"]')) &&
        Boolean(env.root.querySelector('[data-template-visual="review-loop-rail"]')),
      '渲染 blockingBlind 与 review_loop 微图',
    );

    const blindBox = env.root.querySelector('[data-template-visual="blocking-blind"]')!;
    assert.equal(blindBox.getAttribute('data-blind-state'), 'ready_to_publish');
    assert.ok(blindBox.collectText().includes('已交卷 2 / 总席位 2'));
    assert.ok(blindBox.querySelector('[data-blind-seat="rev-a"]'));
    assert.ok(blindBox.querySelector('[data-blind-seat="rev-b"]'));

    const railBox = env.root.querySelector('[data-template-visual="review-loop-rail"]')!;
    const i1Node = railBox.querySelector('[data-rail-node="I1"]')!;
    assert.ok(i1Node.collectText().includes('实现'));
    assert.ok(i1Node.querySelector('[data-rail-runs="3"]'), 'ask_return + handover 必须归并至 I1 且标注 3 次');
    const r1Node = railBox.querySelector('[data-rail-node="R1"]')!;
    assert.equal(r1Node.getAttribute('data-blind-hidden'), 'false');
    assert.ok(r1Node.querySelector('[data-rail-verdict="unverified"]'), 'approve+unverified 必须展示待核实而非已通过');
    assert.equal(r1Node.querySelector('[data-rail-verdict="approved"]'), null);
    const i2Node = railBox.querySelector('[data-rail-node="I2"]')!;
    assert.ok(i2Node.collectText().includes('返工'));
    assert.equal(railBox.querySelector('[data-rail-node="I3"]'), null, '首轮续跑绝不可拆成 I3 返工');
    const r2Node = railBox.querySelector('[data-rail-node="R2"]')!;
    assert.equal(r2Node.getAttribute('data-blind-hidden'), 'true');
    assert.ok(r2Node.querySelector('[data-rail-seats="2"]'));
    assert.equal(r2Node.querySelector('[data-rail-verdict]'), null, '盲审隐藏阶段严禁展示任何结论芯片');

    const fullReviewText = env.root.collectText();
    for (const secret of ['SECRET_WAVE4_BLIND_VERDICT_A', 'SECRET_WAVE4_BLIND_VERDICT_B', 'SECRET_BLIND_Q', 'SECRET_BLIND_OPT']) {
      assert.equal(fullReviewText.includes(secret), false, `DOM 严禁泄漏盲审密文 ${secret}`);
    }

    // 2. 选中 salon Case：验证公开第 2 轮（非 segment=3）、跨 segment 保留显式票、顾问席不计分母与盲审屏蔽席不计入公开共识
    env.root.querySelector(`article[data-case-id="${caseSalon.caseId}"]`)!.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector('[data-template-visual="salon-matrix"]')),
      '渲染 salon 共识矩阵',
    );
    const salonBox = env.root.querySelector('[data-template-visual="salon-matrix"]')!;
    assert.equal(salonBox.getAttribute('data-consensus-mode'), 'unanimous');
    assert.equal(salonBox.getAttribute('data-salon-phase'), 'salon_turn');
    assert.equal(salonBox.getAttribute('data-salon-round'), '2');
    assert.ok(salonBox.collectText().includes('公开第 2 轮'));
    const countBadge = salonBox.querySelector('[data-consensus-count]')!;
    assert.equal(countBadge.getAttribute('data-consensus-count'), '1');
    assert.equal(countBadge.getAttribute('data-participant-count'), '3');
    assert.equal(salonBox.querySelector('[data-matrix-seat="arch"]')?.getAttribute('data-matrix-status'), 'consented');
    assert.equal(salonBox.querySelector('[data-matrix-seat="rev"]')?.getAttribute('data-matrix-status'), 'speaking');
    assert.equal(salonBox.querySelector('[data-matrix-seat="sec"]')?.getAttribute('data-matrix-status'), 'blind_masked');
    assert.equal(salonBox.querySelector('[data-matrix-seat="adv"]')?.getAttribute('data-matrix-participant'), 'false');
    assert.ok(salonBox.querySelector('[data-matrix-nonvoting="true"]'));
    assert.equal(env.root.collectText().includes('SECRET_SALON_COMPLETE'), false);

    // 3. 展开母 Case 已结束运行并选中 agy-acp Run（7 条 toolEvents + acp_wire_partial usageSummary）：默认折叠 -> 点击展开 -> 切至 codex-gpt 自动重置展开且隐藏 usage -> 切回自动重置折叠
    const toggleReviewRunsBtn = env.root.querySelector(
      `button[data-action="toggle-case-runs"][data-case-id="${caseReview.caseId}"]`,
    )!;
    assert.ok(toggleReviewRunsBtn, 'caseReview 必须渲染下属已结束运行折叠条');
    toggleReviewRunsBtn.click();
    await waitForDomCondition(
      () => Boolean(env.root.querySelector(`article[data-run-id="${runAgyLong.runId}"]`)),
      '展开 caseReview 已结束运行列表',
    );
    env.root.querySelector(`article[data-run-id="${runAgyLong.runId}"]`)!.click();
    await waitForDomCondition(
      () =>
        Boolean(env.root.querySelector('[data-section="usage-summary"]')) &&
        Boolean(env.root.querySelector('button[data-action="toggle-tool-events"]')),
      '渲染 agy-acp usageSummary 与 toolEvents',
    );

    const usageBox = env.root.querySelector('[data-section="usage-summary"]')!;
    assert.equal(usageBox.getAttribute('data-usage-source'), 'acp_wire_partial');
    assert.equal(usageBox.getAttribute('data-usage-partial'), 'true');
    const usageText = usageBox.collectText();
    assert.ok(usageText.includes('部分统计 (acp_wire_partial)'));
    assert.ok(usageText.includes('18,420') && usageText.includes('48,600') && usageText.includes('72.5%'));
    for (const omitted of ['缓存写', '思考', '峰值上下文', '首步命中率', '缓存掉线', '$']) {
      assert.equal(usageText.includes(omitted), false, `缺失字段 ${omitted} 严禁伪造渲染`);
    }

    const toggleBtn1 = env.root.querySelector('button[data-action="toggle-tool-events"]')!;
    assert.equal(toggleBtn1.getAttribute('aria-expanded'), 'false', '超过 5 条 toolEvents 默认必须折叠');
    assert.ok(toggleBtn1.collectText().includes('展开全部 7 条轨迹'));
    assert.equal(env.root.querySelector('[data-tool-events-expanded="true"]'), null);

    // 点击展开
    toggleBtn1.click();
    await waitForDomCondition(
      () => env.root.querySelector('button[data-action="toggle-tool-events"]')?.getAttribute('aria-expanded') === 'true',
      '展开全部 7 条工具轨迹',
    );
    assert.ok(env.root.querySelector('[data-tool-category="file"]'));
    assert.ok(env.root.querySelector('[data-tool-category="command"]'));
    assert.ok(env.root.querySelector('[data-tool-category="search"]'));
    assert.ok(env.root.querySelector('[data-tool-category="mcp"]'));
    assert.ok(env.root.querySelector('[data-tool-category="other"]'));

    // 切换至 codex-gpt（已公开 R1 评审，3 条 toolEvents，带伪造 usageSummary）-> 非盲审、usage 行严禁渲染，toolEvents 重置为展开
    env.root.querySelector(`article[data-run-id="${runCodexShort.runId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-detail-run-id="run-w4-codex-short"]') !== null,
      '切换至 codex-gpt Run',
    );
    assert.equal(
      env.root.querySelector('[data-detail-run-id="run-w4-codex-short"]')?.getAttribute('data-blind-hidden'),
      'false',
      '已公开 R1 codex-gpt Run 不应被盲审屏蔽',
    );
    assert.equal(env.root.querySelector('[data-section="usage-summary"]'), null, '非 agy-acp 严禁渲染 AGY usage 行');
    assert.equal(
      env.root.querySelector('button[data-action="toggle-tool-events"]')?.getAttribute('aria-expanded'),
      'true',
      '3 条 toolEvents 默认展开',
    );

    // 切回 runAgyLong -> 折叠态自动按新 Run 条数（7 > 5）重置为折叠
    env.root.querySelector(`article[data-run-id="${runAgyLong.runId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-detail-run-id="run-w4-agy-long"]') !== null,
      '切回 agy-acp Run',
    );
    assert.equal(
      env.root.querySelector('button[data-action="toggle-tool-events"]')?.getAttribute('aria-expanded'),
      'false',
      '切回 >5 条 Run 必须自动重置为默认折叠',
    );

    // 4. 选中盲审隐藏 agy-acp Run：严禁渲染 usage-summary 与 tool-events
    env.root.querySelector(`article[data-run-id="${runBlindAgy.runId}"]`)!.click();
    await waitForDomCondition(
      () => env.root.querySelector('[data-detail-run-id="run-w4-blind-agy"]') !== null,
      '切换至盲审隐藏 agy-acp Run',
    );
    assert.ok(env.root.querySelector('[data-blind-masked="true"]'));
    assert.equal(env.root.querySelector('[data-section="usage-summary"]'), null);
    assert.equal(env.root.querySelector('[data-section="tool-events"]'), null);
    assert.equal(env.root.collectText().includes('SECRET_BLIND_TOOL_EVENT'), false);
    assert.equal(env.root.collectText().includes('77,777'), false);
  } finally {
    cleanup?.();
    env.restoreGlobals();
  }
});
