// 预算耗尽边界、崩溃恢复、unknown 写占位与单事务回滚集成测试（零真实 Git、零静态能力覆写）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { createCaseAdvancer } from '../../../src/sidecar/case-advance.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import { actionBlock } from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

test('review_loop 末答恰好耗尽预算（remainingRuns===0）仍写入齐卷广播并转 waiting(budget_exhausted)', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-rec-budget-zero-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.memberId === 'author') {
            finish({ status: 'completed', reportText: '交付 V1' });
            return;
          }
          finish({
            status: 'completed',
            reportText: `来自 ${spec.memberId} 的阻断意见：需要修改\n\n\`\`\`ovsr-action\n{"action":"complete","outcome":"changes_requested"}\n\`\`\``,
          });
        },
      }),
    ],
  });

  // I1(1) + R1(1) + R2(1) = 3，maxReworks=1 但 maxRuns=3 导致末答耗尽 remaining_runs === 0
  const res = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-budget-zero-1',
      template: 'review_loop',
      brief: '验证零预算仍公开齐卷原文',
      projectPath: projectDir,
      maxRuns: 3,
      maxReworks: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const c = h.store.getCase(res.receipt.caseId, { viewer: 'external' });
  assert.equal(c.remainingRuns, 0);
  assert.equal(c.state, 'waiting');
  assert.equal(c.reason, 'budget_exhausted');
  assert.equal(c.blindReviewPending, false);
  const bc = c.posts.find((p) => p.kind === 'broadcast' && p.refPostId === c.currentQ);
  assert.ok(bc);
  assert.equal(bc.payload.replies.length, 2);
  assert.ok(JSON.stringify(bc).includes('来自 r1 的阻断意见'));
  assert.ok(JSON.stringify(bc).includes('来自 r2 的阻断意见'));
  assert.equal(c.runs.filter((r) => r.input?.phase === 'rework').length, 0);
});

test('崩溃 recover() 不重投已发任务并保留 writer_run_id，显式 release 后恢复写能力 @recovery', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-rec-crash-');
  const storeHarness = createStoreHarness(t, { instanceId: 'inst-old', autoRecover: false });
  const c1 = storeHarness.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-crash-1',
      template: 'single',
      brief: '模拟崩溃遗留在途写运行',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
    instanceId: 'inst-old',
  });
  const orphanRunId = c1.runs[0].id;
  storeHarness.store.applyRunEvent({ runId: orphanRunId, instanceId: 'inst-old', event: { type: 'started' } });
  storeHarness.store.applyRunEvent({
    runId: orphanRunId,
    instanceId: 'inst-old',
    event: { type: 'bound', sessionKey: 'sess-orphan', memoryKey: 'mem-orphan' },
  });

  // 模拟进程重启但不自动恢复，交给 engine2.recover 显式验证返回值
  storeHarness.reopen({ instanceId: 'inst-new', recover: false });
  let startCount = 0;
  const h2 = createEngineHarness(t, {
    storeHarness,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (_spec, _ctx, { finish }) => {
          startCount += 1;
          finish({ status: 'completed', reportText: '新任务写入成功' });
        },
      }),
    ],
  });

  const rec = h2.engine.recover({ instanceId: 'inst-new' });
  assert.equal(rec.recoveredRunCount, 1);
  assert.deepEqual(rec.recoveredRunIds, [orphanRunId]);
  assert.equal(startCount, 0);

  const orphanView = h2.store.getRun(orphanRunId);
  assert.equal(orphanView.status, 'unknown');
  assert.equal(orphanView.reason, 'handle_lost');
  assert.equal(orphanView.releasedAt, null);

  await rejectsContractError(
    () => h2.startCase({
      input: {
        action: 'start',
        requestId: 'req-blocked-by-orphan',
        template: 'single',
        brief: '应被遗留写占位阻断',
        projectPath: projectDir,
        members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
      },
    }),
    ERROR_CODES.BUSY,
  );

  const caseBefore = h2.store.getCase(c1.receipt.caseId);
  const relRes = await h2.controlCase({
    input: {
      action: 'release',
      requestId: 'req-release-orphan',
      caseId: c1.receipt.caseId,
      expectedRevision: caseBefore.revision,
      runId: orphanRunId,
      confirmedStopped: true,
      note: '已人工确认旧进程退出',
    },
  });
  assert.equal(relRes.receipt.releasedWorkspaceWrite, true);
  await h2.controlCase({
    input: {
      action: 'close',
      requestId: 'req-close-orphan',
      caseId: c1.receipt.caseId,
      expectedRevision: relRes.receipt.revision,
    },
  });

  const newWrite = await h2.startCase({
    input: {
      action: 'start',
      requestId: 'req-after-release',
      template: 'single',
      brief: '解锁后恢复写入',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
  });
  await h2.assertIdle();
  assert.equal(startCount, 1);
  assert.equal(h2.store.getCase(newWrite.receipt.caseId).state, 'closed');
});

