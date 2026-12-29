// tests/unit/store/v6-worker-lifecycle-assertions.test.ts — P1#7 / P1#8 与 7 处行为断言补强回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  buildProtocolExitFact,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { openStore } from '@ovsr/store';

function makeWs(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/');
  return {
    cwd: norm,
    cwdRel: '.',
    checkoutRoot: norm,
    checkoutKey: `git:${norm.toLowerCase()}`,
    repoKey: `repo:${norm.toLowerCase()}`,
    gitState: 'git',
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P1#7 / P1#8：同一步 step({ publish:true, next:"rework" }) 锚定新广播单次升 rev；launch 缺 instanceId / 空批次整笔回滚', async () => {
  const dir = makeTempDir('ovsr-v6-rework3-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  try {
    const ws = makeWs(dir);
    const vl = store.openV6Room({
      requestId: 'req-p1-7-open',
      instanceId: 'sc-1',
      projectId: 'proj-r3',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      brief: '实现并盲审后同事务公开返工',
      policy: 'verify_loop',
      maxRuns: 12,
      maxReworks: 2,
      members: [
        { id: 'author', role: 'author', access: 'write', profile: 'codex-gpt', adapter: 'codex-gpt' },
        { id: 'rev1', role: 'reviewer', access: 'read', profile: 'agy-acp', adapter: 'agy-acp' },
      ],
    });
    const advRes = store.settleRunAndAdvanceWithSavepoint({
      runId: vl.runIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      delivery: { payload: { text: 'V1 交付' } },
      planAdvance: ({ deliveryPostId }) => ({
        reserve: {
          kind: 'solicit',
          stage: 'review',
          independentReview: true,
          setCurrentQ: true,
          deliveryPostId: deliveryPostId!,
          triggerPost: {
            kind: 'question',
            toMembers: ['rev1'],
            payload: { kind: 'solicit', stage: 'review', independentReview: true, deliveryPostId, cycle: 0 },
          },
          runs: [
            {
              memberId: 'rev1',
              adapter: 'agy-acp',
              purpose: 'review',
              access: 'read',
              turnContext: { stage: 'review', deliveryPostId: deliveryPostId!, cycle: 0 },
            },
          ],
        },
      }),
    });
    const deliveryPostId = advRes.deliveryPostId!;
    const q1 = advRes.currentQ;
    store.settleRunAndAdvanceWithSavepoint({
      runId: advRes.reservedRunIds[0]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: q1, payload: { verdict: 'changes_requested', text: '需修复边界条件' } },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'needs_ruling',
            reason: 'blind_review_pending',
            anchor: { stage: 'review', deliveryPostId, solicitPostId: q1, cycle: 0 },
          }),
        },
      }),
    });

    const beforeStatus = store.queryCaseStatus(vl.caseId)!;

    // P1#8a：launch 缺少 instanceId 必抛 INVALID_INPUT 且整笔回滚
    assert.throws(
      () =>
        store.stepV6Room({
          requestId: 'req-p1-8-no-inst',
          caseId: vl.caseId,
          expectedRevision: beforeStatus.revision,
          publish: true,
          next: 'rework',
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'instance_id_required',
    );
    assert.equal(store.queryCaseStatus(vl.caseId)!.state, 'waiting');
    assert.equal(store.queryCaseStatus(vl.caseId)!.revision, beforeStatus.revision);
    assert.equal(store.queryCaseStatus(vl.caseId)!.segment, beforeStatus.segment);

    // P1#8b：launch 预留空批次（buildReserveInput 返回 null / runs:[]）必抛 INVALID_INPUT 且整笔回滚
    assert.throws(
      () =>
        store.stepV6Room({
          requestId: 'req-p1-8-empty-batch',
          caseId: vl.caseId,
          expectedRevision: beforeStatus.revision,
          instanceId: 'sc-1',
          publish: true,
          next: 'rework',
          buildReserveInput: () => null,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'empty_launch_reservation',
    );
    assert.equal(store.queryCaseStatus(vl.caseId)!.state, 'waiting');
    assert.equal(store.queryCaseStatus(vl.caseId)!.revision, beforeStatus.revision);

    // P1#7：同一步 step({ publish: true, next: 'rework', instanceId }) 公开新广播并锚定返工，且仅递增一次 revision
    const pubRework = store.stepV6Room({
      requestId: 'req-p1-7-pub-rework',
      caseId: vl.caseId,
      expectedRevision: beforeStatus.revision,
      instanceId: 'sc-1',
      publish: true,
      next: 'rework',
      message: '请按审校意见修复',
    });
    assert.equal(pubRework.executed, true);
    assert.equal(pubRework.revision, beforeStatus.revision + 1, '整笔事务仅递增一次 revision');
    assert.ok(pubRework.broadcastPostId && pubRework.broadcastPostId > 0);
    assert.equal(pubRework.runIds?.length, 1);
    const reworkRun = store.queryRunDetail(pubRework.runIds![0]!, 'internal_gather')!;
    assert.equal(reworkRun.memberId, 'author');
    assert.equal(reworkRun.access, 'write');
    assert.equal(reworkRun.input['broadcastPostId'], pubRework.broadcastPostId);
    const tc = reworkRun.input['turnContext'] as Record<string, unknown>;
    assert.equal(tc['stage'], 'rework');
    assert.equal(tc['solicitPostId'], q1);
    assert.equal(tc['broadcastPostId'], pubRework.broadcastPostId);
    assert.equal(tc['deliveryPostId'], deliveryPostId);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P2#12 补强 7 处行为断言：写单发清 owner_case_id、二次借入冲突、stop(workerId) 定稿冻结、同实例未释放零豁免、离房跨案验键、旧 reply 归档与 unresolved 派生/房内 release', async () => {
  const dir = makeTempDir('ovsr-v6-rework4-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  try {
    const ws = makeWs(dir);

    // 1. 写单发自动退役清 workspaces.owner_case_id 与 writer_run_id
    const writeOneshot = store.createWorkerDispatch({
      requestId: 'req-w-oneshot-write',
      instanceId: 'sc-1',
      projectId: 'proj-r4',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '写单发',
      brief: '修一处 bug',
      profile: 'codex-gpt',
      adapter: 'codex-gpt',
      purpose: 'implement',
      access: 'write',
      keep: false,
    });
    const ro1 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const wsBefore = ro1
        .prepare(`SELECT owner_case_id, writer_run_id FROM workspaces WHERE checkout_key = ?`)
        .get(ws.checkoutKey) as { owner_case_id: string | null; writer_run_id: string | null };
      assert.equal(wsBefore.owner_case_id, writeOneshot.workerId);
      assert.equal(wsBefore.writer_run_id, writeOneshot.runId);
    } finally {
      ro1.close();
    }
    store.commitRunSettlementAndAdvance({
      runId: writeOneshot.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: 'done' },
    });
    const ro2 = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const wsAfter = ro2
        .prepare(`SELECT owner_case_id, writer_run_id FROM workspaces WHERE checkout_key = ?`)
        .get(ws.checkoutKey) as { owner_case_id: string | null; writer_run_id: string | null };
      assert.equal(wsAfter.owner_case_id, null, '写单发自动退役后必须清空 owner_case_id');
      assert.equal(wsAfter.writer_run_id, null);
    } finally {
      ro2.close();
    }

    // 2. stop(workerId) 定稿后出现新 Run，用原 requestId 重放仍冻结旧目标（不含新 Run）
    const pWrk = store.createWorkerDispatch({
      requestId: 'req-p4-wrk',
      instanceId: 'sc-1',
      projectId: 'proj-r4',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '持久 Codex',
      brief: '第一轮',
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      purpose: 'research',
      access: 'read',
      keep: true,
    });
    const stopRes = store.reserveStopControl({
      requestId: 'req-stop-freeze',
      workerId: pWrk.workerId,
      reason: 'stop_first',
    });
    assert.deepEqual(stopRes.targetRunIds, [pWrk.runId]);
    store.finalizeStopControl({
      postId: stopRes.postId,
      requestId: 'req-stop-freeze',
      receipt: { stopped: true, targetRunIds: [pWrk.runId] },
    });
    store.commitRunSettlementAndAdvance({
      runId: pWrk.runId,
      instanceId: 'sc-1',
      status: 'cancelled',
      reason: 'manual_stop',
    });
    const secondTurn = store.continueWorkerDispatch({
      requestId: 'req-p4-wrk-turn2',
      instanceId: 'sc-1',
      workerId: pWrk.workerId,
      brief: '第二轮',
      frozenCwd: dir,
      workspace: ws,
      sessionKey: 'codex-thread:thr-p4-1',
      threadId: 'thr-p4-1',
    });
    const stopReplayAfterNewRun = store.reserveStopControl({
      requestId: 'req-stop-freeze',
      workerId: pWrk.workerId,
      reason: 'stop_first',
    });
    assert.equal(stopReplayAfterNewRun.replayed, true);
    assert.equal(stopReplayAfterNewRun.pending, false);
    assert.deepEqual(stopReplayAfterNewRun.targetRunIds, [pWrk.runId], '定稿重放必须严格冻结旧目标不含新 Run');

    // 3. 同实例未释放行零豁免（直测 session-keys 步骤 2）：即使透传相同 workerInstanceId，
    // 只要存在 released_at IS NULL 的活跃占用行，reserveKeys 仍必须抛 BUSY/session_busy（零豁免）
    const probeWrk = store.createWorkerDispatch({
      requestId: 'req-probe-same-instance',
      instanceId: 'sc-1',
      projectId: 'proj-r4',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      title: '探测同实例未释放零豁免',
      brief: '探测同实例未释放零豁免',
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      keep: false,
      purpose: 'research',
      access: 'read',
    });
    assert.throws(
      () =>
        store.reserveKeys({
          runId: probeWrk.runId,
          instanceId: 'sc-1',
          sessionKey: 'codex-thread:thr-p4-1',
          workerInstanceId: pWrk.workerId,
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'session_busy' &&
        err.details?.['threadId'] === 'thr-p4-1',
      '同 workerInstanceId 遇未释放活跃行必须零豁免报 BUSY/session_busy 且携带冲突 threadId',
    );
    store.commitRunSettlementAndAdvance({
      runId: probeWrk.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: 'probe done' },
    });

    store.commitRunSettlementAndAdvance({
      runId: secondTurn.runId,
      instanceId: 'sc-1',
      status: 'completed',
      bindingPatch: { threadId: 'thr-p4-1' },
      result: { summary: 'ok' },
    });

    // 4. 第二次借入冲突：已租入 Room A 的持久 Worker 不可被 Room B 借入（报 BUSY/worker_leased 且含 Room A）
    const roomA = store.openV6Room({
      requestId: 'req-room-a',
      instanceId: 'sc-1',
      projectId: 'proj-r4',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: ws,
      brief: 'Room A',
      policy: null,
      blind: false,
      members: [
        { id: 'm1', profile: 'agy-acp', adapter: 'agy-acp' },
        { id: 'adv', role: 'advisor', borrowWorkerId: pWrk.workerId },
      ],
    });
    assert.throws(
      () =>
        store.openV6Room({
          requestId: 'req-room-b-clash',
          instanceId: 'sc-1',
          projectId: 'proj-r4',
          projectRoot: dir,
          frozenCwd: dir,
          workspace: ws,
          brief: 'Room B 二次借入',
          policy: null,
          blind: false,
          members: [{ id: 'advB', role: 'advisor', borrowWorkerId: pWrk.workerId }],
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'worker_leased' &&
        Array.isArray(err.details?.['conflictingCaseIds']) &&
        (err.details['conflictingCaseIds'] as string[]).includes(roomA.caseId),
    );

    // 5–7. 房内绑定线程 + 旧 reply 归档 supersededReply + unresolved 派生/房内 release + 离房跨案续问验键
    const roomADetail = store.queryCaseDetail(roomA.caseId, { viewer: 'internal_gather' })!;
    const roomAM1Run = roomADetail.runs.find((r) => r.memberId === 'm1')!;
    const roomAAdvRun = roomADetail.runs.find((r) => r.memberId === 'adv')!;
    const qA = roomA.solicitPostId!;

    const firstReplySettle = store.settleRunAndAdvanceWithSavepoint({
      runId: roomAM1Run.runId,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: qA, payload: { text: 'm1 初版答卷' } },
    });
    const oldReplyId = firstReplySettle.replyPostId!;
    assert.ok(oldReplyId > 0);

    store.settleRunAndAdvanceWithSavepoint({
      runId: roomAAdvRun.runId,
      instanceId: 'sc-1',
      status: 'unknown',
      reason: 'stop_unsettled',
      bindingPatch: { threadId: 'thr-bound-in-room-a' },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'fault',
            reason: 'run_unknown',
            anchor: { stage: 'consult', solicitPostId: qA },
          }),
        },
      }),
    });

    // 7. V6 Worker unresolved 派生与房内 release
    const unresolvedView = store.queryWorkersView({ state: 'unresolved' });
    assert.equal(unresolvedView.workers.length, 1);
    assert.equal(unresolvedView.workers[0]!.workerId, pWrk.workerId);
    assert.equal(unresolvedView.workers[0]!.runtimeState, 'unresolved');
    assert.deepEqual(unresolvedView.workers[0]!.unresolvedRunIds, [roomAAdvRun.runId]);

    assert.throws(
      () => store.closeCase({ requestId: 'req-close-room-a-unk', caseId: roomA.caseId }),
      (err: unknown) => err instanceof ContractError && err.reason === 'unresolved_runs',
    );
    const relRes = store.releaseRun({ requestId: 'req-rel-in-room', runId: roomAAdvRun.runId });
    assert.equal(relRes.releasedRunId, roomAAdvRun.runId);
    assert.deepEqual(relRes.unresolvedRunIds, []);
    const afterRelView = store.queryWorkersView({ state: 'idle' });
    assert.equal(afterRelView.workers.find((w) => w.workerId === pWrk.workerId)?.runtimeState, 'idle');
    assert.equal(afterRelView.workers.find((w) => w.workerId === pWrk.workerId)?.leasedCaseId, roomA.caseId);

    // 6. 验证正常非盲 next:'continue' 新建 Q2 锚点，并验证旧 Q1 归档原语将同席旧 reply 转为 note(supersededReply:true)
    const revA = store.queryCaseStatus(roomA.caseId)!.revision;
    const stepRerunM1 = store.stepV6Room({
      requestId: 'req-step-rerun-m1',
      caseId: roomA.caseId,
      expectedRevision: revA,
      instanceId: 'sc-1',
      next: 'continue',
      targetMembers: ['m1'],
    });
    const q2AfterContinue = store.queryCaseStatus(roomA.caseId)!.currentQ;
    assert.ok(q2AfterContinue > qA, '非盲 next:"continue" 必须新建独立征询 Q2');
    const secondReplySettle = store.settleRunAndAdvanceWithSavepoint({
      runId: stepRerunM1.runIds![0]!,
      instanceId: 'sc-1',
      status: 'completed',
      reply: { refPostId: qA, payload: { text: '归档原语验证：覆盖旧 Q1 答卷' } },
      planAdvance: () => ({
        transitionToWaiting: {
          exitFact: buildProtocolExitFact({
            class: 'converged',
            reason: 'consult_gathered',
            anchor: { stage: 'consult', solicitPostId: qA },
          }),
        },
      }),
    });
    const newReplyId = secondReplySettle.replyPostId!;
    assert.ok(newReplyId > oldReplyId);
    const roPosts = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const oldPost = roPosts
        .prepare(`SELECT kind, payload_json FROM posts WHERE id = ?`)
        .get(oldReplyId) as { kind: string; payload_json: string };
      const newPost = roPosts
        .prepare(`SELECT kind, payload_json FROM posts WHERE id = ?`)
        .get(newReplyId) as { kind: string; payload_json: string };
      assert.equal(oldPost.kind, 'note');
      const oldPayload = JSON.parse(oldPost.payload_json) as Record<string, unknown>;
      assert.equal(oldPayload['supersededReply'], true);
      assert.equal(oldPayload['supersededByRunId'], stepRerunM1.runIds![0]);
      assert.equal(newPost.kind, 'reply');
    } finally {
      roPosts.close();
    }

    // 5. 移除借入席但保持 Room A 未关闭（waiting），验证 session-keys 步骤 3 真正扫描未闭房历史行：
    //    - 异 Worker 抢占房内历史已释放线程键 -> 必被 BUSY/session_busy 拦截；
    //    - 原同 workerInstanceId 离房跨案续问携带该已释放线程键 -> 显式豁免放行并产出新 Run
    const revBeforeDetach = store.queryCaseStatus(roomA.caseId)!.revision;
    const detachAdv = store.stepV6Room({
      requestId: 'req-detach-adv-keep-room-open',
      caseId: roomA.caseId,
      expectedRevision: revBeforeDetach,
      removeMembers: ['adv'],
    });
    assert.equal(detachAdv.executed, false);
    assert.equal(store.queryCaseStatus(roomA.caseId)!.state, 'waiting', 'Room A 保持未关闭以真正命中步骤 3');

    assert.throws(
      () =>
        store.createWorkerDispatch({
          requestId: 'req-other-worker-steal-room-a-thread',
          instanceId: 'sc-1',
          projectId: 'proj-r4',
          projectRoot: dir,
          frozenCwd: dir,
          workspace: ws,
          title: '异 Worker 抢占未闭房已释放线程',
          brief: '异 Worker 抢占未闭房已释放线程',
          profile: 'gpt-expert',
          adapter: 'codex-gpt',
          keep: false,
          purpose: 'research',
          access: 'read',
          sessionKey: 'codex-thread:thr-bound-in-room-a',
          threadId: 'thr-bound-in-room-a',
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'session_busy',
      '未闭 Room A 的历史已释放线程对异 Worker 仍报 BUSY/session_busy',
    );

    const crossRoomContinue = store.continueWorkerDispatch({
      requestId: 'req-post-leave-continue',
      instanceId: 'sc-1',
      workerId: pWrk.workerId,
      brief: '离房后续问未闭房已释放线程',
      frozenCwd: dir,
      workspace: ws,
      sessionKey: 'codex-thread:thr-bound-in-room-a',
      threadId: 'thr-bound-in-room-a',
    });
    assert.equal(crossRoomContinue.workerId, pWrk.workerId);
    assert.ok(crossRoomContinue.runId.length > 0);
    store.commitRunSettlementAndAdvance({
      runId: crossRoomContinue.runId,
      instanceId: 'sc-1',
      status: 'completed',
      result: { summary: '续问完成' },
    });
    store.closeCase({ requestId: 'req-close-room-a-ok', caseId: roomA.caseId });
    assert.equal(
      store.retireWorker({ requestId: 'req-retire-p4-final', workerId: pWrk.workerId }).state,
      'closed',
    );
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
