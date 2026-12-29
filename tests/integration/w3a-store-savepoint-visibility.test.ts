// tests/integration/w3a-store-savepoint-visibility.test.ts — Wave 3A Store 多成员事务、SAVEPOINT 故障注入、单一盲审零泄漏与 10 视图集成回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  PROTOCOL_VERSION,
  buildProtocolExitFact,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import {
  COMPACT_LIST_BYTE_BUDGET,
  openStore,
} from '@ovsr/store';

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

test('SAVEPOINT ovsr_advance_sp 故障注入：可恢复预留失败保留交付与广播、非可恢复错误回滚外层不被吞成预算耗尽', async () => {
  const store = await openStore(':memory:');
  try {
    const ws = makeWs('C:/RepoSP');
    const started = store.startMultiMemberCase({
      requestId: 'sp-start-1',
      instanceId: 'sc-1',
      projectId: 'proj-sp',
      projectRoot: 'C:/RepoSP',
      frozenCwd: 'C:/RepoSP',
      workspace: ws,
      planInput: {
        template: 'review_loop',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'SAVEPOINT 故障注入测试',
        maxRuns: 4,
        maxReworks: 2,
        members: [
          { id: 'author', role: 'author', workerId: 'agy-acp' },
          { id: 'rev1', role: 'reviewer', workerId: 'codex-gpt' },
          { id: 'rev2', role: 'reviewer', workerId: 'hermes-acp' },
        ],
      },
    });
    assert.equal(started.runIds.length, 1);
    const authorRunId = started.runIds[0]!;

    // 1. 注入非可恢复错误（STALE_CONTROL）-> 绝不能被吞成预算耗尽，外层事务必须整体回滚！
    assert.throws(
      () =>
        store.settleRunAndAdvanceWithSavepoint({
          runId: authorRunId,
          instanceId: 'sc-1',
          status: 'completed',
          delivery: { payload: { summary: 'V1 交付' } },
          planAdvance: ({ deliveryPostId }) => ({
            broadcast: {
              kind: 'gather',
              refPostId: deliveryPostId!,
              payload: { deliveryPostId },
            },
            reserve: {
              kind: 'solicit',
              stage: 'review',
              triggerPost: {
                kind: 'question',
                toMembers: ['rev1', 'rev2'],
                payload: { kind: 'solicit', independentReview: true, deliveryPostId },
              },
              setCurrentQ: true,
              independentReview: true,
              runs: [
                { memberId: 'rev1', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
                { memberId: 'rev2', adapter: 'hermes-acp', purpose: 'review', access: 'read' },
              ],
            },
          }),
          injectSavepointError: () => {
            throw new ContractError(ERROR_CODES.STALE_CONTROL, '模拟并发控制冲突', {
              reason: 'stale_concurrent_control',
            });
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL,
    );

    // 验证外层已完整回滚：author Run 仍为 starting，currentV 仍为 0，无 delivery/gather/review Run
    assert.equal(store.queryRunStatus(authorRunId)?.status, 'starting');
    const detailAfterOuterRollback = store.queryCaseDetail(started.caseId);
    assert.equal(detailAfterOuterRollback?.currentV, 0);
    assert.equal(detailAfterOuterRollback?.runs.length, 1);
    assert.equal(detailAfterOuterRollback?.posts.some((p) => p.kind === 'delivery' || p.kind === 'gather'), false);

    // 2. 注入可恢复预留失败（BUSY / session_busy）-> 仅回滚 SAVEPOINT，保留 delivery 与外层 gather 广播，无半批 Run 或孤儿触发帖
    const spRes = store.settleRunAndAdvanceWithSavepoint({
      runId: authorRunId,
      instanceId: 'sc-1',
      status: 'completed',
      delivery: { payload: { summary: 'V1 交付保留' } },
      planAdvance: ({ deliveryPostId }) => ({
        broadcast: {
          kind: 'gather',
          refPostId: deliveryPostId!,
          payload: { deliveryPostId, note: '外层已成立广播' },
        },
        reserve: {
          kind: 'solicit',
          stage: 'review',
          triggerPost: {
            kind: 'question',
            toMembers: ['rev1', 'rev2'],
            payload: { kind: 'solicit', independentReview: true, deliveryPostId },
          },
          setCurrentQ: true,
          independentReview: true,
          runs: [
            { memberId: 'rev1', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
            { memberId: 'rev2', adapter: 'hermes-acp', purpose: 'review', access: 'read' },
          ],
        },
      }),
      injectSavepointError: () => {
        throw new ContractError(ERROR_CODES.BUSY, '模拟会话锁冲突', { reason: 'session_busy' });
      },
    });

    assert.equal(spRes.savepointRolledBack, true);
    assert.equal(spRes.caseState, 'waiting');
    assert.ok(spRes.deliveryPostId);
    assert.equal(spRes.currentV, spRes.deliveryPostId);
    assert.ok(spRes.broadcastPostId);
    assert.deepEqual(spRes.reservedRunIds, []);
    assert.equal(spRes.exitFact?.class, 'fault');
    assert.equal(spRes.exitFact?.reason, 'session_busy');
    assert.equal(spRes.exitFact?.anchor.broadcastPostId, spRes.broadcastPostId);
    assert.equal(spRes.exitFact?.anchor.deliveryPostId, spRes.deliveryPostId);

    const detailAfterSp = store.queryCaseDetail(started.caseId)!;
    assert.equal(detailAfterSp.runs.length, 1, 'SAVEPOINT 回滚后绝不能残留半批 review Runs');
    assert.equal(detailAfterSp.posts.some((p) => p.kind === 'delivery' && p.id === spRes.deliveryPostId), true);
    assert.equal(detailAfterSp.posts.some((p) => p.kind === 'gather' && p.id === spRes.broadcastPostId), true);
    assert.equal(detailAfterSp.posts.some((p) => p.kind === 'question'), false, '孤儿触发帖已被 SAVEPOINT 回滚消除');
    assert.equal(detailAfterSp.remainingRuns, 3, '预留扣减已完整回滚');
  } finally {
    store.close();
  }
});

test('单一盲审可见性全出口零泄漏：传递隐藏、磁盘读前拦截、失败旧卷持续封存不禁言与 publish 原子解封', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-blind-'));
  const secretReport = path.join(dir, 'secret-review.md');
  fs.writeFileSync(secretReport, 'TOP_SECRET_REVIEW_VERDICT_DO_NOT_LEAK', 'utf8');
  const store = await openStore(':memory:');

  try {
    const ws = makeWs('C:/RepoBlind');
    const started = store.startMultiMemberCase({
      requestId: 'blind-start-1',
      instanceId: 'sc-1',
      projectId: 'proj-blind',
      projectRoot: 'C:/RepoBlind',
      frozenCwd: 'C:/RepoBlind',
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: '独立盲审会诊',
        independentReview: true,
        maxRuns: 10,
        members: [
          { id: 'r1', role: 'advisor', workerId: 'agy-acp', canAsk: ['r2'] },
          { id: 'r2', role: 'advisor', workerId: 'codex-gpt' },
        ],
      },
    });
    const q1 = started.solicitPostId!;
    const [run1, run2] = started.runIds as [string, string];

    // 1. 在途态：blockingBlind = in_flight (blocked: true)
    const stInFlight = store.queryCaseStatus(started.caseId)!;
    assert.equal(stInFlight.blindReviewPending, true);
    assert.deepEqual(stInFlight.blockingBlind, { blocked: true, state: 'in_flight', solicitPostId: q1 });

    // r1 发起 ask_peer 给 r2（验证传递隐藏 ask / parentRunId / 子回复 / ask_return / 隐藏 Run 产出的 delivery）
    const r1Settle = store.settleRunAndAdvanceWithSavepoint({
      runId: run1,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportPath: secretReport, reportPreview: 'SECRET_PREVIEW_R1' },
      bindingPatch: { threadId: 'thr-secret-1' },
      reply: { refPostId: q1, payload: { text: 'SECRET_REPLY_R1', reportPath: secretReport } },
      delivery: { payload: { secretDelivery: 'SECRET_DELIVERY_FROM_HIDDEN_RUN' } },
      planAdvance: () => ({
        reserve: {
          kind: 'ask_peer',
          stage: 'consult',
          triggerPost: {
            kind: 'question',
            fromMember: 'r1',
            toMembers: ['r2'],
            refPostId: q1,
            sourceRunId: run1,
            payload: { kind: 'ask', parentRunId: run1, question: 'SECRET_ASK_TO_R2' },
          },
          runs: [
            {
              memberId: 'r2',
              adapter: 'codex-gpt',
              purpose: 'consult',
              access: 'read',
              inputPayload: { parentRunId: run1, secretPrompt: 'SECRET_CHILD_PROMPT' },
            },
          ],
        },
      }),
    });
    const childAskRunId = r1Settle.reservedRunIds[0]!;
    assert.ok(childAskRunId);

    // 子回复与 r2 失败（构造失败旧卷 Q1：r2 未提交主回复且无在途）
    store.settleRunAndAdvanceWithSavepoint({
      runId: childAskRunId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportPath: secretReport, reportPreview: 'SECRET_CHILD_PREVIEW' },
      reply: { refPostId: q1, payload: { text: 'SECRET_SUB_REPLY_BY_CHILD' } }, // 故意不以 r2 身份，改为模拟单独子回复
    });
    // 让 run2 失败，但注意上面子回复 from_member 是 r2 且 ref_post_id=q1 会被算作回复；我们新建另一个失败 Q 专门测失败旧卷！
    store.settleRunAndAdvanceWithSavepoint({
      runId: run2,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportPath: secretReport, reportPreview: 'SECRET_PREVIEW_R2' },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'needs_ruling',
            reason: 'blind_review_pending',
            anchor: { stage: 'consult', solicitPostId: q1 },
          }),
        },
      }),
    });

    // 2. 齐卷未广播态：ready_to_publish (blocked: true)，全出口必须零泄漏！
    const stReady = store.queryCaseStatus(started.caseId)!;
    assert.equal(stReady.blindReviewPending, true);
    assert.deepEqual(stReady.blockingBlind, { blocked: true, state: 'ready_to_publish', solicitPostId: q1 });

    // (a) 外部 queryRunStatus / queryRunDetail / queryListRunsView 直出真实内容（Worker 侧仍传递隔离）
    const rsExt = store.queryRunStatus(run1)!;
    assert.equal(rsExt.hidden, undefined);
    assert.equal(rsExt.blindPending, undefined);

    const rdExt = store.queryRunDetail(run1)!;
    assert.equal(rdExt.hidden, undefined);
    assert.ok(rdExt.result);

    const rdChildExt = store.queryRunDetail(childAskRunId)!;
    assert.equal(rdChildExt.hidden, undefined);
    assert.equal(store.checkRunEligibleForWorkerSource(childAskRunId).eligible, false, '传递关联 parentRunId 子 Run 仍被 Worker 来源隔离拦截');
    assert.equal(store.checkRunEligibleForWorkerSource(run1).eligible, false);

    // (b) queryCaseDetail 外部可见，但 Worker 上下文仍基于完整 Case 隔离全部未广播盲审帖子
    const slicedDetail = store.queryCaseDetail(started.caseId, { afterPostId: q1, limit: 50 })!;
    const visCtx = store.getBlindVisibilityContext(started.caseId);
    const deliveryPost = slicedDetail.posts.find((p) => p.kind === 'delivery')!;
    const replyPost = slicedDetail.posts.find((p) => p.kind === 'reply')!;
    assert.equal(store.isPostVisibleToWorker(visCtx, deliveryPost.id), false);
    assert.equal(store.isPostVisibleToWorker(visCtx, replyPost.id), false);

    // (c) 外部 artifact 直读真实报告
    const artExt = store.queryArtifactView({ runId: run1, kind: 'report' });
    assert.equal(artExt.hidden, false);
    assert.equal(artExt.blindPending, false);
    assert.equal(artExt.content, 'TOP_SECRET_REVIEW_VERDICT_DO_NOT_LEAK');

    // (d) internal_gather 同样可读原文
    const internalArt = store.queryArtifactView({ runId: run1, kind: 'report', viewer: 'internal_gather' });
    assert.equal(internalArt.hidden, false);
    assert.equal(internalArt.content, 'TOP_SECRET_REVIEW_VERDICT_DO_NOT_LEAK');

    // (f) 外部去敌手硬锁后 close 可正常关闭并引用运行（且闭案后清零 blockingBlind/blindReviewPending）
    // 本例还要继续测 publish，因此此处仅验证非闭案 ready_to_publish 态
    assert.equal(stReady.blindReviewPending, true);

    // 3. 独立原子 publishBroadcastAndReserve 解封 Q1，转 waiting/needs_ruling/published，零新 Run
    const pub = store.publishBroadcastAndReserve({
      requestId: 'pub-q1',
      caseId: started.caseId,
      expectedRevision: stReady.revision,
    });
    assert.equal(pub.replayed, false);
    assert.equal(pub.solicitPostId, q1);
    assert.ok(pub.broadcastPostId > 0);
    assert.equal(store.queryCaseStatus(started.caseId)?.blindReviewPending, false);
    assert.equal(store.queryArtifactView({ runId: run1, kind: 'report' }).content, 'TOP_SECRET_REVIEW_VERDICT_DO_NOT_LEAK');

    // 4. 失败旧盲审持续封存但不禁言后续顾问 + 新 Q 广播绝不解封旧 Q！
    const failedCase = store.startMultiMemberCase({
      requestId: 'failed-blind-start',
      instanceId: 'sc-1',
      projectId: 'proj-blind',
      projectRoot: 'C:/RepoBlind',
      frozenCwd: 'C:/RepoBlind',
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: '失败旧卷与新卷隔离测试',
        independentReview: true,
        maxRuns: 10,
        members: [
          { id: 'm1', role: 'advisor', workerId: 'agy-acp' },
          { id: 'm2', role: 'advisor', workerId: 'codex-gpt' },
        ],
      },
    });
    const oldQ = failedCase.solicitPostId!;
    const [fRun1, fRun2] = failedCase.runIds as [string, string];
    // m1 交了秘密答卷，m2 失败未交卷 -> oldQ 成为 failed_incomplete
    store.settleRunAndAdvanceWithSavepoint({
      runId: fRun1,
      instanceId: 'sc-1',
      status: 'completed',
      result: { reportPath: secretReport, reportPreview: 'OLD_Q_SECRET' },
      reply: { refPostId: oldQ, payload: { text: 'OLD_Q_SECRET_REPLY' } },
    });
    // m2 失败并在同案发起新盲审 Q2（模拟后续恢复新评审）
    const newQRes = store.settleRunAndAdvanceWithSavepoint({
      runId: fRun2,
      instanceId: 'sc-1',
      status: 'failed',
      reason: 'driver_crash',
      planAdvance: () => ({
        reserve: {
          kind: 'solicit',
          stage: 'consult',
          setCurrentQ: true,
          independentReview: true,
          triggerPost: {
            kind: 'question',
            toMembers: ['m1'],
            payload: { kind: 'solicit', independentReview: true },
          },
          runs: [{ memberId: 'm1', adapter: 'agy-acp', purpose: 'consult', access: 'read' }],
        },
      }),
    });
    const newQ = newQRes.currentQ;
    assert.notEqual(newQ, oldQ, '失败盲审允许合格新独立评审替换 current_q');
    const newRun = newQRes.reservedRunIds[0]!;

    // 新 Q 在途时，blockingBlind 优先指向新 Q (in_flight, blocked: true)
    assert.deepEqual(store.queryCaseStatus(failedCase.caseId)?.blockingBlind, {
      blocked: true,
      state: 'in_flight',
      solicitPostId: newQ,
    });

    // 新 Q 完成并广播公开
    store.settleRunAndAdvanceWithSavepoint({
      runId: newRun,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: newQ, payload: { text: 'NEW_Q_PUBLIC_REPLY' } },
      planAdvance: () => ({
        broadcast: { kind: 'gather', refPostId: newQ, toMembers: ['m1'], payload: { solicitPostId: newQ } },
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult' } }),
        },
      }),
    });

    // 关键不变量（B4）：新 Q 广播后，历史失败旧卷 oldQ 永不回潮为 blockingBlind/blindReviewPending，但 Worker 来源隔离仍封存 fRun1！
    const afterNewQStatus = store.queryCaseStatus(failedCase.caseId)!;
    assert.equal(afterNewQStatus.blindReviewPending, false);
    assert.deepEqual(afterNewQStatus.blockingBlind, {
      blocked: false,
      state: null,
      solicitPostId: null,
    });
    assert.equal(store.checkRunEligibleForWorkerSource(fRun1).eligible, false, '新 Q 广播绝不解封失败旧卷 oldQ 对 Worker 的隔离');
    assert.equal(store.checkRunEligibleForWorkerSource(newRun).eligible, true, '已广播的新 Q 正常对 Worker 可见');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('return_holds_json 预扣 N+1 / 消费 / 发送前失败恢复 / 退还防双退，与 case 5 动作完整闭环', async () => {
  const store = await openStore(':memory:');
  try {
    const ws = makeWs('C:/RepoHolds');
    const started = store.startMultiMemberCase({
      requestId: 'holds-start-1',
      instanceId: 'sc-1',
      projectId: 'proj-holds',
      projectRoot: 'C:/RepoHolds',
      frozenCwd: 'C:/RepoHolds',
      workspace: ws,
      planInput: {
        template: 'consult',
        protocolVersion: PROTOCOL_VERSION,
        brief: 'return_holds_json 与 case 5 动作测试',
        maxRuns: 8,
        members: [
          { id: 'm1', role: 'advisor', workerId: 'agy-acp', canAsk: ['m2'] },
          { id: 'm2', role: 'advisor', workerId: 'codex-gpt' },
        ],
      },
    });
    // maxRuns=8, 启动 2 Runs -> 剩余 6
    assert.equal(store.queryCaseStatus(started.caseId)?.remainingRuns, 6);
    const [m1Run, m2Run] = started.runIds as [string, string];

    // 1. m1 ask_peer(m2)：预扣 N+1 = 2，remainingRuns 6 -> 4，return_holds_json[askPostId] = 1
    let askPostId = 0;
    const askRes = store.settleRunAndAdvanceWithSavepoint({
      runId: m1Run,
      instanceId: 'sc-1',
      status: 'completed',
      planAdvance: () => ({
        reserve: {
          kind: 'ask_peer',
          stage: 'consult',
          triggerPost: {
            kind: 'question',
            fromMember: 'm1',
            toMembers: ['m2'],
            payload: { kind: 'ask', question: '请提供细节' },
          },
          runs: [{ memberId: 'm2', adapter: 'codex-gpt', purpose: 'consult', access: 'read' }],
        },
      }),
    });
    assert.equal(askRes.remainingRuns, 4);
    const detailAfterAsk = store.queryCaseDetail(started.caseId)!;
    const holdKeys = Object.keys(detailAfterAsk.returnHolds);
    assert.equal(holdKeys.length, 1);
    askPostId = Number(holdKeys[0]!);
    assert.equal(detailAfterAsk.returnHolds[String(askPostId)], 1);

    // 2. 子回复完成，触发 ask_return 消费 hold（不二次扣 remaining_runs，保持 4）
    const childRun = askRes.reservedRunIds[0]!;
    const retRes = store.settleRunAndAdvanceWithSavepoint({
      runId: childRun,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: askPostId, payload: { text: '细节答复' } },
      planAdvance: () => ({
        broadcast: { kind: 'ask_gather', refPostId: askPostId, toMembers: ['m1'], payload: { askPostId } },
        reserve: {
          kind: 'ask_return',
          stage: 'consult',
          askReturnPostId: askPostId,
          triggerPost: { kind: 'question', toMembers: ['m1'], refPostId: askPostId, payload: { kind: 'ask_return' } },
          runs: [{ memberId: 'm1', adapter: 'agy-acp', purpose: 'consult', access: 'read' }],
        },
      }),
    });
    assert.equal(retRes.remainingRuns, 4, 'ask_return 消费 hold 绝不二次扣款');
    assert.deepEqual(store.queryCaseDetail(started.caseId)?.returnHolds, {});

    // 3. 返航 Run 在发送前取消（usedReturnHoldAskPostId）-> 恢复 hold=1 而不重复退 remaining_runs
    const returnRunId = retRes.reservedRunIds[0]!;
    const preSendFail = store.settleRunAndAdvanceWithSavepoint({
      runId: returnRunId,
      instanceId: 'sc-1',
      status: 'cancelled',
      reason: 'cancelled_before_send',
      usedReturnHoldAskPostId: askPostId,
    });
    assert.equal(preSendFail.remainingRuns, 4);
    assert.deepEqual(store.queryCaseDetail(started.caseId)?.returnHolds, { [String(askPostId)]: 1 });

    // 4. m2 结算退还 hold（连续传两次同一 askPostId 验证防双退！）+ 进入 waiting/consult_gathered
    const refundRes = store.settleRunAndAdvanceWithSavepoint({
      runId: m2Run,
      instanceId: 'sc-1',
      status: 'completed',
      delivery: { payload: { summary: '会诊纪要' } },
      planAdvance: () => ({
        refundAskPostIds: [askPostId, askPostId], // 重复退还必须防双退
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult' } }),
        },
      }),
    });
    assert.equal(refundRes.remainingRuns, 5, '仅退还 1 次，绝不双退');
    assert.deepEqual(store.queryCaseDetail(started.caseId)?.returnHolds, {});

    // 5. V6 房间 step / close / release 控制闭环验证：
    const v6Room = store.openV6Room({
      requestId: 'v6-room-start-1',
      instanceId: 'sc-1',
      projectId: 'proj-holds',
      projectRoot: 'C:/RepoHolds',
      frozenCwd: 'C:/RepoHolds',
      workspace: ws,
      brief: 'V6 step/close/release 闭环测试',
      policy: null,
      blind: false,
      maxRuns: 8,
      members: [
        { id: 'm1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp', purpose: 'consult', access: 'read' },
        { id: 'm2', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt', purpose: 'consult', access: 'read' },
      ],
    });
    const [v6r1, v6r2] = v6Room.runIds as [string, string];
    store.settleRunAndAdvanceWithSavepoint({
      runId: v6r1,
      instanceId: 'sc-1',
      status: 'completed',
    });
    const v6Settled = store.settleRunAndAdvanceWithSavepoint({
      runId: v6r2,
      instanceId: 'sc-1',
      status: 'completed',
      delivery: { payload: { summary: '会诊纪要' } },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult' } }),
        },
      }),
    });

    // (a) step 歧义出点（consult_gathered）省略 next -> Fail-Closed 且不改 revision/segment/remainingRuns
    const beforeRev = v6Settled.revision;
    assert.throws(
      () => store.stepV6Room({ requestId: 'res-ambig', caseId: v6Room.caseId, expectedRevision: beforeRev, instanceId: 'sc-1' }),
      (e: unknown) => e instanceof ContractError && e.reason === 'ruling_direction_required',
    );
    assert.equal(store.queryCaseStatus(v6Room.caseId)?.revision, beforeRev);

    // (b) 显式 continue + extraRuns=2 -> 推进 segment=2、revision+1、remainingRuns+2-2(新预留2席)=6
    const stepped = store.stepV6Room({
      requestId: 'res-ok-1',
      caseId: v6Room.caseId,
      expectedRevision: beforeRev,
      instanceId: 'sc-1',
      next: 'continue',
      extraRuns: 2,
      message: '请继续补充',
    });
    assert.equal(stepped.executed, true);
    assert.equal(stepped.segment, 2);
    assert.equal(stepped.previousSegment, 1);
    assert.equal(stepped.revision, beforeRev + 1);
    assert.equal(store.queryCaseStatus(v6Room.caseId)?.remainingRuns, 6);

    // 停稳 segment 2 的两席，使房间进入可关闭状态
    for (const rid of stepped.runIds ?? []) {
      store.settleRunAndAdvanceWithSavepoint({
        runId: rid,
        instanceId: 'sc-1',
        status: 'completed',
      });
    }
    store.transitionIdleCaseToWaiting({
      caseId: v6Room.caseId,
      segment: 2,
      exitFact: buildProtocolExitFact({
        class: 'converged',
        reason: 'consult_gathered',
        anchor: { stage: 'consult' },
      }),
      sourceTag: 'test_settle',
    });

    // (c) close 非法原因令牌归一化为 'manual_close' 并正常关闭
    const revBeforeClose = store.queryCaseStatus(v6Room.caseId)!.revision;
    const closed = store.closeCase({
      requestId: 'close-accept',
      caseId: v6Room.caseId,
      expectedRevision: revBeforeClose,
      reason: 'invalid reason with spaces',
      summary: '采纳交付',
    });
    assert.equal(closed.state, 'closed');
    assert.equal(store.queryCaseStatus(v6Room.caseId)?.reason, 'manual_close');

    // (d) release 允许在 closed Case 对非 unknown 非活跃 Run 调用，并校验 workspaceId
    const closedOld = store.closeCase({
      requestId: 'close-holds-old',
      caseId: started.caseId,
      expectedRevision: refundRes.revision,
      summary: '关闭旧案',
    });
    assert.equal(closedOld.state, 'closed');
    const runDetail = store.queryRunDetail(m1Run)!;
    assert.throws(
      () => store.releaseRun({ requestId: 'rel-bad-ws', runId: m1Run, workspaceId: 'ws-wrong' }),
      (e: unknown) => e instanceof ContractError && e.reason === 'workspace_mismatch',
    );
    const rel = store.releaseRun({
      requestId: 'rel-closed-ok',
      runId: m1Run,
      workspaceId: runDetail.workspaceId!,
      note: '审计确认已停稳',
    });
    assert.equal(rel.releasedRunId, m1Run);
    assert.equal(rel.releasedWorkspaceWrite, false);
  } finally {
    store.close();
  }
});

