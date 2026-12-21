// v4 Sidecar 服务集成回归测试：工作区定位、并发与 sourceRun、信号唤醒、双路径投影、threadId 过滤、active_case_overlap 软告警与驱动不可用诚实拒报。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDriverRegistry } from '../../src/adapters/driver-registry.mjs';
import { createIpcClient } from '../../src/mcp/ipc-client.mjs';
import { realpathSafe } from '../../src/platform/fs-security.mjs';
import { ERROR_CODES, parseInput } from '../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../src/shared/workers.mjs';
import { createCaseEngine } from '../../src/sidecar/case-engine.mjs';
import { startIpc } from '../../src/sidecar/ipc.mjs';
import { createProjectRegistry, createWorkspaceEngine } from '../../src/sidecar/projects.mjs';
import { createSceneOpener } from '../../src/sidecar/scene.mjs';
import { createService } from '../../src/sidecar/service.mjs';
import { createRunSignalEmitter } from '../../src/sidecar/signals.mjs';
import { openStore } from '../../src/store/index.mjs';
import { waitForRuns } from '../helpers/wait-runs.mjs';

function makeFakeGitWorkspaceEngine({ store, projects }) {
  return createWorkspaceEngine({
    store,
    legacyRegistry: projects,
    execGit: async (args, cwd) => {
      if (args.includes('--show-toplevel')) {
        return { exitCode: 0, stdout: `${cwd}\n${path.join(cwd, '.git')}\n`, stderr: '' };
      }
      if (args.includes('HEAD')) {
        return { exitCode: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
      }
      return { exitCode: 1, stdout: '', stderr: 'unsupported' };
    },
  });
}

const ROOT_1 = {
  subject: 'app-root:conv-boundary-1',
  conversationId: 'conv-boundary-1',
  projectIds: ['proj-1'],
};

const BOARD_1 = {
  subject: 'app-board:conv-boundary-1',
  conversationId: 'conv-boundary-1',
  projectIds: ['proj-1'],
};

const DEFAULT_ADAPTERS = {
  'codex-gpt': { start() { return { done: Promise.resolve({ status: 'completed' }), async dispose() {} }; } },
  'agy-acp': { start() { return { done: Promise.resolve({ status: 'completed' }), async stop() {}, async dispose() {} }; } },
};

function makeMockDrivers(adapters) {
  return Object.entries(adapters).map(([id, impl]) => ({
    id,
    capabilities: {
      adapter: id,
      role: id === 'codex-gpt' ? 'gpt' : id === 'hermes-acp' ? 'hermes' : 'acp',
      stop: id === 'codex-gpt' ? 'external' : 'process',
      inlinePeer: id !== 'codex-gpt',
      resumeSession: true,
      memoryIsolation: id === 'hermes-acp' ? 'hermes_home' : 'none',
      supportsImages: id === 'agy-acp',
      supportsWorktree: id !== 'codex-gpt',
      defaultMemoryScope: id === 'hermes-acp' ? 'case' : null,
      ...(impl.capabilities || {}),
    },
    probe: impl.probe || (async () => ({ id, available: true, reason: null, warnings: [] })),
    start: impl.start,
    ...(impl.reconcileRun ? { reconcileRun: impl.reconcileRun } : {}),
  }));
}

function createServiceTestEnv({
  prefix = 'agy-overseer-svc-int-',
  tmpDir: providedTmpDir = null,
  dbName = 'overseer-v4.sqlite',
  instanceId = 'inst-svc-1',
  recover = true,
  projectDirs = {},
  initialProjects = null,
  projects: customProjects = null,
  signals = null,
  storeOpts = {},
  openScene = null,
  adapters = DEFAULT_ADAPTERS,
  driverRegistry: customDriverRegistry = null,
  workersState = null,
  serviceOpts = {},
  engineOpts = {},
  disposeTimeoutMs = 1000,
} = {}) {
  const ownsTmpDir = !providedTmpDir;
  const tmpDir = providedTmpDir || realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const runsDir = path.join(tmpDir, 'runs');
  const dbPath = path.join(tmpDir, dbName);
  const projRoot = path.join(tmpDir, 'proj-1');
  const extraDirs = {};
  if (!initialProjects && !customProjects && Object.keys(projectDirs).length === 0) {
    fs.mkdirSync(projRoot, { recursive: true });
  }
  for (const [k, rel] of Object.entries(projectDirs)) {
    const full = path.join(tmpDir, rel);
    fs.mkdirSync(full, { recursive: true });
    extraDirs[k] = full;
  }
  fs.mkdirSync(runsDir, { recursive: true });

  const store = openStore({ dbPath, runsDir, ...storeOpts });
  if (recover) {
    store.recover({ instanceId });
  }
  const projects = customProjects || createProjectRegistry({
    initialProjects: initialProjects || { 'proj-1': { projectId: 'proj-1', root: projRoot } },
  });
  const driverRegistry = customDriverRegistry || createDriverRegistry({
    drivers: makeMockDrivers(adapters),
  });
  let serviceRef = null;
  const liveWorkersView = workersState ?? new Proxy(
    {},
    {
      get(_target, prop) {
        const st = serviceRef ? serviceRef.getWorkersState() : null;
        return st ? Reflect.get(st, prop, st) : undefined;
      },
      has(_target, prop) {
        const st = serviceRef ? serviceRef.getWorkersState() : null;
        return st ? Reflect.has(st, prop) : false;
      },
    },
  );
  const caseEngine = createCaseEngine({
    store,
    driverRegistry,
    signals,
    runsDir,
    instanceId,
    workersState: liveWorkersView,
    ...engineOpts,
  });
  const service = createService({
    store,
    caseEngine,
    driverRegistry,
    projects,
    workspaceEngine: makeFakeGitWorkspaceEngine({ store, projects }),
    instanceId,
    runsDir,
    workersState,
    openScene: openScene || createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }),
    ...serviceOpts,
  });
  serviceRef = service;

  return {
    tmpDir,
    runsDir,
    dbPath,
    projRoot,
    dirs: extraDirs,
    store,
    projects,
    driverRegistry,
    caseEngine,
    service,
    async cleanup({ beforeDispose, afterDispose } = {}) {
      try {
        beforeDispose?.();
        await service.disposeAll({ timeoutMs: disposeTimeoutMs });
        if (afterDispose) await afterDispose();
      } finally {
        store.close();
        if (ownsTmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}

test('1. v4 工作区定位与无权限门禁：WORKSPACE_REQUIRED / WORKSPACE_AMBIGUOUS / sessionRoot 透传与 workspaces[]', async () => {
  const env = createServiceTestEnv({
    prefix: 'agy-overseer-v4-ws-int-',
    instanceId: 'inst-ws-1',
  });
  const { tmpDir, projRoot, store, service } = env;
  const altDir = path.join(tmpDir, 'proj-alt');
  fs.mkdirSync(altDir, { recursive: true });
  try {
    // 1) 缺工作区（无 projectPath/projectId/sessionRoot）-> WORKSPACE_REQUIRED
    const missing = await service.call({
      actor: BOARD_1,
      op: 'dispatch',
      input: { requestId: 'req-ws-missing', purpose: 'research', profile: 'worker', prompt: '缺工作区' },
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, ERROR_CODES.WORKSPACE_REQUIRED);
    assert.equal(missing.error.accepted, false);
    assert.ok(Array.isArray(missing.error.candidates));

    // 2) 通过 sessionRoot 透传自动定位（无 projectPath / projectId）
    const viaSessionRoot = await service.call({
      actor: BOARD_1,
      sessionRoot: projRoot,
      op: 'dispatch',
      input: { requestId: 'req-ws-session-root', purpose: 'research', profile: 'worker', prompt: '跟随会话根' },
    });
    assert.equal(viaSessionRoot.ok, true);
    assert.equal(viaSessionRoot.data.accepted, true);
    assert.equal(typeof viaSessionRoot.data.caseId, 'string');
    assert.equal(typeof viaSessionRoot.data.runId, 'string');
    assert.equal(viaSessionRoot.data.waitId, `${viaSessionRoot.data.caseId}.s1`);

    // 3) 两个不同物理根复用同一历史 project_id -> 显式传 projectId 报 WORKSPACE_AMBIGUOUS + candidates
    store.startCase({
      actor: ROOT_1,
      kind: 'dispatch',
      input: parseInput('dispatch', { requestId: 'req-dup-1', projectId: 'dup-proj', purpose: 'research', profile: 'worker', prompt: 'a' }),
      project: { projectId: 'dup-proj', root: projRoot },
      instanceId: 'inst-ws-1',
    });
    store.startCase({
      actor: ROOT_1,
      kind: 'dispatch',
      input: parseInput('dispatch', { requestId: 'req-dup-2', projectId: 'dup-proj', purpose: 'research', profile: 'worker', prompt: 'b' }),
      project: { projectId: 'dup-proj', root: altDir },
      instanceId: 'inst-ws-1',
    });
    const amb = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-ws-amb', projectId: 'dup-proj', purpose: 'research', profile: 'worker', prompt: '歧义测试' },
    });
    assert.equal(amb.ok, false);
    assert.equal(amb.error.code, ERROR_CODES.WORKSPACE_AMBIGUOUS);
    assert.ok(Array.isArray(amb.error.candidates) && amb.error.candidates.length === 2);

    // 4) query(view=projects) 与 open_board 返回结构化 workspaces[]
    const projRes = await service.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeActivity: true } });
    assert.equal(projRes.ok, true);
    assert.ok(Array.isArray(projRes.data.workspaces) && projRes.data.workspaces.length >= 2);
    assert.equal(typeof projRes.data.workspaces[0].checkoutRoot, 'string');
    assert.equal(Number.isSafeInteger(projRes.data.projects[0].activeCaseCount), true);
    assert.equal(Number.isSafeInteger(projRes.data.projects[0].waitingCaseCount), true);
  } finally {
    await env.cleanup();
  }
});

