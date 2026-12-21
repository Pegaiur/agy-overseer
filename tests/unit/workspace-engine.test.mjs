// v4 工作区引擎与 Sidecar Service 联调测试（零旧 salon/v3 依赖）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '../../src/shared/contract.mjs';
import {
  computeCheckoutKey,
  decodeWorkspaceInputPath,
  foldPathForCompare,
} from '../../src/shared/workspace.mjs';
import { createDriverRegistry } from '../../src/adapters/driver-registry.mjs';
import { createCaseEngine } from '../../src/sidecar/case-engine.mjs';
import { createWorkspaceEngine } from '../../src/sidecar/projects.mjs';
import { createSceneOpener } from '../../src/sidecar/scene.mjs';
import { createService } from '../../src/sidecar/service.mjs';
import { openStore } from '../../src/store/index.mjs';

function makeTmpDir(prefix = 'ovsr-ws-v4-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeFakeDriver(id, { stop = 'protocol', inlinePeer = false, available = true } = {}) {
  return {
    id,
    capabilities: {
      adapter: id,
      role: id === 'codex-gpt' ? 'gpt' : id === 'hermes-acp' ? 'hermes' : 'acp',
      stop,
      inlinePeer,
      resumeSession: true,
      supportsImages: id === 'agy-acp',
      supportsWorktree: true,
      memoryIsolation: id === 'hermes-acp' ? 'hermes_home' : 'none',
    },
    probe: async () => ({
      id,
      available,
      reason: available ? null : 'executable_not_found',
      warnings: available ? [] : [`${id}_missing`],
    }),
    start(spec, ctx) {
      let resolveDone;
      const done = new Promise((r) => { resolveDone = r; });
      queueMicrotask(async () => {
        try {
          await ctx.record({ type: 'started', activityText: 'working' });
          resolveDone({
            status: 'completed',
            reportText: `完成：${spec.runId}`,
          });
        } catch (err) {
          resolveDone({ status: 'failed', reason: 'mock_err', message: err.message });
        }
      });
      return {
        done,
        stop: async () => resolveDone({ status: 'cancelled', reason: 'stopped' }),
        dispose: async () => {},
      };
    },
  };
}

test('1. workspace 词法辅助', () => {
  const decoded = decodeWorkspaceInputPath('file:///C:/dev/repo');
  assert.equal(decoded.ok, true);
  assert.equal(computeCheckoutKey('W:\\dev\\repo', { isGit: false }), 'dir:w:\\dev\\repo');
  assert.equal(foldPathForCompare('W:/Dev/Repo/'), foldPathForCompare('w:\\dev\\repo'));
});

