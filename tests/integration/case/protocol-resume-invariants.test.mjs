// Batch 3 第二轮盲审 6 项精准缺陷回归测试（严格聚焦：未释放 unknown 自动推进拦截、广播与 currentV 对齐、
// 非交付 reply 禁触发盲审与 writesWorkspace:false 禁派写 Run、全返工恢复路径配对预算守恒、
// 非盲审 consult 混合求助回流仲裁、salon 同轮跨段恢复保留 unanimousMembers 合议票）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

function actionBlock(obj) {
  return `\n\n\`\`\`ovsr-action\n${JSON.stringify(obj)}\n\`\`\``;
}

async function rejectsContractError(fn, expectedCode, expectedReason = null) {
  let caught = null;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `预期抛出 ContractError(${expectedCode})`);
  assert.equal(caught.code, expectedCode);
  if (expectedReason !== null) assert.equal(caught.details?.reason, expectedReason);
  return caught;
}

test('1. 自动推进路径拦截未释放 unknown（inline 子 Run 落 unknown 后完成 I1 严禁重派 R1 或收敛）', async (t) => {
  const proj = withTempDir(t, 'ovsr-inv-unk-auto-');
  const workers = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [
        { id: 'custom-inline-author', adapter: 'agy-acp', label: '作者', inlinePeer: true },
        { id: 'custom-inline-rev', adapter: 'agy-acp', label: '评审', inlinePeer: true },
      ],
    }),
    { source: 'file' },
  );

  let r1Calls = 0;
  let engineRef = null;
  let peerAskRes = null;
  const h = createEngineHarness(t, {
    instanceId: 'inst-inv-1',
    peerServerConfig: { port: 49998, instanceId: 'inst-inv-1' },
    workersState: workers,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        capabilities: { stop: 'protocol', inlinePeer: true },
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'r1' && spec.input?.inline === true) {
            finish({ status: 'unknown', reason: 'child_handle_lost' });
            return;
          }
          if (spec.memberId === 'author') {
            assert.ok(Array.isArray(spec.mcpServers) && spec.mcpServers.length > 0, '必须注入 inline peer MCP');
            const peerToken = spec.mcpServers[0].args
              .find((a) => String(a).startsWith('--peer-token='))
              .slice('--peer-token='.length);
            peerAskRes = await engineRef.engine.handlePeerAsk({
              instanceId: 'inst-inv-1',
              runId: spec.runId,
              peerToken,
              to: 'r1',
              question: '边界是否需要兼容？',
              timeoutMs: 3000,
            });
            finish({ status: 'completed', reportText: 'I1 完成交付' });
            return;
          }
          r1Calls += 1;
          finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        },
      }),
    ],
  });
  engineRef = h;

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-inv-1',
      template: 'review_loop',
      peerMode: 'inline',
      brief: 'inline unknown 阻断自动启动 R1',
      projectPath: proj,
      maxRuns: 6,
      members: [
        { id: 'author', role: 'author', profile: 'custom-inline-author', purpose: 'implement', access: 'write', canAsk: ['r1'] },
        { id: 'r1', role: 'reviewer', profile: 'custom-inline-rev', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();

  assert.equal(peerAskRes?.ok, false);
  const cWait = h.store.getCase(started.receipt.caseId);
  assert.equal(cWait.state, 'waiting');
  assert.equal(cWait.exit.class, 'fault');
  assert.equal(cWait.exit.reason, 'unresolved_runs');
  assert.equal(cWait.unresolvedRunIds.length, 1);
  assert.equal(r1Calls, 0);

  // 未释放前恢复亦拒收
  await rejectsContractError(
    () => h.resume({ requestId: 'req-inv-1-blocked', caseId: cWait.id, expectedRevision: cWait.revision }),
    ERROR_CODES.STALE_CONTROL,
    'unresolved_runs',
  );

  // 显式 release 后方可恢复启动 R1 并收敛
  const rel = await h.controlCase({
    input: {
      action: 'release',
      requestId: 'req-inv-1-rel',
      caseId: cWait.id,
      expectedRevision: cWait.revision,
      runId: cWait.unresolvedRunIds[0],
      confirmedStopped: true,
    },
  });
  await h.resume({ requestId: 'req-inv-1-go', caseId: cWait.id, expectedRevision: rel.receipt.revision, next: 'review' });
  await h.assertIdle();
  const cEnd = h.store.getCase(cWait.id);
  assert.equal(cEnd.unresolvedRunIds.length, 0);
  assert.equal(r1Calls, 1);
  assert.equal(cEnd.exit.reason, 'review_approved');
});

