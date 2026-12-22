// 协议闭环集成测试：review_loop 自主闭环、ReviewBasis 冻结/实时/截断/缺前版/>100 帖比较、防乒乓、配对预算、热删预设与多 Worker 组合。
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CASE_CONTEXT_BUILDER,
  RL_MEMBERS,
  actionBlock,
  assertDoneSignal,
  createFakeWorktreeManager,
  makeMutableWorkersState,
} from '../../support/case-protocol.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

test('review_loop direct 1v1 显式 changed 自动 I1→R1→I2→R2 同段闭环且消灭假 0/0/0', async (t) => {
  const seenPrompts = [];
  let revCalls = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        seenPrompts.push({ memberId: spec.memberId, phase: spec.input?.phase, tc: spec.input?.turnContext, prompt: spec.rawPrompt });
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author' && spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'PRIVATE_AUTHOR_IMPL_V1' });
        if (spec.memberId === 'author' && spec.input?.phase === 'rework') return finish({ status: 'completed', reportText: `已完成修改 V2${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        revCalls += 1;
        finish({
          status: 'completed',
          reportText: revCalls === 1
            ? `发现并发缺陷${actionBlock({ action: 'complete', outcome: 'changes_requested' })}`
            : `全部验证通过${actionBlock({ action: 'complete', outcome: 'approve' })}`,
        });
      },
    })],
  });

  const started = await h.startCase({
    input: { action: 'start', requestId: 'req-proto-direct-loop', template: 'review_loop', brief: '直接模式 1v1 自主闭环', projectPath: withTempDir(t, 'ovsr-proto-direct-loop-'), maxRuns: 4, maxReworks: 1, members: RL_MEMBERS },
  });
  await h.assertIdle();

  const c = h.store.getCase(started.receipt.caseId, { viewer: 'external' });
  assert.equal(c.state, 'waiting');
  assert.equal(c.segment, 1, '自主闭环不得递增 segment');
  assert.equal(c.exit.class, 'converged');
  assert.equal(c.exit.reason, 'review_approved');
  assert.equal(c.runs.length, 4);

  const deliveries = c.posts.filter((p) => p.kind === 'delivery');
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].payload.reviewBasis.kind, 'live');
  assert.equal(deliveries[0].payload.changed, undefined);
  assert.equal(deliveries[0].payload.added, undefined);
  assert.equal(deliveries[0].payload.deleted, undefined);
  assert.equal(c.currentV, deliveries[1].id);

  const r1Prompt = seenPrompts.find((p) => p.memberId === 'r1' && p.tc?.cycle === 0);
  assert.ok(r1Prompt);
  assert.ok(r1Prompt.prompt.includes('主工作区实时现场交付（未冻结）'));
  assert.equal(r1Prompt.prompt.includes('0/0/0'), false, 'direct 模式严禁输出假 0/0/0');
  assert.equal(r1Prompt.prompt.includes('PRIVATE_AUTHOR_IMPL_V1'), false);
  assert.ok(r1Prompt.prompt.includes('"outcome":"approve"'));
  assert.equal(r1Prompt.prompt.includes('ask_peer'), false);
  assert.equal(r1Prompt.prompt.includes('handover'), false);

  const reworkPrompt = seenPrompts.find((p) => p.phase === 'rework');
  assert.ok(reworkPrompt.prompt.includes('"outcome":"changed"'));
  assert.equal(reworkPrompt.tc.stage, 'rework');
  assert.equal(reworkPrompt.tc.cycle, 1);
  assert.ok(Number.isSafeInteger(reworkPrompt.tc.broadcastPostId));
});

test('review_loop direct 返工防乒乓：漏写/disputed/no_change/跨阶段错写均不推进 current_v 且不自动复审', async (t) => {
  const cases = [
    { key: 'missing', report: '改完但忘了尾块', expectReason: 'rework_outcome_missing' },
    { key: 'disputed', report: `意见不成立${actionBlock({ action: 'complete', outcome: 'disputed' })}`, expectReason: 'rework_disputed' },
    { key: 'no_change', report: `无需修改${actionBlock({ action: 'complete', outcome: 'no_change' })}`, expectReason: 'rework_no_change' },
    { key: 'cross_stage', report: `错写评审结论${actionBlock({ action: 'complete', outcome: 'approve' })}`, expectReason: 'invalid_action' },
  ];
  for (const item of cases) {
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'impl v1' });
          if (spec.input?.phase === 'review') return finish({ status: 'completed', reportText: `需要返工${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
          finish({ status: 'completed', reportText: item.report });
        },
      })],
    });
    const res = await h.startCase({
      input: { action: 'start', requestId: `req-rw-${item.key}`, template: 'review_loop', brief: `防乒乓 ${item.key}`, projectPath: withTempDir(t, `ovsr-proto-rw-${item.key}-`), maxRuns: 6, maxReworks: 1, members: RL_MEMBERS },
    });
    await h.assertIdle();
    const c = h.store.getCase(res.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(c.state, 'waiting');
    assert.equal(c.exit.class, 'needs_ruling', item.key);
    assert.equal(c.exit.reason, item.expectReason, item.key);
    const deliveries = c.posts.filter((p) => p.kind === 'delivery');
    assert.equal(deliveries.length, 2, item.key);
    assert.equal(deliveries[1].payload.isValidDelivery, false, item.key);
    assert.equal(c.currentV, deliveries[0].id, `${item.key} 不得推进 currentV`);
    assert.equal(c.runs.filter((r) => r.input?.phase === 'review').length, 1, `${item.key} 不得自动触发 R2`);
  }
});

