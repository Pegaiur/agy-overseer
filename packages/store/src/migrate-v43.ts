// packages/store/src/migrate-v43.ts — 现役 v4.3.0 overseer-v4.sqlite（INTEGER 时间戳 + solicit/broadcast）原子原地迁移至 v5 规范 DDL

import fs from 'node:fs';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { foldPathKey } from '@ovsr/platform';
import { parseJsonObject, runImmediateTransaction, type SqliteDatabaseLike } from './db-types.ts';
import {
  normalizeDeliveryPayloadOnRead,
  normalizePendingWakesList,
} from './legacy-payloads.ts';

export type OpenReadOnlyDb = (filePath: string) => SqliteDatabaseLike;

const EXPECTED_V43_TABLES = Object.freeze(['cases', 'workspaces', 'posts', 'runs'] as const);
const LEGACY_V43_POST_KINDS = Object.freeze([
  'control',
  'delivery',
  'solicit',
  'reply',
  'ask',
  'handover',
  'broadcast',
] as const);
const LEGACY_V43_POST_KIND_SET: ReadonlySet<string> = new Set(LEGACY_V43_POST_KINDS);

const LEGACY_V43_RUN_PURPOSES = Object.freeze(['research', 'implement', 'review'] as const);
const LEGACY_V43_RUN_PURPOSE_SET: ReadonlySet<string> = new Set(LEGACY_V43_RUN_PURPOSES);

const EXPECTED_TABLE_COLUMNS: Readonly<Record<(typeof EXPECTED_V43_TABLES)[number], readonly string[]>> = {
  cases: [
    'id', 'template', 'project_id', 'project_root', 'title', 'brief',
    'actor_subject', 'conversation_id', 'config_json', 'members_json',
    'state', 'reason', 'revision', 'segment', 'remaining_runs', 'return_holds_json',
    'current_v', 'current_q', 'created_at', 'updated_at', 'closed_at',
  ],
  workspaces: [
    'id', 'checkout_key', 'checkout_root', 'repo_key', 'kind', 'base_commit',
    'owner_case_id', 'writer_run_id', 'lifecycle_json', 'created_at', 'updated_at',
  ],
  posts: [
    'id', 'case_id', 'segment', 'kind', 'from_member', 'to_members_json',
    'ref_post_id', 'source_run_id', 'request_id', 'payload_json', 'receipt_json', 'created_at',
  ],
  runs: [
    'id', 'case_id', 'segment', 'trigger_post_id', 'member_id', 'workspace_id',
    'adapter', 'purpose', 'access', 'instance_id', 'input_json', 'execution_json',
    'binding_json', 'session_key', 'memory_key', 'turn_id', 'status', 'reason',
    'send_state', 'activity_text', 'result_json',
    'created_at', 'started_at', 'updated_at', 'ended_at', 'released_at',
  ],
};

const TIMESTAMP_COLUMNS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['cases', ['created_at', 'updated_at', 'closed_at']],
  ['workspaces', ['created_at', 'updated_at']],
  ['posts', ['created_at']],
  ['runs', ['created_at', 'started_at', 'updated_at', 'ended_at', 'released_at']],
];

interface TableColumnInfo {
  readonly name?: string;
  readonly type?: string;
}

interface TableListRow {
  readonly schema?: string;
  readonly name?: string;
  readonly type?: string;
  readonly strict?: number;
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

function listUserTables(db: SqliteDatabaseLike): string[] {
  const rows = db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
    )
    .all() as Array<{ name?: string }>;
  return rows
    .map((r) => r.name)
    .filter((name): name is string => typeof name === 'string');
}

function listStrictFlags(db: SqliteDatabaseLike): Map<string, boolean> {
  const rows = db.prepare('PRAGMA table_list;').all() as TableListRow[];
  const flags = new Map<string, boolean>();
  for (const row of rows) {
    if (row.schema === 'main' && row.type === 'table' && typeof row.name === 'string') {
      flags.set(row.name, row.strict === 1);
    }
  }
  return flags;
}

