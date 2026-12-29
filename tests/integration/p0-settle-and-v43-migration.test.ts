// tests/integration/p0-settle-and-v43-migration.test.ts — Wave 1 P0 回归：single 结算交付与 current_v 对齐、恢复段回归、v4.3.0 迁移与存量库 4 处读兼容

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
  canonicalIntent,
  type WorkspaceProbeResult,
} from '@ovsr/protocol';
import { openStore, type StoreHandle } from '@ovsr/store';
import { findPreviousEffectiveFrozenDelivery } from '../../packages/sidecar/src/case-engine-resume.ts';

interface SqliteDbCtor {
  new (dbPath: string): {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...args: unknown[]): { lastInsertRowid: number | bigint };
      get(...args: unknown[]): unknown;
      all(...args: unknown[]): unknown[];
    };
    close(): void;
  };
}

async function loadSqliteCtor(): Promise<SqliteDbCtor> {
  const mod = (await import('node:sqlite')) as unknown as { DatabaseSync: SqliteDbCtor };
  return mod.DatabaseSync;
}

const LEGACY_V43_DDL = `
CREATE TABLE cases (
  id TEXT PRIMARY KEY, template TEXT NOT NULL CHECK(template IN ('single','consult','review_loop','salon')),
  project_id TEXT NOT NULL, project_root TEXT NOT NULL, title TEXT NOT NULL, brief TEXT NOT NULL,
  actor_subject TEXT, conversation_id TEXT,
  config_json TEXT NOT NULL CHECK(json_valid(config_json)),
  members_json TEXT NOT NULL CHECK(json_valid(members_json)),
  state TEXT NOT NULL CHECK(state IN ('running','waiting','closed')), reason TEXT,
  revision INTEGER NOT NULL CHECK(revision >= 1), segment INTEGER NOT NULL CHECK(segment >= 1),
  remaining_runs INTEGER NOT NULL CHECK(remaining_runs >= 0), return_holds_json TEXT,
  current_v INTEGER, current_q INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, closed_at INTEGER
) STRICT;
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY, checkout_key TEXT NOT NULL UNIQUE, checkout_root TEXT NOT NULL, repo_key TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('direct','worktree')), base_commit TEXT,
  owner_case_id TEXT REFERENCES cases(id), writer_run_id TEXT, lifecycle_json TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, case_id TEXT NOT NULL REFERENCES cases(id),
  segment INTEGER NOT NULL CHECK(segment >= 1),
  kind TEXT NOT NULL CHECK(kind IN ('control','delivery','solicit','reply','ask','handover','broadcast')),
  from_member TEXT, to_members_json TEXT CHECK(to_members_json IS NULL OR json_valid(to_members_json)),
  ref_post_id INTEGER REFERENCES posts(id), source_run_id TEXT, request_id TEXT,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)), created_at INTEGER NOT NULL
) STRICT;
CREATE TABLE runs (
  id TEXT PRIMARY KEY, case_id TEXT NOT NULL REFERENCES cases(id), segment INTEGER NOT NULL CHECK(segment >= 1),
  trigger_post_id INTEGER REFERENCES posts(id), member_id TEXT NOT NULL, workspace_id TEXT REFERENCES workspaces(id),
  adapter TEXT NOT NULL, purpose TEXT NOT NULL CHECK(purpose IN ('research','implement','review')),
  access TEXT NOT NULL CHECK(access IN ('read','write')), instance_id TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK(json_valid(input_json)), execution_json TEXT NOT NULL CHECK(json_valid(execution_json)),
  binding_json TEXT, session_key TEXT, memory_key TEXT, turn_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('starting','running','stopping','completed','blocked','failed','cancelled','unknown')),
  reason TEXT, send_state TEXT NOT NULL CHECK(send_state IN ('none','sending','bound')),
  activity_text TEXT, result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  created_at INTEGER NOT NULL, started_at INTEGER, updated_at INTEGER NOT NULL, ended_at INTEGER, released_at INTEGER
) STRICT;
CREATE UNIQUE INDEX posts_request_uq ON posts(request_id) WHERE request_id IS NOT NULL;
PRAGMA user_version = 5;
`;

function makeWs(root: string): WorkspaceProbeResult {
  const norm = root.replaceAll('\\', '/');
  const key = `git:${norm.toLowerCase()}`;
  return { cwd: norm, checkoutRoot: norm, checkoutKey: key, repoKey: `${key}/.git`, cwdRel: '.', gitState: 'git' };
}

function startSingle(store: StoreHandle, reqId: string, root: string, maxRuns = 4) {
  const ws = makeWs(root);
  return store.startCase({
    requestId: reqId,
    instanceId: 'sc-p0',
    projectId: 'proj-p0',
    projectRoot: ws.checkoutRoot,
    frozenCwd: ws.cwd,
    workspace: ws,
    title: `single-${reqId}`,
    brief: `brief-${reqId}`,
    adapter: 'agy-acp',
    purpose: 'consult',
    access: 'read',
    canonicalIntent: canonicalIntent({ action: 'dispatch', reqId }),
    maxRuns,
  });
}

function assertInvalidAcceptVersion(fn: () => unknown, msg?: string): void {
  assert.throws(
    fn,
    (err: unknown) =>
      err instanceof ContractError &&
      err.code === ERROR_CODES.INVALID_INPUT &&
      err.reason === 'invalid_accept_version',
    msg,
  );
}