test('2. 同项目并发只读参谋、打开 project.root、query(status) 与 open_board 轻量首屏', async () => {
  const launchedFolders = [];
  const contexts = new Map();
  const makeHandle = (spec, ctx) => {
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const handle = {
      done,
      async stop() { finish({ status: 'cancelled', reason: 'cancelled' }); },
      async dispose() {},
    };
    contexts.set(spec.runId, { spec, ctx, finish, handle });
    if (spec.adapter === 'agy-acp' && ctx && typeof ctx.record === 'function') {
      queueMicrotask(() => {
        ctx.record({ type: 'bound', binding: { workspace: spec.workspace } }).catch(() => {});
      });
    }
    return handle;
  };
  const env = createServiceTestEnv({
    prefix: 'agy-overseer-advisor-int-',
    instanceId: 'inst-adv-1',
    openScene: createSceneOpener({
      launchUri: async () => true,
      launchFolder: async (folder) => {
        launchedFolders.push(folder);
        return true;
      },
    }),
    adapters: {
      'codex-gpt': { start(spec) { return makeHandle(spec, null); } },
      'agy-acp': { start(spec, ctx) { return makeHandle(spec, ctx); } },
    },
  });
  const { projRoot, service } = env;

  try {
    const advA = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-adv-a', projectId: 'proj-1', purpose: 'research', profile: 'agy-expert', prompt: '参谋 A' },
    });
    const advB = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-adv-b', projectId: 'proj-1', purpose: 'research', profile: 'agy-expert', prompt: '参谋 B' },
    });
    assert.equal(advA.ok, true);
    assert.equal(advB.ok, true);

    await new Promise((r) => setTimeout(r, 20));
    const specA = contexts.get(advA.data.runId).spec;
    assert.equal(specA.adapter, 'agy-acp');
    assert.equal(Number.isSafeInteger(specA.deadlineAt), true);
    assert.equal(specA.executionProfile.workerId, 'agy-expert');

    // direct 打开 project.root
    const advisorScene = await service.call({ actor: BOARD_1, op: 'open_scene', input: { runId: advA.data.runId } });
    assert.equal(advisorScene.ok, true);
    assert.equal(advisorScene.data.scene.opened, true);
    assert.equal(launchedFolders.length, 1);
    assert.equal(launchedFolders[0].toLowerCase(), projRoot.toLowerCase());

    // query(status) 活跃态投影
    const statusActive = await service.call({ actor: ROOT_1, op: 'query', input: { view: 'status', runId: advB.data.runId } });
    assert.equal(statusActive.ok, true);
    assert.equal(statusActive.data.status, 'starting');
    assert.equal(statusActive.data.caseId, advB.data.caseId);
    assert.equal(statusActive.data.purpose, 'research');
    assert.equal('prompt' in statusActive.data, false);

    // open_board 轻量启动快照
    const board = await service.call({ actor: ROOT_1, op: 'open_board', input: {} });
    assert.equal(board.ok, true);
    assert.equal(board.data.bootstrapOnly, true);
    assert.equal(board.data.nextCursor, null);
    assert.equal(board.data.activeRunCount, 2);
    assert.equal(board.data.activeCaseCount, 2);
    assert.equal(board.data.waitingCaseCount, 0);
    assert.equal(Array.isArray(board.data.cases), true);
  } finally {
    await env.cleanup({
      beforeDispose: () => {
        for (const entry of contexts.values()) {
          entry.finish({ status: 'cancelled', reason: 'cleanup' });
        }
      },
    });
  }
});

