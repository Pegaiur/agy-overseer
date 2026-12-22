// Codex 线程双键互斥、绑前窗口竞态、隔离轮临时化与盲审重试集成测试。
import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { createCaseDispatcher } from '../../../src/sidecar/case-dispatch.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

test('codex-gpt 隔离轮自动注入 ephemeral:true 且 ask_reply 不继承持久 member.sessionKey 自锁 @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-codex-iso-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({ id: 'codex-gpt' }),
      createFakeDriver({ id: 'agy-acp' }),
    ],
  });
  const dispatcher = createCaseDispatcher({
    store: h.store,
    driverRegistry: h.driverRegistry,
    instanceId: 'inst-codex-iso',
  });
  const wsInfo = {
    workspace: { effectiveIsolation: 'direct', cwd: projectDir, checkoutRoot: projectDir, cwdRel: '', gitState: 'none' },
  };
  const gptMember = {
    id: 'g1',
    alias: 'GPT 专家',
    workerId: 'gpt-expert',
    adapter: 'codex-gpt',
    purpose: 'research',
    access: 'read',
    sessionKey: 'codex-thread:thr-persistent-main',
  };
  const baseCase = (template, extraConfig = {}, extraMembers = [gptMember]) => ({
    id: `case-${template}`,
    template,
    title: '隔离轮止血',
    brief: '验证 ephemeral 与锁键隔离',
    projectId: 'p1',
    projectRoot: projectDir,
    members: extraMembers,
    config: {
      threadId: 'thr-case-seed',
      workspace: { mode: 'direct', cwd: projectDir, checkoutRoot: projectDir },
      ...extraConfig,
    },
  });

  // 1) ask_reply：未显式传 threadId -> ephemeral:true、禁传 case.threadId、不继承持久 member.sessionKey
  const askCase = baseCase('consult');
  const askRun = { id: 'r-ask', segment: 1, adapter: 'codex-gpt', purpose: 'research', access: 'read', input: { phase: 'ask_reply', question: '帮我看下' } };
  const askPrep = dispatcher.prepareRunSpec({
    caseRecord: askCase,
    run: askRun,
    member: gptMember,
    triggerPost: { kind: 'ask', fromMember: 'm2', payload: { phase: 'ask_reply', question: '帮我看下' } },
    workspaceInfo: wsInfo,
    driverEffectiveCaps: { stop: 'external' },
  });
  assert.equal(askPrep.spec.input.ephemeral, true);
  assert.equal(askPrep.spec.input.threadId, undefined);
  assert.equal(
    dispatcher.resolvePreStartExclusiveKeys({
      caseRecord: askCase,
      member: gptMember,
      run: askRun,
      adapter: 'codex-gpt',
    }).sessionKey,
    null,
  );

  // ask_reply 若原始 start 显式指定了跨案 sessionKey 且非盲审，则保留显式键
  const askExplicitCase = {
    ...askCase,
    posts: [
      {
        kind: 'control',
        payload: { action: 'start', intent: { members: [{ id: 'g1', sessionKey: 'thr-explicit-start' }] } },
      },
    ],
  };
  assert.equal(
    dispatcher.resolvePreStartExclusiveKeys({
      caseRecord: askExplicitCase,
      member: gptMember,
      run: askRun,
      adapter: 'codex-gpt',
    }).sessionKey,
    'codex-thread:thr-explicit-start',
  );

  // 2) review（含 isBlindTrigger）
  const reviewCase = baseCase('review_loop');
  const reviewRun = { id: 'r-rev', segment: 1, adapter: 'codex-gpt', purpose: 'review', access: 'read', input: { phase: 'review', threadId: 'thr-stale' } };
  const reviewPrep = dispatcher.prepareRunSpec({
    caseRecord: reviewCase,
    run: reviewRun,
    member: gptMember,
    triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'review' } },
    workspaceInfo: wsInfo,
    driverEffectiveCaps: { stop: 'external' },
    blindReviewActive: true,
  });
  assert.equal(reviewPrep.spec.input.ephemeral, true);
  assert.equal(reviewPrep.spec.input.threadId, undefined);
  assert.equal(
    dispatcher.resolvePreStartExclusiveKeys({
      caseRecord: reviewCase,
      member: gptMember,
      run: reviewRun,
      adapter: 'codex-gpt',
    }).sessionKey,
    null,
  );

  // 3) 独立盲咨（consult + config.independentReview === true）
  const blindConsultCase = baseCase('consult', { independentReview: true });
  const blindConsultRun = { id: 'r-bc', segment: 1, adapter: 'codex-gpt', purpose: 'research', access: 'read', input: { phase: 'consult' } };
  const blindConsultPrep = dispatcher.prepareRunSpec({
    caseRecord: blindConsultCase,
    run: blindConsultRun,
    member: gptMember,
    triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'consult' } },
    workspaceInfo: wsInfo,
    driverEffectiveCaps: { stop: 'external' },
    blindReviewActive: true,
  });
  assert.equal(blindConsultPrep.spec.input.ephemeral, true);
  assert.equal(blindConsultPrep.spec.input.threadId, undefined);
  assert.equal(
    dispatcher.resolvePreStartExclusiveKeys({
      caseRecord: blindConsultCase,
      member: gptMember,
      run: blindConsultRun,
      adapter: 'codex-gpt',
    }).sessionKey,
    null,
  );

  // 4) salon_blind 首轮保持非强制临时（仍屏蔽 case.threadId）；显式重试（explicitReviewRetry: true）强制 ephemeral: true
  const salonCase = baseCase('salon');
  const salonSeedPrep = dispatcher.prepareRunSpec({
    caseRecord: salonCase,
    run: { id: 'r-sb-seed', segment: 1, adapter: 'codex-gpt', purpose: 'research', access: 'read', input: { phase: 'salon_blind' } },
    member: gptMember,
    triggerPost: { kind: 'solicit', payload: { independentReview: true, phase: 'salon_blind' } },
    workspaceInfo: wsInfo,
    driverEffectiveCaps: { stop: 'external' },
    blindReviewActive: true,
  });
  assert.equal(salonSeedPrep.spec.input.ephemeral, undefined);
  assert.equal(salonSeedPrep.spec.input.threadId, undefined);

  const salonRetryPrep = dispatcher.prepareRunSpec({
    caseRecord: salonCase,
    run: { id: 'r-sb-retry', segment: 1, adapter: 'codex-gpt', purpose: 'research', access: 'read', input: { phase: 'salon_blind', explicitReviewRetry: true } },
    member: gptMember,
    triggerPost: { kind: 'solicit', payload: { independentReview: true, explicitReviewRetry: true, phase: 'salon_blind' } },
    workspaceInfo: wsInfo,
    driverEffectiveCaps: { stop: 'external' },
    blindReviewActive: true,
  });
  assert.equal(salonRetryPrep.spec.input.ephemeral, true);
  assert.equal(salonRetryPrep.spec.input.threadId, undefined);
});

