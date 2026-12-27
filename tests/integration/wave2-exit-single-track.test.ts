// tests/integration/wave2-exit-single-track.test.ts — Wave 2 退出事实单轨回归（single 首段/恢复段、合法提问、结算中停止、恢复孤儿、历史 exitFact 读升格、闭案空动作/带未释放占位与旧 Sidecar Wait 兼容）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PROTOCOL_EXIT_FACT_KEYS,
  canonicalIntent,
  compileCasePlan,
  parseOvsrAction,
  type CaseStatusSnapshotPort,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { openStore } from '@ovsr/store';
import { buildCompactExit } from '../../packages/mcp/src/wait-validate.ts';
import { buildSingleTemplateSettlementPlan } from '../../packages/sidecar/src/case-advance-single.ts';

function makeWs(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/');
  const key = `git:${norm.toLowerCase()}`;
  return { cwd: norm, checkoutRoot: norm, checkoutKey: key, repoKey: `${key}/.git`, cwdRel: '.', gitState: 'git' };
}

test('Wave 2：single 首段完成、合法提问、结算中停止、pause/close 与 recover() 全写路径唯一落盘 exit（零旧 exitFact）', async () => {
  const store = await openStore(':memory:');
  try {
    // 1. 首段完成 -> deliveryPostId 入 anchor，闭案建议动作恒为 []，控制帖无 exitFact
    const sOk = store.startCase({
      requestId: 'w2-ok',
      instanceId: 'sc-w2',
      projectId: 'proj-w2',
      projectRoot: 'C:/W2/ok',
      frozenCwd: 'C:/W2/ok',
      workspace: makeWs('C:/W2/ok'),
      title: 'w2 ok',
      brief: 'w2 ok',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'w2 ok' }),
    });
    const resOk = store.commitRunSettlementAndAdvance({
      runId: sOk.runId,
      instanceId: 'sc-w2',
      status: 'completed',
      deliveryPayload: { summary: 'ok summary' },
    });
    const detailOk = store.queryCaseDetail(sOk.caseId)!;
    const deliveryOk = detailOk.posts.find((p) => p.kind === 'delivery')!;
    const ctrlOk = detailOk.posts.find((p) => p.kind === 'control' && p.payload['source'] === 'settlement')!;
    assert.equal('exitFact' in ctrlOk.payload, false);
    assert.equal('exitFact' in (ctrlOk.receipt ?? {}), false);
    assert.deepEqual(Object.keys(ctrlOk.payload['exit'] as object).sort(), [...PROTOCOL_EXIT_FACT_KEYS].sort());
    assert.deepEqual(resOk.exit.anchor, { stage: 'single', sourceRunId: sOk.runId, deliveryPostId: deliveryOk.id });
    assert.deepEqual(resOk.exit.suggestedActions, []);
    assert.deepEqual(store.queryCaseStatus(sOk.caseId)?.exit?.suggestedActions, []);
    assert.deepEqual(store.queryBoardCaseDetail(sOk.caseId)?.exit?.suggestedActions, []);

    // 2. 合法 ask_human -> 先插 question 帖拿真实 ID 锚入 questionPostIds & askerMemberIds，不挂归档 deliveryPostId
    const sAsk = store.startCase({
      requestId: 'w2-ask',
      instanceId: 'sc-w2',
      projectId: 'proj-w2',
      projectRoot: 'C:/W2/ask',
      frozenCwd: 'C:/W2/ask',
      workspace: makeWs('C:/W2/ask'),
      title: 'w2 ask',
      brief: 'w2 ask',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'w2 ask' }),
    });
    const resAsk = store.commitRunSettlementAndAdvance({
      runId: sAsk.runId,
      instanceId: 'sc-w2',
      status: 'completed',
      ovsrAction: { action: 'ask_human', question: '请二选一', options: ['甲', '乙'], valid: true },
      deliveryPayload: { summary: 'ask archive' },
    });
    const detailAsk = store.queryCaseDetail(sAsk.caseId)!;
    const qPost = detailAsk.posts.find((p) => p.kind === 'question')!;
    assert.ok(qPost);
    assert.deepEqual(resAsk.exit.anchor, {
      stage: 'single',
      sourceRunId: sAsk.runId,
      questionPostIds: [qPost.id],
      askerMemberIds: ['m1'],
    });
    assert.deepEqual(resAsk.exit.suggestedActions, ['resume', 'close']);

    // 3. 结算中停止 -> stoppedDuringSettlement 置外围 payload，exit 仅 3 白名单键且不挂归档 deliveryPostId
    const sStop = store.startCase({
      requestId: 'w2-stop',
      instanceId: 'sc-w2',
      projectId: 'proj-w2',
      projectRoot: 'C:/W2/stop',
      frozenCwd: 'C:/W2/stop',
      workspace: makeWs('C:/W2/stop'),
      title: 'w2 stop',
      brief: 'w2 stop',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'w2 stop' }),
    });
    const resStop = store.commitRunSettlementAndAdvance({
      runId: sStop.runId,
      instanceId: 'sc-w2',
      status: 'failed',
      reason: 'driver_err',
      stoppedDuringSettlement: true,
      deliveryPayload: { summary: 'stopped archive' },
    });
    assert.equal(resStop.exit.class, 'interrupted');
    assert.equal(resStop.exit.reason, 'stopped_during_settlement');
    assert.deepEqual(resStop.exit.anchor, { stage: 'single', sourceRunId: sStop.runId });
    const detailStop = store.queryCaseDetail(sStop.caseId)!;
    const ctrlStop = detailStop.posts.find((p) => p.kind === 'control' && p.payload['source'] === 'settlement')!;
    assert.equal(ctrlStop.payload['stoppedDuringSettlement'], true);
    assert.equal('exitFact' in ctrlStop.payload, false);
    assert.equal('exitFact' in (ctrlStop.receipt ?? {}), false);

    // pauseCase & closeCase 停写旧 exitFact 且 closeCase 统一使用 resolveLatestCaseTurnStage
    store.pauseCase({ requestId: 'w2-pause', caseId: sStop.caseId, expectedRevision: resStop.revision, reason: 'hold' });
    const afterPause = store.queryCaseDetail(sStop.caseId)!;
    const pauseCtrl = afterPause.posts.find((p) => p.requestId === 'w2-pause')!;
    assert.equal('exitFact' in pauseCtrl.payload, false);
    assert.equal('exitFact' in (pauseCtrl.receipt ?? {}), false);
    assert.equal((pauseCtrl.payload['exit'] as { anchor?: { stage?: string } })?.anchor?.stage, 'single');

    store.closeCase({ requestId: 'w2-close', caseId: sStop.caseId, expectedRevision: afterPause.revision });
    const afterClose = store.queryCaseDetail(sStop.caseId)!;
    const closeCtrl = afterClose.posts.find((p) => p.requestId === 'w2-close')!;
    assert.equal('exitFact' in closeCtrl.payload, false);
    assert.equal('exitFact' in (closeCtrl.receipt ?? {}), false);
    assert.equal((closeCtrl.payload['exit'] as { anchor?: { stage?: string } })?.anchor?.stage, 'single');
    assert.deepEqual(afterClose.exit?.suggestedActions, []);

    // 4. recover() 孤儿恢复：payload_json 与 receipt_json 均停写旧 exitFact，唯一落盘 exit
    const sOrphan = store.startCase({
      requestId: 'w2-orphan',
      instanceId: 'sc-old-dead',
      projectId: 'proj-w2',
      projectRoot: 'C:/W2/orphan',
      frozenCwd: 'C:/W2/orphan',
      workspace: makeWs('C:/W2/orphan'),
      title: 'w2 orphan',
      brief: 'w2 orphan',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'w2 orphan' }),
    });
    const rec = store.recover({ instanceId: 'sc-w2' });
    assert.ok(rec.recoveredRunIds.includes(sOrphan.runId));
    const detailOrphan = store.queryCaseDetail(sOrphan.caseId)!;
    const recCtrl = detailOrphan.posts.find((p) => p.kind === 'control' && p.payload['source'] === 'recover')!;
    assert.equal('exitFact' in recCtrl.payload, false);
    assert.equal('exitFact' in (recCtrl.receipt ?? {}), false);
    assert.deepEqual(recCtrl.payload['exit'], {
      class: 'fault',
      reason: 'handle_lost',
      anchor: { stage: 'single', sourceRunId: sOrphan.runId },
    });
    assert.deepEqual(detailOrphan.exit?.suggestedActions, ['release', 'resume', 'close']);
  } finally {
    store.close();
  }
});

