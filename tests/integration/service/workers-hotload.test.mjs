// Sidecar Service Worker 热读、槽位改绑、探测缓存与热改绑幂等重放集成测试（零静态 Fake capabilities 漂移）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createIpcClient } from '../../../src/mcp/ipc-client.mjs';
import { ERROR_CODES } from '../../../src/shared/contract.mjs';
import { buildEffectiveWorkerRegistry, parseWorkersConfig } from '../../../src/shared/workers.mjs';
import { startIpc } from '../../../src/sidecar/ipc.mjs';
import { createCodexProbeCache, createWorkersHotLoader } from '../../../src/sidecar/workers.mjs';
import { makeActor } from '../../support/builders.mjs';
import { delay, withTempDir } from '../../support/env.mjs';
import { createGate } from '../../support/gate.mjs';
import { createServiceHarness } from '../../support/harness/service.mjs';

const ROOT_1 = makeActor({ subject: 'app-root:conv-boundary-1', conversationId: 'conv-boundary-1', projectIds: ['proj-1'] });
const BOARD_1 = makeActor({ subject: 'app-board:conv-boundary-1', conversationId: 'conv-boundary-1', projectIds: ['proj-1'] });

test('1. 驱动不可用与禁用槽位拒报：disabled 优先 INVALID_INPUT、codex 不可用报 UNSUPPORTED 零脏 Run、ACP 不受影响', async (t) => {
  let gptStarts = 0;
  let acpStarts = 0;
  const adapters = {
    'codex-gpt': {
      probe: async () => ({ id: 'codex-gpt', available: false, reason: 'executable_not_found', warnings: ['codex_not_installed'] }),
      onStart: async (_spec, _ctx, { finish }) => {
        gptStarts += 1;
        finish({ status: 'completed' });
      },
    },
    'agy-acp': {
      onStart: async (_spec, _ctx, { finish }) => {
        acpStarts += 1;
        finish({ status: 'completed' });
      },
    },
  };
  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-nogpt-',
    instanceId: 'inst-nogpt',
    adapters,
    serviceOpts: { codexAvailable: false },
  });
  const disabledH = createServiceHarness(t, {
    prefix: 'ovsr-svc-disgpt-',
    instanceId: 'inst-disgpt',
    adapters,
    workersState: buildEffectiveWorkerRegistry(
      parseWorkersConfig({ schemaVersion: 1, revision: 1, slots: { 'gpt-expert': { enabled: false } } }),
      { source: 'file' },
    ),
    serviceOpts: { codexAvailable: false },
  });

  const projRes = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeWorkers: true } });
  assert.equal(projRes.ok, true);
  assert.equal(projRes.data.workers.find((w) => w.id === 'gpt-expert').available, false);

  const disabledRes = await disabledH.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-dis', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' },
  });
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.error.code, ERROR_CODES.INVALID_INPUT);

  const noGptRes = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-nogpt', projectId: 'proj-1', profile: 'gpt-expert', prompt: 'hi' },
  });
  assert.equal(noGptRes.ok, false);
  assert.equal(noGptRes.error.code, ERROR_CODES.UNSUPPORTED);
  assert.equal(gptStarts, 0);
  assert.equal(h.store.listRuns({}).runs.length, 0);

  const acpRes = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'req-acp-ok', projectId: 'proj-1', purpose: 'research', profile: 'worker', prompt: 'go' },
  });
  assert.equal(acpRes.ok, true);
  await h.assertIdle();
  assert.equal(acpStarts, 1);

  const removedParam = await h.call({
    actor: ROOT_1,
    op: 'query',
    input: { view: 'projects', includeActivity: true, worktreeForProjectId: 'proj-1' },
  });
  assert.equal(removedParam.ok, false);
  assert.equal(removedParam.error.code, ERROR_CODES.INVALID_INPUT);
});