test('驱动返回 honest unknown 时保留写锁与 reportPath 转 waiting，single 不自动关闭 @recovery', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-rec-unknown-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          const rDir = path.join(h.storeHarness.runsDir, spec.runId);
          fs.mkdirSync(rDir, { recursive: true });
          const rPath = path.join(rDir, 'report.md');
          fs.writeFileSync(rPath, '报告内容\n', 'utf8');
          await ctx.beforeSend({ sessionId: `sess-unv-${spec.runId}` });
          finish({
            status: 'unknown',
            reason: 'process_still_alive',
            reportText: '进程未停稳',
            result: { reportPath: rPath },
          });
        },
      }),
    ],
  });

  const unvRes = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p02-unknown',
      template: 'single',
      brief: 'UNKNOWN_STOP_CASE',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
  });
  await h.assertIdle();
  const unvCase = h.store.getCase(unvRes.receipt.caseId);
  assert.equal(unvCase.state, 'waiting');
  assert.equal(unvCase.runs[0].status, 'unknown');
  assert.equal(unvCase.runs[0].releasedAt, null);
  assert.ok(unvCase.runs[0].result.reportPath);
  assert.equal(unvCase.workspaces[0].writerRunId, unvCase.runs[0].id);

  const rel = await h.controlCase({
    input: {
      action: 'release',
      requestId: 'req-p02-rel',
      caseId: unvCase.id,
      expectedRevision: unvCase.revision,
      runId: unvCase.runs[0].id,
      confirmedStopped: true,
    },
  });
  await h.controlCase({
    input: { action: 'close', requestId: 'req-p02-close', caseId: unvCase.id, expectedRevision: rel.receipt.revision },
  });
  assert.equal(h.store.getCase(unvCase.id).state, 'closed');
});

