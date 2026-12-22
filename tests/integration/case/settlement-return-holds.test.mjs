// 结算异常兜底（P1-2）与返航 returnHold 恢复原子性/重试/异常传播（P1-3）集成测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { prepareCaseContext, wrapSourceContextSections } from '../../../src/adapters/source-context.mjs';
import { ContractError, ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

const CASE_CONTEXT_BUILDER = { prepareCaseContext, wrapSourceContextSections };

test('P1-2 settleTask 异常写脱敏日志、落 unknown、收口段级 waiting 并补发信号；异实例 STALE_CONTROL 严禁覆写或发信号', async (t) => {
  // A1) 主异常与兜底异常均须通过 redactSensitiveText 脱敏（stderr 与 activityText 均不得泄漏凭据原文）
  const projA = withTempDir(t, 'ovsr-grd-settle-err-');
  const storeA = createStoreHarness(t, { instanceId: 'inst-se-1' });
  const origCommitA = storeA.store.commitRunSettlementAndAdvance.bind(storeA.store);
  let threwA = false;
  storeA.store.commitRunSettlementAndAdvance = (...args) => {
    if (!threwA) {
      threwA = true;
      throw new Error('simulated_boom\nBearer secret-settle-token-999 line2');
    }
    return origCommitA(...args);
  };
  const origSettleA = storeA.store.settleRun.bind(storeA.store);
  let fbThrewA = false;
  storeA.store.settleRun = (...args) => {
    if (threwA && !fbThrewA) {
      fbThrewA = true;
      const res = origSettleA(...args);
      storeA.store.transitionCaseWaiting = () => {
        throw new Error('Bearer secret-fallback-token-888');
      };
      return res;
    }
    return origSettleA(...args);
  };
  const stderrChunksA = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    stderrChunksA.push(String(chunk));
    return origStderrWrite(chunk, ...rest);
  };
  t.after(() => {
    process.stderr.write = origStderrWrite;
  });

  const hA = createEngineHarness(t, {
    storeHarness: storeA,
    instanceId: 'inst-se-1',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'done' });
        },
      }),
    ],
  });
  const startedA = await hA.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-5a',
      template: 'single',
      brief: 'settleTask 兜底落 unknown',
      projectPath: projA,
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
  });
  await hA.assertIdle();
  await hA.signals.flush(2_000);

  const runA = storeA.store.getRun(startedA.receipt.runId, { viewer: 'internal_gather' });
  assert.equal(runA.status, 'unknown');
  assert.equal(runA.reason, 'settlement_error');
  assert.equal(runA.activityText.includes('secret-settle-token-999'), false, 'activityText 必须脱敏');
  assert.ok(runA.activityText.includes('Bearer [REDACTED]'));
  const donePathA = path.join(hA.signalsDir, `${runA.id}.done`);
  assert.equal(fs.existsSync(donePathA), true, '必须补发 Run .done 信号');
  assert.equal(JSON.parse(fs.readFileSync(donePathA, 'utf8')).status, 'unknown');
  const logTextA = stderrChunksA.join('');
  assert.ok(logTextA.includes('stage=settle') && logTextA.includes(runA.id) && logTextA.includes('simulated_boom'));
  assert.equal(logTextA.includes('secret-settle-token-999'), false, '主异常日志必须脱敏');
  assert.equal(logTextA.includes('secret-fallback-token-888'), false, '兜底异常日志必须脱敏');
  assert.ok(logTextA.includes('stage=settle_fallback') && logTextA.includes('Bearer [REDACTED]'));

  // A2) 兜底正常路径：单成员结算抛错后 Run 落 unknown，同段须收口 waiting 并补发段级 .done
  const storeA2 = createStoreHarness(t, { instanceId: 'inst-se-1b' });
  const origCommitA2 = storeA2.store.commitRunSettlementAndAdvance.bind(storeA2.store);
  let threwA2 = false;
  storeA2.store.commitRunSettlementAndAdvance = (...args) => {
    if (!threwA2) {
      threwA2 = true;
      throw new Error('simulated_seg_boom');
    }
    return origCommitA2(...args);
  };
  const hA2 = createEngineHarness(t, {
    storeHarness: storeA2,
    instanceId: 'inst-se-1b',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'done' });
        },
      }),
    ],
  });
  const startedA2 = await hA2.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-5a2',
      template: 'single',
      brief: 'settleTask 收口段级 waiting',
      projectPath: withTempDir(t, 'ovsr-grd-settle-seg-'),
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
  });
  await hA2.assertIdle();
  await hA2.signals.flush(2_000);
  const caseA2 = storeA2.store.getCase(startedA2.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(caseA2.state, 'waiting', '结算异常后单成员委托不得停留在 running');
  assert.equal(caseA2.exit.reason, 'settlement_error');
  const segDoneA2 = path.join(hA2.signalsDir, `${caseA2.id}.s${caseA2.segment}.done`);
  assert.equal(fs.existsSync(segDoneA2), true, '必须补发段级 .done 信号');
  assert.equal(JSON.parse(fs.readFileSync(segDoneA2, 'utf8')).status, 'awaiting_human');

  // B) 异实例 STALE_CONTROL：记录日志，但不篡改新实例拥有的 Run 且不发伪信号
  const projB = withTempDir(t, 'ovsr-grd-settle-stale-');
  const storeB = createStoreHarness(t, { instanceId: 'inst-se-2' });
  const stderrChunksB = [];
  process.stderr.write = (chunk, ...rest) => {
    stderrChunksB.push(String(chunk));
    return origStderrWrite(chunk, ...rest);
  };
  let staleThrownB = false;
  storeB.store.commitRunSettlementAndAdvance = (args) => {
    if (!staleThrownB) {
      staleThrownB = true;
      const auxDb = new DatabaseSync(storeB.dbPath);
      try {
        auxDb.prepare('UPDATE runs SET instance_id = ? WHERE id = ?').run('inst-newer-owner', args.runId);
      } finally {
        auxDb.close();
      }
      throw new ContractError(ERROR_CODES.STALE_CONTROL, 'owner changed');
    }
    throw new Error('unexpected');
  };
  const hB = createEngineHarness(t, {
    storeHarness: storeB,
    instanceId: 'inst-se-2',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'done' });
        },
      }),
    ],
  });
  const startedB = await hB.startCase({
    input: {
      action: 'start',
      requestId: 'req-grd-5b',
      template: 'single',
      brief: '异实例 STALE_CONTROL 不覆写',
      projectPath: projB,
      members: [{ id: 'm1', profile: 'worker', purpose: 'implement', access: 'write' }],
    },
  });
  await hB.assertIdle();
  await hB.signals.flush(2_000);

  const runB = storeB.store.getRun(startedB.receipt.runId, { viewer: 'internal_gather' });
  assert.equal(runB.status, 'starting');
  assert.equal(runB.instanceId, 'inst-newer-owner');
  assert.equal(fs.existsSync(path.join(hB.signalsDir, `${runB.id}.done`)), false);
  assert.ok(stderrChunksB.join('').includes('stage=settle') && stderrChunksB.join('').includes(runB.id));
});