test('Wave 2：single 恢复段（segment >= 2）有效返工落 waiting+converged+single_completed 保留动作，归档交付绝不污染 anchor.deliveryPostId', async () => {
  const store = await openStore(':memory:');
  try {
    const s = store.startCase({
      requestId: 'w2-r-start',
      instanceId: 'sc-w2',
      projectId: 'proj-w2',
      projectRoot: 'C:/W2/rework',
      frozenCwd: 'C:/W2/rework',
      workspace: makeWs('C:/W2/rework'),
      title: 'w2 rework',
      brief: 'w2 rework',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      maxRuns: 5,
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'w2 rework' }),
    });
    const s1 = store.commitRunSettlementAndAdvance({
      runId: s.runId,
      instanceId: 'sc-w2',
      status: 'completed',
      ovsrAction: { action: 'ask_human', question: '请指示返工', valid: true },
      deliveryPayload: { summary: 's1' },
    });

    const singlePlan = compileCasePlan({
      template: 'single',
      brief: 'w2 rework',
      members: [{ id: 'm1', role: 'worker', workerId: 'agy-acp', access: 'write' }],
      maxRuns: 5,
    });

    // 1. 恢复返工遇 rework_no_change（归档交付 effective: false）-> anchor 不含 deliveryPostId
    const res1 = store.resumeCase({
      requestId: 'w2-r-seg2',
      caseId: s.caseId,
      expectedRevision: s1.revision,
      next: 'continue',
      message: '请返工',
      buildReserveInput: ({ caseId, segment }) => ({
        caseId,
        segment,
        instanceId: 'sc-w2',
        kind: 'resume',
        stage: 'rework',
        triggerPost: { kind: 'note', toMembers: ['m1'], payload: { kind: 'rework' } },
        runs: [{
          memberId: 'm1',
          adapter: 'agy-acp',
          purpose: 'rework',
          access: 'write',
          turnContext: { stage: 'rework', cycle: 1 },
        }],
      }),
    });
    const r2Id = res1.runIds![0]!;
    const run2Detail = store.queryRunDetail(r2Id)!;
    const planNoChange = buildSingleTemplateSettlementPlan(
      {
        store,
        plan: singlePlan,
        onPendingHandover: () => {},
        caseDetail: store.queryCaseDetail(s.caseId)!,
        runDetail: run2Detail,
        effectiveStatus: 'completed',
        effectiveReason: null,
        summary: 'no change',
        preview: 'no change',
        artifactPath: null,
        reviewBasis: { kind: 'frozen', filesPath: 'C:/W2/rework/files.json', diffPath: 'C:/W2/rework/diff.patch', hasChanges: false, changedCount: 0, addedCount: 0, deletedCount: 0 },
        sameAsPreviousDelivery: false,
        parsedAction: parseOvsrAction('已完成'),
      },
      { stage: 'rework', cycle: 1 },
      undefined,
    );
    const settledNoChange = store.settleRunAndAdvanceWithSavepoint({
      runId: r2Id,
      instanceId: 'sc-w2',
      status: 'completed',
      delivery: planNoChange.delivery,
      planAdvance: planNoChange.planAdvance,
    });
    assert.equal(settledNoChange.exitFact?.reason, 'rework_no_change');
    assert.equal(settledNoChange.exitFact?.anchor.deliveryPostId, undefined, '归档交付不得落入 anchor.deliveryPostId');
    assert.equal(settledNoChange.currentV, 0);

    // 2. 恢复返工有效交付 -> waiting + converged + single_completed，带有效 deliveryPostId 且保留 ['close', 'resume']
    const res2 = store.resumeCase({
      requestId: 'w2-r-seg3',
      caseId: s.caseId,
      expectedRevision: settledNoChange.revision,
      next: 'rework',
      message: '再次返工',
      buildReserveInput: ({ caseId, segment }) => ({
        caseId,
        segment,
        instanceId: 'sc-w2',
        kind: 'resume',
        stage: 'rework',
        triggerPost: { kind: 'note', toMembers: ['m1'], payload: { kind: 'rework' } },
        runs: [{
          memberId: 'm1',
          adapter: 'agy-acp',
          purpose: 'rework',
          access: 'write',
          turnContext: { stage: 'rework', cycle: 2 },
        }],
      }),
    });
    const r3Id = res2.runIds![0]!;
    const run3Detail = store.queryRunDetail(r3Id)!;
    const planOk = buildSingleTemplateSettlementPlan(
      {
        store,
        plan: singlePlan,
        onPendingHandover: () => {},
        caseDetail: store.queryCaseDetail(s.caseId)!,
        runDetail: run3Detail,
        effectiveStatus: 'completed',
        effectiveReason: null,
        summary: 'rework changed',
        preview: 'rework changed',
        artifactPath: null,
        reviewBasis: { kind: 'frozen', filesPath: 'C:/W2/rework/files2.json', diffPath: 'C:/W2/rework/diff2.patch', hasChanges: true, changedCount: 1, addedCount: 0, deletedCount: 0 },
        sameAsPreviousDelivery: false,
        parsedAction: parseOvsrAction('已完成\n\n```ovsr-action\n{"action":"complete","outcome":"changed"}\n```'),
      },
      { stage: 'rework', cycle: 2 },
      undefined,
    );
    const settledOk = store.settleRunAndAdvanceWithSavepoint({
      runId: r3Id,
      instanceId: 'sc-w2',
      status: 'completed',
      delivery: planOk.delivery,
      planAdvance: planOk.planAdvance,
    });
    assert.equal(settledOk.caseState, 'waiting');
    assert.equal(settledOk.exitFact?.class, 'converged');
    assert.equal(settledOk.exitFact?.reason, 'single_completed');
    assert.equal(settledOk.exitFact?.anchor.deliveryPostId, settledOk.deliveryPostId);
    assert.equal(settledOk.currentV, settledOk.deliveryPostId);
    const stWaitingConverged = store.queryCaseStatus(s.caseId)!;
    assert.deepEqual(
      stWaitingConverged.exit?.suggestedActions,
      ['close', 'resume'],
      'waiting + converged + single_completed 严禁误清空建议动作',
    );
    assert.deepEqual(store.queryBoardCaseDetail(s.caseId)?.exit?.suggestedActions, ['close', 'resume']);
  } finally {
    store.close();
  }
});