test('2. createWorkspaceEngine + v4 openStore + createService 承接 8 业务操作与 activeCases/waitingCases 计数', async () => {
  const tmpDir = makeTmpDir();
  const repoA = path.join(tmpDir, 'repo-a');
  const repoB = path.join(tmpDir, 'repo-b');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const store = openStore({
    dbPath: path.join(tmpDir, 'overseer-v4.sqlite'),
    runsDir: path.join(tmpDir, 'runs-v4'),
    instanceId: 'inst-ws-1',
  });
  store.recover({ instanceId: 'inst-ws-1' });

  const driverRegistry = createDriverRegistry({
    drivers: [
      makeFakeDriver('agy-acp', { stop: 'process', inlinePeer: true }),
      makeFakeDriver('codex-gpt', { stop: 'external', inlinePeer: false }),
      makeFakeDriver('hermes-acp', { stop: 'protocol', inlinePeer: true, available: false }),
    ],
  });
  const caseEngine = createCaseEngine({
    store,
    driverRegistry,
    instanceId: 'inst-ws-1',
    runsDir: path.join(tmpDir, 'runs-v4'),
  });
  const workspaceEngine = createWorkspaceEngine({ store });
  const service = createService({
    store,
    caseEngine,
    driverRegistry,
    workspaceEngine,
    openScene: createSceneOpener({ launchFolder: async () => true, launchUri: async () => true }),
    instanceId: 'inst-ws-1',
    hermesAvailable: false,
  });

  try {
    // 缺根返回 WORKSPACE_REQUIRED
    const missingRoot = await service.call({
      op: 'dispatch',
      input: { requestId: 'req-no-root', profile: 'worker', prompt: 'no root' },
    });
    assert.equal(missingRoot.ok, false);
    assert.equal(missingRoot.error.code, ERROR_CODES.WORKSPACE_REQUIRED);

    // dispatch 归一化为 single Case
    const d1 = await service.call({
      op: 'dispatch',
      input: {
        requestId: 'req-d-1',
        projectPath: repoA,
        profile: 'worker',
        prompt: '在 repoA 执行单发任务',
      },
    });
    assert.equal(d1.ok, true);
    assert.ok(d1.data.caseId && d1.data.runId);
    await caseEngine.waitForIdle();

    // open_board / board_list / board_detail / query 10 视图
    const openBoard = await service.call({ op: 'open_board', input: {} });
    assert.equal(openBoard.ok, true);
    assert.equal(openBoard.data.cases.length, 1);

    const bList = await service.call({ op: 'board_list', input: { scope: 'all' } });
    assert.equal(bList.ok, true);
    assert.equal(bList.data.runs.length, 1);

    const bDetail = await service.call({ op: 'board_detail', input: { caseId: d1.data.caseId } });
    assert.equal(bDetail.ok, true);
    assert.equal(bDetail.data.id, d1.data.caseId);

    const projQ = await service.call({
      op: 'query',
      input: { view: 'projects', includeActivity: true, includeWorkers: true },
    });
    assert.equal(projQ.ok, true);
    assert.equal(projQ.data.projects.length, 1);
    assert.ok('activeRunCount' in projQ.data.projects[0]);
    assert.ok('activeCaseCount' in projQ.data.projects[0]);
    assert.ok('waitingCaseCount' in projQ.data.projects[0]);

    const cStatus = await service.call({ op: 'query', input: { view: 'case_status', caseId: d1.data.caseId } });
    assert.equal(cStatus.ok, true);
    assert.equal(cStatus.data.state, 'closed');

    const cDetail = await service.call({ op: 'query', input: { view: 'case_detail', caseId: d1.data.caseId, projection: 'full' } });
    assert.equal(cDetail.ok, true);

    const cList = await service.call({ op: 'query', input: { view: 'case_list', template: 'single' } });
    assert.equal(cList.ok, true);
    assert.equal(cList.data.cases.length, 1);

    // 歧义 legacy projectId 必须返回 WORKSPACE_AMBIGUOUS
    const dupA = store.startCase({
      input: { requestId: 'dup-a', purpose: 'research', profile: 'gpt-expert', projectPath: repoA, prompt: 'a' },
      kind: 'dispatch',
      project: { projectId: 'dup', root: repoA },
    });
    const dupB = store.startCase({
      input: { requestId: 'dup-b', purpose: 'research', profile: 'gpt-expert', projectPath: repoB, prompt: 'b' },
      kind: 'dispatch',
      project: { projectId: 'dup', root: repoB },
    });
    await assert.rejects(
      () => workspaceEngine.resolveWorkspace({ projectId: 'dup' }),
      (err) => err instanceof ContractError && err.code === ERROR_CODES.WORKSPACE_AMBIGUOUS,
    );
    // 清理夹具运行，确保随后测试排空允许 waitingCases 存在
    store.settleRun({ runId: dupA.runs[0].id, instanceId: 'inst-ws-1', status: 'completed' });
    store.settleRun({ runId: dupB.runs[0].id, instanceId: 'inst-ws-1', status: 'completed' });

    // open_scene 支持 caseId
    const sceneRes = await service.call({ op: 'open_scene', input: { caseId: d1.data.caseId } });
    assert.equal(sceneRes.ok, true);
    assert.equal(sceneRes.data.scene.opened, true);

    // 排空允许 waitingCases 存在
    const waitingCase = await service.call({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-wait-case',
        template: 'consult',
        projectPath: repoA,
        brief: '等待人工测试',
        members: [{ id: 'm1', profile: 'gpt-expert' }],
      },
    });
    assert.equal(waitingCase.ok, true);
    await caseEngine.waitForIdle();
    const health = service.getHealthCounts();
    assert.equal(health.waitingCases, 1);
    const drainRes = await service.drain({ ifInstanceId: 'inst-ws-1' });
    assert.equal(drainRes.draining, true);
    assert.equal(drainRes.waitingCases, 1);
  } finally {
    await service.disposeAll();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
