// tests/integration/wave1-runtime-resilience.test.ts — Wave 1 集成测试：三级结算容错、/v1/health 未结故障暴露、pendingHandoverByCase 提交后登记、准备失败不二次结算、disposeAll 与三驱动 dispose 及 workers 目录隔离

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  type DriverRunHandlePort,
  type DriverRunOutcomePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { IpcClient, createRuntimeLayout, createSignalsStore } from '@ovsr/platform';
import {
  DriverRegistry,
  createAgyAcpDriver,
  createCodexGptDriver,
  createFakeDriver,
  createHermesAcpDriver,
  type DriverAdapter,
} from '@ovsr/drivers';
import { openStore, type StoreHandle } from '@ovsr/store';
import {
  CaseEngine,
  SidecarDiagnosticsRing,
  SidecarService,
  WorkersConfigLoader,
  startSidecar,
} from '@ovsr/sidecar';
import { runImmediateTransaction, type SqliteDatabaseLike, type SqliteStatementLike } from '../../packages/store/src/db-types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX_SCRIPT = path.resolve(__dirname, '..', 'support', 'fake-codex-server.ts');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitUntil timed out');
}

function makeUncommittedSqliteBusy(stage: 'begin' | 'commit' = 'begin'): Error {
  const err = new Error('database is locked') as Error & { errcode: number; code: string };
  err.errcode = 5;
  err.code = 'ERR_SQLITE_ERROR';
  const stmt: SqliteStatementLike = {
    get: () => undefined,
    all: () => [],
    run: () => ({ changes: 0, lastInsertRowid: 0 }),
  };
  const fakeDb: SqliteDatabaseLike = {
    exec: (sql) => {
      if (stage === 'begin' && sql.startsWith('BEGIN')) throw err;
      if (stage === 'commit' && sql.startsWith('COMMIT')) throw err;
    },
    prepare: () => stmt,
    close: () => {},
  };
  try {
    runImmediateTransaction(fakeDb, () => 'ok');
  } catch (caught) {
    return caught as Error;
  }
  throw new Error('expected error');
}

const SETTLED_EV: StopEvidence = {
  protocolStop: null,
  forced: false,
  killExit: null,
  exitSeen: true,
  closeSeen: true,
  residualRisk: null,
};

function makeNonGitWorkspace(dir: string) {
  return {
    cwd: dir,
    cwdRel: '.',
    checkoutKey: `direct:${dir}`,
    checkoutRoot: dir,
    repoKey: `repo:${dir}`,
    gitState: 'non_git' as const,
  };
}

