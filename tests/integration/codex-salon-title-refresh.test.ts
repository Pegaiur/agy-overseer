// tests/integration/codex-salon-title-refresh.test.ts — Codex 沙龙盲写 seed 转公开轮补刷真实主题标题（10 项契约与竞态回归）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  CODEX_APP_SERVER_ARGS,
  CODEX_RESERVED_BINDING_KEYS,
  DriverRegistry,
  createCodexGptDriver,
  createFakeDriver,
  filterCodexSessionMeta,
} from '@ovsr/drivers';
import { CaseEngine, SidecarService, resolveRunThreadTitle } from '@ovsr/sidecar';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX_SCRIPT = path.resolve(__dirname, '..', 'support', 'fake-codex-server.ts');

interface RecordedLog {
  readonly methods: string[];
  readonly paramsByMethod: Record<string, Array<Record<string, unknown>>>;
}

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function readLog(logPath: string): RecordedLog {
  if (!fs.existsSync(logPath)) return { methods: [], paramsByMethod: {} };
  return JSON.parse(fs.readFileSync(logPath, 'utf8')) as RecordedLog;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`等待超时（${timeoutMs}ms）：${label}`);
}

function createDynamicCodexDriver(params: {
  readonly dir: string;
  readonly counter: { n: number };
  readonly logs: string[];
  readonly scenarioForCall: (callIdx: number, logPath: string) => Record<string, unknown>;
}) {
  return createCodexGptDriver({
    buildSpawnSpec: ({ defaultArgs, env, mode }) => {
      assert.deepEqual(defaultArgs, CODEX_APP_SERVER_ARGS);
      if (mode !== 'main') {
        const probeScenarioPath = path.join(params.dir, 'codex-probe-scenario.json');
        if (!fs.existsSync(probeScenarioPath)) {
          fs.writeFileSync(probeScenarioPath, JSON.stringify({}), 'utf8');
        }
        return {
          command: process.execPath,
          args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
          env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: probeScenarioPath },
        };
      }
      params.counter.n += 1;
      const callIdx = params.counter.n;
      const logPath = path.join(params.dir, `codex-call-${callIdx}.json`);
      params.logs.push(logPath);
      const scenarioPath = path.join(params.dir, `codex-scenario-${callIdx}.json`);
      fs.writeFileSync(
        scenarioPath,
        JSON.stringify({ ...params.scenarioForCall(callIdx, logPath), logPath }),
        'utf8',
      );
      return {
        command: process.execPath,
        args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
        env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: scenarioPath },
      };
    },
  });
}

async function setupSalonEnv(params: {
  readonly prefix: string;
  readonly scenarioForCall: (callIdx: number, logPath: string) => Record<string, unknown>;
}) {
  const dir = withTempDir(params.prefix);
  const repoDir = path.join(dir, 'repo');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'signals');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(signalsDir, { recursive: true });

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);
  const counter = { n: 0 };
  const logs: string[] = [];
  const codex = createDynamicCodexDriver({
    dir,
    counter,
    logs,
    scenarioForCall: params.scenarioForCall,
  });
  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    capabilities: { stop: 'process' },
    defaultScript: { autoSettle: false },
  });
  const drivers = new DriverRegistry();
  drivers.registerAdapter(codex);
  drivers.registerAdapter(fakeAgy);
  const engine = new CaseEngine({
    instanceId: `inst-${params.prefix}`,
    store,
    drivers,
    signals,
    runsDir,
  });
  const service = new SidecarService({ engine, store, drivers, runsDir });

  const cleanup = async () => {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  };

  return { dir, repoDir, runsDir, store, codex, fakeAgy, engine, service, logs, cleanup };
}

function salonMembers(m1Extra: Record<string, unknown> = {}) {
  return [
    {
      id: 'm1',
      alias: '架构师甲',
      profile: 'gpt-expert',
      adapter: 'codex-gpt',
      role: 'peer',
      access: 'read',
      purpose: 'consult',
      ...m1Extra,
    },
    {
      id: 'm2',
      alias: '评审员乙',
      profile: 'worker',
      adapter: 'agy-acp',
      role: 'peer',
      access: 'read',
      purpose: 'consult',
    },
  ];
}