test('review_loop worktree 冻结比较：隐式 changed、客观零变更、unavailable、截断/缺前版与 >100 帖定位', async (t) => {
  const runWt = async (name, { initial, enableFreeze = true, setup }) => {
    const storeH = createStoreHarness(t);
    const state = { current: initial };
    let r1Prompt = '';
    const h = createEngineHarness(t, {
      storeHarness: storeH,
      contextBuilder: CASE_CONTEXT_BUILDER,
      worktreeManager: createFakeWorktreeManager(storeH.runsDir, state, { repoKey: `repo:${name}`, enableFreeze }),
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'review' && !r1Prompt) r1Prompt = spec.rawPrompt;
          finish(setup(spec, state, storeH.store));
        },
      })],
    });
    const res = await h.startCase({
      input: { action: 'start', requestId: `req-wt-${name}`, template: 'review_loop', workspace: { mode: 'worktree' }, brief: name, projectPath: withTempDir(t, `ovsr-proto-wt-${name}-`), maxRuns: 6, maxReworks: 1, members: RL_MEMBERS },
    });
    await h.assertIdle();
    return { c: h.store.getCase(res.receipt.caseId, { viewer: 'internal_gather' }), r1Prompt, store: h.store };
  };

  // A) 客观有变更 + 漏写 outcome -> 隐式 changed 自动 R2 并批准
  let rCallsA = 0;
  const resA = await runWt('implicit-ok', {
    initial: { changed: ['a.mjs'], diff: 'diff v1\n' },
    setup: (spec, state) => {
      if (spec.input?.phase === 'implement') return { status: 'completed', reportText: 'impl v1' };
      if (spec.input?.phase === 'rework') {
        state.current = { changed: ['a.mjs'], diff: 'diff v2 changed\n' };
        return { status: 'completed', reportText: '已修改 v2，未附控制块' };
      }
      rCallsA += 1;
      return { status: 'completed', reportText: rCallsA === 1 ? `请修复${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `通过${actionBlock({ action: 'complete', outcome: 'approve' })}` };
    },
  });
  assert.equal(resA.c.exit.class, 'converged');
  assert.equal(resA.c.exit.reason, 'review_approved');
  assert.equal(resA.c.segment, 1);
  const v2A = resA.c.posts.filter((p) => p.kind === 'delivery')[1];
  assert.equal(v2A.payload.implicitOutcome, true);
  assert.equal(v2A.payload.outcome, 'changed');
  assert.equal(v2A.payload.reviewBasis.kind, 'frozen');
  assert.equal(v2A.payload.reviewBasis.hasChanges, true);

  // B) 与上一版冻结材料字节一致 -> 即便申报 changed 仍强制阻断 rework_no_change
  const resB = await runWt('same-blocked', {
    initial: { changed: ['a.mjs'], added: ['n.txt'], diff: 'same diff\n', addedContents: { 'n.txt': 'same' } },
    setup: (spec) => {
      if (spec.input?.phase === 'implement') return { status: 'completed', reportText: 'v1' };
      if (spec.input?.phase === 'review') return { status: 'completed', reportText: `需要改动${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` };
      return { status: 'completed', reportText: `谎报已改${actionBlock({ action: 'complete', outcome: 'changed' })}` };
    },
  });
  assert.equal(resB.c.exit.class, 'needs_ruling');
  assert.equal(resB.c.exit.reason, 'rework_no_change');
  assert.equal(resB.c.runs.filter((r) => r.input?.phase === 'review').length, 1);

  // C) 冻结产物缺失 -> reviewBasis.unavailable，R1 声明 approve 降级 review_unverified 且提示零 0/0/0
  const resC = await runWt('unavail', {
    initial: {},
    enableFreeze: false,
    setup: (spec) => (spec.input?.phase === 'implement'
      ? { status: 'completed', reportText: 'no artifacts' }
      : { status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` }),
  });
  assert.equal(resC.c.posts.find((p) => p.kind === 'delivery').payload.reviewBasis.kind, 'unavailable');
  assert.ok(resC.r1Prompt.includes('[交付依据不可用]'));
  assert.equal(resC.r1Prompt.includes('0/0/0'), false);
  assert.equal(resC.c.exit.reason, 'review_unverified');

  // D) diff 截断 / 前版 diff 缺失 -> unavailable + review_unverified，绝不隐式放行
  for (const [name, setup] of [
    ['diff-truncated', (spec, state) => {
      state.current = { changed: ['a.mjs'], diff: 'v1', diffTruncated: true };
      return spec.input?.phase === 'review'
        ? { status: 'completed', reportText: `改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` }
        : { status: 'completed', reportText: spec.input?.phase === 'implement' ? 'v1' : '漏写 outcome 且 diff 截断' };
    }],
    ['prev-diff-missing', (spec, state) => {
      if (spec.input?.phase === 'implement') {
        state.current = { changed: ['a.mjs'], diff: 'v1', deleteAfterFreeze: ['diff'] };
        return { status: 'completed', reportText: 'v1' };
      }
      if (spec.input?.phase === 'review') return { status: 'completed', reportText: `改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` };
      state.current = { changed: ['a.mjs'], diff: 'v1' };
      return { status: 'completed', reportText: '未附尾块且前版 diff 缺失' };
    }],
  ]) {
    const r = await runWt(name, { initial: { changed: ['a.mjs'], diff: 'v1' }, setup });
    assert.equal(r.c.exit.reason, 'review_unverified', name);
    assert.equal(r.c.runs.filter((x) => x.input?.phase === 'review').length, 1, name);
    assert.equal(r.c.posts.filter((p) => p.kind === 'delivery')[1].payload.reviewBasis.kind, 'unavailable', name);
  }

  // E) >100 帖仍能定位 prevDelivery 阻断零变更
  let fillerDone = false;
  const resE = await runWt('over-100-posts', {
    initial: { changed: ['a.mjs'], diff: 'v1' },
    setup: (spec, _state, store) => {
      if (spec.input?.phase === 'implement') return { status: 'completed', reportText: 'v1' };
      if (spec.input?.phase === 'review') {
        if (!fillerDone) {
          fillerDone = true;
          for (let i = 0; i < 105; i += 1) {
            store.posts.appendSolicit({ caseId: spec.caseId, segment: 1, toMembers: ['r1'], payload: { filler: i, returnFromAsk: true } });
          }
        }
        return { status: 'completed', reportText: `改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` };
      }
      return { status: 'completed', reportText: '未修改' };
    },
  });
  assert.equal(resE.c.exit.reason, 'rework_no_change');
  const deliveriesE = resE.store.posts.listPostsByCaseAndKind(resE.c.id, 'delivery', { viewer: 'internal_gather' });
  assert.equal(deliveriesE[1].payload.reviewBasis.kind, 'frozen');
});

