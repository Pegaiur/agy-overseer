// tests/integration/board-exit-projection.test.ts — Track B 回归：看板异常出口批量归因、同态防误归因、盲审脱敏、diagnosticMessage 兜底与动作归一化

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { WorkspaceProbeResult } from '@ovsr/protocol';
import { realpathSafe } from '@ovsr/platform';
import {
  listBoardRead,
  openStore,
  projectCompactCase,
  queryBoardCaseDetailRead,
} from '@ovsr/store';
import { runWaitOrchestrator, type WaitQueryBackend } from '@ovsr/mcp';

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeWorkspace(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/').toLowerCase();
  return {
    cwd: root,
    checkoutRoot: root,
    checkoutKey: `dir:${norm}`,
    repoKey: `dir:${norm}`,
    cwdRel: '',
    gitState: 'non_git',
  };
}

test('single 首段 blocked/failed/unknown 看板出口归因与动作归一化，且不破坏 queries.ts 与 overseer_wait 契约', async () => {
  const dir = makeTempDir('ovsr-board-exit-single-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const ws = makeWorkspace(repoDir);

  try {
    // 1. single blocked
    const sBlocked = store.startCase({
      requestId: 'req-single-blocked',
      instanceId: 'sc-test',
      projectId: 'proj-b',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      title: 'single blocked',
      workspace: ws,
      brief: 'blocked task',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: JSON.stringify({ brief: 'blocked task', adapter: 'agy-acp', purpose: 'consult' }),
      now: '2026-01-02T00:00:01.000Z',
    });
    store.markBeforeSend({
      runId: sBlocked.runId,
      instanceId: 'sc-test',
      now: '2026-01-02T00:00:02.000Z',
    });
    store.commitRunSettlementAndAdvance({
      runId: sBlocked.runId,
      instanceId: 'sc-test',
      status: 'blocked',
      reason: 'permission_denied',
      now: '2026-01-02T00:00:03.000Z',
    });

    // 2. single failed
    const sFailed = store.startCase({
      requestId: 'req-single-failed',
      instanceId: 'sc-test',
      projectId: 'proj-b',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      title: 'single failed',
      workspace: ws,
      brief: 'failed task',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: JSON.stringify({ brief: 'failed task', adapter: 'agy-acp', purpose: 'consult' }),
      now: '2026-01-02T00:00:04.000Z',
    });
    store.markBeforeSend({
      runId: sFailed.runId,
      instanceId: 'sc-test',
      now: '2026-01-02T00:00:05.000Z',
    });
    store.commitRunSettlementAndAdvance({
      runId: sFailed.runId,
      instanceId: 'sc-test',
      status: 'failed',
      reason: 'driver_exit_nonzero',
      now: '2026-01-02T00:00:06.000Z',
    });

    // 3. single unknown（未释放占位）
    const sUnknown = store.startCase({
      requestId: 'req-single-unknown',
      instanceId: 'sc-test',
      projectId: 'proj-b',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      title: 'single unknown',
      workspace: ws,
      brief: 'unknown task',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: JSON.stringify({ brief: 'unknown task', adapter: 'agy-acp', purpose: 'consult' }),
      now: '2026-01-02T00:00:07.000Z',
    });
    store.markBeforeSend({
      runId: sUnknown.runId,
      instanceId: 'sc-test',
      now: '2026-01-02T00:00:08.000Z',
    });
    store.commitRunSettlementAndAdvance({
      runId: sUnknown.runId,
      instanceId: 'sc-test',
      status: 'unknown',
      reason: 'kill_timeout',
      stopEvidence: {
        protocolStop: false,
        forced: true,
        killExit: null,
        exitSeen: false,
        closeSeen: false,
        residualRisk: 'kill_timeout',
      },
      now: '2026-01-02T00:00:09.000Z',
    });

    const boardList = store.listBoard({ limit: 20 });
    const byCase = new Map(boardList.cases.map((c) => [c.caseId, c]));

    const expectedCases = [
      {
        caseId: sBlocked.caseId,
        runId: sBlocked.runId,
        exitReason: 'run_blocked',
        runStatus: 'blocked',
        runReason: 'permission_denied',
        boardActions: ['resume', 'close'],
        mcpActions: ['resume', 'close'],
      },
      {
        caseId: sFailed.caseId,
        runId: sFailed.runId,
        exitReason: 'run_failed',
        runStatus: 'failed',
        runReason: 'driver_exit_nonzero',
        boardActions: ['resume', 'close'],
        mcpActions: ['resume', 'close'],
      },
      {
        caseId: sUnknown.caseId,
        runId: sUnknown.runId,
        exitReason: 'run_unknown',
        runStatus: 'unknown',
        runReason: 'kill_timeout',
        boardActions: ['release', 'resume', 'close'],
        mcpActions: ['release', 'resume', 'close'],
      },
    ] as const;

    for (const item of expectedCases) {
      const listCase = byCase.get(item.caseId)!;
      assert.ok(listCase, `listBoard 应包含 ${item.caseId}`);
      assert.equal(listCase.exit?.class, 'fault');
      assert.equal(listCase.exit?.reason, item.exitReason);
      assert.equal(listCase.exit?.triggerRunId, item.runId);
      assert.equal(listCase.exit?.triggerRunStatus, item.runStatus);
      assert.equal(listCase.exit?.triggerRunReason, item.runReason);
      assert.deepEqual([...(listCase.exit?.suggestedActions ?? [])], [...item.boardActions]);

      const detail = store.queryBoardCaseDetail(item.caseId)!;
      assert.ok(detail);
      assert.equal(detail.exit?.triggerRunId, item.runId);
      assert.equal(detail.exit?.triggerRunStatus, item.runStatus);
      assert.equal(detail.exit?.triggerRunReason, item.runReason);
      assert.deepEqual([...(detail.exit?.suggestedActions ?? [])], [...item.boardActions]);

      // queries.ts（MCP 查询）已与 Board 单轨齐平：结构化 anchor + PROTOCOL_SUGGESTED_ACTIONS + 只读兼容别名
      const mcpStatus = store.queryCaseStatus(item.caseId)!;
      assert.equal(mcpStatus.exit?.class, 'fault');
      assert.equal(mcpStatus.exit?.exitClass, 'fault');
      assert.equal(mcpStatus.exit?.triggerRunId, item.runId);
      assert.deepEqual(mcpStatus.exit?.anchor, { stage: 'single', sourceRunId: item.runId });
      assert.deepEqual([...(mcpStatus.exit?.suggestedActions ?? [])], [...item.mcpActions]);
    }

    // 验证 overseer_wait 编排单轨输出结构化 anchor 与 PROTOCOL_SUGGESTED_ACTIONS
    const waitBackend: WaitQueryBackend = {
      async queryRequest(requestId) {
        return store.queryRequest(requestId);
      },
      async queryRunStatus(runId) {
        return store.queryRunStatus(runId);
      },
      async queryCaseStatus(caseId) {
        return store.queryCaseStatus(caseId);
      },
    };
    const waitOut = await runWaitOrchestrator(
      {
        mode: 'all',
        timeoutSec: 1,
        targets: [
          { kind: 'case', caseId: sFailed.caseId, segment: 1 },
          { kind: 'case', caseId: sUnknown.caseId, segment: 1 },
        ],
      },
      { backend: waitBackend, pollFallbackMs: 10 },
    );
    const waitFailed = waitOut.items.find((i) => i.caseId === sFailed.caseId)!;
    const waitUnknown = waitOut.items.find((i) => i.caseId === sUnknown.caseId)!;
    assert.deepEqual(waitFailed.exit?.anchor, { stage: 'single', sourceRunId: sFailed.runId });
    assert.deepEqual(waitUnknown.exit?.anchor, { stage: 'single', sourceRunId: sUnknown.runId });
    assert.deepEqual([...(waitFailed.exit?.suggestedActions ?? [])], ['resume', 'close']);
    assert.deepEqual([...(waitUnknown.exit?.suggestedActions ?? [])], ['release', 'resume', 'close']);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('多人续谈 run_unknown 且 anchor.sourceRunId 指向 completed 成员不误归因，且跨案 ID 不跨案归因', async () => {
  const dir = makeTempDir('ovsr-board-exit-mismatch-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const seed = await openStore(dbPath);
  seed.close();

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    const insCase = db.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, ?, 'proj-m', ?, ?, 'brief', NULL, NULL, '{}', '[]', 'waiting', ?, 2, 1, 1, '{}', 0, 0, '2026-01-02T00:00:00.000Z', ?, NULL)`,
    );
    insCase.run('case-multi-unk', 'salon', repoDir, '多人续谈异态', 'run_unknown', '2026-01-02T00:02:00.000Z');
    insCase.run('case-other', 'single', repoDir, '其他案', 'run_failed', '2026-01-02T00:01:00.000Z');
    insCase.run('case-cross-ref', 'single', repoDir, '跨案引用', 'run_failed', '2026-01-02T00:01:30.000Z');

    const insPost = db.prepare(
      `INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
       VALUES (?, 1, 'control', 'host', NULL, NULL, NULL, ?, ?, '{}', '2026-01-02T00:01:00.000Z')`,
    );
    insPost.run(
      'case-multi-unk',
      'req-multi-unk',
      JSON.stringify({
        exit: {
          class: 'fault',
          reason: 'run_unknown',
          anchor: { stage: 'salon_turn', sourceRunId: 'run-member-done' },
        },
      }),
    );
    insPost.run(
      'case-cross-ref',
      'req-cross-ref',
      JSON.stringify({
        exitFact: {
          v: 1,
          exitClass: 'fault',
          reason: 'run_failed',
          triggerRunId: 'run-other-failed',
        },
      }),
    );

    const insRun = db.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, NULL, ?, NULL, 'agy-acp', 'salon', 'read', 'sc-seed', '{}', '{}', '{}', NULL, NULL, NULL, ?, ?, 'bound', NULL, '{}', '2026-01-02T00:00:10.000Z', '2026-01-02T00:00:11.000Z', '2026-01-02T00:01:00.000Z', '2026-01-02T00:01:00.000Z', ?)`,
    );
    // 同案成员 A 正常完成（被写为最后结算者 anchor.sourceRunId），成员 B 为真正 unknown
    insRun.run('run-member-done', 'case-multi-unk', 'm1', 'completed', 'end_turn', '2026-01-02T00:01:00.000Z');
    insRun.run('run-member-unk', 'case-multi-unk', 'm2', 'unknown', 'kill_timeout', null);
    // 另一案的 failed Run
    insRun.run('run-other-failed', 'case-other', 'm1', 'failed', 'other_case_secret_err', '2026-01-02T00:01:00.000Z');

    const listed = listBoardRead(db, { limit: 20 });
    const multiInList = listed.cases.find((c) => c.caseId === 'case-multi-unk')!;
    assert.equal(multiInList.exit?.reason, 'run_unknown');
    assert.equal(multiInList.exit?.triggerRunId, 'run-member-done');
    assert.equal('triggerRunStatus' in (multiInList.exit ?? {}), false, '状态不匹配时绝不可回填 triggerRunStatus');
    assert.equal('triggerRunReason' in (multiInList.exit ?? {}), false, '状态不匹配时绝不可回填 triggerRunReason');

    const multiDetail = queryBoardCaseDetailRead(db, 'case-multi-unk')!;
    assert.equal(multiDetail.exit?.triggerRunId, 'run-member-done');
    assert.equal('triggerRunStatus' in (multiDetail.exit ?? {}), false);
    assert.equal('triggerRunReason' in (multiDetail.exit ?? {}), false);

    // 跨案 triggerRunId 绝不跨案归因
    const crossInList = listed.cases.find((c) => c.caseId === 'case-cross-ref')!;
    assert.equal('triggerRunId' in (crossInList.exit ?? {}), false);
    assert.equal('triggerRunStatus' in (crossInList.exit ?? {}), false);
    assert.equal('triggerRunReason' in (crossInList.exit ?? {}), false);

    const crossDetail = queryBoardCaseDetailRead(db, 'case-cross-ref')!;
    assert.equal('triggerRunId' in (crossDetail.exit ?? {}), false);
    assert.equal('triggerRunStatus' in (crossDetail.exit ?? {}), false);
    assert.equal('triggerRunReason' in (crossDetail.exit ?? {}), false);

    // 独立调用 projectCompactCase（不传预查映射）兜底路径也遵守同样规则
    const otherRow = db.prepare(`SELECT * FROM cases WHERE id = 'case-other'`).get() as Record<string, unknown>;
    db.prepare(
      `INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
       VALUES ('case-other', 1, 'control', 'host', NULL, NULL, NULL, 'req-other', ?, '{}', '2026-01-02T00:01:00.000Z')`,
    ).run(JSON.stringify({ exitFact: { v: 1, exitClass: 'fault', reason: 'run_failed', triggerRunId: 'run-other-failed' } }));
    const standalone = projectCompactCase(db, otherRow);
    assert.equal(standalone.exit?.triggerRunId, 'run-other-failed');
    assert.equal(standalone.exit?.triggerRunStatus, 'failed');
    assert.equal(standalone.exit?.triggerRunReason, 'other_case_secret_err');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('盲审隐藏 Run 两处投影强制 reason=null/preview=null 且 hiddenRunIds 精确屏蔽不误伤已公开历史', async () => {
  const dir = makeTempDir('ovsr-board-exit-blind-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const seed = await openStore(dbPath);
  seed.close();

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    const insCase = db.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, 'review_loop', 'proj-blind', ?, ?, 'brief', NULL, NULL, '{"independentReview":true}', '[]', 'waiting', ?, 2, 1, 1, '{}', 0, ?, '2026-01-02T00:00:00.000Z', ?, NULL)`,
    );
    insCase.run('case-blind-fault', repoDir, '盲审失败案', 'run_failed', 1, '2026-01-02T00:05:00.000Z');
    insCase.run('case-mixed-history', repoDir, '已公开历史叠加盲审案', 'run_blocked', 2, '2026-01-02T00:06:00.000Z');

    const insPost = db.prepare(
      `INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
       VALUES (?, 1, ?, 'host', ?, ?, NULL, ?, ?, ?, '2026-01-02T00:01:00.000Z')`,
    );
    // Case 1：未公开盲审征询 Q1 触发失败 Run（带敏感 reason 与 diagnosticMessage）
    const q1 = Number(
      insPost.run(
        'case-blind-fault',
        'question',
        JSON.stringify(['r1']),
        null,
        null,
        JSON.stringify({ independentReview: true, question: '请盲审 Q1' }),
        null,
      ).lastInsertRowid,
    );
    insPost.run(
      'case-blind-fault',
      'control',
      null,
      null,
      'req-blind-fault',
      JSON.stringify({
        exit: {
          class: 'fault',
          reason: 'run_failed',
          anchor: { stage: 'review', sourceRunId: 'run-blind-fail' },
        },
      }),
      '{}',
    );

    // Case 2：已公开历史 Run（run-pub-blocked，不在 hiddenRunIds），同时案下存在另一进行中盲审征询 Q2（blockingBlind.blocked=true）
    const q2 = Number(
      insPost.run(
        'case-mixed-history',
        'question',
        JSON.stringify(['r2']),
        null,
        null,
        JSON.stringify({ independentReview: true, question: '进行中盲审 Q2' }),
        null,
      ).lastInsertRowid,
    );
    insPost.run(
      'case-mixed-history',
      'control',
      null,
      null,
      'req-mixed-hist',
      JSON.stringify({
        exit: {
          class: 'fault',
          reason: 'run_blocked',
          anchor: { stage: 'implement', sourceRunId: 'run-pub-blocked' },
        },
      }),
      '{}',
    );

    const insRun = db.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, ?, ?, NULL, 'agy-acp', ?, 'read', 'sc-seed', '{}', '{}', '{}', NULL, NULL, NULL, ?, ?, 'bound', 'SECRET_ACT', ?, '2026-01-02T00:00:10.000Z', '2026-01-02T00:00:11.000Z', '2026-01-02T00:02:00.000Z', ?, ?)`,
    );
    insRun.run(
      'run-blind-fail',
      'case-blind-fault',
      q1,
      'r1',
      'review',
      'failed',
      'manual_stop:SECRET_REASON_TEXT',
      JSON.stringify({ diagnosticMessage: 'SECRET_BLIND_DIAG', preview: 'SECRET_BLIND_PREVIEW' }),
      '2026-01-02T00:02:00.000Z',
      '2026-01-02T00:02:00.000Z',
    );
    insRun.run(
      'run-pub-blocked',
      'case-mixed-history',
      null,
      'author',
      'implement',
      'blocked',
      'interaction_unavailable',
      JSON.stringify({ diagnosticMessage: '公开诊断摘要' }),
      '2026-01-02T00:02:00.000Z',
      '2026-01-02T00:02:00.000Z',
    );
    insRun.run(
      'run-q2-inflight',
      'case-mixed-history',
      q2,
      'r2',
      'review',
      'running',
      'SECRET_INFLIGHT_REASON',
      JSON.stringify({ diagnosticMessage: 'SECRET_Q2_DIAG' }),
      null,
      null,
    );

    const listed = listBoardRead(db, { limit: 20 });

    // 1. 列表 Run 投影（projectBoardRun）已拆除外部盲审硬锁，真实 reason/preview/result 直出
    const blindRunList = listed.runs.find((r) => r.runId === 'run-blind-fail')!;
    assert.equal(blindRunList.hidden, undefined);
    assert.equal(blindRunList.blindPending, undefined);
    assert.equal(blindRunList.reason, 'manual_stop:SECRET_REASON_TEXT');
    assert.equal(blindRunList.preview, 'SECRET_BLIND_PREVIEW');
    assert.ok(blindRunList.result);

    // 2. 详情嵌入 Run 投影（projectEmbeddedCaseRun）同样直出真实 reason
    const blindCaseDetail = queryBoardCaseDetailRead(db, 'case-blind-fault')!;
    const embeddedBlind = blindCaseDetail.runs.find((r) => r['runId'] === 'run-blind-fail')!;
    assert.equal(embeddedBlind['hidden'], undefined);
    assert.equal(embeddedBlind['reason'], 'manual_stop:SECRET_REASON_TEXT');

    // 3. 外部 boardExit 正常归因触发 Run
    const blindCaseList = listed.cases.find((c) => c.caseId === 'case-blind-fault')!;
    assert.equal(blindCaseList.exit?.triggerRunId, 'run-blind-fail');
    assert.equal(blindCaseList.exit?.triggerRunStatus, 'failed');
    assert.equal(blindCaseList.exit?.triggerRunReason, 'manual_stop:SECRET_REASON_TEXT');
    assert.equal(blindCaseDetail.exit?.triggerRunId, 'run-blind-fail');

    // 4. 同案存在另一活跃盲审轮（blockingBlind.blocked=true）时，已公开历史 Run 同样可见
    const mixedList = listed.cases.find((c) => c.caseId === 'case-mixed-history')!;
    assert.equal(mixedList.blockingBlind.blocked, true);
    assert.equal(mixedList.exit?.triggerRunId, 'run-pub-blocked');
    assert.equal(mixedList.exit?.triggerRunStatus, 'blocked');
    assert.equal(mixedList.exit?.triggerRunReason, 'interaction_unavailable');

    const mixedDetail = queryBoardCaseDetailRead(db, 'case-mixed-history')!;
    assert.equal(mixedDetail.blockingBlind.blocked, true);
    assert.equal(mixedDetail.exit?.triggerRunId, 'run-pub-blocked');
    assert.equal(mixedDetail.exit?.triggerRunStatus, 'blocked');
    assert.equal(mixedDetail.exit?.triggerRunReason, 'interaction_unavailable');

    // 同一 Case 下正在进行中的盲审 Run 外部去硬锁后同样可见真实 reason
    const q2Embedded = mixedDetail.runs.find((r) => r['runId'] === 'run-q2-inflight')!;
    assert.equal(q2Embedded['hidden'], undefined);
    assert.equal(q2Embedded['reason'], 'SECRET_INFLIGHT_REASON');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('非盲审异常终态 Run 无 preview/summary/reportPreview 时兜底 diagnosticMessage，且正常完成 Run 不误兜底', async () => {
  const dir = makeTempDir('ovsr-board-exit-diag-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  store.close();

  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES ('case-diag', 'single', 'proj-d', ?, '诊断兜底', 'brief', NULL, NULL, '{}', '[]', 'waiting', 'run_failed', 2, 1, 1, '{}', 0, 0, '2026-01-02T00:00:00.000Z', '2026-01-02T00:05:00.000Z', NULL)`,
    ).run(repoDir);

    const insRun = db.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, 'case-diag', 1, NULL, 'm1', NULL, 'agy-acp', 'consult', 'read', 'sc-seed', '{}', '{}', '{}', NULL, NULL, NULL, ?, ?, 'bound', NULL, ?, '2026-01-02T00:00:10.000Z', '2026-01-02T00:00:11.000Z', ?, ?, ?)`,
    );
    insRun.run('run-diag-blocked', 'blocked', 'permission_denied', JSON.stringify({ diagnosticMessage: '  权限被拒：需人工确认  ' }), '2026-01-02T00:01:00.000Z', '2026-01-02T00:01:00.000Z', '2026-01-02T00:01:00.000Z');
    insRun.run('run-diag-failed', 'failed', 'driver_error', JSON.stringify({ preview: '   ', diagnosticMessage: '子进程异常退出 code=1' }), '2026-01-02T00:02:00.000Z', '2026-01-02T00:02:00.000Z', '2026-01-02T00:02:00.000Z');
    insRun.run('run-diag-unknown', 'unknown', 'kill_timeout', JSON.stringify({ diagnosticMessage: '停稳超时，子进程未确认退出' }), '2026-01-02T00:03:00.000Z', '2026-01-02T00:03:00.000Z', null);
    insRun.run('run-diag-cancelled', 'cancelled', 'user_stop', JSON.stringify({ diagnosticMessage: '用户手动中止运行' }), '2026-01-02T00:04:00.000Z', '2026-01-02T00:04:00.000Z', '2026-01-02T00:04:00.000Z');
    insRun.run('run-summary-wins', 'failed', 'driver_error', JSON.stringify({ summary: '显式摘要优先', diagnosticMessage: '次级诊断' }), '2026-01-02T00:04:30.000Z', '2026-01-02T00:04:30.000Z', '2026-01-02T00:04:30.000Z');
    insRun.run('run-completed-diag', 'completed', null, JSON.stringify({ diagnosticMessage: '完成态非预览诊断' }), '2026-01-02T00:04:40.000Z', '2026-01-02T00:04:40.000Z', '2026-01-02T00:04:40.000Z');

    const listed = listBoardRead(db, { limit: 20 });
    const byRun = new Map(listed.runs.map((r) => [r.runId, r]));

    assert.equal(byRun.get('run-diag-blocked')?.preview, '权限被拒：需人工确认');
    assert.equal(byRun.get('run-diag-blocked')?.reportPreview, null);
    assert.equal(byRun.get('run-diag-blocked')?.hasReport, false);
    assert.equal(byRun.get('run-diag-failed')?.preview, '子进程异常退出 code=1');
    assert.equal(byRun.get('run-diag-unknown')?.preview, '停稳超时，子进程未确认退出');
    assert.equal(byRun.get('run-diag-cancelled')?.preview, '用户手动中止运行');
    assert.equal(byRun.get('run-summary-wins')?.preview, '显式摘要优先');
    assert.equal(byRun.get('run-completed-diag')?.preview, null, 'completed 态不应拿 diagnosticMessage 兜底 preview');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('批量查询核验：列表多条异常 Case 恒仅 1 次批量回填（零 N+1），详情直接复用 runRows（0 次额外触发 Run 查询）', async () => {
  const dir = makeTempDir('ovsr-board-exit-batch-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const seed = await openStore(dbPath);
  seed.close();

  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);
  try {
    const insCase = rawDb.prepare(
      `INSERT INTO cases (id, template, project_id, project_root, title, brief, actor_subject, conversation_id, config_json, members_json, state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
       VALUES (?, 'single', 'proj-batch', ?, ?, 'brief', NULL, NULL, '{}', '[]', ?, ?, 2, 1, 1, '{}', 0, 0, '2026-01-02T00:00:00.000Z', ?, NULL)`,
    );
    const insPost = rawDb.prepare(
      `INSERT INTO posts (case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
       VALUES (?, 1, 'control', 'host', NULL, NULL, NULL, ?, ?, '{}', '2026-01-02T00:01:00.000Z')`,
    );
    const insRun = rawDb.prepare(
      `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, session_key, memory_key, turn_id, status, reason, send_state, activity_text, result_json, created_at, started_at, updated_at, ended_at, released_at)
       VALUES (?, ?, 1, NULL, 'm1', NULL, 'agy-acp', 'consult', 'read', 'sc-seed', '{}', '{}', '{}', NULL, NULL, NULL, ?, ?, 'bound', NULL, '{}', '2026-01-02T00:00:10.000Z', '2026-01-02T00:00:11.000Z', '2026-01-02T00:01:00.000Z', '2026-01-02T00:01:00.000Z', ?)`,
    );

    const faultSpecs = [
      { caseId: 'case-f1', runId: 'run-f1', exitReason: 'run_blocked', status: 'blocked', reason: 'perm_1' },
      { caseId: 'case-f2', runId: 'run-f2', exitReason: 'run_blocked', status: 'blocked', reason: 'perm_2' },
      { caseId: 'case-f3', runId: 'run-f3', exitReason: 'run_failed', status: 'failed', reason: 'err_3' },
      { caseId: 'case-f4', runId: 'run-f4', exitReason: 'run_failed', status: 'failed', reason: 'err_4' },
      { caseId: 'case-f5', runId: 'run-f5', exitReason: 'run_unknown', status: 'unknown', reason: 'unk_5' },
      { caseId: 'case-f6', runId: 'run-f6', exitReason: 'run_unknown', status: 'unknown', reason: 'unk_6' },
    ] as const;

    for (let i = 0; i < faultSpecs.length; i += 1) {
      const f = faultSpecs[i]!;
      insCase.run(f.caseId, repoDir, `异常案 ${i + 1}`, 'waiting', f.exitReason, `2026-01-02T00:0${i + 1}:00.000Z`);
      insPost.run(
        f.caseId,
        `req-${f.caseId}`,
        JSON.stringify({ exitFact: { v: 1, exitClass: 'fault', reason: f.exitReason, triggerRunId: f.runId } }),
      );
      insRun.run(f.runId, f.caseId, f.status, f.reason, f.status === 'unknown' ? null : '2026-01-02T00:01:00.000Z');
    }

    // 额外写入 2 条普通已完成 Case，验证其不会进入触发 Run 批量查询
    for (const okId of ['case-ok1', 'case-ok2']) {
      insCase.run(okId, repoDir, `普通完成 ${okId}`, 'closed', 'single_completed', '2026-01-02T00:09:00.000Z');
      insPost.run(
        okId,
        `req-${okId}`,
        JSON.stringify({ exitFact: { v: 1, exitClass: 'converged', reason: 'single_completed', triggerRunId: `run-${okId}` } }),
      );
      insRun.run(`run-${okId}`, okId, 'completed', null, '2026-01-02T00:01:00.000Z');
    }

    const executedSql: Array<{ readonly sql: string; readonly params: readonly unknown[] }> = [];
    const spyDb = {
      exec(sql: string) {
        return rawDb.exec(sql);
      },
      prepare(sql: string) {
        const stmt = rawDb.prepare(sql);
        return {
          run(...params: unknown[]) {
            executedSql.push({ sql, params });
            return stmt.run(...(params as []));
          },
          get(...params: unknown[]) {
            executedSql.push({ sql, params });
            return stmt.get(...(params as []));
          },
          all(...params: unknown[]) {
            executedSql.push({ sql, params });
            return stmt.all(...(params as []));
          },
        };
      },
      close() {
        rawDb.close();
      },
    };

    // 1. 列表查询：6 条异常 Case 仅触发 1 次批量 IN 查询，0 次逐案单查
    const listed = listBoardRead(spyDb, { limit: 20 });
    const batchQueries = executedSql.filter((q) =>
      /SELECT\s+id,\s*case_id,\s*status,\s*reason\s+FROM\s+runs\s+WHERE\s+id\s+IN\s*\(/i.test(q.sql),
    );
    const singleQueries = executedSql.filter((q) =>
      /SELECT\s+id,\s*case_id,\s*status,\s*reason\s+FROM\s+runs\s+WHERE\s+id\s*=\s*\?/i.test(q.sql),
    );
    assert.equal(batchQueries.length, 1, '6 条异常 Case 在列表页必须仅执行 1 次批量触发 Run 查询');
    assert.equal(singleQueries.length, 0, '列表页绝不可退化为逐案单查');
    assert.deepEqual([...batchQueries[0]!.params].sort(), ['run-f1', 'run-f2', 'run-f3', 'run-f4', 'run-f5', 'run-f6']);

    for (const f of faultSpecs) {
      const c = listed.cases.find((item) => item.caseId === f.caseId)!;
      assert.equal(c.exit?.triggerRunId, f.runId);
      assert.equal(c.exit?.triggerRunStatus, f.status);
      assert.equal(c.exit?.triggerRunReason, f.reason);
    }
    for (const okId of ['case-ok1', 'case-ok2']) {
      const c = listed.cases.find((item) => item.caseId === okId)!;
      assert.equal('triggerRunId' in (c.exit ?? {}), false, '普通完成出口不应回填 triggerRunId');
    }

    // 2. 详情查询：直接复用 runRows，零额外触发 Run 查询
    executedSql.length = 0;
    const detail = queryBoardCaseDetailRead(spyDb, 'case-f3')!;
    assert.equal(detail.exit?.triggerRunId, 'run-f3');
    assert.equal(detail.exit?.triggerRunStatus, 'failed');
    assert.equal(detail.exit?.triggerRunReason, 'err_3');

    const detailTriggerQueries = executedSql.filter((q) =>
      /SELECT\s+id,\s*case_id,\s*status,\s*reason\s+FROM\s+runs/i.test(q.sql),
    );
    assert.equal(detailTriggerQueries.length, 0, '详情查询必须直接复用 runRows，零新增触发 Run SQL');
  } finally {
    rawDb.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