test('P1-3 returnHold 恢复单事务回滚保 hold、多 hold 不静默退费、message 透传、临时预设缺失保留重试与非业务异常传播', async (t) => {
  const seedAskWithHold = (store, { requestId, projectPath, extraAsk = false, askerProfile = 'worker' }) => {
    const started = store.startCase({
      input: {
        action: 'start',
        requestId,
        template: 'consult',
        brief: 'returnHold 原子性回归',
        projectPath,
        maxRuns: 8,
        members: [
          { id: 'c1', profile: askerProfile, purpose: 'research', access: 'read', canAsk: ['c2'] },
          { id: 'c2', profile: 'worker', purpose: 'research', access: 'read' },
        ],
      },
      project: { projectId: requestId, root: projectPath },
      initialRuns: [],
    });
    const caseId = started.receipt.caseId;
    const makeReadyAsk = (qText) => {
      const rsv = store.reserveRuns({
        caseId,
        segment: 1,
        triggerPost: {
          kind: 'ask',
          fromMember: 'c1',
          toMembers: ['c2'],
          payload: {
            question: qText,
            returnAccess: 'read',
            returnPurpose: 'research',
            returnPhase: 'consult',
            turnContext: { stage: 'consult' },
          },
        },
        runs: [{ memberId: 'c2', purpose: 'research', access: 'read', input: { phase: 'ask_reply' } }],
        returnHoldCount: 1,
      });
      const askPost = rsv.triggerPost;
      store.settleRun({
        runId: rsv.runs[0].id,
        status: 'completed',
        replyPost: { fromMember: 'c2', refPostId: askPost.id, payload: { text: `答复：${qText}` } },
      });
      return askPost;
    };
    const ask1 = makeReadyAsk('问题一');
    const ask2 = extraAsk ? makeReadyAsk('问题二') : null;
    const waitRes = store.transitionCaseWaiting({ caseId, expectedSegment: 1, reason: 'paused' });
    return { caseId, ask1, ask2, waiting: waitRes.case };
  };

  // A) 预留遇可恢复业务错误：整事务回滚、无孤儿广播、不退 hold、落 waiting
  const storeA = createStoreHarness(t, { instanceId: 'inst-rh-a' });
  const seededA = seedAskWithHold(storeA.store, {
    requestId: 'req-grd-6a',
    projectPath: withTempDir(t, 'ovsr-grd-rh-a-'),
  });
  const origAtomic = storeA.store.publishBroadcastAndReserve.bind(storeA.store);
  storeA.store.publishBroadcastAndReserve = (args) =>
    origAtomic({
      ...args,
      reserve: {
        ...args.reserve,
        runs: args.reserve.runs.map((spec) => ({ ...spec, memberId: 'missing-member' })),
      },
    });
  const hA = createEngineHarness(t, {
    storeHarness: storeA,
    instanceId: 'inst-rh-a',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({ id: 'agy-acp' })],
  });
  await hA.resume({
    requestId: 'req-grd-6a-res',
    caseId: seededA.caseId,
    expectedRevision: seededA.waiting.revision,
    next: 'continue',
  });
  await hA.assertIdle();
  const afterA = storeA.store.getCase(seededA.caseId, { viewer: 'internal_gather' });
  assert.equal(afterA.state, 'waiting');
  assert.equal(afterA.posts.filter((p) => p.kind === 'broadcast').length, 0, '单事务失败不得残留孤儿广播');
  assert.equal(afterA.returnHolds[String(seededA.ask1.id)], 1, '预留失败不得退回 returnHold');

  // B) ≥2 条已答齐 hold + resumeInput.message 透传：启动第 1 条且保留第 2 条 hold，且 message 透传至 ask_return
  const capturedAskReturn = [];
  const storeB = createStoreHarness(t, { instanceId: 'inst-rh-b' });
  const seededB = seedAskWithHold(storeB.store, {
    requestId: 'req-grd-6b',
    projectPath: withTempDir(t, 'ovsr-grd-rh-b-'),
    extraAsk: true,
  });
  const hB = createEngineHarness(t, {
    storeHarness: storeB,
    instanceId: 'inst-rh-b',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.phase === 'ask_return') {
            capturedAskReturn.push({
              askPostId: spec.input.askPostId,
              message: spec.input.message ?? null,
              rawPrompt: spec.rawPrompt,
            });
          }
          finish({ status: 'completed', reportText: '返航完成' });
        },
      }),
    ],
  });
  await hB.resume({
    requestId: 'req-grd-6b-res',
    caseId: seededB.caseId,
    expectedRevision: seededB.waiting.revision,
    next: 'continue',
    message: '请一并核查边缘情况',
  });
  await hB.assertIdle();
  const afterB = storeB.store.getCase(seededB.caseId, { viewer: 'internal_gather' });
  assert.equal(capturedAskReturn.length, 1);
  assert.equal(capturedAskReturn[0].askPostId, seededB.ask1.id);
  assert.equal(capturedAskReturn[0].message, '请一并核查边缘情况');
  assert.ok(capturedAskReturn[0].rawPrompt.includes('请一并核查边缘情况'));
  assert.equal(afterB.returnHolds[String(seededB.ask1.id)] ?? 0, 0, '第 1 条 hold 已被返航消费');
  assert.equal(afterB.returnHolds[String(seededB.ask2.id)], 1, '第 2 条已答齐 hold 不得被静默退费丢弃');

  // C) 临时移除预设 -> worker_preset_missing 保留 hold；恢复预设后重跑可启动 ask_return
  const baseW = buildEffectiveWorkerRegistry(
    parseWorkersConfig({
      schemaVersion: 2,
      revision: 1,
      presets: [{ id: 'custom-asker', adapter: 'agy-acp', label: '临时提问者' }],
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
  const storeC = createStoreHarness(t, { instanceId: 'inst-rh-c' });
  const seededC = seedAskWithHold(storeC.store, {
    requestId: 'req-grd-6c',
    projectPath: withTempDir(t, 'ovsr-grd-rh-c-'),
    askerProfile: 'custom-asker',
  });
  delete mutW.byId['custom-asker'];
  mutW.workers = mutW.workers.filter((w) => w.id !== 'custom-asker');
  const phasesC = [];
  const hC = createEngineHarness(t, {
    storeHarness: storeC,
    instanceId: 'inst-rh-c',
    contextBuilder: CASE_CONTEXT_BUILDER,
    workersState: mutW,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          phasesC.push(spec.input?.phase);
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: 'ok' });
        },
      }),
    ],
  });
  await hC.resume({
    requestId: 'req-grd-6c-r1',
    caseId: seededC.caseId,
    expectedRevision: seededC.waiting.revision,
    next: 'continue',
  });
  await hC.assertIdle();
  const wC1 = storeC.store.getCase(seededC.caseId, { viewer: 'internal_gather' });
  assert.equal(wC1.reason, 'worker_preset_missing');
  assert.equal(wC1.returnHolds[String(seededC.ask1.id)], 1, '临时预设缺失不得退掉返航 hold');

  mutW.byId['custom-asker'] = baseW.byId['custom-asker'];
  mutW.workers = [...baseW.workers];
  await hC.resume({
    requestId: 'req-grd-6c-r2',
    caseId: wC1.id,
    expectedRevision: wC1.revision,
    next: 'continue',
  });
  await hC.assertIdle();
  assert.deepEqual(phasesC, ['ask_return'], '恢复预设后续跑须重新启动原 ask_return 而非普通 continue');
  assert.equal(storeC.store.getCase(seededC.caseId, { viewer: 'internal_gather' }).returnHolds[String(seededC.ask1.id)] ?? 0, 0);

  // D) 非业务普通 Error 必须传播（严禁吞成 return_reserve_failed 正常返回）
  const storeD = createStoreHarness(t, { instanceId: 'inst-rh-d' });
  const seededD = seedAskWithHold(storeD.store, {
    requestId: 'req-grd-6d',
    projectPath: withTempDir(t, 'ovsr-grd-rh-d-'),
  });
  storeD.store.publishBroadcastAndReserve = () => {
    throw new Error('unexpected_db_boom');
  };
  const hD = createEngineHarness(t, {
    storeHarness: storeD,
    instanceId: 'inst-rh-d',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({ id: 'agy-acp' })],
  });
  await assert.rejects(
    () => hD.resume({
      requestId: 'req-grd-6d-res',
      caseId: seededD.caseId,
      expectedRevision: seededD.waiting.revision,
      next: 'continue',
    }),
    /unexpected_db_boom/,
  );
  const afterD = storeD.store.getCase(seededD.caseId, { viewer: 'internal_gather' });
  assert.equal(afterD.state, 'waiting');
  assert.equal(afterD.returnHolds[String(seededD.ask1.id)], 1);

  // E) 驱动暂时不可用（checkDriverForMember 返回 executable_not_found）不得丢失返航 hold；恢复驱动后续跑重发原 ask_return
  let driverAvailableE = false;
  const capturedE = [];
  const storeE = createStoreHarness(t, { instanceId: 'inst-rh-e' });
  const seededE = seedAskWithHold(storeE.store, {
    requestId: 'req-grd-6e',
    projectPath: withTempDir(t, 'ovsr-grd-rh-e-'),
  });
  const remBeforeE = storeE.store.getCase(seededE.caseId, { viewer: 'internal_gather' }).remainingRuns;
  const hE = createEngineHarness(t, {
    storeHarness: storeE,
    instanceId: 'inst-rh-e',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        probe: async () =>
          driverAvailableE
            ? { available: true }
            : { available: false, reason: 'executable_not_found', message: '未找到可执行文件' },
        onStart: async (spec, ctx, { finish }) => {
          capturedE.push({ phase: spec.input?.phase, askPostId: spec.input?.askPostId });
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          finish({ status: 'completed', reportText: '驱动恢复后返航完成' });
        },
      }),
    ],
  });
  await hE.resume({
    requestId: 'req-grd-6e-r1',
    caseId: seededE.caseId,
    expectedRevision: seededE.waiting.revision,
    next: 'continue',
  });
  await hE.assertIdle();
  const wE1 = storeE.store.getCase(seededE.caseId, { viewer: 'internal_gather' });
  assert.equal(wE1.state, 'waiting');
  assert.equal(wE1.reason, 'run_blocked');
  const blockedAskReturn = wE1.runs.find((r) => r.input?.phase === 'ask_return');
  assert.equal(blockedAskReturn?.status, 'blocked');
  assert.equal(blockedAskReturn?.reason, 'executable_not_found');
  assert.equal(wE1.remainingRuns, remBeforeE, 'hold 资助的 ask_return 启前阻断不得折成普通 remainingRuns');
  assert.equal(wE1.returnHolds[String(seededE.ask1.id)], 1, '驱动暂时不可用须原样归还 returnHold');

  driverAvailableE = true;
  await hE.resume({
    requestId: 'req-grd-6e-r2',
    caseId: wE1.id,
    expectedRevision: wE1.revision,
    next: 'continue',
  });
  await hE.assertIdle();
  assert.deepEqual(capturedE, [{ phase: 'ask_return', askPostId: seededE.ask1.id }]);
  const wE2 = storeE.store.getCase(seededE.caseId, { viewer: 'internal_gather' });
  assert.equal(wE2.returnHolds[String(seededE.ask1.id)] ?? 0, 0);
  assert.equal(wE2.remainingRuns, remBeforeE);
});

