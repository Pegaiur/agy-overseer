// Batch 3 协议闭环集成测试：review_loop 自主闭环、ReviewBasis 去 0/0/0、防乒乓、配对预算、容错与新多 Worker 组合。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { isValidSignalFile } from '../../../src/sidecar/signals.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

function actionBlock(obj) {
  return `\n\n\`\`\`ovsr-action\n${JSON.stringify(obj)}\n\`\`\``;
}

function makeFrozenWorktreeManager(runsDir, stateMap) {
  return {
    async prepareWorktree({ projectRoot, runId }) {
      const wtPath = path.join(projectRoot, `.fake-wt-${runId}`);
      fs.mkdirSync(wtPath, { recursive: true });
      return {
        worktreePath: wtPath,
        worktreeCwd: wtPath,
        cwdRel: '',
        repoKey: 'repo:fake',
        baseline: { commitRef: 'base000' },
        worktreeLifecycle: {},
      };
    },
    async attachExistingWorktree({ worktreePath }) {
      return { attached: true, kind: 'worktree', worktreeCwd: worktreePath, repoKey: 'repo:fake' };
    },
    async inspectChanges() {
      const cur = stateMap.current;
      return {
        changed: cur.changed ?? [],
        added: cur.added ?? [],
        deleted: cur.deleted ?? [],
        outOfScope: [],
        rawDiff: cur.diff ?? '',
      };
    },
    async freezeArtifacts({ runId, changes, reportText }) {
      const dir = path.join(runsDir, runId);
      fs.mkdirSync(dir, { recursive: true });
      const addedFiles = [];
      for (const rel of changes.added ?? []) {
        const addedPath = path.join(dir, 'added', ...rel.split('/'));
        fs.mkdirSync(path.dirname(addedPath), { recursive: true });
        const body = stateMap.current.addedContents?.[rel] ?? '';
        fs.writeFileSync(addedPath, body, 'utf8');
        addedFiles.push({
          path: rel,
          frozenPath: addedPath,
          truncated: false,
          bytes: Buffer.byteLength(body, 'utf8'),
        });
      }
      const filesPath = path.join(dir, 'files.json');
      const diffPath = path.join(dir, 'diff.patch');
      const reportPath = path.join(dir, 'report.md');
      fs.writeFileSync(
        filesPath,
        JSON.stringify({
          changed: changes.changed ?? [],
          added: changes.added ?? [],
          deleted: changes.deleted ?? [],
          outOfScope: [],
          addedFiles,
        }),
        'utf8',
      );
      fs.writeFileSync(diffPath, changes.rawDiff ?? '', 'utf8');
      if (reportText) fs.writeFileSync(reportPath, reportText, 'utf8');
      return { artifactDir: dir, filesPath, diffPath, reportPath: reportText ? reportPath : null, addedFiles };
    },
  };
}