test('salon_blind 绑定 T1 后公开轮新建 T2（保留 T1 锁），运行期与未闭案期对 T1/T2 跨案均返 BUSY @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-salon-t1-t2-');
  const t2Started = createGate();
  const t2Hold = createGate();
  let gptCalls = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          gptCalls += 1;
          if (gptCalls === 1) {
            await ctx.beforeSend({ threadId: 'thr-salon-T1' });
            finish({ status: 'completed', reportText: 'blind T1 done' });
            return;
          }
          await ctx.beforeSend({ threadId: 'thr-salon-T2' });
          t2Started.enter();
          await t2Hold.hold();
          finish({ status: 'completed', reportText: 'public T2 done\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'a2 done\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });
  t.after(() => {
    t2Hold.release();
  });

  const sStart = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-salon-lock-1',
      template: 'salon',
      independentReview: true,
      maxRuns: 6,
      brief: 'salon 跨轮换线程互斥',
      projectPath: projectDir,
      members: [
        { id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read' },
        { id: 'a2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await t2Started.entered;

  // 公开轮在途期间：T1 与实际绑定的新线程 T2 均须返 BUSY
  for (const [reqId, tid] of [['req-clash-t1-live', 'thr-salon-T1'], ['req-clash-t2-live', 'thr-salon-T2']]) {
    await rejectsContractError(
      () => h.startCase({
        input: {
          action: 'start',
          requestId: reqId,
          template: 'single',
          threadId: tid,
          brief: `冲突 ${tid}`,
          projectPath: projectDir,
          members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
        },
      }),
      ERROR_CODES.BUSY,
    );
  }

  t2Hold.release();
  await h.assertIdle();

  // 公开轮已完成但 salon 尚未 close（state=waiting）时，T2 仍须返 BUSY
  const sAfter = h.store.getCase(sStart.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(sAfter.state, 'waiting');
  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-clash-t2-waiting',
        template: 'single',
        threadId: 'thr-salon-T2',
        brief: 'waiting 期冲突 T2',
        projectPath: projectDir,
        members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      },
    }),
    ERROR_CODES.BUSY,
  );

  // close 后解除 T1/T2，新委托可复用 T2
  await h.controlCase({
    input: { action: 'close', requestId: 'req-salon-close', caseId: sAfter.id, expectedRevision: sAfter.revision },
  });
  const okAfterClose = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-reuse-t2-after-close',
      template: 'single',
      threadId: 'thr-salon-T2',
      brief: 'close 后复用 T2',
      projectPath: projectDir,
      members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
  });
  assert.equal(okAfterClose.receipt.accepted, true);
  await h.assertIdle();
});