function settleAgy(
  fakeAgy: ReturnType<typeof createFakeDriver>,
  runId: string,
  outcome: { readonly status: 'completed' | 'failed'; readonly reason?: string; readonly reportText?: string },
) {
  const ctrl = fakeAgy.getController(runId)!;
  assert.ok(ctrl, `missing fake agy controller for ${runId}`);
  ctrl.settle(outcome);
}

function memberRuns(store: Awaited<ReturnType<typeof openStore>>, caseId: string, memberId: string) {
  return store
    .queryCaseDetailAllPosts(caseId, { viewer: 'internal_gather' })!
    .runs.filter((r) => r.memberId === memberId)
    .map((r) => store.queryRunDetail(r.runId, 'internal_gather')!);
}

async function startSalonCase(
  env: Awaited<ReturnType<typeof setupSalonEnv>>,
  opts: {
    readonly requestId: string;
    readonly title: string;
    readonly maxRounds?: number;
    readonly maxRuns?: number;
    readonly m1Extra?: Record<string, unknown>;
  },
): Promise<{ caseId: string; runIds: [string, string] }> {
  return (await env.service.handleCall({
    op: 'case',
    input: {
      action: 'open',
      requestId: opts.requestId,
      policy: 'round_robin',
      blind: true,
      title: opts.title,
      brief: '机密盲写简报',
      projectPath: env.repoDir,
      maxRounds: opts.maxRounds ?? 4,
      maxRuns: opts.maxRuns ?? 8,
      members: salonMembers(opts.m1Extra),
    },
  })) as { caseId: string; runIds: [string, string] };
}

async function stopTrailingAgy(
  env: Awaited<ReturnType<typeof setupSalonEnv>>,
  caseId: string,
  idx: number,
) {
  const agyRun = memberRuns(env.store, caseId, 'm2')[idx];
  if (!agyRun) return;
  await waitFor(() => Boolean(env.fakeAgy.getController(agyRun.runId)), `m2 idx=${idx} spawned`);
  settleAgy(env.fakeAgy, agyRun.runId, { status: 'failed', reason: 'done_test' });
  await waitFor(() => env.store.queryCaseStatus(caseId)?.state === 'waiting', 'waiting');
}