test('2. 内置槽位改绑 3 驱动 + driverPriority 排序/alternatives/禁静默换档 + 坏配置隔离', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-svc-rebind-');
  const workersPath = path.join(dataDir, 'workers.json');
  const startedSpecs = [];
  let hermesAvailable = true;

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-rebind-svc-',
    adapters: {
      'agy-acp': {
        onStart: async (spec, _ctx, { finish }) => {
          startedSpecs.push({ driver: 'agy-acp', runId: spec.runId });
          finish({ status: 'completed' });
        },
      },
      'codex-gpt': {
        onStart: async (spec, _ctx, { finish }) => {
          startedSpecs.push({ driver: 'codex-gpt', runId: spec.runId });
          finish({ status: 'completed' });
        },
      },
      'hermes-acp': {
        probe: async () => ({
          id: 'hermes-acp',
          available: hermesAvailable,
          reason: hermesAvailable ? null : 'executable_not_found',
          warnings: hermesAvailable ? [] : ['hermes_not_installed'],
        }),
        onStart: async (spec, _ctx, { finish }) => {
          startedSpecs.push({ driver: 'hermes-acp', runId: spec.runId });
          finish({ status: 'completed' });
        },
      },
    },
    serviceOpts: {
      dataDir,
      probeCodex: async () => ({ exe: 'C:\\codex.exe', timedOut: false, indeterminate: false, error: null }),
      probeHermes: async () => ({
        available: hermesAvailable,
        exe: hermesAvailable ? 'C:\\hermes.exe' : null,
        reason: hermesAvailable ? null : 'executable_not_found',
        warnings: hermesAvailable ? [] : ['hermes_not_installed'],
      }),
    },
    engineOpts: { dataDir },
  });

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

  const proj = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeWorkers: true } });
  assert.equal(proj.ok, true);
  assert.deepEqual(proj.data.driverPriority, ['hermes-acp', 'codex-gpt', 'agy-acp']);
  assert.deepEqual(proj.data.workers.map((w) => w.id), ['worker', 'heavy-worker', 'agy-expert', 'gpt-expert']);

  const dHermes = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rb-svc-h1', projectId: 'proj-1', profile: 'worker', purpose: 'review', isolation: 'direct', prompt: 'Hermes 复核' },
  });
  assert.equal(dHermes.ok, true);
  const dHermesBadImg = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rb-svc-h-bad-img', projectId: 'proj-1', profile: 'worker', imagePaths: ['a.png'], prompt: '图片' },
  });
  assert.equal(dHermesBadImg.ok, false);
  assert.equal(dHermesBadImg.error.code, ERROR_CODES.INVALID_INPUT);

  const dGpt = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rb-svc-g1', projectId: 'proj-1', profile: 'heavy-worker', threadId: 'thr-hw-1', prompt: 'GPT 续聊' },
  });
  assert.equal(dGpt.ok, true);
  for (const badInput of [
    { requestId: 'rb-svc-g-bad-impl', projectId: 'proj-1', profile: 'heavy-worker', purpose: 'implement', prompt: '改写' },
    { requestId: 'rb-svc-g-bad-iso', projectId: 'proj-1', profile: 'heavy-worker', isolation: 'direct', prompt: '隔离' },
  ]) {
    const res = await h.call({ actor: ROOT_1, op: 'dispatch', input: badInput });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, ERROR_CODES.INVALID_INPUT);
  }

  const dAgy = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rb-svc-a1', projectId: 'proj-1', profile: 'gpt-expert', purpose: 'implement', isolation: 'direct', imagePaths: ['a.png'], prompt: 'AGY 改图' },
  });
  assert.equal(dAgy.ok, true);
  const dAgyBadThr = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rb-svc-a-bad-thr', projectId: 'proj-1', profile: 'gpt-expert', threadId: 'thr-1', prompt: '续聊' },
  });
  assert.equal(dAgyBadThr.ok, false);
  assert.equal(dAgyBadThr.error.code, ERROR_CODES.INVALID_INPUT);

  const caseSingleBadThr = await h.call({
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

  await h.assertIdle({ timeoutMs: 8000 });
  assert.equal(startedSpecs.find((s) => s.runId === dHermes.data.runId)?.driver, 'hermes-acp');
  assert.equal(startedSpecs.find((s) => s.runId === dGpt.data.runId)?.driver, 'codex-gpt');
  assert.equal(startedSpecs.find((s) => s.runId === dAgy.data.runId)?.driver, 'agy-acp');

  hermesAvailable = false;
  const beforeFailCount = startedSpecs.length;
  const failRes = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'rb-svc-h-fail', projectId: 'proj-1', profile: 'worker', purpose: 'research', prompt: '应当诚实报错' },
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.error.code, ERROR_CODES.UNSUPPORTED);
  assert.deepEqual(failRes.error.alternatives, ['codex-gpt', 'agy-acp']);
  assert.equal(startedSpecs.length, beforeFailCount, '严禁按 driverPriority 自动降级换档');

  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 2,
      revision: 3,
      driverPriority: ['bad-drv'],
      slots: { worker: { adapter: 'bad-drv' }, 'heavy-worker': { adapter: 'codex-gpt' } },
    }),
    'utf8',
  );
  const projWarn = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeWorkers: true } });
  assert.equal(projWarn.ok, true);
  assert.deepEqual(projWarn.data.driverPriority, ['agy-acp', 'codex-gpt', 'hermes-acp']);
  assert.equal(projWarn.data.workers.find((w) => w.id === 'worker').adapter, 'agy-acp');
  assert.equal(projWarn.data.workers.find((w) => w.id === 'heavy-worker').adapter, 'codex-gpt');
  assert.ok(Array.isArray(projWarn.data.workerWarnings) && projWarn.data.workerWarnings.length >= 2);
});

