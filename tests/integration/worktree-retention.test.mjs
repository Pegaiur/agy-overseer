// v4 轻量 worktree-retention 观察器集成测试：基于 workspaces 表（owner_case_id / writer_run_id）统计 N=8 容量、open_scene 重验与 doctor 脱敏闭环。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDriverRegistry } from '../../src/adapters/driver-registry.mjs';
import { createWorktreeManager } from '../../src/adapters/worktrees.mjs';
import { runDoctor } from '../../src/ctl/doctor.mjs';
import { readHealth } from '../../src/ctl/sidecar-client.mjs';
import { IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION, parseInput } from '../../src/shared/contract.mjs';
import { computeCheckoutKey, computeRepoKey } from '../../src/shared/workspace.mjs';
import {
  DEFAULT_WORKTREE_CAPACITY,
  buildHealthWorktreeRetention,
  computeBucketMetrics,
  createEmptyOtherCounts,
  createEmptyProtectedBy,
} from '../../src/shared/worktree-retention.mjs';
import { createCaseEngine } from '../../src/sidecar/case-engine.mjs';
import { startIpc } from '../../src/sidecar/ipc.mjs';
import { createProjectRegistry, createWorkspaceEngine } from '../../src/sidecar/projects.mjs';
import { createSceneOpener } from '../../src/sidecar/scene.mjs';
import { createService } from '../../src/sidecar/service.mjs';
import { createWorktreeRetentionObserver } from '../../src/sidecar/worktree-retention.mjs';
import { openStore } from '../../src/store/index.mjs';

const ACTOR_ROOT = {
  subject: 'app-root:conv-ret-v4',
  conversationId: 'conv-ret-v4',
  projectIds: ['proj-a', 'proj-b'],
};

function initGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  const run = (args) => {
    const r = spawnSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) {
      throw new Error(`git ${args.join(' ')} failed: ${r.stderr || r.stdout}`);
    }
    return r.stdout.trim();
  };
  run(['init']);
  run(['config', 'user.email', 'test@example.com']);
  run(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
  run(['add', 'a.txt']);
  run(['commit', '-m', 'init']);
  const head = run(['rev-parse', 'HEAD']);
  const commonDir = path.normalize(run(['rev-parse', '--path-format=absolute', '--git-common-dir']));
  return { head, commonDir };
}

function rawGet(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

function makeJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async text() {
      return JSON.stringify(body);
    },
    async json() {
      return body;
    },
  };
}