test('评审仲裁优先级：actionError > ask_human > review_unverified（零正则）；缺卷 review_incomplete 不广播', async (t) => {
  const runScenario = async (name, replyMap) => {
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
          finish(replyMap[spec.memberId]);
        },
      })],
    });
    const res = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-arb-${name}`,
        template: 'review_loop',
        brief: `arb-${name}`,
        projectPath: withTempDir(t, `ovsr-proto-arb-${name}-`),
        maxRuns: 6,
        maxReworks: 1,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
          { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
    });
    await h.assertIdle();
    return h.store.getCase(res.receipt.caseId, { viewer: 'external' });
  };

  const errCase = await runScenario('err', {
    r1: { status: 'completed', reportText: 'bad\n\n```ovsr-action\n{bad\n```' },
    r2: { status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: 'Q?' })}` },
  });
  assert.equal(errCase.exit.reason, 'invalid_action');

  const askCase = await runScenario('ask', {
    r1: { status: 'completed', reportText: `请裁决${actionBlock({ action: 'ask_human', question: '选A还是B?' })}` },
    r2: { status: 'completed', reportText: `待核实${actionBlock({ action: 'complete', outcome: 'unverified' })}` },
  });
  assert.equal(askCase.exit.class, 'needs_ruling');
  assert.equal(askCase.exit.reason, 'ask_human');
  assert.deepEqual(askCase.exit.anchor.askerMemberIds, ['r1']);
  assert.equal(askCase.exit.anchor.questionPostIds.length, 1);

  const proseCase = await runScenario('prose', {
    r1: { status: 'completed', reportText: '结论：需要修改，存在 P0' },
    r2: { status: 'completed', reportText: '通过，无需修改，LGTM' },
  });
  assert.equal(proseCase.exit.reason, 'review_unverified');

  const incCase = await runScenario('inc', {
    r1: { status: 'failed', reason: 'crash' },
    r2: { status: 'completed', reportText: `通过${actionBlock({ action: 'complete', outcome: 'approve' })}` },
  });
  assert.equal(incCase.exit.class, 'fault');
  assert.equal(incCase.exit.reason, 'review_incomplete');
  assert.equal(incCase.posts.filter((p) => p.kind === 'broadcast').length, 0);
  assert.equal(incCase.blindReviewPending, true);
  assert.equal(incCase.blockingBlind.blocked, false);
});