test('P1-2 活跃轮内 ask_peer 子 Run 迟答不得阻挡父 Run 结算异常收口段级 waiting 与段级 .done', async (t) => {
  const storeH = createStoreHarness(t, { instanceId: 'inst-inline-late' });
  const origCommit = storeH.store.commitRunSettlementAndAdvance.bind(storeH.store);
  let injectedParentErr = false;
  let releaseChild = null;
  let childStartedResolve = null;
  const childStarted = new Promise((r) => {
    childStartedResolve = r;
  });
  const h = createEngineHarness(t, {
    storeHarness: storeH,
    instanceId: 'inst-inline-late',
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [
      createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          if (spec.input?.inline === true) {
            childStartedResolve();
            await new Promise((r) => {
              releaseChild = r;
            });
            finish({ status: 'completed', reportText: '子运行迟答归档' });
            return;
          }
          // 制造活跃轮内子 Run（尚未结束）后父 Run 进入结算并触发异常
          const token = h.engine.peerCoordinator.issueToken(spec.runId);
          const askP = h.engine.handlePeerAsk({
            token,
            targetMemberId: 'c2',
            question: '迟答问题',
            timeoutMs: 25,
          }).catch(() => {});
          await childStarted;
          await askP;
          finish({ status: 'completed', reportText: '父运行完成' });
        },
      }),
    ],
  });
  storeH.store.commitRunSettlementAndAdvance = (...args) => {
    if (!injectedParentErr) {
      injectedParentErr = true;
      throw new Error('parent_settle_boom_with_inline_child');
    }
    return origCommit(...args);
  };
  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-inline-late-1',
      template: 'consult',
      brief: '活跃轮内子 Run 迟答不卡死段收口',
      projectPath: withTempDir(t, 'ovsr-inline-late-'),
      members: [
        { id: 'c1', profile: 'worker', purpose: 'research', access: 'read', canAsk: ['c2'] },
        { id: 'c2', profile: 'worker', purpose: 'research', access: 'read' },
      ],
      startMode: 'sequential',
      peerMode: 'inline',
    },
  });
  const segDonePath = path.join(h.signalsDir, `${started.receipt.caseId}.s1.done`);
  // 等待父 Run 异常兜底将当前段收口为 waiting（此时轮内子 Run 仍在运行）
  for (let i = 0; i < 80; i += 1) {
    if (fs.existsSync(segDonePath)) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const midCase = storeH.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(midCase.state, 'waiting', '即使轮内子 Run 仍活跃，父 Run 结算异常也须收口段级 waiting');
  assert.equal(midCase.exit.reason, 'settlement_error');
  assert.equal(fs.existsSync(segDonePath), true, '必须写出段级 .done 信号');
  assert.equal(JSON.parse(fs.readFileSync(segDonePath, 'utf8')).status, 'awaiting_human');

  // 随后放行迟答子 Run，子 Run 正常归档且委托保持 waiting
  releaseChild?.();
  await h.assertIdle();
  const finalCase = storeH.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(finalCase.state, 'waiting');
  assert.equal(finalCase.activeRunCount, 0);
});

