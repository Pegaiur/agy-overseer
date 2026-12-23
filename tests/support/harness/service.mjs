// 统一 Sidecar Service 集成测试底座：
// 组合 EngineHarness + Fake Git WorkspaceEngine + createProjectRegistry + createWorkersStateView + createService，
// 默认经 createFakeDriver / createFakeDriverRegistry 构造驱动，普通业务 Fake 严禁手写静态 capabilities。
import fs from 'node:fs';
import path from 'node:path';
import { createProjectRegistry } from '../../../src/sidecar/projects.mjs';
import { createSceneOpener } from '../../../src/sidecar/scene.mjs';
import { createService } from '../../../src/sidecar/service.mjs';
import { createWorkersStateView } from '../../../src/sidecar/workers.mjs';
import { createFakeDriver } from '../fakes/driver.mjs';
import { makeFakeGitWorkspaceEngine } from '../fakes/git.mjs';
import { createEngineHarness } from './engine.mjs';
import { createStoreHarness } from './store.mjs';

export { makeFakeGitWorkspaceEngine };

function buildDriversFromAdapters(adapters) {
  return Object.entries(adapters).map(([id, impl]) => {
    if (impl && (impl.rawStart || impl.syncStart)) {
      const driver = {
        id,
        probe: impl.probe || (async () => ({ id, available: true, reason: null, warnings: [] })),
        start: impl.rawStart || impl.syncStart,
      };
      if (typeof impl.reconcileRun === 'function') {
        driver.reconcileRun = impl.reconcileRun;
      }
      return driver;
    }
    return createFakeDriver({
      id,
      probe: impl?.probe,
      onStart: impl?.onStart,
      onStop: impl?.onStop,
      onDispose: impl?.onDispose,
      omitStop: impl?.omitStop,
      reconcileRun: impl?.reconcileRun,
      available: impl?.available,
      reason: impl?.reason,
      warnings: impl?.warnings,
    });
  });
}

/**
 * 创建统一 Sidecar Service 测试环境，并在 t.after() 内按 LIFO 严格有序清理：
 * beforeDispose 钩子 → engine.disposeAll → signals.flush → store.close → 清理临时目录。
 */
export function createServiceHarness(
  t,
  {
    rootDir = undefined,
    instanceId = 'inst-svc-1',
    initialTime = 1_700_000_000_000,
    clock = undefined,
    autoRecover = true,
    prefix = 'ovsr-svc-',
    withSignals = false,
    projectDirs = {},
    initialProjects = null,
    projects: providedProjects = null,
    drivers = undefined,
    adapters = undefined,
    driverRegistry: providedRegistry = undefined,
    worktreeManager = null,
    contextBuilder = undefined,
    workersState = null,
    fakeGitRepoRoot = null,
    workspaceEngine: providedWorkspaceEngine = null,
    openScene: providedOpenScene = null,
    serviceOpts = {},
    engineOpts = {},
  } = {},
) {
  const storeHarness = createStoreHarness(t, {
    rootDir,
    instanceId,
    initialTime,
    clock,
    autoRecover,
    prefix,
  });
  const baseDir = storeHarness.rootDir;
  const projRoot = path.join(baseDir, 'proj-1');
  const dirs = {};

  const resolvedInitialProjects = typeof initialProjects === 'function'
    ? initialProjects(baseDir)
    : initialProjects;
  const resolvedRepoRoot = typeof fakeGitRepoRoot === 'function'
    ? fakeGitRepoRoot(baseDir)
    : fakeGitRepoRoot;

  if (!resolvedInitialProjects && !providedProjects && Object.keys(projectDirs).length === 0) {
    fs.mkdirSync(projRoot, { recursive: true });
  }
  for (const [key, rel] of Object.entries(projectDirs)) {
    const full = path.join(baseDir, rel);
    fs.mkdirSync(full, { recursive: true });
    dirs[key] = full;
  }

  const projects = providedProjects ?? createProjectRegistry({
    initialProjects: resolvedInitialProjects ?? { 'proj-1': { projectId: 'proj-1', root: projRoot } },
  });

  const resolvedDrivers = drivers !== undefined
    ? drivers
    : (adapters !== undefined ? buildDriversFromAdapters(adapters) : undefined);

  let serviceRef = null;
  const liveWorkersView = createWorkersStateView(
    () => (serviceRef ? serviceRef.getWorkersState() : workersState),
  );

  const engineHarness = createEngineHarness(t, {
    storeHarness,
    drivers: resolvedDrivers,
    driverRegistry: providedRegistry,
    worktreeManager,
    contextBuilder,
    workersState: liveWorkersView,
    withSignals,
    dataDir: engineOpts.dataDir ?? serviceOpts.dataDir ?? undefined,
    ...engineOpts,
  });

  const workspaceEngine = providedWorkspaceEngine ?? makeFakeGitWorkspaceEngine({
    store: storeHarness.store,
    projects,
    repoRoot: resolvedRepoRoot,
    clock: () => storeHarness.clock.now(),
  });

  const launchedFolders = [];
  const launchedUris = [];
  const openScene = providedOpenScene ?? createSceneOpener({
    launchUri: async (uri) => {
      launchedUris.push(uri);
      return true;
    },
    launchFolder: async (folder) => {
      launchedFolders.push(folder);
      return true;
    },
  });

  const service = createService({
    store: storeHarness.store,
    caseEngine: engineHarness.engine,
    driverRegistry: engineHarness.driverRegistry,
    projects,
    workspaceEngine,
    openScene,
    instanceId: storeHarness.instanceId,
    workersState,
    clock: () => storeHarness.clock.now(),
    ...serviceOpts,
  });
  serviceRef = service;

  /**
   * 注册必须在 engine.disposeAll 之前运行的清理钩子（例如释放挂起的 Fake Driver 句柄）。
   */
  function registerBeforeDispose(fn) {
    storeHarness.registerBeforeClose(fn);
  }

  return {
    rootDir: baseDir,
    dataDir: engineHarness.dataDir,
    signalsDir: engineHarness.signalsDir,
    signals: engineHarness.signals,
    runsDir: storeHarness.runsDir,
    dbPath: storeHarness.dbPath,
    projRoot,
    dirs,
    storeHarness,
    store: storeHarness.store,
    clock: storeHarness.clock,
    projects,
    driverRegistry: engineHarness.driverRegistry,
    caseEngine: engineHarness.engine,
    engine: engineHarness.engine,
    workspaceEngine,
    service,
    launchedFolders,
    launchedUris,
    assertIdle: engineHarness.assertIdle,
    registerBeforeDispose,
    startCase: engineHarness.startCase,
    controlCase: engineHarness.controlCase,
    resume: engineHarness.resume,
    call: (args) => service.call(args),
    drain: (args) => service.drain(args),
  };
}
