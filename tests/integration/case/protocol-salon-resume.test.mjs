// Batch 3 协议圆桌/会诊/语义恢复集成测试：salon unanimous/explicit/maxRounds、consult 齐卷修缺陷、省略 next 自动续接与歧义 Fail-Closed。
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

function actionBlock(obj) {
  return `\n\n\`\`\`ovsr-action\n${JSON.stringify(obj)}\n\`\`\``;
}

test('salon_blind 首轮禁单席/全席 complete 早停，actionError 优先于 ask_human，ask_human 齐卷后转 needs_ruling', async (t) => {
  // A) 首轮全席 complete 仍不得早停，写唯一广播并进入公开 round=2
  const projA = withTempDir(t, 'ovsr-proto-sal-blind-no-stop-');
  const seenRounds = [];
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          seenRounds.push({ memberId: spec.memberId, phase: spec.input?.phase, round: spec.input?.turnContext?.round });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: `同意${actionBlock({ action: 'complete' })}` });
        },
      }),
    ],
  });
  const resA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-sal-blind-nostop',
      template: 'salon',
      startMode: 'blind_parallel',
      maxRuns: 6,
      brief: '盲写首轮禁早停',
      projectPath: projA,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const cA = hA.store.getCase(resA.receipt.caseId);
  assert.ok(seenRounds.some((r) => r.phase === 'salon_turn' && r.round === 2), '首轮 complete 必须自动进入公开 round=2');
  assert.equal(cA.exit.class, 'converged');
  assert.equal(cA.exit.reason, 'salon_converged');

  // B) 修正原 anyStop 越过 actionError：actionError 优先于 ask_human/complete
  const projB = withTempDir(t, 'ovsr-proto-sal-err-first-');
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 's1') finish({ status: 'completed', reportText: 'bad\n\n```ovsr-action\n{bad\n```' });
          else finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: 'Q?' })}` });
        },
      }),
    ],
  });
  const resB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-sal-err-first',
      template: 'salon',
      startMode: 'blind_parallel',
      maxRuns: 6,
      brief: 'actionError 优先',
      projectPath: projB,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const cB = hB.store.getCase(resB.receipt.caseId);
  assert.equal(cB.exit.class, 'needs_ruling');
  assert.equal(cB.exit.reason, 'invalid_action');
  assert.equal(cB.posts.filter((p) => p.kind === 'broadcast').length, 1);

  // C) ask_human 齐卷广播后转 needs_ruling / ask_human（收集 questionPostIds/askerMemberIds）
  const projC = withTempDir(t, 'ovsr-proto-sal-ask-');
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 's1') finish({ status: 'completed', reportText: `请拍板${actionBlock({ action: 'ask_human', question: '怎么选?' })}` });
          else finish({ status: 'completed', reportText: `同意${actionBlock({ action: 'complete' })}` });
        },
      }),
    ],
  });
  const resC = await hC.startCase({
    input: {
      action: 'start',
      requestId: 'req-sal-ask',
      template: 'salon',
      startMode: 'blind_parallel',
      maxRuns: 6,
      brief: '盲写 ask_human',
      projectPath: projC,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const cC = hC.store.getCase(resC.receipt.caseId);
  assert.equal(cC.exit.reason, 'ask_human');
  assert.deepEqual(cC.exit.anchor.askerMemberIds, ['s1']);
  assert.equal(cC.exit.anchor.questionPostIds.length, 1);
});

test('salon unanimous 按身份合议（排除顾问、普通/隐式完成清零）与 explicit / maxRounds', async (t) => {
  // A) unanimous：排除 advisor，普通发言与隐式完成均清零，直到同一完整公开轮全员显式 complete
  const projA = withTempDir(t, 'ovsr-proto-sal-unan-');
  const seq = [];
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'salon_blind') {
            finish({ status: 'completed', reportText: `盲写-${spec.memberId}` });
            return;
          }
          const round = spec.input?.turnContext?.round;
          seq.push(`${spec.memberId}@r${round}`);
          if (round === 2 && spec.memberId === 's1') finish({ status: 'completed', reportText: `同意${actionBlock({ action: 'complete' })}` });
          else if (round === 2 && spec.memberId === 's2') finish({ status: 'completed', reportText: '还有疑问，普通发言' });
          else if (round === 3 && spec.memberId === 's1') finish({ status: 'completed', reportText: `再同意${actionBlock({ action: 'complete' })}` });
          else if (round === 3 && spec.memberId === 's2') finish({ status: 'completed', reportText: '无尾块隐式完成' });
          else finish({ status: 'completed', reportText: `正式同意${actionBlock({ action: 'complete' })}` });
        },
      }),
    ],
  });
  const resA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-sal-unan',
      template: 'salon',
      startMode: 'blind_parallel',
      maxRuns: 10,
      brief: 'unanimous 合议验证',
      projectPath: projA,
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const cA = hA.store.getCase(resA.receipt.caseId);
  assert.equal(cA.exit.class, 'converged');
  assert.equal(cA.exit.reason, 'salon_converged');
  assert.deepEqual(seq, ['s1@r2', 's2@r2', 's1@r3', 's2@r3', 's1@r4', 's2@r4']);
  assert.equal(cA.runs.some((r) => r.memberId === 'adv'), false, '顾问不参与圆桌席位与合议');

  // B) maxRounds: 2 未收敛干净转 needs_ruling / max_rounds_reached
  const projB = withTempDir(t, 'ovsr-proto-sal-maxr-');
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'salon_turn' && spec.memberId === 's1') {
            finish({ status: 'completed', reportText: `仅 s1 同意${actionBlock({ action: 'complete' })}` });
            return;
          }
          finish({ status: 'completed', reportText: '继续讨论' });
        },
      }),
    ],
  });
  const resB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-sal-maxr',
      template: 'salon',
      startMode: 'blind_parallel',
      maxRounds: 2,
      maxRuns: 10,
      brief: 'maxRounds 止损',
      projectPath: projB,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const cB = hB.store.getCase(resB.receipt.caseId);
  assert.equal(cB.exit.class, 'needs_ruling');
  assert.equal(cB.exit.reason, 'max_rounds_reached');

  // C) salonEnd: explicit 允许单席收口
  const projC = withTempDir(t, 'ovsr-proto-sal-expl-');
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'salon_turn') {
            finish({ status: 'completed', reportText: `单席收口${actionBlock({ action: 'complete' })}` });
            return;
          }
          finish({ status: 'completed', reportText: '盲写意见' });
        },
      }),
    ],
  });
  const resC = await hC.startCase({
    input: {
      action: 'start',
      requestId: 'req-sal-expl',
      template: 'salon',
      startMode: 'blind_parallel',
      salonEnd: 'explicit',
      maxRuns: 6,
      brief: 'explicit 兼容',
      projectPath: projC,
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const cC = hC.store.getCase(resC.receipt.caseId);
  assert.equal(cC.exit.class, 'converged');
  assert.equal(cC.exit.reason, 'salon_completed');
});

test('consult 齐卷不再吞掉 actionError 与 ask_human', async (t) => {
  const runConsult = async (name, replyMap, blind = true) => {
    const proj = withTempDir(t, `ovsr-proto-consult-${name}-`);
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [
        createFakeDriver({
          id: 'agy-acp',
          onStart: async (spec, ctx, { finish }) => {
            await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
            finish(replyMap[spec.memberId]);
          },
        }),
      ],
    });
    const res = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-consult-${name}`,
        template: 'consult',
        independentReview: blind,
        brief: `consult-${name}`,
        projectPath: proj,
        members: [
          { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.assertIdle();
    return h.store.getCase(res.receipt.caseId);
  };

  const cErr = await runConsult('err', {
    e1: { status: 'completed', reportText: 'bad\n\n```ovsr-action\n{bad\n```' },
    e2: { status: 'completed', reportText: '正常意见' },
  });
  assert.equal(cErr.exit.reason, 'invalid_action');
  assert.equal(cErr.posts.filter((p) => p.kind === 'broadcast').length, 1);

  const cAsk = await runConsult('ask', {
    e1: { status: 'completed', reportText: `请确认${actionBlock({ action: 'ask_human', question: '需补充背景?' })}` },
    e2: { status: 'completed', reportText: '正常意见' },
  });
  assert.equal(cAsk.exit.reason, 'ask_human');
  assert.deepEqual(cAsk.exit.anchor.askerMemberIds, ['e1']);
  assert.equal(cAsk.exit.anchor.questionPostIds.length, 1);

  const cNorm = await runConsult('norm', {
    e1: { status: 'completed', reportText: '意见 1' },
    e2: { status: 'completed', reportText: '意见 2' },
  });
  assert.equal(cNorm.exit.reason, 'consult_gathered');
});

