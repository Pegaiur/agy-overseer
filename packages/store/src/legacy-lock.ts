// packages/store/src/legacy-lock.ts — 现役 v4.3.0 旧版 Sidecar 排他锁（sidecar-lock.sqlite）双向持续持锁与 Fail-Closed 校验（仅动态 import('node:sqlite')）

import fs from 'node:fs';
import path from 'node:path';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import type { NodeSqliteModuleLike } from './db-types.ts';

const LEGACY_LOCK_FILE = 'sidecar-lock.sqlite';

export interface LegacySidecarLockGuard {
  readonly held: boolean;
  readonly lockPath: string;
  release(): void;
}

export interface AcquireLegacyLockOptions {
  /** release 通道默认 true：即使尚无 sidecar-lock.sqlite 也持续持锁，彻底关闭旧版延迟启动并发窗口。 */
  readonly createIfMissing?: boolean;
}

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
 * 获取并持续持有与旧版 v4.3.0 双向互斥的 sidecar-lock.sqlite BEGIN IMMEDIATE 排他事务锁：
 * - 若旧版 Sidecar 在线持锁，立即命中 SQLITE_BUSY/LOCKED 并 Fail-Closed 抛 BUSY；
 * - 若新版率先获锁，将在整个 Sidecar 生命周期内保持未提交事务，阻断延迟启动的旧版 v4.3.0 并发写库；
 * - 遇到符号链接、目录或非忙异常（权限/I/O/损坏）一律 Fail-Closed 抛错，绝不静默放行；
 * - release() 执行 ROLLBACK + close（零数据库写入）。
 */
export async function acquireLegacySidecarLockGuard(
  pluginDataDir: string,
  options: AcquireLegacyLockOptions = {},
): Promise<LegacySidecarLockGuard> {
  const lockPath = path.join(pluginDataDir, LEGACY_LOCK_FILE);
  const createIfMissing = options.createIfMissing === true;

  let exists = false;
  try {
    const stat = fs.lstatSync(lockPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ContractError(
        ERROR_CODES.INVALID_INPUT,
        `旧版锁路径 ${lockPath} 必须为普通文件且不得为符号链接。`,
        { reason: 'legacy_sidecar_lock_untrusted', details: { lockPath } },
      );
    }
    exists = true;
  } catch (err) {
    if (err instanceof ContractError) throw err;
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code !== 'ENOENT') {
      throw new ContractError(
        ERROR_CODES.SIDECAR_UNAVAILABLE,
        `无法访问旧版排他锁文件 ${lockPath}：${err instanceof Error ? err.message : String(err)}`,
        { cause: err, reason: 'legacy_sidecar_lock_error', details: { lockPath } },
      );
    }
  }

  if (!exists && !createIfMissing) {
    return {
      held: false,
      lockPath,
      release() {
        // 未持锁空操作
      },
    };
  }

  let sqliteMod: NodeSqliteModuleLike;
  try {
    sqliteMod = (await import('node:sqlite')) as unknown as NodeSqliteModuleLike;
  } catch (cause) {
    throw new ContractError(
      ERROR_CODES.UNSUPPORTED,
      '当前 Node.js 运行时不支持内置 SQLite（需 Node >=22.13.0）。',
      { cause, reason: 'SQLITE_UNAVAILABLE' },
    );
  }

  fs.mkdirSync(pluginDataDir, { recursive: true });
  let db: InstanceType<NodeSqliteModuleLike['DatabaseSync']> | null = null;
  let txStarted = false;
  try {
    db = new sqliteMod.DatabaseSync(lockPath);
    db.exec('PRAGMA busy_timeout = 50;');
    db.exec('BEGIN IMMEDIATE;');
    txStarted = true;
  } catch (err) {
    if (txStarted && db) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // 忽略回滚清理错误
      }
    }
    if (db) {
      try {
        db.close();
      } catch {
        // 忽略关闭错误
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
    throw new ContractError(
      ERROR_CODES.SIDECAR_UNAVAILABLE,
      `核验旧版 ${LEGACY_LOCK_FILE} 排他锁失败：${err instanceof Error ? err.message : String(err)}`,
      { cause: err, reason: 'legacy_sidecar_lock_error', details: { lockPath } },
    );
  }

  let released = false;
  const heldDb = db;
  return {
    held: true,
    lockPath,
    release() {
      if (released) return;
      released = true;
      try {
        heldDb.exec('ROLLBACK;');
      } catch {
        // 忽略回滚异常
      } finally {
        try {
          heldDb.close();
        } catch {
          // 忽略关闭异常
        }
      }
    },
  };
}

/** 一次性检测已存在的旧版 sidecar-lock.sqlite 是否被在线占用（立即释放）。 */
export async function assertNoActiveLegacySidecarLock(pluginDataDir: string): Promise<void> {
  const guard = await acquireLegacySidecarLockGuard(pluginDataDir, { createIfMissing: false });
  guard.release();
}
