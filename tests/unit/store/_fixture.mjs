// tests/unit/store/_fixture.mjs — Store 单元测试统一底座（复用 tests/support/harness/store.mjs）。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStoreHarness } from '../../support/harness/store.mjs';

export function createStoreFixture(
  t,
  {
    instanceId = 'inst-1',
    initialTime = 1_700_000_000_000,
    clockStepMs = 10,
    idPrefix = 'id',
    autoRecover = false,
    prefix = 'ovsr-store-unit-',
  } = {},
) {
  let now = initialTime;
  const harness = createStoreHarness(t, {
    instanceId,
    idPrefix,
    autoRecover,
    prefix,
    clock: () => {
      now += clockStepMs;
      return now;
    },
  });
  const projRoot = path.join(harness.rootDir, 'repo');
  fs.mkdirSync(projRoot, { recursive: true });

  function openAuxDb() {
    const auxDb = new DatabaseSync(harness.dbPath);
    harness.registerBeforeClose(() => {
      try {
        auxDb.close();
      } catch {}
    });
    return auxDb;
  }

  return {
    rootDir: harness.rootDir,
    tmpDir: harness.rootDir,
    projRoot,
    dbPath: harness.dbPath,
    runsDir: harness.runsDir,
    get instanceId() {
      return harness.instanceId;
    },
    get store() {
      return harness.store;
    },
    reopen: harness.reopen,
    recover: harness.recover,
    reopenAndRecover: harness.reopenAndRecover,
    registerBeforeClose: harness.registerBeforeClose,
    close: harness.close,
    openAuxDb,
  };
}