test('query 10 视图全集：compact 6144B 缩页重算游标、case_detail 末 12 帖、artifact UTF-8 分页、projects 与 reconcile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-views-'));
  const reportFile = path.join(dir, 'utf8-report.txt');
  fs.writeFileSync(reportFile, '你好世界-ABCDEFGHIJ-测试分页内容', 'utf8');
  const store = await openStore(':memory:');

  try {
    const ws = makeWs('C:/RepoViews');
    // 创建 15 个 Case，标题较长以触发 compact 6144B 缩页与游标重算
    const createdCaseIds: string[] = [];
    for (let i = 0; i < 15; i += 1) {
      if (i < 14) {
        const c = store.startMultiMemberCase({
          requestId: `view-case-${i}`,
          instanceId: 'sc-1',
          projectId: 'proj-views',
          projectRoot: 'C:/RepoViews',
          frozenCwd: 'C:/RepoViews',
          workspace: ws,
          now: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
          planInput: {
            template: 'single',
            protocolVersion: PROTOCOL_VERSION,
            title: `Case-${String(i).padStart(2, '0')}-${'长标题填充内容'.repeat(30)}`,
            brief: '测试视图',
            members: [{ id: 'm1', workerId: 'codex-gpt', adapter: 'codex-gpt' }],
          },
        });
        createdCaseIds.push(c.caseId);
        continue;
      }

      // 给最后一个 Case 用 V6 openV6Room 创建并写入持久化 threadId 和 reportPath，并经 mutate_only step 生成 18 条帖子测 case_detail 末 12 帖
      const c = store.openV6Room({
        requestId: `view-case-${i}`,
        instanceId: 'sc-1',
        projectId: 'proj-views',
        projectRoot: 'C:/RepoViews',
        frozenCwd: 'C:/RepoViews',
        workspace: ws,
        now: `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`,
        title: `Case-${String(i).padStart(2, '0')}-${'长标题填充内容'.repeat(30)}`,
        brief: '测试视图',
        policy: null,
        blind: false,
        maxRuns: 8,
        members: [{ id: 'm1', role: 'advisor', profile: 'codex-gpt', adapter: 'codex-gpt', purpose: 'consult', access: 'read' }],
      });
      createdCaseIds.push(c.caseId);
      const rid = c.runIds[0]!;
      store.markBeforeSend({ runId: rid, instanceId: 'sc-1', binding: { threadId: 'thr-codex-14' }, turnId: 'turn-14' });
      const settled = store.settleRunAndAdvanceWithSavepoint({
        runId: rid,
        instanceId: 'sc-1',
        status: 'completed',
        result: { reportPath: reportFile, reportPreview: '预览摘要' },
        delivery: { payload: { summary: '交付' } },
        planAdvance: () => ({
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult' } }),
          },
        }),
      });
      let rev = settled.revision;
      for (let p = 0; p < 16; p += 1) {
        const mut = store.stepV6Room({
          requestId: `pad-post-${p}`,
          caseId: c.caseId,
          expectedRevision: rev,
          extraRuns: 1,
        });
        rev = mut.revision;
      }
    }

    // 1. case_list compact：单页 <= 6144B，翻页收集全 15 个 Case 零漏项零重复！
    const collectedCases: string[] = [];
    let cursor: string | undefined;
    let pageCount = 0;
    do {
      const page = store.queryCaseListView({ projectId: 'proj-views', detail: 'compact', limit: 12, cursor });
      const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
      assert.ok(bytes <= COMPACT_LIST_BYTE_BUDGET, `compact 页字节 ${bytes} 超过 6144B 上限`);
      for (const item of page.cases) collectedCases.push(item.caseId);
      cursor = page.nextCursor ?? undefined;
      pageCount += 1;
    } while (cursor && pageCount < 20);
    assert.ok(pageCount >= 2, '应触发 6144B 缩页拆成多页');
    assert.equal(new Set(collectedCases).size, 15, '缩页重算游标后翻页必须覆盖全 15 个 Case 无漏项');

    // 2. list / status / detail / case_status / case_detail（compact 末 12 帖）
    const targetCaseId = createdCaseIds[14]!;
    const fullDetail = store.queryCaseDetailView(targetCaseId, { afterPostId: 0, limit: 15, detail: 'full' })!;
    const compactDetail = store.queryCaseDetailView(targetCaseId, { afterPostId: 0, limit: 15, detail: 'compact' })!;
    assert.equal(fullDetail.posts.length, 15);
    assert.equal(compactDetail.posts.length, 12);
    assert.deepEqual(
      compactDetail.posts.map((p) => p.id),
      fullDetail.posts.slice(-12).map((p) => p.id),
      'compact 必须精确取当前分页结果末 12 帖',
    );

    const targetRunId = fullDetail.runs[0]!.runId;
    const statusView = store.queryRunStatusView(targetRunId)!;
    assert.equal(statusView.threadId, 'thr-codex-14', '持久化绑定 codex-gpt 应附带 threadId');
    const detailView = store.queryRunDetailView(targetRunId)!;
    assert.equal(detailView.projectId, 'proj-views');

    // 3. artifact UTF-8 字节分页（limit=4..65536）
    const art1 = store.queryArtifactView({ runId: targetRunId, kind: 'report', offset: 0, limit: 12 });
    assert.equal(art1.offset, 0);
    assert.equal(art1.nextOffset, 12);
    assert.equal(art1.hasMore, true);
    const art2 = store.queryArtifactView({ runId: targetRunId, kind: 'report', offset: art1.nextOffset!, limit: 100 });
    assert.equal(art2.hasMore, false);
    assert.equal((art1.content ?? '') + (art2.content ?? ''), '你好世界-ABCDEFGHIJ-测试分页内容');

    // 4. projects（includeActivity）+ request + reconcile
    const projView = store.queryProjectsView({ includeActivity: true });
    assert.equal(projView.projects.length, 1);
    assert.equal(projView.projects[0]!.caseCount, 15);
    assert.equal(projView.activeRuns, 14);
    assert.ok(projView.asOf);

    const reqView = store.queryRequestView('view-case-14');
    assert.equal(reqView?.caseId, targetCaseId);

    const recTarget = store.queryReconcileTarget(targetRunId);
    assert.equal(recTarget.threadId, 'thr-codex-14');
    assert.equal(recTarget.turnId, 'turn-14');
    assert.equal(recTarget.hiddenByBlind, false);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