function makeWorkspaceFixture(prefix) {
  const tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const repoA = path.join(tmpDir, 'repo-a');
  const repoB = path.join(tmpDir, 'repo-b');
  const gitA = initGitRepo(repoA);
  const gitB = initGitRepo(repoB);
  const runsDir = path.join(tmpDir, 'runs');
  const wtBaseDir = path.join(tmpDir, 'worktrees');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(wtBaseDir, { recursive: true });

  const dbPath = path.join(tmpDir, 'overseer-v4.sqlite');
  const store = openStore({ dbPath, runsDir });
  store.recover({ instanceId: 'inst-ret-v4' });
  const projects = createProjectRegistry({
    initialProjects: {
      'proj-a': { projectId: 'proj-a', root: repoA },
      'proj-b': { projectId: 'proj-b', root: repoB },
    },
  });
  const wsEngine = createWorkspaceEngine({ store, legacyRegistry: projects });

  return {
    tmpDir,
    repoA,
    repoB,
    gitA,
    gitB,
    runsDir,
    wtBaseDir,
    dbPath,
    store,
    projects,
    wsEngine,
    makeWs(root, commonDir, overrides = {}) {
      return {
        cwd: root,
        cwdRel: '',
        checkoutRoot: root,
        checkoutKey: computeCheckoutKey(root, { isGit: true }),
        repoKey: computeRepoKey(commonDir),
        gitState: 'git',
        ...overrides,
      };
    },
    cleanup() {
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

function createWorktreeCase({ store, reqId, projectId, repoRoot, wtDir, repoKey, baseCommit, instanceId = 'inst-ret-v4', closeCase = false }) {
  const created = store.startCase({
    actor: ACTOR_ROOT,
    kind: 'dispatch',
    input: parseInput('dispatch', {
      requestId: reqId,
      projectId,
      purpose: 'implement',
      profile: 'worker',
      isolation: 'worktree',
      prompt: reqId,
    }),
    project: { projectId, root: repoRoot },
    workspace: {
      checkoutRoot: wtDir,
      checkoutKey: computeCheckoutKey(wtDir, { isGit: true }),
      repoKey,
      kind: 'worktree',
      baseCommit,
      gitState: 'git',
    },
    instanceId,
  });
  const runId = created.receipt.runId;
  const caseId = created.receipt.caseId;
  store.applyRunEvent({
    runId,
    instanceId,
    event: {
      type: 'bound',
      binding: { worktree: wtDir, baselineCommit: baseCommit },
    },
  });
  if (closeCase) {
    store.settleRun({ runId, instanceId, status: 'completed', reason: 'completed' });
    const c = store.getCase(caseId);
    if (c && c.state !== 'closed') {
      store.controlCase({
        actor: ACTOR_ROOT,
        input: { action: 'close', requestId: `${reqId}-close`, caseId, expectedRevision: c.revision },
      });
    }
  }
  return { runId, caseId };
}

test('1. 真实 Git + SQLite v4：worktree 创建绑定、零 DB 写入观察、常规存在性与 revalidateRun 即时更新', async () => {
  const fx = makeWorkspaceFixture('ovsr-ret-v4-1-');
  const wtMgr = createWorktreeManager({ baseTempDir: fx.wtBaseDir });
  const observer = createWorktreeRetentionObserver({ store: fx.store, capacity: DEFAULT_WORKTREE_CAPACITY });
  try {
    const prepared = await wtMgr.prepareWorktree({
      projectRoot: fx.repoA,
      cwd: fx.repoA,
      cwdRel: '',
      plannedBaselineCommit: fx.gitA.head,
      runId: 'run-wt-v4-1',
    });
    const { runId } = createWorktreeCase({
      store: fx.store,
      reqId: 'req-wt-1',
      projectId: 'proj-a',
      repoRoot: fx.repoA,
      wtDir: prepared.worktreePath,
      repoKey: computeRepoKey(fx.gitA.commonDir),
      baseCommit: prepared.baseline.commitRef,
      closeCase: false,
    });
    fx.store.settleRun({ runId, instanceId: 'inst-ret-v4', status: 'completed', reason: 'completed' });

    const dbBefore = fs.statSync(fx.dbPath).mtimeMs;
    const health = await observer.runScan();
    assert.equal(health.coverage, 'complete');
    assert.equal(health.buckets, 1);
    assert.equal(health.present, 1);
    assert.equal(health.cohort, 0);
    assert.equal(health.protected, 1);
    assert.equal(health.fullBuckets, 0);
    assert.equal(observer.observeWorktree({ runId: null, workspaceId: fx.store.getRun(runId).workspaceId }).worktreeState, 'available');
    assert.equal(fs.statSync(fx.dbPath).mtimeMs, dbBefore, '观察器扫描不得写入 SQLite');

    // 目录被删除后，revalidateRun 即时更新为 missing，不再伪报 available
    fs.rmSync(prepared.worktreePath, { recursive: true, force: true });
    const reval = await observer.revalidateRun(runId);
    assert.equal(reval.applies, true);
    assert.equal(reval.worktreeState, 'missing');
    assert.equal(observer.observeWorktree({ runId }).worktreeState, 'missing');

    // 后续重扫计入 other.missingOnly，桶内 present 归零
    const healthAfter = await observer.runScan();
    assert.equal(healthAfter.present, 0);
    assert.equal(healthAfter.other.missingOnly, 1);
  } finally {
    observer.dispose();
    fx.cleanup();
  }
});

test('2. N=8 容量统计与 workspaces[] 透传：满桶统计 accurate、drain 零 BUSY', async () => {
  const fx = makeWorkspaceFixture('ovsr-ret-v4-2-');
  const observer = createWorktreeRetentionObserver({ store: fx.store, capacity: DEFAULT_WORKTREE_CAPACITY });
  const driverRegistry = createDriverRegistry({
    defaultsOptions: {
      codexGpt: { start: () => ({ done: Promise.resolve({ status: 'completed' }), async dispose() {} }) },
      agyAcp: { start: () => ({ done: Promise.resolve({ status: 'completed' }), async stop() {}, async dispose() {} }) },
    },
  });
  const caseEngine = createCaseEngine({
    store: fx.store,
    driverRegistry,
    runsDir: fx.runsDir,
    instanceId: 'inst-ret-v4',
  });
  const service = createService({
    store: fx.store,
    caseEngine,
    driverRegistry,
    projects: fx.projects,
    workspaceEngine: fx.wsEngine,
    worktreeRetention: observer,
    instanceId: 'inst-ret-v4',
    runsDir: fx.runsDir,
    openScene: createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }),
  });

  try {
    const repoKeyA = computeRepoKey(fx.gitA.commonDir);
    const repoKeyB = computeRepoKey(fx.gitB.commonDir);
    const liveIds = [];
    for (let i = 0; i < 8; i += 1) {
      const wtDir = path.join(fx.wtBaseDir, `wt-a-${i}`);
      fs.mkdirSync(wtDir, { recursive: true });
      const created = createWorktreeCase({
        store: fx.store,
        reqId: `req-cap-a-${i}`,
        projectId: 'proj-a',
        repoRoot: fx.repoA,
        wtDir,
        repoKey: repoKeyA,
        baseCommit: fx.gitA.head,
        closeCase: i < 7,
      });
      if (i === 7) liveIds.push(created);
    }

    const wtB = path.join(fx.wtBaseDir, 'wt-b-0');
    fs.mkdirSync(wtB, { recursive: true });
    createWorktreeCase({
      store: fx.store,
      reqId: 'req-cap-b-0',
      projectId: 'proj-b',
      repoRoot: fx.repoB,
      wtDir: wtB,
      repoKey: repoKeyB,
      baseCommit: fx.gitB.head,
      closeCase: true,
    });

    const health = await observer.runScan();
    assert.equal(health.coverage, 'complete');
    assert.equal(health.buckets, 2);
    assert.equal(health.fullBuckets, 1);
    assert.equal(health.present, 9);
    assert.equal(health.cohort, 8);
    assert.equal(health.protected, 1);
    assert.equal(health.protectedBy.active, 1);

    // query(projects, includeActivity) 同时返回 projects[] 与 workspaces[] 及各仓 worktreeBuffer
    const projRes = await service.call({
      actor: ACTOR_ROOT,
      op: 'query',
      input: { view: 'projects', includeActivity: true },
    });
    assert.equal(projRes.ok, true);
    assert.ok(Array.isArray(projRes.data.workspaces));
    const projA = projRes.data.projects.find((p) => p.projectId === 'proj-a');
    const projB = projRes.data.projects.find((p) => p.projectId === 'proj-b');
    assert.deepEqual(projA.worktreeBuffer, { state: 'full', capacity: 8, present: 8 });
    assert.deepEqual(projB.worktreeBuffer, { state: 'room', capacity: 8, present: 1 });

    // 结束活跃 Run 后验证 drain 不被后台观察器阻塞
    for (const live of liveIds) {
      fx.store.settleRun({ runId: live.runId, instanceId: 'inst-ret-v4', status: 'completed', reason: 'completed' });
    }
    const drained = await service.drain({ ifInstanceId: 'inst-ret-v4' });
    assert.equal(drained.draining, true);
  } finally {
    await service.disposeAll({ timeoutMs: 1000 });
    observer.dispose();
    fx.cleanup();
  }
});

test('3. open_scene 现场重验：缺失 worktree 不回退至 projectRoot，launchFolder 失败仍返回可读路径', async () => {
  const fx = makeWorkspaceFixture('ovsr-ret-v4-scene-');
  const observer = createWorktreeRetentionObserver({ store: fx.store, capacity: DEFAULT_WORKTREE_CAPACITY });
  const launchedFolders = [];
  let launchOk = true;
  const driverRegistry = createDriverRegistry({
    defaultsOptions: {
      codexGpt: { start: () => ({ done: Promise.resolve({ status: 'completed' }), async dispose() {} }) },
      agyAcp: { start: () => ({ done: Promise.resolve({ status: 'completed' }), async stop() {}, async dispose() {} }) },
    },
  });
  const caseEngine = createCaseEngine({
    store: fx.store,
    driverRegistry,
    runsDir: fx.runsDir,
    instanceId: 'inst-ret-v4',
  });
  const service = createService({
    store: fx.store,
    caseEngine,
    driverRegistry,
    projects: fx.projects,
    workspaceEngine: fx.wsEngine,
    worktreeRetention: observer,
    instanceId: 'inst-ret-v4',
    runsDir: fx.runsDir,
    openScene: createSceneOpener({
      launchUri: async () => true,
      launchFolder: async (folder) => {
        launchedFolders.push(folder);
        return launchOk;
      },
    }),
  });

  try {
    const wtDir = path.join(fx.wtBaseDir, 'wt-scene-1');
    fs.mkdirSync(wtDir, { recursive: true });
    const { runId } = createWorktreeCase({
      store: fx.store,
      reqId: 'req-scene-1',
      projectId: 'proj-a',
      repoRoot: fx.repoA,
      wtDir,
      repoKey: computeRepoKey(fx.gitA.commonDir),
      baseCommit: fx.gitA.head,
      closeCase: false,
    });
    fx.store.settleRun({ runId, instanceId: 'inst-ret-v4', status: 'completed', reason: 'completed' });
    await observer.runScan();

    // 存在时打开 worktree 目录
    const openOk = await service.call({ actor: ACTOR_ROOT, op: 'open_scene', input: { runId } });
    assert.equal(openOk.ok, true);
    assert.equal(openOk.data.scene.opened, true);
    assert.equal(launchedFolders.length, 1);

    // launchFolder 失败时仍返回 opened: false 与可复制 path
    launchOk = false;
    const openFail = await service.call({ actor: ACTOR_ROOT, op: 'open_scene', input: { runId } });
    assert.equal(openFail.ok, true);
    assert.equal(openFail.data.scene.opened, false);
    assert.equal(typeof openFail.data.scene.copyId, 'string');
    assert.equal(typeof openFail.data.scene.fallback, 'string');

    // 删除目录后绝不回退打开 repoA
    const callsBefore = launchedFolders.length;
    fs.rmSync(wtDir, { recursive: true, force: true });
    const openMissing = await service.call({ actor: ACTOR_ROOT, op: 'open_scene', input: { runId } });
    assert.equal(openMissing.ok, true);
    assert.equal(openMissing.data.scene.opened, false);
    assert.equal(launchedFolders.length, callsBefore, '缺失 worktree 不得回退打开主仓库');
  } finally {
    await service.disposeAll({ timeoutMs: 1000 });
    observer.dispose();
    fx.cleanup();
  }
});

test('4. /v1/health → sidecar-client.readHealth → doctor.runDoctor 脱敏诊断全闭环（v4）', async () => {
  const tmpHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-ret-doc-v4-')));
  const dataDir = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer');
  fs.mkdirSync(dataDir, { recursive: true });

  const sampleComplete = buildHealthWorktreeRetention({
    coverage: 'complete',
    capacity: 8,
    buckets: [computeBucketMetrics({ cohort: 2, protectedBy: createEmptyProtectedBy() })],
    other: createEmptyOtherCounts(),
  });

  const ipc = await startIpc({
    dataDir,
    instanceId: 'inst-doc-v4',
    service: {
      getWorktreeRetentionHealth: () => sampleComplete,
      call: async () => ({ ok: true, data: {} }),
      drain: async () => ({ draining: true }),
    },
  });

  try {
    const desc = JSON.parse(fs.readFileSync(ipc.descriptorPath, 'utf8'));
    assert.equal(desc.ipcMajor, IPC_MAJOR);
    assert.equal((await rawGet(ipc.port, '/v1/health', { 'X-Overseer-Instance-Id': 'inst-doc-v4' })).status, 200);
    assert.equal((await rawGet(ipc.port, '/v1/health', { 'X-Overseer-Instance-Id': 'wrong' })).status, 409);

    const hOk = await readHealth(desc);
    assert.equal(hOk.ok, true);
    assert.equal(hOk.health.ipcMajor, IPC_MAJOR);
    assert.equal(hOk.health.worktreeRetentionStatus, 'valid');
    assert.deepEqual(hOk.health.worktreeRetention, sampleComplete);
    const serialized = JSON.stringify(hOk.health);
    assert.equal(serialized.includes(tmpHome), false);

    const runDocWithBody = (body) =>
      runDoctor({
        userHome: tmpHome,
        executorCheck: () => true,
        fetchImpl: async () => makeJsonResponse(200, body),
      });

    const baseHealth = {
      ok: true,
      ipcMajor: IPC_MAJOR,
      features: [...IPC_FEATURES],
      version: OVERSEER_VERSION,
      instanceId: 'inst-doc-v4',
      port: desc.port,
      ready: true,
      draining: false,
      activeRuns: 0,
      activeCases: 0,
      waitingCases: 0,
      workersStatus: 'ok',
      workersRevision: 0,
      workerWarnings: [],
    };

    const docOk = await runDocWithBody({ ...baseHealth, worktreeRetention: sampleComplete });
    assert.equal(docOk.checks.find((c) => c.id === 'worktree_retention').status, 'ok');
    assert.ok(docOk.checks.find((c) => c.id === 'worktree_retention').note.includes('仅盘点，不自动清理'));

    const docOld = await runDocWithBody(baseHealth);
    assert.equal(docOld.checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_UNSUPPORTED');

    const docNotScan = await runDocWithBody({
      ...baseHealth,
      worktreeRetention: buildHealthWorktreeRetention({ coverage: 'not_scanned' }),
    });
    assert.equal(docNotScan.checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_NOT_SCANNED');

    const fullExact = buildHealthWorktreeRetention({
      coverage: 'complete',
      capacity: 8,
      buckets: [computeBucketMetrics({ cohort: 0, protectedBy: { ...createEmptyProtectedBy(), active: 8 } })],
      other: createEmptyOtherCounts(),
    });
    const docFull = await runDocWithBody({ ...baseHealth, worktreeRetention: fullExact });
    assert.equal(docFull.checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_FULL');

    const docInvalid = await runDocWithBody({
      ...baseHealth,
      worktreeRetention: { ...sampleComplete, fullBuckets: 0, overflowBuckets: 1 },
    });
    assert.equal(docInvalid.checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_INVALID');

    const docNoGit = await runDocWithBody({
      ...baseHealth,
      worktreeRetention: buildHealthWorktreeRetention({ coverage: 'unavailable', reason: 'git_unavailable' }),
    });
    assert.equal(docNoGit.checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_GIT_UNAVAILABLE');
  } finally {
    await ipc.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('5. workspaces 表保留视图：owner_case_id / writer_run_id 保护位准确、handle_lost 仍保留未释放占位', () => {
  const fx = makeWorkspaceFixture('ovsr-ret-v4-ev-');
  try {
    const wtDir = path.join(fx.wtBaseDir, 'wt-lost-1');
    fs.mkdirSync(wtDir, { recursive: true });
    const { runId, caseId } = createWorktreeCase({
      store: fx.store,
      reqId: 'req-lost-1',
      projectId: 'proj-a',
      repoRoot: fx.repoA,
      wtDir,
      repoKey: computeRepoKey(fx.gitA.commonDir),
      baseCommit: fx.gitA.head,
      closeCase: false,
    });

    // 模拟崩溃 recover()：旧实例在途 Run 落 unknown / handle_lost，writer_run_id 与 owner_case_id 保持占用
    fx.store.recover({ instanceId: 'inst-ret-v4-after-crash' });
    const runAfter = fx.store.getRun(runId);
    assert.equal(runAfter.status, 'unknown');
    assert.equal(runAfter.reason, 'handle_lost');

    const page = fx.store.listWorkspacesForRetention({ limit: 10 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].ownerCaseId, caseId);
    assert.equal(page.items[0].writerRunId, runId);
    assert.equal(page.items[0].writerRunStatus, 'unknown');
  } finally {
    fx.cleanup();
  }
});
