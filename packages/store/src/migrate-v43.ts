// packages/store/src/migrate-v43.ts — 现役 v4.3.0 overseer-v4.sqlite（INTEGER 时间戳 + solicit/broadcast）原子原地迁移至 v5 规范 DDL

import fs from 'node:fs';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { parseJsonObject, runImmediateTransaction, type SqliteDatabaseLike } from './db-types.ts';

interface TableColumnInfo {
  readonly name?: string;
  readonly type?: string;
}

function readColumnType(db: SqliteDatabaseLike, table: string, column: string): string | null {
  const rows = db.prepare(`PRAGMA table_info(${table});`).all() as TableColumnInfo[];
  const found = rows.find((r) => r.name === column);
  return typeof found?.type === 'string' ? found.type.trim().toUpperCase() : null;
}

function readTableSql(db: SqliteDatabaseLike, table: string): string {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table) as { sql?: string } | undefined;
  return typeof row?.sql === 'string' ? row.sql : '';
}

/** 识别现役 v4.3.0 账本 DDL（INTEGER STRICT 时间列 + posts.kind 含 solicit/broadcast）。 */
export function isLegacyV43Schema(db: SqliteDatabaseLike): boolean {
  const createdType = readColumnType(db, 'cases', 'created_at');
  const postsSql = readTableSql(db, 'posts');
  return createdType === 'INTEGER' && postsSql.includes("'solicit'");
}

/** 强校验当前库已符合本仓 v5 规范列类型与 posts.kind 枚举，拒绝未知混合 DDL。 */
export function assertNativeV5SchemaColumns(db: SqliteDatabaseLike): void {
  const createdType = readColumnType(db, 'cases', 'created_at');
  const postsSql = readTableSql(db, 'posts');
  if (createdType !== 'TEXT' || !postsSql.includes("'question'") || !postsSql.includes("'gather'")) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `数据库列类型或 posts.kind 约束与 v5 规范不兼容（cases.created_at=${String(createdType)}）。`,
      { reason: 'incompatible_schema_ddl' },
    );
  }
}

function toIsoTimestamp(value: unknown, fallbackIso: string): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    const trimmed = value.trim();
    if (/^\d{11,16}$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n)) return new Date(n).toISOString();
    }
    return trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return fallbackIso;
}

function toNullableIsoTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (/^\d{11,16}$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? new Date(n).toISOString() : trimmed;
    }
    return trimmed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return null;
}

function mapLegacyPostKindAndPayload(
  legacyKind: string,
  rawPayloadJson: string,
): { readonly kind: string; readonly payloadJson: string } {
  if (legacyKind === 'solicit') {
    return { kind: 'question', payloadJson: rawPayloadJson };
  }
  if (legacyKind === 'broadcast') {
    return { kind: 'gather', payloadJson: rawPayloadJson };
  }
  if (legacyKind === 'ask' || legacyKind === 'handover') {
    const parsed = parseJsonObject(rawPayloadJson);
    const enriched =
      parsed['kind'] === legacyKind ? parsed : { kind: legacyKind, ...parsed };
    return { kind: 'question', payloadJson: JSON.stringify(enriched) };
  }
  if (legacyKind === 'control' || legacyKind === 'delivery' || legacyKind === 'reply') {
    return { kind: legacyKind, payloadJson: rawPayloadJson };
  }
  return { kind: 'note', payloadJson: rawPayloadJson };
}

function escapeSqlStringLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

/**
 * 将现役 v4.3.0 SQLite 账本原子迁移为 v5 规范 DDL：
 * 1. 对磁盘文件先执行 VACUUM INTO 生成只读自包含冷备（不覆盖已有备份）；
 * 2. 事务外关外键，单事务内重建 4 张 STRICT 表 + 10 索引并逐行无损迁移时间戳、外键与 posts.kind；
 * 3. 保留原 posts.id 与未公开独立盲审语义（solicit -> question、broadcast -> gather、ask/handover 写 payload.kind）；
 * 4. 事务提交前强检 PRAGMA foreign_key_check，提交后恢复 foreign_keys=ON 并核验 integrity_check。
 */
