// tests/integration/w3a-rework2-store-regressions.test.ts — Wave 3A 第二轮评审返工 Store 集成回归测试

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  PROTOCOL_VERSION,
  buildProtocolExitFact,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { openStore } from '@ovsr/store';

function makeWs(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/');
  const key = `git:${norm.toLowerCase()}`;
  return {
    cwd: norm,
    checkoutRoot: norm,
    checkoutKey: key,
    repoKey: `${key}/.git`,
    cwdRel: '.',
    gitState: 'git',
  };
}

test('回归 #8：控制帖/request/members 盲审脱敏、turnContext 传递隐藏、ephemeral 保护与盲审 consult 建议动作一致', async () => {
  const store = await openStore(':memory:');
  try {
    const ws = makeWs('C:/RepoR2Blind');
    const started = store.startCase({
      requestId: 'r2-blind-start',
      instanceId: 'sc-1',
      projectId: 'proj-r2',
      projectRoot: 'C:/RepoR2Blind',
      frozenCwd: 'C:/RepoR2Blind',
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: '第二轮盲审与临时运行回归',
        independentReview: true,
        maxRuns: 8,
        members: [
          {
            id: 'c1', role: 'advisor', workerId: 'codex-gpt', adapter: 'codex-gpt',
            ephemeral: true, sessionKey: 'secret-sk', memoryKey: 'secret-mk', sessionId: 'secret-sid',
          },
          { id: 'c2', role: 'advisor', workerId: 'agy-acp', adapter: 'agy-acp' },
        ],
      },
    });
    const [r1, r2] = started.runIds as [string, string];

    // 1. 外部 queryRequest / queryCaseDetail 绝不泄漏 canonicalIntent、sessionKey、memoryKey、sessionId
    const extReq = store.queryRequest('r2-blind-start')!;
    assert.equal('canonicalIntent' in extReq.payload, false);
    assert.equal(JSON.stringify(extReq).includes('secret-sk'), false);
    const extDetail = store.queryCaseDetail(started.caseId)!;
    assert.equal(JSON.stringify(extDetail).includes('secret-sk'), false);
    assert.equal(JSON.stringify(extDetail).includes('secret-mk'), false);
    assert.equal(JSON.stringify(extDetail).includes('secret-sid'), false);
    assert.equal(typeof store.queryRequest('r2-blind-start', 'internal_gather')?.payload['canonicalIntent'], 'string');

    // 2. 通过 turnContext.originRunId / solicitPostId 关联的派生 Run 同样被盲审传递隐藏
    store.markBeforeSend({ runId: r1, instanceId: 'sc-1', binding: { threadId: 'thr-ephemeral-1' } });
    const adv = store.settleRunAndAdvanceWithSavepoint({
      runId: r1,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: started.solicitPostId!, payload: { text: 'SECRET_C1' } },
      planAdvance: () => ({
        reserve: {
          kind: 'turn',
          stage: 'consult',
          existingTriggerPostId: extDetail.posts[0]!.id,
          runs: [
            {
              memberId: 'c1',
              adapter: 'codex-gpt',
              purpose: 'consult',
              access: 'read',
              turnContext: { stage: 'consult', via: 'ask_return', originRunId: r1, solicitPostId: started.solicitPostId! },
            },
          ],
        },
      }),
    });
    const derivedRun = adv.reservedRunIds[0]!;
    // Worker 隔离仍通过 hiddenRunIds / checkRunEligibleForWorkerSource 传递封存派生 Run，外部视图则直接可见
    assert.equal(store.getBlindVisibilityContext(started.caseId).hiddenRunIds.has(derivedRun), true);
    assert.equal(store.checkRunEligibleForWorkerSource(derivedRun).eligible, false);
    assert.equal(store.queryRunDetail(derivedRun)?.hidden, undefined);

    // 3. 盲审 consult 单席 ask_human -> case_status.exit.suggestedActions 与 resolveResumePlan 保持一致
    store.settleRunAndAdvanceWithSavepoint({
      runId: r2,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: started.solicitPostId!, payload: { text: 'SECRET_C2' } },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'ask_human', anchor: { stage: 'consult', askerMemberIds: ['c2'] } }),
        },
      }),
    });
    const stBlindAsk = store.queryCaseStatus(started.caseId)!;
    assert.deepEqual(stBlindAsk.exit?.suggestedActions, ['close']);

    // 4. 公开前结算派生 ask_return Run；公开后临时 ephemeral=true 的 codex-gpt 在 status 绝不泄漏 threadId，且 reconcile 拒绝临时运行
    store.settleRunAndAdvanceWithSavepoint({ runId: derivedRun, instanceId: 'sc-1', status: 'completed' });
    store.publishBroadcastAndReserve({ requestId: 'pub-r2', caseId: started.caseId, expectedRevision: stBlindAsk.revision });
    const statusAfterPub = store.queryRunStatusView(r1)!;
    assert.equal(statusAfterPub.threadId, undefined, 'ephemeral=true 的 codex-gpt 绝不在 status 暴露 threadId');
    assert.throws(
      () => store.queryReconcileTarget(r1),
      (e: unknown) => e instanceof ContractError && e.reason === 'reconcile_ephemeral_unsupported',
    );
  } finally {
    store.close();
  }
});

