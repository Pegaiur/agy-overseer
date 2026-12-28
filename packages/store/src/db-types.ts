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

export type ImmediateTransactionStage = 'begin' | 'body' | 'commit';

export type ImmediateTransactionRollbackState =
  | 'not_started'
  | 'rolled_back'
  | 'rollback_failed'
  | 'unknown';

export interface ImmediateTransactionErrorMeta {
  readonly stage: ImmediateTransactionStage;
  readonly rollbackState: ImmediateTransactionRollbackState;
  /** 仅当 BEGIN 失败或事务体抛错且显式 ROLLBACK 成功时为 true；COMMIT 失败或回滚失败一律为 false。 */
  readonly uncommittedProven: boolean;
  readonly rollbackError?: unknown;
}

export const IMMEDIATE_TX_ERROR_META_SYMBOL = Symbol.for('ovsr.store.immediateTxErrorMeta');

const immediateTxErrorMetaMap = new WeakMap<object, ImmediateTransactionErrorMeta>();

function attachImmediateTxErrorMeta(err: unknown, meta: ImmediateTransactionErrorMeta): void {
  if (err === null || (typeof err !== 'object' && typeof err !== 'function')) return;
  const frozenMeta = Object.freeze({ ...meta });
  immediateTxErrorMetaMap.set(err as object, frozenMeta);
  try {
    Object.defineProperty(err as object, IMMEDIATE_TX_ERROR_META_SYMBOL, {
      value: frozenMeta,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  } catch {
    // 不可扩展对象回退至 WeakMap
  }
}

/** 读取最近一次 runImmediateTransaction 捕获并附加的只读事务错误元数据。 */
export function getImmediateTransactionErrorMeta(
  err: unknown,
): ImmediateTransactionErrorMeta | null {
  if (err === null || (typeof err !== 'object' && typeof err !== 'function')) {
    return null;
  }
  const fromSym = (err as Record<PropertyKey, unknown>)[IMMEDIATE_TX_ERROR_META_SYMBOL];
  if (fromSym && typeof fromSym === 'object') {
    return fromSym as ImmediateTransactionErrorMeta;
  }
  return immediateTxErrorMetaMap.get(err as object) ?? null;
}

/** 判断错误是否为底层 SQLite 瞬时锁忙（严禁误判业务 ContractError 或非 BUSY 的结构化 SQLite 错误码如 SQLITE_LOCKED=6）。 */
export function isTransientSqliteBusyError(err: unknown): boolean {
  if (err instanceof ContractError) return false;
  if (!err || typeof err !== 'object') return false;
  const rec = err as Record<string, unknown>;
  if (typeof rec['errcode'] === 'number') {
    return (rec['errcode'] & 0xff) === 5;
  }
  const code = typeof rec['code'] === 'string' ? rec['code'].trim().toUpperCase() : '';
  if (code.startsWith('SQLITE_')) {
    return code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_');
  }
  const errstr = typeof rec['errstr'] === 'string' ? rec['errstr'] : '';
  const msg = typeof rec['message'] === 'string' ? rec['message'] : '';
  return /\bSQLITE_BUSY\b|database is locked/i.test(`${errstr} ${msg}`);
}

/** 仅当同时满足“底层瞬时 SQLITE_BUSY”且“可证明未提交（BEGIN 失败或确认 ROLLBACK 成功）”时返回 true。 */
export function isProvablyUncommittedSqliteBusy(err: unknown): boolean {
  if (!isTransientSqliteBusyError(err)) return false;
  const meta = getImmediateTransactionErrorMeta(err);
  return meta !== null && meta.uncommittedProven === true;
}

/** 严格在单事务 BEGIN IMMEDIATE 内同步执行写逻辑（所有外部 I/O 必须在事务外完成），并标注失败阶段与未提交可证性。 */
export function runImmediateTransaction<T>(db: SqliteDatabaseLike, fn: () => T): T {
  try {
    db.exec('BEGIN IMMEDIATE;');
  } catch (beginErr) {
    attachImmediateTxErrorMeta(beginErr, {
      stage: 'begin',
      rollbackState: 'not_started',
      uncommittedProven: true,
    });
    throw beginErr;
  }

  let result: T;
  try {
    result = fn();
  } catch (bodyErr) {
    try {
      db.exec('ROLLBACK;');
      attachImmediateTxErrorMeta(bodyErr, {
        stage: 'body',
        rollbackState: 'rolled_back',
        uncommittedProven: true,
      });
    } catch (rollbackError) {
      attachImmediateTxErrorMeta(bodyErr, {
        stage: 'body',
        rollbackState: 'rollback_failed',
        uncommittedProven: false,
        rollbackError,
      });
    }
    throw bodyErr;
  }

  try {
    db.exec('COMMIT;');
    return result;
  } catch (commitErr) {
    let rollbackError: unknown;
    try {
      db.exec('ROLLBACK;');
    } catch (rbErr) {
      rollbackError = rbErr;
    }
    attachImmediateTxErrorMeta(commitErr, {
      stage: 'commit',
      rollbackState: 'unknown',
      uncommittedProven: false,
      ...(rollbackError !== undefined ? { rollbackError } : {}),
    });
    throw commitErr;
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
