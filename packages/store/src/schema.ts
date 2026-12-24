// packages/store/src/schema.ts — overseer-v4.sqlite (user_version=5) 精确 4 表 STRICT Schema 与 10 索引核验

import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { runImmediateTransaction, type SqliteDatabaseLike } from './db-types.ts';
import {
  assertNativeV5SchemaColumns,
  isLegacyV43Schema,
  migrateLegacyV43Schema,
  type OpenReadOnlyDb,
} from './migrate-v43.ts';

export const STORE_SCHEMA_VERSION = 5 as const;

export const EXPECTED_TABLES = Object.freeze([
  'cases',
  'workspaces',
  'runs',
  'posts',
] as const);

export const EXPECTED_INDEXES = Object.freeze([
  'posts_request_uq',
  'posts_run_kind_uq',
  'posts_reply_uq',
  'posts_gather_uq',
  'runs_active_session_uq',
  'runs_active_memory_uq',
  'cases_list_idx',
  'runs_case_idx',
  'runs_list_idx',
  'posts_case_idx',
] as const);

export const SCHEMA_DDL = `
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
  return_holds_json TEXT NOT NULL CHECK(json_valid(return_holds_json)),
  current_v INTEGER NOT NULL DEFAULT 0 CHECK(current_v >= 0),
  current_q INTEGER NOT NULL DEFAULT 0 CHECK(current_q >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
) STRICT;

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  checkout_key TEXT NOT NULL UNIQUE,
  checkout_root TEXT NOT NULL,
  repo_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('direct', 'worktree')),
  base_commit TEXT,
  owner_case_id TEXT REFERENCES cases(id),
  writer_run_id TEXT,
  lifecycle_json TEXT NOT NULL CHECK(json_valid(lifecycle_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id),
  segment INTEGER NOT NULL CHECK(segment >= 1),
  trigger_post_id INTEGER REFERENCES posts(id),
  member_id TEXT NOT NULL,
  workspace_id TEXT REFERENCES workspaces(id),
  adapter TEXT NOT NULL,
  purpose TEXT NOT NULL,
  access TEXT NOT NULL CHECK(access IN ('read', 'write')),
  instance_id TEXT NOT NULL,
  input_json TEXT NOT NULL CHECK(json_valid(input_json)),
  execution_json TEXT NOT NULL CHECK(json_valid(execution_json)),
  binding_json TEXT NOT NULL CHECK(json_valid(binding_json)),
  session_key TEXT,
  memory_key TEXT,
  turn_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('starting', 'running', 'stopping', 'completed', 'blocked', 'failed', 'cancelled', 'unknown')),
  reason TEXT,
  send_state TEXT NOT NULL CHECK(send_state IN ('none', 'sending', 'bound')),
  activity_text TEXT,
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  created_at TEXT NOT NULL,
  started_at TEXT,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  released_at TEXT,
  UNIQUE(trigger_post_id, member_id)
) STRICT;

CREATE TABLE posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  case_id TEXT NOT NULL REFERENCES cases(id),
  segment INTEGER NOT NULL CHECK(segment >= 1),
  kind TEXT NOT NULL CHECK(kind IN ('control', 'brief', 'delivery', 'question', 'reply', 'note', 'gather')),
  from_member TEXT,
  to_members_json TEXT CHECK(to_members_json IS NULL OR json_valid(to_members_json)),
  ref_post_id INTEGER REFERENCES posts(id),
  source_run_id TEXT REFERENCES runs(id),
  request_id TEXT,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)),
  created_at TEXT NOT NULL,
  CHECK(
    (kind = 'control' AND request_id IS NOT NULL AND receipt_json IS NOT NULL)
    OR (kind != 'control' AND request_id IS NULL AND receipt_json IS NULL)
  ),
  CHECK(kind != 'reply' OR (ref_post_id IS NOT NULL AND from_member IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX posts_request_uq
  ON posts(request_id)
  WHERE request_id IS NOT NULL;

CREATE UNIQUE INDEX posts_run_kind_uq
  ON posts(source_run_id, kind)
  WHERE source_run_id IS NOT NULL AND kind IN ('delivery', 'gather');

CREATE UNIQUE INDEX posts_reply_uq
  ON posts(ref_post_id, from_member)
  WHERE kind = 'reply' AND ref_post_id IS NOT NULL AND from_member IS NOT NULL;

CREATE UNIQUE INDEX posts_gather_uq
  ON posts(ref_post_id)
  WHERE kind = 'gather' AND ref_post_id IS NOT NULL;

CREATE UNIQUE INDEX runs_active_session_uq
  ON runs(session_key)
  WHERE session_key IS NOT NULL AND released_at IS NULL;

CREATE UNIQUE INDEX runs_active_memory_uq
  ON runs(memory_key)
  WHERE memory_key IS NOT NULL AND released_at IS NULL;

CREATE INDEX cases_list_idx ON cases(updated_at DESC, id DESC);
CREATE INDEX runs_case_idx ON runs(case_id, segment, created_at);
CREATE INDEX runs_list_idx ON runs(updated_at DESC, id DESC);
CREATE INDEX posts_case_idx ON posts(case_id, id);
`;

