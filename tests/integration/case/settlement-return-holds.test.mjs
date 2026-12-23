// 结算异常兜底与段级信号集成测试：settleTask 异常脱敏日志、落 unknown、收口段级 waiting 与 .done，异实例 STALE_CONTROL 禁覆写与活跃子 Run 迟答隔离。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '../../../src/shared/contract.mjs';
import { CASE_CONTEXT_BUILDER } from '../../support/case-protocol.mjs';
import { waitFor, withTempDir } from '../../support/env.mjs';
import { createFakeDriver } from '../../support/fakes/driver.mjs';
import { createEngineHarness } from '../../support/harness/engine.mjs';
import { createStoreHarness } from '../../support/harness/store.mjs';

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
  await waitFor(() => fs.existsSync(segDonePath), { timeoutMs: 2_000, intervalMs: 25, label: 'segDonePath written' });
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