test('回归 #9：recover 保留 verify_loop 真实阶段、有效交付门控、生产期评审额度保留、unknown 幂等与 Salon 待返航恢复', async () => {
  const store = await openStore(':memory:');
  try {
    const ws = makeWs('C:/RepoR2State');

    // 1. verify_loop 首轮 implement 崩溃 -> recover() -> release -> step 保留 stage='implement' 与写权
    const rlCrash = store.openV6Room({
      requestId: 'r2-rl-crash',
      instanceId: 'sc-old',
      projectId: 'proj-r2s',
      projectRoot: 'C:/RepoR2State',
      frozenCwd: 'C:/RepoR2State',
      workspace: ws,
      policy: 'verify_loop',
      brief: '首轮崩溃恢复阶段测试',
      maxRuns: 8,
      members: [
        { id: 'author', role: 'author', profile: 'agy-acp', adapter: 'agy-acp', access: 'write' },
        { id: 'rev1', role: 'reviewer', profile: 'codex-gpt', adapter: 'codex-gpt', access: 'read' },
      ],
    });
    store.recover({ instanceId: 'sc-new' });
    const relCrash = store.releaseRun({ requestId: 'rel-crash-1', runId: rlCrash.runIds[0]! });
    const resCrash = store.stepV6Room({
      requestId: 'res-crash-1',
      caseId: rlCrash.caseId,
      expectedRevision: relCrash.revision,
      instanceId: 'sc-new',
      next: 'retry',
    });
    assert.equal(resCrash.plan.kind, 'launch');
    assert.equal(resCrash.plan.stage, 'implement', 'recover() 后必须还原 verify_loop 真实 stage=implement');
    assert.equal(resCrash.plan.writesWorkspace, true);

    // 2. verify_loop 生产期 ask_peer 必须保留后续评审名册额度（余额 2，ask_peer 需 N+1=2 + 1 评审 = 3 -> budget_exhausted）
    const ws2 = makeWs('C:/RepoR2Budget');
    const rlBudget = store.openV6Room({
      requestId: 'r2-rl-budget',
      instanceId: 'sc-1',
      projectId: 'proj-r2b',
      projectRoot: 'C:/RepoR2Budget',
      frozenCwd: 'C:/RepoR2Budget',
      workspace: ws2,
      policy: 'verify_loop',
      brief: '生产期直连保留评审额度测试',
      maxRuns: 3,
      members: [
        { id: 'author', role: 'author', profile: 'agy-acp', adapter: 'agy-acp', access: 'write', canAsk: ['adv1'] },
        { id: 'rev1', role: 'reviewer', profile: 'codex-gpt', adapter: 'codex-gpt', access: 'read' },
        { id: 'adv1', role: 'advisor', profile: 'hermes-acp', adapter: 'hermes-acp', access: 'read' },
      ],
    });
    const askBlocked = store.settleRunAndAdvanceWithSavepoint({
      runId: rlBudget.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      delivery: { payload: { summary: '未完交付' } },
      planAdvance: () => ({
        reserve: {
          kind: 'ask_peer',
          stage: 'implement',
          triggerPost: { kind: 'question', fromMember: 'author', toMembers: ['adv1'], payload: { kind: 'ask' } },
          runs: [{ memberId: 'adv1', adapter: 'hermes-acp', purpose: 'consult', access: 'read' }],
        },
      }),
    });
    assert.equal(askBlocked.savepointRolledBack, true);
    assert.equal(askBlocked.exitFact?.reason, 'budget_exhausted');
    assert.equal(askBlocked.currentV, 0, 'ask_peer 中间动作附带交付绝不推进 current_v');

    // 3. 首轮 implement 未落有效交付后补预算 step 保留 implement
    const resImpl = store.stepV6Room({
      requestId: 'res-impl-1',
      caseId: rlBudget.caseId,
      expectedRevision: askBlocked.revision,
      instanceId: 'sc-1',
      next: 'retry',
      extraRuns: 2,
    });
    assert.equal(resImpl.plan.kind, 'launch');
    assert.equal(resImpl.plan.stage, 'implement');

    // 4. 强降 unknown 后同参重放结算应正常幂等返回 idempotentReplay: true，不误报冲突
    const ws3 = makeWs('C:/RepoR2Unk');
    const cUnk = store.startCase({
      requestId: 'r2-unk-start',
      instanceId: 'sc-1',
      projectId: 'proj-r2u',
      projectRoot: 'C:/RepoR2Unk',
      frozenCwd: 'C:/RepoR2Unk',
      workspace: ws3,
      planInput: {
        template: 'single',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'unknown 幂等重放',
        members: [{ id: 'm1', workerId: 'agy-acp' }],
      },
    });
    const unsettledEv = {
      protocolStop: false, forced: true, killExit: 0, exitSeen: true, closeSeen: true, residualRisk: 'descendants_unverified' as const,
    };
    const unk1 = store.settleRunAndAdvanceWithSavepoint({
      runId: cUnk.runIds[0]!, instanceId: 'sc-1', status: 'cancelled', stopEvidence: unsettledEv,
    });
    assert.equal(unk1.runStatus, 'unknown');
    const unkReplay = store.settleRunAndAdvanceWithSavepoint({
      runId: cUnk.runIds[0]!, instanceId: 'sc-1', status: 'cancelled', stopEvidence: unsettledEv,
    });
    assert.equal(unkReplay.idempotentReplay, true);
    assert.equal(unkReplay.runStatus, 'unknown');

    // 5. Salon 公开轮 p1 发起 ask_peer 后返航预留 BUSY 保留 hold -> stepV6Room 必须回到 p1 并段结转退还 hold
    const ws4 = makeWs('C:/RepoR2SalonHold');
    const sHold = store.openV6Room({
      requestId: 'r2-salon-hold',
      instanceId: 'sc-1',
      projectId: 'proj-r2sh',
      projectRoot: 'C:/RepoR2SalonHold',
      frozenCwd: 'C:/RepoR2SalonHold',
      workspace: ws4,
      policy: 'round_robin',
      blind: false,
      brief: '圆桌待返航席恢复',
      maxRuns: 8,
      members: [
        { id: 'p1', role: 'peer', profile: 'agy-acp', adapter: 'agy-acp', canAsk: ['p2'] },
        { id: 'p2', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt' },
      ],
    });
    const askS = store.settleRunAndAdvanceWithSavepoint({
      runId: sHold.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'ask_peer',
          stage: 'salon_turn',
          triggerPost: { kind: 'question', fromMember: 'p1', toMembers: ['p2'], payload: { kind: 'ask', stage: 'salon_turn', round: 1 } },
          runs: [{ memberId: 'p2', adapter: 'codex-gpt', purpose: 'consult', access: 'read', turnContext: { stage: 'salon_turn', via: 'ask_reply', round: 1 } }],
        },
      }),
    });
    const askPostId = Number(Object.keys(store.queryCaseDetail(sHold.caseId)!.returnHolds)[0]!);
    const retBusy = store.settleRunAndAdvanceWithSavepoint({
      runId: askS.reservedRunIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: askPostId, payload: { text: 'p2 答复' } },
      planAdvance: () => ({
        broadcast: { kind: 'ask_gather', refPostId: askPostId, payload: { askPostId } },
        reserve: {
          kind: 'ask_return',
          stage: 'salon_turn',
          askReturnPostId: askPostId,
          triggerPost: { kind: 'question', toMembers: ['p1'], refPostId: askPostId, payload: { kind: 'ask_return' } },
          runs: [{ memberId: 'p1', adapter: 'agy-acp', purpose: 'consult', access: 'read' }],
        },
      }),
      injectSavepointError: () => {
        throw new ContractError(ERROR_CODES.BUSY, '返航预留临时忙', { reason: 'session_busy' });
      },
    });
    assert.equal(retBusy.savepointRolledBack, true);
    const resSalonHold = store.stepV6Room({
      requestId: 'res-salon-hold-1',
      caseId: sHold.caseId,
      expectedRevision: retBusy.revision,
      instanceId: 'sc-1',
    });
    assert.equal(resSalonHold.plan.kind, 'launch');
    assert.deepEqual(resSalonHold.plan.targetMembers, ['p1'], '待返航席 p1 绝不能被跳过推进给 p2');
    assert.deepEqual(store.queryCaseDetail(sHold.caseId)?.returnHolds, {});
  } finally {
    store.close();
  }
});