test('A1-1 / A1-2：single 首段交付有效性与 current_v 语义对齐（含合法完成优先于结算期停止与 close(acceptVersion) 分类拒收）', async () => {
  const store = await openStore(':memory:');
  try {
    // 1. 合法完成（无动作）-> effective: true，current_v === deliveryPostId，state === closed
    const okCase = startSingle(store, 'a1-ok', 'C:/RepoP0/ok');
    store.markBeforeSend({ runId: okCase.runId, instanceId: 'sc-p0' });
    const okRes = store.commitRunSettlementAndAdvance({
      runId: okCase.runId,
      instanceId: 'sc-p0',
      status: 'completed',
      deliveryPayload: { summary: 'valid ok' },
    });
    assert.equal(okRes.caseState, 'closed');
    const okDetail = store.queryCaseDetail(okCase.caseId)!;
    const okDelivery = okDetail.posts.find((p) => p.kind === 'delivery')!;
    assert.equal(okDelivery.payload['effective'], true);
    assert.equal(okDetail.currentV, okDelivery.id, '合法完成必须将 current_v 置为 deliveryPostId');

    // 已关闭 Case 调 close(acceptVersion) 维持 case_already_closed 高优先级拒绝
    assert.throws(
      () => store.closeCase({ requestId: 'close-already-closed', caseId: okCase.caseId, acceptVersion: okDelivery.id }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'case_already_closed',
    );

    // 2. 合法完成 + stoppedDuringSettlement: true -> 保持现行协议优先判 single_completed / closed
    const stopRaceCase = startSingle(store, 'a1-stop-race-ok', 'C:/RepoP0/stop-race-ok');
    store.markBeforeSend({ runId: stopRaceCase.runId, instanceId: 'sc-p0' });
    const stopRaceRes = store.commitRunSettlementAndAdvance({
      runId: stopRaceCase.runId,
      instanceId: 'sc-p0',
      status: 'completed',
      ovsrAction: { action: 'complete', valid: true },
      stoppedDuringSettlement: true,
      deliveryPayload: { summary: 'completed before stop finalized' },
    });
    assert.equal(stopRaceRes.caseState, 'closed');
    assert.equal(stopRaceRes.exit.reason, 'single_completed');
    const stopRaceDetail = store.queryCaseDetail(stopRaceCase.caseId)!;
    const stopRaceDel = stopRaceDetail.posts.find((p) => p.kind === 'delivery')!;
    assert.equal(stopRaceDel.payload['effective'], true);
    assert.equal(stopRaceDetail.currentV, stopRaceDel.id);

    // 3. 非有效终态矩阵：failed / blocked / cancelled / ask_human / invalid_action / 实际 stopped_during_settlement
    const invalidScenarios = [
      { id: 'failed', status: 'failed' as const, reason: 'driver_error', ovsrAction: null, stopped: false },
      { id: 'blocked', status: 'blocked' as const, reason: 'busy', ovsrAction: null, stopped: false },
      { id: 'cancelled', status: 'cancelled' as const, reason: 'user_stop', ovsrAction: null, stopped: false },
      { id: 'ask-human', status: 'completed' as const, reason: null, ovsrAction: { action: 'ask_human', question: '请确认方向', valid: true }, stopped: false },
      { id: 'invalid-action', status: 'completed' as const, reason: null, ovsrAction: { valid: false }, stopped: false },
      { id: 'stopped-during-settlement', status: 'completed' as const, reason: null, ovsrAction: { action: 'ask_human', question: '停机打断', valid: true }, stopped: true },
    ];

    for (const sc of invalidScenarios) {
      const c = startSingle(store, `a1-${sc.id}`, `C:/RepoP0/${sc.id}`);
      store.markBeforeSend({ runId: c.runId, instanceId: 'sc-p0' });
      const res = store.commitRunSettlementAndAdvance({
        runId: c.runId,
        instanceId: 'sc-p0',
        status: sc.status,
        reason: sc.reason,
        ovsrAction: sc.ovsrAction,
        stoppedDuringSettlement: sc.stopped,
        stopEvidence:
          sc.status === 'cancelled'
            ? { protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: null }
            : undefined,
        deliveryPayload: { summary: `archive-${sc.id}` },
      });
      assert.equal(res.caseState, 'waiting', `${sc.id} 应转 waiting`);
      const detail = store.queryCaseDetail(c.caseId)!;
      const delPost = detail.posts.find((p) => p.kind === 'delivery')!;
      assert.equal(delPost.payload['effective'], false, `${sc.id} 归档交付必须显式标 effective: false`);
      assert.equal(detail.currentV, 0, `${sc.id} 严禁推进 current_v`);
      assertInvalidAcceptVersion(
        () => store.closeCase({ requestId: `close-invalid-v-${sc.id}`, caseId: c.caseId, acceptVersion: delPost.id }),
        `${sc.id} 无效交付 Post ID 必须被 close(acceptVersion) 拒收`,
      );
    }

    // 4. unknown 占位：先报 unresolved_runs，release 后报 invalid_accept_version；字符串 Run ID 独立核验
    const unkCase = startSingle(store, 'a1-unknown', 'C:/RepoP0/unknown');
    store.markBeforeSend({ runId: unkCase.runId, instanceId: 'sc-p0' });
    const unkRes = store.commitRunSettlementAndAdvance({
      runId: unkCase.runId,
      instanceId: 'sc-p0',
      status: 'cancelled',
      stopEvidence: { protocolStop: false, forced: true, killExit: 0, exitSeen: true, closeSeen: true, residualRisk: 'descendants_unverified' },
      deliveryPayload: { summary: 'unknown archive' },
    });
    assert.equal(unkRes.runStatus, 'unknown');
    const unkDetail = store.queryCaseDetail(unkCase.caseId)!;
    const unkDel = unkDetail.posts.find((p) => p.kind === 'delivery')!;
    assert.equal(unkDel.payload['effective'], false);
    assert.equal(unkDetail.currentV, 0);

    assert.throws(
      () => store.closeCase({ requestId: 'close-unk-before-release', caseId: unkCase.caseId, acceptVersion: unkDel.id }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL && err.reason === 'unresolved_runs',
    );
    store.releaseRun({ requestId: 'rel-unk-a1', runId: unkCase.runId, caseId: unkCase.caseId, confirmedStopped: true });
    assertInvalidAcceptVersion(() =>
      store.closeCase({ requestId: 'close-unk-after-release', caseId: unkCase.caseId, acceptVersion: unkDel.id }),
    );
    assertInvalidAcceptVersion(() =>
      store.closeCase({ requestId: 'close-str-missing-run', caseId: unkCase.caseId, acceptVersion: 'run-does-not-exist' }),
    );
    const closedByRunId = store.closeCase({ requestId: 'close-str-valid-run', caseId: unkCase.caseId, acceptVersion: unkCase.runId });
    assert.equal(closedByRunId.acceptedVersion, unkCase.runId);
    assert.equal(closedByRunId.currentV, 0, '字符串 Run ID 关案不得篡改 current_v');

    // 5. preStartBlocked 与 cancelled_before_send 不写 delivery 帖且不推 current_v
    for (const [reqId, opts] of [
      ['a1-pre-blocked', { status: 'blocked' as const, reason: 'executable_not_found', preStartBlocked: true }],
      ['a1-cancel-pre', { status: 'cancelled' as const, reason: 'cancelled_before_send' }],
    ] as const) {
      const c = startSingle(store, reqId, `C:/RepoP0/${reqId}`);
      store.commitRunSettlementAndAdvance({
        runId: c.runId,
        instanceId: 'sc-p0',
        ...opts,
        deliveryPayload: { summary: 'should not write' },
      });
      const detail = store.queryCaseDetail(c.caseId)!;
      assert.equal(detail.posts.some((p) => p.kind === 'delivery'), false);
      assert.equal(detail.currentV, 0);
    }
  } finally {
    store.close();
  }
});

test('A1 恢复段回归：single 恢复段经 writes-advance.ts 遇 ask_human / invalid_action / rework_disputed 落 effective: false 且不推 current_v', async () => {
  const store = await openStore(':memory:');
  try {
    const c = startSingle(store, 'a1-resume-seg', 'C:/RepoP0/resume-seg', 6);
    store.markBeforeSend({ runId: c.runId, instanceId: 'sc-p0' });
    const s1 = store.commitRunSettlementAndAdvance({
      runId: c.runId,
      instanceId: 'sc-p0',
      status: 'completed',
      ovsrAction: { action: 'ask_human', question: '请补充需求', valid: true },
      deliveryPayload: { summary: 's1 ask' },
    });
    assert.equal(store.queryCaseStatus(c.caseId)?.currentV, 0);

    const reserveSingle = ({ caseId, segment }: { caseId: string; segment: number }) => ({
      caseId,
      segment,
      instanceId: 'sc-p0',
      kind: 'resume' as const,
      stage: 'single' as const,
      triggerPost: { kind: 'note' as const, toMembers: ['m1'], payload: { kind: 'resume_turn' } },
      runs: [{ memberId: 'm1', adapter: 'agy-acp', purpose: 'consult', access: 'read' as const }],
    });

    let rev = s1.revision;
    for (const badReason of ['ask_human', 'invalid_action', 'rework_disputed'] as const) {
      const resumed = store.resumeCase({
        requestId: `res-${badReason}`,
        caseId: c.caseId,
        expectedRevision: rev,
        next: 'continue',
        message: `continue-${badReason}`,
        buildReserveInput: reserveSingle,
      });
      const rId = resumed.runIds![0]!;
      const settled = store.settleRunAndAdvanceWithSavepoint({
        runId: rId,
        instanceId: 'sc-p0',
        status: 'completed',
        delivery: { payload: { summary: `seg-${badReason}` } },
        planAdvance: () => ({
          transitionToWaiting: {
            exitFact: buildProtocolExitFact({ class: 'needs_ruling', reason: badReason, anchor: { stage: 'single', sourceRunId: rId } }),
          },
        }),
      });
      assert.equal(settled.currentV, 0, `恢复段 ${badReason} 不得推进 current_v`);
      const dPost = store.queryCaseDetail(c.caseId)!.posts.find((p) => p.id === settled.deliveryPostId)!;
      assert.equal(dPost.payload['effective'], false, `恢复段 ${badReason} 交付必须为 effective: false`);
      assertInvalidAcceptVersion(() =>
        store.closeCase({ requestId: `close-seg-${badReason}`, caseId: c.caseId, acceptVersion: settled.deliveryPostId! }),
      );
      rev = settled.revision;
    }

    const finalResumed = store.resumeCase({
      requestId: 'res-final-ok',
      caseId: c.caseId,
      expectedRevision: rev,
      next: 'continue',
      message: 'done now',
      buildReserveInput: reserveSingle,
    });
    const finalRunId = finalResumed.runIds![0]!;
    const finalSettled = store.settleRunAndAdvanceWithSavepoint({
      runId: finalRunId,
      instanceId: 'sc-p0',
      status: 'completed',
      delivery: { payload: { summary: 'final valid' } },
      planAdvance: () => ({
        transitionToClosed: {
          exitFact: buildProtocolExitFact({ class: 'converged', reason: 'single_completed', anchor: { stage: 'single', sourceRunId: finalRunId } }),
        },
      }),
    });
    assert.ok(finalSettled.deliveryPostId);
    assert.equal(finalSettled.currentV, finalSettled.deliveryPostId);
    const finalPost = store.queryCaseDetail(c.caseId)!.posts.find((p) => p.id === finalSettled.deliveryPostId)!;
    assert.equal(finalPost.payload['effective'], true);
  } finally {
    store.close();
  }
});

test('A2-1 ~ A2-4（迁移写）：v4.3.0 原地迁移同步修复 isValidDelivery、returnFromAsk、resumePlan 与 pendingWakes', async () => {
  const DatabaseSync = await loadSqliteCtor();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-a2-mig-'));
  const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const ts = 1_760_000_000_000;

  try {
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('PRAGMA foreign_keys = ON;');
      raw.exec(LEGACY_V43_DDL);
      raw.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json,
          state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at, closed_at)
         VALUES ('case-v43-a2','review_loop','proj-a2',?,'Legacy A2','Test 4 fixes',?,?,'running',NULL,3,2,4,'{}',1,10,?,?,NULL)`,
      ).run(
        repoDir,
        JSON.stringify({
          independentReview: true,
          pendingWakes: [
            { waitId: 'run-v43-old-unk', runId: 'run-v43-old-unk', status: 'unknown', endedAt: ts + 100 },
            { waitId: 'case-v43-a2.s2', runId: 'case-v43-a2.s2', status: 'awaiting_human', endedAt: ts + 200 },
          ],
        }),
        JSON.stringify([
          { id: 'author', role: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
          { id: 'rev_a', role: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
        ]),
        ts,
        ts + 500,
      );
      const insPost = raw.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
         VALUES (?, 'case-v43-a2', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insRun = raw.prepare(
        `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, adapter, purpose, access, instance_id,
          input_json, execution_json, binding_json, status, send_state, result_json, created_at, updated_at, ended_at, released_at)
         VALUES (?, 'case-v43-a2', 1, ?, ?, ?, ?, ?, 'old-inst', '{}', '{}', '{}', 'completed', 'bound', ?, ?, ?, ?, ?)`,
      );

      // 1. 无效交付 isValidDelivery: false（缺 effective）
      insPost.run(1, 1, 'delivery', 'author', null, null, null, null, JSON.stringify({ summary: 'invalid v4', isValidDelivery: false }), null, ts + 10);
      // 2. 盲审未公开 solicit(10) -> ask(11) -> returnFromAsk(12) -> 下游 run + reply(13)
      insPost.run(10, 1, 'solicit', 'host', JSON.stringify(['rev_a']), null, null, null, JSON.stringify({ independentReview: true }), null, ts + 20);
      insPost.run(11, 1, 'ask', 'rev_a', null, 10, null, null, JSON.stringify({ question: 'SECRET_ASK_Q' }), null, ts + 30);
      insPost.run(12, 1, 'solicit', 'host', null, null, null, null, JSON.stringify({ returnFromAsk: 11, text: 'SECRET_RETURN_PROMPT' }), null, ts + 40);
      insRun.run('run-ret-child', 12, 'rev_a', 'codex-gpt', 'review', 'read', JSON.stringify({ reportPreview: 'SECRET_RETURN_RUN_PREVIEW' }), ts + 45, ts + 50, ts + 50, ts + 50);
      insPost.run(13, 1, 'reply', 'rev_a', null, 12, 'run-ret-child', null, JSON.stringify({ text: 'SECRET_RETURN_REPLY' }), null, ts + 55);
      // 3. segment 1 写 Run + segment 2 仅含 resumePlan（缺 plan 与 targetMembers）且 0 运行
      insRun.run('run-seg1-write', null, 'author', 'agy-acp', 'implement', 'write', null, ts + 5, ts + 15, ts + 15, ts + 15);
      insPost.run(
        20, 2, 'control', null, null, null, null, 'req-v43-resume-s2',
        JSON.stringify({ action: 'resume', resumePlan: { kind: 'review', stage: 'review', writesWorkspace: false, cycle: 1 } }),
        JSON.stringify({ accepted: true, segment: 2 }),
        ts + 60,
      );
    } finally {
      raw.close();
    }

    const store = await openStore(dbPath);
    try {
      // 原始 SQLite 落库字段核验：独立捕获迁移漏写 effective / plan / pendingWakes 的回归
      const verifyRaw = new DatabaseSync(dbPath);
      try {
        const rawDelRow = verifyRaw
          .prepare(`SELECT payload_json FROM posts WHERE case_id = 'case-v43-a2' AND id = 1`)
          .get() as { payload_json: string };
        const rawDelPayload = JSON.parse(rawDelRow.payload_json) as Record<string, unknown>;
        assert.equal(rawDelPayload['isValidDelivery'], false, '迁移落库须保留 isValidDelivery: false');
        assert.equal(rawDelPayload['effective'], false, '迁移落库须直接补标 effective: false');

        const rawPlanRow = verifyRaw
          .prepare(`SELECT payload_json FROM posts WHERE case_id = 'case-v43-a2' AND id = 20`)
          .get() as { payload_json: string };
        const rawPlanPayload = JSON.parse(rawPlanRow.payload_json) as Record<string, unknown>;
        const rawPlan = rawPlanPayload['plan'] as Record<string, unknown>;
        assert.equal(rawPlan['stage'], 'review', '迁移落库须补齐 payload.plan');
        assert.deepEqual(rawPlan['targetMembers'], [], '迁移落库须补齐 targetMembers: []');

        const rawCaseRow = verifyRaw
          .prepare(`SELECT config_json FROM cases WHERE id = 'case-v43-a2'`)
          .get() as { config_json: string };
        const rawWakes = (JSON.parse(rawCaseRow.config_json) as { pendingWakes: Array<Record<string, unknown>> }).pendingWakes;
        assert.equal(rawWakes.length, 2, '迁移落库须直接归一 pendingWakes');
        assert.equal(rawWakes[0]!['key'], 'run:run-v43-old-unk:unknown');
        assert.equal(rawWakes[0]!['scope'], 'run');
        assert.equal(rawWakes[1]!['key'], 'legacy-segment:case-v43-a2.s2:awaiting_human');
        assert.equal(rawWakes[1]!['scope'], 'segment');
        assert.equal(rawWakes[1]!['status'], 'standby');
      } finally {
        verifyRaw.close();
      }

      const detail = store.queryCaseDetail('case-v43-a2', { viewer: 'internal_gather' })!;
      const delPost = detail.posts.find((p) => p.id === 1)!;
      assert.equal(delPost.payload['isValidDelivery'], false, '必须保留原 isValidDelivery: false 追溯字段');
      assert.equal(delPost.payload['effective'], false, '迁移必须补标 effective: false');

      const extDetail = store.queryCaseDetail('case-v43-a2')!;
      const serialized = JSON.stringify(extDetail);
      assert.equal(serialized.includes('SECRET_RETURN_REPLY'), true);
      assert.notEqual(store.queryRunStatus('run-ret-child')?.hidden, true);
      assert.equal(
        store.checkRunEligibleForWorkerSource('run-ret-child').eligible,
        false,
        'returnFromAsk 传递链仍受 Worker 来源隔离拦截',
      );

      const migratedPlan = detail.posts.find((p) => p.id === 20)!.payload['plan'] as Record<string, unknown>;
      assert.equal(migratedPlan['stage'], 'review');
      assert.deepEqual(migratedPlan['targetMembers'], []);

      const wakesBefore = store.listPendingWakes();
      assert.equal(wakesBefore.length, 2);
      const runWake = wakesBefore.find((w) => w.wake.scope === 'run')!.wake;
      const segWake = wakesBefore.find((w) => w.wake.scope === 'segment')!.wake;
      assert.equal(runWake.key, 'run:run-v43-old-unk:unknown');
      assert.equal(segWake.key, 'legacy-segment:case-v43-a2.s2:awaiting_human');
      assert.equal(segWake.status, 'standby');
      assert.equal(runWake.createdAt, new Date(ts + 100).toISOString());
      assert.equal(segWake.createdAt, new Date(ts + 200).toISOString());

      const rec = store.recover({ instanceId: 'new-v5-inst' });
      assert.ok(rec.recoveredCaseIds.includes('case-v43-a2'));
      assert.equal(store.listPendingWakes().length, 2, 'recover() 不得重复追加已有逻辑身份的 segment wake');
      assert.equal(store.queryCaseStatus('case-v43-a2')?.exit?.anchor?.stage, 'review', '0 孤儿恢复不得越段回退到 segment 1 写阶段');

      store.clearPendingWakes({ caseId: 'case-v43-a2', wakeKeys: [segWake.key] });
      const wakesAfterClear = store.listPendingWakes();
      assert.equal(wakesAfterClear.length, 1);
      assert.equal(wakesAfterClear[0]!.wake.key, runWake.key);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('A2-1 ~ A2-4（已迁移存量库读兼容）：模拟 v5.0-v5.2.0 已迁移库在未改写旧载荷时 4 处读路径/返工比较/双分支去重全闭环', async () => {
  const DatabaseSync = await loadSqliteCtor();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-a2-existing-v5-'));
  const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const tsMs = 1_760_100_000_000;
  const nowIso = '2025-10-10T00:00:00.000Z';

  try {
    (await openStore(dbPath)).close();
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('PRAGMA foreign_keys = ON;');
      const insCase = raw.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json,
          state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES (?, ?, 'proj-v5-old', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?)`,
      );
      insCase.run(
        'case-v5-migrated', 'review_loop', repoDir, 'Existing V5 Legacy', 'Compat',
        JSON.stringify({
          independentReview: true,
          protocolVersion: PROTOCOL_VERSION,
          pendingWakes: [
            { waitId: 'run-orphan-1', runId: 'run-orphan-1', status: 'unknown', endedAt: tsMs },
            { waitId: 'case-v5-migrated.s2', runId: 'case-v5-migrated.s2', status: 'awaiting_human', endedAt: tsMs + 1000 },
          ],
        }),
        JSON.stringify([
          { id: 'author', role: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
          { id: 'rev1', role: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
        ]),
        'running', null, 2, 2, 5, 102, 200, nowIso, nowIso,
      );
      const insRun = raw.prepare(
        `INSERT INTO runs (id, case_id, segment, trigger_post_id, member_id, adapter, purpose, access, instance_id,
          input_json, execution_json, binding_json, status, send_state, result_json, created_at, updated_at, ended_at, released_at)
         VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, '{}', '{}', '{}', ?, 'bound', ?, ?, ?, ?, ?)`,
      );
      insRun.run('run-del-valid', 'case-v5-migrated', null, 'author', 'agy-acp', 'implement', 'write', 'old-sc', 'completed', null, nowIso, nowIso, nowIso, nowIso);
      insRun.run('run-del-invalid', 'case-v5-migrated', null, 'author', 'agy-acp', 'rework', 'write', 'old-sc', 'completed', null, nowIso, nowIso, nowIso, nowIso);

      const insPost = raw.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, to_members_json, ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at)
         VALUES (?, 'case-v5-migrated', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      insPost.run(101, 1, 'delivery', 'author', null, null, 'run-del-valid', null, JSON.stringify({ summary: 'valid v1', filesPath: '/valid/files.json', diffPath: '/valid/diff.patch' }), null, nowIso);
      insPost.run(102, 1, 'delivery', 'author', null, null, 'run-del-invalid', null, JSON.stringify({ summary: 'invalid v2', isValidDelivery: false, filesPath: '/invalid/files.json', diffPath: '/invalid/diff.patch' }), null, nowIso);
      insPost.run(150, 2, 'control', null, null, null, null, 'req-old-res-plan', JSON.stringify({ action: 'resume', resumePlan: { kind: 'review', stage: 'review', writesWorkspace: false, cycle: 1 } }), JSON.stringify({ accepted: true, segment: 2 }), nowIso);
      insPost.run(200, 1, 'question', 'host', '["rev1"]', null, null, null, '{"independentReview":true}', null, nowIso);
      insPost.run(201, 1, 'question', 'rev1', null, 200, null, null, '{"kind":"ask","question":"OLD_SECRET_ASK"}', null, nowIso);
      insPost.run(202, 1, 'question', 'host', null, null, null, null, '{"returnFromAsk":201,"text":"OLD_SECRET_RETURN"}', null, nowIso);
      insRun.run('run-old-ret', 'case-v5-migrated', 202, 'rev1', 'codex-gpt', 'review', 'read', 'old-sc', 'completed', '{"reportPreview":"OLD_SECRET_RET_RUN"}', nowIso, nowIso, nowIso, nowIso);
      insPost.run(203, 1, 'reply', 'rev1', null, 202, 'run-old-ret', null, '{"text":"OLD_SECRET_RET_REPLY"}', null, nowIso);

      // Case 2: waiting 状态但含孤儿 Run + 旧形态 run wake（覆盖 recoverTx 非 running 分支去重）
      insCase.run(
        'case-v5-waiting-orphan', 'consult', repoDir, 'Waiting Orphan', 'Dedup branch 2',
        JSON.stringify({ pendingWakes: [{ waitId: 'run-waiting-orphan-1', runId: 'run-waiting-orphan-1', status: 'unknown', endedAt: tsMs + 2000 }] }),
        JSON.stringify([{ id: 'adv', role: 'advisor', adapter: 'codex-gpt', purpose: 'research', access: 'read' }]),
        'waiting', 'manual_pause', 1, 1, 2, 0, 0, nowIso, nowIso,
      );
      insRun.run('run-waiting-orphan-1', 'case-v5-waiting-orphan', null, 'adv', 'codex-gpt', 'research', 'read', 'dead-sc', 'running', null, nowIso, nowIso, null, null);
    } finally {
      raw.close();
    }

    const store = await openStore(dbPath);
    try {
      const caseDetail = store.queryCaseDetail('case-v5-migrated')!;
      const del102 = caseDetail.posts.find((p) => p.id === 102)!;
      assert.equal(del102.payload['isValidDelivery'], false);
      assert.equal(del102.payload['effective'], false);

      const boardDel102 = store.queryBoardCaseDetail('case-v5-migrated')!.posts.find((p) => p.id === 102)!;
      assert.equal(boardDel102.payload['effective'], false);

      const prevFrozen = findPreviousEffectiveFrozenDelivery(store, 'case-v5-migrated', 'run-new-rework');
      assert.equal(prevFrozen?.runId, 'run-del-valid');
      assert.equal(prevFrozen?.filesPath, '/valid/files.json');

      const extStr = JSON.stringify(caseDetail);
      assert.equal(extStr.includes('OLD_SECRET_RET_REPLY'), true);
      assert.equal(
        store.checkRunEligibleForWorkerSource('run-old-ret').eligible,
        false,
        '存量库 returnFromAsk 链路仍受 Worker 来源隔离拦截',
      );

      const rec = store.recover({ instanceId: 'new-sc' });
      assert.ok(rec.recoveredCaseIds.includes('case-v5-migrated'));
      assert.ok(rec.recoveredRunIds.includes('run-waiting-orphan-1'));
      assert.equal(store.queryCaseStatus('case-v5-migrated')?.exit?.anchor?.stage, 'review');

      const wakes = store.listPendingWakes();
      assert.equal(wakes.filter((w) => w.caseId === 'case-v5-migrated').length, 2, 'running 分支不得重复追加旧 segment wake');
      const c2Wakes = wakes.filter((w) => w.caseId === 'case-v5-waiting-orphan');
      assert.equal(c2Wakes.length, 1, 'waiting 孤儿分支不得重复追加旧 run wake');
      assert.equal(c2Wakes[0]!.wake.key, 'run:run-waiting-orphan-1:unknown');

      store.clearPendingWakes({ caseId: 'case-v5-waiting-orphan', wakeKeys: ['run:run-waiting-orphan-1:unknown'] });
      assert.equal(store.listPendingWakes().filter((w) => w.caseId === 'case-v5-waiting-orphan').length, 0);

      assertInvalidAcceptVersion(() =>
        store.closeCase({ requestId: 'close-old-invalid-102', caseId: 'case-v5-migrated', acceptVersion: 102 }),
      );

      const st = store.queryCaseStatus('case-v5-migrated')!;
      const resumed = store.resumeCase({
        requestId: 'resume-old-plan-ok',
        caseId: 'case-v5-migrated',
        expectedRevision: st.revision,
        next: 'review',
      });
      assert.equal(resumed.plan.stage, 'review');
      assert.equal(resumed.plan.deliveryPostId, 101, '有效交付必须跳过 isValidDelivery: false 的 102，定位到 101');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Wave 1：Store 停稳二次校验落 stop_proof_incomplete/不覆写上层具体原因，全部 expectedRevision 冲突显性报 revision_mismatch', async () => {
  const store = await openStore(':memory:');
  const unsettledNoRisk = {
    protocolStop: false,
    forced: false,
    killExit: null,
    exitSeen: false,
    closeSeen: false,
    residualRisk: null,
  } as const;

  try {
    // 1. Store 独立降级：停写 unsettled_process 改落 stop_proof_incomplete，保留锁与 originalStatus/originalReason
    const c1 = startSingle(store, 'w1-unsettled-default', 'C:/RepoP0/w1-unsettled-default');
    store.markBeforeSend({ runId: c1.runId, instanceId: 'sc-p0' });
    const s1 = store.commitRunSettlementAndAdvance({
      runId: c1.runId,
      instanceId: 'sc-p0',
      status: 'completed',
      reason: 'end_turn',
      stopEvidence: unsettledNoRisk,
      deliveryPayload: null,
    });
    assert.equal(s1.runStatus, 'unknown');
    assert.equal(s1.refunded, false);
    const d1 = store.queryRunDetail(c1.runId, 'internal_gather')!;
    assert.equal(d1.status, 'unknown');
    assert.equal(d1.reason, 'stop_proof_incomplete');
    assert.equal(d1.releasedAt, null);
    assert.equal(d1.result?.['originalStatus'], 'completed');
    assert.equal(d1.result?.['originalReason'], 'end_turn');

    // 2. 上层已明确 unknown 具体原因（如 stop_failed）且无 residualRisk 时，Store 二次校验不得盲目覆盖
    const c2 = startSingle(store, 'w1-preserve-upper', 'C:/RepoP0/w1-preserve-upper');
    store.markBeforeSend({ runId: c2.runId, instanceId: 'sc-p0' });
    store.commitRunSettlementAndAdvance({
      runId: c2.runId,
      instanceId: 'sc-p0',
      status: 'unknown',
      reason: 'stop_failed',
      stopEvidence: unsettledNoRisk,
      deliveryPayload: null,
    });
    const d2 = store.queryRunDetail(c2.runId, 'internal_gather')!;
    assert.equal(d2.status, 'unknown');
    assert.equal(d2.reason, 'stop_failed');
    assert.equal(d2.releasedAt, null);

    // 3. 全部 6 处控制写路径 expectedRevision 冲突均显性落 STALE_CONTROL + reason: 'revision_mismatch'
    for (const fn of [
      () => store.pauseCase({ requestId: 'w1-rev-pause', caseId: c1.caseId, expectedRevision: 99 }),
      () => store.closeCase({ requestId: 'w1-rev-close', caseId: c1.caseId, expectedRevision: 99 }),
      () => store.resumeCase({ requestId: 'w1-rev-resume', caseId: c1.caseId, expectedRevision: 99 }),
      () => store.reserveStopControl({ requestId: 'w1-rev-stop', caseId: c1.caseId, expectedRevision: 99 }),
      () => store.releaseRun({ requestId: 'w1-rev-release', runId: c1.runId, caseId: c1.caseId, expectedRevision: 99 }),
      () => store.publishBroadcastAndReserve({ requestId: 'w1-rev-pub', caseId: c1.caseId, expectedRevision: 99 }),
    ]) {
      assert.throws(
        fn,
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.STALE_CONTROL &&
          err.reason === 'revision_mismatch',
      );
    }
  } finally {
    store.close();
  }
});

test('W1 历史 pendingWakes 兼容：旧 v5 awaiting_human 读归一为 standby、与新 standby 去重且保原 key 清除', async () => {
  const DatabaseSync = await loadSqliteCtor();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-w1-legacy-wake-'));
  const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const nowIso = '2026-06-01T00:00:00.000Z';

  try {
    (await openStore(dbPath)).close();
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec('PRAGMA foreign_keys = ON;');
      const insCase = raw.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json,
          state, reason, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES (?, 'single', 'proj-w1', ?, 'Legacy Wake', 'Compat', ?, ?, ?, NULL, 2, 1, 2, '{}', 0, 0, ?, ?)`,
      );
      const membersJson = JSON.stringify([{ id: 'm1', role: 'worker', adapter: 'agy-acp', purpose: 'research', access: 'read' }]);
      // Case A: 旧 v5 awaiting_human + 新 standby 混合（running），检验去重与 recover 不重复追加
      insCase.run(
        'case-w1-dedup', repoDir,
        JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          pendingWakes: [
            { key: 'segment:case-w1-dedup.s1:r2', scope: 'segment', waitId: 'case-w1-dedup.s1', caseId: 'case-w1-dedup', segment: 1, status: 'awaiting_human', reason: 'handle_lost', createdAt: nowIso },
            { key: 'segment:case-w1-dedup.s1:r3', scope: 'segment', waitId: 'case-w1-dedup.s1', caseId: 'case-w1-dedup', segment: 1, status: 'standby', reason: 'handle_lost', createdAt: nowIso },
          ],
        }),
        membersJson, 'running', nowIso, nowIso,
      );
      // Case B: waiting（不经 recover）同段混存旧 awaiting_human(r2) + 新 standby(r3) + 相邻段 s2 + Run 级 wake
      insCase.run(
        'case-w1-direct', repoDir,
        JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          pendingWakes: [
            { key: 'segment:case-w1-direct.s1:r2', scope: 'segment', waitId: 'case-w1-direct.s1', caseId: 'case-w1-direct', segment: 1, status: 'awaiting_human', reason: 'handle_lost', createdAt: nowIso },
            { key: 'segment:case-w1-direct.s1:r3', scope: 'segment', waitId: 'case-w1-direct.s1', caseId: 'case-w1-direct', segment: 1, status: 'standby', reason: 'handle_lost', createdAt: nowIso },
            { key: 'segment:case-w1-direct.s2:r4', scope: 'segment', waitId: 'case-w1-direct.s2', caseId: 'case-w1-direct', segment: 2, status: 'standby', reason: 'handle_lost', createdAt: nowIso },
            { key: 'run:run-w1-unk:unknown', scope: 'run', runId: 'run-w1-unk', status: 'unknown', reason: 'handle_lost', createdAt: nowIso },
          ],
        }),
        membersJson, 'waiting', nowIso, nowIso,
      );
    } finally {
      raw.close();
    }

    const store = await openStore(dbPath);
    try {
      const wakesBefore = store.listPendingWakes();
      const wakeA = wakesBefore.filter((w) => w.caseId === 'case-w1-dedup');
      assert.equal(wakeA.length, 1, '同段旧 awaiting_human 与新 standby 必须逻辑去重');
      assert.equal(wakeA[0]!.wake.scope, 'segment');
      assert.equal(wakeA[0]!.wake.status, 'standby');
      assert.equal(wakeA[0]!.wake.key, 'segment:case-w1-dedup.s1:r2');

      const wakeB = wakesBefore.filter((w) => w.caseId === 'case-w1-direct');
      assert.equal(wakeB.length, 3, '同段 s1 混存去重为 1 条，另保留不同段 s2 与 run 级 wake');
      const wakeBS1 = wakeB.find((w) => w.wake.scope === 'segment' && w.wake.waitId === 'case-w1-direct.s1')!;
      assert.equal(wakeBS1.wake.status, 'standby');
      assert.equal(wakeBS1.wake.key, 'segment:case-w1-direct.s1:r2');

      // 公开详情入口（case_detail 与 board_detail）同样按读边界归一 standby、逻辑去重并保留原 key
      for (const detail of [store.queryCaseDetail('case-w1-direct'), store.queryBoardCaseDetail('case-w1-direct')]) {
        assert.ok(detail, '公开详情应存在');
        const detailWakes = detail.config['pendingWakes'] as Array<Record<string, unknown>>;
        assert.equal(detailWakes.length, 3);
        const s1Wake = detailWakes.find((w) => w['scope'] === 'segment' && w['waitId'] === 'case-w1-direct.s1');
        assert.equal(s1Wake?.['status'], 'standby');
        assert.equal(s1Wake?.['key'], 'segment:case-w1-direct.s1:r2');
      }

      // Case B 不经 recover 直接凭原 key 清除 s1：同段旧 r2 与新 r3 同步清空绝不复活，且绝不误删 s2 与 run wake
      store.clearPendingWakes({ caseId: 'case-w1-direct', wakeKeys: ['segment:case-w1-direct.s1:r2'] });
      const wakeBAfter = store.listPendingWakes().filter((w) => w.caseId === 'case-w1-direct');
      assert.equal(wakeBAfter.length, 2, '清除 s1 原 key 后同段 r3 不得复活，s2 与 run wake 须保留');
      assert.equal(wakeBAfter.some((w) => w.wake.scope === 'segment' && w.wake.waitId === 'case-w1-direct.s1'), false);
      assert.equal(wakeBAfter.some((w) => w.wake.key === 'segment:case-w1-direct.s2:r4'), true);
      assert.equal(wakeBAfter.some((w) => w.wake.key === 'run:run-w1-unk:unknown'), true);
      for (const detailAfter of [store.queryCaseDetail('case-w1-direct'), store.queryBoardCaseDetail('case-w1-direct')]) {
        const detailWakesAfter = detailAfter?.config['pendingWakes'] as Array<Record<string, unknown>>;
        assert.equal(detailWakesAfter.length, 2);
      }

      // Case A 经 recover 不重复追加同段 wake，再凭原 key 清除
      const rec = store.recover({ instanceId: 'sc-w1-new' });
      assert.ok(rec.recoveredCaseIds.includes('case-w1-dedup'));
      assert.equal(store.listPendingWakes().filter((w) => w.caseId === 'case-w1-dedup').length, 1);
      store.clearPendingWakes({ caseId: 'case-w1-dedup', wakeKeys: ['segment:case-w1-dedup.s1:r2'] });
      assert.equal(store.listPendingWakes().filter((w) => w.caseId === 'case-w1-dedup').length, 0);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