test('1 & 2. salon_blind seed 补刷真实主题标题（含 R1 命名失败仍落 blind_placeholder 并在 R2 补救，R3 不重复改名）', async () => {
  for (const failR1Name of [false, true]) {
    const env = await setupSalonEnv({
      prefix: failR1Name ? 'ovsr-title-r1fail-' : 'ovsr-title-happy-',
      scenarioForCall: (callIdx) => {
        if (callIdx === 1) {
          return {
            startThreadId: 'thr-seed-1',
            turnStartId: 'turn-1',
            failThreadNameSet: failR1Name,
            agentItems: [{ id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'R1 blind draft' }],
          };
        }
        return {
          turnStartId: `turn-${callIdx}`,
          readTurns: [{ id: `turn-${callIdx - 1}`, status: 'completed' }],
          resumeObserved: {
            model: 'gpt-5-codex',
            reasoningEffort: 'high',
            ...(callIdx === 2 ? {} : { name: '公开架构讨论 · 架构师甲' }),
          },
          agentItems: [
            {
              id: `a-${callIdx}`,
              type: 'agentMessage',
              phase: 'final_answer',
              text: callIdx === 2 ? 'R2 public view' : 'R3 public view',
            },
          ],
        };
      },
    });
    try {
      const startRes = await startSalonCase(env, {
        requestId: `req-start-${failR1Name}`,
        title: '公开架构讨论',
      });
      const [m1R1, m2R1] = startRes.runIds;
      await waitFor(() => env.store.queryRunStatus(m1R1, 'internal_gather')?.status === 'completed', 'm1 R1 completed');
      await waitFor(() => Boolean(env.fakeAgy.getController(m2R1)), 'm2 R1 spawned');

      const r1Detail = env.store.queryRunDetail(m1R1, 'internal_gather')!;
      const expectedBlind = resolveRunThreadTitle({
        caseId: startRes.caseId,
        template: 'salon',
        memberId: 'm1',
        isBlindTurn: true,
      });
      assert.equal(expectedBlind, `OVSR · salon · ${startRes.caseId.replace(/^case-/, '').slice(0, 8)} · m1`);
      assert.equal(r1Detail.binding['threadTitleKind'], 'blind_placeholder');
      assert.equal(readLog(env.logs[0]!).paramsByMethod['thread/name/set']?.[0]?.['name'], expectedBlind);
      if (failR1Name) {
        assert.ok((r1Detail.result?.['warnings'] as string[]).includes('thread_name_set_failed'));
      }

      // 放行 m2 R1 完成，自动齐卷进入 R2 公开轮
      settleAgy(env.fakeAgy, m2R1, { status: 'completed', reportText: 'm2 blind view' });
      await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').filter((r) => r.status === 'completed').length === 2, 'm1 R2 completed');

      const m1R2 = memberRuns(env.store, startRes.caseId, 'm1')[1]!;
      assert.equal(m1R2.binding['threadTitleKind'], 'topic');
      assert.equal(m1R2.binding['resumedFromRunId'], m1R1);
      const r2Log = readLog(env.logs[1]!);
      assert.equal(r2Log.paramsByMethod['thread/name/set']?.length, 1);
      assert.equal(r2Log.paramsByMethod['thread/name/set']?.[0]?.['name'], '公开架构讨论 · 架构师甲');

      // 放行 m2 R2 完成，自动进入 R3 公开轮
      const m2R2 = memberRuns(env.store, startRes.caseId, 'm2')[1]!;
      await waitFor(() => Boolean(env.fakeAgy.getController(m2R2.runId)), 'm2 R2 spawned');
      settleAgy(env.fakeAgy, m2R2.runId, { status: 'completed', reportText: 'm2 R2 view' });
      await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').filter((r) => r.status === 'completed').length === 3, 'm1 R3 completed');

      const m1R3 = memberRuns(env.store, startRes.caseId, 'm1')[2]!;
      assert.equal(m1R3.binding['threadTitleKind'], undefined);
      assert.equal(readLog(env.logs[2]!).paramsByMethod['thread/name/set'], undefined, 'R3 不应重复改名');

      await stopTrailingAgy(env, startRes.caseId, 2);
    } finally {
      await env.cleanup();
    }
  }
});

test('3. R1 后用户手动改名 → R2 撤销补刷（threadTitleKind: null）不覆盖用户标题，R3 亦不覆盖', async () => {
  const env = await setupSalonEnv({
    prefix: 'ovsr-title-manual-',
    scenarioForCall: (callIdx) => {
      if (callIdx === 1) {
        return { startThreadId: 'thr-manual-1', turnStartId: 'turn-1' };
      }
      return {
        turnStartId: `turn-${callIdx}`,
        readTurns: [{ id: `turn-${callIdx - 1}`, status: 'completed' }],
        resumeObserved: { model: 'gpt-5-codex', reasoningEffort: 'high', name: '用户手工自定义标题' },
      };
    },
  });
  try {
    const startRes = await startSalonCase(env, {
      requestId: 'req-manual-1',
      title: '不应覆盖用户标题',
    });
    const [m1R1, m2R1] = startRes.runIds;
    await waitFor(() => env.store.queryRunStatus(m1R1, 'internal_gather')?.status === 'completed', 'm1 R1');
    await waitFor(() => Boolean(env.fakeAgy.getController(m2R1)), 'm2 R1');
    settleAgy(env.fakeAgy, m2R1, { status: 'completed', reportText: 'm2 blind' });
    await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').filter((r) => r.status === 'completed').length === 2, 'm1 R2');

    const m1R2 = memberRuns(env.store, startRes.caseId, 'm1')[1]!;
    assert.equal(m1R2.binding['threadTitleKind'], null);
    assert.equal(readLog(env.logs[1]!).paramsByMethod['thread/name/set'], undefined, 'R2 严禁覆盖用户标题');

    const m2R2 = memberRuns(env.store, startRes.caseId, 'm2')[1]!;
    await waitFor(() => Boolean(env.fakeAgy.getController(m2R2.runId)), 'm2 R2');
    settleAgy(env.fakeAgy, m2R2.runId, { status: 'completed', reportText: 'm2 R2' });
    await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').filter((r) => r.status === 'completed').length === 3, 'm1 R3');

    assert.equal(readLog(env.logs[2]!).paramsByMethod['thread/name/set'], undefined, 'R3 严禁覆盖用户标题');
    await stopTrailingAgy(env, startRes.caseId, 2);
  } finally {
    await env.cleanup();
  }
});