function applyConnectionPragmas(db: SqliteDatabaseLike): void {
  db.exec(
    [
      'PRAGMA foreign_keys = ON;',
      'PRAGMA busy_timeout = 2000;',
      'PRAGMA journal_mode = WAL;',
      'PRAGMA synchronous = FULL;',
    ].join('\n'),
  );
}

function readUserVersion(db: SqliteDatabaseLike): number {
  const row = db.prepare('PRAGMA user_version;').get() as { user_version?: number } | undefined;
  return typeof row?.user_version === 'number' ? row.user_version : 0;
}

function listUserObjects(db: SqliteDatabaseLike, type: 'table' | 'index'): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = ? AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
    )
    .all(type) as Array<{ name?: string }>;
  return rows
    .map((r) => r.name)
    .filter((name): name is string => typeof name === 'string');
}

interface TableListRow {
  readonly schema?: string;
  readonly name?: string;
  readonly type?: string;
  readonly strict?: number;
}

function listMainTableStrictFlags(db: SqliteDatabaseLike): Map<string, boolean> {
  const rows = db.prepare('PRAGMA table_list;').all() as TableListRow[];
  const flags = new Map<string, boolean>();
  for (const row of rows) {
    if (row.schema === 'main' && row.type === 'table' && typeof row.name === 'string') {
      flags.set(row.name, row.strict === 1);
    }
  }
  return flags;
}

/**
 * 配置连接 PRAGMA 并初始化/核验 4 表 STRICT Schema + 10 索引：
 * - 空库建表检查与 DDL 执行包入同一 BEGIN IMMEDIATE 事务，防止并发建库竞态；
 * - 命中现役 v4.3.0 账本（INTEGER 时间戳 + solicit/broadcast）时先冷备再原子迁移至 v5 规范 DDL；
 * - 已有库严格核验 user_version === 5、4 张表均为 STRICT、规范列类型与全部 10 个索引名，不符即抛 INVALID_INPUT。
 */
export function initializeAndVerifySchema(
  db: SqliteDatabaseLike,
  dbPath: string = ':memory:',
  openReadOnly?: OpenReadOnlyDb,
): void {
  applyConnectionPragmas(db);

  // 预检现役 v4.3.0 账本：必须在事务外切换 PRAGMA foreign_keys=OFF 后再原子重建迁移
  const initialVersion = readUserVersion(db);
  const initialTables = listUserObjects(db, 'table');
  const initialTableSet = new Set(initialTables);
  if (
    initialVersion === STORE_SCHEMA_VERSION &&
    EXPECTED_TABLES.every((t) => initialTableSet.has(t)) &&
    isLegacyV43Schema(db)
  ) {
    migrateLegacyV43Schema(db, dbPath, SCHEMA_DDL, STORE_SCHEMA_VERSION, openReadOnly);
  }

  runImmediateTransaction(db, () => {
    const userVersion = readUserVersion(db);
    const existingTables = listUserObjects(db, 'table');

    if (existingTables.length === 0 && userVersion === 0) {
      db.exec(SCHEMA_DDL);
      db.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION};`);
      return;
    }

    if (userVersion !== STORE_SCHEMA_VERSION) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `数据库 user_version 不匹配：期望 ${STORE_SCHEMA_VERSION}，实际 ${userVersion}。`,
        { details: { expected: STORE_SCHEMA_VERSION, actual: userVersion } },
      );
    }

    const tableSet = new Set(existingTables);
    const missingTables = EXPECTED_TABLES.filter((name) => !tableSet.has(name));
    if (missingTables.length > 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `数据库缺少必需表：${missingTables.join(', ')}。`,
        { details: { missingTables } },
      );
    }

    const strictFlags = listMainTableStrictFlags(db);
    const nonStrictTables = EXPECTED_TABLES.filter((name) => strictFlags.get(name) !== true);
    if (nonStrictTables.length > 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `数据库存在非 STRICT 表：${nonStrictTables.join(', ')}。`,
        { details: { nonStrictTables } },
      );
    }

    assertNativeV5SchemaColumns(db);

    const indexSet = new Set(listUserObjects(db, 'index'));
    const missingIndexes = EXPECTED_INDEXES.filter((name) => !indexSet.has(name));
    if (missingIndexes.length > 0) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `数据库缺少必需索引：${missingIndexes.join(', ')}。`,
        { details: { missingIndexes } },
      );
    }

    // 兼容既有 Wave 1/2 存量 v5 数据库：若 posts_gather_uq 仍按 (case_id, segment, kind) 建索引，
    // 在单事务内平滑升级为按 ref_post_id 唯一，避免同 segment 出现 ask_gather -> gather 或多轮评审广播冲突
    const gatherIdx = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'posts_gather_uq'`)
      .get() as { sql?: string } | undefined;
    if (typeof gatherIdx?.sql === 'string' && !gatherIdx.sql.includes('ref_post_id')) {
      db.exec(`
        DROP INDEX posts_gather_uq;
        CREATE UNIQUE INDEX posts_gather_uq
          ON posts(ref_post_id)
          WHERE kind = 'gather' AND ref_post_id IS NOT NULL;
      `);
    }
  });
}