test('配对预算守恒（返工前与生产期 ask_peer）及热删预设转 fault/worker_preset_missing', async (t) => {
  // 1) 1v2 自动返工前核验 remainingRuns >= 1 + 2 = 3
  const h1 = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        finish({ status: 'completed', reportText: spec.input?.phase === 'implement' ? 'v1' : `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
      },
    })],
  });
  const r1 = await h1.startCase({
    input: {
      action: 'start', requestId: 'req-pair-1v2', template: 'review_loop', brief: '1v2 四次预算', projectPath: withTempDir(t, 'ovsr-proto-pair-budget-'), maxRuns: 4, maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h1.assertIdle();
  const c1 = h1.store.getCase(r1.receipt.caseId);
  assert.equal(c1.exit.class, 'needs_ruling');
  assert.equal(c1.exit.reason, 'budget_exhausted');
  assert.equal(c1.remainingRuns, 1);
  assert.ok(Number.isSafeInteger(c1.exit.anchor.broadcastPostId));
  assert.equal(c1.runs.filter((r) => r.input?.phase === 'rework').length, 0);

  // 2) 生产期 end_turn ask_peer 不得挤占复审底线（maxRuns=3, 剩余 2，ask 需 2+1=3 > 2）
  const h2 = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        finish({ status: 'completed', reportText: `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '核实' })}` });
      },
    })],
  });
  const r2 = await h2.startCase({
    input: {
      action: 'start', requestId: 'req-floor-ask', template: 'review_loop', brief: '生产期预算底线', projectPath: withTempDir(t, 'ovsr-proto-floor-ask-'), maxRuns: 3,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'rev', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h2.assertIdle();
  const c2 = h2.store.getCase(r2.receipt.caseId);
  assert.equal(c2.exit.reason, 'budget_exhausted');
  assert.equal(c2.posts.filter((p) => p.kind === 'ask').length, 0);

  // 3) 热删 custom-rev 预设 -> 诚实落 waiting + fault/worker_preset_missing + .done 信号
  const { mutable } = makeMutableWorkersState([{ id: 'custom-rev', adapter: 'agy-acp', label: '热删评审' }]);
  const h3 = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: mutable,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        delete mutable.byId['custom-rev'];
        mutable.workers = mutable.workers.filter((w) => w.id !== 'custom-rev');
        mutable.revision += 1;
        finish({ status: 'completed', reportText: 'impl v1' });
      },
    })],
  });
  const r3 = await h3.startCase({
    input: {
      action: 'start', requestId: 'req-hot-del-rev', template: 'review_loop', brief: '热删评审预设容错', projectPath: withTempDir(t, 'ovsr-proto-hot-del-'), maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'rev', role: 'reviewer', profile: 'custom-rev', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h3.assertIdle();
  const c3 = h3.store.getCase(r3.receipt.caseId);
  assert.equal(c3.state, 'waiting');
  assert.equal(c3.exit.class, 'fault');
  assert.equal(c3.exit.reason, 'worker_preset_missing');
  await assertDoneSignal(h3, c3.id, 1);
});

test('新组合：实施 + 侧翼顾问 + 盲审（ask_return 严格保留 stage/cycle，顾问不参审）', async (t) => {
  let implAsked = false;
  let reworkAsked = false;
  let revCalls = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'adv') return finish({ status: 'completed', reportText: 'ADV_GUIDANCE_OK' });
        if (spec.memberId === 'author') {
          if (spec.input?.turnContext?.stage === 'implement' && !implAsked) {
            implAsked = true;
            return finish({ status: 'completed', reportText: `先问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '接口契约?' })}` });
          }
          if (spec.input?.turnContext?.stage === 'implement') {
            assert.equal(spec.input.turnContext.via, 'ask_return');
            assert.equal(spec.input.turnContext.cycle, 0);
            return finish({ status: 'completed', reportText: 'impl v1 done' });
          }
          if (spec.input?.turnContext?.stage === 'rework' && !reworkAsked) {
            reworkAsked = true;
            assert.equal(spec.input.turnContext.cycle, 1);
            return finish({ status: 'completed', reportText: `返工前问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '边界?' })}` });
          }
          assert.equal(spec.input.turnContext.stage, 'rework');
          assert.equal(spec.input.turnContext.via, 'ask_return');
          assert.equal(spec.input.turnContext.cycle, 1);
          return finish({ status: 'completed', reportText: `返工完成${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        }
        revCalls += 1;
        finish({ status: 'completed', reportText: revCalls === 1 ? `需要返工${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start', requestId: 'req-combo-adv', template: 'review_loop', brief: '实施 + 顾问 + 盲审', projectPath: withTempDir(t, 'ovsr-proto-combo-advisor-'), maxRuns: 10, maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c.exit.class, 'converged');
  assert.equal(c.exit.reason, 'review_approved');
  assert.equal(c.segment, 1);
  const blindSolicits = c.posts.filter((p) => p.kind === 'solicit' && p.payload?.independentReview === true);
  assert.equal(blindSolicits.length, 2);
  for (const q of blindSolicits) assert.deepEqual(q.toMembers, ['r1']);
});

test('新组合：双写者接力 + 盲审（中途交棒不产有效交付/不提前盲审，默认最后交付者返工）', async (t) => {
  let revCalls = 0;
  const reworkAuthors = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'a1') return finish({ status: 'completed', reportText: `交棒 a2${actionBlock({ action: 'handover', to: 'a2', nextStep: '完成剩余模块' })}` });
        if (spec.memberId === 'a2' && spec.input?.turnContext?.stage === 'implement') {
          assert.equal(spec.input.turnContext.via, 'handover');
          assert.equal(spec.input.turnContext.cycle, 0);
          return finish({ status: 'completed', reportText: 'a2 完成首版交付' });
        }
        if (spec.input?.turnContext?.stage === 'rework') {
          reworkAuthors.push(spec.memberId);
          assert.equal(spec.input.turnContext.cycle, 1);
          return finish({ status: 'completed', reportText: `a2 返工完成${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        }
        revCalls += 1;
        finish({ status: 'completed', reportText: revCalls === 1 ? `需要返工${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start', requestId: 'req-combo-relay', template: 'review_loop', brief: '双写者接力 + 盲审', projectPath: withTempDir(t, 'ovsr-proto-combo-relay-'), maxRuns: 8, maxReworks: 1,
      members: [
        { id: 'a1', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['a2'] },
        { id: 'a2', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const c = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c.exit.class, 'converged');
  assert.equal(c.exit.reason, 'review_approved');
  assert.equal(c.segment, 1);
  const deliveries = c.posts.filter((p) => p.kind === 'delivery');
  assert.equal(deliveries[0].fromMember, 'a1');
  assert.equal(deliveries[0].payload.isValidDelivery, false);
  assert.equal(deliveries[1].fromMember, 'a2');
  assert.equal(deliveries[1].payload.isValidDelivery, true);
  assert.deepEqual(reworkAuthors, ['a2']);
});
