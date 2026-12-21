// Batch 3 盲审阻塞收口回归测试：覆盖 P1/P2 全部 10 项边界守卫与端到端状态机契约。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { createPeerAskCoordinator } from '../../../src/sidecar/peer.mjs';
import { isValidSignalFile } from '../../../src/sidecar/signals.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };
const RL_MEMBERS = [
  { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
  { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
];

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

async function assertDoneSignal(h, caseId, segment) {
  await h.signals.flush(1000);
  const waitId = `${caseId}.s${segment}`;
  const sigPath = path.join(h.signalsDir, `${waitId}.done`);
  assert.equal(await isValidSignalFile(sigPath, waitId, h.signalsDir), true, `缺失合法信号文件 ${waitId}.done`);
}

function makeFrozenWtManager(runsDir, stateMap) {
  return {
    async prepareWorktree({ projectRoot, runId }) {
      const wtPath = path.join(projectRoot, `.fake-wt-${runId}`);
      fs.mkdirSync(wtPath, { recursive: true });
      return { worktreePath: wtPath, worktreeCwd: wtPath, cwdRel: '', repoKey: 'repo:edge', baseline: { commitRef: 'base000' }, worktreeLifecycle: {} };
    },
    async attachExistingWorktree({ worktreePath }) {
      return { attached: true, kind: 'worktree', worktreeCwd: worktreePath, repoKey: 'repo:edge' };
    },
    async inspectChanges() {
      const cur = stateMap.current;
      return { changed: cur.changed ?? [], added: cur.added ?? [], deleted: cur.deleted ?? [], outOfScope: [], rawDiff: cur.diff ?? '' };
    },
    async freezeArtifacts({ runId, changes, reportText }) {
      const dir = path.join(runsDir, runId);
      fs.mkdirSync(dir, { recursive: true });
      const cur = stateMap.current;
      const diffPath = path.join(dir, 'diff.patch');
      const filesPath = path.join(dir, 'files.json');
      const reportPath = path.join(dir, 'report.md');
      fs.writeFileSync(diffPath, cur.diff ?? '', 'utf8');
      fs.writeFileSync(filesPath, JSON.stringify({
        changed: changes.changed ?? [],
        added: changes.added ?? [],
        deleted: changes.deleted ?? [],
        addedFiles: [],
        diffTruncated: cur.diffTruncated === true,
      }), 'utf8');
      fs.writeFileSync(reportPath, reportText || '', 'utf8');
      if (cur.deleteAfterFreeze?.includes('diff')) fs.unlinkSync(diffPath);
      return { diffPath, filesPath, reportPath, addedFiles: [] };
    },
  };
}

test('1. 未释放 unknown 评审阻断所有 resume（含显式 review/rework），release 后方可重审收敛', async (t) => {
  const proj = withTempDir(t, 'ovsr-edge-unk-');
  let revCalls = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        revCalls += 1;
        finish(revCalls === 1
          ? { status: 'unknown', reason: 'process_still_alive' }
          : { status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const started = await h.startCase({
    input: { action: 'start', requestId: 'req-edge-unk', template: 'review_loop', brief: 'unknown 占位阻断重派', projectPath: proj, maxRuns: 4, members: RL_MEMBERS },
  });
  await h.assertIdle();
  const cWait = h.store.getCase(started.receipt.caseId);
  assert.equal(cWait.exit.reason, 'review_incomplete');
  assert.equal(cWait.unresolvedRunIds.length, 1);

  for (const [idx, extra] of [{}, { next: 'review' }, { next: 'rework' }].entries()) {
    await rejectsContractError(
      () => h.resume({ requestId: `req-edge-unk-blk-${idx}`, caseId: cWait.id, expectedRevision: cWait.revision, ...extra }),
      ERROR_CODES.STALE_CONTROL,
      'unresolved_runs',
    );
  }
  assert.equal(h.store.getCase(cWait.id).segment, cWait.segment);
  assert.equal(h.store.getCase(cWait.id).revision, cWait.revision);

  const rel = await h.controlCase({
    input: { action: 'release', requestId: 'req-edge-unk-rel', caseId: cWait.id, expectedRevision: cWait.revision, runId: cWait.unresolvedRunIds[0], confirmedStopped: true },
  });
  await h.resume({ requestId: 'req-edge-unk-go', caseId: cWait.id, expectedRevision: rel.receipt.revision });
  await h.assertIdle();
  assert.equal(h.store.getCase(cWait.id).exit.reason, 'review_approved');
});

test('2. 未齐卷 review_incomplete 控制层拒收 rework 且 no_gather_broadcast 不可重试返工', async (t) => {
  const proj = withTempDir(t, 'ovsr-edge-nogather-');
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        finish(spec.input?.phase === 'implement' ? { status: 'completed', reportText: 'v1' } : { status: 'failed', reason: 'crash' });
      },
    })],
  });
  const started = await h.startCase({
    input: { action: 'start', requestId: 'req-edge-ng', template: 'review_loop', brief: '未齐卷禁返工', projectPath: proj, maxRuns: 5, maxReworks: 1, members: RL_MEMBERS },
  });
  await h.assertIdle();
  const cWait = h.store.getCase(started.receipt.caseId);
  assert.equal(cWait.exit.reason, 'review_incomplete');

  await rejectsContractError(
    () => h.resume({ requestId: 'req-edge-ng-rw', caseId: cWait.id, expectedRevision: cWait.revision, next: 'rework' }),
    ERROR_CODES.STALE_CONTROL,
    'no_gather_broadcast',
  );
  const afterReject = h.store.getCase(cWait.id);
  assert.equal(afterReject.segment, cWait.segment);
  assert.equal(afterReject.revision, cWait.revision);
  assert.equal(afterReject.runs.filter((r) => r.input?.phase === 'rework').length, 0);

  // 即使历史库已有 fault/no_gather_broadcast，省略 next 仍拒收且不启动无广播返工
  const storeH = createStoreHarness(t);
  const legacyNg = storeH.store.startCase({
    input: { action: 'start', requestId: 'req-edge-ng-legacy', template: 'review_loop', brief: 'legacy no_gather_broadcast', projectPath: proj, maxRuns: 4, members: RL_MEMBERS },
    initialRuns: [],
  });
  storeH.store.transitionCaseWaiting({
    caseId: legacyNg.receipt.caseId,
    expectedSegment: 1,
    reason: 'no_gather_broadcast',
    exitFact: { class: 'fault', reason: 'no_gather_broadcast', anchor: { stage: 'rework' } },
  });
  const ngWait = storeH.store.getCase(legacyNg.receipt.caseId);
  await rejectsContractError(
    () => storeH.store.controlCase({
      input: { action: 'resume', requestId: 'req-edge-ng-leg-res', caseId: ngWait.id, expectedRevision: ngWait.revision },
    }),
    ERROR_CODES.STALE_CONTROL,
    'no_gather_broadcast',
  );
  assert.equal(storeH.store.getCase(ngWait.id).segment, ngWait.segment);
});

