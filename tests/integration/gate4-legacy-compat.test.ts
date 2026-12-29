// tests/integration/gate4-legacy-compat.test.ts — Gate 4 四类合成历史样本（v4 SQLite user_version=5 + 磁盘 v1 workers.json）离线回归

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  compileCasePlan,
  normalizeSingleDispatch,
  type DriverRunHandlePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { createSignalsStore, foldPathKey, realpathSafe } from '@ovsr/platform';
import { DriverRegistry, createCodexGptDriver } from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX_SCRIPT = path.resolve(__dirname, '..', 'support', 'fake-codex-server.ts');

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function openRawSqlite(dbPath: string) {
  const mod = (await import('node:sqlite')) as {
    DatabaseSync: new (p: string) => {
      exec(sql: string): void;
      prepare(sql: string): {
        run(...args: unknown[]): { lastInsertRowid: number | bigint; changes: number | bigint };
        get(...args: unknown[]): unknown;
      };
      close(): void;
    };
  };
  return new mod.DatabaseSync(dbPath);
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

function makeFakeCodexSpawn(scenario: Record<string, unknown>, dir: string) {
  const file = path.join(dir, `codex-leg-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(scenario), 'utf8');
  return {
    execProbe: async () => ({ ok: true }),
    buildSpawnSpec: ({
      defaultArgs,
      env,
    }: {
      readonly defaultCommand: string;
      readonly defaultArgs: readonly string[];
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly mode: 'main' | 'readback';
    }) => ({
      command: process.execPath,
      args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
      env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: file },
    }),
  };
}

test('样本 A：旧 waiting 无 ExitFact + 已/未释放混合 unknown + 缺 protocolVersion 按 v0', async () => {
  const dir = withTempDir('ovsr-g4-sample-a-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  try {
    // 先由 openStore 初始化合规 user_version=5 四表 STRICT Schema，再用原生 SQL 精准注入合成旧记录
    const initStore = await openStore(dbPath);
    initStore.close();

    const rawDb = await openRawSqlite(dbPath);
    const now = '2026-01-01T00:00:00.000Z';
    rawDb
      .prepare(
        `INSERT INTO cases (
           id, template, project_id, project_root, title, brief,
           actor_subject, conversation_id, config_json, members_json,
           state, reason, revision, segment, remaining_runs,
           return_holds_json, current_v, current_q, created_at, updated_at, closed_at
         ) VALUES (?, 'review_loop', 'proj-leg-a', ?, 'Legacy A', 'Legacy waiting brief',
           NULL, NULL, '{}', ?, 'waiting', 'rework_unknown', 7, 2, 4, '{}', 1, 2, ?, ?, NULL)`,
      )
      .run(
        'case-leg-a',
        dir,
        JSON.stringify([
          { id: 'author', role: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
          { id: 'r1', role: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
        ]),
        now,
        now,
      );

    // 插入已释放 unknown（run-rel）与未释放 unknown（run-open）；segment=2 不存在任何带 exit 的控制帖
    rawDb
      .prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, payload_json, created_at)
         VALUES
           (1, 'case-leg-a', 1, 'delivery', 'author', '{"effective":true}', ?),
           (2, 'case-leg-a', 2, 'question', NULL, '{"stage":"review"}', ?)`,
      )
      .run(now, now);
    rawDb
      .prepare(
        `INSERT INTO runs (
           id, case_id, segment, trigger_post_id, member_id, workspace_id,
           adapter, purpose, access, instance_id,
           input_json, execution_json, binding_json,
           session_key, memory_key, turn_id,
           status, reason, send_state, activity_text, result_json,
           created_at, started_at, updated_at, ended_at, released_at
         ) VALUES
           ('run-rel', 'case-leg-a', 2, NULL, 'author', NULL, 'agy-acp', 'rework', 'write', 'old-sc', '{}', '{}', '{}', NULL, NULL, NULL, 'unknown', 'handle_lost', 'bound', NULL, NULL, ?, ?, ?, ?, '1700000000000'),
           ('run-open', 'case-leg-a', 2, NULL, 'author', NULL, 'agy-acp', 'rework', 'write', 'old-sc', '{}', '{}', '{}', NULL, NULL, NULL, 'unknown', 'handle_lost', 'bound', NULL, NULL, ?, ?, ?, ?, NULL)`,
      )
      .run(now, now, now, now, now, now, now, now);

    // 额外构造缺失/非法 reason 与 rework_completed 样本
    rawDb
      .prepare(
        `INSERT INTO cases (
           id, template, project_id, project_root, title, brief,
           config_json, members_json, state, reason, revision, segment, remaining_runs,
           return_holds_json, current_v, current_q, created_at, updated_at
         ) VALUES
           ('case-leg-a-null', 'review_loop', 'proj-leg-a', ?, 'Legacy Null', 'brief', '{}', '[]', 'waiting', NULL, 2, 1, 3, '{}', 0, 0, ?, ?),
           ('case-leg-a-rework', 'review_loop', 'proj-leg-a', ?, 'Legacy Rework', 'brief', '{}', '[]', 'waiting', 'rework_completed', 3, 1, 3, '{}', 1, 2, ?, ?)`,
      )
      .run(dir, now, now, dir, now, now);
    rawDb.close();

    const store = await openStore(dbPath);
    try {
      const st = store.queryCaseStatus('case-leg-a')!;
      assert.equal(st.exit?.exitClass, 'fault');
      assert.equal(st.exit?.class, 'fault');
      assert.equal(st.exit?.reason, 'rework_unknown');
      assert.deepEqual(st.exit?.anchor, { stage: 'rework', deliveryPostId: 1, solicitPostId: 2 });
      assert.deepEqual(st.unresolvedRunIds, ['run-open']);
      assert.deepEqual(st.exit?.suggestedActions, ['release', 'close']);

      const stNull = store.queryCaseStatus('case-leg-a-null')!;
      assert.equal(stNull.exit?.exitClass, 'needs_ruling');
      assert.equal(stNull.exit?.reason, 'legacy_waiting');

      const stRework = store.queryCaseStatus('case-leg-a-rework')!;
      assert.equal(stRework.exit?.exitClass, 'needs_ruling');
      assert.equal(stRework.exit?.reason, 'rework_outcome_missing');

      // 缺 protocolVersion 按 v0：review_loop 保留 legacyPauseAfterRework:true，salon 缺 salonEnd 默认 explicit
      const v0Review = compileCasePlan(
        {
          template: 'review_loop',
          brief: 'v0 review',
          members: [
            { id: 'a1', role: 'author', profile: 'worker', access: 'write' },
            { id: 'r1', role: 'reviewer', profile: 'gpt-expert', access: 'read' },
          ],
        },
        { strict: false },
      );
      assert.equal(v0Review.protocolVersion, 0);
      assert.equal(v0Review.legacyPauseAfterRework, true);

      const v0Salon = compileCasePlan(
        {
          template: 'salon',
          brief: 'v0 salon',
          members: [
            { id: 'p1', role: 'peer', profile: 'worker' },
            { id: 'p2', role: 'peer', profile: 'gpt-expert' },
          ],
        },
        { strict: false },
      );
      assert.equal(v0Salon.protocolVersion, 0);
      assert.equal(v0Salon.salonEnd, 'explicit');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('样本 B：旧 review_completed（全员显式 approve -> converged/review_approved；删 replies / 混隐式 / 旧 verdict / actionError -> needs_ruling/review_unverified）', async () => {
  const dir = withTempDir('ovsr-g4-sample-b-');
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  try {
    const initStore = await openStore(dbPath);
    initStore.close();

    const rawDb = await openRawSqlite(dbPath);
    const now = '2026-01-01T00:00:00.000Z';

    const insertSampleB = (
      caseId: string,
      replies: unknown[] | undefined,
      extraConfig: Record<string, unknown> = {},
    ) => {
      rawDb
        .prepare(
          `INSERT INTO cases (
             id, template, project_id, project_root, title, brief,
             config_json, members_json, state, reason, revision, segment, remaining_runs,
             return_holds_json, current_v, current_q, created_at, updated_at
           ) VALUES (?, 'review_loop', 'proj-b', ?, ?, 'brief b', ?, '[]', 'waiting', 'review_completed', 4, 1, 5, '{}', 1, 2, ?, ?)`,
        )
        .run(caseId, dir, caseId, JSON.stringify(extraConfig), now, now);

      const qIns = rawDb
        .prepare(
          `INSERT INTO posts (case_id, segment, kind, to_members_json, payload_json, created_at)
           VALUES (?, 1, 'question', '["r1","r2"]', '{"kind":"solicit","stage":"review","independentReview":true}', ?)`,
        )
        .run(caseId, now);
      const qId = Number(qIns.lastInsertRowid);

      const gatherPayload: Record<string, unknown> = {
        kind: 'gather',
        solicitPostId: qId,
        independentReview: true,
        ...(replies !== undefined ? { replies } : {}),
      };
      rawDb
        .prepare(
          `INSERT INTO posts (case_id, segment, kind, ref_post_id, payload_json, created_at)
           VALUES (?, 1, 'gather', ?, ?, ?)`,
        )
        .run(caseId, qId, JSON.stringify(gatherPayload), now);
    };

    // B1：全员显式 complete + approve
    insertSampleB('case-b-ok', [
      { fromMember: 'r1', payload: { action: { action: 'complete', outcome: 'approve' } } },
      { fromMember: 'r2', payload: { action: { action: 'complete', outcome: 'approve' } } },
    ]);
    // B2：删 replies + 仅 config.reviewVerdict
    insertSampleB('case-b-empty', [], { reviewVerdict: 'approve' });
    // B3：混入隐式动作
    insertSampleB('case-b-implicit', [
      { fromMember: 'r1', payload: { action: { action: 'complete', outcome: 'approve' } } },
      { fromMember: 'r2', payload: { implicit: true, action: { action: 'complete', outcome: 'approve' } } },
    ]);
    // B4：旧 verdict:'approve'
    insertSampleB('case-b-verdict', [
      { fromMember: 'r1', payload: { verdict: 'approve' } },
      { fromMember: 'r2', payload: { verdict: 'approve' } },
    ]);
    // B5：含 actionError
    insertSampleB('case-b-err', [
      { fromMember: 'r1', payload: { action: { action: 'complete', outcome: 'approve' } } },
      { fromMember: 'r2', payload: { actionError: 'invalid_action', action: { action: 'complete', outcome: 'approve' } } },
    ]);
    rawDb.close();

    const store = await openStore(dbPath);
    try {
      const okStatus = store.queryCaseStatus('case-b-ok')!;
      assert.equal(okStatus.exit?.exitClass, 'converged');
      assert.equal(okStatus.exit?.reason, 'review_approved');
      assert.deepEqual(okStatus.exit?.suggestedActions, ['close']);

      // 详情与列表保持一致投影
      const okDetail = store.queryCaseDetail('case-b-ok')!;
      assert.equal(okDetail.exit?.reason, 'review_approved');
      const listed = store.queryCaseListView({ projectId: 'proj-b', detail: 'full' });
      const listedOk = listed.cases.find((c) => c.caseId === 'case-b-ok')!;
      assert.equal(listedOk.exit?.reason, 'review_approved');

      for (const badId of ['case-b-empty', 'case-b-implicit', 'case-b-verdict', 'case-b-err']) {
        const st = store.queryCaseStatus(badId)!;
        assert.equal(st.exit?.exitClass, 'needs_ruling', badId);
        assert.equal(st.exit?.reason, 'review_unverified', badId);
        assert.deepEqual(st.exit?.suggestedActions, ['close'], badId);
      }
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('样本 C：历史 V5 start 控制帖复用同 requestId 必 fail-closed，且 V6 dispatch ephemeralTriState 严格幂等重放/冲突校验', async () => {
  const dir = withTempDir('ovsr-g4-sample-c-');
  const repoDir = path.join(dir, 'fixture');
  const otherDir = path.join(dir, 'other');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');

  try {
    const initStore = await openStore(dbPath);
    initStore.close();

    // 生成等价规范意图 I 并删除顶层 ephemeralTriState（模拟历史无三态旧控制帖）
    const norm = normalizeSingleDispatch({
      brief: '旧案单发查证',
      adapter: 'codex-gpt',
      profile: 'gpt-expert',
      ephemeral: false,
    });
    const parsedIntent = JSON.parse(norm.canonicalIntent) as Record<string, unknown>;
    delete parsedIntent['ephemeralTriState'];
    const legacyCanonicalIntent = JSON.stringify(parsedIntent);
    const frozenCwd = foldPathKey(realpathSafe(repoDir));
    const now = '2026-01-01T00:00:00.000Z';

    const rawDb = await openRawSqlite(dbPath);
    rawDb
      .prepare(
        `INSERT INTO cases (
           id, template, project_id, project_root, title, brief,
           config_json, members_json, state, reason, revision, segment, remaining_runs,
           return_holds_json, current_v, current_q, created_at, updated_at
         ) VALUES ('case-L', 'single', 'proj-1', ?, 'Legacy C', '旧案单发查证', '{}', '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 1, 0, ?, ?)`,
      )
      .run(realpathSafe(repoDir), now, now);

    // 历史 V5 action:'start' 控制帖
    rawDb
      .prepare(
        `INSERT INTO posts (
           case_id, segment, kind, request_id, payload_json, receipt_json, created_at
         ) VALUES ('case-L', 1, 'control', 'req-leg-disp', ?, ?, ?)`,
      )
      .run(
        JSON.stringify({
          action: 'start',
          template: 'single',
          intent: { adapter: 'codex-gpt', workerId: 'gpt-expert' },
          canonicalIntent: legacyCanonicalIntent,
          frozenCwd,
        }),
        JSON.stringify({
          accepted: true,
          requestId: 'req-leg-disp',
          caseId: 'case-L',
          runId: 'run-L',
          segment: 1,
          revision: 1,
          waitId: 'case-L.s1',
        }),
        now,
      );
    rawDb.close();

    const store = await openStore(dbPath);
    const signals = createSignalsStore(path.join(dir, 'sig'));
    const registry = new DriverRegistry({ enableProbeCache: false });
    const settledEv: StopEvidence = { protocolStop: true, forced: false, killExit: null, exitSeen: true, closeSeen: true, residualRisk: null };
    registry.registerAdapter({
      id: 'codex-gpt',
      label: 'Codex Sample C',
      transport: 'stdio',
      implemented: true,
      capabilities: { stop: 'external', inlinePeer: false, resumeSession: true, supportsWorktree: true },
      async probe() { return { id: 'codex-gpt', available: true, reason: null, warnings: [] }; },
      async start(ctx): Promise<DriverRunHandlePort> {
        const outcome = Promise.resolve({ status: 'completed' as const, reportText: 'ok', endTurnReceived: true, stopEvidence: settledEv });
        return { runId: ctx.runId, capabilities: this.capabilities, endTurnReceived: true, async stop() { return settledEv; }, wait: () => outcome };
      },
    });
    const engine = new CaseEngine({ instanceId: 'sc-leg-c', store, drivers: registry, signals });
    const service = new SidecarService({ engine, store, drivers: registry });

    try {
      // 1. V6 dispatch 复用历史 V5 start 控制帖 requestId 必须 fail-closed（REQUEST_CONFLICT），零新增 Run
      await assert.rejects(
        () => service.handleCall({ op: 'dispatch', input: { requestId: 'req-leg-disp', profile: 'gpt-expert', brief: '旧案单发查证', projectPath: repoDir } }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
      );
      assert.equal(store.listRuns({ caseId: 'case-L' }).items.length, 0);

      // 2. V6 dispatch 同号重放幂等，改 ephemeral / brief / 目录均报 REQUEST_CONFLICT
      const d1 = (await service.handleCall({
        op: 'dispatch',
        input: { requestId: 'req-v6-disp-c', profile: 'gpt-expert', brief: 'V6 单发查证', ephemeral: false, projectPath: repoDir },
      })) as { replayed: boolean; runId: string; workerId: string };
      assert.equal(d1.replayed, false);
      await waitUntil(() => store.queryCaseStatus(d1.workerId)?.state === 'closed');
      const dReplay = (await service.handleCall({
        op: 'dispatch',
        input: { requestId: 'req-v6-disp-c', profile: 'gpt-expert', brief: 'V6 单发查证', ephemeral: false, projectPath: repoDir },
      })) as { replayed: boolean; runId: string; workerId: string };
      assert.equal(dReplay.replayed, true);
      assert.equal(dReplay.runId, d1.runId);
      assert.equal(store.listRuns({ caseId: d1.workerId }).items.length, 1);

      for (const bad of [
        { profile: 'gpt-expert', brief: 'V6 单发查证', ephemeral: true, projectPath: repoDir },
        { profile: 'gpt-expert', brief: 'V6 单发查证', projectPath: repoDir },
        { profile: 'gpt-expert', brief: '被篡改的查证', ephemeral: false, projectPath: repoDir },
        { profile: 'gpt-expert', brief: 'V6 单发查证', ephemeral: false, projectPath: otherDir },
      ]) {
        await assert.rejects(
          () => service.handleCall({ op: 'dispatch', input: { requestId: 'req-v6-disp-c', ...bad } }),
          (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.REQUEST_CONFLICT,
        );
      }
    } finally {
      await engine.disposeAll();
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('样本 D：旧持久 Codex single 剥离误标保留 threadId/reconcile、旧非盲 consult 续原线程写 resumedFromRunId、磁盘 v1 workers.json 内存归一化零回写', async () => {
  const dir = withTempDir('ovsr-g4-sample-d-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const dbPath = path.join(dir, 'overseer-v4.sqlite');
  const workersPath = path.join(dir, 'workers.json');

  try {
    const initStore = await openStore(dbPath);
    initStore.close();

    const realRepo = realpathSafe(repoDir);
    const now = '2026-01-01T00:00:00.000Z';
    const rawDb = await openRawSqlite(dbPath);

    // D1：旧持久 Codex single（config:{} 缺 ephemeral/codexDefaultEphemeral，binding 误标 sessionMode:'ephemeral' 但缺 binding.ephemeral）
    // 以及真实临时对照组（input.ephemeral:true）
    rawDb
      .prepare(
        `INSERT INTO cases (
           id, template, project_id, project_root, title, brief,
           config_json, members_json, state, reason, revision, segment, remaining_runs,
           return_holds_json, current_v, current_q, created_at, updated_at
         ) VALUES
           ('case-d-pers', 'single', 'proj-d', ?, 'Legacy Single Pers', '升级前持久单发', '{}', '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 1, 0, ?, ?),
           ('case-d-eph', 'single', 'proj-d', ?, 'Real Ephemeral', '真实临时单发', '{}', '[]', 'closed', 'single_completed', 1, 1, 0, '{}', 1, 0, ?, ?)`,
      )
      .run(realRepo, now, now, realRepo, now, now);

    rawDb
      .prepare(
        `INSERT INTO runs (
           id, case_id, segment, trigger_post_id, member_id, workspace_id,
           adapter, purpose, access, instance_id,
           input_json, execution_json, binding_json,
           session_key, memory_key, turn_id,
           status, reason, send_state, activity_text, result_json,
           created_at, started_at, updated_at, ended_at, released_at
         ) VALUES
           ('run-d-pers', 'case-d-pers', 1, NULL, 'm1', NULL, 'codex-gpt', 'consult', 'read', 'old-sc',
            '{"prompt":"升级前持久单发","turnContext":{"stage":"single","round":1}}', '{}',
            '{"sessionMode":"ephemeral","threadId":"thr-L","turnId":"turn-L"}',
            NULL, NULL, 'turn-L', 'completed', NULL, 'bound', NULL, '{}', ?, ?, ?, ?, ?),
           ('run-d-eph', 'case-d-eph', 1, NULL, 'm1', NULL, 'codex-gpt', 'consult', 'read', 'old-sc',
            '{"prompt":"真实临时单发","ephemeral":true,"turnContext":{"stage":"single","round":1}}', '{}',
            '{"sessionMode":"ephemeral","threadId":"thr-E","turnId":"turn-E"}',
            NULL, NULL, 'turn-E', 'completed', NULL, 'bound', NULL, '{}', ?, ?, ?, ?, ?)`,
      )
      .run(now, now, now, now, now, now, now, now, now, now);

    // D2：旧非盲 consult（删除 config.ephemeral/codexDefaultEphemeral，保留已完成持久首轮 threadId/turnId/released_at）
    rawDb
      .prepare(
        `INSERT INTO cases (
           id, template, project_id, project_root, title, brief,
           config_json, members_json, state, reason, revision, segment, remaining_runs,
           return_holds_json, current_v, current_q, created_at, updated_at
         ) VALUES ('case-d-consult', 'consult', 'proj-d', ?, 'Legacy Consult', '旧非盲咨询', ?, ?, 'waiting', 'consult_gathered', 2, 1, 5, '{}', 0, 1, ?, ?)`,
      )
      .run(
        realRepo,
        JSON.stringify({ caseCwd: realRepo, independentReview: false }),
        JSON.stringify([
          { id: 'c1', role: 'advisor', workerId: 'gpt-expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read' },
        ]),
        now,
        now,
      );

    const qIns = rawDb
      .prepare(
        `INSERT INTO posts (case_id, segment, kind, to_members_json, payload_json, created_at)
         VALUES ('case-d-consult', 1, 'question', '["c1"]', '{"kind":"solicit","stage":"consult","independentReview":false}', ?)`,
      )
      .run(now);
    const qId = Number(qIns.lastInsertRowid);
    rawDb.prepare(`UPDATE cases SET current_q = ? WHERE id = 'case-d-consult'`).run(qId);

    rawDb
      .prepare(
        `INSERT INTO runs (
           id, case_id, segment, trigger_post_id, member_id, workspace_id,
           adapter, purpose, access, instance_id,
           input_json, execution_json, binding_json,
           session_key, memory_key, turn_id,
           status, reason, send_state, activity_text, result_json,
           created_at, started_at, updated_at, ended_at, released_at
         ) VALUES (
           'run-d-c1', 'case-d-consult', 1, ?, 'c1', NULL,
           'codex-gpt', 'consult', 'read', 'old-sc',
           '{"brief":"旧非盲咨询","turnContext":{"stage":"consult"}}',
           '{"model":null,"thoughtLevel":null,"mode":"auto"}',
           '{"threadId":"thr-leg-consult","turnId":"turn-leg-c1"}',
           'codex-thread:thr-leg-consult', NULL, 'turn-leg-c1',
           'completed', NULL, 'bound', NULL, '{}', ?, ?, ?, ?, ?
         )`,
      )
      .run(qId, now, now, now, now, now);

    // D2b：V6 非盲咨询房（含 config.v6 与已完成持久首轮 threadId/turnId/released_at）
    rawDb
      .prepare(
        `INSERT INTO cases (
           id, template, project_id, project_root, title, brief,
           config_json, members_json, state, reason, revision, segment, remaining_runs,
           return_holds_json, current_v, current_q, created_at, updated_at
         ) VALUES ('case-d-v6-consult', 'consult', 'proj-d', ?, 'V6 Consult', 'V6 非盲咨询', ?, ?, 'waiting', 'consult_gathered', 2, 1, 5, '{}', 0, 1, ?, ?)`,
      )
      .run(
        realRepo,
        JSON.stringify({
          caseCwd: realRepo,
          independentReview: false,
          v6: { version: 6, kind: 'room', policy: null, blind: false, nextInlineSlot: 1, rosterRevision: 0, removedMemberIds: [] },
        }),
        JSON.stringify([
          { id: 'c1', role: 'advisor', seatKind: 'inline', profile: 'gpt-expert', adapter: 'codex-gpt', purpose: 'consult', access: 'read' },
        ]),
        now,
        now,
      );
    const qV6Ins = rawDb
      .prepare(
        `INSERT INTO posts (case_id, segment, kind, to_members_json, payload_json, created_at)
         VALUES ('case-d-v6-consult', 1, 'question', '["c1"]', '{"kind":"solicit","stage":"consult","independentReview":false}', ?)`,
      )
      .run(now);
    const qV6Id = Number(qV6Ins.lastInsertRowid);
    rawDb.prepare(`UPDATE cases SET current_q = ? WHERE id = 'case-d-v6-consult'`).run(qV6Id);
    rawDb
      .prepare(
        `INSERT INTO runs (
           id, case_id, segment, trigger_post_id, member_id, workspace_id,
           adapter, purpose, access, instance_id,
           input_json, execution_json, binding_json,
           session_key, memory_key, turn_id,
           status, reason, send_state, activity_text, result_json,
           created_at, started_at, updated_at, ended_at, released_at
         ) VALUES (
           'run-d-v6-c1', 'case-d-v6-consult', 1, ?, 'c1', NULL,
           'codex-gpt', 'consult', 'read', 'old-sc',
           '{"brief":"V6 非盲咨询","turnContext":{"stage":"consult"}}',
           '{"model":null,"thoughtLevel":null,"mode":"auto"}',
           '{"threadId":"thr-v6-consult","turnId":"turn-v6-c1"}',
           'codex-thread:thr-v6-consult', NULL, 'turn-v6-c1',
           'completed', NULL, 'bound', NULL, '{}', ?, ?, ?, ?, ?
         )`,
      )
      .run(qV6Id, now, now, now, now, now);
    rawDb.close();

    // D3：写入真实磁盘 v1 workers.json 原文
    const v1OriginalText =
      '{"schemaVersion":1,"revision":4,"slots":{"worker":{"model":"gemini-4-carbon","effort":"high"}},"presets":[{"id":"custom-opus","adapter":"agy-acp","model":"claude-opus-5-5","effort":"xhigh"}]}';
    fs.writeFileSync(workersPath, v1OriginalText, 'utf8');

    const store = await openStore(dbPath);
    const signals = createSignalsStore(path.join(dir, 'sig'));
    const reconcileSpawn = makeFakeCodexSpawn(
      {
        startThreadId: 'thr-L',
        readReturnThreadId: 'thr-L',
        readTurns: [
          {
            id: 'turn-L',
            status: 'completed',
            items: [{ id: 'it-L', type: 'agentMessage', phase: 'final_answer', text: 'LEGACY_SINGLE_RECONCILE_OK' }],
          },
        ],
      },
      dir,
    );

    const resumedContexts: DriverStartContextPort[] = [];
    const registry = new DriverRegistry({ enableProbeCache: false });
    const settledEv: StopEvidence = {
      protocolStop: true,
      forced: false,
      killExit: null,
      exitSeen: true,
      closeSeen: true,
      residualRisk: null,
    };
    const codexDriver = createCodexGptDriver(reconcileSpawn);
    registry.registerAdapter({
      id: 'codex-gpt',
      label: 'Codex Legacy Test',
      transport: 'stdio',
      implemented: true,
      capabilities: codexDriver.capabilities,
      async probe() {
        return { id: 'codex-gpt', available: true, reason: null, warnings: [] };
      },
      async start(ctx): Promise<DriverRunHandlePort> {
        resumedContexts.push(ctx);
        const outcome = (async () => {
          await ctx.hooks?.onStarted?.({
            binding: {
              ...(ctx.sessionMeta ?? {}),
              threadId: ctx.threadId ?? 'thr-new',
              turnId: 'turn-leg-c2',
              ephemeral: ctx.ephemeral === true,
            },
          });
          return {
            status: 'completed' as const,
            reportText: 'CONTINUED_LEGACY_THREAD',
            endTurnReceived: true,
            stopEvidence: settledEv,
            bindingPatch: {
              ...(ctx.sessionMeta ?? {}),
              threadId: ctx.threadId ?? 'thr-new',
              turnId: 'turn-leg-c2',
              ephemeral: ctx.ephemeral === true,
            },
          };
        })();
        return {
          runId: ctx.runId,
          capabilities: this.capabilities,
          endTurnReceived: true,
          async stop() {
            return settledEv;
          },
          wait: () => outcome,
        };
      },
    });

    const workersLoader = new WorkersConfigLoader(workersPath);
    const engine = new CaseEngine({ instanceId: 'sc-leg-d', store, drivers: registry, signals, runsDir: path.join(dir, 'runs') });
    const service = new SidecarService({
      engine,
      store,
      drivers: registry,
      workersLoader,
      reconcileOptions: { buildSpawnSpec: reconcileSpawn.buildSpawnSpec },
    });

    try {
      // 验证 D1：旧持久 Codex single 剥离误标 sessionMode:'ephemeral'，保留 threadId 与离线 reconcile
      const dPersDetail = (await service.handleCall({
        op: 'query',
        input: { view: 'detail', runId: 'run-d-pers' },
      })) as { binding: Record<string, unknown> };
      assert.equal('sessionMode' in dPersDetail.binding, false, '读边界必须剥离历史误标 sessionMode:ephemeral');
      assert.equal(dPersDetail.binding['threadId'], 'thr-L');

      const dPersStatus = (await service.handleCall({
        op: 'query',
        input: { view: 'status', runId: 'run-d-pers' },
      })) as { threadId?: string };
      assert.equal(dPersStatus.threadId, 'thr-L');

      const dPersRec = (await service.handleCall({
        op: 'query',
        input: { view: 'reconcile', runId: 'run-d-pers' },
      })) as { observedStatus: string; replyExcerpt: string };
      assert.equal(dPersRec.observedStatus, 'completed');
      assert.ok(dPersRec.replyExcerpt.includes('LEGACY_SINGLE_RECONCILE_OK'));

      // 真实临时对照组保留 ephemeral，不返回 threadId 且拒绝 reconcile
      const dEphStatus = (await service.handleCall({
        op: 'query',
        input: { view: 'status', runId: 'run-d-eph' },
      })) as { threadId?: string };
      assert.equal(dEphStatus.threadId, undefined);
      await assert.rejects(
        () => service.handleCall({ op: 'query', input: { view: 'reconcile', runId: 'run-d-eph' } }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
      );

      // 验证 D2a：历史 V5 非盲 consult 严格只读（step 报 UNSUPPORTED/legacy_v5_case_readonly）
      await assert.rejects(
        () =>
          service.handleCall({
            op: 'case',
            input: {
              action: 'step',
              requestId: 'req-d-consult-readonly',
              caseId: 'case-d-consult',
              expectedRevision: 2,
              next: 'continue',
              message: '旧案禁止 step',
            },
          }),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.UNSUPPORTED &&
          err.reason === 'legacy_v5_case_readonly',
      );

      // 验证 D2b：V6 非盲 consult step(next:'continue') 续原线程 thr-v6-consult 并写 resumedFromRunId
      const resumed = (await service.handleCall({
        op: 'case',
        input: {
          action: 'step',
          requestId: 'req-d-consult-step',
          caseId: 'case-d-v6-consult',
          expectedRevision: 2,
          next: 'continue',
          targetMembers: ['c1'],
          message: '继续 V6 非盲咨询',
        },
      })) as { runIds: string[] };
      await waitUntil(() => store.queryCaseStatus('case-d-v6-consult')?.state === 'waiting');
      assert.equal(resumedContexts.length, 1);
      assert.equal(resumedContexts[0]!.threadId, 'thr-v6-consult');
      assert.equal(resumedContexts[0]!.expectedLastTurnId, 'turn-v6-c1');
      assert.equal(resumedContexts[0]!.ephemeral, false);
      const run2 = store.queryRunDetail(resumed.runIds[0]!, 'internal_gather')!;
      assert.equal(run2.binding['resumedFromRunId'], 'run-d-v6-c1');

      // 验证 D3：磁盘 v1 workers.json 内存归一化为 v2，磁盘原文逐字不变
      const catalog = (await service.handleCall({
        op: 'query',
        input: { view: 'projects', includeWorkers: true },
      })) as {
        workersRevision: number;
        workersSource: string;
        workers: Array<{ id: string; model: string | null; memoryScope: string | null; inlinePeer: boolean }>;
      };
      assert.equal(catalog.workersRevision, 4);
      assert.equal(catalog.workersSource, 'file_v1');
      const wSlot = catalog.workers.find((w) => w.id === 'worker')!;
      assert.equal(wSlot.model, 'gemini-4-carbon');
      const opus = catalog.workers.find((w) => w.id === 'custom-opus')!;
      assert.equal(opus.memoryScope, null);
      assert.equal(opus.inlinePeer, false);
      assert.equal(fs.readFileSync(workersPath, 'utf8'), v1OriginalText, 'v1 workers.json 严禁写回磁盘');
    } finally {
      await engine.disposeAll();
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