test('driver.start() 抛异常落 unknown 不退预算；launch 阶段探测翻不可用确认未启动并退回预算 @recovery', async (t) => {
  const projectDir = withTempDir(t, 'ovsr-rec-start-err-');
  const crashingDriver = createFakeDriver({ id: 'agy-acp' });
  crashingDriver.start = () => {
    throw new Error('ambiguous_start_crash');
  };
  const crashH = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [crashingDriver],
  });

  const crashRes = await crashH.startCase({
    input: {
      action: 'start',
      requestId: 'req-p111-start-crash',
      template: 'single',
      maxRuns: 1,
      brief: 'start 抛错不退款',
      projectPath: projectDir,
      members: [{ id: 'm1', profile: 'worker', purpose: 'research', access: 'read' }],
    },
  });
  await crashH.assertIdle();
  const crashCase = crashH.store.getCase(crashRes.receipt.caseId);
  assert.equal(crashCase.runs[0].status, 'unknown');
  assert.equal(crashCase.remainingRuns, 0, '无法确认是否已启动的 unknown 不得退款');

  // 模拟驱动探测在后续轮（review）launch 阶段翻为不可用（TOCTOU），确认未调用评审 driver.start() 并退回预算
  let probeAvail = true;
  let authorStarts = 0;
  let reviewerStarts = 0;
  const flipH = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        probe: async () => {
          const cur = probeAvail;
          probeAvail = false;
          return { id: 'agy-acp', available: cur, reason: cur ? null : 'exe_disappeared', warnings: [] };
        },
        onStart: async (spec, _ctx, { finish }) => {
          if (spec.memberId === 'author') {
            authorStarts += 1;
            finish({ status: 'completed', reportText: 'initial delivery' });
            return;
          }
          reviewerStarts += 1;
          finish({ status: 'completed', reportText: 'should not run' });
        },
      }),
    ],
  });

  const flipRes = await flipH.startCase({
    input: {
      action: 'start',
      requestId: 'req-p111-flip-refund',
      template: 'review_loop',
      independentReview: false,
      maxRuns: 2,
      brief: 'launch 预检失败退款',
      projectPath: projectDir,
      members: [
        { id: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'rev', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await flipH.assertIdle();
  const flipCase = flipH.store.getCase(flipRes.receipt.caseId);
  const revRun = flipCase.runs.find((r) => r.memberId === 'rev');
  assert.equal(authorStarts, 1);
  assert.equal(reviewerStarts, 0);
  assert.ok(revRun);
  assert.equal(revRun.status, 'blocked');
  assert.equal(revRun.reason, 'exe_disappeared');
  assert.equal(flipCase.remainingRuns, 1, '确认未调用 driver.start() 的预检失败必须退回预算');
});

test('盲审 solicit 在 budget_exhausted 下单事务回滚，零孤儿 solicit 且 blindReviewPending 不粘滞 @blind', (t) => {
  const projectDir = withTempDir(t, 'ovsr-rec-blind-rb-');
  const storeHarness = createStoreHarness(t, { instanceId: 'inst-b3', autoRecover: false });
  const cReview = storeHarness.store.startCase({
    input: {
      action: 'start',
      requestId: 'rq-b3-blind-adv-1',
      template: 'review_loop',
      maxRuns: 1,
      maxReworks: 0,
      brief: 'blind adv rollback',
      projectPath: projectDir,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
    project: { projectId: 'proj-b3', root: projectDir },
    initialRuns: [],
  });

  const waitCalls = [];
  const adv = createCaseAdvancer({
    store: storeHarness.store,
    dispatcher: {
      resolveAdapterForMember: () => 'agy-acp',
      resolvePreStartExclusiveKeys: () => ({ sessionKey: null, memoryKey: null }),
      buildSnapshotForMember: (m, adapter) => ({
        snapshotVersion: 1,
        workerId: m.workerId,
        label: m.alias || m.workerId,
        registryRevision: 0,
        adapter,
        role: 'acp',
        model: 'gemini-helium',
        thoughtLevel: 'high',
      }),
    },
    getInstanceId: () => 'inst-b3',
    transitionCaseWaiting: (_cr, reason) => waitCalls.push(reason),
    transitionCaseClosed: () => {},
    scheduleLaunchBatch: () => {},
  });

  const initCtrl = storeHarness.store.posts.findLatestPostByCaseAndKind(
    cReview.receipt.caseId,
    'control',
    { viewer: 'internal_gather' },
  );
  const i1Run = storeHarness.store.reserveRuns({
    caseId: cReview.receipt.caseId,
    segment: 1,
    triggerPostId: initCtrl.id,
    runs: [{ memberId: 'author', purpose: 'implement', access: 'write', input: { phase: 'implement' } }],
    instanceId: 'inst-b3',
  }).runs[0];
  storeHarness.store.refundBudget({ caseId: cReview.receipt.caseId, amount: 1 });
  const advCommit = storeHarness.store.commitRunSettlementAndAdvance({
    runId: i1Run.id,
    instanceId: 'inst-b3',
    status: 'completed',
    deliveryPost: { isValidDelivery: true, payload: { isValidDelivery: true } },
    planAdvance: (txState) => {
      const planned = adv.planAdvanceAfterRunSettled({
        caseRecord: txState.caseRecord,
        settledRun: txState.settledRun,
        settledPost: txState.settledPost,
        triggerPost: initCtrl,
        actionEval: null,
      });
      if (planned.directive?.transition?.reason) {
        waitCalls.push(planned.directive.transition.reason);
      }
      return planned.directive;
    },
  });
  assert.equal(advCommit.case.state, 'waiting');
  assert.equal(advCommit.case.exit.reason, 'budget_exhausted');
  assert.deepEqual(waitCalls, ['budget_exhausted']);
  const afterAdvBlind = storeHarness.store.getCase(cReview.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(afterAdvBlind.currentQ, null);
  assert.equal(afterAdvBlind.blindReviewPending, false);
  assert.equal(afterAdvBlind.posts.filter((p) => p.kind === 'solicit').length, 0);
});

test('R4 #1：ask_reply 失败后三人恢复触发 budget_exhausted，补额默认恢复必须派回原提问者 author 而非把顾问升为写作者', async (t) => {
  const launches = [];
  let advAskFailed = false;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        launches.push({
          memberId: spec.memberId,
          phase: spec.input?.phase,
          access: spec.input?.access,
          purpose: spec.input?.purpose,
        });
        if (spec.memberId === 'author' && launches.filter((x) => x.memberId === 'author').length === 1) {
          return finish({
            status: 'completed',
            reportText: `求助顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '确认细节' })}`,
          });
        }
        if (spec.memberId === 'adv' && spec.input?.phase === 'ask_reply' && !advAskFailed) {
          advAskFailed = true;
          return finish({ status: 'failed', reason: 'advisor_transient' });
        }
        if (spec.memberId === 'r1') {
          return finish({ status: 'completed', reportText: `通过${actionBlock({ action: 'complete', outcome: 'approve' })}` });
        }
        finish({ status: 'completed', reportText: 'author 完成交付' });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-1-start',
      template: 'review_loop',
      brief: 'ask_reply 失败后补额恢复禁升写顾问',
      projectPath: withTempDir(t, 'ovsr-r4-1-'),
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'peer_ask_incomplete');
  assert.equal(w1.remainingRuns, 2);

  // 三人恢复超出剩余预算 2 -> budget_exhausted
  await h.resume({
    requestId: 'req-r4-1-over',
    caseId: w1.id,
    expectedRevision: w1.revision,
    targetMembers: ['author', 'adv', 'r1'],
  });
  await h.assertIdle();
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w2.exit.reason, 'budget_exhausted');

  // 补额 1 并默认恢复：必须绑定回 author/write，严禁把 adv 升为 write/implement
  await h.resume({
    requestId: 'req-r4-1-default',
    caseId: w2.id,
    expectedRevision: w2.revision,
    extraRuns: 1,
  });
  await h.assertIdle();
  assert.equal(launches.some((x) => x.memberId === 'adv' && x.access === 'write'), false, '只读顾问绝不可获得写权限');
  const authorRetries = launches.filter((x) => x.memberId === 'author');
  assert.equal(authorRetries.length, 2);
  assert.equal(authorRetries[1].access, 'write');
  const endCase = h.store.getCase(w2.id, { viewer: 'internal_gather' });
  const deliveryPost = endCase.posts.find((p) => p.id === endCase.currentV);
  assert.equal(deliveryPost?.fromMember, 'author');
});

test('R4 #2：圆桌第 1 轮遗留 s2 returnHold 不得劫持第 2 轮 s1 的 ask_human 人工答复', async (t) => {
  const baseW = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-s2-r4', adapter: 'agy-acp', label: 'S2 R4' }],
    }),
    { source: 'file' },
  );
  const mutW = {
    revision: baseW.revision,
    source: 'test',
    workers: [...baseW.workers],
    byId: { ...baseW.byId },
    warnings: [],
  };
  let s1AskedInR2 = false;
  const seen = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: mutW,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        seen.push(`${spec.memberId}:${spec.input?.phase}@r${spec.input?.turnContext?.round}`);
        if (spec.memberId === 's1' && spec.input?.turnContext?.round === 1 && spec.input?.phase === 'salon_turn') {
          return finish({ status: 'completed', reportText: `首轮同意${actionBlock({ action: 'complete' })}` });
        }
        if (spec.memberId === 's2' && spec.input?.phase === 'salon_turn') {
          return finish({
            status: 'completed',
            reportText: `求助 s1${actionBlock({ action: 'ask_peer', to: ['s1'], question: '确认?' })}`,
          });
        }
        if (spec.memberId === 's1' && spec.input?.phase === 'ask_reply') {
          delete mutW.byId['custom-s2-r4'];
          mutW.workers = mutW.workers.filter((w) => w.id !== 'custom-s2-r4');
          return finish({ status: 'completed', reportText: 's1 答复' });
        }
        if (spec.memberId === 's1' && spec.input?.turnContext?.round === 2 && !s1AskedInR2) {
          s1AskedInR2 = true;
          return finish({
            status: 'completed',
            reportText: `请人工确认${actionBlock({ action: 'ask_human', question: '第二轮怎么选？' })}`,
          });
        }
        finish({ status: 'completed', reportText: '第二轮 s1 收到人工答复继续讨论' });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-2-start',
      template: 'salon',
      startMode: 'sequential',
      salonEnd: 'unanimous',
      maxRounds: 2,
      maxRuns: 10,
      brief: '旧轮 hold 不得劫持新轮 ask_human',
      projectPath: withTempDir(t, 'ovsr-r4-2-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'custom-s2-r4', purpose: 'research', access: 'read', canAsk: ['s1'] },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'worker_preset_missing');

  // 恢复 s2 预设后定向跳到 s1 进入第 2 轮并触发 ask_human
  mutW.byId['custom-s2-r4'] = baseW.byId['custom-s2-r4'];
  mutW.workers = [...baseW.workers];
  await h.resume({
    requestId: 'req-r4-2-to-s1',
    caseId: w1.id,
    expectedRevision: w1.revision,
    targetMembers: ['s1'],
  });
  await h.assertIdle();
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w2.exit.reason, 'ask_human');
  assert.deepEqual(w2.exit.anchor.askerMemberIds, ['s1']);

  // 人工答复（省略 targetMembers）：必须派给 s1@r2，绝不得消费旧轮 s2@r1 的 returnHold 并误 salon_converged
  const beforeLen = seen.length;
  await h.resume({
    requestId: 'req-r4-2-answer',
    caseId: w2.id,
    expectedRevision: w2.revision,
    message: '选方案 B',
  });
  await h.assertIdle();
  assert.equal(seen[beforeLen], 's1:salon_turn@r2', '人工答复必须送达计划目标 s1@r2 而非旧轮 s2:ask_return@r1');
  assert.equal(seen.slice(beforeLen).some((s) => s.startsWith('s2:ask_return')), false);
  const w3 = h.store.getCase(w2.id, { viewer: 'internal_gather' });
  assert.notEqual(w3.exit.reason, 'salon_converged');
});

