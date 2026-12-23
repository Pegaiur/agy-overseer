// packages/store/src/index.ts — @ovsr/store 账本层骨架（严格动态 await import('node:sqlite')，禁静态导入）

import fs from 'node:fs';
import path from 'node:path';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { realpathSafe } from '@ovsr/platform';

export const STORE_SCHEMA_VERSION = 5 as const;

interface SqliteStatementLike {
  get(...params: unknown[]): unknown;
}

interface SqliteDatabaseLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

interface NodeSqliteModuleLike {
  DatabaseSync: new (location: string) => SqliteDatabaseLike;
}

export interface StoreHandle {
  readonly dbPath: string;
  readonly schemaVersion: number;
  ping(): number;
  close(): void;
}

/**
 * 按需动态加载 node:sqlite 并打开账本数据库。
 * 严格禁止顶层静态 import 'node:sqlite'，防止非账本入口产生实验性模块加载副作用。
 */
export async function openStore(dbPath: string): Promise<StoreHandle> {
  const normalizedPath = dbPath === ':memory:' ? ':memory:' : realpathSafe(dbPath);
  if (normalizedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(normalizedPath), { recursive: true });
  }

  let sqliteMod: NodeSqliteModuleLike;
  try {
    sqliteMod = (await import('node:sqlite')) as unknown as NodeSqliteModuleLike;
  } catch (cause) {
    throw new ContractError(
      ERROR_CODES.INTERNAL_ERROR,
      '当前 Node.js 运行时不支持 node:sqlite（需 Node >=22.13.0）。',
      { cause },
    );
  }

  const db = new sqliteMod.DatabaseSync(normalizedPath);
  if (normalizedPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  }

  return {
    dbPath: normalizedPath,
    schemaVersion: STORE_SCHEMA_VERSION,
    ping(): number {
      const row = db.prepare('SELECT 1 AS ok').get() as { ok?: number } | undefined;
      return row?.ok === 1 ? 1 : 0;
    },
    close(): void {
      db.close();
    },
  };
}