test('single 同时指定 threadId 与显式跨案 sessionKey 时保留显式锁并维持双键并发互斥 @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-dual-key-');
  const firstStarted = createGate();
  const firstHold = createGate();

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          assert.equal(spec.input.threadId, 'thr-dual-1');
          await ctx.beforeSend({ threadId: 'thr-dual-1' });
          firstStarted.enter();
          await firstHold.hold();
          finish({ status: 'completed', reportText: 'dual ok' });
        },
      }),
    ],
  });
  t.after(() => {
    firstHold.release();
  });

  const c1 = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-dual-1',
      template: 'single',
      threadId: 'thr-dual-1',
      brief: '双键并发主运行',
      projectPath: projectDir,
      members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:domain' }],
    },
  });

  // 绑前窗口即应同时锁住显式 team:domain 与目标 threadId thr-dual-1
  await firstStarted.entered;
  const run1 = h.store.getRun(c1.receipt.runId);
  assert.equal(run1.sessionKey, 'team:domain', 'reserve_keys 不得用 codex-thread:thr-dual-1 覆盖显式 team:domain');

  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-dual-clash-explicit',
        template: 'single',
        brief: '冲突显式键 team:domain',
        projectPath: projectDir,
        members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:domain' }],
      },
    }),
    ERROR_CODES.BUSY,
  );
  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-dual-clash-thread',
        template: 'single',
        threadId: 'thr-dual-1',
        brief: '冲突实际线程 thr-dual-1',
        projectPath: projectDir,
        members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:other' }],
      },
    }),
    ERROR_CODES.BUSY,
  );

  firstHold.release();
  await h.assertIdle();

  // 收口关闭后双键均释放，允许新委托复用
  const cAfter = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-dual-after-close',
      template: 'single',
      threadId: 'thr-dual-1',
      brief: '释放后复用双键',
      projectPath: projectDir,
      members: [{ id: 'g3', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:domain' }],
    },
  });
  assert.equal(cAfter.receipt.accepted, true);
  await h.assertIdle();
});

test('非盲 consult 停在 bound 前时跨案抢占同 threadId 立即返 BUSY，且已占线程拒绝误受理耗预算 @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-consult-prebind-');
  const preBindEntered = createGate();
  const preBindHold = createGate();
  let gptStarts = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          gptStarts += 1;
          assert.equal(spec.input.threadId, 'thr-prebind-T');
          // 刻意在 ctx.beforeSend (bound) 之前挂起，真实覆盖 thread/resume 绑定前竞态窗口
          preBindEntered.enter();
          await preBindHold.hold();
          await ctx.beforeSend({ threadId: 'thr-prebind-T' });
          finish({ status: 'completed', reportText: 'consult ok' });
        },
      }),
    ],
  });
  t.after(() => {
    preBindHold.release();
  });

  // 1) 非盲 consult 指定 threadId=T + 显式 sessionKey=team:a，停在 bound 之前
  const consult1 = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-prebind-consult-1',
      template: 'consult',
      independentReview: false,
      threadId: 'thr-prebind-T',
      maxRuns: 2,
      brief: '非盲 consult 绑前占位',
      projectPath: projectDir,
      members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:a' }],
    },
  });
  await preBindEntered.entered;
  const runBeforeBound = h.store.getCase(consult1.receipt.caseId, { viewer: 'internal_gather' }).runs[0];
  assert.equal(runBeforeBound.sessionKey, 'team:a');
  assert.equal(runBeforeBound.binding?.threadId, undefined, '应真正停在 bound 之前');

  // 另一 single 指定同一 threadId 在绑定前窗口即须返 BUSY，不得进入驱动
  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-prebind-steal-single',
        template: 'single',
        threadId: 'thr-prebind-T',
        brief: '试图在绑前抢占同一线程',
        projectPath: projectDir,
        members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      },
    }),
    ERROR_CODES.BUSY,
  );
  // 携带独立显式 sessionKey 的另一非盲 consult 在 startCase 阶段同样即返 BUSY（不被误受理也不消耗预算）
  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-prebind-steal-consult',
        template: 'consult',
        independentReview: false,
        threadId: 'thr-prebind-T',
        maxRuns: 1,
        brief: '独立显式键试图抢占同一线程',
        projectPath: projectDir,
        members: [{ id: 'g3', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:b' }],
      },
    }),
    ERROR_CODES.BUSY,
  );
  assert.equal(gptStarts, 1, '被拒委托绝不得启动驱动');

  preBindHold.release();
  await h.assertIdle();

  // 2) 未关闭委托已占用线程 T（waiting）时，携带独立显式键的非盲 consult 在 startCase 即返 BUSY 且未建案
  const c1After = h.store.getCase(consult1.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(c1After.state, 'waiting');
  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-waiting-steal-consult',
        template: 'consult',
        independentReview: false,
        threadId: 'thr-prebind-T',
        maxRuns: 1,
        brief: 'waiting 期独立显式键抢占 T',
        projectPath: projectDir,
        members: [{ id: 'g4', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:c' }],
      },
    }),
    ERROR_CODES.BUSY,
  );
  assert.equal(h.store.listCases().cases.length, 1, '冲突请求不得误建案或耗尽预算');
});

