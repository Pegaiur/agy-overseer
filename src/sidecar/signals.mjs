// 运行终态事件信号发射器：无敏 4 字段信号落盘、原子重命名与安全目录清理。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isNetworkPath, normalizeWinPath } from '../shared/paths.mjs';
import {
  MAX_SIGNAL_BYTES,
  isValidSignalId,
  isWakeSignalStatus,
  parseSignalJsonV1,
} from '../shared/wait.mjs';
import { isLocalAbsolutePath } from '../platform/fs-security.mjs';

const TMP_FILE_RE = /^([a-zA-Z0-9._-]{1,128})\.\d+\.[0-9a-f]{12}\.overseer-sig\.tmp$/;
const DONE_FILE_RE = /^([a-zA-Z0-9._-]{1,128})\.done$/;
const STALE_TMP_MS = 600_000;
const RETRY_DELAYS_MS = [20, 50, 120];
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EEXIST']);

function normalizeLocalPath(p) {
  if (process.platform === 'win32') {
    return normalizeWinPath(p);
  }
  return path.resolve(p.trim());
}

function sameNormalizedPath(a, b) {
  if (process.platform === 'win32') {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function realpathNative(p) {
  if (typeof fs.realpathSync?.native === 'function') {
    try {
      return fs.realpathSync.native(p);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        return fs.realpathSync(p);
      }
      throw err;
    }
  }
  return fs.realpathSync(p);
}

/**
 * 校验信号文件是否为指定目录直接子级下的合法 v1 终态信号（普通文件、体积 <= 512 字节、真实路径不越出信号目录）。
 */
export async function isValidSignalFile(filePath, expectedRunId, realSignalsDir) {
  if (!isValidSignalId(expectedRunId) || typeof realSignalsDir !== 'string' || realSignalsDir.length === 0) {
    return false;
  }
  try {
    const st = await fs.promises.stat(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_SIGNAL_BYTES) {
      return false;
    }
    const realFileRaw = realpathNative(filePath);
    if (isNetworkPath(realFileRaw)) {
      return false;
    }
    const realFile = normalizeLocalPath(realFileRaw);
    const normExpectedDirRaw = realpathNative(realSignalsDir);
    if (isNetworkPath(normExpectedDirRaw)) {
      return false;
    }
    const normExpectedDir = normalizeLocalPath(normExpectedDirRaw);
    const parentDir = process.platform === 'win32' ? path.win32.dirname(realFile) : path.dirname(realFile);
    if (!sameNormalizedPath(parentDir, normExpectedDir)) {
      return false;
    }

    const buf = await fs.promises.readFile(filePath);
    if (buf.byteLength <= 0 || buf.byteLength > MAX_SIGNAL_BYTES) {
      return false;
    }
    return parseSignalJsonV1(buf.toString('utf8'), expectedRunId) !== null;
  } catch {
    return false;
  }
}

async function unlinkIgnoreEnoent(filePath) {
  try {
    await fs.promises.unlink(filePath);
    return true;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * 创建 Sidecar 运行终态信号发射器。
 */
export function createRunSignalEmitter({
  signalsDir = null,
  maxAgeMs = 7 * 86_400_000,
  maxFiles = 1000,
  clock = () => Date.now(),
  onError = null,
} = {}) {
  const configuredDir = signalsDir === null || signalsDir === undefined
    ? path.join(os.tmpdir(), 'agy-overseer-signals')
    : signalsDir;

  const pendingEmitTasks = new Set();
  const pendingPruneTasks = new Set();
  const activeEmitCounts = new Map();
  const emitEpochByRunId = new Map();

  function markEmitStart(runId) {
    if (!isValidSignalId(runId)) return;
    activeEmitCounts.set(runId, (activeEmitCounts.get(runId) || 0) + 1);
    emitEpochByRunId.set(runId, (emitEpochByRunId.get(runId) || 0) + 1);
  }

  function markEmitEnd(runId) {
    if (!isValidSignalId(runId)) return;
    emitEpochByRunId.set(runId, (emitEpochByRunId.get(runId) || 0) + 1);
    const next = (activeEmitCounts.get(runId) || 0) - 1;
    if (next <= 0) {
      activeEmitCounts.delete(runId);
    } else {
      activeEmitCounts.set(runId, next);
    }
  }

  function isRunIdEmittingOrChanged(runId, seenEpoch) {
    return activeEmitCounts.has(runId) || (emitEpochByRunId.get(runId) || 0) !== seenEpoch;
  }

  function reportError(errOrMsg) {
    const message = errOrMsg instanceof Error ? errOrMsg.message : String(errOrMsg || 'unknown error');
    try {
      if (typeof onError === 'function') {
        onError(errOrMsg instanceof Error ? errOrMsg : new Error(message));
      } else {
        process.stderr.write(`[sidecar-signals] ${message}\n`);
      }
    } catch {}
  }

  function ensureSafeSignalsDir({ createIfMissing }) {
    try {
      if (!isLocalAbsolutePath(configuredDir)) {
        reportError(`信号目录路径非法（仅接受本地绝对路径，拒绝网络或相对路径）：${String(configuredDir)}`);
        return null;
      }
      const normDir = normalizeLocalPath(configuredDir);
      if (isNetworkPath(normDir)) {
        reportError(`规范化后的信号目录为网络路径，已拒绝：${normDir}`);
        return null;
      }

      let st;
      try {
        st = fs.statSync(normDir);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          if (!createIfMissing) {
            return null;
          }
          fs.mkdirSync(normDir, { recursive: true });
          st = fs.statSync(normDir);
        } else {
          reportError(err);
          return null;
        }
      }

      if (!st.isDirectory()) {
        reportError(`信号目录不能是非目录：${normDir}`);
        return null;
      }

      // 放行本地符号链接/Junction 与 Windows 8.3 短路径：统一取 realpath 后核验非网络路径
      const realRaw = realpathNative(normDir);
      if (isNetworkPath(realRaw)) {
        reportError(`信号目录解析到网络路径，已拒绝：${realRaw}`);
        return null;
      }
      return normalizeLocalPath(realRaw);
    } catch (err) {
      reportError(err);
      return null;
    }
  }

  async function doEmitSettled({ runId, status, endedAt }) {
    if (!isValidSignalId(runId)) {
      reportError(`非法 runId，拒绝写入信号：${String(runId)}`);
      return { ok: false };
    }
    if (!isWakeSignalStatus(status)) {
      reportError(`非唤醒态 status，拒绝写入信号：${String(status)}`);
      return { ok: false };
    }
    if (!Number.isSafeInteger(endedAt)) {
      reportError(`非法 endedAt，拒绝写入信号：${String(endedAt)}`);
      return { ok: false };
    }

    const realDir = ensureSafeSignalsDir({ createIfMissing: true });
    if (!realDir) {
      return { ok: false };
    }

    const finalPath = path.join(realDir, `${runId}.done`);
    try {
      const existingSt = await fs.promises.stat(finalPath);
      if (!existingSt.isFile()) {
        reportError(`目标信号路径非普通文件，拒绝覆盖：${finalPath}`);
        return { ok: false };
      }
      if (await isValidSignalFile(finalPath, runId, realDir)) {
        return { ok: true, existed: true };
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        reportError(err);
        return { ok: false };
      }
    }

    const payload = JSON.stringify({ v: 1, runId, status, endedAt });
    const tmpName = `${runId}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.overseer-sig.tmp`;
    const tmpPath = path.join(realDir, tmpName);
    let tmpCreated = false;

    try {
      await fs.promises.writeFile(tmpPath, payload, { encoding: 'utf8', flag: 'wx' });
      tmpCreated = true;

      let lastErr = null;
      for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
        try {
          await fs.promises.rename(tmpPath, finalPath);
          tmpCreated = false;
          return { ok: true, existed: false };
        } catch (err) {
          lastErr = err;
          if (!RETRYABLE_RENAME_CODES.has(err?.code)) {
            break;
          }
          try {
            const targetSt = await fs.promises.stat(finalPath);
            if (!targetSt.isFile()) {
              reportError(`并发写入期间目标信号变为非普通文件，停止重试：${finalPath}`);
              return { ok: false };
            }
            if (await isValidSignalFile(finalPath, runId, realDir)) {
              return { ok: true, existed: true };
            }
          } catch (checkErr) {
            if (checkErr?.code !== 'ENOENT') {
              // 忽略短暂探测失败，继续进入退避重试
            }
          }
          if (attempt < RETRY_DELAYS_MS.length) {
            await delay(RETRY_DELAYS_MS[attempt]);
          }
        }
      }

      reportError(lastErr || new Error(`原子写入信号失败：${finalPath}`));
      return { ok: false };
    } catch (err) {
      reportError(err);
      return { ok: false };
    } finally {
      if (tmpCreated) {
        try {
          await unlinkIgnoreEnoent(tmpPath);
        } catch {}
      }
    }
  }

  function emitSettled(params = {}) {
    const rawRunId = params && typeof params === 'object' ? params.runId : undefined;
    markEmitStart(rawRunId);
    const task = (async () => {
      try {
        const { runId, status, endedAt = clock() } = params && typeof params === 'object' ? params : {};
        return await doEmitSettled({ runId, status, endedAt });
      } catch (err) {
        reportError(err);
        return { ok: false };
      } finally {
        markEmitEnd(rawRunId);
      }
    })();
    pendingEmitTasks.add(task);
    task.finally(() => {
      pendingEmitTasks.delete(task);
    });
    return task;
  }

  async function unlinkIfUnchanged({ fullPath, runId, mtimeMs, seenEpoch }) {
    if (isRunIdEmittingOrChanged(runId, seenEpoch)) {
      return false;
    }
    try {
      const latestLst = await fs.promises.lstat(fullPath);
      if (
        latestLst.isSymbolicLink() ||
        latestLst.isDirectory() ||
        !latestLst.isFile() ||
        latestLst.mtimeMs !== mtimeMs ||
        isRunIdEmittingOrChanged(runId, seenEpoch)
      ) {
        return false;
      }
      return await unlinkIgnoreEnoent(fullPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        reportError(err);
      }
      return false;
    }
  }

  async function doPrune() {
    const stats = { prunedTmp: 0, prunedExpired: 0, prunedOverflow: 0 };
    try {
      const realDir = ensureSafeSignalsDir({ createIfMissing: false });
      if (!realDir) {
        return stats;
      }

      let names;
      try {
        names = await fs.promises.readdir(realDir);
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          reportError(err);
        }
        return stats;
      }

      const now = clock();
      const validDone = [];

      for (const name of names) {
        const tmpMatch = name.match(TMP_FILE_RE);
        const doneMatch = tmpMatch ? null : name.match(DONE_FILE_RE);
        if (!tmpMatch && !doneMatch) {
          continue;
        }
        const runIdPart = (tmpMatch || doneMatch)[1];
        if (!isValidSignalId(runIdPart)) {
          continue;
        }

        const seenEpoch = emitEpochByRunId.get(runIdPart) || 0;
        if (activeEmitCounts.has(runIdPart)) {
          continue;
        }

        const fullPath = path.join(realDir, name);
        let lst;
        try {
          lst = await fs.promises.lstat(fullPath);
        } catch (err) {
          if (err?.code === 'ENOENT') continue;
          reportError(err);
          continue;
        }
        if (lst.isSymbolicLink() || lst.isDirectory() || !lst.isFile()) {
          continue;
        }

        const ageMs = now - lst.mtimeMs;
        if (tmpMatch) {
          if (ageMs > STALE_TMP_MS && !isRunIdEmittingOrChanged(runIdPart, seenEpoch)) {
            try {
              if (await unlinkIgnoreEnoent(fullPath)) {
                stats.prunedTmp += 1;
              }
            } catch (err) {
              reportError(err);
            }
          }
          continue;
        }

        // .done 文件：先判过期再解析 JSON；已过期的常规/损坏 .done 直接清理，未过期才解析校验 v1 合法性
        if (ageMs > maxAgeMs) {
          if (await unlinkIfUnchanged({ fullPath, runId: runIdPart, mtimeMs: lst.mtimeMs, seenEpoch })) {
            stats.prunedExpired += 1;
          }
          continue;
        }

        const isValid = await isValidSignalFile(fullPath, runIdPart, realDir);
        if (isValid) {
          validDone.push({ fullPath, runId: runIdPart, mtimeMs: lst.mtimeMs, seenEpoch });
        }
      }

      const safeMaxFiles = Number.isSafeInteger(maxFiles) && maxFiles >= 0 ? maxFiles : 1000;
      if (validDone.length > safeMaxFiles) {
        validDone.sort((a, b) => a.mtimeMs - b.mtimeMs || a.fullPath.localeCompare(b.fullPath));
        const excess = validDone.length - safeMaxFiles;
        for (let i = 0; i < excess; i += 1) {
          if (await unlinkIfUnchanged(validDone[i])) {
            stats.prunedOverflow += 1;
          }
        }
      }
    } catch (err) {
      reportError(err);
    }
    return stats;
  }

  function prune() {
    const inFlightEmits = Array.from(pendingEmitTasks);
    const task = (async () => {
      if (inFlightEmits.length > 0) {
        await Promise.allSettled(inFlightEmits);
      }
      return doPrune();
    })();
    pendingPruneTasks.add(task);
    task.finally(() => {
      pendingPruneTasks.delete(task);
    });
    return task;
  }

  async function flush(timeoutMs = 2000) {
    const snapshot = [...Array.from(pendingEmitTasks), ...Array.from(pendingPruneTasks)];
    if (snapshot.length === 0) {
      return { pending: 0, timedOut: false };
    }
    const boundedMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 2000;
    let timer = null;
    let timedOut = false;
    try {
      await Promise.race([
        Promise.allSettled(snapshot),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, boundedMs);
        }),
      ]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
    return { pending: pendingEmitTasks.size + pendingPruneTasks.size, timedOut };
  }

  return {
    emitSettled,
    prune,
    flush,
  };
}