test('review_loop direct 1v1 显式 changed 自动 I1→R1→I2→R2 同段闭环且消灭假 0/0/0', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-proto-direct-loop-');
  const seenPrompts = [];
  let revCalls = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          seenPrompts.push({ memberId: spec.memberId, phase: spec.input?.phase, tc: spec.input?.turnContext, prompt: spec.rawPrompt });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'author' && spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'PRIVATE_AUTHOR_IMPL_V1' });
            return;
          }
          if (spec.memberId === 'author' && spec.input?.phase === 'rework') {
            finish({ status: 'completed', reportText: `已完成修改 V2${actionBlock({ action: 'complete', outcome: 'changed' })}` });
            return;
          }
          revCalls += 1;
          if (revCalls === 1) {
            finish({ status: 'completed', reportText: `发现并发缺陷${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
            return;
          }
          finish({ status: 'completed', reportText: `全部验证通过${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        },
      }),
    ],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-proto-direct-loop',
      template: 'review_loop',
      brief: '直接模式 1v1 自主闭环',
      projectPath: projectDir,
      maxRuns: 4,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();

  const finalCase = h.store.getCase(started.receipt.caseId, { viewer: 'external' });
  assert.equal(finalCase.state, 'waiting');
  assert.equal(finalCase.segment, 1, '自主闭环不得递增 segment');
  assert.equal(finalCase.exit.class, 'converged');
  assert.equal(finalCase.exit.reason, 'review_approved');
  assert.equal(finalCase.runs.length, 4);

  const deliveries = finalCase.posts.filter((p) => p.kind === 'delivery');
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].payload.reviewBasis.kind, 'live');
  assert.equal(deliveries[0].payload.changed, undefined);
  assert.equal(deliveries[0].payload.added, undefined);
  assert.equal(deliveries[0].payload.deleted, undefined);
  assert.equal(finalCase.currentV, deliveries[1].id);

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
    const projectDir = withTempDir(t, `ovsr-proto-rw-${item.key}-`);
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [
        createFakeDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
            if (spec.input?.phase === 'implement') {
              finish({ status: 'completed', reportText: 'impl v1' });
            } else if (spec.input?.phase === 'review') {
              finish({ status: 'completed', reportText: `需要返工${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
            } else {
              finish({ status: 'completed', reportText: item.report });
            }
          },
        }),
      ],
    });
    const res = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-rw-${item.key}`,
        template: 'review_loop',
        brief: `防乒乓 ${item.key}`,
        projectPath: projectDir,
        maxRuns: 6,
        maxReworks: 1,
        members: [
          { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        ],
      },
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

test('review_loop worktree 客观有变更容忍隐式 changed、客观零变更强制阻断 rework_no_change、unavailable 降级', async (t) => {
  // A) 客观有变更 + 漏写 outcome -> 隐式 changed 自动 R2 并批准
  const projA = withTempDir(t, 'ovsr-proto-wt-implicit-');
  const stateA = { current: { changed: ['a.mjs'], diff: 'diff v1\n' } };
  let rCallsA = 0;
  const storeA = createStoreHarness(t);
  const hA2 = createEngineHarness(t, {
    storeHarness: storeA,
    contextBuilder: CASE_CONTEXT_BUILDER,
    worktreeManager: makeFrozenWorktreeManager(storeA.runsDir, stateA),
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'impl v1' });
          } else if (spec.input?.phase === 'rework') {
            stateA.current = { changed: ['a.mjs'], diff: 'diff v2 changed\n' };
            finish({ status: 'completed', reportText: '已修改 v2，未附控制块' });
          } else {
            rCallsA += 1;
            finish({
              status: 'completed',
              reportText: rCallsA === 1
                ? `请修复${actionBlock({ action: 'complete', outcome: 'changes_requested' })}`
                : `通过${actionBlock({ action: 'complete', outcome: 'approve' })}`,
            });
          }
        },
      }),
    ],
  });
  const resA = await hA2.startCase({
    input: {
      action: 'start',
      requestId: 'req-wt-implicit-ok',
      template: 'review_loop',
      workspace: { mode: 'worktree' },
      brief: 'worktree 隐式 changed',
      projectPath: projA,
      maxRuns: 4,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hA2.assertIdle();
  const cA = hA2.store.getCase(resA.receipt.caseId);
  assert.equal(cA.exit.class, 'converged');
  assert.equal(cA.exit.reason, 'review_approved');
  assert.equal(cA.segment, 1);
  const v2A = cA.posts.filter((p) => p.kind === 'delivery')[1];
  assert.equal(v2A.payload.implicitOutcome, true);
  assert.equal(v2A.payload.outcome, 'changed');
  assert.equal(v2A.payload.reviewBasis.kind, 'frozen');
  assert.equal(v2A.payload.reviewBasis.hasChanges, true);

  // B) 与上一版冻结材料字节完全一致 -> 即便申报 changed 仍强制阻断 rework_no_change
  const projB = withTempDir(t, 'ovsr-proto-wt-nochange-');
  const stateB = { current: { changed: ['a.mjs'], added: ['n.txt'], diff: 'same diff\n', addedContents: { 'n.txt': 'same' } } };
  const storeB = createStoreHarness(t);
  const hBReal = createEngineHarness(t, {
    storeHarness: storeB,
    contextBuilder: CASE_CONTEXT_BUILDER,
    worktreeManager: makeFrozenWorktreeManager(storeB.runsDir, stateB),
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'v1' });
          } else if (spec.input?.phase === 'review') {
            finish({ status: 'completed', reportText: `需要改动${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
          } else {
            finish({ status: 'completed', reportText: `谎报已改${actionBlock({ action: 'complete', outcome: 'changed' })}` });
          }
        },
      }),
    ],
  });
  const resB = await hBReal.startCase({
    input: {
      action: 'start',
      requestId: 'req-wt-same-blocked',
      template: 'review_loop',
      workspace: { mode: 'worktree' },
      brief: '客观零实质变更阻断',
      projectPath: projB,
      maxRuns: 6,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hBReal.assertIdle();
  const cB = hBReal.store.getCase(resB.receipt.caseId);
  assert.equal(cB.exit.class, 'needs_ruling');
  assert.equal(cB.exit.reason, 'rework_no_change');
  assert.equal(cB.runs.filter((r) => r.input?.phase === 'review').length, 1);

  // C) 冻结产物缺失 -> reviewBasis.unavailable，R1 声明 approve 降级 review_unverified 且提示零 0/0/0
  const projC = withTempDir(t, 'ovsr-proto-wt-unavail-');
  let r1PromptC = '';
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    worktreeManager: {
      async prepareWorktree({ projectRoot, runId }) {
        const wtPath = path.join(projectRoot, `.wt-${runId}`);
        fs.mkdirSync(wtPath, { recursive: true });
        return { worktreePath: wtPath, worktreeCwd: wtPath, cwdRel: '', repoKey: 'repo:c', baseline: { commitRef: 'base' }, worktreeLifecycle: {} };
      },
      async attachExistingWorktree({ worktreePath }) {
        return { attached: true, kind: 'worktree', worktreeCwd: worktreePath, repoKey: 'repo:c' };
      },
    },
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'no artifacts' });
          } else {
            r1PromptC = spec.rawPrompt;
            finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
          }
        },
      }),
    ],
  });
  const resC = await hC.startCase({
    input: {
      action: 'start',
      requestId: 'req-wt-unavail',
      template: 'review_loop',
      workspace: { mode: 'worktree' },
      brief: 'unavailable 降级测试',
      projectPath: projC,
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const cC = hC.store.getCase(resC.receipt.caseId);
  assert.equal(cC.posts.find((p) => p.kind === 'delivery').payload.reviewBasis.kind, 'unavailable');
  assert.ok(r1PromptC.includes('[交付依据不可用]'));
  assert.equal(r1PromptC.includes('0/0/0'), false);
  assert.equal(cC.exit.class, 'needs_ruling');
  assert.equal(cC.exit.reason, 'review_unverified');
});

test('评审仲裁优先级：actionError > ask_human > review_unverified（零正则）；缺卷 review_incomplete 不广播', async (t) => {
  const runScenario = async (name, replyMap) => {
    const projectDir = withTempDir(t, `ovsr-proto-arb-${name}-`);
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [
        createFakeDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
            if (spec.input?.phase === 'implement') {
              finish({ status: 'completed', reportText: 'v1' });
              return;
            }
            finish(replyMap[spec.memberId]);
          },
        }),
      ],
    });
    const res = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-arb-${name}`,
        template: 'review_loop',
        brief: `arb-${name}`,
        projectPath: projectDir,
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

  // actionError 优先于 ask_human
  const errCase = await runScenario('err', {
    r1: { status: 'completed', reportText: 'bad\n\n```ovsr-action\n{bad\n```' },
    r2: { status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: 'Q?' })}` },
  });
  assert.equal(errCase.exit.reason, 'invalid_action');

  // ask_human 优先于 unverified / approve，且收集全部引用
  const askCase = await runScenario('ask', {
    r1: { status: 'completed', reportText: `请裁决${actionBlock({ action: 'ask_human', question: '选A还是B?' })}` },
    r2: { status: 'completed', reportText: `待核实${actionBlock({ action: 'complete', outcome: 'unverified' })}` },
  });
  assert.equal(askCase.exit.class, 'needs_ruling');
  assert.equal(askCase.exit.reason, 'ask_human');
  assert.deepEqual(askCase.exit.anchor.askerMemberIds, ['r1']);
  assert.equal(askCase.exit.anchor.questionPostIds.length, 1);

  // 无控制块纯正文（即便含「需要修改」或「LGTM」）均落 review_unverified
  const proseCase = await runScenario('prose', {
    r1: { status: 'completed', reportText: '结论：需要修改，存在 P0' },
    r2: { status: 'completed', reportText: '通过，无需修改，LGTM' },
  });
  assert.equal(proseCase.exit.reason, 'review_unverified');

  // 缺必答卷且无在途 -> fault / review_incomplete，绝不广播且旧 Q 封存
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

test('配对预算守恒（返工前与生产期 ask_peer/handover）及热删预设转 fault/worker_preset_missing', async (t) => {
  // 1) 1v2 自动返工前核验 remainingRuns >= 1 + 2 = 3
  const proj1 = withTempDir(t, 'ovsr-proto-pair-budget-');
  const h1 = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') finish({ status: 'completed', reportText: 'v1' });
          else finish({ status: 'completed', reportText: `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
        },
      }),
    ],
  });
  const r1 = await h1.startCase({
    input: {
      action: 'start',
      requestId: 'req-pair-1v2',
      template: 'review_loop',
      brief: '1v2 四次预算',
      projectPath: proj1,
      maxRuns: 4,
      maxReworks: 1,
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
  const proj2 = withTempDir(t, 'ovsr-proto-floor-ask-');
  const h2 = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '核实' })}` });
        },
      }),
    ],
  });
  const r2 = await h2.startCase({
    input: {
      action: 'start',
      requestId: 'req-floor-ask',
      template: 'review_loop',
      brief: '生产期预算底线',
      projectPath: proj2,
      maxRuns: 3,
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

  // 3) 热删 custom-rev 预设 -> 诚实落 waiting + ExitFact(class: 'fault', reason: 'worker_preset_missing') + .done 信号
  const proj3 = withTempDir(t, 'ovsr-proto-hot-del-');
  const baseWorkers = buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, presets: [{ id: 'custom-rev', adapter: 'agy-acp', label: '热删评审' }] }),
    { source: 'file' },
  );
  const mutableWorkers = {
    revision: 1,
    source: 'test',
    workers: [...baseWorkers.workers],
    byId: { ...baseWorkers.byId },
    warnings: [],
  };
  const h3 = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: mutableWorkers,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          delete mutableWorkers.byId['custom-rev'];
          mutableWorkers.workers = mutableWorkers.workers.filter((w) => w.id !== 'custom-rev');
          mutableWorkers.revision += 1;
          finish({ status: 'completed', reportText: 'impl v1' });
        },
      }),
    ],
  });
  const r3 = await h3.startCase({
    input: {
      action: 'start',
      requestId: 'req-hot-del-rev',
      template: 'review_loop',
      brief: '热删评审预设容错',
      projectPath: proj3,
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'rev', role: 'reviewer', profile: 'custom-rev', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h3.assertIdle();
  await h3.signals.flush(1000);
  const c3 = h3.store.getCase(r3.receipt.caseId);
  assert.equal(c3.state, 'waiting');
  assert.equal(c3.exit.class, 'fault');
  assert.equal(c3.exit.reason, 'worker_preset_missing');
  assert.equal(
    await isValidSignalFile(path.join(h3.signalsDir, `${c3.id}.s1.done`), `${c3.id}.s1`, h3.signalsDir),
    true,
  );
});

test('新组合一：实施 + 侧翼顾问 + 盲审（ask_return 严格保留 stage/cycle，顾问不参审，不重复扣 maxReworks）', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-proto-combo-advisor-');
  let implAsked = false;
  let reworkAsked = false;
  let revCalls = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'adv') {
            finish({ status: 'completed', reportText: 'ADV_GUIDANCE_OK' });
            return;
          }
          if (spec.memberId === 'author') {
            if (spec.input?.turnContext?.stage === 'implement' && !implAsked) {
              implAsked = true;
              finish({ status: 'completed', reportText: `先问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '接口契约?' })}` });
              return;
            }
            if (spec.input?.turnContext?.stage === 'implement') {
              assert.equal(spec.input.turnContext.via, 'ask_return');
              assert.equal(spec.input.turnContext.cycle, 0);
              finish({ status: 'completed', reportText: 'impl v1 done' });
              return;
            }
            if (spec.input?.turnContext?.stage === 'rework' && !reworkAsked) {
              reworkAsked = true;
              assert.equal(spec.input.turnContext.cycle, 1);
              finish({ status: 'completed', reportText: `返工前问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '边界?' })}` });
              return;
            }
            assert.equal(spec.input.turnContext.stage, 'rework');
            assert.equal(spec.input.turnContext.via, 'ask_return');
            assert.equal(spec.input.turnContext.cycle, 1);
            finish({ status: 'completed', reportText: `返工完成${actionBlock({ action: 'complete', outcome: 'changed' })}` });
            return;
          }
          revCalls += 1;
          finish({
            status: 'completed',
            reportText: revCalls === 1
              ? `需要返工${actionBlock({ action: 'complete', outcome: 'changes_requested' })}`
              : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}`,
          });
        },
      }),
    ],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-combo-adv',
      template: 'review_loop',
      brief: '实施 + 顾问 + 盲审',
      projectPath: projectDir,
      maxRuns: 10,
      maxReworks: 1,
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
  for (const q of blindSolicits) {
    assert.deepEqual(q.toMembers, ['r1'], '顾问绝不能参与盲审');
  }
});