test('resume 省略 next 唯一后继自动续接 + 歧义出点 Fail-Closed 不递增 segment/revision', async (t) => {
  // 1) 非盲审单人 ask_human（rework cycle=1）省略 next -> 回灌 author 原 (stage=rework, cycle=1) 并自动 R2 收敛
  const projAsk = withTempDir(t, 'ovsr-proto-res-ask-');
  let reworkCalls = 0;
  let revCalls = 0;
  const hAsk = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.turnContext?.stage === 'implement') {
            finish({ status: 'completed', reportText: 'v1' });
          } else if (spec.input?.turnContext?.stage === 'rework') {
            reworkCalls += 1;
            assert.equal(spec.input.turnContext.cycle, 1);
            if (reworkCalls === 1) {
              finish({ status: 'completed', reportText: `请确认方案${actionBlock({ action: 'ask_human', question: '选A还是B' })}` });
            } else {
              assert.ok(spec.rawPrompt.includes('选方案A'));
              finish({ status: 'completed', reportText: `按方案A改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
            }
          } else {
            revCalls += 1;
            finish({
              status: 'completed',
              reportText: revCalls === 1
                ? `请修改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}`
                : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}`,
            });
          }
        },
      }),
    ],
  });
  const resAsk = await hAsk.startCase({
    input: {
      action: 'start',
      requestId: 'req-res-ask',
      template: 'review_loop',
      brief: '非盲审 ask_human 自动续接',
      projectPath: projAsk,
      maxRuns: 8,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hAsk.assertIdle();
  const waitAsk = hAsk.store.getCase(resAsk.receipt.caseId);
  assert.equal(waitAsk.exit.reason, 'ask_human');
  await hAsk.resume({
    requestId: 'req-res-ask-cont',
    caseId: waitAsk.id,
    expectedRevision: waitAsk.revision,
    message: '选方案A',
  });
  await hAsk.assertIdle();
  const doneAsk = hAsk.store.getCase(waitAsk.id);
  assert.equal(doneAsk.exit.class, 'converged');
  assert.equal(doneAsk.exit.reason, 'review_approved');

  // 2) max_reworks_reached 省略 next -> 自动绑定原 broadcastPostId 进 rework
  const projMax = withTempDir(t, 'ovsr-proto-res-maxrw-');
  let revMax = 0;
  const hMax = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.turnContext?.stage === 'implement') finish({ status: 'completed', reportText: 'v1' });
          else if (spec.input?.turnContext?.stage === 'rework') {
            finish({ status: 'completed', reportText: `补额度返工${actionBlock({ action: 'complete', outcome: 'changed' })}` });
          } else {
            revMax += 1;
            finish({
              status: 'completed',
              reportText: revMax === 1
                ? `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}`
                : `批准${actionBlock({ action: 'complete', outcome: 'approve' })}`,
            });
          }
        },
      }),
    ],
  });
  const resMax = await hMax.startCase({
    input: {
      action: 'start',
      requestId: 'req-res-maxrw',
      template: 'review_loop',
      brief: 'max_reworks 省略 next 自动返工',
      projectPath: projMax,
      maxRuns: 4,
      maxReworks: 0,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hMax.assertIdle();
  const waitMax = hMax.store.getCase(resMax.receipt.caseId);
  assert.equal(waitMax.exit.reason, 'max_reworks_reached');
  const origBcId = waitMax.exit.anchor.broadcastPostId;
  await hMax.resume({
    requestId: 'req-res-maxrw-go',
    caseId: waitMax.id,
    expectedRevision: waitMax.revision,
    extraRuns: 1,
  });
  await hMax.assertIdle();
  const afterMax = hMax.store.getCase(waitMax.id);
  const rwRun = afterMax.runs.find((r) => r.input?.phase === 'rework');
  assert.ok(rwRun);
  assert.equal(rwRun.input.gatherPostId, origBcId);

  // 3) review_incomplete 省略 next -> 自动重开新 Q
  const projInc = withTempDir(t, 'ovsr-proto-res-inc-');
  let incRev = 0;
  const hInc = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.turnContext?.stage === 'implement') finish({ status: 'completed', reportText: 'v1' });
          else {
            incRev += 1;
            if (incRev === 1) finish({ status: 'failed', reason: 'transient' });
            else finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
          }
        },
      }),
    ],
  });
  const resInc = await hInc.startCase({
    input: {
      action: 'start',
      requestId: 'req-res-inc',
      template: 'review_loop',
      brief: 'review_incomplete 省略 next 重审',
      projectPath: projInc,
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hInc.assertIdle();
  const waitInc = hInc.store.getCase(resInc.receipt.caseId);
  assert.equal(waitInc.exit.reason, 'review_incomplete');
  await hInc.resume({ requestId: 'req-res-inc-go', caseId: waitInc.id, expectedRevision: waitInc.revision });
  await hInc.assertIdle();
  assert.equal(hInc.store.getCase(waitInc.id).exit.reason, 'review_approved');

  // 4) 歧义出点（review_approved / rework_disputed / blind ask_human / consult_gathered）省略 next Fail-Closed 不改 segment/revision
  const projAmb = withTempDir(t, 'ovsr-proto-res-amb-');
  const hAmb = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') finish({ status: 'completed', reportText: 'v1' });
          else if (spec.input?.phase === 'rework') finish({ status: 'completed', reportText: `异议${actionBlock({ action: 'complete', outcome: 'disputed' })}` });
          else if (spec.rawPrompt.includes('AMB_ASK')) finish({ status: 'completed', reportText: `问人${actionBlock({ action: 'ask_human', question: 'Q' })}` });
          else if (spec.rawPrompt.includes('AMB_DISP')) finish({ status: 'completed', reportText: `改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
          else finish({ status: 'completed', reportText: `批${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        },
      }),
    ],
  });
  for (const [key, template, brief] of [
    ['approved', 'review_loop', 'AMB_OK'],
    ['blind_ask', 'review_loop', 'AMB_ASK'],
    ['disputed', 'review_loop', 'AMB_DISP'],
    ['consult', 'consult', 'AMB_CONS'],
  ]) {
    const subDir = withTempDir(t, `ovsr-amb-${key}-`);
    const s = await hAmb.startCase({
      input: {
        action: 'start',
        requestId: `req-amb-${key}`,
        template,
        brief,
        projectPath: subDir,
        maxRuns: 5,
        maxReworks: 1,
        members: template === 'consult'
          ? [{ id: 'e1', profile: 'worker', purpose: 'research', access: 'read' }]
          : [
              { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
              { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
            ],
      },
    });
    await hAmb.assertIdle();
    const before = hAmb.store.getCase(s.receipt.caseId);
    await rejectsContractError(
      () => hAmb.resume({ requestId: `req-amb-fail-${key}`, caseId: before.id, expectedRevision: before.revision }),
      ERROR_CODES.INVALID_INPUT,
    );
    const after = hAmb.store.getCase(before.id);
    assert.equal(after.segment, before.segment, `${key} 拒收不得递增 segment`);
    assert.equal(after.revision, before.revision, `${key} 拒收不得递增 revision`);
  }
  assert.ok(projAmb);
});