test('3. 看板与目录查询共享 Worker 热读及 TTL 探测缓存：不伪造 available=true、后装感知与异常暴露', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-svc-board-probe-');
  const workersPath = path.join(dataDir, 'workers.json');
  let nowMs = 1_000_000;
  let codexInstalled = false;
  let codexProbeShouldThrow = false;
  let codexProbeCalls = 0;
  let hermesInstalled = false;
  let hermesProbeCalls = 0;
  const firstCodexProbeGate = createGate();

  const h = createServiceHarness(t, {
    prefix: 'ovsr-svc-probe-h-',
    serviceOpts: {
      dataDir,
      clock: () => nowMs,
      probeCodex: async () => {
        codexProbeCalls += 1;
        if (codexProbeCalls === 1) await firstCodexProbeGate.hold();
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
  h.registerBeforeDispose(() => firstCodexProbeGate.release());
  const staticH = createServiceHarness(t, { prefix: 'ovsr-svc-static-unprobed-', instanceId: 'inst-static-unprobed' });

  const staticBoard = await staticH.call({ actor: ROOT_1, op: 'open_board', input: {} });
  assert.equal(staticBoard.ok, true);
  assert.equal(staticBoard.data.workers.find((w) => w.id === 'gpt-expert').available, false);

  const warmupTask = h.service.probeCodexAvailability();
  await firstCodexProbeGate.entered;
  const firstBoardPromise = h.call({ actor: ROOT_1, op: 'open_board', input: {} });
  await delay(15);
  assert.equal(codexProbeCalls, 1, '首次 open_board 必须复用在途单飞探测');
  firstCodexProbeGate.release();
  await warmupTask;
  const firstBoard = await firstBoardPromise;
  assert.equal(firstBoard.ok, true);
  assert.equal(firstBoard.data.workers.find((w) => w.id === 'gpt-expert').available, false);

  nowMs += 3_000;
  const cachedList = await h.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
  const cachedProj = await h.call({ actor: ROOT_1, op: 'query', input: { view: 'projects', includeWorkers: true } });
  assert.equal(cachedList.data.workers.find((w) => w.id === 'gpt-expert').available, false);
  assert.equal(cachedProj.data.workers.find((w) => w.id === 'gpt-expert').available, false);
  assert.equal(codexProbeCalls, 1, '5s 失败 TTL 内不得重复探测 Codex');
  assert.equal(hermesProbeCalls, 0, '未启用 hermes-acp 槽位时不得触发 Hermes 探测');

  codexInstalled = true;
  fs.writeFileSync(workersPath, JSON.stringify({ schemaVersion: 2, revision: 2, slots: { worker: { adapter: 'hermes-acp' } } }), 'utf8');
  nowMs += 2_500;
  const afterInstallList = await h.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
  assert.equal(afterInstallList.data.workersRevision, 2);
  assert.equal(afterInstallList.data.workers.find((w) => w.id === 'gpt-expert').available, true);
  assert.equal(afterInstallList.data.workers.find((w) => w.id === 'worker').adapter, 'hermes-acp');
  assert.equal(afterInstallList.data.workers.find((w) => w.id === 'worker').available, false);
  assert.equal(codexProbeCalls, 2);
  assert.equal(hermesProbeCalls, 1);

  nowMs += 3_000;
  const hermesCached = await h.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
  assert.equal(hermesCached.data.workers.find((w) => w.id === 'worker').available, false);
  assert.equal(hermesProbeCalls, 1);

  hermesInstalled = true;
  nowMs += 2_500;
  const afterHermes = await h.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
  assert.equal(afterHermes.data.workers.find((w) => w.id === 'worker').available, true);
  assert.equal(codexProbeCalls, 2);
  assert.equal(hermesProbeCalls, 2);

  nowMs += 30_000;
  const warmBoard = await h.call({ actor: ROOT_1, op: 'open_board', input: {} });
  assert.equal(warmBoard.data.workers.find((w) => w.id === 'gpt-expert').available, true);
  assert.equal(warmBoard.data.workers.find((w) => w.id === 'worker').available, true);
  assert.equal(codexProbeCalls, 2);
  assert.equal(hermesProbeCalls, 2);

  codexProbeShouldThrow = true;
  nowMs += 31_000;
  const errBoard = await h.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } });
  assert.equal(errBoard.data.workers.find((w) => w.id === 'gpt-expert').available, false);
  assert.ok(errBoard.data.workerWarnings.some((w) => w.includes('Codex 探测未能确认') && w.includes('EACCES')));
  assert.equal(codexProbeCalls, 3);
});