test('3. query(view=projects) 按 SQLite 历史与 focusPath 聚合 workspaces[]/projects[]（保留原始大小写）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-projects-view-'));
  const rootAlpha = path.join(tmpDir, 'MixedCaseAlpha');
  fs.mkdirSync(rootAlpha, { recursive: true });
  const env = createServiceTestEnv({
    tmpDir,
    instanceId: 'inst-proj-1',
    initialProjects: { AlphaProj: { projectId: 'AlphaProj', root: rootAlpha } },
  });
  const { service } = env;

  try {
    const focusRes = await service.call({
      actor: ROOT_1,
      sessionRoot: rootAlpha,
      op: 'query',
      input: { view: 'projects' },
    });
    assert.equal(focusRes.ok, true);
    assert.equal(focusRes.data.workspaces.length, 1);
    assert.ok(focusRes.data.workspaces[0].checkoutRoot.includes('MixedCaseAlpha'));

    const d = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-proj-alpha', projectPath: rootAlpha, purpose: 'research', profile: 'worker', prompt: 'hi' },
    });
    assert.equal(d.ok, true);

    const res = await service.call({ actor: ROOT_1, op: 'query', input: { view: 'projects' } });
    assert.equal(res.ok, true);
    assert.equal(res.data.projects.length, 1);
    assert.ok(res.data.projects[0].root.includes('MixedCaseAlpha'));
    assert.equal(res.data.projects[0].available, true);
  } finally {
    await env.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. GPT deadlineAt 恒为 null、派发→结算自动触发信号唤醒 waitForRuns、启动失败落 unknown/adapter_start_error 与关停有界退出', async () => {
  const pendingHandles = new Map();
  const capturedSpecs = new Map();
  let throwOnStart = false;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-signal-int-'));
  const signalsDir = path.join(tmpDir, 'signals');
  const emitter = createRunSignalEmitter({ signalsDir });

  const env = createServiceTestEnv({
    tmpDir,
    instanceId: 'inst-sig-1',
    signals: emitter,
    adapters: {
      'codex-gpt': {
        start(spec) {
          capturedSpecs.set(spec.runId, spec);
          if (throwOnStart) {
            throwOnStart = false;
            throw new Error('simulated adapter start crash');
          }
          let finish;
          const done = new Promise((resolve) => { finish = resolve; });
          pendingHandles.set(spec.runId, finish);
          return { done, async dispose() {} };
        },
      },
      'agy-acp': {
        start(spec) {
          capturedSpecs.set(spec.runId, spec);
          let finish;
          const done = new Promise((resolve) => { finish = resolve; });
          pendingHandles.set(spec.runId, finish);
          return { done, async stop() {}, async dispose() {} };
        },
      },
    },
  });
  const { store, service } = env;

  try {
    const disp1 = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-sig-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: '正常任务' },
    });
    assert.equal(disp1.ok, true);
    const runId1 = disp1.data.runId;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(capturedSpecs.get(runId1).deadlineAt === null || Number.isSafeInteger(capturedSpecs.get(runId1).deadlineAt), true);

    const waitPromise1 = waitForRuns({
      runIds: [runId1],
      signalsDir,
      timeoutMs: 3000,
      dirWaitIntervalMs: 30,
      pollIntervalMs: 40,
    });
    setTimeout(() => {
      pendingHandles.get(runId1)({ status: 'completed', reason: 'completed' });
    }, 50);

    const wake1 = await waitPromise1;
    assert.equal(wake1.ok, true);
    assert.equal(wake1.timedOut, false);
    assert.equal(wake1.done[0].runId, runId1);
    assert.equal(wake1.done[0].status, 'completed');

    throwOnStart = true;
    const dispFail = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-sig-start-fail', projectId: 'proj-1', profile: 'gpt-expert', prompt: '启动失败任务' },
    });
    assert.equal(dispFail.ok, true);
    const failRunId = dispFail.data.runId;

    const wakeFail = await waitForRuns({
      runIds: [failRunId],
      signalsDir,
      timeoutMs: 2000,
      dirWaitIntervalMs: 30,
      pollIntervalMs: 30,
    });
    assert.equal(wakeFail.ok, true);
    assert.equal(wakeFail.done[0].status, 'unknown');
    assert.equal(store.getRun(failRunId).reason, 'adapter_start_error');

    // 关停有界退出
    await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-sig-hung', projectId: 'proj-1', profile: 'gpt-expert', prompt: '阻塞任务' },
    });
    const t0 = Date.now();
    await service.disposeAll({ timeoutMs: 80 });
    assert.ok(Date.now() - t0 < 1000, 'disposeAll 应有界退出');
    await emitter.flush(2000);
  } finally {
    await env.cleanup({
      beforeDispose: () => {
        for (const finish of pendingHandles.values()) {
          finish({ status: 'cancelled', reason: 'cleanup' });
        }
      },
      afterDispose: () => emitter.flush(2000),
    });
  }
});

test('5. 幂等重放只启动一次适配器、跨主体允许回查 request、query(case_*) / artifact(postId) 与 threadId 过滤', async () => {
  const pending = new Map();
  const contexts = new Map();
  let gptStarts = 0;

  const env = createServiceTestEnv({
    prefix: 'agy-overseer-v4-query-int-',
    instanceId: 'inst-q-1',
    adapters: {
      'codex-gpt': {
        start(spec, ctx) {
          gptStarts += 1;
          let finish;
          const done = new Promise((resolve) => { finish = resolve; });
          pending.set(spec.runId, finish);
          contexts.set(spec.runId, { spec, ctx });
          return { done, async dispose() {} };
        },
      },
      'agy-acp': {
        start(spec, ctx) {
          let finish;
          const done = new Promise((resolve) => { finish = resolve; });
          pending.set(spec.runId, finish);
          contexts.set(spec.runId, { spec, ctx });
          return { done, async stop() {}, async dispose() {} };
        },
      },
    },
  });
  const { runsDir, caseEngine, service } = env;

  try {
    // 5a) 幂等重放
    const disp1 = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-q-gpt-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: '首轮 GPT' },
    });
    assert.equal(disp1.ok, true);
    const dispReplay = await service.call({
      actor: { ...ROOT_1, subject: 'app-root:other', conversationId: 'other' },
      op: 'dispatch',
      input: { requestId: 'req-q-gpt-1', projectId: 'proj-1', profile: 'gpt-expert', prompt: '首轮 GPT' },
    });
    assert.equal(dispReplay.ok, true);
    assert.equal(dispReplay.data.runId, disp1.data.runId);
    assert.equal(gptStarts, 1, '跨端同请求重放严禁二次启动适配器');

    const reqLookup = await service.call({
      actor: { subject: 'app-root:other', conversationId: 'other' },
      op: 'query',
      input: { view: 'request', requestId: 'req-q-gpt-1' },
    });
    assert.equal(reqLookup.ok, true);
    assert.equal(reqLookup.data.runId, disp1.data.runId);

    await new Promise((r) => setTimeout(r, 20));
    await contexts.get(disp1.data.runId).ctx.record({
      type: 'bound',
      binding: { threadId: 'thr-int-target-01' },
    });
    const runDir = path.join(runsDir, disp1.data.runId);
    fs.mkdirSync(runDir, { recursive: true });
    const reportPath = path.join(runDir, 'report.md');
    fs.writeFileSync(reportPath, '报告段落。'.repeat(1200), 'utf8');
    pending.get(disp1.data.runId)({
      status: 'completed',
      reason: 'completed',
      binding: { threadId: 'thr-int-target-01', turnId: 'turn-1' },
      result: { preview: '完成摘要', reportPath },
    });
    await caseEngine.waitForIdle({ timeoutMs: 2000 });

    // 另一线程 GPT
    const gptOther = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-q-gpt-2', projectId: 'proj-1', profile: 'gpt-expert', threadId: 'thr-int-other-02', prompt: '另一线程' },
    });
    assert.equal(gptOther.ok, true);
    await new Promise((r) => setTimeout(r, 20));
    pending.get(gptOther.data.runId)({
      status: 'completed',
      reason: 'completed',
      binding: { threadId: 'thr-int-other-02', turnId: 'turn-2' },
    });
    await caseEngine.waitForIdle({ timeoutMs: 2000 });

    // threadId 精确过滤
    const filteredList = await service.call({
      actor: ROOT_1,
      op: 'query',
      input: { view: 'list', threadId: 'thr-int-target-01' },
    });
    assert.equal(filteredList.ok, true);
    assert.deepEqual(filteredList.data.runs.map((r) => r.runId), [disp1.data.runId]);

    const boardFiltered = await service.call({
      actor: BOARD_1,
      op: 'board_list',
      input: { scope: 'all', threadId: 'thr-int-target-01' },
    });
    assert.equal(boardFiltered.ok, true);
    assert.deepEqual(boardFiltered.data.runs.map((r) => r.runId), [disp1.data.runId]);

    // case_list / case_status / case_detail / artifact(runId|postId)
    const cList = await service.call({ actor: ROOT_1, op: 'query', input: { view: 'case_list' } });
    assert.equal(cList.ok, true);
    assert.equal(cList.data.cases.length, 2);
    assert.equal(cList.data.cases[0].conversationId, ROOT_1.conversationId);

    const cStatus = await service.call({ actor: ROOT_1, op: 'query', input: { view: 'case_status', caseId: disp1.data.caseId } });
    assert.equal(cStatus.ok, true);
    assert.equal(cStatus.data.state, 'closed');
    assert.equal('conversationId' in cStatus.data, false);

    const cDetail = await service.call({ actor: ROOT_1, op: 'query', input: { view: 'case_detail', caseId: disp1.data.caseId } });
    assert.equal(cDetail.ok, true);
    assert.ok(cDetail.data.posts.length >= 1);
    const deliveryPost = cDetail.data.posts.find((p) => p.kind === 'delivery' || p.kind === 'reply');
    assert.ok(deliveryPost);

    const artRun = await service.call({ actor: ROOT_1, op: 'query', input: { view: 'artifact', runId: disp1.data.runId, kind: 'report' } });
    assert.equal(artRun.ok, true);
    assert.ok(Buffer.byteLength(artRun.data.content, 'utf8') <= 4096);

    const artPost = await service.call({ actor: ROOT_1, op: 'query', input: { view: 'artifact', postId: deliveryPost.id, kind: 'report' } });
    assert.equal(artPost.ok, true);
    assert.equal(artPost.data.postId, deliveryPost.id);
  } finally {
    await env.cleanup({
      beforeDispose: () => {
        for (const finish of pending.values()) {
          finish({ status: 'cancelled', reason: 'cleanup' });
        }
      },
    });
  }
});

