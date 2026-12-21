// SQLite v5（overseer-v4.sqlite）4 表 STRICT Schema 与校验模块：零顶层 node:sqlite 静态导入。
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';

export const SCHEMA_VERSION = 5;

export const REQUIRED_TABLES = Object.freeze([
  'cases',
  'workspaces',
  'runs',
  'posts',
]);

export const PRAGMA_INIT_SQL = `
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 2000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
`;

export const DDL_V5_CASES = `
CREATE TABLE cases (
  id                 TEXT PRIMARY KEY,
  template           TEXT NOT NULL CHECK (template IN ('single','consult','review_loop','salon')),
  project_id         TEXT NOT NULL,
  project_root       TEXT NOT NULL,
  title              TEXT NOT NULL,
  brief              TEXT NOT NULL,
  actor_subject      TEXT,
  conversation_id    TEXT,
  config_json        TEXT NOT NULL CHECK (json_valid(config_json)),
  members_json       TEXT NOT NULL CHECK (json_valid(members_json)),
  state              TEXT NOT NULL CHECK (state IN ('running','waiting','closed')),
  reason             TEXT,
  revision           INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  segment            INTEGER NOT NULL DEFAULT 1 CHECK (segment >= 1),
  remaining_runs     INTEGER NOT NULL CHECK (remaining_runs >= 0),
  return_holds_json  TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(return_holds_json)),
  current_v          INTEGER REFERENCES posts(id),
  current_q          INTEGER REFERENCES posts(id),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL,
  closed_at          INTEGER
) STRICT;

CREATE TABLE workspaces (
  id                 TEXT PRIMARY KEY,
  checkout_key       TEXT NOT NULL UNIQUE,
  checkout_root      TEXT NOT NULL,
  repo_key           TEXT,
  kind               TEXT NOT NULL CHECK (kind IN ('direct','worktree')),
  base_commit        TEXT,
  owner_case_id      TEXT REFERENCES cases(id),
  writer_run_id      TEXT REFERENCES runs(id),
  lifecycle_json     TEXT CHECK (lifecycle_json IS NULL OR json_valid(lifecycle_json)),
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
) STRICT;

CREATE TABLE runs (
  id                 TEXT PRIMARY KEY,
  case_id            TEXT NOT NULL REFERENCES cases(id),
  segment            INTEGER NOT NULL CHECK (segment >= 1),
  trigger_post_id    INTEGER NOT NULL REFERENCES posts(id),
  member_id          TEXT NOT NULL,
  workspace_id       TEXT REFERENCES workspaces(id),
  adapter            TEXT NOT NULL,
  purpose            TEXT NOT NULL CHECK (purpose IN ('research','implement','review')),
  access             TEXT NOT NULL CHECK (access IN ('read','write')),
  instance_id        TEXT NOT NULL,
  input_json         TEXT NOT NULL CHECK (json_valid(input_json)),
  execution_json     TEXT NOT NULL CHECK (json_valid(execution_json)),
  binding_json       TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(binding_json)),
  session_key        TEXT,
  memory_key         TEXT,
  turn_id            TEXT,
  status             TEXT NOT NULL CHECK (status IN ('starting','running','stopping','completed','blocked','failed','cancelled','unknown')),
  reason             TEXT,
  send_state         TEXT NOT NULL DEFAULT 'none' CHECK (send_state IN ('none','sending','bound')),
  activity_text      TEXT,
  result_json        TEXT CHECK (result_json IS NULL OR json_valid(result_json)),
  created_at         INTEGER NOT NULL,
  started_at         INTEGER,
  updated_at         INTEGER NOT NULL,
  ended_at           INTEGER,
  released_at        INTEGER,
  UNIQUE(trigger_post_id, member_id),
  CHECK (released_at IS NULL OR status IN ('completed','blocked','failed','cancelled','unknown'))
) STRICT;

CREATE TABLE posts (
  id                 INTEGER PRIMARY KEY,
  case_id            TEXT NOT NULL REFERENCES cases(id),
  segment            INTEGER NOT NULL CHECK (segment >= 1),
  kind               TEXT NOT NULL CHECK (kind IN ('control','delivery','solicit','reply','ask','handover','broadcast')),
  from_member        TEXT,
  to_members_json    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(to_members_json)),
  ref_post_id        INTEGER REFERENCES posts(id),
  source_run_id      TEXT REFERENCES runs(id),
  request_id         TEXT,
  payload_json       TEXT NOT NULL CHECK (json_valid(payload_json)),
  receipt_json       TEXT CHECK (receipt_json IS NULL OR json_valid(receipt_json)),
  created_at         INTEGER NOT NULL,
  CHECK (
    (kind = 'control' AND request_id IS NOT NULL AND receipt_json IS NOT NULL)
    OR (kind <> 'control' AND request_id IS NULL AND receipt_json IS NULL)
  ),
  CHECK (kind <> 'reply' OR (ref_post_id IS NOT NULL AND from_member IS NOT NULL))
) STRICT;

CREATE UNIQUE INDEX posts_request_uq ON posts(request_id) WHERE request_id IS NOT NULL;
CREATE UNIQUE INDEX posts_run_kind_uq ON posts(source_run_id, kind) WHERE source_run_id IS NOT NULL;
CREATE UNIQUE INDEX posts_reply_uq ON posts(ref_post_id, from_member) WHERE kind = 'reply';
CREATE UNIQUE INDEX posts_gather_uq ON posts(ref_post_id) WHERE kind = 'broadcast' AND ref_post_id IS NOT NULL;
CREATE UNIQUE INDEX runs_active_session_uq ON runs(session_key) WHERE session_key IS NOT NULL AND released_at IS NULL;
CREATE UNIQUE INDEX runs_active_memory_uq ON runs(memory_key) WHERE memory_key IS NOT NULL AND released_at IS NULL;
CREATE INDEX cases_list_idx ON cases(updated_at DESC, id ASC);
CREATE INDEX runs_case_idx ON runs(case_id, created_at, id);
CREATE INDEX runs_list_idx ON runs(updated_at DESC, id ASC);
CREATE INDEX posts_case_idx ON posts(case_id, id);

PRAGMA user_version = ${SCHEMA_VERSION};
`;