test('盲审回归：review_loop 作者返航 hold 挂起时，resume 指定只读多目标不得绕过计划误派可写作者或触发盲审', async (t) => {
  let driverAvailable = true;
  const launched = [];
  const h = createEngineHarness(t, {
    contextBuilder: CASE_CONTEXT_BUILDER,
    drivers: [createFakeDriver({
      id: 'agy-acp',
      probe: async () =>
        driverAvailable
          ? { available: true }
          : { available: false, reason: 'executable_not_found', message: '临时不可用' },
      onStart: async (spec, ctx, { finish }) => {
        launched.push({
          memberId: spec.memberId,
          access: spec.access,
          purpose: spec.purpose,
          phase: spec.input?.phase ?? null,
        });
        await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
        if (spec.memberId === 'author' && spec.input?.phase === 'implement') {
          return finish({
            status: 'completed',
            reportText: '请顾问确认\n```ovsr-action\n{"action":"ask_peer","to":["adv"],"question":"确认接口"}\n```',
          });
        }
        if (spec.memberId === 'adv' && spec.input?.phase === 'ask_reply') {
          driverAvailable = false;
          return finish({ status: 'completed', reportText: '顾问答复' });
        }
        finish({ status: 'completed', reportText: `${spec.memberId} 只读补充` });
      },
    })],
  });

  const started = await h.startCase({
    input: {
      action: 'start',
      requestId: 'req-hold-no-bypass-1',
      template: 'review_loop',
      brief: '验证 returnHold 不可绕过只读多目标恢复计划',
      projectPath: withTempDir(t, 'ovsr-hold-no-bypass-'),
      maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'worker', purpose: 'implement', access: 'write', canAsk: ['adv'] },
        { id: 'adv', role: 'advisor', profile: 'worker', purpose: 'research', access: 'read' },
        { id: 'rev', role: 'reviewer', profile: 'worker', purpose: 'review', access: 'read' },
      ],
    },
  });
  await h.assertIdle();
  const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
  assert.equal(w1.state, 'waiting');
  const holdEntries = Object.entries(w1.returnHolds || {}).filter(([, v]) => Number(v) > 0);
  assert.equal(holdEntries.length, 1, '首试返航受阻后必须保留 returnHold');

  // 恢复驱动后显式指定只读多目标 ['adv', 'rev']：必须只派 adv/rev 只读 continue，严禁绕过计划误派可写 author
  driverAvailable = true;
  launched.length = 0;
  await h.resume({
    requestId: 'req-hold-no-bypass-2',
    caseId: w1.id,
    expectedRevision: w1.revision,
    next: 'continue',
    targetMembers: ['adv', 'rev'],
  });
  await h.assertIdle();

  assert.deepEqual(
    launched.map((x) => x.memberId).sort(),
    ['adv', 'rev'],
    '严禁消费作者 returnHold 误派 author',
  );
  assert.ok(launched.every((x) => x.phase === 'continue'));
  const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
  const seg2Runs = w2.runs.filter((r) => r.segment === 2);
  assert.deepEqual(seg2Runs.map((r) => r.memberId).sort(), ['adv', 'rev']);
  assert.ok(seg2Runs.every((r) => r.access === 'read'));
  assert.equal(w2.exit.reason, 'continue_completed');
  assert.equal(w2.currentV, null, '严禁产出未授权交付或触发盲审');
  assert.equal(w2.returnHolds[holdEntries[0][0]], 1, '未消费的作者 returnHold 必须原样保留');
});