test('非盲 consult 首轮绑前失败且原线程被占用后，resume(next=review) 多席 GPT 盲审走临时线程不误报 BUSY @blind @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-consult-blind-retry-');
  const seenSpecs = [];
  const holdOther = createGate();
  const otherStarted = createGate();
  let phaseStep = 'initial';

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          seenSpecs.push({ caseId: spec.caseId, memberId: spec.memberId, threadId: spec.input.threadId, ephemeral: spec.input.ephemeral });
          if (phaseStep === 'initial') {
            finish({ status: 'failed', reason: 'thread_start_failed', preStartBlocked: true, message: '首轮绑前失败' });
            return;
          }
          if (phaseStep === 'other') {
            await ctx.beforeSend({ threadId: 'thr-r4-T' });
            otherStarted.enter();
            await holdOther.hold();
            finish({ status: 'completed', reportText: 'other done' });
            return;
          }
          await ctx.beforeSend({ threadId: `thr-eph-${spec.memberId}`, ephemeral: true });
          finish({ status: 'completed', reportText: `blind ok ${spec.memberId}` });
        },
      }),
    ],
  });
  t.after(() => holdOther.release());

  const c1 = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-c1',
      template: 'consult',
      independentReview: false,
      threadId: 'thr-r4-T',
      maxRuns: 8,
      brief: '首轮失败后盲审重试',
      projectPath: projectDir,
      members: [{ id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:A' }],
    },
  });
  await h.assertIdle();
  const c1Waiting = h.store.getCase(c1.receipt.caseId, { viewer: 'internal_gather' });

  phaseStep = 'other';
  await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-other',
      template: 'single',
      threadId: 'thr-r4-T',
      brief: '另一委托占用 T',
      projectPath: projectDir,
      members: [{ id: 'g9', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
    },
  });
  await otherStarted.entered;

  // 1) 原委托 resume(next="review") 触发 independentReview:true 盲审，不得预占被占用的 thr-r4-T
  phaseStep = 'blind';
  await h.resume({
    requestId: 'req-r4-review-retry',
    caseId: c1.receipt.caseId,
    expectedRevision: c1Waiting.revision,
    next: 'review',
  });
  // 2) 多席 GPT 盲审触发帖同批预留同样不因 config.threadId 互相撞 BUSY 或撞 other
  const cMulti = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-multi-blind',
      template: 'consult',
      independentReview: true,
      threadId: 'thr-r4-T',
      maxRuns: 4,
      brief: '多席盲审不撞原线程',
      projectPath: projectDir,
      members: [
        { id: 'r1', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:R1' },
        { id: 'r2', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:R2' },
      ],
    },
  });
  await waitFor(
    () =>
      seenSpecs.filter(
        (s) => (s.caseId === c1.receipt.caseId || s.caseId === cMulti.receipt.caseId) && s.ephemeral === true,
      ).length === 3,
    { label: 'three blind ephemeral specs started while other holds thread T' },
  );

  const blindSpecs = seenSpecs.filter((s) => (s.caseId === c1.receipt.caseId || s.caseId === cMulti.receipt.caseId) && s.ephemeral === true);
  assert.equal(blindSpecs.length, 3, '盲审重试与双席盲审均须成功受理并以临时模式运行');
  assert.ok(blindSpecs.every((s) => s.threadId === undefined), '盲审严禁透传原持久 threadId');
  holdOther.release();
  await h.assertIdle();
});