test('新组合二：双写者接力 + 盲审（中途交棒不产有效交付/不提前盲审，默认最后交付者返工）', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-proto-combo-relay-');
  let revCalls = 0;
  const reworkAuthors = [];

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'a1') {
            finish({ status: 'completed', reportText: `交棒 a2${actionBlock({ action: 'handover', to: 'a2', nextStep: '完成剩余模块' })}` });
            return;
          }
          if (spec.memberId === 'a2' && spec.input?.turnContext?.stage === 'implement') {
            assert.equal(spec.input.turnContext.via, 'handover');
            assert.equal(spec.input.turnContext.cycle, 0);
            finish({ status: 'completed', reportText: 'a2 完成首版交付' });
            return;
          }
          if (spec.input?.turnContext?.stage === 'rework') {
            reworkAuthors.push(spec.memberId);
            assert.equal(spec.input.turnContext.cycle, 1);
            finish({ status: 'completed', reportText: `a2 返工完成${actionBlock({ action: 'complete', outcome: 'changed' })}` });
            return;
          }
          revCalls += 1;
          finish({
            status: 'completed',
            reportText: revCalls === 1
              ? `需要返工${actionBlock({ action: 'complete', outcome: 'changes_requested' })}`
              : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}`,
          });
        },
      }),
    ],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-combo-relay',
      template: 'review_loop',
      brief: '双写者接力 + 盲审',
      projectPath: projectDir,
      maxRuns: 8,
      maxReworks: 1,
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
  assert.equal(deliveries[0].payload.isValidDelivery, false, '中途交棒不得产生有效交付');
  assert.equal(deliveries[1].fromMember, 'a2');
  assert.equal(deliveries[1].payload.isValidDelivery, true);
  assert.deepEqual(reworkAuthors, ['a2'], '默认应由最后实际交付者 a2 承担后续返工');
});