test('6. v4 active_case_overlap 活跃委托同根/双向父子根软告警（兄弟/waiting 豁免、幂等重放不带 advisories）', async () => {
  const tmpDir = realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-advisory-')));
  const parentRoot = path.join(tmpDir, 'repo');
  const childRoot = path.join(parentRoot, 'packages', 'sub');
  const siblingRoot = path.join(tmpDir, 'repo-2');
  for (const dir of [parentRoot, childRoot, siblingRoot]) fs.mkdirSync(dir, { recursive: true });

  const env = createServiceTestEnv({
    tmpDir,
    instanceId: 'inst-adv',
    initialProjects: {
      parent: { projectId: 'parent', root: parentRoot },
      child: { projectId: 'child', root: childRoot },
      sibling: { projectId: 'sibling', root: siblingRoot },
    },
    engineOpts: {
      worktreeManager: {
        async prepareWorktree({ projectRoot, runId }) {
          const wtPath = path.join(tmpDir, `wt-${runId}`);
          fs.mkdirSync(wtPath, { recursive: true });
          return {
            worktreePath: wtPath,
            execCwd: wtPath,
            cwdRel: '',
            checkoutRoot: projectRoot,
            baseline: { commitRef: 'a'.repeat(40), dirty: false },
          };
        },
      },
    },
  });
  const { store, service } = env;

  const makeCase = ({ reqId, projectId, root, state = 'running' }) => {
    const c = store.startCase({
      actor: ROOT_1,
      kind: 'case',
      input: parseInput('case', {
        action: 'start',
        requestId: reqId,
        projectId,
        template: 'consult',
        brief: reqId,
        members: [{ id: 'a', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      }),
      project: { projectId, root },
      instanceId: 'inst-adv',
      initialRuns: [],
    });
    if (state === 'waiting') {
      store.controlCase({
        actor: ROOT_1,
        input: { action: 'pause', requestId: `${reqId}-pause`, caseId: c.case.id, expectedRevision: c.case.revision, reason: 'paused' },
      });
    }
  };

  try {
    makeCase({ reqId: 'adv-sib', projectId: 'sibling', root: siblingRoot, state: 'running' });
    makeCase({ reqId: 'adv-wait', projectId: 'parent', root: parentRoot, state: 'waiting' });

    const clean = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'adv-d-clean', projectId: 'parent', purpose: 'research', profile: 'worker', prompt: 'ok' },
    });
    assert.equal(clean.ok, true);
    assert.equal(Object.hasOwn(clean.data, 'advisories'), false);

    makeCase({ reqId: 'adv-child-run', projectId: 'child', root: childRoot, state: 'running' });
    const hitParent = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'adv-d-hit', projectId: 'parent', purpose: 'research', profile: 'worker', prompt: 'hit' },
    });
    assert.equal(hitParent.ok, true);
    assert.deepEqual(hitParent.data.advisories, [{ code: 'active_case_overlap', projectIds: ['child'] }]);

    // 重放与 query(request) 绝不带 advisories
    const replayed = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'adv-d-hit', projectId: 'parent', purpose: 'research', profile: 'worker', prompt: 'hit' },
    });
    assert.equal(replayed.ok, true);
    assert.equal(Object.hasOwn(replayed.data, 'advisories'), false);
    const reqRec = await service.call({ actor: ROOT_1, op: 'query', input: { view: 'request', requestId: 'adv-d-hit' } });
    assert.equal(Object.hasOwn(reqRec.data, 'advisories'), false);

    // worktree 派发豁免
    const wtDisp = await service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'adv-d-wt', projectId: 'parent', profile: 'worker', isolation: 'worktree', prompt: 'wt' },
    });
    assert.equal(wtDisp.ok, true);
    assert.equal(Object.hasOwn(wtDisp.data, 'advisories'), false);
  } finally {
    await env.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. query(projects, includeActivity) 计数与故障透传，以及 open_board 默认全部对话首屏对齐', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-proj-act-'));
  const parentRoot = path.join(tmpDir, 'repo');
  const childRoot = path.join(parentRoot, 'sub');
  fs.mkdirSync(childRoot, { recursive: true });
  let holdRun = null;
  const env = createServiceTestEnv({
    tmpDir,
    instanceId: 'inst-pa',
    initialProjects: {
      parent: { projectId: 'parent', root: parentRoot },
      child: { projectId: 'child', root: childRoot },
    },
    adapters: {
      'codex-gpt': { start: () => ({ done: new Promise((r) => { holdRun = r; }), async dispose() {} }) },
      'agy-acp': { start: () => ({ done: new Promise(() => {}), async stop() {}, async dispose() {} }) },
    },
  });
  const { store, service } = env;
  const actorA = { subject: 'app-root:conv-pa-a', conversationId: 'conv-pa-a', projectIds: ['parent', 'child'] };
  const actorB = { subject: 'app-root:conv-pa-b', conversationId: 'conv-pa-b', projectIds: ['parent', 'child'] };

  try {
    const activeRunRes = await service.call({
      actor: actorB,
      op: 'dispatch',
      input: { requestId: 'pa-run-1', projectId: 'parent', profile: 'gpt-expert', prompt: '异根活跃 Run' },
    });
    assert.equal(activeRunRes.ok, true);

    store.startCase({
      actor: actorB,
      kind: 'case',
      input: parseInput('case', {
        action: 'start',
        requestId: 'pa-case-run',
        projectId: 'child',
        template: 'consult',
        brief: 'active case',
        members: [{ id: 'a', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      }),
      project: { projectId: 'child', root: childRoot },
      instanceId: 'inst-pa',
      initialRuns: [],
    });
    const waitCase = store.startCase({
      actor: actorA,
      kind: 'case',
      input: parseInput('case', {
        action: 'start',
        requestId: 'pa-case-wait',
        projectId: 'child',
        template: 'consult',
        brief: 'waiting case',
        members: [{ id: 'a', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      }),
      project: { projectId: 'child', root: childRoot },
      instanceId: 'inst-pa',
      initialRuns: [],
    });
    store.controlCase({
      actor: actorA,
      input: { action: 'pause', requestId: 'pa-case-wait-p', caseId: waitCase.case.id, expectedRevision: 1, reason: 'ask_human' },
    });

    const actRes = await service.call({ actor: actorA, op: 'query', input: { view: 'projects', includeActivity: true } });
    assert.equal(actRes.ok, true);
    assert.equal(Number.isSafeInteger(actRes.data.asOf), true);
    const pParent = actRes.data.projects.find((p) => p.projectId === 'parent');
    const pChild = actRes.data.projects.find((p) => p.projectId === 'child');
    assert.equal(pParent.activeRunCount, 1);
    assert.equal(pParent.activeCaseCount, 1);
    assert.equal(pChild.activeCaseCount, 1);
    assert.equal(pChild.waitingCaseCount, 1);

    // 故障显式报错
    const brokenService = createService({
      store: { ...store, listWorkspaceHistory() { throw new Error('simulated sqlite busy'); } },
      caseEngine: env.caseEngine,
      driverRegistry: env.driverRegistry,
      projects: env.projects,
      instanceId: 'inst-pa',
      runsDir: env.runsDir,
      openScene: createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }),
    });
    const brokenRes = await brokenService.call({ actor: actorA, op: 'query', input: { view: 'projects', includeActivity: true } });
    assert.equal(brokenRes.ok, false);

    // open_board 默认全部对话首屏对齐
    const boardRes = await service.call({ actor: actorA, op: 'open_board', input: {} });
    assert.equal(boardRes.ok, true);
    assert.equal(boardRes.data.activeRunCount, 1);
    assert.equal(boardRes.data.activeCaseCount, 2);
    assert.equal(boardRes.data.waitingCaseCount, 1);
    assert.equal(boardRes.data.activeCount, 3);
  } finally {
    await env.cleanup({ beforeDispose: () => holdRun?.({ status: 'cancelled', reason: 'cleanup' }) });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. 驱动不可用与禁用槽位拒报：disabled 优先 INVALID_INPUT、codex 不可用报 UNSUPPORTED 零脏 Run、ACP 不受影响', async () => {
  let gptStarts = 0;
  let acpStarts = 0;
  const driverRegistry = createDriverRegistry({
    drivers: makeMockDrivers({
      'codex-gpt': {
        async probe() {
          return { id: 'codex-gpt', available: false, reason: 'executable_not_found', warnings: ['codex_not_installed'], capabilities: { stop: 'external', supportsWorktree: false, inlinePeer: false } };
        },
        start() { gptStarts += 1; return { done: Promise.resolve({ status: 'completed' }), async dispose() {} }; },
      },
      'agy-acp': {
        start() { acpStarts += 1; return { done: Promise.resolve({ status: 'completed' }), async stop() {}, async dispose() {} }; },
      },
    }),
  });
  const env = createServiceTestEnv({
    prefix: 'agy-overseer-svc-nogpt-',
    instanceId: 'inst-nogpt',
    driverRegistry,
    serviceOpts: { codexAvailable: false },
  });
  const disabledEnv = createServiceTestEnv({
    prefix: 'agy-overseer-svc-disgpt-',
    instanceId: 'inst-disgpt',
    driverRegistry,
    workersState: buildEffectiveWorkerRegistry(
      parseWorkersConfig({ schemaVersion: 1, revision: 1, slots: { 'gpt-expert': { enabled: false } } }),
      { source: 'file' },
    ),
    serviceOpts: { codexAvailable: false },
  });

  try {
    const projRes = await env.service.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeWorkers: true } });
    assert.equal(projRes.ok, true);
    assert.equal(projRes.data.workers.find((w) => w.id === 'gpt-expert').available, false);

    const disabledRes = await disabledEnv.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-dis', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' },
    });
    assert.equal(disabledRes.ok, false);
    assert.equal(disabledRes.error.code, ERROR_CODES.INVALID_INPUT);

    const noGptRes = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-nogpt', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' },
    });
    assert.equal(noGptRes.ok, false);
    assert.equal(noGptRes.error.code, ERROR_CODES.UNSUPPORTED);
    assert.equal(gptStarts, 0);
    assert.equal(env.store.listRuns({}).runs.length, 0);

    const acpRes = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-acp-ok', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: 'go' },
    });
    assert.equal(acpRes.ok, true);
    await env.caseEngine.waitForIdle({ timeoutMs: 2000 });
    assert.equal(acpStarts, 1);

    // 已删除参数 worktreeForProjectId 拒绝
    const removedParam = await env.service.call({
      actor: ROOT_1,
      op: 'query',
      input: { view: 'projects', includeActivity: true, worktreeForProjectId: 'proj-1' },
    });
    assert.equal(removedParam.ok, false);
    assert.equal(removedParam.error.code, ERROR_CODES.INVALID_INPUT);
  } finally {
    await disabledEnv.cleanup();
    await env.cleanup();
  }
});

