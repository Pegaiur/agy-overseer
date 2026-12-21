// MCP 共享等待信号中心：引用计数 fs.watch 监听 agy-overseer-signals 目录并支持安全扫描（兼容 Windows 8.3 短路径）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isNetworkPath, normalizeWinPath } from '../shared/paths.mjs';
import { MAX_SIGNAL_BYTES, isValidSignalId, parseSignalJsonV1 } from '../shared/wait.mjs';

export const DEFAULT_SIGNALS_DIR = path.join(os.tmpdir(), 'agy-overseer-signals');

function normalizeLocalPath(p) {
  return process.platform === 'win32' ? normalizeWinPath(p) : path.resolve(p.trim());
}

function sameLocalPath(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function extractDirIdentity(stat) {
  return {
    dev: String(stat.dev),
    ino: String(stat.ino),
    birthtimeMs: String(stat.birthtimeMs),
    ...(stat.birthtimeNs !== undefined ? { birthtimeNs: String(stat.birthtimeNs) } : {}),
  };
}

function sameDirIdentity(a, b) {
  if (!a || !b) return false;
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeMs === b.birthtimeMs &&
    a.birthtimeNs === b.birthtimeNs
  );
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

function resolveSafeExistingDir(rawDir) {
  if (typeof rawDir !== 'string' || rawDir.trim().length === 0 || rawDir.includes('\0') || isNetworkPath(rawDir)) {
    return null;
  }
  let normDir;
  try {
    normDir = normalizeLocalPath(rawDir);
  } catch {
    return null;
  }
  if (isNetworkPath(normDir)) {
    return null;
  }
  try {
    // 放行符号链接/Junction 与 Windows 8.3 短路径：先取 realpath 核验非网络路径，再对真实目录 lstat 取身份
    const rawReal = realpathNative(normDir);
    if (isNetworkPath(rawReal)) return null;
    const realDir = normalizeLocalPath(rawReal);
    const realStat = fs.lstatSync(realDir, { bigint: true });
    if (!realStat.isDirectory()) return null;
    return { realDir, identity: extractDirIdentity(realStat) };
  } catch {
    return null;
  }
}

function readValidSignalSync(filePath, expectedId, realDir) {
  if (!isValidSignalId(expectedId)) {
    return null;
  }
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_SIGNAL_BYTES) {
      return null;
    }
    const rawReal = realpathNative(filePath);
    if (isNetworkPath(rawReal)) return null;
    const realFile = normalizeLocalPath(rawReal);
    const parent = process.platform === 'win32' ? path.win32.dirname(realFile) : path.dirname(realFile);
    if (!sameLocalPath(parent, realDir)) {
      return null;
    }
    const buf = fs.readFileSync(filePath);
    if (buf.byteLength <= 0 || buf.byteLength > MAX_SIGNAL_BYTES) {
      return null;
    }
    return parseSignalJsonV1(buf.toString('utf8'), expectedId);
  } catch {
    return null;
  }
}

/**
 * 创建 MCP 进程内共享信号监听中心（所有 .done 仅作为唤醒触发器，绝不替代 Sidecar 权威状态）。
 */