test('4. 慢 Hermes 探测不阻断看板与 IPC：未配置跳过、已配置有界超时返 ETIMEDOUT 告警且可 drain', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-svc-slow-hermes-');
  const workersPath = path.join(dataDir, 'workers.json');
  const instanceId = 'inst-slow-hermes';
  let hermesProbeCalls = 0;
  const slowProbeGate = createGate();

  const h = createServiceHarness(t, {
    instanceId,
    serviceOpts: {
      dataDir,
      probeCodex: async () => ({ exe: 'C:\\codex.exe', timedOut: false, indeterminate: false, error: null }),
      probeHermes: async () => {
        hermesProbeCalls += 1;
        await slowProbeGate.hold();
        return { available: false, exe: null, reason: 'executable_not_found', warnings: ['hermes_not_installed'] };
      },
    },
    engineOpts: { dataDir },
  });

  const ipc = await startIpc({ dataDir, instanceId, service: h.service, idleTimeoutMs: 60_000, onDrainComplete: () => {} });
  try {
    const client = createIpcClient({ dataDir, lazyStart: false });

    const t0 = Date.now();
    const [noHermesOpen, noHermesList] = await Promise.all([
      client.call({ actor: ROOT_1, op: 'open_board', input: {} }),
      client.call({ actor: BOARD_1, op: 'board_list', input: { scope: 'all' } }),
    ]);
    assert.ok(Date.now() - t0 < 1_500);
    assert.equal(noHermesOpen.ok, true);
    assert.equal(noHermesList.ok, true);
    assert.equal(hermesProbeCalls, 0);

    fs.writeFileSync(workersPath, JSON.stringify({ schemaVersion: 2, revision: 2, slots: { worker: { adapter: 'hermes-acp' } } }), 'utf8');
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
      assert.ok(res.data.workerWarnings.some((w) => w.includes('Hermes CLI 探测失败') && w.includes('ETIMEDOUT')));
    }
    assert.equal((await h.drain({ ifInstanceId: instanceId })).draining, true);
  } finally {
    slowProbeGate.release();
    await ipc.close();
  }
});