test('4. R2 命名失败保留 blind_placeholder → ① R3 未改名重试成功；② R3 前手动改名撤销不覆盖', async () => {
  for (const renamedBeforeR3 of [false, true]) {
    const env = await setupSalonEnv({
      prefix: renamedBeforeR3 ? 'ovsr-title-r2fail-ren-' : 'ovsr-title-r2fail-ok-',
      scenarioForCall: (callIdx) => {
        if (callIdx === 1) return { startThreadId: 'thr-r2fail', turnStartId: 'turn-1' };
        if (callIdx === 2) {
          return {
            turnStartId: 'turn-2',
            failThreadNameSet: true,
            readTurns: [{ id: 'turn-1', status: 'completed' }],
            resumeObserved: { model: 'gpt-5-codex', reasoningEffort: 'high' },
          };
        }
        return {
          turnStartId: 'turn-3',
          readTurns: [{ id: 'turn-2', status: 'completed' }],
          resumeObserved: {
            model: 'gpt-5-codex',
            reasoningEffort: 'high',
            ...(renamedBeforeR3 ? { name: 'R3前手工改名' } : {}),
          },
        };
      },
    });
    try {
      const startRes = await startSalonCase(env, {
        requestId: `req-r2fail-${renamedBeforeR3}`,
        title: 'R2失败重试主题',
      });
      const [m1R1, m2R1] = startRes.runIds;
      await waitFor(() => env.store.queryRunStatus(m1R1, 'internal_gather')?.status === 'completed', 'm1 R1');
      await waitFor(() => Boolean(env.fakeAgy.getController(m2R1)), 'm2 R1');
      settleAgy(env.fakeAgy, m2R1, { status: 'completed', reportText: 'm2 blind' });
      await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').filter((r) => r.status === 'completed').length === 2, 'm1 R2');

      const m1R2 = memberRuns(env.store, startRes.caseId, 'm1')[1]!;
      assert.equal(m1R2.binding['threadTitleKind'], 'blind_placeholder');
      assert.ok((m1R2.result?.['warnings'] as string[]).includes('thread_name_set_failed'));

      const m2R2 = memberRuns(env.store, startRes.caseId, 'm2')[1]!;
      await waitFor(() => Boolean(env.fakeAgy.getController(m2R2.runId)), 'm2 R2');
      settleAgy(env.fakeAgy, m2R2.runId, { status: 'completed', reportText: 'm2 R2' });
      await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').filter((r) => r.status === 'completed').length === 3, 'm1 R3');

      const m1R3 = memberRuns(env.store, startRes.caseId, 'm1')[2]!;
      const r3Log = readLog(env.logs[2]!);
      if (renamedBeforeR3) {
        assert.equal(m1R3.binding['threadTitleKind'], null);
        assert.equal(r3Log.paramsByMethod['thread/name/set'], undefined);
      } else {
        assert.equal(m1R3.binding['threadTitleKind'], 'topic');
        assert.equal(r3Log.paramsByMethod['thread/name/set']?.[0]?.['name'], 'R2失败重试主题 · 架构师甲');
      }

      await stopTrailingAgy(env, startRes.caseId, 2);
    } finally {
      await env.cleanup();
    }
  }
});