test('R4 #3：圆桌盲写 maxRounds=1 末答前暂停，答齐后定向恢复 s2 仅发布广播并止于 max_rounds_reached（不扣额不启 r2）', async (t) => {
  const s2Gate = createGate();
  t.after(() => s2Gate.release());
  const launchedTurns = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_turn') {
          launchedTurns.push(`${spec.memberId}@r${spec.input?.turnContext?.round}`);
          return finish({ status: 'completed', reportText: '不应启动 r2' });
        }
        if (spec.memberId === 's2') {
          s2Gate.enter();
          await s2Gate.hold();
        }
        finish({ status: 'completed', reportText: `盲写 ${spec.memberId}` });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-3-start',
      template: 'salon',
      startMode: 'blind_parallel',
      salonEnd: 'unanimous',
      maxRounds: 1,
      maxRuns: 6,
      brief: '盲写 maxRounds=1 暂停定向恢复',
      projectPath: withTempDir(t, 'ovsr-r4-3-'),
      members: [
        { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await s2Gate.entered;
  await waitFor(
    () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 's1' && r.status === 'completed',
    ),
    { label: 's1 blind done before pause' },
  );
  const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const paused = await h.controlCase({
    input: { action: 'pause', requestId: 'req-r4-3-pause', caseId: mid.id, expectedRevision: mid.revision },
  });
  s2Gate.release();
  await h.assertIdle();
  const remBefore = h.store.getCase(mid.id, { viewer: 'internal_gather' }).remainingRuns;

  await h.resume({
    requestId: 'req-r4-3-resume',
    caseId: mid.id,
    expectedRevision: paused.receipt.revision,
    next: 'continue',
    targetMembers: ['s2'],
  });
  await h.assertIdle();
  const end = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.deepEqual(launchedTurns, [], 'maxRounds=1 严禁启动第 2 轮 salon_turn');
  assert.equal(end.remainingRuns, remBefore, '未派发 r2 时不得扣除预算');
  assert.equal(end.exit.reason, 'max_rounds_reached');
  assert.equal(end.posts.some((p) => p.kind === 'broadcast' && p.refPostId === end.currentQ), true);
});