test('Wave 2：历史 exitFact 读升格不回写 SQLite（queryRequest 保原始回执）、闭案带 unresolvedRunIds 仅返 release 与旧 Sidecar buildCompactExit 兼容', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w2-legacy-'));
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  try {
    const init = await openStore(dbPath);
    init.close();

    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(dbPath);
    const now = '2026-01-01T00:00:00.000Z';

    // 1. 历史仅含旧 exitFact 的 waiting Case
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
       VALUES ('case-old-ef', 'single', 'proj-old', ?, 'Legacy ExitFact', 'brief', '{}', '[]', 'waiting', 'run_failed', 2, 1, 0, '{}', 0, 0, ?, ?)`,
    ).run(dir, now, now);
    const origPayload = JSON.stringify({ action: 'pause', exitFact: { v: 1, exitClass: 'fault', reason: 'run_failed', triggerRunId: 'run-old-1' } });
    const origReceipt = JSON.stringify({ caseId: 'case-old-ef', state: 'waiting', revision: 2, exitFact: { v: 1, exitClass: 'fault', reason: 'run_failed', triggerRunId: 'run-old-1' } });
    rawDb.prepare(
      `INSERT INTO posts (case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
       VALUES ('case-old-ef', 1, 'control', 'req-old-ef', ?, ?, ?)`,
    ).run(origPayload, origReceipt, now);

    // 2. 已闭案但含未释放 unknown 占位的 Case（历史脏态/强制闭案场景）
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES ('case-closed-unk', 'single', 'proj-old', ?, 'Closed With Unresolved', 'brief', '{}', '[]', 'closed', 'single_completed', 2, 1, 0, '{}', 0, 0, ?, ?, ?)`,
    ).run(dir, now, now, now);
    rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, member_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, reason, send_state, created_at, updated_at, ended_at, released_at)
       VALUES ('run-closed-unk', 'case-closed-unk', 1, 'm1', 'agy-acp', 'consult', 'read', 'sc-old', '{}', '{}', '{}', 'unknown', 'handle_lost', 'bound', ?, ?, ?, NULL)`,
    ).run(now, now, now);

    // 3. 历史计数式 current_v=1（post 1 为 control 帖而非 delivery 帖）不得误升格为 deliveryPostId: 1
    rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES ('case-legacy-cnt', 'single', 'proj-old', ?, 'Legacy Counter V', 'brief', '{}', '[]', 'closed', 'single_completed', 2, 1, 0, '{}', 1, 1, ?, ?, ?)`,
    ).run(dir, now, now, now);
    rawDb.prepare(
      `INSERT INTO posts (id, case_id, segment, kind, from_member, payload_json, created_at)
       VALUES (50, 'case-legacy-cnt', 1, 'delivery', 'm1', '{"effective":true}', ?)`,
    ).run(now);
    rawDb.close();

    const store = await openStore(dbPath);
    try {
      // 历史 exitFact 在读边界升格为单轨 ProtocolExitEnvelope + 只读别名
      const stOld = store.queryCaseStatus('case-old-ef')!;
      assert.equal(stOld.exit?.class, 'fault');
      assert.equal(stOld.exit?.exitClass, 'fault');
      assert.equal(stOld.exit?.triggerRunId, 'run-old-1');
      assert.deepEqual(stOld.exit?.anchor, { stage: 'single', sourceRunId: 'run-old-1' });
      assert.deepEqual(stOld.exit?.suggestedActions, ['resume', 'close']);

      // queryRequest 保持原始回执只读语义，绝不改写历史 SQLite JSON
      const reqView = store.queryRequest('req-old-ef')!;
      assert.equal((reqView.receipt['exitFact'] as { reason?: string })?.reason, 'run_failed');
      assert.equal('exit' in reqView.receipt, false);

      // 闭案带 unresolvedRunIds：保留 unresolvedRunIds 且仅返 ['release']（绝不返 close/resume）
      const stClosedUnk = store.queryCaseStatus('case-closed-unk')!;
      assert.deepEqual(stClosedUnk.unresolvedRunIds, ['run-closed-unk']);
      assert.deepEqual(stClosedUnk.exit?.unresolvedRunIds, ['run-closed-unk']);
      assert.deepEqual(stClosedUnk.exit?.suggestedActions, ['release']);
      const boardClosedUnk = store.queryBoardCaseDetail('case-closed-unk')!;
      assert.deepEqual(boardClosedUnk.exit?.unresolvedRunIds, ['run-closed-unk']);
      assert.deepEqual(boardClosedUnk.exit?.suggestedActions, ['release']);

      // buildCompactExit 读边界兼容同 ipcMajor 旧 Sidecar：字符串锚点、retry -> resume、剔 query_detail
      const legacySnap = {
        caseId: 'case-legacy-sc',
        template: 'single',
        projectId: 'p',
        projectRoot: dir,
        title: 't',
        state: 'waiting',
        reason: 'run_failed',
        revision: 2,
        segment: 1,
        remainingRuns: 0,
        currentV: 0,
        currentQ: 0,
        activeRunCount: 0,
        unresolvedRunIds: [],
        exit: {
          exitClass: 'fault',
          reason: 'run_failed',
          anchor: 'case-legacy-sc.s1',
          suggestedActions: ['query_detail', 'retry', 'close'],
        },
        createdAt: now,
        updatedAt: now,
        closedAt: null,
      } as unknown as CaseStatusSnapshotPort;
      const compactLegacy = buildCompactExit(legacySnap, 'case-legacy-sc.s1');
      assert.deepEqual(compactLegacy, {
        class: 'fault',
        reason: 'run_failed',
        anchor: 'case-legacy-sc.s1',
        suggestedActions: ['resume', 'close'],
      });

      // 混合版本旧 Sidecar 闭案快照：无未释放 Run 省略动作键，有未释放 Run 仅返 ['release']
      const legacyClosedClean = {
        ...legacySnap,
        state: 'closed',
        reason: 'single_completed',
        unresolvedRunIds: [],
        exit: {
          class: 'converged',
          exitClass: 'converged',
          reason: 'single_completed',
          anchor: { stage: 'single' },
          suggestedActions: ['close', 'resume'],
        },
      } as unknown as CaseStatusSnapshotPort;
      const compactClosedClean = buildCompactExit(legacyClosedClean, 'case-legacy-sc.s1');
      assert.equal('suggestedActions' in (compactClosedClean ?? {}), false);

      const legacyClosedUnresolved = {
        ...legacyClosedClean,
        unresolvedRunIds: ['run-old-unk'],
        exit: {
          class: 'converged',
          exitClass: 'converged',
          reason: 'single_completed',
          anchor: { stage: 'single' },
          suggestedActions: ['release', 'close', 'resume'],
        },
      } as unknown as CaseStatusSnapshotPort;
      assert.deepEqual(buildCompactExit(legacyClosedUnresolved, 'case-legacy-sc.s1')?.suggestedActions, [
        'release',
      ]);

      // 历史计数式 current_v=1 必须解析到真实有效 delivery 帖（50），且不存在有效 question 时省略 solicitPostId
      const stLegacyCnt = store.queryCaseStatus('case-legacy-cnt')!;
      assert.equal(stLegacyCnt.exit?.anchor.deliveryPostId, 50);
      assert.equal(stLegacyCnt.exit?.anchor.solicitPostId, undefined);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