export function migrateLegacyV43Schema(
  db: SqliteDatabaseLike,
  dbPath: string,
  schemaDdl: string,
  schemaVersion: number,
): void {
  if (dbPath !== ':memory:' && fs.existsSync(dbPath)) {
    const backupPath = `${dbPath}.v43-backup.sqlite`;
    if (!fs.existsSync(backupPath)) {
      db.exec(`VACUUM INTO '${escapeSqlStringLiteral(backupPath)}';`);
    }
  }

  const fallbackIso = new Date().toISOString();
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    runImmediateTransaction(db, () => {
      const oldIndexes = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'`,
        )
        .all() as Array<{ name?: string }>;
      for (const idx of oldIndexes) {
        if (typeof idx.name === 'string' && idx.name.length > 0) {
          db.exec(`DROP INDEX IF EXISTS "${idx.name.replaceAll('"', '""')}";`);
        }
      }

      db.exec(`
        ALTER TABLE runs RENAME TO _v43_runs;
        ALTER TABLE posts RENAME TO _v43_posts;
        ALTER TABLE workspaces RENAME TO _v43_workspaces;
        ALTER TABLE cases RENAME TO _v43_cases;
      `);

      db.exec(schemaDdl);

      // 1. 迁移 cases（INTEGER 时间戳 -> ISO TEXT，NULL current_v/current_q -> 0）
      const insertCase = db.prepare(`
        INSERT INTO cases (
          id, template, project_id, project_root, title, brief,
          actor_subject, conversation_id, config_json, members_json,
          state, reason, revision, segment, remaining_runs, return_holds_json,
          current_v, current_q, created_at, updated_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const caseRows = db.prepare('SELECT * FROM _v43_cases').all() as Array<Record<string, unknown>>;
      for (const row of caseRows) {
        insertCase.run(
          row['id'],
          row['template'],
          row['project_id'],
          row['project_root'],
          row['title'],
          row['brief'],
          row['actor_subject'] ?? null,
          row['conversation_id'] ?? null,
          row['config_json'],
          row['members_json'],
          row['state'],
          row['reason'] ?? null,
          row['revision'],
          row['segment'],
          row['remaining_runs'],
          row['return_holds_json'] ?? '{}',
          typeof row['current_v'] === 'number' ? row['current_v'] : 0,
          typeof row['current_q'] === 'number' ? row['current_q'] : 0,
          toIsoTimestamp(row['created_at'], fallbackIso),
          toIsoTimestamp(row['updated_at'], fallbackIso),
          toNullableIsoTimestamp(row['closed_at']),
        );
      }

      // 2. 迁移 workspaces（NULL repo_key -> checkout_key，NULL lifecycle_json -> '{}'）
      const insertWs = db.prepare(`
        INSERT INTO workspaces (
          id, checkout_key, checkout_root, repo_key, kind, base_commit,
          owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const wsRows = db.prepare('SELECT * FROM _v43_workspaces').all() as Array<Record<string, unknown>>;
      for (const row of wsRows) {
        insertWs.run(
          row['id'],
          row['checkout_key'],
          row['checkout_root'],
          typeof row['repo_key'] === 'string' && row['repo_key'].length > 0
            ? row['repo_key']
            : row['checkout_key'],
          row['kind'],
          row['base_commit'] ?? null,
          row['owner_case_id'] ?? null,
          row['writer_run_id'] ?? null,
          typeof row['lifecycle_json'] === 'string' && row['lifecycle_json'].length > 0
            ? row['lifecycle_json']
            : '{}',
          toIsoTimestamp(row['created_at'], fallbackIso),
          toIsoTimestamp(row['updated_at'], fallbackIso),
        );
      }

      // 3. 迁移 posts（保留精确 id，solicit/ask/handover -> question、broadcast -> gather）
      const insertPost = db.prepare(`
        INSERT INTO posts (
          id, case_id, segment, kind, from_member, to_members_json,
          ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const postRows = db
        .prepare('SELECT * FROM _v43_posts ORDER BY id ASC')
        .all() as Array<Record<string, unknown>>;
      let maxPostId = 0;
      for (const row of postRows) {
        const postId = Number(row['id']);
        if (postId > maxPostId) maxPostId = postId;
        const mapped = mapLegacyPostKindAndPayload(
          String(row['kind']),
          String(row['payload_json']),
        );
        insertPost.run(
          postId,
          row['case_id'],
          row['segment'],
          mapped.kind,
          row['from_member'] ?? null,
          row['to_members_json'] ?? null,
          row['ref_post_id'] ?? null,
          row['source_run_id'] ?? null,
          row['request_id'] ?? null,
          mapped.payloadJson,
          row['receipt_json'] ?? null,
          toIsoTimestamp(row['created_at'], fallbackIso),
        );
      }
      if (maxPostId > 0) {
        db.prepare(`DELETE FROM sqlite_sequence WHERE name = 'posts'`).run();
        db.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES ('posts', ?)`).run(maxPostId);
      }

      // 4. 迁移 runs（INTEGER 时间戳 -> ISO TEXT）
      const insertRun = db.prepare(`
        INSERT INTO runs (
          id, case_id, segment, trigger_post_id, member_id, workspace_id,
          adapter, purpose, access, instance_id, input_json, execution_json,
          binding_json, session_key, memory_key, turn_id, status, reason,
          send_state, activity_text, result_json,
          created_at, started_at, updated_at, ended_at, released_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const runRows = db.prepare('SELECT * FROM _v43_runs').all() as Array<Record<string, unknown>>;
      for (const row of runRows) {
        insertRun.run(
          row['id'],
          row['case_id'],
          row['segment'],
          row['trigger_post_id'] ?? null,
          row['member_id'],
          row['workspace_id'] ?? null,
          row['adapter'],
          row['purpose'],
          row['access'],
          row['instance_id'],
          row['input_json'],
          row['execution_json'],
          row['binding_json'] ?? '{}',
          row['session_key'] ?? null,
          row['memory_key'] ?? null,
          row['turn_id'] ?? null,
          row['status'],
          row['reason'] ?? null,
          row['send_state'],
          row['activity_text'] ?? null,
          row['result_json'] ?? null,
          toIsoTimestamp(row['created_at'], fallbackIso),
          toNullableIsoTimestamp(row['started_at']),
          toIsoTimestamp(row['updated_at'], fallbackIso),
          toNullableIsoTimestamp(row['ended_at']),
          toNullableIsoTimestamp(row['released_at']),
        );
      }

      db.exec(`
        DROP TABLE _v43_runs;
        DROP TABLE _v43_posts;
        DROP TABLE _v43_workspaces;
        DROP TABLE _v43_cases;
      `);
      db.exec(`PRAGMA user_version = ${schemaVersion};`);

      const fkViolations = db.prepare('PRAGMA foreign_key_check;').all();
      if (fkViolations.length > 0) {
        throw new ContractError(
          ERROR_CODES.INTERNAL_ERROR,
          `v4.3.0 账本迁移后外键核验失败（${fkViolations.length} 条冲突），已自动回滚。`,
          { reason: 'legacy_migration_fk_violation' },
        );
      }
    });
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }

  const integrity = db.prepare('PRAGMA integrity_check;').get() as
    | { integrity_check?: string }
    | undefined;
  if (integrity?.integrity_check !== 'ok') {
    throw new ContractError(
      ERROR_CODES.INTERNAL_ERROR,
      `v4.3.0 账本迁移后完整性校验未通过：${String(integrity?.integrity_check)}`,
      { reason: 'legacy_migration_integrity_failed' },
    );
  }
}
