// packages/store/src/db-types.ts — node:sqlite 动态类型接口与 BEGIN IMMEDIATE 事务助手

import { ContractError, ERROR_CODES } from '@ovsr/protocol';

export interface SqliteRunResultLike {
  readonly changes: number | bigint;
  readonly lastInsertRowid: number | bigint;
}

export interface SqliteStatementLike {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): SqliteRunResultLike;
}

export interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

export interface NodeSqliteModuleLike {
  readonly DatabaseSync: new (
    location: string,
    options?: { readonly readOnly?: boolean },
  ) => SqliteDatabaseLike;
}

/** 严格在单事务 BEGIN IMMEDIATE 内同步执行写逻辑（所有外部 I/O 必须在事务外完成）。 */
export function runImmediateTransaction<T>(db: SqliteDatabaseLike, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec('COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK;');
    } catch {
      // 忽略回滚次生错误，优先保留根因异常
    }
    throw err;
  }
}

export function parseJsonObject(
  raw: string | null | undefined,
  fallback: Record<string, unknown> = {},
): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.length === 0) return { ...fallback };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { ...fallback };
  } catch {
    return { ...fallback };
  }
}

export function parseJsonArray<T = unknown>(raw: string | null | undefined): T[] {
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function mergePatchObject(
  base: Record<string, unknown>,
  patch: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };
  if (!patch) return next;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (
      key === 'observed' &&
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      next['observed'] !== null &&
      typeof next['observed'] === 'object' &&
      !Array.isArray(next['observed'])
    ) {
      next['observed'] = mergePatchObject(
        next['observed'] as Record<string, unknown>,
        value as Record<string, unknown>,
      );
      continue;
    }
    next[key] = value;
  }
  return next;
}

export function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `字段 ${fieldName} 必须为非空字符串。`, {
      reason: `invalid_${fieldName}`,
    });
  }
  return value.trim();
}