test('回归 #10（P1#1/#4 + P2#5/#6/#8/#9）：恢复崩溃不升写权、历史裁决追认、盲轮缺卷、过期 hold 回收、空串 key 归一与多成员在途 close 封堵', async () => {
  const store = await openStore(':memory:');
  try {
    // 1. P1#1：只读评审崩溃恢复严禁把已确认只读评审升级为作者写任务
    const ws1 = makeWs('C:/RepoR3Gap');
    const rlGap = store.openV6Room({
      requestId: 'r3-gap-start',
      instanceId: 'sc-old',
      projectId: 'proj-r3',
      projectRoot: 'C:/RepoR3Gap',
      frozenCwd: 'C:/RepoR3Gap',
      workspace: ws1,
      policy: 'verify_loop',
      brief: '间隙崩溃测试',
      maxRuns: 1, // 启动后剩余 0
      members: [
        { id: 'author', role: 'author', profile: 'agy-acp', adapter: 'agy-acp', access: 'write' },
        { id: 'rev1', role: 'reviewer', profile: 'codex-gpt', adapter: 'codex-gpt', access: 'read' },
      ],
    });
    const dGap = store.settleRunAndAdvanceWithSavepoint({
      runId: rlGap.runIds[0]!,
      instanceId: 'sc-old',
      status: 'completed',
      delivery: { payload: { summary: 'V1 交付' } },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: { stage: 'review' } }),
        },
      }),
    });
    // 显式确认只读 review（segment=2）后立刻崩溃 recover() -> release -> step
    const revStep = store.stepV6Room({
      requestId: 'r3-gap-res-rev',
      caseId: rlGap.caseId,
      expectedRevision: dGap.revision,
      instanceId: 'sc-old',
      next: 'review',
      extraRuns: 1,
    });
    store.recover({ instanceId: 'sc-new' });
    const relGap = store.releaseRun({ requestId: 'r3-gap-rel', runId: revStep.runIds![0]! });
    const resAfterGap = store.stepV6Room({
      requestId: 'r3-gap-res-after',
      caseId: rlGap.caseId,
      expectedRevision: relGap.revision,
      instanceId: 'sc-new',
      next: 'review',
      extraRuns: 1,
    });
    assert.equal(resAfterGap.plan.kind, 'launch');
    assert.equal(resAfterGap.plan.stage, 'review');
    assert.equal(resAfterGap.plan.writesWorkspace, false, '只读评审崩溃恢复绝不能回溯上段 implement 升写权');
    assert.deepEqual(resAfterGap.plan.targetMembers, ['rev1']);

    // 2. P1#4：历史 review_completed / rework_completed 在读边界经 legacy-compat 核验 gather 广播全员显式 approve
    const ws2 = makeWs('C:/RepoR3Legacy');
    const rlLeg = store.startCase({
      requestId: 'r3-leg-start',
      instanceId: 'sc-1',
      projectId: 'proj-r3',
      projectRoot: 'C:/RepoR3Legacy',
      frozenCwd: 'C:/RepoR3Legacy',
      workspace: ws2,
      planInput: {
        template: 'review_loop',
        protocolVersion: 0,
        brief: '历史裁决追认测试',
        maxRuns: 6,
        members: [
          { id: 'author', role: 'author', workerId: 'agy-acp' },
          { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
        ],
      },
    });
    const legApproved = store.settleRunAndAdvanceWithSavepoint({
      runId: rlLeg.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      delivery: { payload: { summary: 'V1' } },
      planAdvance: ({ deliveryPostId }) => ({
        broadcast: {
          kind: 'gather',
          refPostId: deliveryPostId!,
          payload: {
            replies: [{ memberId: 'rev1', parsedAction: { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } } }],
          },
        },
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_completed', anchor: { stage: 'review' } }),
        },
      }),
    });
    const stLegApproved = store.queryCaseStatus(rlLeg.caseId)!;
    assert.equal(stLegApproved.exit?.exitClass, 'converged');
    assert.equal(stLegApproved.exit?.reason, 'review_approved');

    // 无全员显式 approve 证据 -> 降级 review_unverified；rework_completed -> rework_outcome_missing
    const rlLeg2 = store.startCase({
      requestId: 'r3-leg-start-2',
      instanceId: 'sc-1',
      projectId: 'proj-r3',
      projectRoot: 'C:/RepoR3Legacy',
      frozenCwd: 'C:/RepoR3Legacy',
      workspace: ws2,
      planInput: {
        template: 'single',
        protocolVersion: 0,
        brief: '历史 rework_completed',
        members: [{ id: 'm1', workerId: 'agy-acp' }],
      },
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: rlLeg2.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_completed', anchor: { stage: 'rework' } }),
        },
      }),
    });
    assert.equal(store.queryCaseStatus(rlLeg2.caseId)?.exit?.reason, 'rework_outcome_missing');
    assert.ok(legApproved.broadcastPostId);

    // 3. P2#5：Salon 首轮盲写缺卷（currentQ 为未广播 failed_incomplete）严禁切入公开第 2 轮
    const ws3 = makeWs('C:/RepoR3SalonBlind');
    const sb = store.openV6Room({
      requestId: 'r3-sb-start',
      instanceId: 'sc-1',
      projectId: 'proj-r3',
      projectRoot: 'C:/RepoR3SalonBlind',
      frozenCwd: 'C:/RepoR3SalonBlind',
      workspace: ws3,
      policy: 'round_robin',
      blind: true,
      brief: '盲轮缺卷禁止进公开轮',
      members: [
        { id: 'p1', role: 'peer', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'p2', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt' },
      ],
    });
    store.settleRunAndAdvanceWithSavepoint({
      runId: sb.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: sb.solicitPostId!, payload: { text: 'p1 盲写' } },
    });
    const sbFail = store.settleRunAndAdvanceWithSavepoint({
      runId: sb.runIds[1]!,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'driver_err',
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'fault', reason: 'run_failed', anchor: { stage: 'salon_blind', solicitPostId: sb.solicitPostId! } }),
        },
      }),
    });
    const sbRes = store.stepV6Room({
      requestId: 'r3-sb-res',
      caseId: sb.caseId,
      expectedRevision: sbFail.revision,
      instanceId: 'sc-1',
    });
    assert.equal(sbRes.plan.kind, 'launch');
    assert.equal(sbRes.plan.launchKind, 'reuse_blind_solicit');
    assert.equal(sbRes.plan.stage, 'salon_blind', 'blind_parallel 首轮部分失败恢复应原 Q1 补缺卷，绝不直接进入公开轮');
    assert.equal(sbRes.plan.reuseSolicitPostId, sb.solicitPostId);
    assert.deepEqual(sbRes.plan.targetMembers, ['p2']);

    // 4. P2#6 & P2#8：未齐卷返航 hold 在崩溃恢复后退还预算并清除；子答疑崩溃后回到原提问席 p1
    const ws4 = makeWs('C:/RepoR3HoldExp');
    const sExp = store.openV6Room({
      requestId: 'r3-sexp-start',
      instanceId: 'sc-old',
      projectId: 'proj-r3',
      projectRoot: 'C:/RepoR3HoldExp',
      frozenCwd: 'C:/RepoR3HoldExp',
      workspace: ws4,
      policy: 'round_robin',
      blind: false,
      maxRuns: 8,
      brief: '未齐卷 hold 崩溃回收与原席重试',
      members: [
        { id: 'p1', role: 'peer', profile: 'agy-acp', adapter: 'agy-acp', canAsk: ['p2'] },
        { id: 'p2', role: 'peer', profile: 'codex-gpt', adapter: 'codex-gpt' },
      ],
    });
    const askExp = store.settleRunAndAdvanceWithSavepoint({
      runId: sExp.runIds[0]!,
      instanceId: 'sc-old',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'ask_peer',
          stage: 'salon_turn',
          triggerPost: { kind: 'question', fromMember: 'p1', toMembers: ['p2'], payload: { kind: 'ask', stage: 'salon_turn', round: 1 } },
          runs: [{ memberId: 'p2', adapter: 'codex-gpt', purpose: 'consult', access: 'read', turnContext: { stage: 'salon_turn', via: 'ask_reply', round: 1 } }],
        },
      }),
    });
    // 启动扣 1 (剩 7)，ask_peer 预扣 2 (剩 5，hold=1)；子 Run 崩溃 -> recover -> release -> step
    assert.equal(askExp.remainingRuns, 5);
    store.recover({ instanceId: 'sc-new' });
    const relChild = store.releaseRun({ requestId: 'r3-rel-child', runId: askExp.reservedRunIds[0]! });
    const resExp = store.stepV6Room({
      requestId: 'r3-res-exp',
      caseId: sExp.caseId,
      expectedRevision: relChild.revision,
      instanceId: 'sc-new',
    });
    assert.equal(resExp.plan.kind, 'launch');
    assert.deepEqual(resExp.plan.targetMembers, ['p1'], '子答疑崩溃/失败后应回到原提问席 p1 而不跳过');
    assert.equal(store.queryCaseStatus(sExp.caseId)?.remainingRuns, 5, '退还旧 hold(+1) 后再扣新 Run(-1) 净余 5');
    assert.deepEqual(store.queryCaseDetail(sExp.caseId)?.returnHolds, {});

    // 5. 空串 sessionKey/memoryKey 在正常预留中统一归一为 null，连续两次绝不触发裸 SQLite UNIQUE 错误
    const ws5b = makeWs('C:/RepoR3EmptyKey');
    const cKey = store.startCase({
      requestId: 'r3-key-start',
      instanceId: 'sc-1',
      projectId: 'proj-r3',
      projectRoot: 'C:/RepoR3EmptyKey',
      frozenCwd: 'C:/RepoR3EmptyKey',
      workspace: ws5b,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        maxRuns: 6,
        brief: '空串 key 归一化',
        members: [{ id: 'm1', workerId: 'agy-acp' }, { id: 'm2', workerId: 'codex-gpt' }],
      },
    });
    const kRes = store.settleRunAndAdvanceWithSavepoint({
      runId: cKey.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'turn',
          stage: 'consult',
          triggerPost: { kind: 'question', toMembers: ['m1', 'm2'], payload: { kind: 'solicit' } },
          runs: [
            { memberId: 'm1', adapter: 'agy-acp', purpose: 'consult', access: 'read', sessionKey: '', memoryKey: ' ' },
            { memberId: 'm2', adapter: 'codex-gpt', purpose: 'consult', access: 'read', sessionKey: '  ', memoryKey: '' },
          ],
        },
      }),
    });
    assert.equal(kRes.reservedRunIds.length, 2);
    assert.equal(store.queryRunDetail(kRes.reservedRunIds[0]!)?.sessionKey, null);

    // 6. V6 全房物理占用闭合（封堵 case-78df606f）：多成员房间存在在途 Run 时 close 一律拒收 BUSY/case_has_active_runs，待全部 Run 停稳释放后方可闭案
    const ws6 = makeWs('C:/RepoR3MultiCtrl');
    const mc = store.openV6Room({
      requestId: 'r3-mc-start',
      instanceId: 'sc-1',
      projectId: 'proj-r3',
      projectRoot: 'C:/RepoR3MultiCtrl',
      frozenCwd: 'C:/RepoR3MultiCtrl',
      workspace: ws6,
      policy: null,
      blind: false,
      brief: '多成员在途 close 封堵校验',
      members: [
        { id: 'm1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'm2', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt' },
      ],
    });
    assert.throws(
      () => store.closeCase({ requestId: 'r3-mc-close-blocked', caseId: mc.caseId, expectedRevision: 1 }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'case_has_active_runs',
      '存在在途 Run 时多成员房间严禁直接 close（封堵 case-78df606f）',
    );
    for (const rid of mc.runIds) {
      store.settleRunAndAdvanceWithSavepoint({
        runId: rid,
        instanceId: 'sc-1',
        status: 'cancelled',
        reason: 'cancelled_before_send',
      });
    }
    const mcClosed = store.closeCase({
      requestId: 'r3-mc-close',
      caseId: mc.caseId,
      expectedRevision: store.queryCaseStatus(mc.caseId)!.revision,
    });
    assert.equal(mcClosed.state, 'closed');
  } finally {
    store.close();
  }
});