test('R4 #4：consult 返航重试成功时旧段 e2 仍在途，不得因等待旧段 Run 而永久卡在 running(activeRunCount=0)', async (t) => {
  const e2Gate = createGate();
  t.after(() => e2Gate.release());
  let e1ReturnBlockedOnce = false;
  let harnessRef = null;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        if (spec.memberId === 'e1' && spec.input?.phase === 'ask_return' && !e1ReturnBlockedOnce) {
          e1ReturnBlockedOnce = true;
          return finish({ status: 'blocked', reason: 'pre_send_busy', preStartBlocked: true });
        }
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'e2') {
          e2Gate.enter();
          await e2Gate.hold();
          return finish({ status: 'completed', reportText: 'e2 迟答完成' });
        }
        if (spec.memberId === 'e3' && spec.input?.phase === 'consult') {
          return finish({ status: 'completed', reportText: 'e3 首轮完成' });
        }
        if (spec.memberId === 'e1' && spec.input?.phase === 'consult') {
          await waitFor(
            () => harnessRef.store.getCase(spec.caseId, { viewer: 'internal_gather' })?.runs?.some(
              (r) => r.memberId === 'e3' && r.input?.phase === 'consult' && r.status === 'completed',
            ),
            { label: 'e3 consult settled before e1 asks e3' },
          );
          return finish({
            status: 'completed',
            reportText: `求助 e3${actionBlock({ action: 'ask_peer', to: ['e3'], question: '核对' })}`,
          });
        }
        if (spec.memberId === 'e3' && spec.input?.phase === 'ask_reply') {
          return finish({ status: 'completed', reportText: 'e3 答复' });
        }
        finish({ status: 'completed', reportText: 'e1 返航重试完成' });
      },
    })],
  });
  harnessRef = h;
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-r4-4-start',
      template: 'consult',
      independentReview: false,
      maxRuns: 8,
      brief: '旧段在途不得令新段返航后卡死 running',
      projectPath: withTempDir(t, 'ovsr-r4-4-'),
      members: [
        { id: 'e1', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['e3'] },
        { id: 'e2', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'e3', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await e2Gate.entered;
  await waitFor(
    () => h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.memberId === 'e1' && r.input?.phase === 'ask_return' && r.status === 'blocked',
    ),
    { label: 'e1 first ask_return blocked while e2 in flight' },
  );
  const mid = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  const paused = await h.controlCase({
    input: { action: 'pause', requestId: 'req-r4-4-pause', caseId: mid.id, expectedRevision: mid.revision },
  });
  // 旧段 e2 仍在途时恢复新段重试 e1 返航
  await h.resume({
    requestId: 'req-r4-4-resume',
    caseId: mid.id,
    expectedRevision: paused.receipt.revision,
  });
  await waitFor(
    () => h.store.getCase(mid.id, { viewer: 'internal_gather' })?.runs?.some(
      (r) => r.segment === 2 && r.memberId === 'e1' && r.input?.phase === 'ask_return' && r.status === 'completed',
    ),
    { label: 'e1 seg2 ask_return completed' },
  );
  // e2 随后结束，全部 Run 终结后案件绝不可永久停留在 running / activeRunCount=0
  e2Gate.release();
  await h.assertIdle();
  const afterAll = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.equal(afterAll.state, 'waiting', '全部 Run 结束后绝不可卡在 running');
  assert.equal(afterAll.activeRunCount, 0);
  // 再恢复一次即可用已落盘的 e1+e2 答卷完成齐卷广播并收敛
  await h.resume({
    requestId: 'req-r4-4-gather',
    caseId: mid.id,
    expectedRevision: afterAll.revision,
  });
  await h.assertIdle();
  const converged = h.store.getCase(mid.id, { viewer: 'internal_gather' });
  assert.equal(converged.exit.class, 'converged');
  assert.equal(converged.exit.reason, 'consult_gathered');
});
