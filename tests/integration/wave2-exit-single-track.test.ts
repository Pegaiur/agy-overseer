// tests/integration/wave2-exit-single-track.test.ts — Wave 2 退出事实单轨回归（single 首段/恢复段、合法提问、结算中停止、恢复孤儿、历史 exitFact 读升格、闭案空动作/带未释放占位与旧 Sidecar Wait 兼容）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PROTOCOL_EXIT_FACT_KEYS,
  PROTOCOL_VERSION,
  buildProtocolExitFact,
  canonicalIntent,
  compileCasePlan,
  parseOvsrAction,
  type CaseStatusSnapshotPort,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { openStore, resolveCaseSelectedReportsSafe } from '@ovsr/store';
import { buildCompactExit } from '../../packages/mcp/src/wait-validate.ts';
import { buildSingleTemplateSettlementPlan } from '../../packages/sidecar/src/case-advance-single.ts';
import { resolveOutcomeSettlement } from '../../packages/sidecar/src/settlement-diagnostics.ts';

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
    const stWaitingView = store.queryCaseStatusView(s.caseId)!;
    assert.equal(stWaitingView.selectedReports?.[0]?.kind, 'delivery');
    assert.equal(stWaitingView.selectedReports?.[0]?.outcome, 'changed');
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

test('Wave 2 P1：reportBytes 零读盘记账、status.executionSummary 与 list(full) 隔离及权威选卷矩阵', async () => {
  // 1. resolveOutcomeSettlement：仅 artifactPath 非空且未写盘失败且有 reportText 时记录精确 UTF-8 reportBytes
  const multiByteReport = '中文报告校验 OK\n';
  const okSettle = resolveOutcomeSettlement({
    current: { sendState: 'bound', startedAt: '2026-01-01T00:00:00.000Z', turnId: 't1' },
    outcome: { status: 'completed', reportText: multiByteReport },
    recordedStopEvidence: undefined,
    artifactPath: 'C:/runs/r1/report.md',
    artifactWriteFailed: false,
    preview: 'short',
  });
  assert.equal(okSettle.resultPayload['reportBytes'], Buffer.byteLength(multiByteReport, 'utf8'));

  const failedArtifact = resolveOutcomeSettlement({
    current: { sendState: 'bound', startedAt: '2026-01-01T00:00:00.000Z', turnId: 't1' },
    outcome: { status: 'completed', reportText: multiByteReport, result: { reportBytes: 999 } },
    recordedStopEvidence: undefined,
    artifactPath: 'C:/runs/r1/report.md',
    artifactWriteFailed: true,
    artifactErrorMsg: 'disk full',
    preview: 'short',
  });
  assert.equal('reportBytes' in failedArtifact.resultPayload, false);

  const noArtifactPath = resolveOutcomeSettlement({
    current: { sendState: 'bound', startedAt: '2026-01-01T00:00:00.000Z', turnId: 't1' },
    outcome: { status: 'completed', reportText: multiByteReport },
    recordedStopEvidence: undefined,
    artifactPath: null,
    artifactWriteFailed: false,
    preview: 'short',
  });
  assert.equal('reportBytes' in noArtifactPath.resultPayload, false);

  // 2. Store 端到端选卷、status.executionSummary 与 list(full)/case_list 隔离
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w2-p1-'));
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  try {
    const store = await openStore(dbPath);
    try {
      // 2a. single 首段有效交付 + status.executionSummary vs list(full) 隔离
      const s1 = store.startCase({
        requestId: 'p1-single-ok',
        instanceId: 'sc-p1',
        projectId: 'proj-p1',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: makeWs(dir),
        title: 'p1 single',
        brief: 'p1 single',
        adapter: 'codex-gpt',
        purpose: 'implement',
        access: 'write',
        executionSnapshot: { model: 'gpt-5.4', effort: 'xhigh' },
        canonicalIntent: canonicalIntent({ action: 'start', brief: 'p1 single' }),
      });
      store.markBeforeSend({
        runId: s1.runId,
        instanceId: 'sc-p1',
        binding: {
          requested: { model: 'gpt-5.4', effort: 'xhigh' },
          observed: { model: 'gpt-5.4', effort: 'xhigh' },
        },
        turnId: 'turn-1',
      });
      const settledS1 = store.commitRunSettlementAndAdvance({
        runId: s1.runId,
        instanceId: 'sc-p1',
        status: 'completed',
        result: { reportBytes: 256 },
        deliveryPayload: { summary: 'done' },
      });
      const runStatus = store.queryRunStatusView(s1.runId)!;
      assert.deepEqual(runStatus.executionSummary, {
        adapter: 'codex-gpt',
        requested: { model: 'gpt-5.4', effort: 'xhigh' },
        observed: { model: 'gpt-5.4', effort: 'xhigh' },
      });
      assert.equal('reportBytes' in runStatus, false);
      const listFull = store.queryListRunsView({ caseId: s1.caseId, detail: 'full' });
      assert.equal('executionSummary' in (listFull.runs[0] as unknown as Record<string, unknown>), false);

      const caseStatusS1 = store.queryCaseStatusView(s1.caseId)!;
      assert.equal(caseStatusS1.selectedReports?.length, 1);
      assert.equal(caseStatusS1.selectedReports?.[0]?.kind, 'delivery');
      assert.equal(caseStatusS1.selectedReports?.[0]?.runId, s1.runId);
      assert.equal(caseStatusS1.selectedReports?.[0]?.postId, settledS1.exit.anchor.deliveryPostId);
      assert.equal(caseStatusS1.selectedReports?.[0]?.reportBytes, 256);
      assert.equal(caseStatusS1.selectedReports?.[0]?.outcome, undefined);
      assert.equal(caseStatusS1.selectedReports?.[0]?.executionSummary?.observed.model, 'gpt-5.4');
      // case_list 复用 queryCaseStatusRead，绝不附 selectedReports
      const caseListFull = store.queryCaseListView({ projectId: 'proj-p1', detail: 'full' });
      const listedS1 = caseListFull.cases.find((c) => c.caseId === s1.caseId)!;
      assert.equal('selectedReports' in (listedS1 as unknown as Record<string, unknown>), false);
    } finally {
      store.close();
    }

    // 使用直接 SQL 构造剩余完整矩阵（双锚点回滚、全员 approve + review_unverified、single 恢复正式 review、历史缺 ID、归档 isValidDelivery:false、salon_turn）
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(dbPath);
    const now = '2026-01-01T00:00:00.000Z';
    const approvePa = { ok: true, implicit: false, action: { action: 'complete', outcome: 'approve' } };
    const changesPa = { ok: true, implicit: false, action: { action: 'complete', outcome: 'changes_requested' } };

    try {
      // Case A：双锚点自动返工预留失败回滚（stage='rework' 带 deliveryPostId=101, solicitPostId=102, broadcastPostId=104）
      rawDb.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-dual-rb', 'review_loop', 'proj-p1', ?, 'Dual Anchor Rollback', 'b', '{}', '[]', 'waiting', 'budget_exhausted', 4, 1, 0, '{}', 101, 102, ?, ?)`,
      ).run(dir, now, now);
      rawDb.prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, result_json, status, send_state, created_at, updated_at, ended_at)
         VALUES
           ('run-dual-auth', 'case-dual-rb', 1, 'author', 'agy-acp', 'implement', 'write', 'sc-p1', '{}', '{}', '{}', '{}', 'completed', 'bound', ?, ?, ?),
           ('run-dual-rev', 'case-dual-rb', 1, 'rev1', 'codex-gpt', 'review', 'read', 'sc-p1', '{}', '{"model":"gpt-5.4"}', '{"observed":{"model":"gpt-5.4","effort":"high"}}', '{}', 'completed', 'bound', ?, ?, ?)`,
      ).run(now, now, now, now, now, now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
         VALUES (101, 'case-dual-rb', 1, 'delivery', 'author', 'run-dual-auth', '{"effective":true,"stage":"implement"}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, to_members_json, payload_json, created_at)
         VALUES (102, 'case-dual-rb', 1, 'question', '["rev1"]', '{"kind":"solicit","stage":"review","independentReview":true,"deliveryPostId":101}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json, created_at)
         VALUES (103, 'case-dual-rb', 1, 'reply', 'rev1', 102, 'run-dual-rev', ?, ?)`,
      ).run(JSON.stringify({ stage: 'review', parsedAction: changesPa }), now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, ref_post_id, payload_json, created_at)
         VALUES (104, 'case-dual-rb', 1, 'gather', 102, ?, ?)`,
      ).run(JSON.stringify({ kind: 'gather', solicitPostId: 102, deliveryPostId: 101, replyPostIds: [103], replies: [{ postId: 103, memberId: 'rev1', runId: 'run-dual-rev' }] }), now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
         VALUES (105, 'case-dual-rb', 1, 'control', 'sys:dual-rb', ?, '{}', ?)`,
      ).run(JSON.stringify({ action: 'pause', exit: buildProtocolExitFact({ class: 'needs_ruling', reason: 'budget_exhausted', anchor: { stage: 'rework', cycle: 1, deliveryPostId: 101, solicitPostId: 102, broadcastPostId: 104 } }) }), now);

      // Case B：全员 approve + review_unverified 共存（含 single 恢复正式 review 同路径，带真实交付帖 201）
      rawDb.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-unv-app', 'single', 'proj-p1', ?, 'Single Formal Review Unverified', 'b', '{}', '[]', 'waiting', 'review_unverified', 3, 2, 2, '{}', 201, 202, ?, ?)`,
      ).run(dir, now, now);
      rawDb.prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, result_json, status, send_state, created_at, updated_at, ended_at)
         VALUES
           ('run-unv-auth', 'case-unv-app', 1, 'm1', 'agy-acp', 'implement', 'write', 'sc-p1', '{}', '{}', '{}', '{}', 'completed', 'bound', ?, ?, ?),
           ('run-unv-r1', 'case-unv-app', 2, 'rev1', 'agy-acp', 'review', 'read', 'sc-p1', '{}', '{}', '{}', '{"reportBytes":512}', 'completed', 'bound', ?, ?, ?)`,
      ).run(now, now, now, now, now, now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
         VALUES (201, 'case-unv-app', 1, 'delivery', 'm1', 'run-unv-auth', '{"effective":true,"stage":"implement"}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, to_members_json, payload_json, created_at)
         VALUES (202, 'case-unv-app', 2, 'question', '["rev1"]', '{"kind":"solicit","stage":"review","independentReview":true,"deliveryPostId":201}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json, created_at)
         VALUES (203, 'case-unv-app', 2, 'reply', 'rev1', 202, 'run-unv-r1', ?, ?)`,
      ).run(JSON.stringify({ stage: 'review', parsedAction: approvePa }), now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, ref_post_id, payload_json, created_at)
         VALUES (204, 'case-unv-app', 2, 'gather', 202, ?, ?)`,
      ).run(JSON.stringify({ kind: 'gather', solicitPostId: 202, deliveryPostId: 201, replyPostIds: [203], replies: [{ postId: 203, memberId: 'rev1', runId: 'run-unv-r1' }] }), now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
         VALUES (205, 'case-unv-app', 2, 'control', 'sys:unv-app', ?, '{}', ?)`,
      ).run(JSON.stringify({ action: 'pause', exit: buildProtocolExitFact({ class: 'needs_ruling', reason: 'review_unverified', anchor: { stage: 'review', deliveryPostId: 201, solicitPostId: 202, broadcastPostId: 204 } }) }), now);

      // Case C：历史仅内嵌 replies 缺 postId/runId -> 省略 selectedReports（绝不伪造 ID 或返 []）
      rawDb.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-legacy-noid', 'consult', 'proj-p1', ?, 'Legacy Embedded No ID', 'b', '{}', '[]', 'waiting', 'consult_gathered', 2, 1, 0, '{}', 0, 301, ?, ?)`,
      ).run(dir, now, now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, to_members_json, payload_json, created_at)
         VALUES (301, 'case-legacy-noid', 1, 'question', '["m1"]', '{"kind":"solicit","stage":"consult"}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, ref_post_id, payload_json, created_at)
         VALUES (302, 'case-legacy-noid', 1, 'gather', 301, '{"kind":"gather","solicitPostId":301,"replies":[{"memberId":"m1","text":"old"}]}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
         VALUES (303, 'case-legacy-noid', 1, 'control', 'sys:noid', ?, '{}', ?)`,
      ).run(JSON.stringify({ action: 'pause', exit: buildProtocolExitFact({ class: 'converged', reason: 'consult_gathered', anchor: { stage: 'consult', solicitPostId: 301, broadcastPostId: 302 } }) }), now);

      // Case D：v4.3.0 isValidDelivery: false 归档交付排除
      rawDb.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-invalid-del', 'single', 'proj-p1', ?, 'Invalid Delivery v4', 'b', '{}', '[]', 'waiting', 'rework_no_change', 2, 1, 0, '{}', 0, 0, ?, ?)`,
      ).run(dir, now, now);
      rawDb.prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, result_json, status, send_state, created_at, updated_at, ended_at)
         VALUES ('run-inv-1', 'case-invalid-del', 1, 'm1', 'agy-acp', 'rework', 'write', 'sc-p1', '{}', '{}', '{}', '{}', 'completed', 'bound', ?, ?, ?)`,
      ).run(now, now, now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
         VALUES (401, 'case-invalid-del', 1, 'delivery', 'm1', 'run-inv-1', '{"isValidDelivery":false,"stage":"rework"}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
         VALUES (402, 'case-invalid-del', 1, 'control', 'sys:inv-del', ?, '{}', ?)`,
      ).run(JSON.stringify({ action: 'pause', exit: buildProtocolExitFact({ class: 'needs_ruling', reason: 'rework_no_change', anchor: { stage: 'rework', deliveryPostId: 401 } }) }), now);

      // Case E：公开 salon_turn 收敛（优先级 3）
      rawDb.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-salon-conv', 'salon', 'proj-p1', ?, 'Salon Converged', 'b', '{}', '[]', 'waiting', 'salon_converged', 3, 1, 2, '{}', 0, 0, ?, ?)`,
      ).run(dir, now, now);
      rawDb.prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, result_json, status, send_state, created_at, updated_at, ended_at)
         VALUES ('run-salon-fin', 'case-salon-conv', 1, 'p2', 'agy-acp', 'consult', 'read', 'sc-p1', '{}', '{}', '{}', '{"reportBytes":333}', 'completed', 'bound', ?, ?, ?)`,
      ).run(now, now, now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, to_members_json, payload_json, created_at)
         VALUES (500, 'case-salon-conv', 1, 'note', '["p2"]', '{"kind":"salon_turn","stage":"salon_turn","round":2}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json, created_at)
         VALUES (501, 'case-salon-conv', 1, 'reply', 'p2', 500, 'run-salon-fin', '{"stage":"salon_turn","round":2,"explicitComplete":true}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
         VALUES (502, 'case-salon-conv', 1, 'control', 'sys:salon-fin', ?, '{}', ?)`,
      ).run(JSON.stringify({ action: 'pause', exit: buildProtocolExitFact({ class: 'converged', reason: 'salon_converged', anchor: { stage: 'salon_turn', sourceRunId: 'run-salon-fin' } }) }), now);

      // Case F：历史计数式 current_v=1 / current_q=1（真实有效交付帖 601、正式评审征询 602、广播 604）仍须正确返回选卷
      rawDb.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-counter-vq', 'single', 'proj-p1', ?, 'Legacy Counter V/Q Review', 'b', '{}', '[]', 'waiting', 'review_approved', 4, 2, 2, '{}', 1, 1, ?, ?)`,
      ).run(dir, now, now);
      rawDb.prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, result_json, status, send_state, created_at, updated_at, ended_at)
         VALUES
           ('run-cnt-auth', 'case-counter-vq', 1, 'm1', 'agy-acp', 'implement', 'write', 'sc-p1', '{}', '{}', '{}', '{}', 'completed', 'bound', ?, ?, ?),
           ('run-cnt-rev', 'case-counter-vq', 2, 'rev1', 'codex-gpt', 'review', 'read', 'sc-p1', '{}', '{}', '{"observed":{"model":"gpt-6.3-astra","effort":"xhigh"}}', '{"reportBytes":777}', 'completed', 'bound', ?, ?, ?)`,
      ).run(now, now, now, now, now, now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, source_run_id, payload_json, created_at)
         VALUES (601, 'case-counter-vq', 1, 'delivery', 'm1', 'run-cnt-auth', '{"effective":true,"stage":"implement"}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, to_members_json, payload_json, created_at)
         VALUES (602, 'case-counter-vq', 2, 'question', '["rev1"]', '{"kind":"solicit","stage":"review","independentReview":true,"deliveryPostId":601}', ?)`,
      ).run(now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, ref_post_id, source_run_id, payload_json, created_at)
         VALUES (603, 'case-counter-vq', 2, 'reply', 'rev1', 602, 'run-cnt-rev', ?, ?)`,
      ).run(JSON.stringify({ stage: 'review', parsedAction: approvePa }), now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, ref_post_id, payload_json, created_at)
         VALUES (604, 'case-counter-vq', 2, 'gather', 602, ?, ?)`,
      ).run(JSON.stringify({ kind: 'gather', solicitPostId: 602, deliveryPostId: 601, replyPostIds: [603], replies: [{ postId: 603, memberId: 'rev1', runId: 'run-cnt-rev' }] }), now);
      rawDb.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, request_id, payload_json, receipt_json, created_at)
         VALUES (605, 'case-counter-vq', 2, 'control', 'sys:cnt-vq', ?, '{}', ?)`,
      ).run(JSON.stringify({ action: 'pause', exit: buildProtocolExitFact({ class: 'converged', reason: 'review_approved', anchor: { stage: 'review', deliveryPostId: 601, solicitPostId: 602, broadcastPostId: 604 } }) }), now);
    } finally {
      rawDb.close();
    }

    const store2 = await openStore(dbPath);
    try {
      const dualView = store2.queryCaseStatusView('case-dual-rb')!;
      assert.equal(dualView.selectedReports?.length, 1);
      assert.equal(dualView.selectedReports?.[0]?.kind, 'reply');
      assert.equal(dualView.selectedReports?.[0]?.postId, 103);
      assert.equal(dualView.selectedReports?.[0]?.outcome, 'changes_requested');
      assert.equal('reportBytes' in dualView.selectedReports![0]!, false, '历史行无 reportBytes 时省略');

      const unvView = store2.queryCaseStatusView('case-unv-app')!;
      assert.equal(unvView.exit?.reason, 'review_unverified');
      assert.equal(unvView.selectedReports?.[0]?.outcome, 'approve');
      assert.equal(unvView.selectedReports?.[0]?.reportBytes, 512);

      const noIdView = store2.queryCaseStatusView('case-legacy-noid')!;
      assert.equal('selectedReports' in noIdView, false, '历史缺 postId/runId 时省略 selectedReports 而非返回 []');

      const invDelView = store2.queryCaseStatusView('case-invalid-del')!;
      assert.equal('selectedReports' in invDelView, false, 'v4 isValidDelivery:false 归档交付必须排除');

      const salonView = store2.queryCaseStatusView('case-salon-conv')!;
      assert.equal(salonView.selectedReports?.length, 1);
      assert.equal(salonView.selectedReports?.[0]?.kind, 'reply');
      assert.equal(salonView.selectedReports?.[0]?.postId, 501);
      assert.equal(salonView.selectedReports?.[0]?.reportBytes, 333);
      assert.equal(salonView.selectedReports?.[0]?.outcome, undefined);

      const counterView = store2.queryCaseStatusView('case-counter-vq')!;
      assert.equal(counterView.selectedReports?.length, 1, '历史计数式 current_v/current_q 经读侧归一后必须正常返回正式评审选卷');
      assert.equal(counterView.selectedReports?.[0]?.postId, 603);
      assert.equal(counterView.selectedReports?.[0]?.outcome, 'approve');
      assert.equal(counterView.selectedReports?.[0]?.reportBytes, 777);
      assert.equal(counterView.selectedReports?.[0]?.executionSummary?.observed.model, 'gpt-6.3-astra');

      // 附加读取抛错时返回 null 且绝不抛异常污染结算态
      const throwingDb = {
        prepare() {
          throw new Error('simulated_db_read_failure');
        },
        exec() {},
        close() {},
      };
      assert.equal(resolveCaseSelectedReportsSafe(throwingDb, unvView), null);
    } finally {
      store2.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
