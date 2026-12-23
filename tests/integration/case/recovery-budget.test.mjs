// 预算耗尽边界、崩溃恢复、unknown 写占位与单事务回滚集成测试（零真实 Git、零静态能力覆写）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { createCaseAdvancer } from '../../../src/sidecar/case-advance.mjs';
import { rejectsContractError } from '../../support/asserts.mjs';
import {
  CASE_CONTEXT_BUILDER,
  RL_MEMBERS,
  actionBlock,
  makeMutableWorkersState,
} from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createGate } from '../../support/gate.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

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

test('1. 自动推进、轮内 ask_peer、handover 与显式 resume 均拦截未释放 unknown（含异步准备竞态）', async (t) => {
  // 1A：inline 子 Run 落 unknown -> I1 完成后阻断自动派 R1、阻断二次 inline ask_peer、阻断交棒与异步交棒竞态
  const { mutable: inlineWorkers } = makeMutableWorkersState([
    { id: 'custom-grd-a', adapter: 'agy-acp', label: '作者', inlinePeer: true },
    { id: 'custom-grd-b', adapter: 'agy-acp', label: '顾问', inlinePeer: true },
  ]);
  let engineRef = null;
  let advInlineCalls = 0;
  let r1Calls = 0;
  let firstAskRes = null;
  let secondAskRes = null;
  let childRunId = null;
  const h = createEngineHarness(t, {
    instanceId: 'inst-grd-1',
    peerServerConfig: { port: 49997, instanceId: 'inst-grd-1' },
    workersState: inlineWorkers,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.inline === true) {
          advInlineCalls += 1;
          childRunId = spec.runId;
          return finish({ status: 'unknown', reason: 'child_lost' });
        }
        if (spec.memberId === 'author') {
          const peerToken = spec.mcpServers[0].args.find((a) => String(a).startsWith('--peer-token=')).slice('--peer-token='.length);
          firstAskRes = await engineRef.engine.handlePeerAsk({ instanceId: 'inst-grd-1', runId: spec.runId, peerToken, to: 'adv', question: '首次求助', timeoutMs: 3000 });
          secondAskRes = await engineRef.engine.handlePeerAsk({ instanceId: 'inst-grd-1', runId: spec.runId, peerToken, to: 'adv', question: '二次求助', timeoutMs: 3000 });
          return finish({ status: 'completed', reportText: 'I1 完成交付' });
        }
        r1Calls += 1;
        finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  engineRef = h;
  const started = await h.startCase({
    input: {
      action: 'start', requestId: 'req-grd-1', template: 'review_loop', peerMode: 'inline', brief: 'inline unknown 全路径拦截', projectPath: withTempDir(t, 'ovsr-grd-peer-unk-'), maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'custom-grd-a', purpose: 'implement', access: 'write', canAsk: ['adv'], canHandover: ['author2'] },
        { id: 'author2', role: 'author', profile: 'custom-grd-a', purpose: 'implement', access: 'write' },
        { id: 'adv', role: 'advisor', profile: 'custom-grd-b', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'custom-grd-b', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();

  assert.equal(firstAskRes?.ok, false);
  assert.equal(secondAskRes?.ok, false);
  assert.equal(secondAskRes?.error?.reason, 'unresolved_runs');
  assert.equal(advInlineCalls, 1);
  assert.equal(r1Calls, 0);

  const cWait = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(cWait.exit.class, 'fault');
  assert.equal(cWait.exit.reason, 'unresolved_runs');
  for (const [idx, extra] of [{}, { next: 'review' }, { next: 'rework' }].entries()) {
    await rejectsContractError(
      () => h.resume({ requestId: `req-grd-1-blk-${idx}`, caseId: cWait.id, expectedRevision: cWait.revision, ...extra }),
      ERROR_CODES.STALE_CONTROL,
      { reason: 'unresolved_runs' },
    );
  }

  const authorRun = cWait.runs.find((r) => r.memberId === 'author');
  assert.ok(authorRun);

  // 释放 inline unknown 后方可恢复启动 R1 收敛
  const rel = await h.controlCase({ input: { action: 'release', requestId: 'req-grd-1-rel', caseId: cWait.id, expectedRevision: cWait.revision, runId: childRunId, confirmedStopped: true } });
  await h.resume({ requestId: 'req-grd-1-go', caseId: cWait.id, expectedRevision: rel.receipt.revision, next: 'review' });
  await h.assertIdle();
  assert.equal(r1Calls, 1);
  assert.equal(h.store.getCase(cWait.id).exit.reason, 'review_approved');

  // 1B：评审 Run 自身落 unknown -> review_incomplete，阻断全部 resume（含显式 review/rework），release 后省略 next 自动重审收敛
  let revCalls1B = 0;
  const hRevUnk = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        revCalls1B += 1;
        finish(revCalls1B === 1
          ? { status: 'unknown', reason: 'process_still_alive' }
          : { status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const startedRevUnk = await hRevUnk.startCase({
    input: { action: 'start', requestId: 'req-edge-unk', template: 'review_loop', brief: '评审 unknown 占位阻断重派', projectPath: withTempDir(t, 'ovsr-edge-unk-'), maxRuns: 4, members: RL_MEMBERS },
  });
  await hRevUnk.assertIdle();
  const cRevWait = hRevUnk.store.getCase(startedRevUnk.receipt.caseId);
  assert.equal(cRevWait.exit.reason, 'review_incomplete');
  assert.equal(cRevWait.unresolvedRunIds.length, 1);
  for (const [idx, extra] of [{}, { next: 'review' }, { next: 'rework' }].entries()) {
    await rejectsContractError(
      () => hRevUnk.resume({ requestId: `req-edge-unk-blk-${idx}`, caseId: cRevWait.id, expectedRevision: cRevWait.revision, ...extra }),
      ERROR_CODES.STALE_CONTROL,
      { reason: 'unresolved_runs' },
    );
  }
  assert.equal(hRevUnk.store.getCase(cRevWait.id).segment, cRevWait.segment);
  assert.equal(hRevUnk.store.getCase(cRevWait.id).revision, cRevWait.revision);
  const relRev = await hRevUnk.controlCase({
    input: { action: 'release', requestId: 'req-edge-unk-rel', caseId: cRevWait.id, expectedRevision: cRevWait.revision, runId: cRevWait.unresolvedRunIds[0], confirmedStopped: true },
  });
  await hRevUnk.resume({ requestId: 'req-edge-unk-go', caseId: cRevWait.id, expectedRevision: relRev.receipt.revision });
  await hRevUnk.assertIdle();
  assert.equal(hRevUnk.store.getCase(cRevWait.id).exit.reason, 'review_approved');
  assert.equal(revCalls1B, 2);

  // 1C：真实引擎路径下（consult 非盲审二段 continue）交棒异步探测期间并发成员落 unknown -> reserveEndTurnHandover 二次核验拦截并落 fault/unresolved_runs
  const { mutable: raceWorkers } = makeMutableWorkersState([
    { id: 'custom-race-main', adapter: 'agy-acp', label: '主执行' },
    { id: 'custom-race-target', adapter: 'codex-gpt', label: '交棒目标' },
  ]);
  const e2Entered = createGate();
  const e2Release = createGate();
  const e4Release = createGate();
  let raceRound = 1;
  let raceCaseId = null;
  let e2RunId = null;
  let e3Round2Calls = 0;
  let hRaceRef = null;
  const hRace = createEngineHarness(t, {
    workersState: raceWorkers,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (raceRound === 1) {
            return finish({ status: 'completed', reportText: `${spec.memberId} 首段` });
          }
          if (spec.memberId === 'e1') {
            await e2Entered.entered;
            return finish({ status: 'completed', reportText: `交棒 e3${actionBlock({ action: 'handover', to: 'e3', nextStep: '接力' })}` });
          }
          if (spec.memberId === 'e4') {
            await e4Release.hold();
            return finish({ status: 'completed', reportText: 'e4 晚到收尾' });
          }
          raceCaseId = spec.caseId;
          e2RunId = spec.runId;
          e2Entered.enter();
          await e2Release.hold();
          finish({ status: 'unknown', reason: 'late_unknown' });
        },
      }),
      createFakeDriver({
        id: 'codex-gpt',
        probe: async () => {
          if (raceCaseId && e2RunId) {
            e2Release.release();
            await waitFor(
              () => hRaceRef.store.getCase(raceCaseId, { viewer: 'internal_gather' })?.runs?.some((r) => r.id === e2RunId && r.status === 'unknown'),
              { label: 'e2 settled unknown during handover probe' },
            );
          }
          return { id: 'codex-gpt', available: true, reason: null, warnings: [] };
        },
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (raceRound === 1) return finish({ status: 'completed', reportText: 'e3 首段' });
          e3Round2Calls += 1;
          finish({ status: 'completed', reportText: '不应执行' });
        },
      }),
    ],
  });
  hRaceRef = hRace;
  t.after(() => {
    e2Release.release();
    e4Release.release();
  });
  const raceStart = await hRace.startCase({
    input: {
      action: 'start', requestId: 'req-grd-ho-race', template: 'consult', independentReview: false, brief: '交棒异步探测期间落 unknown', projectPath: withTempDir(t, 'ovsr-grd-ho-race-'), maxRuns: 10,
      members: [
        { id: 'e1', profile: 'custom-race-main', purpose: 'research', access: 'read', canHandover: ['e3'] },
        { id: 'e2', profile: 'custom-race-main', purpose: 'research', access: 'read' },
        { id: 'e3', profile: 'custom-race-target', purpose: 'research', access: 'read' },
        { id: 'e4', profile: 'custom-race-main', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hRace.assertIdle();
  const cRace1 = hRace.store.getCase(raceStart.receipt.caseId);
  raceRound = 2;
  await hRace.resume({ requestId: 'req-grd-ho-race-c2', caseId: cRace1.id, expectedRevision: cRace1.revision, next: 'continue', targetMembers: ['e1', 'e2', 'e4'] });
  await waitFor(
    () => hRace.store.getCase(cRace1.id, { viewer: 'internal_gather' })?.exit?.reason === 'unresolved_runs',
    { label: 'handover race transitioned waiting unresolved_runs' },
  );
  e4Release.release();
  await hRace.assertIdle();
  const cRace = hRace.store.getCase(cRace1.id, { viewer: 'internal_gather' });
  assert.equal(cRace.state, 'waiting');
  assert.equal(cRace.exit.class, 'fault');
  assert.equal(cRace.exit.reason, 'unresolved_runs');
  assert.equal(e3Round2Calls, 0);
  assert.ok(e2RunId && cRace.unresolvedRunIds.includes(e2RunId));
});