test('Wave 1：瞬时 SQLITE_BUSY 单次重试不重跑归档与驱动；提交不明不重试直落故障结算并补发 .done', async () => {
  const dir = makeTempDir('ovsr-w1-guard-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const rawStore = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const diagnostics = new SidecarDiagnosticsRing();

  let failMode: 'busy_once' | 'commit_uncertain' | 'none' = 'busy_once';
  let settleCalls = 0;
  let driverStarts = 0;
  let reportWrites = 0;

  const wrappedStore: StoreHandle = {
    ...rawStore,
    commitRunSettlementAndAdvance(input) {
      settleCalls += 1;
      if (failMode === 'busy_once' && settleCalls === 1) {
        throw makeUncommittedSqliteBusy('begin');
      }
      if (failMode === 'commit_uncertain') {
        throw makeUncommittedSqliteBusy('commit');
      }
      return rawStore.commitRunSettlementAndAdvance(input);
    },
  };

  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter({
    id: 'agy-acp',
    label: 'Test AGY',
    transport: 'fake',
    implemented: true,
    capabilities: { stop: 'process' },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      driverStarts += 1;
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: true,
        async stop() {
          return SETTLED_EV;
        },
        async wait(): Promise<DriverRunOutcomePort> {
          return {
            status: 'completed',
            summary: 'done',
            reportText: 'final report body',
            endTurnReceived: true,
            stopEvidence: SETTLED_EV,
          };
        },
      };
    },
  });

  const engine = new CaseEngine({
    instanceId: 'sc-w1-guard',
    store: wrappedStore,
    drivers: registry,
    signals,
    diagnostics,
    settlementRetryBackoffMs: 5,
    artifactWriter: {
      writeReport(runId) {
        reportWrites += 1;
        return path.join(dir, `${runId}-report.md`);
      },
    },
  });

  try {
    // A. 可证明未提交的瞬时 SQLITE_BUSY：仅重试 1 次，绝不重复归档或重跑驱动
    const s1 = engine.startSingleCase(
      {
        requestId: 'req-retry-1',
        instanceId: 'sc-w1-guard',
        projectId: 'proj-g',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: makeNonGitWorkspace(repoDir),
        title: 'retry ok',
        brief: 'retry ok',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        canonicalIntent: 'retry-1',
      },
      { cwd: repoDir, cwdRel: '.', ephemeralTriState: 'persistent' },
    );
    await waitUntil(() => rawStore.queryCaseStatus(s1.caseId)?.state === 'closed');
    assert.equal(settleCalls, 2, '瞬时 SQLITE_BUSY 应精确执行 1 次重试');
    assert.equal(driverStarts, 1, '重试绝不重跑驱动');
    assert.equal(reportWrites, 1, '重试绝不重复归档报告');
    assert.ok(diagnostics.snapshot().some((d) => d.source === 'settlement' && d.reason === 'sqlite_busy_retry'));

    // B. COMMIT 阶段失败（uncommittedProven=false）：严禁重试，直接进入最小故障结算并提交后发 .done
    settleCalls = 0;
    failMode = 'commit_uncertain';
    const s2 = engine.startSingleCase(
      {
        requestId: 'req-commit-uncertain',
        instanceId: 'sc-w1-guard',
        projectId: 'proj-g',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: makeNonGitWorkspace(repoDir),
        title: 'commit uncertain',
        brief: 'commit uncertain',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        canonicalIntent: 'commit-uncertain',
        sessionKey: 'agy-dir:commit-uncertain:m1',
      },
      { cwd: repoDir, cwdRel: '.', ephemeralTriState: 'persistent' },
    );
    await waitUntil(() => rawStore.queryCaseStatus(s2.caseId)?.state === 'waiting');
    assert.equal(settleCalls, 1, 'COMMIT 状态不明绝不盲目重试正式结算');
    const r2 = rawStore.queryRunDetail(s2.runId)!;
    assert.equal(r2.status, 'unknown');
    assert.equal(r2.reason, 'settlement_failed');
    assert.equal(r2.releasedAt, null);
    assert.equal(r2.workspace?.writerRunId, s2.runId, '故障结算必须保留写锁');
    assert.equal(signals.readDone(s2.runId)?.status, 'unknown');
    assert.equal(signals.readDone(`${s2.caseId}.s1`)?.status, 'awaiting_human');
  } finally {
    await engine.disposeAll();
    rawStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 1：DB 持续不可写经 SidecarDiagnosticsRing + 有界未结故障在 GET /v1/health 暴露健康异常', async () => {
  const dir = makeTempDir('ovsr-w1-health-');
  const repoDir = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter(
    createFakeDriver({
      id: 'agy-acp',
      capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
    }),
  );

  const layout = createRuntimeLayout({ profile: 'next', rootDir: dir, pluginDataDir: dataDir });
  const sidecar = await startSidecar({
    layout,
    driverRegistry: registry,
    idleTimeoutMs: 60_000,
    env: {},
  });

  try {
    const store = sidecar.store!;
    const engine = sidecar.engine!;
    // 劫持该实例 store 两个结算写入口，模拟 DB 持续不可写
    store.commitRunSettlementAndAdvance = () => {
      throw makeUncommittedSqliteBusy('begin');
    };
    store.commitSettlementFallback = () => {
      throw makeUncommittedSqliteBusy('begin');
    };

    const started = engine.startSingleCase(
      {
        requestId: 'req-unwritable-1',
        instanceId: sidecar.runtime.instanceId,
        projectId: 'proj-h',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: makeNonGitWorkspace(repoDir),
        title: 'db unwritable',
        brief: 'db unwritable',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        canonicalIntent: 'unwritable-1',
      },
      { cwd: repoDir, cwdRel: '.', ephemeralTriState: 'persistent' },
    );

    await waitUntil(() => engine.getUnresolvedSettlementFaults().length > 0);
    const client = new IpcClient({
      host: sidecar.runtime.host,
      port: sidecar.runtime.port,
      expectedInstanceId: sidecar.runtime.instanceId,
      expectedProfile: 'next',
    });
    const health = await client.health();
    assert.equal(health.ok, true, '保持既有 /v1/health ok/HTTP 200 字段兼容');
    assert.equal(health.degraded, true);
    assert.ok(Array.isArray(health.unresolvedSettlementFaults) && health.unresolvedSettlementFaults.length === 1);
    assert.equal(health.unresolvedSettlementFaults[0]!.runId, started.runId);
    assert.equal(health.unresolvedSettlementFaults[0]!.caseId, started.caseId);
    assert.ok(
      health.diagnostics?.some(
        (d) => d.source === 'settlement' && d.reason === 'settlement_fallback_failed',
      ),
    );
  } finally {
    await sidecar.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 1：pendingHandoverByCase 回滚无脏内存且提交后同步登记，准备失败早退绝不二次结算为 adapter_start_error', async () => {
  const dir = makeTempDir('ovsr-w1-handover-prep-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const rawStore = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));

  // 1. pendingHandoverByCase：合法 sequential 移交在生成移交候选后于事务体内触发可证明回滚，绝不留脏内存；重试成功后提交后同步登记并派发 via='handover'
  let multiSettleCalls = 0;
  let observedPendingHandoversOnFail = -1;
  let candidateGeneratedBeforeFail = false;
  const wrappedStore: StoreHandle = {
    ...rawStore,
    settleRunAndAdvanceWithSavepoint(input) {
      multiSettleCalls += 1;
      if (multiSettleCalls === 1 && input.planAdvance) {
        // 先调用真实 planAdvance 让 onPendingHandover 产生局部候选，再模拟事务体回滚 SQLITE_BUSY
        const wrappedInput = {
          ...input,
          planAdvance: (ctx: Parameters<NonNullable<typeof input.planAdvance>>[0]) => {
            const plan = input.planAdvance!(ctx);
            candidateGeneratedBeforeFail = true;
            const err = new Error('database is locked') as Error & { errcode: number; code: string };
            err.errcode = 5;
            err.code = 'ERR_SQLITE_ERROR';
            throw err;
            return plan;
          },
        };
        return rawStore.settleRunAndAdvanceWithSavepoint(wrappedInput);
      }
      return rawStore.settleRunAndAdvanceWithSavepoint(input);
    },
  };

  let callIndex = 0;
  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter({
    id: 'agy-acp',
    label: 'Handover AGY',
    transport: 'fake',
    implemented: true,
    capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      callIndex += 1;
      const isFirst = callIndex === 1;
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: true,
        async stop() {
          return SETTLED_EV;
        },
        async wait(): Promise<DriverRunOutcomePort> {
          return {
            status: 'completed',
            summary: isFirst ? 'handover to m2' : 'm2 done',
            reportText: isFirst
              ? '移交 m2\n```ovsr-action\n{"action":"handover","to":"m2","nextStep":"继续处理"}\n```'
              : '已完成\n```ovsr-action\n{"action":"complete"}\n```',
            endTurnReceived: true,
            stopEvidence: SETTLED_EV,
          };
        },
      };
    },
  });

  const engine = new CaseEngine({
    instanceId: 'sc-w1-ho',
    store: wrappedStore,
    drivers: registry,
    signals,
    settlementRetryBackoffMs: 10,
  });

  // 在第一次事务失败后立即观测 pendingHandovers
  const origSettle = wrappedStore.settleRunAndAdvanceWithSavepoint.bind(wrappedStore);
  wrappedStore.settleRunAndAdvanceWithSavepoint = (input) => {
    try {
      return origSettle(input);
    } catch (err) {
      observedPendingHandoversOnFail = engine.getRuntimeCounts().pendingHandovers;
      throw err;
    }
  };

  try {
    const multi = engine.startMultiMemberCase({
      requestId: 'req-ho-1',
      instanceId: 'sc-w1-ho',
      projectId: 'proj-ho',
      projectRoot: repoDir,
      frozenCwd: repoDir,
      workspace: makeNonGitWorkspace(repoDir),
      planInput: {
        template: 'salon',
        startMode: 'sequential',
        title: 'handover rollback test',
        brief: 'handover rollback test',
        members: [
          { id: 'm1', role: 'expert', access: 'read', workerId: 'worker', adapter: 'agy-acp', canHandover: ['m2'] },
          { id: 'm2', role: 'expert', access: 'read', workerId: 'heavy-worker', adapter: 'agy-acp' },
        ],
      },
    });

    await waitUntil(() => rawStore.queryCaseDetail(multi.caseId)!.runs.length >= 2);
    await waitUntil(() => rawStore.queryCaseStatus(multi.caseId)?.state === 'waiting');
    assert.equal(candidateGeneratedBeforeFail, true, '必须在注入回滚前真实生成移交候选');
    assert.equal(observedPendingHandoversOnFail, 0, '事务回滚时 pendingHandoverByCase 绝不得留脏内存');
    assert.equal(engine.getRuntimeCounts().pendingHandovers, 0);
    const secondRun = rawStore.queryCaseDetail(multi.caseId)!.runs.find((r) => r.memberId === 'm2');
    assert.ok(secondRun, '重试提交后必须实际派发移交后继 m2');
    const secondDetail = rawStore.queryRunDetail(secondRun.runId, 'internal_gather')!;
    assert.equal((secondDetail.input['turnContext'] as Record<string, unknown> | undefined)?.['via'], 'handover');
    assert.ok(multiSettleCalls >= 3, '首次尝试回滚 + 第 2 次提交 + m2 结算');

  // 2. B5：重试退避期间收到停止 -> 第二次重试必须重新读取 isStoppedDuringSettlement 并落 stopped_during_settlement
  let busyAttempts = 0;
  let stopTriggeredDuringBackoff = false;
  const b5Store: StoreHandle = {
    ...rawStore,
    commitRunSettlementAndAdvance(input) {
      busyAttempts += 1;
      if (busyAttempts === 1) {
        setTimeout(() => {
          void b5Engine.stop({ requestId: 'req-b5-stop', runId: input.runId }).then(() => {
            stopTriggeredDuringBackoff = true;
          });
        }, 5);
        throw makeUncommittedSqliteBusy('begin');
      }
      return rawStore.commitRunSettlementAndAdvance(input);
    },
  };
  const b5Reg = new DriverRegistry({ enableProbeCache: false });
  b5Reg.registerAdapter({
    id: 'agy-acp',
    label: 'B5 AGY',
    transport: 'fake',
    implemented: true,
    capabilities: { stop: 'process' },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: false,
        async stop() { return SETTLED_EV; },
        async wait(): Promise<DriverRunOutcomePort> {
          return { status: 'failed', reason: 'runtime_err', message: 'boom', stopEvidence: SETTLED_EV };
        },
      };
    },
  });
  const b5Engine = new CaseEngine({
    instanceId: 'sc-b5',
    store: b5Store,
    drivers: b5Reg,
    signals,
    settlementRetryBackoffMs: 40,
  });
  try {
    const startedB5 = b5Engine.startSingleCase(
      {
        requestId: 'req-b5-start',
        instanceId: 'sc-b5',
        projectId: 'proj-b5',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: makeNonGitWorkspace(repoDir),
        title: 'b5 stop during backoff',
        brief: 'b5 stop during backoff',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        canonicalIntent: 'b5-start',
      },
      { cwd: repoDir, cwdRel: '.', ephemeralTriState: 'persistent' },
    );
    await waitUntil(() => rawStore.queryCaseStatus(startedB5.caseId)?.state === 'waiting');
    assert.equal(stopTriggeredDuringBackoff, true);
    assert.equal(busyAttempts, 2);
    assert.equal(rawStore.queryCaseStatus(startedB5.caseId)!.exit?.reason, 'stopped_during_settlement');
  } finally {
    await b5Engine.disposeAll();
  }

  // 3. 准备失败分支 #settleEarlyExit 隔离：即使早退正式结算抛非瞬时错，也绝不被外层 catch 二次结算为 adapter_start_error
    const earlyReasons: string[] = [];
    const origSingleSettle = wrappedStore.commitRunSettlementAndAdvance.bind(rawStore);
    wrappedStore.commitRunSettlementAndAdvance = (input) => {
      earlyReasons.push(String(input.reason ?? ''));
      throw new Error('simulated_early_settle_crash');
    };
    const prepFail = engine.startSingleCase(
      {
        requestId: 'req-prep-fail',
        instanceId: 'sc-w1-ho',
        projectId: 'proj-ho',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: makeNonGitWorkspace(repoDir),
        title: 'prep fail isolation',
        brief: 'prep fail isolation',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        canonicalIntent: 'prep-fail',
      },
      { cwd: repoDir, cwdRel: '.', ephemeralTriState: 'persistent', reuseWorktree: { worktreePath: repoDir } },
    );
    await waitUntil(() => rawStore.queryCaseStatus(prepFail.caseId)?.state === 'waiting');
    assert.deepEqual(earlyReasons, ['worktree_manager_unavailable'], '准备失败分支绝不得被外层 catch 二次结算为 adapter_start_error');
    assert.equal(rawStore.queryRunStatus(prepFail.runId)!.status, 'unknown');
    assert.equal(rawStore.queryRunStatus(prepFail.runId)!.reason, 'settlement_failed');
    wrappedStore.commitRunSettlementAndAdvance = origSingleSettle;
  } finally {
    await engine.disposeAll();
    rawStore.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 1：disposeAll 覆盖启动中迟到句柄与在途句柄，并联动三驱动 dispose()（codex-gpt 仅清本地资源不伪造远端取消）', async () => {
  const dir = makeTempDir('ovsr-w1-dispose-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));

  let releaseLateStart!: () => void;
  const lateStartGate = new Promise<void>((resolve) => {
    releaseLateStart = resolve;
  });
  let startEntered!: () => void;
  const startEnteredPromise = new Promise<void>((resolve) => {
    startEntered = resolve;
  });
  const stoppedCauses: string[] = [];
  let driverDisposedCount = 0;

  const lateAdapter: DriverAdapter = {
    id: 'agy-acp',
    label: 'Late AGY',
    transport: 'fake',
    implemented: true,
    capabilities: { stop: 'process' },
    async start(ctx: DriverStartContextPort): Promise<DriverRunHandlePort> {
      startEntered();
      await lateStartGate;
      let resolveWait!: (o: DriverRunOutcomePort) => void;
      const waitP = new Promise<DriverRunOutcomePort>((r) => {
        resolveWait = r;
      });
      return {
        runId: ctx.runId,
        capabilities: { stop: 'process' },
        endTurnReceived: false,
        async stop(cause: string) {
          stoppedCauses.push(cause);
          resolveWait({ status: 'cancelled', reason: cause, stopEvidence: SETTLED_EV });
          return SETTLED_EV;
        },
        wait: () => waitP,
      };
    },
    async dispose() {
      driverDisposedCount += 1;
    },
  };

  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter(lateAdapter);
  const engine = new CaseEngine({ instanceId: 'sc-w1-disp', store, drivers: registry, signals });

  try {
    engine.startSingleCase(
      {
        requestId: 'req-late-disp',
        instanceId: 'sc-w1-disp',
        projectId: 'proj-d',
        projectRoot: repoDir,
        frozenCwd: repoDir,
        workspace: makeNonGitWorkspace(repoDir),
        title: 'late handle dispose',
        brief: 'late handle dispose',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        canonicalIntent: 'late-disp',
      },
      { cwd: repoDir, cwdRel: '.', ephemeralTriState: 'persistent' },
    );

    await startEnteredPromise;
    const disposeTask = engine.disposeAll();
    // 模拟在 disposeAll 已触发后迟到返回句柄
    setTimeout(() => releaseLateStart(), 30);
    await disposeTask;

    assert.deepEqual(stoppedCauses, ['shutdown'], '迟到句柄必须在 disposeAll 期间被立即停稳');
    assert.equal(driverDisposedCount, 1, '必须联动驱动 dispose()');
  } finally {
    store.close();
  }

  // 验证三真实驱动均具备 dispose()，且 codex-gpt.dispose() 仅清理本地进程/连接而不伪造远端取消
  const agyReal = createAgyAcpDriver({ baseTempDir: dir });
  const hermesReal = createHermesAcpDriver();
  assert.equal(typeof agyReal.dispose, 'function');
  assert.equal(typeof hermesReal.dispose, 'function');
  await agyReal.dispose!();
  await hermesReal.dispose!();

  const scenarioFile = path.join(dir, 'codex-hang.json');
  fs.writeFileSync(
    scenarioFile,
    JSON.stringify({
      startThreadId: 'thr-disp-1',
      turnStartId: 'turn-disp-1',
      hangTurnAndDelayProbeReadMs: 60_000,
    }),
    'utf8',
  );
  // 持久轮 Codex 在途断线 + dispose()：严禁停机后新建补读连接，且不伪造远端取消
  let codexSpawnCount = 0;
  const codexDriver = createCodexGptDriver({
    silenceWindowMs: 60_000,
    hardTimeoutMs: 60_000,
    stopBudgetMs: 2_000,
    buildSpawnSpec: ({ defaultArgs, env }) => {
      codexSpawnCount += 1;
      return {
        command: process.execPath,
        args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
        env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: scenarioFile },
      };
    },
  });
  assert.equal(typeof codexDriver.dispose, 'function');

  let startedSignal!: () => void;
  const startedPromise = new Promise<void>((r) => {
    startedSignal = r;
  });
  const codexHandle = await codexDriver.start({
    runId: 'run-codex-disp',
    caseId: 'case-codex-disp',
    segment: 1,
    instanceId: 'sc-codex-disp',
    memberId: 'm1',
    role: 'worker',
    adapter: 'codex-gpt',
    purpose: 'consult',
    access: 'read',
    brief: 'hello',
    ephemeralTriState: 'persistent',
    cwd: repoDir,
    rawPrompt: 'hello',
    ephemeral: false,
    hooks: {
      onStarted: () => startedSignal(),
    },
  });
  await startedPromise;
  // external 停止语义保持返回 null，绝不伪造远端取消
  assert.equal(codexHandle.capabilities.stop, 'external');
  assert.equal(await codexHandle.stop('user_stop'), null);

  // 调用 driver.dispose() 释放本地连接/计时器，并验证持久轮断线后绝不再新建补读连接
  await codexDriver.dispose!();
  const codexOutcome = await codexHandle.wait();
  assert.equal(codexOutcome.status, 'unknown');
  assert.equal(codexOutcome.reason, 'connection_lost');
  assert.equal(codexSpawnCount, 1, '持久轮在 dispose 后绝不得再新建补读连接');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Wave 1：Sidecar workers.json 目录区分驱动可用与槽位可派发、非法内置槽局部隔离且不写回磁盘', async () => {
  const dir = makeTempDir('ovsr-w1-workers-');
  const repoDir = path.join(dir, 'repo');
  const workersPath = path.join(dir, 'workers.json');
  fs.mkdirSync(repoDir, { recursive: true });

  const rawJson = JSON.stringify(
    {
      schemaVersion: 2,
      revision: 6,
      driverPriority: ['agy-acp', 'codex-gpt', 'hermes-acp'],
      slots: {
        worker: { enabled: false, unknownBadKey: 1 },
        'heavy-worker': { adapter: 'codex-gpt', inlinePeer: true },
        'agy-expert': { adapter: 'agy-acp', model: 'gemini-4-neon', effort: 'high' },
      },
      presets: [{ id: 'custom-hermes', adapter: 'hermes-acp' }],
    },
    null,
    2,
  );
  fs.writeFileSync(workersPath, rawJson, 'utf8');

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(path.join(dir, 'sig'));
  const registry = new DriverRegistry({ enableProbeCache: false });
  registry.registerAdapter(
    createFakeDriver({
      id: 'agy-acp',
      capabilities: { stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: true, supportsWorktree: true },
    }),
  );
  registry.registerAdapter(
    createFakeDriver({
      id: 'codex-gpt',
      capabilities: { stop: 'external', inlinePeer: false, resumeSession: true, supportsImages: false, supportsWorktree: true },
    }),
  );
  registry.registerAdapter(createHermesAcpDriver({ resolveExe: () => null }));

  const loader = new WorkersConfigLoader(workersPath);
  const engine = new CaseEngine({ instanceId: 'sc-w1-wrk', store, drivers: registry, signals });
  const service = new SidecarService({ engine, store, drivers: registry, workersLoader: loader });

  try {
    const catalog = await loader.buildCatalogProjection(registry);
    const workerEntry = catalog.workers.find((w) => w.id === 'worker')!;
    const heavyEntry = catalog.workers.find((w) => w.id === 'heavy-worker')!;
    const expertEntry = catalog.workers.find((w) => w.id === 'agy-expert')!;

    // 目录清晰区分 driverAvailable 与 dispatchable
    assert.equal(workerEntry.driverAvailable, true);
    assert.equal(workerEntry.dispatchable, false);
    assert.equal(workerEntry.dispatchBlockedReason, 'worker_disabled');
    assert.equal(workerEntry.invalidReason, 'unknown_slot_field:unknownBadKey');

    assert.equal(heavyEntry.driverAvailable, true);
    assert.equal(heavyEntry.dispatchable, false);
    assert.equal(heavyEntry.dispatchBlockedReason, 'worker_config_invalid');
    assert.equal(heavyEntry.invalidReason, 'inline_peer_unsupported');

    assert.equal(expertEntry.driverAvailable, true);
    assert.equal(expertEntry.dispatchable, true);
    assert.equal(expertEntry.dispatchBlockedReason, null);
    assert.equal(expertEntry.invalidReason, null);

    // 派发禁用非法槽 -> worker_disabled；派发未禁用非法槽 -> worker_config_invalid
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: { requestId: 'req-d-1', workerId: 'worker', brief: 'x', projectPath: repoDir },
        }),
      (err: unknown) =>
        err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'worker_disabled',
    );
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: { requestId: 'req-d-2', workerId: 'heavy-worker', brief: 'x', projectPath: repoDir },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'worker_config_invalid',
    );

    // 不可用预设报错推荐 alternatives 绝不包含 worker 与 heavy-worker
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: { requestId: 'req-d-3', workerId: 'custom-hermes', brief: 'x', projectPath: repoDir },
        }),
      (err: unknown) => {
        if (!(err instanceof ContractError) || err.code !== ERROR_CODES.UNSUPPORTED) return false;
        const alts = err.details?.['alternatives'] as string[] | undefined;
        assert.deepEqual(alts, ['agy-expert', 'gpt-expert']);
        return true;
      },
    );

    // 严禁写回磁盘 workers.json
    assert.equal(fs.readFileSync(workersPath, 'utf8'), rawJson);
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