function extractCheckInValues(tableSql: string, column: string): string[] | null {
  const re = new RegExp(`\\b${column}\\s+IN\\s*\\(([^)]+)\\)`, 'i');
  const match = re.exec(tableSql);
  if (!match) return null;
  const values: string[] = [];
  for (const m of match[1]!.matchAll(/'([^']+)'/g)) {
    values.push(m[1]!);
  }
  return values.length > 0 ? values : null;
}

function hasExactStringSet(actual: readonly string[] | null, expected: readonly string[]): boolean {
  if (!actual) return false;
  const actualSet = new Set(actual);
  if (actualSet.size !== expected.length) return false;
  return expected.every((v) => actualSet.has(v));
}

function readTableColumnNames(db: SqliteDatabaseLike, table: string): string[] {
  const rows = db.prepare(`PRAGMA table_info(${table});`).all() as TableColumnInfo[];
  return rows.map((r) => r.name).filter((n): n is string => typeof n === 'string');
}

/** 初步识别是否为现役 v4.3.0 账本候选（后续由 assertStrictLegacyV43Schema 强检全部表/列/STRICT/枚举/行）。 */
export function isLegacyV43Schema(db: SqliteDatabaseLike): boolean {
  const createdType = readColumnType(db, 'cases', 'created_at');
  const kindValues = extractCheckInValues(readTableSql(db, 'posts'), 'kind');
  return createdType === 'INTEGER' && Array.isArray(kindValues) && kindValues.includes('solicit');
}

/** 强校验候选旧库完全符合受支持的 v4.3.0 DDL，拒绝混合 DDL、多余/缺失列、额外表、非 STRICT 或异常枚举。 */
function assertStrictLegacyV43Schema(db: SqliteDatabaseLike): void {
  const tables = listUserTables(db);
  const expectedSet = new Set<string>(EXPECTED_V43_TABLES);
  const extraTables = tables.filter((t) => !expectedSet.has(t));
  const missingTables = EXPECTED_V43_TABLES.filter((t) => !tables.includes(t));
  if (extraTables.length > 0 || missingTables.length > 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `拒绝迁移非标准旧库：多余表=[${extraTables.join(', ')}]，缺失表=[${missingTables.join(', ')}]。`,
      { reason: 'incompatible_schema_ddl' },
    );
  }

  const strictFlags = listStrictFlags(db);
  const nonStrict = EXPECTED_V43_TABLES.filter((t) => strictFlags.get(t) !== true);
  if (nonStrict.length > 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `拒绝迁移非 STRICT 旧表：${nonStrict.join(', ')}。`,
      { reason: 'incompatible_schema_ddl' },
    );
  }

  for (const table of EXPECTED_V43_TABLES) {
    const actualCols = readTableColumnNames(db, table);
    const expectedCols = EXPECTED_TABLE_COLUMNS[table];
    if (!hasExactStringSet(actualCols, expectedCols)) {
      const expSet = new Set(expectedCols);
      const actSet = new Set(actualCols);
      const extraCols = actualCols.filter((c) => !expSet.has(c));
      const missingCols = expectedCols.filter((c) => !actSet.has(c));
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `拒绝迁移列集合不兼容的旧表 ${table}：多余列=[${extraCols.join(', ')}]，缺失列=[${missingCols.join(', ')}]。`,
        { reason: 'incompatible_schema_ddl' },
      );
    }
  }

  for (const [table, cols] of TIMESTAMP_COLUMNS) {
    for (const col of cols) {
      const colType = readColumnType(db, table, col);
      if (colType !== 'INTEGER') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `拒绝迁移混合时间戳旧库：${table}.${col}=${String(colType)}（期望 INTEGER）。`,
          { reason: 'incompatible_schema_ddl' },
        );
      }
    }
  }

  const kindValues = extractCheckInValues(readTableSql(db, 'posts'), 'kind');
  if (!hasExactStringSet(kindValues, LEGACY_V43_POST_KINDS)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `拒绝迁移：posts.kind 约束与 v4.3.0 七类枚举不完全一致（实际=[${(kindValues ?? []).join(', ')}]）。`,
      { reason: 'incompatible_schema_ddl' },
    );
  }

  const purposeValues = extractCheckInValues(readTableSql(db, 'runs'), 'purpose');
  if (!hasExactStringSet(purposeValues, LEGACY_V43_RUN_PURPOSES)) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `拒绝迁移：runs.purpose 约束与 v4.3.0 三类枚举不一致（实际=[${(purposeValues ?? []).join(', ')}]）。`,
      { reason: 'incompatible_schema_ddl' },
    );
  }

  const distinctKinds = db
    .prepare('SELECT DISTINCT kind FROM posts ORDER BY kind ASC')
    .all() as Array<{ kind?: unknown }>;
  const unknownDataKinds = distinctKinds
    .map((r) => String(r.kind))
    .filter((k) => !LEGACY_V43_POST_KIND_SET.has(k));
  if (unknownDataKinds.length > 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `拒绝迁移：posts 表含未知历史 kind：${unknownDataKinds.join(', ')}。`,
      { reason: 'legacy_unknown_post_kind' },
    );
  }

  const distinctPurposes = db
    .prepare('SELECT DISTINCT purpose FROM runs ORDER BY purpose ASC')
    .all() as Array<{ purpose?: unknown }>;
  const unknownPurposes = distinctPurposes
    .map((r) => String(r.purpose))
    .filter((p) => !LEGACY_V43_RUN_PURPOSE_SET.has(p));
  if (unknownPurposes.length > 0) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      `拒绝迁移：runs 表含非 v4.3.0 purpose：${unknownPurposes.join(', ')}。`,
      { reason: 'incompatible_schema_ddl' },
    );
  }
}