test('5. onBound 后、thread/name/set 前收到外部 thread/name/updated → 撤销补刷并通过 null 清除 onBound 早写占位', async () => {
  const dir = withTempDir('ovsr-title-notif-');
  const scenarioPath = path.join(dir, 's.json');
  const logPath = path.join(dir, 'log.json');
  fs.writeFileSync(
    scenarioPath,
    JSON.stringify({
      logPath,
      readTurns: [{ id: 'turn-1', status: 'completed' }],
      resumeObserved: { model: 'gpt-5-codex', reasoningEffort: 'high' },
      emitThreadNameUpdatedAfterResumeMs: 10,
      threadNameUpdatedValue: '用户在窗口内改名',
    }),
    'utf8',
  );
  try {
    const codex = createCodexGptDriver({
      buildSpawnSpec: ({ defaultArgs, env }) => ({
        command: process.execPath,
        args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
        env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: scenarioPath },
      }),
    });
    const boundBindings: Array<Record<string, unknown>> = [];
    const beforeSendBindings: Array<Record<string, unknown>> = [];
    const handle = await codex.start({
      runId: 'run-notif-1',
      instanceId: 'inst-1',
      caseId: 'case-11223344',
      segment: 1,
      memberId: 'm1',
      role: 'peer',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      brief: 'test',
      ephemeralTriState: 'persistent',
      ephemeral: false,
      cwd: dir,
      cwdRel: '.',
      threadId: 'thr-notif-1',
      expectedLastTurnId: 'turn-1',
      threadTitle: '公开真实标题',
      expectedBlindTitle: 'OVSR · salon · 11223344 · m1',
      hooks: {
        onBound: async (binding) => {
          boundBindings.push({ ...binding });
          // 等外部 thread/name/updated 通知抵达（位于 onBound 之后、thread/name/set 之前）
          await new Promise((r) => setTimeout(r, 80));
        },
        onBeforeSend: async (patch) => {
          beforeSendBindings.push({ ...(patch?.binding ?? {}) });
        },
      },
    });
    const outcome = await handle.wait();
    assert.equal(outcome.status, 'completed');
    assert.equal(boundBindings[0]?.['threadTitleKind'], 'blind_placeholder');
    assert.equal(beforeSendBindings[0]?.['threadTitleKind'], null);
    assert.equal(outcome.bindingPatch?.['threadTitleKind'], null);
    assert.equal(readLog(logPath).paramsByMethod['thread/name/set'], undefined, '收到外部改名通知后严禁调用 thread/name/set');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('6. R1 经 member.threadId 外接外部线程 → 不写 blind_placeholder，R2 严禁改名', async () => {
  const env = await setupSalonEnv({
    prefix: 'ovsr-title-ext-',
    scenarioForCall: (callIdx) => ({
      turnStartId: `turn-${callIdx}`,
      readTurns: callIdx === 1 ? [] : [{ id: 'turn-1', status: 'completed' }],
      resumeObserved: { model: 'gpt-5-codex', reasoningEffort: 'high' },
    }),
  });
  try {
    const startRes = await startSalonCase(env, {
      requestId: 'req-ext-1',
      title: '不应改动外接线程标题',
      maxRounds: 3,
      maxRuns: 6,
      m1Extra: { threadId: 'thr-user-external-99' },
    });
    const [m1R1, m2R1] = startRes.runIds;
    await waitFor(() => env.store.queryRunStatus(m1R1, 'internal_gather')?.status === 'completed', 'm1 R1');
    const r1Detail = env.store.queryRunDetail(m1R1, 'internal_gather')!;
    assert.equal(r1Detail.binding['threadTitleKind'], undefined);
    assert.equal(readLog(env.logs[0]!).paramsByMethod['thread/name/set'], undefined);

    await waitFor(() => Boolean(env.fakeAgy.getController(m2R1)), 'm2 R1');
    settleAgy(env.fakeAgy, m2R1, { status: 'completed', reportText: 'm2 blind' });
    await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').filter((r) => r.status === 'completed').length === 2, 'm1 R2');
    assert.equal(readLog(env.logs[1]!).paramsByMethod['thread/name/set'], undefined);
    await stopTrailingAgy(env, startRes.caseId, 1);
  } finally {
    await env.cleanup();
  }
});

test('7. 局部公开（incomplete: true）：被选中盲写 seed 在公开轮正常补刷，被替代旧 seed 走冷启不误刷', async () => {
  const env = await setupSalonEnv({
    prefix: 'ovsr-title-partial-',
    scenarioForCall: (callIdx) => {
      if (callIdx === 1) {
        return { startThreadId: 'thr-partial-seed', turnStartId: 'turn-seed-1' };
      }
      return {
        turnStartId: `turn-pub-${callIdx}`,
        readTurns: [{ id: 'turn-seed-1', status: 'completed' }],
        resumeObserved: { model: 'gpt-5-codex', reasoningEffort: 'high' },
      };
    },
  });
  try {
    const startRes = await startSalonCase(env, {
      requestId: 'req-partial-1',
      title: '局部公开沙龙主题',
    });
    const [m1R1, m2R1] = startRes.runIds;
    await waitFor(() => env.store.queryRunStatus(m1R1, 'internal_gather')?.status === 'completed', 'm1 seed');
    await waitFor(() => Boolean(env.fakeAgy.getController(m2R1)), 'm2 seed');
    // m2 失败使案进入 failed_incomplete，随后局部公开（incomplete: true）
    settleAgy(env.fakeAgy, m2R1, { status: 'failed', reason: 'm2_unavailable' });
    await waitFor(() => env.store.queryCaseStatus(startRes.caseId)?.state === 'waiting', 'case waiting');

    const cs1 = env.store.queryCaseStatus(startRes.caseId)!;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-partial-pub',
        caseId: startRes.caseId,
        expectedRevision: cs1.revision,
        publish: true,
        extraRuns: 4,
      },
    });
    const cs2 = env.store.queryCaseStatus(startRes.caseId)!;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-partial-cont',
        caseId: startRes.caseId,
        expectedRevision: cs2.revision,
        next: 'continue',
        targetMembers: ['m1'],
        extraRuns: 4,
      },
    });
    await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').filter((r) => r.status === 'completed').length === 2, 'm1 public');
    const m1Pub = memberRuns(env.store, startRes.caseId, 'm1')[1]!;
    assert.equal(m1Pub.binding['resumedFromRunId'], m1R1);
    assert.equal(m1Pub.binding['threadTitleKind'], 'topic');
    assert.equal(readLog(env.logs[1]!).paramsByMethod['thread/name/set']?.[0]?.['name'], '局部公开沙龙主题 · 架构师甲');
  } finally {
    await env.cleanup();
  }
});

