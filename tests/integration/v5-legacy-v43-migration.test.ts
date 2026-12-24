// tests/integration/v5-legacy-v43-migration.test.ts — P0-1/P0-2 回归测试：v4.3.0 DDL 原子迁移、冷备、历史未发布盲审防泄密、孤儿恢复与写入连续性

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { createRuntimeLayout } from '@ovsr/platform';
import {
  DriverRegistry,
  type DriverAdapter,
  type DriverRunHandle,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { startSidecar } from '@ovsr/sidecar/entry';
import { createMcpServer } from '@ovsr/mcp';
import { createIsolatedOfflineEnv } from '../support/test-env.ts';

interface SqliteDbCtor {
  new (dbPath: string): {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...args: unknown[]): unknown;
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

/** 构造与现役 v4.3.0 生产账本一致的 STRICT 4 表 DDL（INTEGER epoch-ms 时间戳、solicit/broadcast/ask/handover、NULL current_v/current_q）。 */
const LEGACY_V43_DDL = `
CREATE TABLE cases (
  id TEXT PRIMARY KEY,
  template TEXT NOT NULL CHECK(template IN ('single', 'consult', 'review_loop', 'salon')),
  project_id TEXT NOT NULL,
  project_root TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  actor_subject TEXT,
  conversation_id TEXT,
  config_json TEXT NOT NULL CHECK(json_valid(config_json)),
  members_json TEXT NOT NULL CHECK(json_valid(members_json)),
  state TEXT NOT NULL CHECK(state IN ('running', 'waiting', 'closed')),
  reason TEXT,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  segment INTEGER NOT NULL CHECK(segment >= 1),
  remaining_runs INTEGER NOT NULL CHECK(remaining_runs >= 0),
  return_holds_json TEXT,
  current_v INTEGER,
  current_q INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
) STRICT;

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  checkout_key TEXT NOT NULL UNIQUE,
  checkout_root TEXT NOT NULL,
  repo_key TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('direct', 'worktree')),
  base_commit TEXT,
  owner_case_id TEXT REFERENCES cases(id),
  writer_run_id TEXT,
  lifecycle_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE TABLE posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  segment INTEGER NOT NULL CHECK(segment >= 1),
  kind TEXT NOT NULL CHECK(kind IN ('control', 'delivery', 'solicit', 'reply', 'ask', 'handover', 'broadcast')),
  from_member TEXT,
  to_members_json TEXT CHECK(to_members_json IS NULL OR json_valid(to_members_json)),
  ref_post_id INTEGER REFERENCES posts(id),
  source_run_id TEXT,
  request_id TEXT,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  segment INTEGER NOT NULL CHECK(segment >= 1),
  trigger_post_id INTEGER REFERENCES posts(id),
  member_id TEXT NOT NULL,
  workspace_id TEXT REFERENCES workspaces(id),
  adapter TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK(purpose IN ('research', 'implement', 'review')),
  access TEXT NOT NULL CHECK(access IN ('read', 'write')),
  instance_id TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK(json_valid(input_json)),
  execution_json TEXT NOT NULL CHECK(json_valid(execution_json)),
  binding_json TEXT,
  session_key TEXT,
  memory_key TEXT,
  turn_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('starting', 'running', 'stopping', 'completed', 'blocked', 'failed', 'cancelled', 'unknown')),
  reason TEXT,
  send_state TEXT NOT NULL CHECK(send_state IN ('none', 'sending', 'bound')),
  activity_text TEXT,
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER,
  released_at INTEGER
) STRICT;

CREATE UNIQUE INDEX posts_request_uq ON posts(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX cases_list_idx ON cases(updated_at DESC, id DESC);
CREATE INDEX runs_case_idx ON runs(case_id, created_at ASC, id ASC);
CREATE INDEX posts_case_idx ON posts(case_id, id ASC);
PRAGMA user_version = 5;
`;

function makeStubRegistry(): DriverRegistry {
  const reg = new DriverRegistry();
  for (const id of ['agy-acp', 'codex-gpt'] as const) {
    const stub: DriverAdapter = {
      id,
      label: `Stub ${id}`,
      transport: 'fake',
      implemented: true,
      capabilities: {
        stop: 'protocol',
        supportsImages: true,
        supportsWorktree: true,
        resumeSession: true,
        inlinePeer: true,
      },
      probe: async () => ({ available: true, warnings: [] }),
      start: async (ctx): Promise<DriverRunHandle> => {
        await ctx.hooks?.onBeforeSend?.();
        await ctx.hooks?.onStarted?.({ activityText: 'running' });
        return {
          runId: ctx.runId,
          capabilities: { stop: 'protocol' },
          endTurnReceived: true,
          wait: async () => ({
            status: 'completed' as const,
            reportText: `stub-ok:${id}:${ctx.brief}`,
            summary: `stub-ok:${id}:${ctx.purpose}:${ctx.access}`,
          }),
          stop: async () => ({
            requested: true,
            protocolStop: true,
            forced: false,
            killExit: null,
            exitSeen: true,
            closeSeen: true,
            residualRisk: null,
          }),
        };
      },
    };
    reg.registerAdapter(stub);
  }
  return reg;
}

function seedLegacyV43Database(
  DatabaseSync: SqliteDbCtor,
  dbPath: string,
  repoDir: string,
  blindArtifactPath: string,
  publishedArtifactPath: string,
): void {
  const db = new DatabaseSync(dbPath);
  const ts = 1_760_000_000_000;
  try {
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(LEGACY_V43_DDL);

    const insertCase = db.prepare(`
      INSERT INTO cases (
        id, template, project_id, project_root, title, brief,
        actor_subject, conversation_id, config_json, members_json,
        state, reason, revision, segment, remaining_runs, return_holds_json,
        current_v, current_q, created_at, updated_at, closed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertCase.run(
      'case-v43-blind', 'review_loop', 'proj-v43', repoDir,
      'Legacy v4.3.0 Blind Review Case', 'Verify migration and blind review isolation',
      'host', null, JSON.stringify({ independentReview: true }),
      JSON.stringify([
        { id: 'author', role: 'author', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
        { id: 'rev_a', role: 'reviewer', adapter: 'agy-acp', purpose: 'review', access: 'read' },
        { id: 'rev_b', role: 'reviewer', adapter: 'codex-gpt', purpose: 'review', access: 'read' },
      ]),
      'waiting', 'awaiting_blind_review', 2, 1, 4, null, null, null, ts, ts + 5000, null,
    );
    insertCase.run(
      'case-v43-orphan', 'consult', 'proj-v43', repoDir,
      'Legacy v4.3.0 Orphan Run Case', 'Orphan recovery test',
      'host', null, JSON.stringify({}),
      JSON.stringify([
        { id: 'advisor', role: 'advisor', adapter: 'codex-gpt', purpose: 'research', access: 'read' },
      ]),
      'running', null, 1, 1, 2, null, null, null, ts, ts + 1000, null,
    );

    db.prepare(`
      INSERT INTO workspaces (
        id, checkout_key, checkout_root, repo_key, kind, base_commit,
        owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('ws-v43-direct', repoDir.toLowerCase(), repoDir, null, 'direct', 'abc1234', null, null, null, ts, ts);

    const insertPost = db.prepare(`
      INSERT INTO posts (
        id, case_id, segment, kind, from_member, to_members_json,
        ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertRun = db.prepare(`
      INSERT INTO runs (
        id, case_id, segment, trigger_post_id, member_id, workspace_id,
        adapter, purpose, access, instance_id, input_json, execution_json,
        binding_json, session_key, memory_key, turn_id, status, reason,
        send_state, activity_text, result_json,
        created_at, started_at, updated_at, ended_at, released_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insertPost.run(
      1, 'case-v43-blind', 1, 'control', 'host', null, null, null, 'req-v43-start',
      JSON.stringify({ action: 'start' }), JSON.stringify({ ok: true, action: 'start' }), ts,
    );

    // 未发布盲审 solicit (id=10) + hidden run + reply/ask/handover
    insertPost.run(
      10, 'case-v43-blind', 1, 'solicit', 'host', JSON.stringify(['rev_a', 'rev_b']), null, null, null,
      JSON.stringify({ independentReview: true, title: 'unpublished blind round', version: 1 }), null, ts + 1000,
    );
    insertRun.run(
      'run-v43-blind-hidden', 'case-v43-blind', 1, 10, 'rev_a', 'ws-v43-direct',
      'agy-acp', 'review', 'read', 'old-v43-instance',
      JSON.stringify({ brief: 'blind review prompt' }), JSON.stringify({ adapter: 'agy-acp' }),
      null, null, null, null, 'completed', null, 'bound', 'done',
      JSON.stringify({
        summary: 'SECRET_BLIND_REPORT_V43',
        reportText: 'SECRET_BLIND_REPORT_V43',
        reportPath: blindArtifactPath,
        artifactPaths: [blindArtifactPath],
      }),
      ts + 1100, ts + 1150, ts + 1800, ts + 1800, ts + 1800,
    );
    insertPost.run(
      11, 'case-v43-blind', 1, 'reply', 'rev_a', JSON.stringify(['host']), 10, 'run-v43-blind-hidden', null,
      JSON.stringify({ summary: 'SECRET_BLIND_REPLY_V43', verdict: 'changes_requested' }), null, ts + 1850,
    );
    insertPost.run(
      12, 'case-v43-blind', 1, 'ask', 'rev_a', JSON.stringify(['rev_b']), 10, 'run-v43-blind-hidden', null,
      JSON.stringify({ question: 'SECRET_BLIND_ASK_V43' }), null, ts + 1900,
    );
    insertPost.run(
      13, 'case-v43-blind', 1, 'handover', 'rev_b', JSON.stringify(['rev_a']), 12, null, null,
      JSON.stringify({ note: 'SECRET_BLIND_HANDOVER_V43' }), null, ts + 1950,
    );

    // 已发布盲审 solicit (id=20) + run + reply + broadcast (id=22)
    insertPost.run(
      20, 'case-v43-blind', 1, 'solicit', 'host', JSON.stringify(['rev_a']), null, null, null,
      JSON.stringify({ independentReview: true, title: 'published round', version: 2 }), null, ts + 2000,
    );
    insertRun.run(
      'run-v43-published', 'case-v43-blind', 1, 20, 'rev_a', 'ws-v43-direct',
      'agy-acp', 'review', 'read', 'old-v43-instance',
      JSON.stringify({ brief: 'published review prompt' }), JSON.stringify({ adapter: 'agy-acp' }),
      null, null, null, null, 'completed', null, 'bound', 'done',
      JSON.stringify({
        summary: 'VISIBLE_PUBLISHED_REPORT_V43',
        reportText: 'VISIBLE_PUBLISHED_REPORT_V43',
        reportPath: publishedArtifactPath,
        artifactPaths: [publishedArtifactPath],
      }),
      ts + 2100, ts + 2150, ts + 2500, ts + 2500, ts + 2500,
    );
    insertPost.run(
      21, 'case-v43-blind', 1, 'reply', 'rev_a', JSON.stringify(['host']), 20, 'run-v43-published', null,
      JSON.stringify({ summary: 'VISIBLE_PUBLISHED_REPLY_V43', verdict: 'approve' }), null, ts + 2600,
    );
    insertPost.run(
      22, 'case-v43-blind', 1, 'broadcast', 'host', JSON.stringify(['author', 'rev_a', 'rev_b']), 20, null, null,
      JSON.stringify({ summary: 'VISIBLE_BROADCAST_V43', replyPostIds: [21] }), null, ts + 2700,
    );

    // 孤儿运行（验证 recover()）
    insertRun.run(
      'run-v43-orphan', 'case-v43-orphan', 1, null, 'advisor', 'ws-v43-direct',
      'codex-gpt', 'research', 'read', 'dead-v43-instance',
      JSON.stringify({ brief: 'orphan prompt' }), JSON.stringify({ adapter: 'codex-gpt' }),
      null, null, null, null, 'running', null, 'bound', 'stale', null,
      ts + 3000, ts + 3050, ts + 3100, null, null,
    );
  } finally {
    db.close();
  }
}

test('P0-1 & P0-2：v4.3.0 SQLite DDL 原子迁移、冷备、盲审防泄密、孤儿恢复与迁移后写入连续性', async () => {
  const DatabaseSync = await loadSqliteCtor();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v43-mig-test-'));
  const dataDir = path.join(tmpRoot, 'data');
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  const blindArtifactPath = path.join(tmpRoot, 'blind-secret.md');
  const publishedArtifactPath = path.join(tmpRoot, 'published-report.md');
  fs.writeFileSync(blindArtifactPath, 'SECRET_BLIND_ARTIFACT_V43\n', 'utf8');
  fs.writeFileSync(publishedArtifactPath, 'VISIBLE_PUBLISHED_ARTIFACT_V43\n', 'utf8');

  const iso = createIsolatedOfflineEnv({ rootDir: tmpRoot });
  const layout = createRuntimeLayout({ profile: 'next', mode: 'dev', pluginDataDir: dataDir, env: iso.env });

  seedLegacyV43Database(DatabaseSync, layout.dbPath, repoDir, blindArtifactPath, publishedArtifactPath);

  const store = await openStore(layout.dbPath);
  try {
    const backupPath = `${layout.dbPath}.v43-backup.sqlite`;
    assert.equal(fs.existsSync(backupPath), true, '迁移前必须生成 .v43-backup.sqlite 冷备');

    const backupDb = new DatabaseSync(backupPath);
    try {
      const cols = backupDb.prepare('PRAGMA table_info(cases);').all() as Array<{ name: string; type: string }>;
      assert.equal(cols.find((c) => c.name === 'created_at')?.type, 'INTEGER');
    } finally {
      backupDb.close();
    }

    const migratedDb = new DatabaseSync(layout.dbPath);
    try {
      const ic = migratedDb.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
      assert.equal(ic.integrity_check, 'ok');
      assert.equal(migratedDb.prepare('PRAGMA foreign_key_check;').all().length, 0);

      const post10 = migratedDb.prepare('SELECT kind FROM posts WHERE id = 10').get() as { kind: string };
      const post12 = migratedDb.prepare('SELECT kind, payload_json FROM posts WHERE id = 12').get() as { kind: string; payload_json: string };
      const post13 = migratedDb.prepare('SELECT kind, payload_json FROM posts WHERE id = 13').get() as { kind: string; payload_json: string };
      const post22 = migratedDb.prepare('SELECT kind FROM posts WHERE id = 22').get() as { kind: string };
      assert.equal(post10.kind, 'question');
      assert.equal(post12.kind, 'question');
      assert.equal(JSON.parse(post12.payload_json).kind, 'ask');
      assert.equal(post13.kind, 'question');
      assert.equal(JSON.parse(post13.payload_json).kind, 'handover');
      assert.equal(post22.kind, 'gather');

      const caseRow = migratedDb
        .prepare('SELECT current_v, current_q, created_at FROM cases WHERE id = ?')
        .get('case-v43-blind') as { current_v: number; current_q: number; created_at: string };
      assert.equal(caseRow.current_v, 0);
      assert.equal(caseRow.current_q, 0);
      assert.match(caseRow.created_at, /^\d{4}-\d{2}-\d{2}T/);
    } finally {
      migratedDb.close();
    }

    const recovered = store.recover({ instanceId: 'new-v5-instance' });
    assert.ok(recovered.recoveredRunIds.includes('run-v43-orphan'));

    // P0-2：未发布盲审严禁泄漏 reply/run/reportPreview/artifact；已发布轮次正常可见
    const detail = store.queryCaseDetailView('case-v43-blind', { detail: 'full' });
    assert.ok(detail);
    const serialized = JSON.stringify(detail);
    for (const secret of [
      'SECRET_BLIND_REPORT_V43',
      'SECRET_BLIND_REPLY_V43',
      'SECRET_BLIND_ASK_V43',
      'SECRET_BLIND_HANDOVER_V43',
    ]) {
      assert.equal(serialized.includes(secret), false, `未发布盲审泄漏敏感内容: ${secret}`);
    }
    assert.equal(serialized.includes('VISIBLE_PUBLISHED_REPLY_V43'), true);
    assert.equal(serialized.includes('VISIBLE_BROADCAST_V43'), true);
    assert.equal(detail.blindReviewPending, true);

    const hiddenStatus = store.queryRunStatusView('run-v43-blind-hidden');
    assert.ok(hiddenStatus);
    assert.equal(hiddenStatus.hidden, true);
    assert.equal(JSON.stringify(hiddenStatus).includes('SECRET_BLIND_REPORT_V43'), false);

    const hiddenDetail = store.queryRunDetailView('run-v43-blind-hidden');
    assert.ok(hiddenDetail);
    assert.equal(hiddenDetail.hidden, true);
    assert.equal(hiddenDetail.reportPreview, null);
    assert.equal(JSON.stringify(hiddenDetail).includes('SECRET_BLIND_REPORT_V43'), false);

    let blindDiskReadCalled = false;
    const hiddenArt = store.queryArtifactView({
      runId: 'run-v43-blind-hidden',
      kind: 'report',
      readFileBytes: (p) => {
        blindDiskReadCalled = true;
        return fs.readFileSync(p);
      },
    });
    assert.equal(blindDiskReadCalled, false, '未发布盲审 artifact 必须在读盘前拦截');
    assert.equal(hiddenArt.hidden, true);
    assert.equal((hiddenArt as { blindPending?: boolean }).blindPending, true);
    assert.equal(hiddenArt.reason, 'blind_review_pending');
    assert.equal(JSON.stringify(hiddenArt).includes('SECRET_BLIND_ARTIFACT_V43'), false);

    const pubStatus = store.queryRunStatusView('run-v43-published');
    assert.ok(pubStatus);
    assert.equal(pubStatus.hidden, undefined);

    const pubDetail = store.queryRunDetailView('run-v43-published');
    assert.ok(pubDetail);
    assert.equal(pubDetail.hidden, undefined);
    assert.equal(JSON.stringify(pubDetail).includes('VISIBLE_PUBLISHED_REPORT_V43'), true);

    const pubArt = store.queryArtifactView({
      runId: 'run-v43-published',
      kind: 'report',
      readFileBytes: (p) => fs.readFileSync(p),
    });
    assert.equal((pubArt as { hidden?: boolean }).hidden, false);
    assert.equal(JSON.stringify(pubArt).includes('VISIBLE_PUBLISHED_ARTIFACT_V43'), true);
  } finally {
    store.close();
  }

  // 迁移后启动 Sidecar + MCP 执行新 dispatch 与 case(start)，确认 posts.id 严格延续
  const sidecar = await startSidecar({ layout, env: iso.env, driverRegistry: makeStubRegistry() });
  try {
    const mcp = createMcpServer({ layout, env: iso.env });
    let idSeq = 1;
    const call = async (name: string, args: Record<string, unknown>) => {
      const resp = await mcp.handleMessage({
        jsonrpc: '2.0',
        id: idSeq++,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.ok(resp && resp.result);
      return (resp.result as { structuredContent: { ok: boolean; data?: any; error?: any } }).structuredContent;
    };

    const d = await call('overseer_dispatch', {
      requestId: 'req-post-mig-dispatch',
      adapter: 'agy-acp',
      purpose: 'consult',
      brief: 'post migration dispatch',
      projectPath: repoDir,
    });
    assert.equal(d.ok, true, JSON.stringify(d));

    const c = await call('overseer_case', {
      action: 'start',
      requestId: 'req-post-mig-case',
      template: 'consult',
      brief: 'post migration case',
      projectPath: repoDir,
      members: [{ id: 'adv', profile: 'worker', role: 'advisor' }],
    });
    assert.equal(c.ok, true, JSON.stringify(c));

    await call('overseer_wait', {
      targets: [
        { kind: 'case', caseId: d.data.caseId },
        { kind: 'case', caseId: c.data.caseId },
      ],
      mode: 'all',
      timeoutSec: 10,
    });

    const db = new DatabaseSync(layout.dbPath);
    try {
      const newPost = db.prepare('SELECT id FROM posts WHERE request_id = ?').get('req-post-mig-dispatch') as { id: number };
      assert.ok(newPost.id > 22, `迁移后新 posts.id 必须延续 >22，实际为 ${newPost.id}`);
      const ic = db.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
      assert.equal(ic.integrity_check, 'ok');
      assert.equal(db.prepare('PRAGMA foreign_key_check;').all().length, 0);
    } finally {
      db.close();
    }
  } finally {
    await sidecar.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P0-1 Fail-Closed：未知混合 DDL、非 STRICT/附加表、部分 INTEGER 时间列与零字节冷备均被拒绝，且保留 sqlite_sequence', async () => {
  const DatabaseSync = await loadSqliteCtor();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v43-r2-hardening-'));
  try {
    // 1. 混合 DDL（同时含 solicit 与 question）-> incompatible_schema_ddl
    const mixedPath = path.join(tmpRoot, 'mixed.sqlite');
    const mixedDb = new DatabaseSync(mixedPath);
    try {
      mixedDb.exec(LEGACY_V43_DDL.replace("'broadcast')", "'broadcast', 'question')"));
    } finally {
      mixedDb.close();
    }
    await assert.rejects(
      () => openStore(mixedPath),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'incompatible_schema_ddl',
    );

    // 2. 非 STRICT 旧库 + 附加业务表与唯一索引 -> 拒绝且不删除附加表/索引
    const extraPath = path.join(tmpRoot, 'extra.sqlite');
    const extraDb = new DatabaseSync(extraPath);
    try {
      extraDb.exec(LEGACY_V43_DDL.replaceAll(') STRICT;', ');'));
      extraDb.exec(`
        CREATE TABLE custom_meta (k TEXT PRIMARY KEY, v TEXT);
        CREATE UNIQUE INDEX custom_meta_v_uq ON custom_meta(v);
      `);
    } finally {
      extraDb.close();
    }
    await assert.rejects(
      () => openStore(extraPath),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'incompatible_schema_ddl',
    );
    const verifyExtra = new DatabaseSync(extraPath);
    try {
      const idx = verifyExtra
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'custom_meta_v_uq'`)
        .get() as { name?: string } | undefined;
      assert.equal(idx?.name, 'custom_meta_v_uq', '拒绝迁移时严禁破坏附加表索引');
    } finally {
      verifyExtra.close();
    }

    // 3. 原生 v5 库仅把 cases.updated_at 改成 INTEGER -> incompatible_schema_ddl
    const mixedV5Path = path.join(tmpRoot, 'mixed-v5.sqlite');
    const sInit = await openStore(mixedV5Path);
    sInit.close();
    const mv5 = new DatabaseSync(mixedV5Path);
    try {
      const origSql = (mv5.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='cases'`).get() as { sql: string }).sql;
      mv5.exec('PRAGMA foreign_keys = OFF;');
      mv5.exec('ALTER TABLE cases RENAME TO _cases_old;');
      mv5.exec(origSql.replace('updated_at TEXT NOT NULL', 'updated_at INTEGER NOT NULL'));
      mv5.exec('DROP TABLE _cases_old;');
      mv5.exec('PRAGMA foreign_keys = ON;');
    } finally {
      mv5.close();
    }
    await assert.rejects(
      () => openStore(mixedV5Path),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'incompatible_schema_ddl',
    );

    // 4. 现存零字节冷备文件 -> legacy_backup_invalid，绝不原地迁移
    const zeroBakPath = path.join(tmpRoot, 'zero-bak.sqlite');
    const repoDir = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    seedLegacyV43Database(
      DatabaseSync,
      zeroBakPath,
      repoDir,
      path.join(tmpRoot, 'b.md'),
      path.join(tmpRoot, 'p.md'),
    );
    fs.writeFileSync(`${zeroBakPath}.v43-backup.sqlite`, '');
    await assert.rejects(
      () => openStore(zeroBakPath),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INTERNAL_ERROR &&
        err.reason === 'legacy_backup_invalid',
    );
    const untouched = new DatabaseSync(zeroBakPath);
    try {
      const cols = untouched.prepare('PRAGMA table_info(cases);').all() as Array<{ name: string; type: string }>;
      assert.equal(cols.find((c) => c.name === 'created_at')?.type, 'INTEGER', '冷备校验失败时必须保持原库未迁移');
    } finally {
      untouched.close();
    }

    // 5. 删除末尾帖子后 sqlite_sequence 高于 MAX(id)：迁移不得回退 sequence
    const seqDbPath = path.join(tmpRoot, 'seq-keep.sqlite');
    seedLegacyV43Database(
      DatabaseSync,
      seqDbPath,
      repoDir,
      path.join(tmpRoot, 'b.md'),
      path.join(tmpRoot, 'p.md'),
    );
    const prepSeq = new DatabaseSync(seqDbPath);
    try {
      prepSeq.prepare(`DELETE FROM posts WHERE id = 22`).run();
      prepSeq.prepare(`UPDATE sqlite_sequence SET seq = 99 WHERE name = 'posts'`).run();
    } finally {
      prepSeq.close();
    }
    const seqStore = await openStore(seqDbPath);
    seqStore.close();
    const afterSeq = new DatabaseSync(seqDbPath);
    try {
      const row = afterSeq.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'posts'`).get() as { seq: number };
      assert.ok(row.seq >= 99, `迁移后 sqlite_sequence 严禁回退，期望 >=99，实际 ${row.seq}`);
    } finally {
      afterSeq.close();
    }

    // 6. 旧表含多余列 business_note -> incompatible_schema_ddl（严禁静默丢列）
    const extraColPath = path.join(tmpRoot, 'extra-col.sqlite');
    const ecDb = new DatabaseSync(extraColPath);
    try {
      ecDb.exec(LEGACY_V43_DDL.replace('closed_at INTEGER', 'closed_at INTEGER,\n  business_note TEXT'));
    } finally {
      ecDb.close();
    }
    await assert.rejects(
      () => openStore(extraColPath),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'incompatible_schema_ddl',
    );

    // 7. posts.kind 缺 broadcast 或 runs.purpose 混入 consult -> incompatible_schema_ddl
    const missBroadcastPath = path.join(tmpRoot, 'miss-broadcast.sqlite');
    const mbDb = new DatabaseSync(missBroadcastPath);
    try {
      mbDb.exec(LEGACY_V43_DDL.replace(", 'broadcast'", ''));
    } finally {
      mbDb.close();
    }
    await assert.rejects(
      () => openStore(missBroadcastPath),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'incompatible_schema_ddl',
    );

    const consultPurposePath = path.join(tmpRoot, 'consult-purpose.sqlite');
    const cpDb = new DatabaseSync(consultPurposePath);
    try {
      cpDb.exec(LEGACY_V43_DDL.replace("'review')", "'review', 'consult')"));
    } finally {
      cpDb.close();
    }
    await assert.rejects(
      () => openStore(consultPurposePath),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'incompatible_schema_ddl',
    );

    // 8. 首次迁移因外键冲突回滚后，修复旧库并新增 Case 再重试：须生成包含新 Case 的最新有效冷备，不得仅复用旧冷备
    const retryPath = path.join(tmpRoot, 'retry-backup.sqlite');
    seedLegacyV43Database(
      DatabaseSync,
      retryPath,
      repoDir,
      path.join(tmpRoot, 'b.md'),
      path.join(tmpRoot, 'p.md'),
    );
    const badFk = new DatabaseSync(retryPath);
    try {
      badFk.exec('PRAGMA foreign_keys = OFF;');
      badFk.prepare(
        `INSERT INTO posts (id, case_id, segment, kind, from_member, ref_post_id, payload_json, created_at) VALUES (99, 'missing-case', 1, 'reply', 'rev_b', 10, '{}', 1760000000000)`,
      ).run();
    } finally {
      badFk.close();
    }
    await assert.rejects(
      () => openStore(retryPath),
      (err: unknown) => err instanceof ContractError && err.reason === 'legacy_migration_fk_violation',
    );
    const fixDb = new DatabaseSync(retryPath);
    try {
      fixDb.prepare('DELETE FROM posts WHERE id = 99').run();
      fixDb.prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, revision, segment, remaining_runs, created_at, updated_at)
         VALUES ('case-v43-added-after-rollback', 'single', 'proj-v43', ?, 'Added', 'Added', '{}', '[]', 'closed', 1, 1, 0, 1760000000000, 1760000000000)`,
      ).run(repoDir);
    } finally {
      fixDb.close();
    }
    const retryStore = await openStore(retryPath);
    retryStore.close();
    const freshBackups = fs
      .readdirSync(tmpRoot)
      .filter((f) => f.startsWith('retry-backup.sqlite.v43-backup-') && f.endsWith('.sqlite'));
    assert.equal(freshBackups.length, 1, '重试迁移必须另建最新冷备副本');
    const freshBakDb = new DatabaseSync(path.join(tmpRoot, freshBackups[0]!));
    try {
      const hasAdded = freshBakDb
        .prepare('SELECT id FROM cases WHERE id = ?')
        .get('case-v43-added-after-rollback') as { id?: string } | undefined;
      assert.equal(hasAdded?.id, 'case-v43-added-after-rollback', '最新冷备必须包含修复后新增的 Case');
    } finally {
      freshBakDb.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