test('5. workers.json 单飞热读、坏预设隔离、Codex 缓存失效、历史快照不漂移与 case(resume) 热读刷新', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-svc-workers-hot-');
  const workersPath = path.join(dataDir, 'workers.json');
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 1,
      revision: 1,
      presets: [
        { id: 'custom-fast', label: '快槽', adapter: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'low', enabled: true },
        { id: 'custom-bad-model', label: '坏槽', adapter: 'agy-acp', model: '', effort: 'bad' },
        { id: 'custom-dup-case', label: '重1', adapter: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'low' },
        { id: 'CUSTOM-DUP-CASE', label: '重2', adapter: 'agy-acp', model: 'gemini-4-hydrogen', effort: 'low' },
      ],
    }),
    'utf8',
  );
  let readFileCalls = 0;
  const wrappedFs = {
    ...fs,
    promises: {
      stat: (p) => fs.promises.stat(p),
      readFile: async (p, enc) => {
        readFileCalls += 1;
        await delay(20);
        return fs.promises.readFile(p, enc);
      },
    },
  };
  const hotLoader = createWorkersHotLoader({ dataDir, fsImpl: wrappedFs });
  const [st1, st2, st3] = await Promise.all([hotLoader.refresh(), hotLoader.refresh(), hotLoader.refresh()]);
  assert.equal(readFileCalls, 1, '同轮并发 refresh 应单飞合并为 1 次文件读取');
  assert.equal(st1, st2);
  assert.equal(st2, st3);
  assert.equal(st1.byId['custom-fast']?.label, '快槽');
  assert.equal(st1.byId['custom-bad-model'], undefined);
  assert.equal(st1.byId['custom-dup-case'], undefined);
  assert.ok(st1.warnings.length >= 2);
  assert.equal(st1.byId.worker?.enabled, true);

  let clockMs = 1_000_000;
  let probeCalls = 0;
  let codexInstalled = false;
  const codexCache = createCodexProbeCache({
    now: () => clockMs,
    probeCodex: async () => {
      probeCalls += 1;
      return codexInstalled ? { exe: 'C:\\codex.exe' } : { exe: null };
    },
  });
  const [p1, p2] = await Promise.all([codexCache.probe(), codexCache.probe()]);
  assert.equal(p1.codexAvailable, false);
  assert.equal(p2.codexAvailable, false);
  assert.equal(probeCalls, 1);
  clockMs += 4_000;
  assert.equal((await codexCache.probe()).codexAvailable, false);
  assert.equal(probeCalls, 1);
  codexInstalled = true;
  clockMs += 2_000;
  assert.equal((await codexCache.probe()).codexAvailable, true);
  assert.equal(probeCalls, 2);
  clockMs += 50_000;
  assert.equal((await codexCache.probe()).codexAvailable, true);
  assert.equal(probeCalls, 2);
  codexCache.invalidate();
  codexInstalled = false;
  assert.equal((await codexCache.probe()).codexAvailable, false);
  assert.equal(probeCalls, 3);

  const acpHold = createGate();
  const h = createServiceHarness(t, {
    instanceId: 'inst-hot-svc',
    adapters: {
      'codex-gpt': {},
      'agy-acp': {
        onStart: async (spec, _ctx, { finish, setStop }) => {
          setStop(() => acpHold.release({ status: 'cancelled', reason: 'stop' }));
          await acpHold.hold();
          finish({ status: 'completed', reason: 'completed', binding: { acpSessionId: `s-${spec.runId}` } });
        },
      },
    },
    serviceOpts: {
      dataDir,
      probeCodex: async () => ({ exe: 'fake-codex.exe', timedOut: false, indeterminate: false, error: null }),
    },
    engineOpts: { dataDir },
  });
  h.registerBeforeDispose(() => acpHold.release());

  const actor = makeActor({ subject: 'desktop:1', conversationId: 'conv-hot', projectIds: ['proj-1'] });
  const d1 = await h.call({
    actor,
    op: 'dispatch',
    input: { requestId: 'req-hot-r1', projectPath: h.projRoot, purpose: 'research', profile: 'custom-fast', prompt: 'first' },
  });
  assert.equal(d1.ok, true);
  const c1 = await h.call({
    actor,
    op: 'case',
    input: {
      action: 'start',
      requestId: 'req-hot-c1',
      projectPath: h.projRoot,
      template: 'salon',
      title: '热更测试委托',
      brief: '测试冻结快照',
      startMode: 'blind_parallel',
      maxRuns: 4,
      members: [
        { id: 'alpha', alias: 'Alpha', profile: 'custom-fast', purpose: 'research', access: 'read' },
        { id: 'beta', alias: 'Beta', profile: 'worker', purpose: 'research', access: 'read' },
      ],
    },
  });
  assert.equal(c1.ok, true);

  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 1,
      revision: 2,
      presets: [{ id: 'custom-fast', label: '新快槽', adapter: 'agy-acp', model: 'gemini-4-carbon', effort: 'high', enabled: true }],
    }),
    'utf8',
  );
  const qWorkers = await h.call({ actor, op: 'query', input: { view: 'projects', includeWorkers: true } });
  assert.equal(qWorkers.ok, true);
  assert.equal(qWorkers.data.workersRevision, 2);
  assert.equal(qWorkers.data.workers.find((w) => w.id === 'custom-fast')?.label, '新快槽');

  const frozenRun = h.store.getRun(d1.data.runId);
  assert.equal(frozenRun.execution?.label, '快槽');
  assert.equal(frozenRun.execution?.model, 'gemini-4-hydrogen');
  assert.equal(frozenRun.execution?.registryRevision, 1);

  const alphaRun = h.store.getCase(c1.data.caseId).runs.find((r) => r.memberId === 'alpha');
  assert.equal(alphaRun.execution?.label, '快槽');
  assert.equal(alphaRun.execution?.model, 'gemini-4-hydrogen');
  assert.equal(alphaRun.execution?.registryRevision, 1);

  // case(resume) 调用前也须热读刷新 workers.json
  const paused = await h.call({
    actor,
    op: 'case',
    input: { action: 'pause', requestId: 'req-hot-pause', caseId: c1.data.caseId, expectedRevision: 1, reason: 'ask_human' },
  });
  assert.equal(paused.ok, true);
  fs.writeFileSync(
    workersPath,
    JSON.stringify({
      schemaVersion: 1,
      revision: 3,
      presets: [{ id: 'custom-fast', label: '已禁用快槽', adapter: 'agy-acp', model: 'gemini-4-carbon', effort: 'high', enabled: false }],
    }),
    'utf8',
  );
  const resumed = await h.call({
    actor,
    op: 'case',
    input: { action: 'resume', requestId: 'req-hot-resume', caseId: c1.data.caseId, expectedRevision: 2, next: 'continue', message: '继续推演' },
  });
  assert.equal(resumed.ok, true);
  assert.equal(h.service.getWorkersState().revision, 3, 'case(resume) 必须先热读刷新 workers.json');
  assert.equal(h.service.getWorkersState().byId['custom-fast']?.enabled, false);
});

