// 测试辅助：轻量终态信号等待工具（替代已随 v3.0 移除的 plugin/runtime/wait-run.mjs）。
import fs from 'node:fs';
import path from 'node:path';
import { ContractError, ERROR_CODES } from '../../src/shared/contract.mjs';
import { isNetworkPath, normalizeWinPath } from '../../src/shared/paths.mjs';
import { MAX_SIGNAL_BYTES, isValidSignalId, parseSignalJsonV1 } from '../../src/shared/wait.mjs';
import { isLocalAbsolutePath } from '../../src/platform/fs-security.mjs';

function normalizeDir(rawDir) {
  if (typeof rawDir !== 'string' || rawDir.trim().length === 0 || rawDir.includes('\0')) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'signalsDir 必须为非空本地绝对路径。');
  }
  if (!isLocalAbsolutePath(rawDir) || isNetworkPath(rawDir) || isNetworkPath(rawDir.trim())) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, `signalsDir 仅支持本地绝对路径：${rawDir}`);
  }
  return process.platform === 'win32' ? normalizeWinPath(rawDir) : path.resolve(rawDir.trim());
}

function normalizeRunIds(runIds) {
  if (!Array.isArray(runIds) || runIds.length === 0) {
    throw new ContractError(ERROR_CODES.INVALID_INPUT, 'runIds 必须为非空数组。');
  }
  const seen = new Set();
  const out = [];
  for (const raw of runIds) {
    if (!isValidSignalId(raw)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `非法信号 ID：${String(raw)}`);
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      out.push(raw);
    }
  }
  return out;
}

function sameLocalPath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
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

function readValidSignalSync(signalsDir, runId, realDir = null) {
  const filePath = path.join(signalsDir, `${runId}.done`);
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_SIGNAL_BYTES) {
      return null;
    }
    const rawRealFile = realpathNative(filePath);
    if (isNetworkPath(rawRealFile)) {
      return null;
    }
    const expectedDir = realDir ?? normalizeDir(realpathNative(signalsDir));
    const realFile = normalizeDir(rawRealFile);
    const parent = process.platform === 'win32' ? path.win32.dirname(realFile) : path.dirname(realFile);
    if (!sameLocalPath(parent, expectedDir)) {
      return null;
    }
    const buf = fs.readFileSync(filePath);
    if (buf.byteLength <= 0 || buf.byteLength > MAX_SIGNAL_BYTES) {
      return null;
    }
    const parsed = parseSignalJsonV1(buf.toString('utf8'), runId);
    if (!parsed) return null;
    return {
      runId: parsed.runId,
      status: parsed.status,
      endedAt: parsed.endedAt,
    };
  } catch {
    return null;
  }
}

function checkExistingSignalsDir(normDir) {
  try {
    const st = fs.statSync(normDir);
    if (!st.isDirectory()) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `signalsDir 不是目录：${normDir}`);
    }
    const rawReal = realpathNative(normDir);
    if (isNetworkPath(rawReal)) {
      throw new ContractError(ERROR_CODES.INVALID_INPUT, `signalsDir 解析到网络路径：${normDir}`);
    }
    return normalizeDir(rawReal);
  } catch (err) {
    if (err instanceof ContractError) throw err;
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return null;
    }
    return null;
  }
}

/**
 * 等待指定信号目录中一个（mode='any'）或全部（mode='all'）runId/waitId 的合法 v1 .done 文件。
 * 兼容 signals.test.mjs、tests/integration/v4-case-engine.test.mjs 与 tests/integration/service.test.mjs。
 */
export function waitForRuns({
  runIds,
  mode = 'any',
  signalsDir,
  timeoutMs = 5_000,
  dirWaitIntervalMs = 50,
  pollIntervalMs = 50,
  signal = null,
} = {}) {
  if (mode !== 'any' && mode !== 'all') {
    return Promise.reject(new ContractError(ERROR_CODES.INVALID_INPUT, `mode 非法：${String(mode)}`));
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new ContractError(ERROR_CODES.INVALID_INPUT, `timeoutMs 非法：${String(timeoutMs)}`));
  }

  let ids;
  let normDir;
  try {
    ids = normalizeRunIds(runIds);
    normDir = normalizeDir(signalsDir);
  } catch (err) {
    return Promise.reject(err);
  }

  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('wait_aborted'));
  }

  return new Promise((resolve, reject) => {
    const doneById = new Map();
    let settled = false;
    let watcher = null;
    let timer = null;
    let timeoutTimer = null;

    const closeWatcher = () => {
      if (watcher) {
        try { watcher.close(); } catch {}
        watcher = null;
      }
    };

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      closeWatcher();
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const buildResult = (timedOut) => {
      const done = [];
      const pending = [];
      for (const id of ids) {
        const hit = doneById.get(id);
        if (hit) done.push(hit);
        else pending.push(id);
      }
      const ok = mode === 'all' ? pending.length === 0 : done.length > 0;
      return { ok, mode, timedOut, done, pending };
    };

    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(buildResult(timedOut));
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      fail(signal.reason ?? new Error('wait_aborted'));
    };

    const isSatisfied = () => (mode === 'all' ? doneById.size === ids.length : doneById.size > 0);

    const scanOnce = () => {
      let realDir;
      try {
        realDir = checkExistingSignalsDir(normDir);
      } catch (err) {
        fail(err);
        return false;
      }
      if (!realDir) {
        closeWatcher();
        return false;
      }
      if (!watcher) {
        try {
          watcher = fs.watch(realDir, { persistent: false }, () => {
            if (settled) return;
            try {
              scanOnce();
              if (isSatisfied()) finish(false);
            } catch (err) {
              fail(err);
            }
          });
          watcher.on('error', () => {
            closeWatcher();
          });
        } catch {
          closeWatcher();
        }
      }
      for (const id of ids) {
        if (doneById.has(id)) continue;
        const hit = readValidSignalSync(realDir, id, realDir);
        if (hit) doneById.set(id, hit);
      }
      return true;
    };

    const scheduleNext = (dirPresent) => {
      if (settled) return;
      const waitMs = Math.max(10, dirPresent ? pollIntervalMs : dirWaitIntervalMs);
      timer = setTimeout(() => {
        timer = null;
        if (settled) return;
        const present = scanOnce();
        if (settled) return;
        if (isSatisfied()) {
          finish(false);
          return;
        }
        scheduleNext(present);
      }, waitMs);
    };

    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const initialPresent = scanOnce();
    if (settled) return;
    if (isSatisfied()) {
      finish(false);
      return;
    }

    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      if (settled) return;
      scanOnce();
      if (settled) return;
      finish(!isSatisfied());
    }, Math.max(1, Math.ceil(timeoutMs)));

    scheduleNext(initialPresent);
  });
}