test('salon_blind 首轮保留显式跨案锁 team:A，绑定前后及公开轮期间持续互斥且不透传 config.threadId @blind @race', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-salon-seed-lock-');
  const blindPreBind = createGate();
  const blindAllowBind = createGate();
  const blindPostBind = createGate();
  const blindFinish = createGate();
  const publicStarted = createGate();
  const publicFinish = createGate();
  const seenBlindSpecs = [];
  let gptCall = 0;

  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'codex-gpt',
        onStart: async (spec, ctx, { finish }) => {
          gptCall += 1;
          if (gptCall === 1) {
            seenBlindSpecs.push({ threadId: spec.input.threadId, ephemeral: spec.input.ephemeral });
            blindPreBind.enter();
            await blindAllowBind.hold();
            await ctx.beforeSend({ threadId: 'thr-r5-T1' });
            blindPostBind.enter();
            await blindFinish.hold();
            finish({ status: 'completed', reportText: 'blind T1 done' });
            return;
          }
          await ctx.beforeSend({ threadId: 'thr-r5-T1' });
          publicStarted.enter();
          await publicFinish.hold();
          finish({ status: 'completed', reportText: 'public done\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'a2 ok\n\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      }),
    ],
  });
  t.after(() => {
    blindAllowBind.release();
    blindFinish.release();
    publicFinish.release();
  });

  const assertBlockedByCaseA = async (suffix) => {
    await rejectsContractError(
      () => h.startCase({
        input: {
          action: 'start',
          requestId: `req-r5-clash-key-${suffix}`,
          template: 'single',
          brief: '冲突显式键 team:A',
          projectPath: projectDir,
          members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:A' }],
        },
      }),
      ERROR_CODES.BUSY,
    );
  };

  const caseA = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r5-salon-a',
      template: 'salon',
      startMode: 'blind_parallel',
      independentReview: true,
      threadId: 'thr-r5-ignored-config',
      maxRuns: 6,
      brief: '盲写首轮保留显式跨案锁',
      projectPath: projectDir,
      members: [
        { id: 'g1', profile: 'gpt-expert', purpose: 'research', access: 'read', sessionKey: 'team:A' },
        { id: 'a2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });

  // 1) 绑定前：不透传 config.threadId，且 team:A 已互斥
  await blindPreBind.entered;
  assert.equal(seenBlindSpecs[0].threadId, undefined, 'salon_blind 首轮严禁透传 config.threadId');
  await assertBlockedByCaseA('pre');

  // 2) 绑定持久线程 T1 后：运行与成员仍保留 team:A，team:A 与 T1 均互斥
  blindAllowBind.release();
  await blindPostBind.entered;
  const midCase = h.store.getCase(caseA.receipt.caseId, { viewer: 'internal_gather' });
  const midG1Run = midCase.runs.find((r) => r.memberId === 'g1');
  assert.equal(midG1Run.sessionKey, 'team:A');
  assert.equal(midCase.members.find((m) => m.id === 'g1').sessionKey, 'team:A');
  await assertBlockedByCaseA('post');
  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-r5-clash-t1-post',
        template: 'single',
        threadId: 'thr-r5-T1',
        brief: '冲突已绑定 T1',
        projectPath: projectDir,
        members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      },
    }),
    ERROR_CODES.BUSY,
  );

  // 3) 齐卷进入公开轮期间：不触发 session_key_busy，且 team:A 与 T1 仍互斥
  blindFinish.release();
  await publicStarted.entered;
  await assertBlockedByCaseA('public');
  await rejectsContractError(
    () => h.startCase({
      input: {
        action: 'start',
        requestId: 'req-r5-clash-t1-pub',
        template: 'single',
        threadId: 'thr-r5-T1',
        brief: '公开轮冲突 T1',
        projectPath: projectDir,
        members: [{ id: 'g2', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      },
    }),
    ERROR_CODES.BUSY,
  );

  publicFinish.release();
  await h.assertIdle();
  const afterCase = h.store.getCase(caseA.receipt.caseId, { viewer: 'internal_gather' });
  assert.notEqual(afterCase.reason, 'session_key_busy');
});
