// 可控时钟 / ID / 临时 SQLite Store 测试底座（保留 reopen + recover 组合入口）。
import fs from 'node:fs';
import path from 'node:path';
import { openCaseStore } from '../../../src/store/case-store.mjs';
import { removeDirWithRetry, withTempDir } from '../env.mjs';

export function createStoreHarness(
  t,
  {
    rootDir = undefined,
    dbPath = undefined,
    runsDir = undefined,
    instanceId = 'inst-test-1',
    initialTime = 1_700_000_000_000,
    clock = undefined,
    idPrefix = 'id',
    idGenerator = undefined,
    autoRecover = false,
    prefix = 'ovsr-store-',
  } = {},
) {
  const ownsRootDir = rootDir === undefined;
  const baseDir = ownsRootDir ? withTempDir(null, prefix) : rootDir;
  const resolvedDbPath = dbPath ?? path.join(baseDir, 'overseer-v4.sqlite');
  const resolvedRunsDir = runsDir ?? path.join(baseDir, 'runs-v4');
  fs.mkdirSync(resolvedRunsDir, { recursive: true });

  let currentTime = initialTime;
  let seq = 0;
  const clockApi = clock
    ? {
        now: () => clock(),
        set: () => {
          throw new Error('[store-harness] 使用自定义 clock 时不支持 set()');
        },
        advance: () => {
          throw new Error('[store-harness] 使用自定义 clock 时不支持 advance()');
        },
      }
    : {
        now: () => currentTime,
        set(ms) {
          currentTime = ms;
          return currentTime;
        },
        advance(ms) {
          currentTime += ms;
          return currentTime;
        },
      };

  const nextId = idGenerator ?? (() => {
    seq += 1;
    return `${idPrefix}-${seq}`;
  });

  let currentInstanceId = instanceId;
  let currentStore = openCaseStore({
    dbPath: resolvedDbPath,
    runsDir: resolvedRunsDir,
    instanceId: currentInstanceId,
    clock: () => clockApi.now(),
    idGenerator: nextId,
  });

  if (autoRecover) {
    currentStore.recover({ instanceId: currentInstanceId });
  }

  const beforeCloseHooks = [];
  let closed = false;
  if (t && typeof t.after === 'function') {
    t.after(async () => {
      let firstError = null;
      for (let i = beforeCloseHooks.length - 1; i >= 0; i -= 1) {
        try {
          await beforeCloseHooks[i]();
        } catch (err) {
          // 记录首个拆卸异常但不中断后续句柄关闭与临时目录清理
          if (!firstError) firstError = err;
        }
      }
      if (!closed) {
        closed = true;
        try {
          currentStore.close();
        } catch (err) {
          if (!firstError) firstError = err;
        }
      }
      if (ownsRootDir) {
        await removeDirWithRetry(baseDir);
      }
      if (firstError) {
        throw firstError;
      }
    });
  }

  function registerBeforeClose(fn) {
    if (typeof fn === 'function') {
      beforeCloseHooks.push(fn);
    }
  }

  function reopen({ instanceId: nextInstanceId = currentInstanceId, recover: shouldRecover = false } = {}) {
    if (!closed) {
      closed = true;
      currentStore.close();
    }
    currentInstanceId = nextInstanceId;
    currentStore = openCaseStore({
      dbPath: resolvedDbPath,
      runsDir: resolvedRunsDir,
      instanceId: currentInstanceId,
      clock: () => clockApi.now(),
      idGenerator: nextId,
    });
    closed = false;
    if (shouldRecover) {
      const recovered = currentStore.recover({ instanceId: currentInstanceId });
      currentInstanceId = recovered.instanceId;
      return { store: currentStore, recovered };
    }
    return { store: currentStore, recovered: null };
  }

  function recover({ instanceId: nextInstanceId = currentInstanceId } = {}) {
    const recovered = currentStore.recover({ instanceId: nextInstanceId });
    currentInstanceId = recovered.instanceId;
    return recovered;
  }

  function reopenAndRecover({ instanceId: nextInstanceId = currentInstanceId } = {}) {
    return reopen({ instanceId: nextInstanceId, recover: true });
  }

  function close() {
    if (!closed) {
      closed = true;
      currentStore.close();
    }
  }

  return {
    rootDir: baseDir,
    dbPath: resolvedDbPath,
    runsDir: resolvedRunsDir,
    clock: clockApi,
    get instanceId() {
      return currentInstanceId;
    },
    get store() {
      return currentStore;
    },
    reopen,
    recover,
    reopenAndRecover,
    registerBeforeClose,
    close,
  };
}