test('2. 显式 resume(next=rework) 严格校验齐卷广播 deliveryPostId === currentV（禁止跨版复用 R1 广播返工 V2）', async (t) => {
  const proj = withTempDir(t, 'ovsr-inv-stale-bc-');
  const base = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-rev-inv', adapter: 'agy-acp', label: '可热删评审' }],
    }),
    { source: 'file' },
  );
  const mutableWorkers = {
    revision: base.revision,
    source: 'test',
    workers: [...base.workers],
    byId: { ...base.byId },
    warnings: [],
  };

  let reworkCount = 0;
  const h = createEngineHarness(t, {
    workersState: mutableWorkers,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'I1 v1' });
            return;
          }
          if (spec.input?.phase === 'rework') {
            reworkCount += 1;
            // V2 交付前热删评审预设，令 R2 无法建立
            mutableWorkers.workers = [];
            mutableWorkers.byId = {};
            finish({ status: 'completed', reportText: `V2 改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
            return;
          }
          finish({ status: 'completed', reportText: `R1 需修改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
        },
      }),
    ],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-inv-2',
      template: 'review_loop',
      brief: 'V2 已交付但 R2 尚未建立，禁止复用 R1 广播返工',
      projectPath: proj,
      maxRuns: 8,
      maxReworks: 2,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'custom-rev-inv', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();

  const cWait = h.store.getCase(started.receipt.caseId);
  assert.equal(cWait.state, 'waiting');
  assert.equal(cWait.exit.reason, 'worker_preset_missing');
  const r1Bc = cWait.posts.find((p) => p.kind === 'broadcast' && p.payload?.kind === 'gather');
  assert.ok(r1Bc);
  assert.notEqual(r1Bc.payload.deliveryPostId, cWait.currentV, '前提：V2 已推进 currentV，R1 广播仍指向 V1');

  await rejectsContractError(
    () => h.resume({
      requestId: 'req-inv-2-bad-rw',
      caseId: cWait.id,
      expectedRevision: cWait.revision,
      next: 'rework',
    }),
    ERROR_CODES.STALE_CONTROL,
    'no_gather_broadcast',
  );
  const after = h.store.getCase(cWait.id);
  assert.equal(after.segment, cWait.segment);
  assert.equal(after.revision, cWait.revision);
  assert.equal(reworkCount, 1);
});