/** 强校验当前库已符合本仓 v5 规范列类型（全部 4 表时间列均为 TEXT）与 posts.kind 枚举，拒绝混合 DDL。 */
export function assertNativeV5SchemaColumns(db: SqliteDatabaseLike): void {
  for (const [table, cols] of TIMESTAMP_COLUMNS) {
    for (const col of cols) {
      const colType = readColumnType(db, table, col);
      if (colType !== 'TEXT') {
        throw new ContractError(
          ERROR_CODES.INVALID_INPUT,
          `数据库时间列类型与 v5 规范不兼容（${table}.${col}=${String(colType)}，期望 TEXT）。`,
          { reason: 'incompatible_schema_ddl' },
        );
      }
    }
  }
  const kindValues = extractCheckInValues(readTableSql(db, 'posts'), 'kind');
  if (
    !kindValues ||
    !kindValues.includes('question') ||
    !kindValues.includes('gather') ||
    kindValues.includes('solicit') ||
    kindValues.includes('broadcast')
  ) {
    throw new ContractError(
      ERROR_CODES.INVALID_INPUT,
      '数据库 posts.kind 约束与 v5 规范不兼容。',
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
      parsed['kind'] === legacyKind ? parsed : { ...parsed, kind: legacyKind };
    return { kind: 'question', payloadJson: JSON.stringify(enriched) };
  }
  if (legacyKind === 'delivery') {
    const parsed = parseJsonObject(rawPayloadJson);
    const normalized = normalizeDeliveryPayloadOnRead(parsed);
    return {
      kind: 'delivery',
      payloadJson: normalized === parsed ? rawPayloadJson : JSON.stringify(normalized),
    };
  }
  if (legacyKind === 'control') {
    const parsed = parseJsonObject(rawPayloadJson);
    if (
      parsed['action'] === 'resume' &&
      parsed['plan'] == null &&
      parsed['resumePlan'] &&
      typeof parsed['resumePlan'] === 'object' &&
      !Array.isArray(parsed['resumePlan'])
    ) {
      const planObj = parsed['resumePlan'] as Record<string, unknown>;
      const normalizedPlan = Array.isArray(planObj['targetMembers'])
        ? planObj
        : { ...planObj, targetMembers: [] };
      return {
        kind: 'control',
        payloadJson: JSON.stringify({ ...parsed, plan: normalizedPlan }),
      };
    }
    return { kind: 'control', payloadJson: rawPayloadJson };
  }
  if (legacyKind === 'reply') {
    return { kind: legacyKind, payloadJson: rawPayloadJson };
  }
  throw new ContractError(
    ERROR_CODES.INVALID_INPUT,
    `拒绝迁移未知帖子类型：${legacyKind}`,
    { reason: 'legacy_unknown_post_kind' },
  );
}

function escapeSqlStringLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

function verifyBackupFile(backupPath: string, openReadOnly?: OpenReadOnlyDb): void {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(backupPath);
  } catch (err) {
    throw new ContractError(
      ERROR_CODES.INTERNAL_ERROR,
      `无法读取 v4.3.0 冷备文件 ${backupPath}：${err instanceof Error ? err.message : String(err)}`,
      { cause: err, reason: 'legacy_backup_invalid' },
    );
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) {
    throw new ContractError(
      ERROR_CODES.INTERNAL_ERROR,
      `现存 v4.3.0 冷备文件无效或为空（size=${stat.size}）：${backupPath}，拒绝在无有效回退副本的情况下原地迁移。`,
      { reason: 'legacy_backup_invalid' },
    );
  }
  if (!openReadOnly) return;
  let verifyDb: SqliteDatabaseLike | null = null;
  try {
    verifyDb = openReadOnly(backupPath);
    const qc = verifyDb.prepare('PRAGMA quick_check;').get() as { quick_check?: string } | undefined;
    const tables = new Set(listUserTables(verifyDb));
    if (qc?.quick_check !== 'ok' || !EXPECTED_V43_TABLES.every((t) => tables.has(t))) {
      throw new ContractError(
        ERROR_CODES.INTERNAL_ERROR,
        `v4.3.0 冷备文件完整性或表结构核验失败（quick_check=${String(qc?.quick_check)}）：${backupPath}`,
        { reason: 'legacy_backup_invalid' },
      );
    }
  } catch (err) {
    if (err instanceof ContractError) throw err;
    throw new ContractError(
      ERROR_CODES.INTERNAL_ERROR,
      `v4.3.0 冷备文件损坏或不可读：${backupPath}`,
      { cause: err, reason: 'legacy_backup_invalid' },
    );
  } finally {
    try {
      verifyDb?.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

let backupSeq = 0;

function ensureVerifiedColdBackup(
  db: SqliteDatabaseLike,
  dbPath: string,
  openReadOnly?: OpenReadOnlyDb,
): void {
  if (dbPath === ':memory:' || !fs.existsSync(dbPath)) return;
  const primaryBackupPath = `${dbPath}.v43-backup.sqlite`;
  let targetBackupPath = primaryBackupPath;
  if (fs.existsSync(primaryBackupPath)) {
    // 现存主冷备无效/零字节/符号链接时 Fail-Closed 拒迁；若有效则保留原冷备并为本次迁移另建最新冷备，防复用过期快照
    verifyBackupFile(primaryBackupPath, openReadOnly);
    targetBackupPath = `${dbPath}.v43-backup-${Date.now()}-${process.pid}-${++backupSeq}.sqlite`;
  }
  const tmpPath = `${targetBackupPath}.tmp-${process.pid}-${Date.now()}-${++backupSeq}`;
  try {
    db.exec(`VACUUM INTO '${escapeSqlStringLiteral(tmpPath)}';`);
    verifyBackupFile(tmpPath, openReadOnly);
    fs.renameSync(tmpPath, targetBackupPath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // 忽略临时文件清理异常
    }
    throw err;
  }
}

function readPostsSequence(db: SqliteDatabaseLike): number {
  try {
    const row = db
      .prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'posts'`)
      .get() as { seq?: number } | undefined;
    return typeof row?.seq === 'number' && Number.isFinite(row.seq) ? row.seq : 0;
  } catch {
    return 0;
  }
}

function normalizeLegacyRepoKey(rawKey: string): string {
  const trimmed = rawKey.trim();
  const match = /^([a-z0-9_-]+):(.*)$/i.exec(trimmed);
  if (match) {
    const prefix = match[1]!.toLowerCase() === 'git-common' ? 'git' : match[1]!.toLowerCase();
    return `${prefix}:${foldPathKey(match[2]!)}`;
  }
  return foldPathKey(trimmed);
}

/** 优先从旧案 config_json.workspace.checkoutRoot 提取真实检出根（v4.4.1 子目录发起时 project_root 为子目录 frozenCwd）。 */
function extractLegacyCaseCheckoutRoot(row: {
  readonly config_json?: unknown;
  readonly project_root?: unknown;
}): string | null {
  if (typeof row.config_json === 'string' && row.config_json.trim().length > 0) {
    try {
      const parsed = JSON.parse(row.config_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const ws = (parsed as Record<string, unknown>)['workspace'];
        if (ws && typeof ws === 'object' && !Array.isArray(ws)) {
          const wsRoot = (ws as Record<string, unknown>)['checkoutRoot'];
          if (typeof wsRoot === 'string' && wsRoot.trim().length > 0) {
            return wsRoot.trim();
          }
        }
      }
    } catch {
      // 旧配置无法解析时回退 project_root
    }
  }
  const projectRoot = typeof row.project_root === 'string' ? row.project_root.trim() : '';
  return projectRoot.length > 0 ? projectRoot : null;
}

/** 从历史 owner_case_id / runs->cases 关联或同 repo_key direct 工作区确定性恢复旧 worktree 缺失的 sourceCheckoutRoot。 */
function recoverLegacyWorktreeSourceRoot(
  db: SqliteDatabaseLike,
  row: Record<string, unknown>,
  directRootsByRepo: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string | null {
  const checkoutRoot = typeof row['checkout_root'] === 'string' ? row['checkout_root'].trim() : '';
  const wtFold = checkoutRoot.length > 0 ? foldPathKey(checkoutRoot) : '';

  const ownerCaseId = typeof row['owner_case_id'] === 'string' ? row['owner_case_id'].trim() : '';
  if (ownerCaseId.length > 0) {
    const ownerRow = db
      .prepare(`SELECT project_root, config_json FROM _v43_cases WHERE id = ?`)
      .get(ownerCaseId) as { project_root?: unknown; config_json?: unknown } | undefined;
    const ownerRoot = ownerRow ? extractLegacyCaseCheckoutRoot(ownerRow) : null;
    if (ownerRoot && foldPathKey(ownerRoot) !== wtFold) {
      return ownerRoot;
    }
  }

  const wsId = typeof row['id'] === 'string' ? row['id'] : '';
  if (wsId.length > 0) {
    const runCaseRows = db
      .prepare(
        `SELECT DISTINCT c.project_root, c.config_json
         FROM _v43_runs r
         JOIN _v43_cases c ON c.id = r.case_id
         WHERE r.workspace_id = ?`,
      )
      .all(wsId) as Array<{ project_root?: unknown; config_json?: unknown }>;
    const uniqueByFold = new Map<string, string>();
    for (const r of runCaseRows) {
      const root = extractLegacyCaseCheckoutRoot(r);
      if (!root) continue;
      const folded = foldPathKey(root);
      if (folded !== wtFold && !uniqueByFold.has(folded)) {
        uniqueByFold.set(folded, root);
      }
    }
    if (uniqueByFold.size === 1) {
      return [...uniqueByFold.values()][0]!;
    }
  }

  const rawRepoKey = typeof row['repo_key'] === 'string' ? row['repo_key'].trim() : '';
  if (rawRepoKey.length > 0) {
    const directCandidates = directRootsByRepo.get(normalizeLegacyRepoKey(rawRepoKey));
    if (directCandidates) {
      const filtered = [...directCandidates.entries()].filter(([folded]) => folded !== wtFold);
      if (filtered.length === 1) {
        return filtered[0]![1];
      }
    }
  }

  return null;
}

/**
 * 将现役 v4.3.0 SQLite 账本原子迁移为 v5 规范 DDL：
 * 1. 先强检受支持的 v4.3.0 DDL（精确 4 表 STRICT、全部 INTEGER 时间列、合法 posts.kind 枚举与行）；
 * 2. 对磁盘文件先执行 VACUUM INTO 写入临时冷备并校验 quick_check/表结构后再原子落盘（现存无效冷备立即 Fail-Closed）；
 * 3. 事务外关外键，单事务内重建 4 张 STRICT 表 + 10 索引并逐行无损迁移（保留原 posts.id 与历史最大 sqlite_sequence）；
 * 4. 事务提交前强检 PRAGMA foreign_key_check，提交后恢复 foreign_keys=ON 并核验 integrity_check。
 */
export function migrateLegacyV43Schema(
  db: SqliteDatabaseLike,
  dbPath: string,
  schemaDdl: string,
  schemaVersion: number,
  openReadOnly?: OpenReadOnlyDb,
): void {
  assertStrictLegacyV43Schema(db);
  ensureVerifiedColdBackup(db, dbPath, openReadOnly);

  const fallbackIso = new Date().toISOString();
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    runImmediateTransaction(db, () => {
      const legacyPostsSeq = readPostsSequence(db);
      const oldIndexes = db
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'index' AND name NOT LIKE 'sqlite_%'
             AND tbl_name IN ('cases', 'workspaces', 'posts', 'runs')`,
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

      const insertCase = db.prepare(`
        INSERT INTO cases (
          id, template, project_id, project_root, title, brief,
          actor_subject, conversation_id, config_json, members_json,
          state, reason, revision, segment, remaining_runs, return_holds_json,
          current_v, current_q, created_at, updated_at, closed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of db.prepare('SELECT * FROM _v43_cases').all() as Array<Record<string, unknown>>) {
        const createdAtIso = toIsoTimestamp(row['created_at'], fallbackIso);
        const updatedAtIso = toIsoTimestamp(row['updated_at'], fallbackIso);
        const rawConfigJson = String(row['config_json']);
        const parsedConfig = parseJsonObject(rawConfigJson);
        const migratedConfigJson =
          Array.isArray(parsedConfig['pendingWakes']) && parsedConfig['pendingWakes'].length > 0
            ? JSON.stringify({
                ...parsedConfig,
                pendingWakes: normalizePendingWakesList(
                  parsedConfig['pendingWakes'],
                  String(row['id']),
                  updatedAtIso,
                ),
              })
            : rawConfigJson;
        insertCase.run(
          row['id'], row['template'], row['project_id'], row['project_root'],
          row['title'], row['brief'], row['actor_subject'] ?? null, row['conversation_id'] ?? null,
          migratedConfigJson, row['members_json'], row['state'], row['reason'] ?? null,
          row['revision'], row['segment'], row['remaining_runs'], row['return_holds_json'] ?? '{}',
          typeof row['current_v'] === 'number' ? row['current_v'] : 0,
          typeof row['current_q'] === 'number' ? row['current_q'] : 0,
          createdAtIso,
          updatedAtIso,
          toNullableIsoTimestamp(row['closed_at']),
        );
      }

      const insertWs = db.prepare(`
        INSERT INTO workspaces (
          id, checkout_key, checkout_root, repo_key, kind, base_commit,
          owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const legacyWorkspaces = db
        .prepare('SELECT * FROM _v43_workspaces')
        .all() as Array<Record<string, unknown>>;
      const directRootsByRepo = new Map<string, Map<string, string>>();
      for (const row of legacyWorkspaces) {
        if (row['kind'] !== 'direct') continue;
        const rk =
          typeof row['repo_key'] === 'string' && row['repo_key'].trim().length > 0
            ? row['repo_key'].trim()
            : typeof row['checkout_key'] === 'string'
              ? row['checkout_key'].trim()
              : '';
        const cr = typeof row['checkout_root'] === 'string' ? row['checkout_root'].trim() : '';
        if (!rk || !cr) continue;
        const normRk = normalizeLegacyRepoKey(rk);
        let bucket = directRootsByRepo.get(normRk);
        if (!bucket) {
          bucket = new Map<string, string>();
          directRootsByRepo.set(normRk, bucket);
        }
        const foldedCr = foldPathKey(cr);
        if (!bucket.has(foldedCr)) bucket.set(foldedCr, cr);
      }
      for (const row of legacyWorkspaces) {
        const rawLifecycle =
          typeof row['lifecycle_json'] === 'string' && row['lifecycle_json'].length > 0
            ? row['lifecycle_json']
            : '{}';
        let lifecycleJson = rawLifecycle;
        if (row['kind'] === 'worktree') {
          const parsedLifecycle = parseJsonObject(rawLifecycle);
          const hasSourceRoot =
            typeof parsedLifecycle['sourceCheckoutRoot'] === 'string' &&
            parsedLifecycle['sourceCheckoutRoot'].trim().length > 0;
          if (!hasSourceRoot) {
            const recoveredRoot = recoverLegacyWorktreeSourceRoot(db, row, directRootsByRepo);
            if (recoveredRoot) {
              lifecycleJson = JSON.stringify({
                ...parsedLifecycle,
                sourceCheckoutRoot: recoveredRoot,
              });
            }
          }
        }
        insertWs.run(
          row['id'], row['checkout_key'], row['checkout_root'],
          typeof row['repo_key'] === 'string' && row['repo_key'].length > 0 ? row['repo_key'] : row['checkout_key'],
          row['kind'], row['base_commit'] ?? null, row['owner_case_id'] ?? null, row['writer_run_id'] ?? null,
          lifecycleJson,
          toIsoTimestamp(row['created_at'], fallbackIso),
          toIsoTimestamp(row['updated_at'], fallbackIso),
        );
      }

      const insertPost = db.prepare(`
        INSERT INTO posts (
          id, case_id, segment, kind, from_member, to_members_json,
          ref_post_id, source_run_id, request_id, payload_json, receipt_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      let maxPostId = 0;
      for (const row of db.prepare('SELECT * FROM _v43_posts ORDER BY id ASC').all() as Array<Record<string, unknown>>) {
        const postId = Number(row['id']);
        if (postId > maxPostId) maxPostId = postId;
        const mapped = mapLegacyPostKindAndPayload(String(row['kind']), String(row['payload_json']));
        insertPost.run(
          postId, row['case_id'], row['segment'], mapped.kind,
          row['from_member'] ?? null, row['to_members_json'] ?? null,
          row['ref_post_id'] ?? null, row['source_run_id'] ?? null, row['request_id'] ?? null,
          mapped.payloadJson, row['receipt_json'] ?? null,
          toIsoTimestamp(row['created_at'], fallbackIso),
        );
      }
      const nextSeq = Math.max(maxPostId, legacyPostsSeq);
      if (nextSeq > 0) {
        db.prepare(`DELETE FROM sqlite_sequence WHERE name = 'posts'`).run();
        db.prepare(`INSERT INTO sqlite_sequence (name, seq) VALUES ('posts', ?)`).run(nextSeq);
      }

      const insertRun = db.prepare(`
        INSERT INTO runs (
          id, case_id, segment, trigger_post_id, member_id, workspace_id,
          adapter, purpose, access, instance_id, input_json, execution_json,
          binding_json, session_key, memory_key, turn_id, status, reason,
          send_state, activity_text, result_json,
          created_at, started_at, updated_at, ended_at, released_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const row of db.prepare('SELECT * FROM _v43_runs').all() as Array<Record<string, unknown>>) {
        insertRun.run(
          row['id'], row['case_id'], row['segment'], row['trigger_post_id'] ?? null,
          row['member_id'], row['workspace_id'] ?? null, row['adapter'], row['purpose'],
          row['access'], row['instance_id'], row['input_json'], row['execution_json'],
          row['binding_json'] ?? '{}', row['session_key'] ?? null, row['memory_key'] ?? null,
          row['turn_id'] ?? null, row['status'], row['reason'] ?? null, row['send_state'],
          row['activity_text'] ?? null, row['result_json'] ?? null,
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

  const integrity = db.prepare('PRAGMA integrity_check;').get() as { integrity_check?: string } | undefined;
  if (integrity?.integrity_check !== 'ok') {
    throw new ContractError(
      ERROR_CODES.INTERNAL_ERROR,
      `v4.3.0 账本迁移后完整性校验未通过：${String(integrity?.integrity_check)}`,
      { reason: 'legacy_migration_integrity_failed' },
    );
  }
}
