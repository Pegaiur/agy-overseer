// 恢复与直连安全不变量测试：unknown/release 拦截（含自动推进与异步竞态）、广播与 currentV 对齐、非交付/只读恢复禁升写、全返工路径配对预算。
import assert from 'node:assert/strict';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '../../../src/shared/contract.mjs';
import { rejectsContractError, throwsContractError } from '../../support/asserts.mjs';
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

test('2. 齐卷广播严格校验 deliveryPostId === currentV，普通 continue 回复禁冒充且未齐卷/legacy no_gather_broadcast 禁返工', async (t) => {
  // 2A：真实引擎路径下 V2 交付前热删评审预设，R1 广播指向 V1 而 currentV=V2 -> resume(next=rework) 拒收 no_gather_broadcast
  const { mutable } = makeMutableWorkersState([{ id: 'custom-rev-inv', adapter: 'agy-acp', label: '可热删评审' }]);
  let reworkCount = 0;
  const hA = createEngineHarness(t, {
    workersState: mutable,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'I1 v1' });
        if (spec.input?.phase === 'rework') {
          reworkCount += 1;
          mutable.workers = [];
          mutable.byId = {};
          return finish({ status: 'completed', reportText: `V2 改好${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        }
        finish({ status: 'completed', reportText: `R1 需改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-inv-2', template: 'review_loop', brief: '禁跨版复用 R1 广播返工 V2', projectPath: withTempDir(t, 'ovsr-inv-stale-bc-'), maxRuns: 8, maxReworks: 2,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'r1', role: 'reviewer', profile: 'custom-rev-inv', purpose: 'review', access: 'read' }],
    },
  });
  await hA.assertIdle();
  const cA = hA.store.getCase(sA.receipt.caseId);
  assert.equal(cA.exit.reason, 'worker_preset_missing');
  const r1Bc = cA.posts.find((p) => p.kind === 'broadcast' && p.payload?.kind === 'gather');
  assert.notEqual(r1Bc.payload.deliveryPostId, cA.currentV);
  await rejectsContractError(
    () => hA.resume({ requestId: 'req-inv-2-bad-rw', caseId: cA.id, expectedRevision: cA.revision, next: 'rework' }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'no_gather_broadcast' },
  );
  assert.equal(reworkCount, 1);

  // 2B：continue 作者回复绝不冒充评审齐卷广播；review_incomplete 禁返工
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.rawPrompt.includes('INCOMPLETE')) {
          return finish(spec.input?.phase === 'implement' ? { status: 'completed', reportText: 'v1' } : { status: 'failed', reason: 'crash' });
        }
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'I1 v1' });
        if (spec.input?.phase === 'review') return finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: '兼容？' })}` });
        finish({ status: 'completed', reportText: `越权批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sB = await hB.startCase({ input: { action: 'start', requestId: 'req-grd-2a', template: 'review_loop', brief: 'continue 禁冒充广播', projectPath: withTempDir(t, 'ovsr-grd-fake-bc-'), maxRuns: 8, members: RL_MEMBERS } });
  await hB.assertIdle();
  const w1 = hB.store.getCase(sB.receipt.caseId);
  await hB.resume({ requestId: 'req-grd-2a-c1', caseId: w1.id, expectedRevision: w1.revision, next: 'continue', targetMembers: ['author'] });
  await hB.assertIdle();
  const w2 = hB.store.getCase(w1.id);
  assert.notEqual(w2.exit.reason, 'review_approved');
  assert.equal(w2.posts.filter((p) => p.kind === 'broadcast').length, w1.posts.filter((p) => p.kind === 'broadcast').length);

  const sInc = await hB.startCase({ input: { action: 'start', requestId: 'req-edge-ng', template: 'review_loop', brief: 'INCOMPLETE', projectPath: withTempDir(t, 'ovsr-edge-ng-'), maxRuns: 5, maxReworks: 1, members: RL_MEMBERS } });
  await hB.assertIdle();
  const cInc = hB.store.getCase(sInc.receipt.caseId);
  await rejectsContractError(
    () => hB.resume({ requestId: 'req-edge-ng-rw', caseId: cInc.id, expectedRevision: cInc.revision, next: 'rework' }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'no_gather_broadcast' },
  );

  // 2C：currentV=null 禁经 next=review 或 next=rework 绕过校验
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        finish({ status: 'completed', reportText: spec.memberId === 'author' ? `请问${actionBlock({ action: 'ask_human', question: '范围？' })}` : '顾问意见' });
      },
    })],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start', requestId: 'req-grd-nodeliv', template: 'review_loop', brief: 'currentV=null', projectPath: withTempDir(t, 'ovsr-grd-nodeliv-'), maxRuns: 8,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hC.assertIdle();
  const cNull = hC.store.getCase(sC.receipt.caseId);
  assert.equal(cNull.currentV, null);
  await rejectsContractError(
    () => hC.resume({ requestId: 'req-nodeliv-rev', caseId: cNull.id, expectedRevision: cNull.revision, next: 'review' }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'delivery_missing' },
  );
  await rejectsContractError(
    () => hC.resume({ requestId: 'req-nodeliv-rw', caseId: cNull.id, expectedRevision: cNull.revision, next: 'rework' }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'no_gather_broadcast' },
  );

  // 2D：历史库遗留 fault/no_gather_broadcast 省略 next 仍拒收
  const storeH = createStoreHarness(t);
  const legacyNg = storeH.store.startCase({ input: { action: 'start', requestId: 'req-edge-ng-legacy', template: 'review_loop', brief: 'legacy', projectPath: withTempDir(t, 'ovsr-edge-leg-'), maxRuns: 4, members: RL_MEMBERS }, initialRuns: [] });
  storeH.store.transitionCaseWaiting({ caseId: legacyNg.receipt.caseId, expectedSegment: 1, reason: 'no_gather_broadcast', exitFact: { class: 'fault', reason: 'no_gather_broadcast', anchor: { stage: 'rework' } } });
  const ngWait = storeH.store.getCase(legacyNg.receipt.caseId);
  throwsContractError(
    () => storeH.store.controlCase({ input: { action: 'resume', requestId: 'req-edge-ng-leg-res', caseId: ngWait.id, expectedRevision: ngWait.revision } }),
    ERROR_CODES.STALE_CONTROL,
    { reason: 'no_gather_broadcast' },
  );
});

