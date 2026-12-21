// v4 Sidecar 服务集成测试：派发幂等、ACP 停止、GPT 拒停诚实返回 unresolvedRunIds、打开现场、分段读报告与重载排空。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDriverRegistry } from '../../src/adapters/driver-registry.mjs';
import { realpathSafe } from '../../src/platform/fs-security.mjs';
import { ERROR_CODES } from '../../src/shared/contract.mjs';
import { createCaseEngine } from '../../src/sidecar/case-engine.mjs';
import { createProjectRegistry, createWorkspaceEngine } from '../../src/sidecar/projects.mjs';
import { createSceneOpener } from '../../src/sidecar/scene.mjs';
import { createService } from '../../src/sidecar/service.mjs';
import { openStore } from '../../src/store/index.mjs';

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
    ...(impl.archiveThread ? { archiveThread: impl.archiveThread } : {}),
  }));
}

function makeStack({ tmpDir, instanceId, adapters, openScene = null, worktrees = null }) {
  const projRoot = path.join(tmpDir, 'proj-1');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const store = openStore({ dbPath: path.join(tmpDir, 'overseer-v4.sqlite'), runsDir });
  store.recover({ instanceId });
  const projects = createProjectRegistry({
    initialProjects: { 'proj-1': { projectId: 'proj-1', root: projRoot } },
  });
  const driverRegistry = createDriverRegistry({
    drivers: makeMockDrivers(adapters),
  });
  const caseEngine = createCaseEngine({
    store,
    driverRegistry,
    worktreeManager: worktrees,
    runsDir,
    instanceId,
  });
  const service = createService({
    store,
    caseEngine,
    driverRegistry,
    projects,
    workspaceEngine: makeFakeGitWorkspaceEngine({ store, projects }),
    instanceId,
    runsDir,
    openScene: openScene || createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }),
  });
  return { projRoot, runsDir, store, projects, driverRegistry, caseEngine, service };
}

const ROOT_ACTOR = {
  subject: 'app-root:conv-int-1111',
  conversationId: 'conv-int-1111',
  projectIds: ['proj-1'],
};

const BOARD_ACTOR = {
  subject: 'app-board:conv-int-1111',
  conversationId: 'conv-int-1111',
  projectIds: ['proj-1'],
};