test('start 边界 strict: true 拒绝职责冲突且未 release 的 unknown 阻断 resume', async (t) => {
  const proj = withTempDir(t, 'ovsr-proto-strict-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (_spec, _ctx, { finish }) => {
          finish({ status: 'unknown', reason: 'process_still_alive' });
        },
      }),
    ],
  });

  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-strict-conflict',
        template: 'review_loop',
        brief: '职责冲突拒收',
        projectPath: proj,
        members: [
          { id: 'a1', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'implement', access: 'write' },
        ],
      },
    }),
    ERROR_CODES.INVALID_INPUT,
  );

  const unk = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-unk-block',
      template: 'single',
      brief: 'unknown 阻断重派',
      projectPath: proj,
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
  });
  await h.assertIdle();
  const cUnk = h.store.getCase(unk.receipt.caseId);
  assert.equal(cUnk.exit.class, 'fault');
  await rejectsContractError(
    () => h.resume({ requestId: 'req-unk-retry-blocked', caseId: cUnk.id, expectedRevision: cUnk.revision }),
    ERROR_CODES.STALE_CONTROL,
  );
});

test('salon handover 席位顺序：交棒 advisor（含 ask_human 恢复）保留原席游标，交棒参与席按目标重算', async (t) => {
  // A) s1(0) -> s2(1) -> handover advisor -> ask_human -> answer_human -> 完成后轮转到 s3(2) 而非错回 s2(1)
  const seqA = [];
  let advisorAsked = false;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          seqA.push(`${spec.memberId}@r${spec.input?.turnContext?.round}:s${spec.input?.seatIndex}`);
          if (spec.memberId === 's2' && spec.input?.phase === 'salon_turn') {
            finish({
              status: 'completed',
              reportText: `请教侧翼顾问${actionBlock({ action: 'handover', to: 'adv', nextStep: '补充建议' })}`,
            });
            return;
          }
          if (spec.memberId === 'adv' && !advisorAsked) {
            advisorAsked = true;
            finish({
              status: 'completed',
              reportText: `请用户拍板${actionBlock({ action: 'ask_human', question: '确认约束?' })}`,
            });
            return;
          }
          if (spec.memberId === 's3') {
            finish({ status: 'completed', reportText: `s3 收口${actionBlock({ action: 'complete' })}` });
            return;
          }
          finish({ status: 'completed', reportText: `发言 ${spec.memberId}` });
        },
      }),
    ],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-sal-ho-adv',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'explicit',
      maxRounds: 2,
      maxRuns: 8,
      brief: 'salon handover advisor 席位保持',
      projectPath: withTempDir(t, 'ovsr-sal-ho-adv-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['adv'] },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['adv'] },
        { id: 's3', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const cWait = hA.store.getCase(sA.receipt.caseId);
  assert.equal(cWait.exit.reason, 'ask_human');
  assert.deepEqual(seqA, ['s1@r1:s0', 's2@r1:s1', 'adv@r1:s1']);

  await hA.resume({
    requestId: 'req-sal-ho-adv-go',
    caseId: cWait.id,
    expectedRevision: cWait.revision,
    message: '继续',
  });
  await hA.assertIdle();
  assert.deepEqual(seqA, ['s1@r1:s0', 's2@r1:s1', 'adv@r1:s1', 'adv@r1:s1', 's3@r1:s2']);

  // B) s1(0) -> handover s2(1) -> s2 完成后应前进到 s3(2) 而非重复 s2
  const seqB = [];
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          seqB.push(`${spec.memberId}@r${spec.input?.turnContext?.round}:s${spec.input?.seatIndex}`);
          if (spec.memberId === 's1') {
            finish({
              status: 'completed',
              reportText: `交棒 s2${actionBlock({ action: 'handover', to: 's2', nextStep: '请接棒' })}`,
            });
            return;
          }
          if (spec.memberId === 's3') {
            finish({ status: 'completed', reportText: `s3 收口${actionBlock({ action: 'complete' })}` });
            return;
          }
          finish({ status: 'completed', reportText: `发言 ${spec.memberId}` });
        },
      }),
    ],
  });
  await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-sal-ho-peer',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'explicit',
      maxRounds: 2,
      maxRuns: 6,
      brief: 'salon handover peer 席位重算',
      projectPath: withTempDir(t, 'ovsr-sal-ho-peer-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read', canHandover: ['s2'] },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's3', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  assert.deepEqual(seqB, ['s1@r1:s0', 's2@r1:s1', 's3@r1:s2']);
});