test('R3 #3：顺序圆桌 maxRounds=1 末席待返航因预设缺失失败后，恢复预设默认恢复与定向原席均留在第 1 轮完成返航', async (t) => {
  const runScenario = async (reqPrefix, resumeExtra) => {
    const baseW = buildEffectiveWorkerRegistry(
      parseWorkersConfig({
        schemaVersion: 2,
        revision: 1,
        presets: [{ id: 'custom-s2', adapter: 'agy-acp', label: 'S2 Custom' }],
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
    const phases = [];
    const h = createEngineHarness(t, {
      contextBuilder: CASE_CONTEXT_BUILDER,
      workersState: mutW,
      drivers: [createFakeDriver({
        id: 'agy-acp',
        onStart: async (spec, ctx, { finish }) => {
          await ctx.beforeSend({ sessionId: `s-${spec.runId}` });
          phases.push(`${spec.memberId}:${spec.input?.phase}@r${spec.input?.turnContext?.round}`);
          if (spec.memberId === 's1' && spec.input?.phase === 'salon_turn') {
            return finish({ status: 'completed', reportText: '首席同意\n```ovsr-action\n{"action":"complete"}\n```' });
          }
          if (spec.memberId === 's2' && spec.input?.phase === 'salon_turn') {
            return finish({
              status: 'completed',
              reportText: '问首席\n```ovsr-action\n{"action":"ask_peer","to":["s1"],"question":"确认?"}\n```',
            });
          }
          if (spec.memberId === 's1' && spec.input?.phase === 'ask_reply') {
            delete mutW.byId['custom-s2'];
            mutW.workers = mutW.workers.filter((w) => w.id !== 'custom-s2');
            return finish({ status: 'completed', reportText: '首席答复' });
          }
          finish({ status: 'completed', reportText: '末席返航同意\n```ovsr-action\n{"action":"complete"}\n```' });
        },
      })],
    });
    const started = await h.startCase({
      input: {
        action: 'start', requestId: `${reqPrefix}-start`, template: 'salon', startMode: 'sequential', salonEnd: 'unanimous',
        maxRounds: 1, maxRuns: 8, brief: 'maxRounds=1 末席返航留本轮', projectPath: withTempDir(t, `ovsr-${reqPrefix}-`),
        members: [
          { id: 's1', role: 'peer', profile: 'worker', purpose: 'research', access: 'read' },
          { id: 's2', role: 'peer', profile: 'custom-s2', purpose: 'research', access: 'read', canAsk: ['s1'] },
        ],
      },
    });
    await h.assertIdle();
    const w1 = h.store.getCase(started.receipt.caseId, { viewer: 'internal_gather' });
    assert.equal(w1.exit.reason, 'worker_preset_missing');
    assert.equal(Object.values(w1.returnHolds || {}).some((v) => Number(v) > 0), true);

    mutW.byId['custom-s2'] = baseW.byId['custom-s2'];
    mutW.workers = [...baseW.workers];
    await h.resume({
      requestId: `${reqPrefix}-resume`,
      caseId: w1.id,
      expectedRevision: w1.revision,
      ...resumeExtra,
    });
    await h.assertIdle();
    const w2 = h.store.getCase(w1.id, { viewer: 'internal_gather' });
    assert.equal(phases.at(-1), 's2:ask_return@r1', '返航必须留在第 1 轮完成');
    assert.equal(w2.exit.class, 'converged');
    assert.equal(w2.exit.reason, 'salon_converged');
  };

  await runScenario('r3-3-default', {});
  await runScenario('r3-3-directed', { targetMembers: ['s2'] });
});
