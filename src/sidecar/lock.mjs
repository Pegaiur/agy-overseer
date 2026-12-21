// Sidecar 单实例排他锁：通过独立 sidecar-lock.sqlite 持有未提交 BEGIN IMMEDIATE 事务，支持 50ms 单次等待与异步退避重试，绝不按 PID 清锁。
import path from 'node:path';
import { ContractError, ERROR_CODES } from '../shared/contract.mjs';

const DEFAULT_BUSY_TIMEOUT_MS = 50;
const DEFAULT_BACKOFF_DELAYS_MS = Object.freeze([25, 50, 100, 200]);
const DEFAULT_MAX_WAIT_MS = 1_000;
const DEFAULT_JITTER_MAX_MS = 25;

function loadDatabaseSync() {
  try {
    const sqlite = typeof process.getBuiltinModule === 'function'
      ? process.getBuiltinModule('node:sqlite')
      : null;
    if (sqlite && typeof sqlite.DatabaseSync === 'function') {
      return sqlite.DatabaseSync;
    }
  } catch {}
  throw new ContractError(ERROR_CODES.UNSUPPORTED, '当前 Node 运行时不支持 node:sqlite。');
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isBusyOrLockedError(err) {
  const primaryErrCode = Number.isInteger(err?.errcode) ? (err.errcode & 0xff) : null;
  if (primaryErrCode !== null) {
    return primaryErrCode === 5 || primaryErrCode === 6;
  }
  const msg = String(err?.message || '');
  return /\b(?:locked|busy)\b/i.test(msg);
}

function createUnacquiredLock(lockPath, attempts) {
  return {
    acquired: false,
    lockPath,
    reason: 'busy',
    attempts,
    release() {
      // 败者未持锁，释放为空操作
    },
  };
}

/**
 * 异步尝试获取 dataDir 下的排他写锁。
 * - 单次 busy_timeout 默认 50ms；遇 SQLITE_BUSY / SQLITE_LOCKED 立即关闭当前连接并按 25/50/100/200ms + jitter 异步退避重试（总预算 ~1000ms）。
 * - 预算耗尽仍未获锁则静默返回 { acquired: false, lockPath, reason: 'busy', attempts, release }，绝不按 PID 删锁或修改业务库/描述文件。
 * - 损坏锁库等非忙错误立即原样抛出，绝不吞并。
 */
export async function acquireSidecarLock(
  dataDir,
  {
    instanceId = 'pending',
    pid = process.pid,
    now = () => Date.now(),
    busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS,
    backoffDelaysMs = DEFAULT_BACKOFF_DELAYS_MS,
    maxWaitMs = DEFAULT_MAX_WAIT_MS,
    jitterMaxMs = DEFAULT_JITTER_MAX_MS,
    random = Math.random,
    sleep = defaultSleep,
  } = {},
) {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'Sidecar 锁目录不能为空。');
  }

  const DatabaseSync = loadDatabaseSync();
  const lockPath = path.join(dataDir, 'sidecar-lock.sqlite');
  const safeBusyTimeoutMs =
    Number.isFinite(busyTimeoutMs) && busyTimeoutMs >= 0
      ? Math.floor(busyTimeoutMs)
      : DEFAULT_BUSY_TIMEOUT_MS;
  const safeMaxWaitMs =
    Number.isFinite(maxWaitMs) && maxWaitMs >= 0 ? maxWaitMs : DEFAULT_MAX_WAIT_MS;
  const safeJitterMaxMs =
    Number.isFinite(jitterMaxMs) && jitterMaxMs >= 0
      ? Math.floor(jitterMaxMs)
      : DEFAULT_JITTER_MAX_MS;
  const schedule =
    Array.isArray(backoffDelaysMs) && backoffDelaysMs.length > 0
      ? backoffDelaysMs
      : DEFAULT_BACKOFF_DELAYS_MS;
  const deadline = now() + safeMaxWaitMs;

  let attempt = 0;

  while (true) {
    attempt += 1;
    let db = null;
    let lockHeld = false;

    try {
      db = new DatabaseSync(lockPath);
      db.exec(`PRAGMA busy_timeout = ${safeBusyTimeoutMs};`);
      // 先获取 BEGIN IMMEDIATE 排他写意，避免建表与事务分别触发两次 busy_timeout 等待
      db.exec('BEGIN IMMEDIATE;');
      lockHeld = true;
      db.exec(
        'CREATE TABLE IF NOT EXISTS lock_holder (id INTEGER PRIMARY KEY CHECK(id=1), instance_id TEXT, pid INTEGER, started_at INTEGER) STRICT;',
      );
      db.prepare(
        'INSERT OR REPLACE INTO lock_holder (id, instance_id, pid, started_at) VALUES (1, ?, ?, ?)',
      ).run(instanceId, pid, now());

      let released = false;
      const heldDb = db;
      return {
        acquired: true,
        lockPath,
        attempts: attempt,
        release() {
          if (released) {
            return;
          }
          released = true;
          try {
            heldDb.exec('COMMIT;');
          } catch {
            try {
              heldDb.exec('ROLLBACK;');
            } catch {}
          } finally {
            try {
              heldDb.close();
            } catch {}
          }
        },
      };
    } catch (err) {
      if (db !== null) {
        if (lockHeld) {
          try {
            db.exec('ROLLBACK;');
          } catch {}
        }
        try {
          db.close();
        } catch {}
      }
      if (!isBusyOrLockedError(err)) {
        throw err;
      }

      const remainingMs = deadline - now();
      if (remainingMs <= 0) {
        return createUnacquiredLock(lockPath, attempt);
      }

      const rawBase = schedule[Math.min(attempt - 1, schedule.length - 1)];
      const baseMs = Number.isFinite(rawBase) && rawBase >= 0 ? rawBase : 25;
      const rawRand = Number(random());
      const boundedRand = Number.isFinite(rawRand) ? Math.max(0, Math.min(0.999999, rawRand)) : 0;
      const jitterMs = safeJitterMaxMs > 0 ? Math.floor(boundedRand * safeJitterMaxMs) : 0;
      const waitMs = Math.max(0, Math.min(baseMs + jitterMs, remainingMs));
      if (waitMs <= 0) {
        return createUnacquiredLock(lockPath, attempt);
      }
      await sleep(waitMs);
    }
  }
}