test('7b. 未被局部公开选中的旧 seed 走冷启，严禁误刷旧 seed 标题', async () => {
  const env = await setupSalonEnv({
    prefix: 'ovsr-title-superseded-',
    scenarioForCall: (callIdx) => {
      if (callIdx === 1) {
        return { startThreadId: 'thr-old-superseded', turnStartId: 'turn-old-1' };
      }
      if (callIdx === 2) {
        // 显式临时重跑替代旧 seed
        return { startThreadId: 'thr-retry-eph', turnStartId: 'turn-retry-1' };
      }
      return {
        startThreadId: 'thr-cold-new',
        turnStartId: 'turn-cold-1',
      };
    },
  });
  try {
    const startRes = await startSalonCase(env, {
      requestId: 'req-sup-1',
      title: '被替代种子主题',
      maxRuns: 10,
    });
    const [m1Seed, m2Seed] = startRes.runIds;
    await waitFor(() => env.store.queryRunStatus(m1Seed, 'internal_gather')?.status === 'completed', 'm1 seed');
    await waitFor(() => Boolean(env.fakeAgy.getController(m2Seed)), 'm2 seed');
    settleAgy(env.fakeAgy, m2Seed, { status: 'failed', reason: 'm2_fail' });
    await waitFor(() => env.store.queryCaseStatus(startRes.caseId)?.state === 'waiting', 'waiting 1');

    // 新开盲审 Q2 让 m1 临时重跑并使 m2 再次失败，使原 Q1 的持久 m1Seed 变为 superseded
    const cs1 = env.store.queryCaseStatus(startRes.caseId)!;
    const retryStep = (await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-sup-retry-m1',
        caseId: startRes.caseId,
        expectedRevision: cs1.revision,
        next: 'review',
        targetMembers: ['m1', 'm2'],
        extraRuns: 4,
      },
    })) as { runIds: string[] };
    await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').length === 2, 'm1 retry created');
    const m1Retry = memberRuns(env.store, startRes.caseId, 'm1')[1]!;
    const m2Retry = memberRuns(env.store, startRes.caseId, 'm2')[1]!;
    await waitFor(() => env.store.queryRunStatus(m1Retry.runId, 'internal_gather')?.status === 'completed', 'm1 retry done');
    await waitFor(() => Boolean(env.fakeAgy.getController(m2Retry.runId)), 'm2 retry spawned');
    settleAgy(env.fakeAgy, m2Retry.runId, { status: 'failed', reason: 'm2_fail_q2' });
    assert.equal(retryStep.runIds.length, 2);
    await waitFor(() => env.store.queryCaseStatus(startRes.caseId)?.state === 'waiting', 'waiting 2');

    // 局部公开（选中的是临时 m1Retry，不是持久 m1Seed）
    const cs2 = env.store.queryCaseStatus(startRes.caseId)!;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-sup-pub',
        caseId: startRes.caseId,
        expectedRevision: cs2.revision,
        publish: true,
        extraRuns: 4,
      },
    });
    const cs3 = env.store.queryCaseStatus(startRes.caseId)!;
    await env.service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'req-sup-cont',
        caseId: startRes.caseId,
        expectedRevision: cs3.revision,
        next: 'continue',
        targetMembers: ['m1'],
        extraRuns: 4,
      },
    });
    await waitFor(() => memberRuns(env.store, startRes.caseId, 'm1').length === 3, 'm1 pub created');
    const m1PubId = memberRuns(env.store, startRes.caseId, 'm1')[2]!.runId;
    await waitFor(() => env.store.queryRunStatus(m1PubId, 'internal_gather')?.status === 'completed', 'm1 pub done');
    const m1Pub = env.store.queryRunDetail(m1PubId, 'internal_gather')!;

    // 验证冷启：新建线程而非 resume 旧 seed，且未对 thr-old-superseded 调 thread/name/set
    assert.equal(m1Pub.binding['resumedFromRunId'], null);
    assert.equal(m1Pub.binding['sessionResetReason'], 'prior_blind_unpublished');
    assert.equal(m1Pub.binding['threadId'], 'thr-cold-new');
    const pubLog = readLog(env.logs[2]!);
    assert.equal(pubLog.paramsByMethod['thread/resume'], undefined);
    assert.equal(pubLog.paramsByMethod['thread/name/set']?.[0]?.['threadId'], 'thr-cold-new');
  } finally {
    await env.cleanup();
  }
});

