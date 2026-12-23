// CaseEngine 集成测试底座：组合 StoreHarness + DriverRegistry + Signals，提供 assertIdle() 与省略 next 的 resume。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createCaseEngine } from '../../../src/sidecar/case-engine.mjs';
import { createRunSignalEmitter } from '../../../src/sidecar/signals.mjs';
import { makeCaseResumeInput } from '../builders.mjs';
import { CASE_CONTEXT_BUILDER } from '../case-protocol.mjs';
import { createFakeDriverRegistry } from '../fakes/driver.mjs';
import { createStoreHarness } from './store.mjs';

export function createEngineHarness(
  t,
  {
    drivers = undefined,
    driverRegistry: providedRegistry = undefined,
    storeHarness: providedStoreHarness = undefined,
    worktreeManager = null,
    contextBuilder = CASE_CONTEXT_BUILDER,
    workersState = null,
    peerServerConfig = null,
    peerAskTimeoutMs = 90_000,
    defaultDeadlineMs = 1_800_000,
    instanceId = 'inst-test-1',
    initialTime = 1_700_000_000_000,
    withSignals = true,
    dataDir = undefined,
    autoRecover = true,
  } = {},
) {
  const storeHarness = providedStoreHarness ?? createStoreHarness(t, {
    instanceId,
    initialTime,
    autoRecover,
  });
  const rootDir = storeHarness.rootDir;
  const resolvedDataDir = dataDir ?? path.join(rootDir, 'data');
  const signalsDir = path.join(resolvedDataDir, 'signals');
  fs.mkdirSync(resolvedDataDir, { recursive: true });
  if (withSignals) {
    fs.mkdirSync(signalsDir, { recursive: true });
  }

  const signals = withSignals
    ? createRunSignalEmitter({
        signalsDir,
        clock: () => storeHarness.clock.now(),
      })
    : null;

  const driverRegistry = providedRegistry ?? createFakeDriverRegistry({ drivers });
  const engine = createCaseEngine({
    store: storeHarness.store,
    driverRegistry,
    worktreeManager,
    contextBuilder,
    signals,
    runsDir: storeHarness.runsDir,
    dataDir: resolvedDataDir,
    instanceId: storeHarness.instanceId,
    workersState,
    peerServerConfig,
    clock: () => storeHarness.clock.now(),
    defaultDeadlineMs,
    peerAskTimeoutMs,
  });

  // 经 storeHarness.registerBeforeClose 保证严格顺序：disposeAll → signals.flush → store.close → 清理临时目录
  const closeEngine = async () => {
    await engine.disposeAll({ timeoutMs: 2_000 });
    if (signals && typeof signals.flush === 'function') {
      await signals.flush(2_000);
    }
  };
  if (typeof storeHarness.registerBeforeClose === 'function') {
    storeHarness.registerBeforeClose(closeEngine);
  } else if (t && typeof t.after === 'function') {
    t.after(closeEngine);
  }

  async function assertIdle({ timeoutMs = 5_000, allowUnresolvedStopping = false } = {}) {
    const idle = await engine.waitForIdle({ timeoutMs });
    assert.equal(idle, true, `CaseEngine 未在 ${timeoutMs}ms 内静稳（仍有在途工作）`);
    const counts = engine.getRuntimeCounts();
    assert.equal(counts.deadlineByRunId, 0, `CaseEngine 静稳后 deadlineByRunId 存在残留：${counts.deadlineByRunId}`);
    assert.equal(counts.childRunsByParent, 0, `CaseEngine 静稳后 childRunsByParent 存在残留：${counts.childRunsByParent}`);
    if (!allowUnresolvedStopping) {
      assert.equal(counts.stoppingRunIds, 0, `CaseEngine 静稳后 stoppingRunIds 存在残留：${counts.stoppingRunIds}`);
    }
    return true;
  }

  function startCase(opts) {
    return engine.startCase(opts);
  }

  function controlCase(opts) {
    return engine.controlCase(opts);
  }

  /**
   * 语义化 resume 辅助：省略 next 时保持 undefined，绝不硬填 'continue'。
   */
  function resume({ actor = null, precomputedIntent = null, ...resumeFields } = {}) {
    const input = makeCaseResumeInput(resumeFields);
    return engine.controlCase({
      actor,
      input,
      ...(precomputedIntent !== null ? { precomputedIntent } : {}),
    });
  }

  return {
    rootDir,
    dataDir: resolvedDataDir,
    signalsDir,
    signals,
    storeHarness,
    store: storeHarness.store,
    clock: storeHarness.clock,
    driverRegistry,
    engine,
    assertIdle,
    startCase,
    controlCase,
    resume,
  };
}