test('3. 非交付 reply 严禁触发盲审且 writesWorkspace=false 严禁派出写 Run', async (t) => {
  // 3A：I1 ask_human 后指定只读顾问作为恢复目标 -> 顾问普通 reply 绝不触发盲审（currentV 保持 null）
  const projA = withTempDir(t, 'ovsr-inv-reply-a-');
  let revCallsA = 0;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: `需要决策${actionBlock({ action: 'ask_human', question: '选哪个方案？' })}` });
          } else if (spec.memberId === 'adv') {
            assert.equal(spec.input.access, 'read');
            finish({ status: 'completed', reportText: '顾问补充背景意见' });
          } else {
            revCallsA += 1;
            finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
          }
        },
      }),
    ],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-inv-3a',
      template: 'review_loop',
      brief: 'I1 ask_human 转顾问回复禁伪通过',
      projectPath: projA,
      maxRuns: 6,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const wA = hA.store.getCase(sA.receipt.caseId);
  assert.equal(wA.exit.reason, 'ask_human');
  assert.equal(wA.currentV, null);

  await hA.resume({
    requestId: 'req-inv-3a-adv',
    caseId: wA.id,
    expectedRevision: wA.revision,
    targetMembers: ['adv'],
    message: '请顾问先给建议',
  });
  await hA.assertIdle();
  const endA = hA.store.getCase(wA.id);
  assert.equal(endA.state, 'waiting');
  assert.equal(endA.currentV, null);
  assert.equal(revCallsA, 0);
  assert.notEqual(endA.exit.reason, 'review_approved');
  assert.equal(endA.runs.find((r) => r.memberId === 'adv').access, 'read');

  // 3B：R1 齐卷 ask_human 后显式 next='continue' 指定作者 -> writesWorkspace=false 强制只读 Run 且不重开盲审
  const projB = withTempDir(t, 'ovsr-inv-reply-b-');
  let revCallsB = 0;
  let authorContinueAccess = null;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') {
            finish({ status: 'completed', reportText: 'I1 交付' });
          } else if (spec.input?.phase === 'continue') {
            authorContinueAccess = spec.input.access;
            finish({ status: 'completed', reportText: '作者仅做只读说明' });
          } else {
            revCallsB += 1;
            finish({
              status: 'completed',
              reportText: revCallsB === 1
                ? `请拍板${actionBlock({ action: 'ask_human', question: '是否保留旧接口？' })}`
                : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}`,
            });
          }
        },
      }),
    ],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-inv-3b',
      template: 'review_loop',
      brief: 'R1 ask_human 显式 continue 指定作者仍保持只读不重审',
      projectPath: projB,
      maxRuns: 6,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const wB = hB.store.getCase(sB.receipt.caseId);
  assert.equal(wB.exit.reason, 'ask_human');

  await hB.resume({
    requestId: 'req-inv-3b-cont',
    caseId: wB.id,
    expectedRevision: wB.revision,
    next: 'continue',
    targetMembers: ['author'],
    message: '仅说明背景，不要写盘',
  });
  await hB.assertIdle();
  const endB = hB.store.getCase(wB.id);
  assert.equal(authorContinueAccess, 'read');
  assert.equal(endB.state, 'waiting');
  assert.equal(revCallsB, 1);
  assert.notEqual(endB.exit.reason, 'review_approved');
  const contRun = endB.runs.find((r) => r.input?.phase === 'continue');
  assert.equal(contRun.access, 'read');
  assert.equal(endB.posts.some((p) => p.kind === 'reply' && p.sourceRunId === contRun.id), true);
  assert.equal(endB.posts.some((p) => p.kind === 'delivery' && p.sourceRunId === contRun.id), false);
});

test('4. 所有返工恢复路径（budget_exhausted / rework_failed / ask_human）均守住配对预算 1 + reviewers.length', async (t) => {
  const membersWithAdv = [
    { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
    { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
    { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
  ];

  const cases = [
    {
      name: 'budget_exhausted',
      maxRuns: 4, // I1(1) + R1(1) + I2(1) -> 剩余 1；I2 ask_peer 被拒 -> 省略 next 恢复仍须拦截
      reworkBehavior: () => ({ status: 'completed', reportText: `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '边界?' })}` }),
    },
    {
      name: 'rework_failed',
      maxRuns: 4, // I1(1) + R1(1) + I2(1, failed) -> 剩余 1 -> 省略 next 恢复仍须拦截
      reworkBehavior: () => ({ status: 'failed', reason: 'transient_crash' }),
    },
    {
      name: 'ask_human',
      maxRuns: 4, // I1(1) + R1(1) + I2(1, ask_human) -> 剩余 1 -> 省略 next 回灌仍须拦截
      reworkBehavior: () => ({ status: 'completed', reportText: `问人${actionBlock({ action: 'ask_human', question: '继续吗？' })}` }),
    },
  ];

  for (const sc of cases) {
    const proj = withTempDir(t, `ovsr-inv-pair-${sc.name}-`);
    let reworkStarts = 0;
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [
        createFakeDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
            if (spec.input?.phase === 'implement') {
              finish({ status: 'completed', reportText: 'I1 v1' });
            } else if (spec.input?.phase === 'review') {
              finish({ status: 'completed', reportText: `需返工${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
            } else if (spec.input?.phase === 'rework') {
              reworkStarts += 1;
              finish(sc.reworkBehavior());
            } else {
              finish({ status: 'completed', reportText: 'ok' });
            }
          },
        }),
      ],
    });
    const started = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-inv-4-${sc.name}`,
        template: 'review_loop',
        brief: `配对预算守恒 ${sc.name}`,
        projectPath: proj,
        maxRuns: sc.maxRuns,
        maxReworks: 1,
        members: membersWithAdv,
      },
    });
    await h.assertIdle();
    const w1 = h.store.getCase(started.receipt.caseId);
    assert.equal(w1.state, 'waiting');
    assert.equal(w1.remainingRuns, 1, `${sc.name}: 预期剩余 1 次`);
    assert.equal(reworkStarts, 1);

    await h.resume({
      requestId: `req-inv-4-res-${sc.name}`,
      caseId: w1.id,
      expectedRevision: w1.revision,
      ...(sc.name === 'ask_human' ? { message: '继续改' } : {}),
    });
    await h.assertIdle();
    const w2 = h.store.getCase(w1.id);
    assert.equal(w2.state, 'waiting');
    assert.equal(w2.exit.reason, 'budget_exhausted', `${sc.name}: 不足 1+1=2 必须停 budget_exhausted`);
    assert.equal(w2.remainingRuns, 1, `${sc.name}: 严禁消耗最后一次额度启动无力复审的返工`);
    assert.equal(reworkStarts, 1, `${sc.name}: 不得启动第二次返工`);
  }
});

test('5. 非盲审 consult 中 e2 先 ask_human、e1 后 ask_peer 返航完成须写齐卷广播并保留 e2 ask_human', async (t) => {
  const proj = withTempDir(t, 'ovsr-inv-consult-mix-');
  const e2DoneGate = createGate();
  let harnessRef = null;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'e1' && !spec.input?.askPostId && spec.input?.phase !== 'ask_return') {
            await e2DoneGate.entered;
            await waitFor(
              () => harnessRef.store.getCase(spec.caseId, { viewer: 'internal_gather' }).runs.some((r) => r.memberId === 'e2' && r.status === 'completed'),
              { label: 'e2 completed with ask_human' },
            );
            finish({ status: 'completed', reportText: `向 e2 求助${actionBlock({ action: 'ask_peer', to: ['e2'], question: '核对假设' })}` });
            return;
          }
          if (spec.memberId === 'e2' && spec.input?.phase !== 'ask_reply') {
            finish({ status: 'completed', reportText: `需人工决策${actionBlock({ action: 'ask_human', question: '目标优先级是性能还是兼容？' })}` });
            e2DoneGate.enter();
            return;
          }
          if (spec.input?.phase === 'ask_reply') {
            finish({ status: 'completed', reportText: 'e2 答疑内容' });
            return;
          }
          finish({ status: 'completed', reportText: 'e1 结合答疑完成最终意见' });
        },
      }),
    ],
  });
  harnessRef = h;

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-inv-5',
      template: 'consult',
      independentReview: false,
      maxRuns: 4,
      brief: 'consult 混合求助保留人工问题',
      projectPath: proj,
      members: [
        { id: 'e1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e2'] },
        { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();

  const cEnd = h.store.getCase(started.receipt.caseId);
  assert.equal(cEnd.state, 'waiting');
  assert.equal(cEnd.exit.class, 'needs_ruling');
  assert.equal(cEnd.exit.reason, 'ask_human');
  assert.deepEqual(cEnd.exit.anchor.askerMemberIds, ['e2']);
  assert.equal(cEnd.exit.anchor.questionPostIds.length, 1);

  const origQ = cEnd.posts.find((p) => p.kind === 'solicit' && p.payload?.phase === 'consult');
  assert.ok(origQ);
  const gatherBc = cEnd.posts.find((p) => p.kind === 'broadcast' && p.refPostId === origQ.id);
  assert.ok(gatherBc, '必须落原 consult 的唯一齐卷广播');
  assert.equal(gatherBc.payload.replyPostIds.length, 2);
});

test('6. salon 顺序轮 unanimous 同轮跨段恢复保留已累积合议票（两席全 complete 收敛而非 max_rounds_reached）', async (t) => {
  const proj = withTempDir(t, 'ovsr-inv-salon-unanimous-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `${spec.memberId} 同意收敛${actionBlock({ action: 'complete' })}` });
        },
      }),
    ],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-inv-6',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 1,
      maxRuns: 1,
      brief: '同轮跨段恢复保留合议票',
      projectPath: proj,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const cWait = h.store.getCase(started.receipt.caseId);
  assert.equal(cWait.state, 'waiting');
  assert.equal(cWait.exit.reason, 'budget_exhausted');

  await h.resume({
    requestId: 'req-inv-6-add1',
    caseId: cWait.id,
    expectedRevision: cWait.revision,
    extraRuns: 1,
  });
  await h.assertIdle();
  const cEnd = h.store.getCase(cWait.id);
  const s2Run = cEnd.runs.find((r) => r.memberId === 's2');
  assert.ok(s2Run);
  assert.deepEqual(s2Run.input.unanimousMembers, ['s1']);
  assert.equal(cEnd.state, 'waiting');
  assert.equal(cEnd.exit.class, 'converged');
  assert.equal(cEnd.exit.reason, 'salon_converged');
});