test('8. 外部 deadlineAt 在 thread/settings/update 与 thread/name/set 超期时归一 blocked/deadline_exceeded + preStartBlocked', async () => {
  for (const mode of ['settings', 'name'] as const) {
    const dir = withTempDir(`ovsr-title-dl-${mode}-`);
    const scenarioPath = path.join(dir, 's.json');
    const logPath = path.join(dir, 'log.json');
    fs.writeFileSync(
      scenarioPath,
      JSON.stringify({
        logPath,
        readTurns: [{ id: 'turn-1', status: 'completed' }],
        resumeObserved: {
          model: 'gpt-5-codex',
          reasoningEffort: mode === 'settings' ? 'low' : 'high',
        },
        ...(mode === 'settings' ? { delayThreadSettingsUpdateMs: 1_500 } : { delayThreadNameSetMs: 1_500 }),
      }),
      'utf8',
    );
    try {
      const codex = createCodexGptDriver({
        buildSpawnSpec: ({ defaultArgs, env }) => ({
          command: process.execPath,
          args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
          env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: scenarioPath },
        }),
      });
      const handle = await codex.start({
        runId: `run-dl-${mode}`,
        instanceId: 'inst-1',
        caseId: 'case-deadbeef',
        segment: 1,
        memberId: 'm1',
        role: 'peer',
        adapter: 'codex-gpt',
        purpose: 'consult',
        access: 'read',
        brief: 'test',
        ephemeralTriState: 'persistent',
        ephemeral: false,
        cwd: dir,
        cwdRel: '.',
        threadId: 'thr-dl-1',
        expectedLastTurnId: 'turn-1',
        model: 'gpt-5-codex',
        thoughtLevel: 'high',
        threadTitle: '超期标题',
        expectedBlindTitle: 'OVSR · salon · deadbeef · m1',
        deadlineAt: Date.now() + 800,
      });
      const outcome = await handle.wait();
      const targetMethod = mode === 'settings' ? 'thread/settings/update' : 'thread/name/set';
      assert.ok(readLog(logPath).methods.includes(targetMethod), `应已发出 ${targetMethod} 并在该 RPC 窗口超时`);
      assert.equal(outcome.status, 'blocked');
      assert.equal(outcome.reason, 'deadline_exceeded');
      assert.equal(outcome.preStartBlocked, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
});

test('9. onBound 拒绝绑定清空 threadId，终态 binding 零孤立 threadTitleKind', async () => {
  const dir = withTempDir('ovsr-title-reject-');
  const scenarioPath = path.join(dir, 's.json');
  fs.writeFileSync(scenarioPath, JSON.stringify({ startThreadId: 'thr-rej-1', turnStartId: 'turn-1' }), 'utf8');
  try {
    const codex = createCodexGptDriver({
      buildSpawnSpec: ({ defaultArgs, env }) => ({
        command: process.execPath,
        args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
        env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: scenarioPath },
      }),
    });
    const handle = await codex.start({
      runId: 'run-rej-1',
      instanceId: 'inst-1',
      caseId: 'case-99887766',
      segment: 1,
      memberId: 'm1',
      role: 'peer',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      brief: 'test',
      ephemeralTriState: 'persistent',
      ephemeral: false,
      cwd: dir,
      cwdRel: '.',
      threadTitle: 'OVSR · salon · 99887766 · m1',
      threadTitleKind: 'blind_placeholder',
      hooks: {
        onBound: async () => {
          throw new Error('store rejected binding');
        },
      },
    });
    const outcome = await handle.wait();
    assert.equal(outcome.status, 'failed');
    assert.equal(outcome.bindingPatch?.['threadId'], undefined);
    assert.equal(outcome.bindingPatch?.['threadTitleKind'], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('10. CODEX_RESERVED_BINDING_KEYS 严格保持 11 保留键，sessionMeta 携带的 threadTitleKind 被过滤', () => {
  assert.equal(CODEX_RESERVED_BINDING_KEYS.size, 11);
  assert.equal(CODEX_RESERVED_BINDING_KEYS.has('threadTitleKind'), false);
  const filtered = filterCodexSessionMeta({
    sessionMode: 'persistent',
    threadTitleKind: 'blind_placeholder',
    deliveredPeerGuide: true,
    customTag: 'keep-me',
  });
  assert.deepEqual(filtered, { sessionMode: 'persistent', customTag: 'keep-me' });
});