const REQUIRED_INDEXES = Object.freeze([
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
]);

function verifyCaseSchemaIntegrity(db) {
  const version = db.prepare('PRAGMA user_version').get()?.user_version ?? 0;
  if (version !== SCHEMA_VERSION) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `v4 数据库 schema user_version 不匹配：期望 ${SCHEMA_VERSION}，实际 ${version}。`,
    );
  }

  const tableNames = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name),
  );
  for (const required of REQUIRED_TABLES) {
    if (!tableNames.has(required)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `v4 数据库缺少必需表：${required}`);
    }
  }

  const indexNames = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => r.name),
  );
  for (const requiredIdx of REQUIRED_INDEXES) {
    if (!indexNames.has(requiredIdx)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `v4 数据库缺少必需索引：${requiredIdx}`);
    }
  }

  return { schemaVersion: SCHEMA_VERSION, tables: REQUIRED_TABLES };
}

/**
 * 配置 SQLite 连接 PRAGMA 并确保 v4（SCHEMA_VERSION = 5）4 表 STRICT Schema 与全部索引就绪。
 */
export function ensureCaseSchema(db) {
  db.exec(PRAGMA_INIT_SQL);

  const userVersion = db.prepare('PRAGMA user_version').get()?.user_version ?? 0;
  const existingTables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all();

  if (existingTables.length === 0 && userVersion === 0) {
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(DDL_V5_CASES);
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch {}
      throw err;
    }
    return verifyCaseSchemaIntegrity(db);
  }

  if (userVersion !== SCHEMA_VERSION) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `拒绝打开非 v${SCHEMA_VERSION} 数据库（当前 user_version=${userVersion}，表数=${existingTables.length}）。`,
    );
  }

  return verifyCaseSchemaIntegrity(db);
}