test('3. 非交付 reply 与只读 continue（含 handover/多目标）禁触发盲审或升格写权限', async (t) => {
  // 3A：I1 ask_human 转只读顾问 -> 普通 reply 不触发盲审；currentV 保持 null 且顾问 Run 实际成功完成并保持只读
  let revCallsA = 0;
  let advSeenAccess = null;
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author') return finish({ status: 'completed', reportText: `决策${actionBlock({ action: 'ask_human', question: '选?' })}` });
        if (spec.memberId === 'adv') { advSeenAccess = spec.input.access; return finish({ status: 'completed', reportText: '顾问意见' }); }
        revCallsA += 1;
        finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start', requestId: 'req-inv-3a', template: 'review_loop', brief: '顾问回复禁伪通过', projectPath: withTempDir(t, 'ovsr-inv-3a-'), maxRuns: 6,
      members: [{ id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hA.assertIdle();
  const wA = hA.store.getCase(sA.receipt.caseId);
  await hA.resume({ requestId: 'req-inv-3a-adv', caseId: wA.id, expectedRevision: wA.revision, targetMembers: ['adv'], message: '先给建议' });
  await hA.assertIdle();
  const endA = hA.store.getCase(wA.id);
  const advRun = endA.runs.find((r) => r.memberId === 'adv');
  assert.ok(advRun);
  assert.equal(advRun.status, 'completed');
  assert.equal(advRun.access, 'read');
  assert.equal(advSeenAccess, 'read');
  assert.equal(endA.currentV, null);
  assert.equal(revCallsA, 0);

  // 3B：只读 continue 恢复经 handover 交给另一作者 authorB -> 仍保持 read、不推进 currentV、不触发盲审
  let revCallsB = 0;
  let authorAContinueAccess = null;
  let authorBAccess = null;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'I1 v1' });
        if (spec.input?.phase === 'review') { revCallsB += 1; return finish({ status: 'completed', reportText: `请问${actionBlock({ action: 'ask_human', question: '确认?' })}` }); }
        if (spec.memberId === 'authorA' && spec.input?.phase === 'continue') { authorAContinueAccess = spec.input.access; return finish({ status: 'completed', reportText: `交棒 B${actionBlock({ action: 'handover', to: 'authorB', nextStep: '补充说明' })}` }); }
        authorBAccess = spec.input.access;
        finish({ status: 'completed', reportText: 'B 只读补充' });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start', requestId: 'req-grd-3', template: 'review_loop', brief: '只读恢复交棒禁升写', projectPath: withTempDir(t, 'ovsr-grd-ro-ho-'), maxRuns: 8,
      members: [{ id: 'authorA', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['authorB'] }, { id: 'authorB', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' }, { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' }],
    },
  });
  await hB.assertIdle();
  const wB = hB.store.getCase(sB.receipt.caseId);
  await hB.resume({ requestId: 'req-grd-3-cont', caseId: wB.id, expectedRevision: wB.revision, next: 'continue', targetMembers: ['authorA'] });
  await hB.assertIdle();
  const endB = hB.store.getCase(wB.id);
  const aContRun = endB.runs.find((r) => r.memberId === 'authorA' && r.input?.phase === 'continue');
  const bRun = endB.runs.find((r) => r.memberId === 'authorB');
  assert.ok(aContRun);
  assert.equal(aContRun.status, 'completed');
  assert.equal(aContRun.access, 'read');
  assert.equal(authorAContinueAccess, 'read');
  assert.equal(authorBAccess, 'read');
  assert.equal(bRun.status, 'completed');
  assert.equal(bRun.access, 'read');
  assert.equal(endB.currentV, wB.currentV);
  assert.equal(revCallsB, 1);
  assert.equal(endB.posts.some((p) => p.kind === 'delivery' && p.sourceRunId === bRun.id), false);
  assert.equal(endB.exit.reason, 'continue_completed');

  // 3C：多目标恢复强制全部只读，绝不绕过返工配对预算获得写权限
  const resumedAccess = [];
  const hC = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        if (spec.input?.phase === 'review') return finish({ status: 'completed', reportText: `需改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
        if (spec.input?.phase === 'rework') return finish({ status: 'failed', reason: 'boom' });
        resumedAccess.push(spec.input.access);
        finish({ status: 'completed', reportText: '只读核查' });
      },
    })],
  });
  const sC = await hC.startCase({
    input: {
      action: 'start', requestId: 'req-grd-4', template: 'review_loop', brief: '1v2 多目标只读', projectPath: withTempDir(t, 'ovsr-grd-multi-ro-'), maxRuns: 6, maxReworks: 2,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hC.assertIdle();
  const wC = hC.store.getCase(sC.receipt.caseId);
  await hC.resume({ requestId: 'req-grd-4-multi', caseId: wC.id, expectedRevision: wC.revision, targetMembers: ['author', 'adv'] });
  await hC.assertIdle();
  assert.deepEqual(resumedAccess, ['read', 'read']);
  assert.equal(hC.store.getCase(wC.id).currentV, wC.currentV);
});

test('4. 所有返工恢复路径（budget_exhausted / rework_failed / ask_human）均守住配对预算 1 + reviewers.length', async (t) => {
  const membersWithAdv = [
    { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
    { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
    { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
  ];
  for (const sc of [
    { name: 'budget_exhausted', reworkBehavior: () => ({ status: 'completed', reportText: `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '边界?' })}` }) },
    { name: 'rework_failed', reworkBehavior: () => ({ status: 'failed', reason: 'transient_crash' }) },
    { name: 'ask_human', reworkBehavior: () => ({ status: 'completed', reportText: `问人${actionBlock({ action: 'ask_human', question: '继续吗？' })}` }) },
  ]) {
    let reworkStarts = 0;
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'I1 v1' });
          if (spec.input?.phase === 'review') return finish({ status: 'completed', reportText: `需返工${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` });
          if (spec.input?.phase === 'rework') { reworkStarts += 1; return finish(sc.reworkBehavior()); }
          finish({ status: 'completed', reportText: 'ok' });
        },
      })],
    });
    const started = await h.startCase({ input: { action: 'start', requestId: `req-inv-4-${sc.name}`, template: 'review_loop', brief: sc.name, projectPath: withTempDir(t, `ovsr-inv-pair-${sc.name}-`), maxRuns: 4, maxReworks: 1, members: membersWithAdv } });
    await h.assertIdle();
    const w1 = h.store.getCase(started.receipt.caseId);
    assert.equal(w1.remainingRuns, 1, sc.name);
    await h.resume({ requestId: `req-inv-4-res-${sc.name}`, caseId: w1.id, expectedRevision: w1.revision, ...(sc.name === 'ask_human' ? { message: '继续改' } : {}) });
    await h.assertIdle();
    const w2 = h.store.getCase(w1.id);
    assert.equal(w2.exit.reason, 'budget_exhausted', sc.name);
    assert.equal(w2.remainingRuns, 1, sc.name);
    assert.equal(reworkStarts, 1, sc.name);
  }
});

test('5. TD-P0-2 未知/部分失配 targetMembers 在控制事务整批拒收（不改 segment/revision、不误派作者）', async (t) => {
  let authorStarts = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author') {
          authorStarts += 1;
          return finish({ status: 'failed', reason: 'transient_err' });
        }
        finish({ status: 'completed', reportText: 'ok' });
      },
    })],
  });
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-td-p0-2-start',
      template: 'review_loop',
      brief: '未知 targetMembers Fail-Closed',
      projectPath: withTempDir(t, 'ovsr-td-p0-2-'),
      maxRuns: 6,
      members: RL_MEMBERS,
    },
  });
  await h.assertIdle();
  const before = h.store.getCase(started.receipt.caseId);
  assert.equal(before.state, 'waiting');
  assert.equal(authorStarts, 1);

  for (const [idx, badTargets] of [['review-typo'], ['author', 'review-typo']].entries()) {
    await rejectsContractError(
      () => h.resume({
        requestId: `req-td-p0-2-bad-${idx}`,
        caseId: before.id,
        expectedRevision: before.revision,
        targetMembers: badTargets,
      }),
      ERROR_CODES.INVALID_INPUT,
      { reason: 'unknown_target_member' },
    );
    const after = h.store.getCase(before.id);
    assert.equal(after.segment, before.segment, '未知 targetMembers 不得递增 segment');
    assert.equal(after.revision, before.revision, '未知 targetMembers 不得递增 revision');
    assert.equal(after.remainingRuns, before.remainingRuns, '未知 targetMembers 不得扣减预算');
    assert.equal(authorStarts, 1, '未知 targetMembers 不得静默回退派发可写作者');
  }
});

test('6. TD-P0-4 case.resume 预留遇 BUSY（工作区/会话键冲突）诚实落 fault/<actualReason>，仅真实缺预算落 budget_exhausted', async (t) => {
  // 6A：真实 SQLite 工作区写锁冲突（Case B 持有 sharedDir 写锁，预算充足的 Case A resume 预留写 Run）-> 诚实落 fault / workspace_busy
  const sharedDir = withTempDir(t, 'ovsr-td-p0-4-ws-');
  const gateB = createGate();
  t.after(() => gateB.release());
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.rawPrompt.includes('CASE_B_HOLD')) {
          gateB.enter();
          await gateB.hold();
          return finish({ status: 'completed', reportText: 'B done' });
        }
        finish({ status: 'completed', reportText: 'A ok' });
      },
    })],
  });

  await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-p0-4-b',
      template: 'single',
      brief: 'CASE_B_HOLD',
      projectPath: sharedDir,
      maxRuns: 2,
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
  });
  await gateB.entered;

  // Case A 处于 implement_failed 等待态且预算充足（remainingRuns=6），同目录正被 Case B 写锁占用
  const sA = h.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-p0-4-a',
      template: 'review_loop',
      brief: 'CASE_A_FAIL',
      projectPath: sharedDir,
      maxRuns: 6,
      members: RL_MEMBERS,
    },
    project: { projectId: 'p0-4-a', root: sharedDir },
    initialRuns: [],
  });
  const wA = h.store.transitionCaseWaiting({
    caseId: sA.receipt.caseId,
    expectedSegment: 1,
    reason: 'implement_failed',
    exitFact: { class: 'fault', reason: 'implement_failed', anchor: { stage: 'implement' } },
  }).case;
  assert.equal(wA.remainingRuns, 6);

  await h.resume({ requestId: 'req-p0-4-a-res', caseId: wA.id, expectedRevision: wA.revision });
  await waitFor(() => {
    const c = h.store.getCase(wA.id);
    return c?.segment === 2 && c.state === 'waiting';
  }, { label: 'case A waiting after workspace_busy' });
  const cABusy = h.store.getCase(wA.id);
  assert.equal(cABusy.reason, 'workspace_busy');
  assert.equal(cABusy.exit.class, 'fault');
  assert.equal(cABusy.exit.reason, 'workspace_busy');
  assert.equal(cABusy.exit.anchor.stage, 'implement');
  assert.equal(cABusy.remainingRuns, 6);

  gateB.release();
  await h.assertIdle();

  // 6B：review 分支预留遇 session_key_busy -> 诚实落 fault / session_key_busy（非 budget_exhausted）
  const dirRevA = withTempDir(t, 'ovsr-td-p0-4-rev-a-');
  const dirRevB = withTempDir(t, 'ovsr-td-p0-4-rev-b-');
  const hSess = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.rawPrompt.includes('REV_A') && spec.input?.phase === 'implement') {
          return finish({ status: 'completed', reportText: 'v1' });
        }
        if (spec.rawPrompt.includes('REV_A')) {
          return finish({ status: 'failed', reason: 'r1_crash' });
        }
        finish({ status: 'completed', reportText: 'B ok' });
      },
    })],
  });
  const sRevA = await hSess.startCase({
    input: {
      action: 'start',
      requestId: 'req-p0-4-reva',
      template: 'review_loop',
      brief: 'REV_A',
      projectPath: dirRevA,
      maxRuns: 6,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hSess.assertIdle();
  const cRevAWait = hSess.store.getCase(sRevA.receipt.caseId);
  assert.equal(cRevAWait.exit.reason, 'review_incomplete');

  const origReserve = hSess.store.reserveRuns.bind(hSess.store);
  hSess.store.reserveRuns = (args) => {
    if (args.caseId === cRevAWait.id && args.segment === 2) {
      throw new ContractError(ERROR_CODES.BUSY, 'session_key 被占用', { reason: 'session_key_busy' });
    }
    return origReserve(args);
  };
  await hSess.resume({ requestId: 'req-p0-4-reva-res', caseId: cRevAWait.id, expectedRevision: cRevAWait.revision, next: 'review' });
  await hSess.assertIdle();
  const cRevABusy = hSess.store.getCase(cRevAWait.id);
  assert.equal(cRevABusy.reason, 'session_key_busy');
  assert.equal(cRevABusy.exit.class, 'fault');
  assert.equal(cRevABusy.exit.reason, 'session_key_busy');
  assert.equal(cRevABusy.exit.anchor.stage, 'review');
  assert.equal(cRevABusy.exit.anchor.deliveryPostId, cRevAWait.currentV);

  // 真实预算耗尽仍落 needs_ruling / budget_exhausted
  hSess.store.reserveRuns = origReserve;
  const sZero = await hSess.startCase({
    input: {
      action: 'start',
      requestId: 'req-p0-4-zero',
      template: 'review_loop',
      brief: 'REV_A',
      projectPath: dirRevB,
      maxRuns: 2,
      members: RL_MEMBERS,
    },
  });
  await hSess.assertIdle();
  const cZero = hSess.store.getCase(sZero.receipt.caseId);
  assert.equal(cZero.remainingRuns, 0);
  await hSess.resume({ requestId: 'req-p0-4-zero-res', caseId: cZero.id, expectedRevision: cZero.revision, next: 'review' });
  await hSess.assertIdle();
  const cZeroAfter = hSess.store.getCase(cZero.id);
  assert.equal(cZeroAfter.reason, 'budget_exhausted');
  assert.equal(cZeroAfter.exit.class, 'needs_ruling');
  assert.equal(cZeroAfter.exit.reason, 'budget_exhausted');
});

test('盲审回归：review_unverified 定向恢复单名 reviewer 时，只派该席并只扣 1 份预算', async (t) => {
  const revCalls = [];
  let firstPass = true;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') {
          return finish({ status: 'completed', reportText: '交付 v1' });
        }
        revCalls.push(spec.memberId);
        if (firstPass) {
          return finish({ status: 'completed', reportText: `待核实${actionBlock({ action: 'complete', outcome: 'unverified' })}` });
        }
        finish({ status: 'completed', reportText: `核实通过${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-unverified-single-1',
      template: 'review_loop',
      brief: 'review_unverified 定向单席复审',
      projectPath: withTempDir(t, 'ovsr-unverified-single-'),
      maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.exit.reason, 'review_unverified');
  assert.equal(w1.remainingRuns, 5);

  firstPass = false;
  revCalls.length = 0;
  await h.resume({
    requestId: 'req-unverified-single-2',
    caseId: w1.id,
    expectedRevision: w1.revision,
    targetMembers: ['r1'],
  });
  await h.assertIdle();

  assert.deepEqual(revCalls, ['r1'], '定向复审只允许派出 r1，不得连带派出 r2');
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  assert.equal(w2.remainingRuns, 4, '定向单席复审只扣除 1 份预算');
  const latestSolicit = w2.posts.filter((p) => p.kind === 'solicit' && p.payload?.phase === 'review').at(-1);
  assert.deepEqual(latestSolicit.toMembers, ['r1']);
  assert.equal(w2.exit.reason, 'review_approved');
});