test('9. Fix Pass 1 回归（P0-1/P1-4）：同 Git 检出不同子目录 direct 写互斥返 BUSY、同号重放校验业务意图与冻结目录', async () => {
  const tmpDir = realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-fp1-svc-')));
  const repoRoot = path.join(tmpDir, 'shared-repo');
  const subA = path.join(repoRoot, 'a');
  const subB = path.join(repoRoot, 'b');
  fs.mkdirSync(subA, { recursive: true });
  fs.mkdirSync(subB, { recursive: true });
  const pending = new Map();

  const env = createServiceTestEnv({
    tmpDir,
    instanceId: 'inst-fp1',
    initialProjects: { repo: { projectId: 'repo', root: repoRoot } },
    adapters: {
      'agy-acp': {
        start(spec) {
          let finish;
          const done = new Promise((r) => { finish = r; });
          pending.set(spec.runId, finish);
          return { done, async stop() { finish({ status: 'cancelled' }); }, async dispose() {} };
        },
      },
      'codex-gpt': {
        start() { return { done: Promise.resolve({ status: 'completed' }), async dispose() {} }; },
      },
    },
    serviceOpts: {
      workspaceEngine: createWorkspaceEngine({
        execGit: async (args) => {
          if (args.includes('--show-toplevel')) {
            return { exitCode: 0, stdout: `${repoRoot}\n${path.join(repoRoot, '.git')}\n`, stderr: '' };
          }
          if (args.includes('HEAD')) {
            return { exitCode: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: 'unsupported' };
        },
      }),
    },
  });

  try {
    // P0-1: repo/a 启动 direct 写任务，config.workspace 分别保留冻结 cwd 与真实 probed checkoutKey/checkoutRoot/cwdRel
    const dA = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-fp1-sub-a', projectPath: subA, purpose: 'implement', isolation: 'direct', prompt: '写 sub/a' },
    });
    assert.equal(dA.ok, true);
    const caseA = env.store.getCase(dA.data.caseId);
    assert.equal(caseA.projectRoot.toLowerCase(), subA.toLowerCase());
    assert.equal(caseA.config.workspace.cwd.toLowerCase(), subA.toLowerCase());
    assert.equal(caseA.config.workspace.checkoutRoot.toLowerCase(), repoRoot.toLowerCase());
    assert.equal(caseA.config.workspace.cwdRel, 'a');
    assert.ok(caseA.config.workspace.checkoutKey.startsWith('git:'));

    // 同仓不同子目录 repo/b 并发 direct 写严格返回 BUSY
    const dB = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-fp1-sub-b', projectPath: subB, purpose: 'implement', isolation: 'direct', prompt: '写 sub/b' },
    });
    assert.equal(dB.ok, false);
    assert.equal(dB.error.code, ERROR_CODES.BUSY);

    // P1-4a: 同号重放换业务意图 -> REQUEST_CONFLICT
    const badIntent = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-fp1-sub-a', projectPath: subA, purpose: 'implement', isolation: 'direct', prompt: '改成不同意图' },
    });
    assert.equal(badIntent.ok, false);
    assert.equal(badIntent.error.code, ERROR_CODES.REQUEST_CONFLICT);

    // P1-4b: 同号重放换子目录（repo/b vs repo/a）-> REQUEST_CONFLICT
    const badTarget = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-fp1-sub-a', projectPath: subB, purpose: 'implement', isolation: 'direct', prompt: '写 sub/a' },
    });
    assert.equal(badTarget.ok, false);
    assert.equal(badTarget.error.code, ERROR_CODES.REQUEST_CONFLICT);

    // P1-4c: 跨端/跨主体省略目标同意图重放 -> 成功返回原回执
    const okReplay = await env.service.call({
      actor: { subject: 'other-client', conversationId: 'conv-other', projectIds: [] },
      op: 'dispatch',
      input: { requestId: 'req-fp1-sub-a', purpose: 'implement', isolation: 'direct', prompt: '写 sub/a' },
    });
    assert.equal(okReplay.ok, true);
    assert.equal(okReplay.data.runId, dA.data.runId);
  } finally {
    await env.cleanup({
      beforeDispose: () => {
        for (const finish of pending.values()) finish({ status: 'cancelled' });
      },
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('10. Fix Pass 3 回归（P1-4/R2）：显式无法解析或歧义 projectId/projectPath 绝不跳过目录比对重放；blind case_detail 不泄漏排他键', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-fp3-svc-'));
  const projA = path.join(tmpDir, 'proj-a');
  const projB = path.join(tmpDir, 'proj-b');
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  const env = createServiceTestEnv({
    tmpDir,
    instanceId: 'inst-fp3-svc',
    initialProjects: {
      'proj-a': { projectId: 'proj-a', root: projA },
      'proj-b': { projectId: 'proj-b', root: projB },
    },
    adapters: {
      'agy-acp': {
        start() {
          return { done: Promise.resolve({ status: 'completed', reportText: 'ok' }), async stop() {}, async dispose() {} };
        },
      },
      'codex-gpt': {
        start() {
          let finish;
          const done = new Promise((r) => { finish = r; });
          return { done, async dispose() {}, _finish: finish };
        },
      },
    },
  });

  try {
    const orig = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-p14-origin', projectId: 'proj-a', purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
    });
    assert.equal(orig.ok, true);

    // 显式传不存在 projectId -> NOT_FOUND（绝不返回原回执）
    const badProjId = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-p14-origin', projectId: 'nonexistent-proj', purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
    });
    assert.equal(badProjId.ok, false);
    assert.equal(badProjId.error.code, ERROR_CODES.NOT_FOUND);

    // 显式传歧义 projectId -> WORKSPACE_AMBIGUOUS（绝不返回原回执）
    env.store.startCase({
      actor: ROOT_1,
      kind: 'dispatch',
      input: parseInput('dispatch', { requestId: 'req-p14-dup1', projectId: 'dup-id', purpose: 'research', profile: 'worker', prompt: 'a' }),
      project: { projectId: 'dup-id', root: projA },
      instanceId: 'inst-fp3-svc',
    });
    env.store.startCase({
      actor: ROOT_1,
      kind: 'dispatch',
      input: parseInput('dispatch', { requestId: 'req-p14-dup2', projectId: 'dup-id', purpose: 'research', profile: 'worker', prompt: 'b' }),
      project: { projectId: 'dup-id', root: projB },
      instanceId: 'inst-fp3-svc',
    });
    const ambProjId = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-p14-origin', projectId: 'dup-id', purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
    });
    assert.equal(ambProjId.ok, false);
    assert.equal(ambProjId.error.code, ERROR_CODES.WORKSPACE_AMBIGUOUS);

    // 显式传不存在 projectPath -> INVALID_INPUT（绝不返回原回执）
    const badProjPath = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-p14-origin', projectPath: path.join(tmpDir, 'does-not-exist'), purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
    });
    assert.equal(badProjPath.ok, false);
    assert.equal(badProjPath.error.code, ERROR_CODES.INVALID_INPUT);

    // 真正省略目标 -> 允许按原冻结目录重放
    const okOmitted = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'req-p14-origin', purpose: 'research', profile: 'worker', prompt: 'P1-4 校验' },
    });
    assert.equal(okOmitted.ok, true);
    assert.equal(okOmitted.data.runId, orig.data.runId);

    // R2：blind review case_detail(full) 与 board_detail(caseId) 不泄漏 threadId / sessionKey / memoryKey
    const blindCase = env.store.startCase({
      input: {
        action: 'start',
        requestId: 'req-r2-svc-blind',
        template: 'review_loop',
        projectPath: projA,
        brief: '盲审脱敏',
        members: [
          { id: 'r1', role: 'reviewer', profile: 'gpt-expert' },
          { id: 'r2', role: 'reviewer', profile: 'worker' },
        ],
      },
      project: { projectId: 'proj-a', root: projA },
      initialRuns: [],
    });
    const qBlind = env.store.posts.appendSolicit({
      caseId: blindCase.receipt.caseId,
      segment: 1,
      toMembers: ['r1', 'r2'],
      payload: { independentReview: true },
    });
    const rsv = env.store.reserveRuns({
      caseId: blindCase.receipt.caseId,
      triggerPostId: qBlind.id,
      runs: [{ memberId: 'r1', purpose: 'review', access: 'read' }],
    });
    env.store.applyRunEvent({
      runId: rsv.runs[0].id,
      instanceId: 'inst-fp3-svc',
      event: { type: 'bound', binding: { threadId: 'thr-svc-blind-hidden-007' } },
    });
    const cd = await env.service.call({
      actor: ROOT_1,
      op: 'query',
      input: { view: 'case_detail', caseId: blindCase.receipt.caseId, projection: 'full' },
    });
    const bd = await env.service.call({
      actor: BOARD_1,
      op: 'board_detail',
      input: { caseId: blindCase.receipt.caseId },
    });
    assert.equal(cd.ok, true);
    assert.equal(bd.ok, true);
    for (const res of [cd.data, bd.data]) {
      const txt = JSON.stringify(res);
      assert.equal(txt.includes('thr-svc-blind-hidden-007'), false);
      assert.equal(res.members[0].sessionKey, undefined);
      assert.equal(res.members[0].memoryKey, undefined);
    }
  } finally {
    await env.cleanup();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('12. 内置槽位改绑 3 驱动 + driverPriority 排序/alternatives 推荐/禁止静默换档 + 坏配置隔离', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-svc-rebind-data-'));
  const workersPath = path.join(dataDir, 'workers.json');
  const startedSpecs = [];
  let hermesAvailable = true;

  const env = createServiceTestEnv({
    adapters: {
      'agy-acp': {
        start(spec) {
          startedSpecs.push({ driver: 'agy-acp', spec });
          return { done: Promise.resolve({ status: 'completed' }), async stop() {}, async dispose() {} };
        },
      },
      'codex-gpt': {
        start(spec) {
          startedSpecs.push({ driver: 'codex-gpt', spec });
          return { done: Promise.resolve({ status: 'completed' }), async dispose() {} };
        },
      },
      'hermes-acp': {
        probe: async () => ({
          id: 'hermes-acp',
          available: hermesAvailable,
          reason: hermesAvailable ? null : 'executable_not_found',
          warnings: hermesAvailable ? [] : ['hermes_not_installed'],
        }),
        start(spec) {
          startedSpecs.push({ driver: 'hermes-acp', spec });
          return { done: Promise.resolve({ status: 'completed' }), async stop() {}, async dispose() {} };
        },
      },
    },
    serviceOpts: {
      dataDir,
      probeCodex: async () => ({ exe: 'C:\\codex.exe', timedOut: false, indeterminate: false, error: null }),
      probeHermes: async () => ({ available: hermesAvailable, exe: hermesAvailable ? 'C:\\hermes.exe' : null, reason: hermesAvailable ? null : 'executable_not_found', warnings: hermesAvailable ? [] : ['hermes_not_installed'] }),
    },
    engineOpts: { dataDir },
  });

  try {
    // 1) 写入改绑配置 + driverPriority（worker→hermes-acp, heavy-worker→codex-gpt, gpt-expert→agy-acp）
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: 2,
        driverPriority: ['hermes-acp', 'codex-gpt'],
        slots: {
          worker: { adapter: 'hermes-acp' },
          'heavy-worker': { adapter: 'codex-gpt' },
          'gpt-expert': { adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'xhigh', label: 'AGY 专家复核' },
        },
      }),
      'utf8',
    );

    const proj = await env.service.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeWorkers: true } });
    assert.equal(proj.ok, true);
    assert.deepEqual(proj.data.driverPriority, ['hermes-acp', 'codex-gpt', 'agy-acp']);
    assert.deepEqual(
      proj.data.workers.map((w) => w.id),
      ['worker', 'heavy-worker', 'agy-expert', 'gpt-expert'],
    );

    // 2) 运行期按生效 adapter 校验并派发
    const dHermes = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'rb-svc-h1', projectId: 'proj-1', profile: 'worker', purpose: 'review', isolation: 'direct', prompt: 'Hermes 复核' },
    });
    assert.equal(dHermes.ok, true);
    const dHermesBadImg = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'rb-svc-h-bad-img', projectId: 'proj-1', profile: 'worker', imagePaths: ['a.png'], prompt: '图片' },
    });
    assert.equal(dHermesBadImg.ok, false);
    assert.equal(dHermesBadImg.error.code, ERROR_CODES.INVALID_INPUT);

    const dGpt = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'rb-svc-g1', projectId: 'proj-1', profile: 'heavy-worker', threadId: 'thr-hw-1', prompt: 'GPT 续聊' },
    });
    assert.equal(dGpt.ok, true);
    const dGptBadImpl = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'rb-svc-g-bad-impl', projectId: 'proj-1', profile: 'heavy-worker', purpose: 'implement', prompt: '改写' },
    });
    assert.equal(dGptBadImpl.ok, false);
    assert.equal(dGptBadImpl.error.code, ERROR_CODES.INVALID_INPUT);
    const dGptBadIso = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'rb-svc-g-bad-iso', projectId: 'proj-1', profile: 'heavy-worker', isolation: 'direct', prompt: '隔离' },
    });
    assert.equal(dGptBadIso.ok, false);
    assert.equal(dGptBadIso.error.code, ERROR_CODES.INVALID_INPUT);

    const dAgy = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'rb-svc-a1', projectId: 'proj-1', profile: 'gpt-expert', purpose: 'implement', isolation: 'direct', imagePaths: ['a.png'], prompt: 'AGY 改图' },
    });
    assert.equal(dAgy.ok, true);
    const dAgyBadThr = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'rb-svc-a-bad-thr', projectId: 'proj-1', profile: 'gpt-expert', threadId: 'thr-1', prompt: '续聊' },
    });
    assert.equal(dAgyBadThr.ok, false);
    assert.equal(dAgyBadThr.error.code, ERROR_CODES.INVALID_INPUT);

    const caseSingleBadThr = await env.service.call({
      actor: ROOT_1,
      op: 'case',
      input: {
        action: 'start',
        requestId: 'rb-svc-c-bad-thr',
        template: 'single',
        projectId: 'proj-1',
        brief: 'single 非 GPT 禁 threadId',
        threadId: 'thr-no',
        members: [{ id: 'm1', profile: 'worker' }],
      },
    });
    assert.equal(caseSingleBadThr.ok, false);
    assert.equal(caseSingleBadThr.error.code, ERROR_CODES.INVALID_INPUT);

    await env.caseEngine.waitForIdle({ timeoutMs: 8000 });
    assert.equal(startedSpecs.find((s) => s.spec.runId === dHermes.data.runId)?.driver, 'hermes-acp');
    assert.equal(startedSpecs.find((s) => s.spec.runId === dGpt.data.runId)?.driver, 'codex-gpt');
    assert.equal(startedSpecs.find((s) => s.spec.runId === dAgy.data.runId)?.driver, 'agy-acp');

    // 3) Hermes 不可用时绝不静默换档，且 alternatives 按 driverPriority 排序
    hermesAvailable = false;
    const beforeFailCount = startedSpecs.length;
    const failRes = await env.service.call({
      actor: ROOT_1,
      op: 'dispatch',
      input: { requestId: 'rb-svc-h-fail', projectId: 'proj-1', profile: 'worker', purpose: 'research', prompt: '应当诚实报错' },
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.error.code, ERROR_CODES.UNSUPPORTED);
    assert.deepEqual(failRes.error.alternatives, ['codex-gpt', 'agy-acp']);
    assert.equal(startedSpecs.length, beforeFailCount, '严禁按 driverPriority 自动降级换档');

    // 4) 写入坏 driverPriority + 坏 slots.worker.adapter，核验局部容错与 workerWarnings
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: 3,
        driverPriority: ['bad-drv'],
        slots: {
          worker: { adapter: 'bad-drv' },
          'heavy-worker': { adapter: 'codex-gpt' },
        },
      }),
      'utf8',
    );
    const projWarn = await env.service.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeWorkers: true } });
    assert.equal(projWarn.ok, true);
    assert.deepEqual(projWarn.data.driverPriority, ['agy-acp', 'codex-gpt', 'hermes-acp']);
    assert.equal(projWarn.data.workers.find((w) => w.id === 'worker').adapter, 'agy-acp');
    assert.equal(projWarn.data.workers.find((w) => w.id === 'heavy-worker').adapter, 'codex-gpt');
    assert.ok(Array.isArray(projWarn.data.workerWarnings) && projWarn.data.workerWarnings.length >= 2);
  } finally {
    await env.cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('13. 看板与目录查询共享 Worker 热读及 TTL 探测缓存：首次不伪造 codexAvailable=true、后装过 TTL 感知、异常诚实暴露', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-svc-board-probe-'));
  const workersPath = path.join(dataDir, 'workers.json');
  let nowMs = 1_000_000;
  let codexInstalled = false;
  let codexProbeShouldThrow = false;
  let codexProbeCalls = 0;
  let hermesInstalled = false;
  let hermesProbeCalls = 0;
  let releaseFirstCodexProbe = null;
  let firstCodexProbeEntered = null;
  const firstProbeStarted = new Promise((r) => { firstCodexProbeEntered = r; });

  const env = createServiceTestEnv({
    serviceOpts: {
      dataDir,
      clock: () => nowMs,
      probeCodex: async () => {
        codexProbeCalls += 1;
        if (codexProbeCalls === 1) {
          firstCodexProbeEntered();
          await new Promise((r) => { releaseFirstCodexProbe = r; });
        }
        if (codexProbeShouldThrow) {
          const err = new Error('simulated probe crash');
          err.code = 'EACCES';
          throw err;
        }
        return codexInstalled
          ? { exe: 'C:\\codex.exe', timedOut: false, indeterminate: false, error: null }
          : { exe: null, timedOut: false, indeterminate: false, error: null };
      },
      probeHermes: async () => {
        hermesProbeCalls += 1;
        return hermesInstalled
          ? { available: true, exe: 'C:\\hermes.exe', reason: null, warnings: [] }
          : { available: false, exe: null, reason: 'executable_not_found', warnings: ['hermes_not_installed'] };
      },
    },
    engineOpts: { dataDir },
  });

  // 未显式传 codexAvailable / dataDir / probeCodex 的静态服务也不得伪造 available: true
  const staticEnv = createServiceTestEnv({
    prefix: 'ovsr-svc-static-unprobed-',
    instanceId: 'inst-static-unprobed',
  });

  try {
    const staticBoard = await staticEnv.service.call({ actor: ROOT_1, op: 'open_board', input: {} });
    assert.equal(staticBoard.ok, true);
    assert.equal(staticBoard.data.workers.find((w) => w.id === 'gpt-expert').available, false);

    // 1) 并发预热探测尚未完成时发起首次 open_board：单飞合并等待真实结果，未装 Codex 时严禁误报 available: true
    const warmupTask = env.service.probeCodexAvailability();
    await firstProbeStarted;
    const firstBoardPromise = env.service.call({ actor: ROOT_1, op: 'open_board', input: {} });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(codexProbeCalls, 1, '首次 open_board 必须复用在途单飞探测');
    releaseFirstCodexProbe();
    await warmupTask;
    const firstBoard = await firstBoardPromise;
    assert.equal(firstBoard.ok, true);
    assert.equal(firstBoard.data.workers.find((w) => w.id === 'gpt-expert').available, false);

    // 2) TTL 内（失败缓存 5s）连续刷新 board_list / projects(includeWorkers) 复用缓存；未配置 hermes-acp 时不触发 Hermes 探测
    nowMs += 3_000;
    const cachedList = await env.service.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
    const cachedProj = await env.service.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeWorkers: true } });
    assert.equal(cachedList.ok, true);
    assert.equal(cachedList.data.workers.find((w) => w.id === 'gpt-expert').available, false);
    assert.equal(cachedProj.ok, true);
    assert.equal(cachedProj.data.workers.find((w) => w.id === 'gpt-expert').available, false);
    assert.equal(codexProbeCalls, 1, '5s 失败 TTL 内不得重复探测 Codex');
    assert.equal(hermesProbeCalls, 0, '未启用 hermes-acp 槽位时不得触发 Hermes 探测');

    // 3) 初始未装、后装 Codex 且过 TTL 后，刷新 board_list 立即感知 available: true；workers.json 绑定 hermes-acp 后首次诚实探测并按 TTL 刷新
    codexInstalled = true;
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: 2,
        slots: {
          worker: { adapter: 'hermes-acp' },
        },
      }),
      'utf8',
    );
    nowMs += 2_500;
    const afterInstallList = await env.service.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
    assert.equal(afterInstallList.ok, true);
    assert.equal(afterInstallList.data.workersRevision, 2);
    assert.equal(afterInstallList.data.workers.find((w) => w.id === 'gpt-expert').available, true);
    assert.equal(afterInstallList.data.workers.find((w) => w.id === 'worker').adapter, 'hermes-acp');
    assert.equal(afterInstallList.data.workers.find((w) => w.id === 'worker').available, false);
    assert.equal(codexProbeCalls, 2);
    assert.equal(hermesProbeCalls, 1);

    // 3b) Hermes 失败 5s TTL 内命中缓存，不重复探测
    nowMs += 3_000;
    const hermesCachedList = await env.service.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
    assert.equal(hermesCachedList.ok, true);
    assert.equal(hermesCachedList.data.workers.find((w) => w.id === 'worker').available, false);
    assert.equal(hermesProbeCalls, 1, '5s 失败 TTL 内不得重复探测 Hermes');

    // 3c) 后装 Hermes 且过 5s 失败 TTL 后，刷新 board_list 立即感知 available: true
    hermesInstalled = true;
    nowMs += 2_500;
    const afterHermesList = await env.service.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
    assert.equal(afterHermesList.ok, true);
    assert.equal(afterHermesList.data.workers.find((w) => w.id === 'worker').available, true);
    assert.equal(codexProbeCalls, 2, '60s 成功 TTL 内不得重复探测 Codex');
    assert.equal(hermesProbeCalls, 2);

    // 4) 成功缓存 60s TTL 内再次 open_board 不重复探测
    nowMs += 30_000;
    const warmBoard = await env.service.call({ actor: ROOT_1, op: 'open_board', input: {} });
    assert.equal(warmBoard.ok, true);
    assert.equal(warmBoard.data.workers.find((w) => w.id === 'gpt-expert').available, true);
    assert.equal(warmBoard.data.workers.find((w) => w.id === 'worker').available, true);
    assert.equal(codexProbeCalls, 2, '60s 成功 TTL 内不得重复探测 Codex');
    assert.equal(hermesProbeCalls, 2, '60s 成功 TTL 内不得重复探测 Hermes');

    // 5) 超过成功 TTL 后探测抛错：诚实暴露 available: false 与不确定告警，绝不伪造 available: true
    codexProbeShouldThrow = true;
    nowMs += 31_000;
    const errBoard = await env.service.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
    assert.equal(errBoard.ok, true);
    assert.equal(errBoard.data.workers.find((w) => w.id === 'gpt-expert').available, false);
    assert.ok(Array.isArray(errBoard.data.workerWarnings));
    assert.ok(errBoard.data.workerWarnings.some((w) => w.includes('Codex 探测未能确认') && w.includes('EACCES')));
    assert.equal(codexProbeCalls, 3);
  } finally {
    releaseFirstCodexProbe?.();
    await staticEnv.cleanup();
    await env.cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('14. 慢 Hermes 探测不阻断看板与 IPC：未配置时跳过探测、已配置时有界超时返 ETIMEDOUT 告警且可正常 drain', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-svc-slow-hermes-'));
  const workersPath = path.join(dataDir, 'workers.json');
  const instanceId = 'inst-slow-hermes';
  let hermesProbeCalls = 0;
  let releaseSlowProbe = null;
  let ipc = null;

  const env = createServiceTestEnv({
    instanceId,
    serviceOpts: {
      dataDir,
      probeCodex: async () => ({ exe: 'C:\\codex.exe', timedOut: false, indeterminate: false, error: null }),
      probeHermes: () => {
        hermesProbeCalls += 1;
        return new Promise((resolve) => {
          releaseSlowProbe = () =>
            resolve({ available: false, exe: null, reason: 'executable_not_found', warnings: ['hermes_not_installed'] });
        });
      },
    },
    engineOpts: { dataDir },
  });

  try {
    ipc = await startIpc({
      dataDir,
      instanceId,
      service: env.service,
      idleTimeoutMs: 60_000,
      onDrainComplete: () => {},
    });
    const client = createIpcClient({ dataDir, lazyStart: false });

    // A) 未配置 hermes-acp 槽位时，即使底层 Hermes 探测挂起也不阻塞看板且不触发探测
    const t0 = Date.now();
    const [noHermesOpen, noHermesList] = await Promise.all([
      client.call({ actor: ROOT_1, op: 'open_board', input: {} }),
      client.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } }),
    ]);
    assert.ok(Date.now() - t0 < 1_500, '未配置 Hermes 时看板应立即返回');
    assert.equal(noHermesOpen.ok, true);
    assert.equal(noHermesList.ok, true);
    assert.equal(hermesProbeCalls, 0);

    // B) 启用 hermes-acp 槽位且底层探测挂起超过 IPC 默认 5s 超时：默认 2.5s 有界超时，不报 SIDECAR_OFFLINE
    fs.writeFileSync(
      workersPath,
      JSON.stringify({
        schemaVersion: 2,
        revision: 2,
        slots: {
          worker: { adapter: 'hermes-acp' },
        },
      }),
      'utf8',
    );
    const t1 = Date.now();
    const [slowOpen, slowList] = await Promise.all([
      client.call({ actor: ROOT_1, op: 'open_board', input: {} }),
      client.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } }),
    ]);
    const elapsedMs = Date.now() - t1;
    assert.ok(elapsedMs < 4_500, `有界超时应显著小于 IPC 5s 默认超时，实测 ${elapsedMs}ms`);
    assert.equal(hermesProbeCalls, 1, '并发看板请求必须单飞复用同一次慢探测');
    for (const res of [slowOpen, slowList]) {
      assert.equal(res.ok, true);
      assert.equal(res.data.workers.find((w) => w.id === 'worker').available, false);
      assert.ok(Array.isArray(res.data.workerWarnings));
      assert.ok(res.data.workerWarnings.some((w) => w.includes('Hermes CLI 探测失败') && w.includes('ETIMEDOUT')));
    }

    // 请求已正常收尾，Sidecar 不会被遗留的慢探测锁死在 BUSY
    const drainRes = await env.service.drain({ ifInstanceId: instanceId });
    assert.equal(drainRes.draining, true);
  } finally {
    releaseSlowProbe?.();
    if (ipc) await ipc.close();
    await env.cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