test('6. B1 & B3：dispatch 热改绑后幂等重放命中原回执、同号篡改报 CONFLICT，非 codex-gpt 拒 ephemeral: false', async (t) => {
  const dataDir = withTempDir(t, 'ovsr-svc-b1-replay-');
  const workersPath = path.join(dataDir, 'workers.json');
  const writeWorkers = (cfg) => fs.writeFileSync(workersPath, JSON.stringify(cfg, null, 2), 'utf8');
  writeWorkers({ schemaVersion: 2, revision: 1, slots: { worker: { adapter: 'codex-gpt' } } });

  let startedCount = 0;
  const recordErrors = [];
  const makeBoundStart = (prefix) => async (spec, ctx, { finish }) => {
    startedCount += 1;
    try {
      await ctx.record({ type: 'bound', binding: prefix === 'th' ? { threadId: `th-${spec.runId}` } : { sessionId: `${prefix}-${spec.runId}` } });
    } catch (err) {
      recordErrors.push(err);
    }
    finish({ status: 'completed', reportText: `${prefix} ok` });
  };

  const h = createServiceHarness(t, {
    instanceId: 'inst-b1',
    adapters: {
      'codex-gpt': { onStart: makeBoundStart('th') },
      'agy-acp': { onStart: makeBoundStart('s') },
      'hermes-acp': { onStart: makeBoundStart('h') },
    },
    serviceOpts: {
      dataDir,
      probeCodex: async () => ({ exe: 'fake-codex.exe', timedOut: false, indeterminate: false, error: null }),
      probeHermes: async () => ({ available: true, exe: 'fake-hermes.exe', reason: null, warnings: [] }),
    },
    engineOpts: { dataDir },
  });

  const t1ThrInput = { requestId: 'b1-gpt-thr', projectId: 'proj-1', profile: 'worker', threadId: 'th-orig-1', prompt: '续聊' };
  const t1EphInput = { requestId: 'b1-gpt-eph', projectId: 'proj-1', profile: 'worker', ephemeral: false, prompt: '非临时' };
  const t1OmitInput = { requestId: 'b1-gpt-omit', projectId: 'proj-1', profile: 'worker', prompt: '默认目的' };

  const r1 = await h.call({ actor: ROOT_1, op: 'dispatch', input: t1ThrInput });
  assert.equal(r1.ok, true);
  await h.assertIdle();
  const r2 = await h.call({ actor: ROOT_1, op: 'dispatch', input: t1EphInput });
  assert.equal(r2.ok, true);
  await h.assertIdle();
  const r3 = await h.call({ actor: ROOT_1, op: 'dispatch', input: t1OmitInput });
  assert.equal(r3.ok, true);
  await h.assertIdle();
  const afterT1Count = startedCount;

  writeWorkers({ schemaVersion: 2, revision: 2, slots: { worker: { adapter: 'agy-acp', model: 'gemini-helium', effort: 'high' } } });
  const rep1 = await h.call({ actor: ROOT_1, op: 'dispatch', input: t1ThrInput });
  const rep2 = await h.call({ actor: ROOT_1, op: 'dispatch', input: t1EphInput });
  const rep3 = await h.call({ actor: ROOT_1, op: 'dispatch', input: t1OmitInput });
  assert.deepEqual(rep1.data, r1.data);
  assert.deepEqual(rep2.data, r2.data);
  assert.deepEqual(rep3.data, r3.data);
  assert.equal(startedCount, afterT1Count);

  for (const tampered of [
    { ...t1OmitInput, prompt: '被篡改' },
    { ...t1ThrInput, threadId: 'th-tampered' },
    { ...t1OmitInput, purpose: 'implement' },
  ]) {
    const res = await h.call({ actor: ROOT_1, op: 'dispatch', input: tampered });
    assert.equal(res.ok, false);
    assert.equal(res.error.code, ERROR_CODES.REQUEST_CONFLICT);
  }

  const rejectAgyEphFalse = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'b3-agy-eph-false', projectId: 'proj-1', profile: 'worker', ephemeral: false, prompt: '拒收' },
  });
  assert.equal(rejectAgyEphFalse.ok, false);
  assert.equal(rejectAgyEphFalse.error.code, ERROR_CODES.INVALID_INPUT);

  const t1AgyInput = {
    requestId: 'b1-agy-impl',
    projectId: 'proj-1',
    profile: 'worker',
    purpose: 'implement',
    isolation: 'direct',
    scope: ['src/'],
    prompt: '修改代码',
  };
  const rAgy = await h.call({ actor: ROOT_1, op: 'dispatch', input: t1AgyInput });
  assert.equal(rAgy.ok, true);
  await h.assertIdle();
  const afterAgyCount = startedCount;

  writeWorkers({ schemaVersion: 2, revision: 3, slots: { worker: { adapter: 'hermes-acp' } } });
  const rejectHermesEphFalse = await h.call({
    actor: ROOT_1,
    op: 'dispatch',
    input: { requestId: 'b3-hermes-eph-false', projectId: 'proj-1', profile: 'worker', ephemeral: false, prompt: '拒收' },
  });
  assert.equal(rejectHermesEphFalse.ok, false);
  assert.equal(rejectHermesEphFalse.error.code, ERROR_CODES.INVALID_INPUT);

  writeWorkers({ schemaVersion: 2, revision: 4, slots: { worker: { adapter: 'codex-gpt' } } });
  const repAgy = await h.call({ actor: ROOT_1, op: 'dispatch', input: t1AgyInput });
  assert.deepEqual(repAgy.data, rAgy.data);
  assert.equal(startedCount, afterAgyCount);

  const badScope = await h.call({ actor: ROOT_1, op: 'dispatch', input: { ...t1AgyInput, scope: ['docs/'] } });
  assert.equal(badScope.ok, false);
  assert.equal(badScope.error.code, ERROR_CODES.REQUEST_CONFLICT);
  assert.deepEqual(recordErrors, []);
});