test('3 & 10. 评审阶段恢复精准重建盲审（不重派 I1/非盲审 continue）且预留失败发射新段 .done', async (t) => {
  const projA = withTempDir(t, 'ovsr-edge-rev-preset-');
  const base = buildEffectiveWorkerRegistry(
    parseWorkersConfig({ schemaVersion: 2, revision: 1, presets: [{ id: 'custom-rev', adapter: 'agy-acp', label: '可热删评审' }] }),
    { source: 'file' },
  );
  const mutableWorkers = { revision: base.revision, source: 'test', workers: [...base.workers], byId: { ...base.byId }, warnings: [] };
  const hA = createEngineHarness(t, {
    workersState: mutableWorkers,
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') {
          delete mutableWorkers.byId['custom-rev'];
          mutableWorkers.workers = mutableWorkers.workers.filter((w) => w.id !== 'custom-rev');
          return finish({ status: 'completed', reportText: 'v1' });
        }
        assert.equal(spec.input?.phase, 'review');
        assert.equal(spec.input?.turnContext?.stage, 'review');
        finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-edge-3a',
      template: 'review_loop',
      brief: '评审预设缺失恢复',
      projectPath: projA,
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'custom-rev', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const cS1 = hA.store.getCase(sA.receipt.caseId);
  assert.equal(cS1.exit.reason, 'worker_preset_missing');
  assert.equal(cS1.exit.anchor.stage, 'review');
  const v1Id = cS1.currentV;

  // 预设仍缺失时恢复 -> s2 waiting 且必须发射 .s2 .done 信号
  await hA.resume({ requestId: 'req-edge-3a-s2', caseId: cS1.id, expectedRevision: cS1.revision });
  await hA.assertIdle();
  const cS2 = hA.store.getCase(cS1.id);
  assert.equal(cS2.segment, 2);
  assert.equal(cS2.exit.reason, 'worker_preset_missing');
  await assertDoneSignal(hA, cS2.id, 2);

  // 恢复预设并省略 next -> 直接对 V1 发起盲审（绝不重派 I1）
  mutableWorkers.byId['custom-rev'] = base.byId['custom-rev'];
  mutableWorkers.workers = [...base.workers];
  await hA.resume({ requestId: 'req-edge-3a-s3', caseId: cS2.id, expectedRevision: cS2.revision });
  await hA.assertIdle();
  const cS3 = hA.store.getCase(cS1.id);
  assert.equal(cS3.exit.reason, 'review_approved');
  assert.equal(cS3.runs.filter((r) => r.input?.phase === 'implement').length, 1);
  assert.equal(cS3.runs.filter((r) => r.input?.phase === 'review').length, 1);
  assert.equal(cS3.currentV, v1Id);

  // 3B：1v2 I1 后预算不足，补 2 次并省略 next -> 正规盲审（非 continue）直接收敛
  const projB = withTempDir(t, 'ovsr-edge-rev-bud-');
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        assert.equal(spec.input?.phase, 'review');
        finish({ status: 'completed', reportText: `批${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-edge-3b',
      template: 'review_loop',
      brief: '1v2 补额度直接盲审',
      projectPath: projB,
      maxRuns: 1,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
        { id: 'r2', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const cBWait = hB.store.getCase(sB.receipt.caseId);
  assert.equal(cBWait.exit.reason, 'budget_exhausted');
  assert.equal(cBWait.exit.anchor.stage, 'review');

  await hB.resume({ requestId: 'req-edge-3b-go', caseId: cBWait.id, expectedRevision: cBWait.revision, extraRuns: 2 });
  await hB.assertIdle();
  const cBEnd = hB.store.getCase(cBWait.id);
  assert.equal(cBEnd.exit.reason, 'review_approved');
  assert.equal(cBEnd.remainingRuns, 0);
  const revRuns = cBEnd.runs.filter((r) => r.input?.phase === 'review');
  assert.equal(revRuns.length, 2);
  for (const rr of revRuns) {
    assert.equal(cBEnd.posts.find((p) => p.id === rr.triggerPostId).payload.independentReview, true);
  }
});

test('4. 只读成员禁受交棒产交付，end_turn/inline ask_reply 含 turnContext 且失败恢复不升格顾问', async (t) => {
  // 4A：author -> reviewer(read) 交棒拒收 handover_target_not_writable
  const projA = withTempDir(t, 'ovsr-edge-ho-ro-');
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        finish({ status: 'completed', reportText: `交棒只读${actionBlock({ action: 'handover', to: 'r1', nextStep: '请接棒' })}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-edge-4a',
      template: 'review_loop',
      brief: '禁交棒只读评审',
      projectPath: projA,
      maxRuns: 5,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canHandover: ['r1'] },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const cA = hA.store.getCase(sA.receipt.caseId);
  assert.equal(cA.exit.reason, 'handover_target_not_writable');
  assert.equal(cA.runs.some((r) => r.memberId === 'r1'), false);

  // 4B：end_turn ask_reply 含 turnContext(via='ask_reply')，顾问答疑失败恢复回退 author
  const projB = withTempDir(t, 'ovsr-edge-adv-fail-');
  let advTurnCtx = null;
  let authorCalls = 0;
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'adv') {
          advTurnCtx = spec.input?.turnContext ?? null;
          return finish({ status: 'failed', reason: 'advisor_crash' });
        }
        if (spec.memberId === 'author') {
          authorCalls += 1;
          return finish({
            status: 'completed',
            reportText: authorCalls === 1 ? `问顾问${actionBlock({ action: 'ask_peer', to: ['adv'], question: '边界?' })}` : '作者独立完成 v1',
          });
        }
        finish({ status: 'completed', reportText: `批准${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-edge-4b',
      template: 'review_loop',
      brief: '顾问失败恢复守权',
      projectPath: projB,
      maxRuns: 6,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const cBWait = hB.store.getCase(sB.receipt.caseId);
  assert.equal(cBWait.exit.reason, 'peer_ask_incomplete');
  assert.deepEqual(advTurnCtx, { stage: 'implement', via: 'ask_reply', originRunId: cBWait.runs[0].id, cycle: 0, round: 1 });

  await hB.resume({ requestId: 'req-edge-4b-go', caseId: cBWait.id, expectedRevision: cBWait.revision });
  await hB.assertIdle();
  const cBEnd = hB.store.getCase(cBWait.id);
  assert.equal(cBEnd.exit.reason, 'review_approved');
  assert.equal(cBEnd.runs.filter((r) => r.memberId === 'adv' && r.input?.phase === 'implement').length, 0);
  assert.equal(cBEnd.posts.find((p) => p.id === cBEnd.currentV).fromMember, 'author');

  // 4C：inline ask_peer 的 ask_reply 同样写入规范化 turnContext(via='ask_reply')
  const inlineStore = createStoreHarness(t, { instanceId: 'inst-in', autoRecover: false });
  const startedIn = inlineStore.store.startCase({
    input: {
      action: 'start',
      requestId: 'req-edge-4c',
      template: 'review_loop',
      peerMode: 'inline',
      brief: 'inline turnContext',
      projectPath: withTempDir(t, 'ovsr-edge-inline-tc-'),
      maxRuns: 4,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'r1', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
    initialRuns: [{
      memberId: 'author',
      purpose: 'implement',
      access: 'write',
      adapter: 'agy-acp',
      input: { phase: 'implement', turnContext: { stage: 'implement', cycle: 0, round: 1 } },
    }],
  });
  const parentRunIn = startedIn.runs[0];
  let childTurnCtxIn = null;
  const peerCoord = createPeerAskCoordinator({
    store: inlineStore.store,
    dispatcher: {
      getWorkerPreset: () => ({ id: 'worker', adapter: 'agy-acp', inlinePeer: true }),
      checkDriverForMember: async () => ({ driverId: 'agy-acp', effective: { stop: 'process', inlinePeer: true } }),
      buildSnapshotForMember: (m, adapter) => ({
        snapshotVersion: 1, workerId: m.workerId, label: m.alias || m.workerId, registryRevision: 0, adapter, role: 'acp', model: 'gemini-helium', thoughtLevel: 'high',
      }),
    },
    getInstanceId: () => 'inst-in',
    launchPeerRun: (item) => {
      childTurnCtxIn = item.run.input?.turnContext ?? null;
      const done = inlineStore.store.settleRun({
        runId: item.run.id,
        instanceId: 'inst-in',
        status: 'completed',
        replyPost: { fromMember: item.member.id, refPostId: item.triggerPost.id, payload: { text: 'ok' } },
      });
      peerCoord.notifyPeerChildSettled(item.run.id, done.run, done.post);
    },
    stopPeerRun: async () => {},
  });
  const inlineRes = await peerCoord.handlePeerAsk({
    instanceId: 'inst-in', runId: parentRunIn.id, peerToken: peerCoord.issueToken(parentRunIn.id), to: 'adv', question: '边界核实?',
  });
  assert.equal(inlineRes.ok, true, JSON.stringify(inlineRes));
  assert.deepEqual(childTurnCtxIn, { stage: 'implement', via: 'ask_reply', originRunId: parentRunIn.id, cycle: 0, round: 1 });
});

test('5. single -> ask_human -> resume -> complete 正常结案不因 reply acceptVersion 回滚挂起', async (t) => {
  const proj = withTempDir(t, 'ovsr-edge-single-ask-');
  let call = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        call += 1;
        finish({ status: 'completed', reportText: call === 1 ? `请问${actionBlock({ action: 'ask_human', question: '继续吗?' })}` : `已完成${actionBlock({ action: 'complete' })}` });
      },
    })],
  });
  const started = await h.startCase({
    input: { action: 'start', requestId: 'req-edge-5', template: 'single', brief: 'single 人工回灌结案', projectPath: proj, maxRuns: 3, members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }] },
  });
  await h.assertIdle();
  const cWait = h.store.getCase(started.receipt.caseId);
  assert.equal(cWait.exit.reason, 'ask_human');

  await h.resume({ requestId: 'req-edge-5-go', caseId: cWait.id, expectedRevision: cWait.revision, message: '确认继续' });
  await h.assertIdle();
  const cEnd = h.store.getCase(cWait.id);
  assert.equal(cEnd.state, 'closed');
  assert.equal(cEnd.exit.reason, 'single_completed');
  assert.equal(cEnd.currentV, null);
  assert.equal(cEnd.runs.every((r) => r.status === 'completed'), true);
  await assertDoneSignal(h, cEnd.id, 2);
});

test('6. 冻结比较截断/缺失前版产物禁隐式放行，且 >100 帖仍可定位 prevDelivery 阻断零变更', async (t) => {
  const runWtCase = async (name, { setup, expectReason, expectBasisKind }) => {
    const storeH = createStoreHarness(t);
    const state = { current: { changed: ['a.mjs'], diff: 'v1' } };
    const h = createEngineHarness(t, {
      storeHarness: storeH,
      contextBuilder: CASE_CONTEXT_BUILDER,
      worktreeManager: makeFrozenWtManager(storeH.runsDir, state),
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish(setup(spec, state, storeH.store));
        },
      })],
    });
    const started = await h.startCase({
      input: { action: 'start', requestId: `req-edge-6-${name}`, template: 'review_loop', workspace: { mode: 'worktree' }, brief: name, projectPath: withTempDir(t, `ovsr-edge-6-${name}-`), maxRuns: 4, maxReworks: 1, members: RL_MEMBERS },
    });
    await h.assertIdle();
    const c = h.store.getCase(started.receipt.caseId);
    assert.equal(c.exit.reason, expectReason, name);
    assert.equal(c.runs.filter((r) => r.input?.phase === 'review').length, 1, name);
    if (expectBasisKind) {
      const deliveries = h.store.posts.listPostsByCaseAndKind(started.receipt.caseId, 'delivery', { viewer: 'internal_gather' });
      assert.equal(deliveries[1].payload.reviewBasis.kind, expectBasisKind, name);
    }
  };

  await runWtCase('diff-truncated', {
    expectReason: 'review_unverified',
    expectBasisKind: 'unavailable',
    setup: (spec, state) => {
      state.current = { changed: ['a.mjs'], diff: 'v1', diffTruncated: true };
      if (spec.input?.phase === 'review') return { status: 'completed', reportText: `改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` };
      return { status: 'completed', reportText: spec.input?.phase === 'implement' ? 'v1' : '漏写 outcome 且 diff 截断' };
    },
  });

  await runWtCase('prev-diff-missing', {
    expectReason: 'review_unverified',
    expectBasisKind: 'unavailable',
    setup: (spec, state) => {
      if (spec.input?.phase === 'implement') {
        state.current = { changed: ['a.mjs'], diff: 'v1', deleteAfterFreeze: ['diff'] };
        return { status: 'completed', reportText: 'v1' };
      }
      if (spec.input?.phase === 'review') return { status: 'completed', reportText: `改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` };
      state.current = { changed: ['a.mjs'], diff: 'v1' };
      return { status: 'completed', reportText: '未附尾块且前版 diff 缺失' };
    },
  });

  let fillerDone = false;
  await runWtCase('over-100-posts', {
    expectReason: 'rework_no_change',
    expectBasisKind: 'frozen',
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
});

test('7. 自动恢复返工守住配对预算 1 + reviewers.length（不足停 budget_exhausted，补足自动闭环）', async (t) => {
  const proj = withTempDir(t, 'ovsr-edge-pair-');
  let rev = 0;
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'implement') return finish({ status: 'completed', reportText: 'v1' });
        if (spec.input?.phase === 'rework') return finish({ status: 'completed', reportText: `已改${actionBlock({ action: 'complete', outcome: 'changed' })}` });
        rev += 1;
        finish({ status: 'completed', reportText: rev === 1 ? `请改${actionBlock({ action: 'complete', outcome: 'changes_requested' })}` : `通过${actionBlock({ action: 'complete', outcome: 'approve' })}` });
      },
    })],
  });
  const started = await h.startCase({
    input: { action: 'start', requestId: 'req-edge-7', template: 'review_loop', brief: '配对预算恢复守恒', projectPath: proj, maxRuns: 2, maxReworks: 1, members: RL_MEMBERS },
  });
  await h.assertIdle();
  const c1 = h.store.getCase(started.receipt.caseId);
  assert.equal(c1.exit.reason, 'budget_exhausted');
  assert.equal(c1.remainingRuns, 0);

  await h.resume({ requestId: 'req-edge-7-add1', caseId: c1.id, expectedRevision: c1.revision, extraRuns: 1 });
  await h.assertIdle();
  const c2 = h.store.getCase(c1.id);
  assert.equal(c2.state, 'waiting');
  assert.equal(c2.exit.reason, 'budget_exhausted');
  assert.equal(c2.exit.anchor.stage, 'review');
  assert.equal(c2.remainingRuns, 1);
  assert.equal(c2.runs.filter((r) => r.input?.phase === 'rework').length, 0);
  await assertDoneSignal(h, c2.id, 2);

  await h.resume({ requestId: 'req-edge-7-add2', caseId: c2.id, expectedRevision: c2.revision, extraRuns: 1 });
  await h.assertIdle();
  const c3 = h.store.getCase(c1.id);
  assert.equal(c3.exit.reason, 'review_approved');
  assert.equal(c3.runs.filter((r) => r.input?.phase === 'rework').length, 1);
  assert.equal(c3.runs.filter((r) => r.input?.phase === 'review').length, 2);
});

test('8. consult 盲写提示不含评审 outcome，非盲审多席齐卷后再按 actionError > ask_human 仲裁', async (t) => {
  const runConsult = async (name, { blind, replies }) => {
    const prompts = {};
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          prompts[spec.memberId] = spec.rawPrompt;
          finish(replies[spec.memberId]);
        },
      })],
    });
    const res = await h.startCase({
      input: {
        action: 'start',
        requestId: `req-edge-8-${name}`,
        template: 'consult',
        independentReview: blind,
        brief: `consult-${name}`,
        projectPath: withTempDir(t, `ovsr-edge-cons-${name}-`),
        members: [
          { id: 'e1', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 'e2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
    });
    await h.assertIdle();
    return { c: h.store.getCase(res.receipt.caseId), prompts };
  };

  const blindRes = await runConsult('blind-prompt', {
    blind: true,
    replies: { e1: { status: 'completed', reportText: '独立意见 1' }, e2: { status: 'completed', reportText: '独立意见 2' } },
  });
  assert.equal(blindRes.prompts.e1.includes('"outcome":"approve"'), false);
  assert.equal(blindRes.prompts.e1.includes('changes_requested'), false);
  assert.equal(blindRes.c.exit.reason, 'consult_gathered');

  const askRes = await runConsult('nonblind-ask', {
    blind: false,
    replies: {
      e1: { status: 'completed', reportText: `问1${actionBlock({ action: 'ask_human', question: 'Q1?' })}` },
      e2: { status: 'completed', reportText: `问2${actionBlock({ action: 'ask_human', question: 'Q2?' })}` },
    },
  });
  assert.equal(askRes.c.posts.filter((p) => p.kind === 'broadcast').length, 1);
  assert.equal(askRes.c.exit.reason, 'ask_human');
  assert.deepEqual([...askRes.c.exit.anchor.askerMemberIds].sort(), ['e1', 'e2']);
  assert.equal(askRes.c.exit.anchor.questionPostIds.length, 2);

  const errRes = await runConsult('nonblind-err', {
    blind: false,
    replies: {
      e1: { status: 'completed', reportText: `问1${actionBlock({ action: 'ask_human', question: 'Q1?' })}` },
      e2: { status: 'completed', reportText: 'bad\n\n```ovsr-action\n{bad\n```' },
    },
  });
  assert.equal(errRes.c.posts.filter((p) => p.kind === 'broadcast').length, 1);
  assert.equal(errRes.c.exit.reason, 'invalid_action');
});

test('9. salon 公开轮恢复续接原轮次下一席，且顺序 maxRounds=1 须让全席发言后收敛', async (t) => {
  const turnSeq = [];
  const hA = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.input?.phase === 'salon_turn') turnSeq.push(`${spec.memberId}@r${spec.input?.turnContext?.round}`);
        finish({ status: 'completed', reportText: `发言 ${spec.memberId}` });
      },
    })],
  });
  const sA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-edge-9a',
      template: 'salon',
      startMode: 'blind_parallel',
      maxRounds: 3,
      maxRuns: 5,
      brief: 'r3s1 耗尽预算续 s2@r3',
      projectPath: withTempDir(t, 'ovsr-edge-sal-r3-'),
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hA.assertIdle();
  const cAWait = hA.store.getCase(sA.receipt.caseId);
  assert.equal(cAWait.exit.reason, 'budget_exhausted');
  assert.deepEqual(turnSeq, ['s1@r2', 's2@r2', 's1@r3']);
  assert.equal(cAWait.posts.filter((p) => p.kind === 'broadcast').length, 1);

  await hA.resume({ requestId: 'req-edge-9a-go', caseId: cAWait.id, expectedRevision: cAWait.revision, extraRuns: 1 });
  await hA.assertIdle();
  const cAEnd = hA.store.getCase(cAWait.id);
  assert.deepEqual(turnSeq, ['s1@r2', 's2@r2', 's1@r3', 's2@r3']);
  assert.equal(cAEnd.posts.filter((p) => p.kind === 'broadcast').length, 1);
  assert.equal(cAEnd.exit.reason, 'max_rounds_reached');

  const seqTurns = [];
  const hB = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      onStart: async (spec, ctx, { finish }) => {
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        seqTurns.push(`${spec.memberId}@r${spec.input?.turnContext?.round}`);
        finish({ status: 'completed', reportText: `顺序发言 ${spec.memberId}` });
      },
    })],
  });
  const sB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-edge-9b',
      template: 'salon',
      startMode: 'sequential',
      maxRounds: 1,
      maxRuns: 1,
      brief: '顺序 maxRounds=1 不跳席',
      projectPath: withTempDir(t, 'ovsr-edge-sal-seq1-'),
      members: [
        { id: 's1', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 's2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  await hB.assertIdle();
  const cBWait = hB.store.getCase(sB.receipt.caseId);
  assert.equal(cBWait.exit.reason, 'budget_exhausted');
  assert.deepEqual(seqTurns, ['s1@r1']);

  await hB.resume({ requestId: 'req-edge-9b-go', caseId: cBWait.id, expectedRevision: cBWait.revision, extraRuns: 1 });
  await hB.assertIdle();
  assert.deepEqual(seqTurns, ['s1@r1', 's2@r1']);
  assert.equal(hB.store.getCase(cBWait.id).exit.reason, 'max_rounds_reached');
});