test('1. 完整 Run 生命周期：GPT 自由报告 + 看板读详情/打开现场 + GPT 拒停诚实返回 unresolvedRunIds + ACP 可停 + 空闲重载', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-v4-int-'));
  let releaseAcp;
  const acpStopCalled = [];
  const deadlines = {};

  const { projRoot, runsDir, store, caseEngine, service } = makeStack({
    tmpDir,
    instanceId: 'inst-int-1',
    adapters: {
      'codex-gpt': {
        capabilities: { stop: 'external', supportsWorktree: false, inlinePeer: false },
        start(spec, ctx) {
          deadlines[spec.runId] = spec.deadlineAt;
          let finish;
          const done = new Promise((r) => { finish = r; });
          queueMicrotask(async () => {
            await ctx.record({ type: 'bound', binding: { threadId: 'thread-gpt-int-01' } });
            await ctx.record({ type: 'started', binding: { threadId: 'thread-gpt-int-01', turnId: 'turn-1' } });
            const runDir = path.join(runsDir, spec.runId);
            fs.mkdirSync(runDir, { recursive: true });
            const reportPath = path.join(runDir, 'report.md');
            fs.writeFileSync(reportPath, '# 自由回复\n这是一份未受 JSON 束缚的高质量调研报告。', 'utf8');
            finish({
              status: 'completed',
              reason: 'completed',
              binding: { threadId: 'thread-gpt-int-01', turnId: 'turn-1' },
              result: { preview: '自由回复', reportPath, reportBytes: 60, evidence: [] },
            });
          });
          return { done, async dispose() {} };
        },
      },
      'agy-acp': {
        start(spec, ctx) {
          deadlines[spec.runId] = spec.deadlineAt;
          let finish;
          const done = new Promise((r) => { finish = r; });
          releaseAcp = finish;
          queueMicrotask(async () => {
            await ctx.record({ type: 'bound', binding: { worktree: projRoot, jobId: `job-${spec.runId}` } });
            await ctx.record({ type: 'started', binding: { worktree: projRoot, jobId: `job-${spec.runId}` } });
          });
          return {
            done,
            async stop() {
              acpStopCalled.push(spec.runId);
              finish({ status: 'cancelled', reason: 'cancelled' });
            },
            async dispose() {},
          };
        },
      },
    },
  });

  try {
    // 1) 派发 GPT 并等待完成
    const gptDisp = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-gpt-1', projectId: 'proj-1', purpose: 'research', prompt: '深入分析问题' },
    });
    assert.equal(gptDisp.ok, true);
    await caseEngine.waitForIdle({ timeoutMs: 2000 });
    assert.equal(deadlines[gptDisp.data.runId] === null || Number.isSafeInteger(deadlines[gptDisp.data.runId]), true);

    // 2) 看板读取详情与报告切片，并打开现场
    const detailRes = await service.call({
      actor: BOARD_ACTOR,
      op: 'board_detail',
      input: { runId: gptDisp.data.runId },
    });
    assert.equal(detailRes.ok, true);
    assert.equal(detailRes.data.status, 'completed');
    const artifactRes = await service.call({
      actor: BOARD_ACTOR,
      op: 'board_detail',
      input: { runId: gptDisp.data.runId, artifactKind: 'report' },
    });
    assert.equal(artifactRes.ok, true);
    assert.ok(artifactRes.data.content.includes('未受 JSON 束缚'));

    const openRes = await service.call({
      actor: BOARD_ACTOR,
      op: 'open_scene',
      input: { runId: gptDisp.data.runId },
    });
    assert.equal(openRes.ok, true);
    assert.equal(openRes.data.scene.opened, true);

    // 3) 派发 ACP (direct research，不抢占主树写锁)，期间重载必拒 BUSY；停止后安全终结并允许重载
    const acpDisp = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: {
        requestId: 'req-acp-1',
        projectId: 'proj-1',
        purpose: 'research',
        profile: 'worker',
        prompt: '调研功能',
      },
    });
    assert.equal(acpDisp.ok, true);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(Number.isSafeInteger(deadlines[acpDisp.data.runId]), true);

    await assert.rejects(
      () => service.drain({ ifInstanceId: 'inst-int-1' }),
      (err) => err.code === ERROR_CODES.BUSY,
    );

    // 缺工作区返回 WORKSPACE_REQUIRED 与结构化 candidates
    const missingWs = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-no-ws-1', profile: 'worker', purpose: 'research', prompt: '缺工作区' },
    });
    assert.equal(missingWs.ok, false);
    assert.equal(missingWs.error.code, ERROR_CODES.WORKSPACE_REQUIRED);
    assert.equal(missingWs.error.accepted, false);
    assert.ok(Array.isArray(missingWs.error.candidates));

    const projectsRes = await service.call({
      actor: ROOT_ACTOR,
      op: 'query',
      input: { view: 'projects', includeActivity: true },
    });
    assert.equal(projectsRes.ok, true);
    assert.ok(Array.isArray(projectsRes.data.workspaces));
    assert.ok(projectsRes.data.workspaces.some((w) => w.projectId === 'proj-1'));

    const otherRoot = { subject: 'app-root:conv-int-other-9999', conversationId: 'conv-int-other-9999', projectIds: ['proj-1'] };
    const stopRes = await service.call({
      actor: otherRoot,
      op: 'stop',
      input: { requestId: 'req-stop-int-1', runId: acpDisp.data.runId },
    });
    assert.equal(stopRes.ok, true);
    assert.deepEqual(stopRes.data.unresolvedRunIds, []);
    await caseEngine.waitForIdle({ timeoutMs: 2000 });
    assert.deepEqual(acpStopCalled, [acpDisp.data.runId]);

    const drained = await service.drain({ ifInstanceId: 'inst-int-1' });
    assert.equal(drained.draining, true);
    assert.equal(drained.instanceId, 'inst-int-1');
    assert.equal(Number.isSafeInteger(drained.waitingCases), true);
  } finally {
    releaseAcp?.({ status: 'cancelled', reason: 'cleanup' });
    await service.disposeAll();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. stop 串行化：自然完成竞争不调用 handle.stop、双停幂等且 stop(caseId) 诚实返回 unresolvedRunIds', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-stop-race-'));
  const contexts = new Map();
  const stopCalls = [];

  const { store, caseEngine, service } = makeStack({
    tmpDir,
    instanceId: 'inst-stop-1',
    adapters: {
      'codex-gpt': {
        capabilities: { stop: 'external', supportsWorktree: false, inlinePeer: false },
        start(spec) {
          let finish;
          const done = new Promise((r) => { finish = r; });
          contexts.set(spec.runId, { finish });
          return { done, async dispose() {} };
        },
      },
      'agy-acp': {
        start(spec, ctx) {
          let finish;
          const done = new Promise((resolve) => { finish = resolve; });
          const handle = {
            done,
            async stop() { stopCalls.push(spec.runId); },
            async dispose() {},
          };
          contexts.set(spec.runId, { ctx, finish, handle });
          return handle;
        },
      },
    },
  });

  try {
    // 1) 自然完成 Run 后再 stop 不调用 handle.stop
    const race = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-stop-race', projectId: 'proj-1', purpose: 'research', profile: 'agy-expert', prompt: '自然完成' },
    });
    assert.equal(race.ok, true);
    await new Promise((r) => setTimeout(r, 20));
    contexts.get(race.data.runId).finish({ status: 'completed', reason: 'completed', result: { preview: '自然完成' } });
    await caseEngine.waitForIdle({ timeoutMs: 2000 });

    const raceStop = await service.call({ actor: BOARD_ACTOR, op: 'stop', input: { requestId: 'req-stop-race-1', runId: race.data.runId } });
    assert.equal(raceStop.ok, true);
    assert.equal(raceStop.data.status, 'completed');
    assert.equal(raceStop.data.stopping, false);
    assert.deepEqual(raceStop.data.unresolvedRunIds, []);
    assert.equal(stopCalls.length, 0, '已自然终结的 Run 不得再调用 handle.stop');

    // 2) 双停幂等：第一次调用 handle.stop，第二次发现已处于 stopping 不再重复调用
    const impl = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-stop-acp', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: '可停任务' },
    });
    assert.equal(impl.ok, true);
    await new Promise((r) => setTimeout(r, 20));
    const firstStop = await service.call({ actor: BOARD_ACTOR, op: 'stop', input: { requestId: 'req-stop-acp-1', runId: impl.data.runId } });
    assert.equal(firstStop.ok, true);
    assert.equal(firstStop.data.status, 'stopping');
    assert.equal(firstStop.data.stopping, true);
    const secondStop = await service.call({ actor: BOARD_ACTOR, op: 'stop', input: { requestId: 'req-stop-acp-2', runId: impl.data.runId } });
    assert.equal(secondStop.ok, true);
    assert.equal(secondStop.data.status, 'stopping');
    assert.deepEqual(stopCalls, [impl.data.runId]);

    // 3) 外部驱动（stop: 'external'）发起 stop(caseId) 时诚实将不可停 Run 列入 unresolvedRunIds
    const gptCase = await service.call({
      actor: ROOT_ACTOR,
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-stop-ext-case',
        projectId: 'proj-1',
        template: 'single',
        brief: '外部 GPT',
        members: [{ id: 'gpt', profile: 'gpt-expert', purpose: 'research', access: 'read' }],
      },
    });
    assert.equal(gptCase.ok, true);
    await new Promise((r) => setTimeout(r, 20));
    const caseStopRes = await service.call({
      actor: BOARD_ACTOR,
      op: 'stop',
      input: { requestId: 'req-stop-ext-case-1', caseId: gptCase.data.caseId, expectedRevision: 1 },
    });
    assert.equal(caseStopRes.ok, true);
    assert.equal(caseStopRes.data.state, 'waiting');
    assert.deepEqual(caseStopRes.data.unresolvedRunIds, [gptCase.data.runId]);
  } finally {
    for (const entry of contexts.values()) {
      entry.finish({ status: 'cancelled', reason: 'cleanup' });
    }
    await service.disposeAll();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. driver.start 同步抛错或返回非法句柄时兜底 unknown/adapter_start_error；open_board 首屏 bootstrapOnly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-start-fail-'));
  const pending = new Map();

  const { store, caseEngine, service } = makeStack({
    tmpDir,
    instanceId: 'inst-start-1',
    adapters: {
      'codex-gpt': {
        start() {
          throw new Error('sync-start-boom');
        },
      },
      'agy-acp': {
        start(spec) {
          if (spec.input.prompt === 'invalid-handle' || spec.prompt === 'invalid-handle') return {};
          if (spec.input.prompt === 'sync-throw' || spec.prompt === 'sync-throw') throw new Error('acp-sync-boom');
          let finish;
          const done = new Promise((resolve) => { finish = resolve; });
          pending.set(spec.runId, { finish, done });
          return { done, async stop() {}, async dispose() {} };
        },
      },
    },
  });

  try {
    const syncThrowGpt = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-start-gpt', projectId: 'proj-1', purpose: 'research', prompt: 'GPT 启动抛错' },
    });
    assert.equal(syncThrowGpt.ok, true);
    await caseEngine.waitForIdle({ timeoutMs: 2000 });
    assert.equal(store.getRun(syncThrowGpt.data.runId).status, 'unknown');
    assert.equal(store.getRun(syncThrowGpt.data.runId).reason, 'adapter_start_error');

    const invalidHandle = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-start-invalid', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: 'invalid-handle' },
    });
    assert.equal(invalidHandle.ok, true);
    await caseEngine.waitForIdle({ timeoutMs: 2000 });
    assert.equal(store.getRun(invalidHandle.data.runId).status, 'unknown');
    assert.equal(store.getRun(invalidHandle.data.runId).reason, 'adapter_start_error');

    const syncThrowAcp = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-start-throw', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: 'sync-throw' },
    });
    assert.equal(syncThrowAcp.ok, true);
    await caseEngine.waitForIdle({ timeoutMs: 2000 });
    assert.equal(store.getRun(syncThrowAcp.data.runId).status, 'unknown');
    assert.equal(store.getRun(syncThrowAcp.data.runId).reason, 'adapter_start_error');
    assert.equal(service.getActiveHandleCount(), 0);

    // 4 个有效 read Run：终结 2 个，保留 2 个活跃
    const validRuns = [];
    for (let i = 1; i <= 4; i += 1) {
      const disp = await service.call({
        actor: ROOT_ACTOR,
        op: 'dispatch',
        input: {
          requestId: `req-valid-${i}`,
          projectId: 'proj-1',
          purpose: 'research',
          profile: 'worker',
          prompt: `valid-${i}`,
        },
      });
      assert.equal(disp.ok, true);
      validRuns.push(disp.data.runId);
    }
    await new Promise((r) => setTimeout(r, 20));
    pending.get(validRuns[0]).finish({ status: 'completed', reason: 'completed' });
    pending.get(validRuns[1]).finish({ status: 'completed', reason: 'completed' });
    await new Promise((r) => setTimeout(r, 30));

    const board = await service.call({ actor: ROOT_ACTOR, op: 'open_board', input: {} });
    assert.equal(board.ok, true);
    assert.equal(board.data.bootstrapOnly, true);
    assert.equal(board.data.nextCursor, null);
    assert.equal(board.data.activeRunCount, 2);
    assert.equal(board.data.runs.length, 3);
  } finally {
    for (const entry of pending.values()) {
      entry.finish({ status: 'cancelled', reason: 'cleanup' });
    }
    await service.disposeAll();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. query(view=reconcile) 单飞去重、只读不改 SQLite 终态及类型校验', async () => {
  const tmpDir = realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-reconcile-int-')));
  const reconcileCalls = [];
  let releaseReconcile = null;
  let releaseImpl = null;

  const { projRoot, store, caseEngine, service } = makeStack({
    tmpDir,
    instanceId: 'inst-rec-1',
    adapters: {
      'codex-gpt': {
        start(spec, ctx) {
          if (spec.prompt === '无线程失败' || spec.input?.prompt === '无线程失败') {
            return {
              done: Promise.resolve({ status: 'failed', reason: 'connect_failed' }),
              async dispose() {},
            };
          }
          let finish;
          const done = new Promise((resolve) => { finish = resolve; });
          queueMicrotask(async () => {
            await ctx.record({ type: 'bound', binding: { threadId: 'thread-rec-001', turnId: 'turn-rec-001' } });
            finish({
              status: 'unknown',
              reason: 'turn_timeout',
              binding: { threadId: 'thread-rec-001', turnId: 'turn-rec-001' },
            });
          });
          return {
            done,
            async dispose() {},
          };
        },
        reconcileRun(args) {
          reconcileCalls.push(args);
          return new Promise((resolve) => {
            const finish = () =>
              resolve({
                runId: args.runId,
                threadId: args.threadId,
                turnId: args.turnId,
                observedStatus: 'completed',
                hasFinalReply: true,
                preview: '实测已产出的终稿预览',
                replyExcerpt: '完整终稿摘录正文',
                replyTruncated: false,
                message: '已通过只读 thread/read 确认完成',
              });
            if (reconcileCalls.length === 1) releaseReconcile = finish;
            else finish();
          });
        },
      },
      'agy-acp': {
        start() {
          const done = new Promise((resolve) => { releaseImpl = resolve; });
          return { done, async stop() {}, async dispose() {} };
        },
      },
    },
  });

  try {
    const gptRun = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-rec-gpt', projectId: 'proj-1', profile: 'gpt-expert', prompt: '待核实长任务' },
    });
    assert.equal(gptRun.ok, true);
    await caseEngine.waitForIdle({ timeoutMs: 2000 });

    const beforeRow = store.getRun(gptRun.data.runId);
    assert.equal(beforeRow.status, 'unknown');
    assert.equal(beforeRow.reason, 'turn_timeout');

    const p1 = service.call({ actor: ROOT_ACTOR, op: 'query', input: { view: 'reconcile', runId: gptRun.data.runId } });
    const p2 = service.call({ actor: BOARD_ACTOR, op: 'query', input: { view: 'reconcile', runId: gptRun.data.runId } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(reconcileCalls.length, 1, '同一 runId 并发 reconcile 必须单飞去重');
    assert.equal(reconcileCalls[0].threadId, 'thread-rec-001');
    assert.equal(reconcileCalls[0].turnId, 'turn-rec-001');
    assert.equal(reconcileCalls[0].timeoutMs, 15_000);
    assert.equal(reconcileCalls[0].project.root, projRoot);

    releaseReconcile();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.ok, true);
    assert.equal(res2.ok, true);
    assert.equal(res1.data.observedStatus, 'completed');

    // 完成后单飞记录清理，再次 reconcile 会发起新一轮读取
    const res3 = await service.call({ actor: ROOT_ACTOR, op: 'query', input: { view: 'reconcile', runId: gptRun.data.runId } });
    assert.equal(res3.ok, true);
    assert.equal(reconcileCalls.length, 2);

    // 严格只读
    const afterRow = store.getRun(gptRun.data.runId);
    assert.equal(afterRow.status, 'unknown');
    assert.equal(afterRow.updatedAt, beforeRow.updatedAt);

    // NOT_FOUND / 无 threadId / 非 codex-gpt
    const missingRec = await service.call({ actor: ROOT_ACTOR, op: 'query', input: { view: 'reconcile', runId: 'run-missing' } });
    assert.equal(missingRec.ok, false);
    assert.equal(missingRec.error.code, ERROR_CODES.NOT_FOUND);

    const noThreadGpt = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-rec-nothread', projectId: 'proj-1', profile: 'gpt-expert', prompt: '无线程失败' },
    });
    await caseEngine.waitForIdle({ timeoutMs: 2000 });
    const noThreadRec = await service.call({ actor: ROOT_ACTOR, op: 'query', input: { view: 'reconcile', runId: noThreadGpt.data.runId } });
    assert.equal(noThreadRec.ok, false);
    assert.equal(noThreadRec.error.code, ERROR_CODES.UNSUPPORTED);

    const acpRun = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-rec-acp', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: 'acp' },
    });
    const acpRec = await service.call({ actor: ROOT_ACTOR, op: 'query', input: { view: 'reconcile', runId: acpRun.data.runId } });
    assert.equal(acpRec.ok, false);
    assert.equal(acpRec.error.code, ERROR_CODES.UNSUPPORTED);
  } finally {
    releaseImpl?.({ status: 'cancelled', reason: 'cleanup' });
    await service.disposeAll();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. service.call 非 ContractError 脱敏日志与非法 requestId 拒回显', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-svc-redact-'));
  const stderrChunks = [];
  const writeMock = t.mock.method(process.stderr, 'write', (chunk) => {
    stderrChunks.push(String(chunk));
    return true;
  });
  const { store, caseEngine, service } = makeStack({
    tmpDir,
    instanceId: 'inst-redact',
    adapters: {
      'codex-gpt': { start: () => ({ done: Promise.resolve({ status: 'completed' }), async dispose() {} }) },
      'agy-acp': { start: () => ({ done: Promise.resolve({ status: 'completed' }), async stop() {}, async dispose() {} }) },
    },
  });

  try {
    let listCallSeq = 0;
    const listMock = t.mock.method(store, 'listRuns', () => {
      listCallSeq += 1;
      if (listCallSeq === 1) {
        const e = new RangeError('SECRET_TOKEN_INTERNAL_ERR');
        e.code = 'EPIPE';
        throw e;
      }
      const e = new Error('SECRET_TOKEN_UNKNOWN_CODE_ERR');
      e.name = 'CustomSecretListError';
      e.code = 'E_LIST_BOOM_SECRET';
      throw e;
    });
    try {
      const boom1 = await service.call({ actor: ROOT_ACTOR, op: 'query', input: { view: 'list' } });
      assert.equal(boom1.ok, false);
      assert.equal(boom1.error.code, 'INTERNAL_ERROR');
      const boom2 = await service.call({ actor: ROOT_ACTOR, op: 'query', input: { view: 'list' } });
      assert.equal(boom2.ok, false);
      assert.equal(boom2.error.code, 'INTERNAL_ERROR');
      const errText = stderrChunks.join('');
      assert.match(errText, /stage=service_call op=query errType=RangeError code=EPIPE\b/);
      assert.match(errText, /stage=service_call op=query errType=UnknownError code=UNKNOWN\b/);
      assert.equal(errText.includes('SECRET_TOKEN_INTERNAL_ERR'), false);
      assert.equal(errText.includes('E_LIST_BOOM_SECRET'), false);
    } finally {
      listMock.mock.restore();
    }

    for (const badReqId of ['', '   ', ' req-pad ', 'req with space', 'req\nline', 'salon.forged', 'SALON.forged']) {
      const badRes = await service.call({
        actor: ROOT_ACTOR,
        op: 'dispatch',
        input: { requestId: badReqId, projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' },
      });
      assert.equal(badRes.ok, false);
      assert.equal('requestId' in badRes.error, false, `非法 requestId ${JSON.stringify(badReqId)} 必须省略回显`);
    }
    const querySalonReq = await service.call({
      actor: ROOT_ACTOR,
      op: 'query',
      input: { view: 'request', requestId: 'salon.internal-missing' },
    });
    assert.equal(querySalonReq.ok, false);
    assert.equal(querySalonReq.error.code, ERROR_CODES.NOT_FOUND);
    assert.equal(querySalonReq.error.requestId, 'salon.internal-missing');
  } finally {
    writeMock.mock.restore();
    await service.disposeAll();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. disposeAll 句柄单次去重、同步抛错兼容、释放期门禁与 drain 防重复置位', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-b202-'));
  let finishRun1;
  let releaseDispose1;
  let dispose1Calls = 0;
  let dispose2Calls = 0;

  const { store, caseEngine, service } = makeStack({
    tmpDir,
    instanceId: 'inst-b202',
    adapters: {
      'codex-gpt': {
        start(spec) {
          if (spec.prompt === 'sync-throw' || spec.input?.prompt === 'sync-throw') {
            return {
              done: Promise.resolve({ status: 'completed', reason: 'completed', result: { preview: 'ok' } }),
              dispose() {
                dispose2Calls += 1;
                throw new Error('sync dispose boom');
              },
            };
          }
          return {
            done: new Promise((resolve) => { finishRun1 = resolve; }),
            dispose() {
              dispose1Calls += 1;
              return new Promise((resolve) => { releaseDispose1 = resolve; });
            },
          };
        },
      },
      'agy-acp': {
        start() {
          return { done: Promise.resolve({ status: 'completed', reason: 'completed' }), async dispose() {} };
        },
      },
    },
  });

  try {
    const dispSync = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-b202-sync-throw', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'sync-throw' },
    });
    assert.equal(dispSync.ok, true);
    await caseEngine.waitForIdle({ timeoutMs: 2000 });
    await service.disposeAll({ timeoutMs: 1000 });
    assert.equal(dispose2Calls, 1, 'handle.dispose 仅应调用一次');

    // case-engine disposeAll 后置位 draining（本用例验证单独实例 drain）
    const tmpDir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-b202-b-'));
    const s2 = makeStack({
      tmpDir: tmpDir2,
      instanceId: 'inst-b202-b',
      adapters: {
        'codex-gpt': {
          start() {
            return {
              done: new Promise((resolve) => { finishRun1 = resolve; }),
              dispose() {
                dispose1Calls += 1;
                return new Promise((resolve) => { releaseDispose1 = resolve; });
              },
            };
          },
        },
        'agy-acp': {
          start() {
            return { done: Promise.resolve({ status: 'completed' }), async dispose() {} };
          },
        },
      },
    });
    try {
      const d = await s2.service.call({
        actor: ROOT_ACTOR,
        op: 'dispatch',
        input: { requestId: 'req-b202-dedup', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'slow' },
      });
      assert.equal(d.ok, true);
      await new Promise((r) => setTimeout(r, 20));
      finishRun1({ status: 'completed', reason: 'completed' });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(dispose1Calls, 1);

      await assert.rejects(
        () => s2.service.drain({ ifInstanceId: 'inst-b202-b' }),
        (err) => err.code === ERROR_CODES.BUSY,
      );

      const disposeTask = s2.service.disposeAll({ timeoutMs: 2000 });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(dispose1Calls, 1, 'disposeAll 与 settlementTask 必须共享同一 dispose Promise');
      const blocked = await s2.service.call({
        actor: ROOT_ACTOR,
        op: 'dispatch',
        input: { requestId: 'req-blocked', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'blocked' },
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error.code, ERROR_CODES.BUSY);

      releaseDispose1();
      await disposeTask;

      const d1 = await s2.service.drain({ ifInstanceId: 'inst-b202-b' });
      assert.equal(d1.draining, true);
      assert.equal(d1.instanceId, 'inst-b202-b');
      await assert.rejects(
        () => s2.service.drain({ ifInstanceId: 'inst-b202-b' }),
        (err) => err.code === ERROR_CODES.BUSY,
      );
    } finally {
      releaseDispose1?.();
      await s2.service.disposeAll({ timeoutMs: 1000 });
      s2.store.close();
      fs.rmSync(tmpDir2, { recursive: true, force: true });
    }
  } finally {
    releaseDispose1?.();
    await service.disposeAll({ timeoutMs: 1000 });
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. v4 中立停止语义：原根 / 他根 / board_aux / board_global 均可停止 ACP Run', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-v4-stop-'));
  const OTHER_ROOT = { subject: 'app-root:conv-int-other-2222', conversationId: 'conv-int-other-2222', projectIds: ['proj-1'] };
  const BOARD_AUX_OTHER_CONV = { subject: 'app-board:conv-int-board-3333', conversationId: 'conv-int-board-3333', projectIds: ['proj-1'] };
  const BOARD_GLOBAL = { subject: 'app-board:global', conversationId: null, projectIds: ['proj-1'] };

  const stopCalls = [];
  const pending = new Map();
  const { store, caseEngine, service } = makeStack({
    tmpDir,
    instanceId: 'inst-v4-stop',
    adapters: {
      'codex-gpt': { start() { return { done: Promise.resolve({ status: 'completed' }), async dispose() {} }; } },
      'agy-acp': {
        start(spec) {
          let finish;
          const done = new Promise((resolve) => { finish = resolve; });
          pending.set(spec.runId, finish);
          return {
            done,
            async stop() {
              stopCalls.push(spec.runId);
              finish({ status: 'cancelled', reason: 'cancelled' });
            },
            async dispose() {},
          };
        },
      },
    },
  });

  try {
    const cases = [
      { reqId: 'req-v4-owner', stopper: ROOT_ACTOR },
      { reqId: 'req-v4-other', stopper: OTHER_ROOT },
      { reqId: 'req-v4-aux', stopper: BOARD_AUX_OTHER_CONV },
      { reqId: 'req-v4-global', stopper: BOARD_GLOBAL },
    ];
    for (const c of cases) {
      const disp = await service.call({
        actor: ROOT_ACTOR,
        op: 'dispatch',
        input: { requestId: c.reqId, projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: 'stop test' },
      });
      assert.equal(disp.ok, true);
      const runId = disp.data.runId;
      await new Promise((r) => setTimeout(r, 20));
      const stopsBefore = stopCalls.length;

      const allowed = await service.call({ actor: c.stopper, op: 'stop', input: { requestId: `req-stop-${c.reqId}`, runId } });
      assert.equal(allowed.ok, true);
      assert.deepEqual(allowed.data.unresolvedRunIds, []);
      await caseEngine.waitForIdle({ timeoutMs: 2000 });
      assert.equal(stopCalls.length, stopsBefore + 1);
      assert.equal(store.getRun(runId).status, 'cancelled');
    }
  } finally {
    for (const finish of pending.values()) {
      finish({ status: 'cancelled', reason: 'cleanup' });
    }
    await service.disposeAll({ timeoutMs: 1000 });
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. P1-10 overseer_stop requestId 原子预占与幂等：缺号拒接、停止期间阻断并发抢号、原地定稿、重放不误停新段、换目标报 REQUEST_CONFLICT', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-stop-idem-'));
  let releaseHandleStop;
  let stopEnteredResolve;
  const stopEntered = new Promise((r) => { stopEnteredResolve = r; });
  let holdFirstStop = true;
  const pending = new Map();
  let startCount = 0;

  const { store, caseEngine, service } = makeStack({
    tmpDir,
    instanceId: 'inst-stop-idem',
    adapters: {
      'agy-acp': {
        start(spec) {
          startCount += 1;
          let finish;
          const done = new Promise((r) => { finish = r; });
          pending.set(spec.runId, finish);
          return {
            done,
            async stop() {
              if (holdFirstStop) {
                holdFirstStop = false;
                stopEnteredResolve();
                await new Promise((r) => { releaseHandleStop = r; });
              }
              finish({ status: 'cancelled', reason: 'stopped' });
            },
            async dispose() {},
          };
        },
      },
    },
  });

  try {
    // 1) 缺 requestId 拒接 INVALID_INPUT
    const missingReq = await service.call({
      actor: BOARD_ACTOR,
      op: 'stop',
      input: { caseId: 'case-nonexistent' },
    });
    assert.equal(missingReq.ok, false);
    assert.equal(missingReq.error.code, 'INVALID_INPUT');

    // 2) 创建多段 consult 委托并发起 stop(requestId='req-idem-stop-1', caseId, expectedRevision=1)
    const started = await service.call({
      actor: ROOT_ACTOR,
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-idem-start-1',
        projectId: 'proj-1',
        template: 'consult',
        brief: '幂等与原子预占停止测试',
        members: [{ id: 'a', profile: 'worker' }],
        maxRuns: 4,
      },
    });
    assert.equal(started.ok, true);
    const caseId = started.data.caseId;
    await new Promise((r) => setTimeout(r, 25));

    const stopPromise = service.call({
      actor: BOARD_ACTOR,
      op: 'stop',
      input: { requestId: 'req-idem-stop-1', caseId, expectedRevision: 1 },
    });
    await stopEntered;

    // 停止副作用进行中：requestId 已以 pending 控制帖落账，并发 dispatch/case 抢号立即返回 REQUEST_CONFLICT
    const pendingQuery = await service.call({
      actor: ROOT_ACTOR,
      op: 'query',
      input: { view: 'request', requestId: 'req-idem-stop-1' },
    });
    assert.equal(pendingQuery.ok, true);
    assert.equal(pendingQuery.data.pending, true);

    const hijackDispatch = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'req-idem-stop-1', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: '抢号' },
    });
    assert.equal(hijackDispatch.ok, false);
    assert.equal(hijackDispatch.error.code, 'REQUEST_CONFLICT');

    const hijackCase = await service.call({
      actor: ROOT_ACTOR,
      op: 'case',
      input: { action: 'pause', requestId: 'req-idem-stop-1', caseId, expectedRevision: 2 },
    });
    assert.equal(hijackCase.ok, false);
    assert.equal(hijackCase.error.code, 'REQUEST_CONFLICT');

    // 放行 handle.stop() 后原地定稿，且可通过 query(view='request') 回查
    releaseHandleStop();
    const firstStop = await stopPromise;
    assert.equal(firstStop.ok, true);
    assert.equal(firstStop.data.pending, undefined);
    assert.equal(firstStop.data.requestId, 'req-idem-stop-1');
    assert.equal(firstStop.data.state, 'waiting');
    assert.equal(firstStop.data.segment, 1);
    assert.equal(firstStop.data.revision, 2);
    await caseEngine.waitForIdle({ timeoutMs: 2000 });

    const reqRec = await service.call({
      actor: ROOT_ACTOR,
      op: 'query',
      input: { view: 'request', requestId: 'req-idem-stop-1' },
    });
    assert.equal(reqRec.ok, true);
    assert.equal(reqRec.data.pending, undefined);
    assert.deepEqual(reqRec.data, firstStop.data);

    // 3) 恢复委托到 segment 2（running）
    const resumed = await service.call({
      actor: ROOT_ACTOR,
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-idem-resume-1',
        caseId,
        expectedRevision: 2,
        next: 'continue',
        message: '继续第二段',
      },
    });
    assert.equal(resumed.ok, true);
    assert.equal(resumed.data.segment, 2);
    assert.equal(resumed.data.state, 'running');
    await new Promise((r) => setTimeout(r, 25));
    const seg2RunsBefore = startCount;

    // 4) 同号重试 stop 必须返回原回执且不误停 segment 2
    const otherRoot = { subject: 'app-root:conv-idem-other', conversationId: 'conv-idem-other', projectIds: ['proj-1'] };
    const replayedStop = await service.call({
      actor: otherRoot,
      op: 'stop',
      input: { requestId: 'req-idem-stop-1', caseId, expectedRevision: 1 },
    });
    assert.equal(replayedStop.ok, true);
    assert.deepEqual(replayedStop.data, firstStop.data);
    const caseAfterReplay = store.getCase(caseId);
    assert.equal(caseAfterReplay.state, 'running', '幂等重放严禁误停已恢复的新段');
    assert.equal(caseAfterReplay.segment, 2);
    assert.equal(startCount, seg2RunsBefore);

    // 5) 换 caseId / 换 expectedRevision / 换 runId 均报 REQUEST_CONFLICT
    const conflictCase = await service.call({
      actor: BOARD_ACTOR,
      op: 'stop',
      input: { requestId: 'req-idem-stop-1', caseId: 'case-other', expectedRevision: 1 },
    });
    assert.equal(conflictCase.ok, false);
    assert.equal(conflictCase.error.code, 'REQUEST_CONFLICT');

    const conflictRev = await service.call({
      actor: BOARD_ACTOR,
      op: 'stop',
      input: { requestId: 'req-idem-stop-1', caseId, expectedRevision: 3 },
    });
    assert.equal(conflictRev.ok, false);
    assert.equal(conflictRev.error.code, 'REQUEST_CONFLICT');

    const seg2Run = caseAfterReplay.runs.find((r) => r.segment === 2);
    assert.ok(seg2Run);
    const conflictKind = await service.call({
      actor: BOARD_ACTOR,
      op: 'stop',
      input: { requestId: 'req-idem-stop-1', runId: seg2Run.id },
    });
    assert.equal(conflictKind.ok, false);
    assert.equal(conflictKind.error.code, 'REQUEST_CONFLICT');

    // 6) runId 分支同样支持幂等重放与换目标冲突检测
    const runStop1 = await service.call({
      actor: BOARD_ACTOR,
      op: 'stop',
      input: { requestId: 'req-idem-run-stop-1', runId: seg2Run.id },
    });
    assert.equal(runStop1.ok, true);
    assert.equal(runStop1.data.requestId, 'req-idem-run-stop-1');
    const runStopReplay = await service.call({
      actor: BOARD_ACTOR,
      op: 'stop',
      input: { requestId: 'req-idem-run-stop-1', runId: seg2Run.id },
    });
    assert.equal(runStopReplay.ok, true);
    assert.deepEqual(runStopReplay.data, runStop1.data);
    const runStopConflict = await service.call({
      actor: BOARD_ACTOR,
      op: 'stop',
      input: { requestId: 'req-idem-run-stop-1', runId: 'run-other-id' },
    });
    assert.equal(runStopConflict.ok, false);
    assert.equal(runStopConflict.error.code, 'REQUEST_CONFLICT');
  } finally {
    releaseHandleStop?.();
    for (const finish of pending.values()) {
      finish({ status: 'cancelled', reason: 'cleanup' });
    }
    await service.disposeAll({ timeoutMs: 1000 });
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. 回归 B1 & B3：dispatch 热改绑后幂等重放命中原回执、同号篡改仍 REQUEST_CONFLICT，且新请求经 Sidecar 严格拒收非 codex-gpt ephemeral: false', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-b1-replay-'));
  const projRoot = path.join(tmpDir, 'proj-1');
  const runsDir = path.join(tmpDir, 'runs');
  const workersPath = path.join(tmpDir, 'workers.json');
  fs.mkdirSync(projRoot, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const writeWorkers = (cfg) => {
    fs.writeFileSync(workersPath, JSON.stringify(cfg, null, 2), 'utf8');
  };

  // T1 初始配置：worker -> codex-gpt
  writeWorkers({
    schemaVersion: 2,
    revision: 1,
    slots: { worker: { adapter: 'codex-gpt' } },
  });

  const store = openStore({ dbPath: path.join(tmpDir, 'overseer-v4.sqlite'), runsDir });
  store.recover({ instanceId: 'inst-b1' });
  const projects = createProjectRegistry({
    initialProjects: { 'proj-1': { projectId: 'proj-1', root: projRoot } },
  });
  let startedCount = 0;
  const driverRegistry = createDriverRegistry({
    drivers: makeMockDrivers({
      'codex-gpt': {
        start(spec, ctx) {
          startedCount += 1;
          return {
            done: Promise.resolve().then(async () => {
              await ctx.record({ type: 'bound', binding: { threadId: `th-${spec.runId}` } });
              return { status: 'completed', reportText: 'codex ok' };
            }),
            stop: async () => {},
            dispose: () => {},
          };
        },
      },
      'agy-acp': {
        start(spec, ctx) {
          startedCount += 1;
          return {
            done: Promise.resolve().then(async () => {
              await ctx.record({ type: 'bound', binding: { sessionId: `s-${spec.runId}` } });
              return { status: 'completed', reportText: 'agy ok' };
            }),
            stop: async () => {},
            dispose: () => {},
          };
        },
      },
      'hermes-acp': {
        start(spec, ctx) {
          startedCount += 1;
          return {
            done: Promise.resolve().then(async () => {
              await ctx.record({ type: 'bound', binding: { sessionId: `h-${spec.runId}` } });
              return { status: 'completed', reportText: 'hermes ok' };
            }),
            stop: async () => {},
            dispose: () => {},
          };
        },
      },
    }),
  });

  let serviceRef = null;
  const liveWorkersView = new Proxy(
    {},
    {
      get(_t, prop) {
        const st = serviceRef?.getWorkersState();
        return st ? Reflect.get(st, prop, st) : undefined;
      },
      has(_t, prop) {
        const st = serviceRef?.getWorkersState();
        return st ? Reflect.has(st, prop) : false;
      },
    },
  );
  const caseEngine = createCaseEngine({
    store,
    driverRegistry,
    runsDir,
    dataDir: tmpDir,
    instanceId: 'inst-b1',
    workersState: liveWorkersView,
  });
  const service = createService({
    store,
    caseEngine,
    driverRegistry,
    projects,
    workspaceEngine: makeFakeGitWorkspaceEngine({ store, projects }),
    instanceId: 'inst-b1',
    runsDir,
    dataDir: tmpDir,
    openScene: createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }),
  });
  serviceRef = service;

  try {
    // T1：worker -> codex-gpt，分别派发（1）省略 purpose + threadId（2）显式 ephemeral: false（3）仅省略 purpose
    const t1ThrInput = { requestId: 'b1-gpt-thr', projectId: 'proj-1', profile: 'worker', threadId: 'th-orig-1', prompt: '续聊' };
    const t1EphInput = { requestId: 'b1-gpt-eph', projectId: 'proj-1', profile: 'worker', ephemeral: false, prompt: '非临时' };
    const t1OmitInput = { requestId: 'b1-gpt-omit', projectId: 'proj-1', profile: 'worker', prompt: '默认目的' };

    const r1 = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: t1ThrInput });
    assert.equal(r1.ok, true);
    await caseEngine.waitForIdle();
    const r2 = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: t1EphInput });
    assert.equal(r2.ok, true);
    await caseEngine.waitForIdle();
    const r3 = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: t1OmitInput });
    assert.equal(r3.ok, true);
    await caseEngine.waitForIdle();
    const afterT1Count = startedCount;

    // T2：热改绑 worker -> agy-acp
    writeWorkers({
      schemaVersion: 2,
      revision: 2,
      slots: { worker: { adapter: 'agy-acp', model: 'gemini-helium', effort: 'high' } },
    });

    // T3：完全相同入参 + 同 requestId 重放必须全部命中原回执，且不新增运行
    const rep1 = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: t1ThrInput });
    const rep2 = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: t1EphInput });
    const rep3 = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: t1OmitInput });
    assert.equal(rep1.ok, true);
    assert.deepEqual(rep1.data, r1.data);
    assert.equal(rep2.ok, true);
    assert.deepEqual(rep2.data, r2.data);
    assert.equal(rep3.ok, true);
    assert.deepEqual(rep3.data, r3.data);
    assert.equal(startedCount, afterT1Count);

    // T3 篡改业务参数（prompt / threadId / purpose）仍须严格报 REQUEST_CONFLICT
    const badPrompt = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: { ...t1OmitInput, prompt: '被篡改' } });
    assert.equal(badPrompt.ok, false);
    assert.equal(badPrompt.error.code, ERROR_CODES.REQUEST_CONFLICT);

    const badThr = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: { ...t1ThrInput, threadId: 'th-tampered' } });
    assert.equal(badThr.ok, false);
    assert.equal(badThr.error.code, ERROR_CODES.REQUEST_CONFLICT);

    const badPurpose = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: { ...t1OmitInput, purpose: 'implement' } });
    assert.equal(badPurpose.ok, false);
    assert.equal(badPurpose.error.code, ERROR_CODES.REQUEST_CONFLICT);

    // B3：新请求向已改绑 agy-acp 的 worker 传 ephemeral: false，必须被 Sidecar 严格拒收
    const rejectAgyEphFalse = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'b3-agy-eph-false', projectId: 'proj-1', profile: 'worker', ephemeral: false, prompt: '拒收' },
    });
    assert.equal(rejectAgyEphFalse.ok, false);
    assert.equal(rejectAgyEphFalse.error.code, ERROR_CODES.INVALID_INPUT);

    // 反向场景：T1 worker -> agy-acp（带 purpose="implement" + isolation + scope）
    const t1AgyInput = {
      requestId: 'b1-agy-impl',
      projectId: 'proj-1',
      profile: 'worker',
      purpose: 'implement',
      isolation: 'direct',
      scope: ['src/'],
      prompt: '修改代码',
    };
    const rAgy = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: t1AgyInput });
    assert.equal(rAgy.ok, true);
    await caseEngine.waitForIdle();
    const afterAgyCount = startedCount;

    // T2：再热改绑 worker -> hermes-acp（检验 B3 hermes 拒收 ephemeral: false），再切 codex-gpt（检验反向重放）
    writeWorkers({
      schemaVersion: 2,
      revision: 3,
      slots: { worker: { adapter: 'hermes-acp' } },
    });
    const rejectHermesEphFalse = await service.call({
      actor: ROOT_ACTOR,
      op: 'dispatch',
      input: { requestId: 'b3-hermes-eph-false', projectId: 'proj-1', profile: 'worker', ephemeral: false, prompt: '拒收' },
    });
    assert.equal(rejectHermesEphFalse.ok, false);
    assert.equal(rejectHermesEphFalse.error.code, ERROR_CODES.INVALID_INPUT);

    writeWorkers({
      schemaVersion: 2,
      revision: 4,
      slots: { worker: { adapter: 'codex-gpt' } },
    });
    const repAgy = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: t1AgyInput });
    assert.equal(repAgy.ok, true);
    assert.deepEqual(repAgy.data, rAgy.data);
    assert.equal(startedCount, afterAgyCount);

    const badScope = await service.call({ actor: ROOT_ACTOR, op: 'dispatch', input: { ...t1AgyInput, scope: ['docs/'] } });
    assert.equal(badScope.ok, false);
    assert.equal(badScope.error.code, ERROR_CODES.REQUEST_CONFLICT);
  } finally {
    await service.disposeAll({ timeoutMs: 1000 });
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
