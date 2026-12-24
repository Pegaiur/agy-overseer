// packages/store/src/legacy-lock.ts — 现役 v4.3.0 旧版 Sidecar 排他锁（sidecar-lock.sqlite）非侵入式活跃检测（仅动态 import('node:sqlite')）

import fs from 'node:fs';
import path from 'node:path';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import type { NodeSqliteModuleLike } from './db-types.ts';

const LEGACY_LOCK_FILE = 'sidecar-lock.sqlite';

function isSqliteBusyOrLockedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { readonly errcode?: unknown; readonly message?: unknown };
  if (typeof rec.errcode === 'number' && Number.isInteger(rec.errcode)) {
    const primary = rec.errcode & 0xff;
    if (primary === 5 || primary === 6) return true;
  }
  const msg = typeof rec.message === 'string' ? rec.message : String(err);
  return /\b(?:locked|busy)\b/i.test(msg);
}

/**
 * 若 pluginDataDir 已存在旧版 sidecar-lock.sqlite，则尝试短超时 BEGIN IMMEDIATE + 立即 ROLLBACK：
 * - 命中 SQLITE_BUSY / SQLITE_LOCKED 证明旧版 v4.3.0 Sidecar 仍在线持有排他写事务，立即 Fail-Closed 抛 BUSY；
 * - 文件不存在时不创建，空闲残留文件立即 ROLLBACK 放行（零写入）。
 */
export async function assertNoActiveLegacySidecarLock(pluginDataDir: string): Promise<void> {
  const lockPath = path.join(pluginDataDir, LEGACY_LOCK_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(lockPath);
  } catch {
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return;
  }

  let sqliteMod: NodeSqliteModuleLike;
  try {
    sqliteMod = (await import('node:sqlite')) as unknown as NodeSqliteModuleLike;
  } catch {
    // node:sqlite 不可用时交由后续 openStore 统一报 SQLITE_UNAVAILABLE
    return;
  }

  let db: InstanceType<NodeSqliteModuleLike['DatabaseSync']> | null = null;
  let txStarted = false;
  try {
    db = new sqliteMod.DatabaseSync(lockPath);
    db.exec('PRAGMA busy_timeout = 50;');
    db.exec('BEGIN IMMEDIATE;');
    txStarted = true;
    db.exec('ROLLBACK;');
    txStarted = false;
  } catch (err) {
    if (txStarted && db) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // 忽略回滚清理错误
      }
    }
    if (isSqliteBusyOrLockedError(err)) {
      throw new ContractError(
        ERROR_CODES.BUSY,
        `检测到旧版 Sidecar 仍持有 ${LEGACY_LOCK_FILE} 排他锁，禁止双 Sidecar 并发访问账本；请先排空并停稳旧版 Sidecar 后再启动。`,
        {
          reason: 'legacy_sidecar_lock_active',
          details: { lockPath, next: 'check_sidecar' },
        },
      );
    }
  } finally {
    if (db) {
      try {
        db.close();
      } catch {
        // 忽略关闭错误
      }
    }
  }
}