export function createWaitHub({ signalsDir = DEFAULT_SIGNALS_DIR } = {}) {
  const subscribers = new Set();
  let activeEntry = null;
  let hasBoundWatcher = false;

  function closeWatcher(target = activeEntry) {
    if (!target) return;
    if (activeEntry === target) {
      activeEntry = null;
    }
    const current = target.watcher;
    try {
      current.removeAllListeners?.();
    } catch {}
    try {
      current.close();
    } catch {}
  }

  function notifySubscribers(event) {
    for (const sub of [...subscribers]) {
      try {
        sub.onEvent(event);
      } catch {}
    }
  }

  function notifySubscribersForExistingSignals(dirInfo) {
    for (const sub of [...subscribers]) {
      try {
        const ids = typeof sub.getSignalIds === 'function' ? sub.getSignalIds() : null;
        if (!ids || ids.size === 0) continue;
        for (const signalId of ids) {
          if (!isValidSignalId(signalId)) continue;
          const parsed = readValidSignalSync(path.join(dirInfo.realDir, `${signalId}.done`), signalId, dirInfo.realDir);
          if (parsed) {
            sub.onEvent({ kind: 'signal_file', signalId });
          }
        }
      } catch {}
    }
  }

  function ensureWatcher() {
    if (subscribers.size === 0) {
      closeWatcher();
      return false;
    }
    const dirInfo = resolveSafeExistingDir(signalsDir);
    if (!dirInfo) {
      if (activeEntry) closeWatcher();
      return false;
    }
    if (
      activeEntry &&
      sameLocalPath(activeEntry.realDir, dirInfo.realDir) &&
      sameDirIdentity(activeEntry.identity, dirInfo.identity)
    ) {
      return true;
    }
    const shouldRescanExisting = Boolean(activeEntry) || hasBoundWatcher;
    closeWatcher();
    try {
      let entry = null;
      const nextWatcher = fs.watch(dirInfo.realDir, { persistent: false }, (_eventType, filename) => {
        if (!entry || activeEntry !== entry || activeEntry.watcher !== nextWatcher) {
          return;
        }
        if (subscribers.size === 0) {
          closeWatcher(entry);
          return;
        }
        const rawName = filename !== null && filename !== undefined ? String(filename) : null;
        if (rawName === null || rawName.length === 0) {
          ensureWatcher();
          notifySubscribers({ kind: 'dir_change', signalId: null });
          return;
        }
        if (rawName.endsWith('.done')) {
          const signalId = rawName.slice(0, -'.done'.length);
          for (const sub of [...subscribers]) {
            try {
              const ids = typeof sub.getSignalIds === 'function' ? sub.getSignalIds() : null;
              if (!ids || ids.has(signalId)) {
                sub.onEvent({ kind: 'signal_file', signalId });
              }
            } catch {}
          }
          return;
        }
        // 目录重命名等无 .done 扩展名事件可能是目录重建，立即核验重绑并触发订阅方核验
        if (!rawName.endsWith('.tmp')) {
          ensureWatcher();
          notifySubscribers({ kind: 'dir_change', signalId: null });
        }
      });
      entry = {
        watcher: nextWatcher,
        realDir: dirInfo.realDir,
        identity: dirInfo.identity,
      };
      nextWatcher.on('error', () => {
        if (activeEntry !== entry || activeEntry.watcher !== nextWatcher) {
          return;
        }
        closeWatcher(entry);
        ensureWatcher();
        notifySubscribers({ kind: 'watcher_error', signalId: null });
      });
      nextWatcher.unref?.();
      activeEntry = entry;
      hasBoundWatcher = true;
      if (shouldRescanExisting) {
        // 目录身份变化、watcher_error 或短暂缺失后重建重绑时，立即对已订阅信号补扫并唤醒
        notifySubscribersForExistingSignals(dirInfo);
      }
      return true;
    } catch {
      closeWatcher();
      return false;
    }
  }

  function scanSignals(signalIds) {
    const found = new Map();
    if (!signalIds || signalIds.size === 0) {
      return found;
    }
    const dirInfo = resolveSafeExistingDir(signalsDir);
    if (!dirInfo) {
      return found;
    }
    for (const signalId of signalIds) {
      if (!isValidSignalId(signalId)) {
        continue;
      }
      const parsed = readValidSignalSync(path.join(dirInfo.realDir, `${signalId}.done`), signalId, dirInfo.realDir);
      if (parsed) {
        found.set(signalId, parsed);
      }
    }
    return found;
  }

  function subscribe({ getSignalIds = null, onEvent }) {
    const sub = { getSignalIds, onEvent };
    subscribers.add(sub);
    ensureWatcher();
    let active = true;
    return {
      unsubscribe() {
        if (!active) return;
        active = false;
        subscribers.delete(sub);
        if (subscribers.size === 0) {
          hasBoundWatcher = false;
          closeWatcher();
        }
      },
    };
  }

  function close() {
    subscribers.clear();
    hasBoundWatcher = false;
    closeWatcher();
  }

  return {
    signalsDir,
    ensureWatcher,
    scanSignals,
    subscribe,
    close,
    hasActiveWatcher() {
      return activeEntry !== null;
    },
    getSubscriberCount() {
      return subscribers.size;
    },
  };
}
