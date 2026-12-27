// tests/integration/wave1-runtime-hardening.test.ts — Wave 1 端到端集成测试（活动闭环、诊断落盘、盲审零泄漏、Query 校验、resume.reason 与 Codex 命名/项目匹配）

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
import { createSignalsStore } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  CODEX_APP_SERVER_ARGS,
  DriverRegistry,
  createCodexGptDriver,
  createFakeDriver,
  type DriverAdapter,
} from '@ovsr/drivers';
import { CaseEngine, SidecarService } from '@ovsr/sidecar';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CODEX_SCRIPT = path.resolve(__dirname, '..', 'support', 'fake-codex-server.ts');

function withTempDir(prefix: string): string {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeFakeCodexSpawnSpec(scenario: Record<string, unknown>, dir: string) {
  const scenarioPath = path.join(dir, `codex-w1-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario), 'utf8');
  return {
    buildSpawnSpec: ({
      defaultArgs,
      env,
    }: {
      readonly defaultCommand: string;
      readonly defaultArgs: readonly string[];
      readonly cwd: string;
      readonly env: Record<string, string>;
      readonly mode: 'main' | 'readback';
    }) => {
      assert.deepEqual(defaultArgs, CODEX_APP_SERVER_ARGS);
      return {
        command: process.execPath,
        args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
        env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: scenarioPath },
      };
    },
  };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.fail(`等待条件超时（${timeoutMs}ms）`);
}

test('Store recordRunActivityTx 与 markStartedTx：防启动期倒覆盖、裁剪 256 字符、合并 toolEvents 与 STALE_CONTROL 拦截', async () => {
  const dir = withTempDir('ovsr-w1-store-activity-');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    const started = store.startCase({
      requestId: 'req-act-1',
      instanceId: 'inst-1',
      projectId: 'proj-1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: { cwd: dir, checkoutRoot: dir, checkoutKey: `dir:${dir}`, repoKey: `dir:${dir}`, cwdRel: '.', gitState: 'non_git' },
      title: '活动测试',
      brief: '测试活动写入',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      canonicalIntent: '{"brief":"测试活动写入"}',
    });

    // 1. 启动前早到的真实活动（含换行和超长文本）
    store.recordRunActivity({
      runId: started.runId,
      instanceId: 'inst-1',
      activityText: `早到工具\n${'X'.repeat(320)}`,
      toolEvents: [{ id: 'tc-early', title: 'read_file', status: 'running' }],
    });
    const beforeStart = store.queryRunDetail(started.runId)!;
    assert.ok(beforeStart.activityText!.startsWith('早到工具 '));
    assert.ok(beforeStart.activityText!.length <= 256);
    assert.equal(beforeStart.activityText!.includes('\n'), false);
    assert.deepEqual(beforeStart.result?.['toolEvents'], [{ id: 'tc-early', title: 'read_file', status: 'running' }]);

    // 2. markStarted 传入默认 prompt_sent / turn_started 严禁倒覆盖已到达的真实活动
    store.markStarted({
      runId: started.runId,
      instanceId: 'inst-1',
      activityText: 'prompt_sent',
    });
    const afterStart = store.queryRunDetail(started.runId)!;
    assert.equal(afterStart.activityText, beforeStart.activityText);

    // 3. 错误实例写入抛 STALE_CONTROL
    assert.throws(
      () => store.recordRunActivity({ runId: started.runId, instanceId: 'inst-other', activityText: 'bad' }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL,
    );

    // 4. 结算后写活动抛 STALE_CONTROL，绝不覆盖终态 activity_text
    store.commitRunSettlementAndAdvance({
      runId: started.runId,
      instanceId: 'inst-1',
      status: 'completed',
      reason: 'end_turn',
    });
    assert.throws(
      () => store.recordRunActivity({ runId: started.runId, instanceId: 'inst-1', activityText: 'late' }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.STALE_CONTROL,
    );
    assert.equal(store.queryRunStatus(started.runId)!.activityText, '执行完成');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CaseEngine：运行期活动闭环、早退保留最后 toolEvents 快照、单发/多成员 outcome.message 落盘与轮内回执最终结算原因', async () => {
  const dir = withTempDir('ovsr-w1-engine-diag-');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'signals');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);

  try {
    let failWaitMode = false;
    let stopThrowMode = false;
    let emitLateActivityAfterFinish = false;

    const customAdapter: DriverAdapter = {
      id: 'agy-acp',
      label: 'Test ACP',
      transport: 'acp',
      implemented: true,
      capabilities: {
        role: 'acp',
        stop: 'process',
        inlinePeer: true,
        resumeSession: true,
        supportsImages: true,
        supportsWorktree: true,
        memoryIsolation: 'none',
        defaultMemoryScope: null,
      },
      async start(context: DriverStartContextPort): Promise<DriverRunHandlePort> {
        await context.hooks?.onBeforeSend?.();
        context.hooks?.onActivity?.('工具步 1', undefined, 'tool_call', {
          toolEvents: [{ id: 'tc-1', title: 'grep_search', status: 'running' }],
        });
        await context.hooks?.onStarted?.({ activityText: 'prompt_sent' });
        context.hooks?.onActivity?.('工具步 2', undefined, 'tool_call_update', {
          toolEvents: [
            { id: 'tc-1', title: 'grep_search', status: 'completed' },
            { id: 'tc-2', title: 'view_file', status: 'running' },
          ],
        });

        const handle: DriverRunHandlePort = {
          runId: context.runId,
          capabilities: { stop: 'process' },
          endTurnReceived: false,
          async stop(): Promise<StopEvidence | null> {
            if (stopThrowMode) {
              throw new Error('stop_failed_boom Authorization: Bearer sk-stop-secret');
            }
            return {
              protocolStop: true,
              forced: false,
              killExit: null,
              exitSeen: true,
              closeSeen: true,
              residualRisk: null,
            };
          },
          async wait(): Promise<DriverRunOutcomePort> {
            if (failWaitMode) {
              throw new Error('adapter wait crash api_key=crash-secret-42');
            }
            if (emitLateActivityAfterFinish) {
              setTimeout(() => {
                context.hooks?.onActivity?.('结算后迟到活动不应落库');
              }, 20);
            }
            return {
              status: 'failed',
              reason: 'prompt_failed',
              message: '服务端返回错误 Bearer sk-msg-999999',
              result: {
                toolEvents: [{ id: 'tc-final', title: 'driver_final', status: 'completed' }],
              },
            };
          },
        };
        return handle;
      },
    };

    const drivers = new DriverRegistry();
    drivers.registerAdapter(customAdapter);
    const engine = new CaseEngine({
      instanceId: 'inst-w1',
      store,
      drivers,
      signals,
      runsDir,
      activityThrottleMs: 1_500,
    });

    // 1. 正常终态：驱动最终 toolEvents 生效、outcome.message 脱敏写入 diagnosticMessage、迟到活动绝不倒覆盖终态
    emitLateActivityAfterFinish = true;
    const s1 = engine.startSingleCase(
      {
        requestId: 'req-diag-1',
        instanceId: 'inst-w1',
        projectId: 'proj-1',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: { cwd: dir, checkoutRoot: dir, checkoutKey: `dir:${dir}`, repoKey: `dir:${dir}`, cwdRel: '.', gitState: 'non_git' },
        title: '单发诊断测试',
        brief: '测试单发诊断落盘',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        canonicalIntent: '{"brief":"测试单发诊断落盘"}',
      },
      { ephemeralTriState: 'unspecified', cwd: dir, cwdRel: '.' },
    );
    await waitForCondition(() => store.queryRunStatus(s1.runId)?.status === 'failed');
    await new Promise((r) => setTimeout(r, 60));
    const d1 = store.queryRunDetail(s1.runId)!;
    assert.equal(d1.activityText, '执行失败');
    assert.deepEqual(d1.result?.['toolEvents'], [{ id: 'tc-final', title: 'driver_final', status: 'completed' }]);
    assert.match(String(d1.result?.['diagnosticMessage']), /服务端返回错误/);
    assert.equal(String(d1.result?.['diagnosticMessage']).includes('sk-msg-999999'), false);

    // 2. 异常早退（handle.wait 抛错）：保留节流器回收的最后 toolEvents 快照与脱敏 diagnosticMessage
    emitLateActivityAfterFinish = false;
    failWaitMode = true;
    const s2 = engine.startSingleCase(
      {
        requestId: 'req-diag-2',
        instanceId: 'inst-w1',
        projectId: 'proj-1',
        projectRoot: dir,
        frozenCwd: dir,
        workspace: { cwd: dir, checkoutRoot: dir, checkoutKey: `dir:${dir}`, repoKey: `dir:${dir}`, cwdRel: '.', gitState: 'non_git' },
        title: '早退快照测试',
        brief: '测试早退保留最后快照',
        adapter: 'agy-acp',
        purpose: 'consult',
        access: 'read',
        canonicalIntent: '{"brief":"测试早退保留最后快照"}',
      },
      { ephemeralTriState: 'unspecified', cwd: dir, cwdRel: '.' },
    );
    await waitForCondition(() => store.queryRunStatus(s2.runId)?.status === 'unknown');
    const d2 = store.queryRunDetail(s2.runId)!;
    assert.deepEqual(d2.result?.['toolEvents'], [
      { id: 'tc-1', title: 'grep_search', status: 'completed' },
      { id: 'tc-2', title: 'view_file', status: 'running' },
    ]);
    assert.match(String(d2.result?.['diagnosticMessage']), /adapter wait crash/);
    assert.equal(String(d2.result?.['diagnosticMessage']).includes('crash-secret-42'), false);

    // 3. Store SettleAndAdvanceResult（含幂等重放）返回最终有效 reason（未停稳强降 unknown 覆盖原 reason）
    const multiStart = store.startMultiMemberCase({
      requestId: 'req-multi-reason-1',
      instanceId: 'inst-w1',
      projectId: 'proj-1',
      projectRoot: dir,
      frozenCwd: dir,
      workspace: { cwd: dir, checkoutRoot: dir, checkoutKey: `dir:${dir}`, repoKey: `dir:${dir}`, cwdRel: '.', gitState: 'non_git' },
      planInput: {
        template: 'consult',
        brief: '测试多成员结算有效原因',
        members: [{ id: 'm1', workerId: 'worker', adapter: 'agy-acp', role: 'advisor', access: 'read', purpose: 'consult' }],
      },
    });
    const mRunId = multiStart.runIds[0]!;
    const firstSettle = store.settleRunAndAdvanceWithSavepoint({
      runId: mRunId,
      instanceId: 'inst-w1',
      status: 'blocked',
      reason: 'interaction_unavailable',
      stopEvidence: {
        protocolStop: false,
        forced: true,
        killExit: 0,
        exitSeen: true,
        closeSeen: true,
        residualRisk: 'descendants_unverified',
      },
    });
    assert.equal(firstSettle.runStatus, 'unknown');
    assert.equal(firstSettle.reason, 'descendants_unverified');
    assert.equal(firstSettle.idempotentReplay, false);

    const replaySettle = store.settleRunAndAdvanceWithSavepoint({
      runId: mRunId,
      instanceId: 'inst-w1',
      status: 'blocked',
      reason: 'interaction_unavailable',
      stopEvidence: {
        protocolStop: false,
        forced: true,
        killExit: 0,
        exitSeen: true,
        closeSeen: true,
        residualRisk: 'descendants_unverified',
      },
    });
    assert.equal(replaySettle.idempotentReplay, true);
    assert.equal(replaySettle.runStatus, 'unknown');
    assert.equal(replaySettle.reason, 'descendants_unverified');

    await engine.disposeAll();
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SidecarService：盲审活动/诊断零泄漏、list(caseId) SQL 过滤、跨视图参数拒收与 case(resume).reason 落盘', async () => {
  const dir = withTempDir('ovsr-w1-service-');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'signals');
  fs.mkdirSync(runsDir, { recursive: true });
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);
  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    capabilities: { stop: 'process' },
    defaultScript: { autoSettle: false },
  });
  const drivers = new DriverRegistry();
  drivers.registerAdapter(fakeAgy);
  const engine = new CaseEngine({
    instanceId: 'inst-svc',
    store,
    drivers,
    signals,
    runsDir,
    activityThrottleMs: 10,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers,
    runsDir,
  });

  try {
    // 1. 启动盲审 consult（2 名顾问）并写入活动与诊断，核验外部视角零泄漏
    const blindStarted = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-blind-1',
        template: 'consult',
        independentReview: true,
        brief: '机密盲审任务',
        projectPath: dir,
        members: [
          { id: 'm1', workerId: 'worker', adapter: 'agy-acp', role: 'advisor', access: 'read', purpose: 'consult' },
          { id: 'm2', workerId: 'worker', adapter: 'agy-acp', role: 'advisor', access: 'read', purpose: 'consult' },
        ],
      },
    })) as { caseId: string; runIds: string[] };

    const [blindRun1, blindRun2] = blindStarted.runIds as [string, string];
    await waitForCondition(() => Boolean(fakeAgy.getController(blindRun1) && fakeAgy.getController(blindRun2)));

    // 写入运行期活动与工具轨迹 + 模拟 turnId 绑定
    store.markBeforeSend({ runId: blindRun1, instanceId: 'inst-svc', turnId: 'secret-turn-1' });
    store.recordRunActivity({
      runId: blindRun1,
      instanceId: 'inst-svc',
      activityText: '绝密活动轨迹不应外泄',
      toolEvents: [{ id: 'tc-secret', title: 'read secret.env', status: 'running' }],
    });

    // 外部 status / detail 已拆除盲审硬锁，真实活动、turnId 与诊断信息直出（Worker 隔离由独立入口把关）
    const extStatus = (await service.handleCall({
      op: 'query',
      input: { view: 'status', runId: blindRun1 },
    })) as Record<string, unknown>;
    assert.notEqual(extStatus['hidden'], true);
    assert.equal(extStatus['turnId'], 'secret-turn-1');
    assert.equal(String(extStatus['activityText']).includes('绝密'), true);

    const extDetail = (await service.handleCall({
      op: 'query',
      input: { view: 'detail', runId: blindRun1 },
    })) as Record<string, unknown>;
    assert.notEqual(extDetail['hidden'], true);
    assert.equal(extDetail['turnId'], 'secret-turn-1');
    assert.equal(store.checkRunEligibleForWorkerSource(blindRun1).eligible, false);

    // 令 m1 带诊断信息失败，确认外部 detail 直出诊断信息
    fakeAgy.getController(blindRun1)!.settle({
      status: 'failed',
      reason: 'prompt_failed',
      message: '绝密失败诊断不应泄漏',
    });
    await waitForCondition(() => store.queryRunStatus(blindRun1, 'internal_gather')?.status === 'failed');
    const extDetailAfterFail = (await service.handleCall({
      op: 'query',
      input: { view: 'detail', runId: blindRun1 },
    })) as Record<string, unknown>;
    assert.equal(JSON.stringify(extDetailAfterFail).includes('绝密失败诊断'), true);

    // 令 m2 完成使 Case 进入 waiting
    fakeAgy.getController(blindRun2)!.settle({ status: 'completed', reason: 'end_turn', reportText: 'm2 报告' });
    await waitForCondition(() => store.queryCaseStatus(blindStarted.caseId)?.state === 'waiting');

    // 2. 启动另一个普通 Case，校验 list(caseId) 精确 SQL 分页前过滤，不串入其他 Case 的 Run
    const otherStarted = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-other-1',
        brief: '无关单发任务',
        adapter: 'agy-acp',
        projectPath: dir,
      },
    })) as { caseId: string; runId: string };
    await waitForCondition(() => Boolean(fakeAgy.getController(otherStarted.runId)));
    fakeAgy.getController(otherStarted.runId)!.settle({
      status: 'completed',
      reason: 'end_turn',
      reportText: 'done',
    });
    await waitForCondition(() => store.queryRunStatus(otherStarted.runId)?.status === 'completed');

    const filteredList = (await service.handleCall({
      op: 'query',
      input: { view: 'list', caseId: otherStarted.caseId, limit: 1 },
    })) as { runs: Array<{ runId: string; caseId: string }> };
    assert.equal(filteredList.runs.length, 1);
    assert.equal(filteredList.runs[0]!.runId, otherStarted.runId);
    assert.equal(filteredList.runs[0]!.caseId, otherStarted.caseId);

    // 3. Sidecar query 跨视图错传参数 Fail-Closed 拒收 INVALID_INPUT
    await assert.rejects(
      () => service.handleCall({ op: 'query', input: { view: 'status', runId: otherStarted.runId, includeActivity: true } }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'unsupported_query_param',
    );
    await assert.rejects(
      () => service.handleCall({ op: 'query', input: { view: 'list', includeWorkers: true } }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT && err.reason === 'unsupported_query_param',
    );

    // 4. case(resume).reason 持久化至 control(resume) 帖
    const blindCaseStatus = store.queryCaseStatus(blindStarted.caseId)!;
    const resumed = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-resume-reason-1',
        caseId: blindStarted.caseId,
        expectedRevision: blindCaseStatus.revision,
        next: 'continue',
        reason: '补跑失败盲审席位',
        extraRuns: 1,
      },
    })) as { runIds?: string[] };
    const reqSnap = store.queryRequest('req-resume-reason-1', 'internal_gather')!;
    assert.equal(reqSnap.payload['reason'], '补跑失败盲审席位');
    assert.equal(reqSnap.receipt['reason'], '补跑失败盲审席位');

    for (const rid of resumed.runIds ?? []) {
      await waitForCondition(() => Boolean(fakeAgy.getController(rid)));
      fakeAgy.getController(rid)!.settle({ status: 'completed', reason: 'end_turn', reportText: 'resumed ok' });
    }
    await waitForCondition(() => store.queryCaseStatus(blindStarted.caseId)?.state === 'waiting');
    await engine.disposeAll();
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-gpt 集成：worktree 按 sourceCheckoutRoot 匹配主项目、持久新线程设 threadTitle、临时/续聊跳过 thread/name/set', async () => {
  const dir = withTempDir('ovsr-w1-codex-title-');
  const mainRepoDir = path.join(dir, 'main-repo');
  const wtDir = path.join(dir, 'wt-temp-1234');
  fs.mkdirSync(mainRepoDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  const logPersist = path.join(dir, 'log-persist.json');
  const logEph = path.join(dir, 'log-eph.json');
  const logResume = path.join(dir, 'log-resume.json');

  try {
    // 1. 持久新线程（worktree 场景）：以 sourceCheckoutRoot 匹配主项目，且调用 thread/name/set
    const driverPersist = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: logPersist,
          startThreadId: 'thr-wt-1',
          turnStartId: 'turn-wt-1',
          projectsPages: [
            [{ id: 'proj-main-repo', name: 'main-repo', roots: [mainRepoDir] }],
          ],
          finalText: 'worktree review ok',
        },
        dir,
      ),
    });
    const h1 = await driverPersist.start({
      runId: 'run-wt-1',
      instanceId: 'inst-1',
      caseId: 'case-abcdef12-3456',
      segment: 1,
      memberId: 'm1',
      role: 'gpt',
      adapter: 'codex-gpt',
      purpose: 'review',
      access: 'read',
      brief: '审查主仓改动',
      ephemeralTriState: 'persistent',
      ephemeral: false,
      cwd: wtDir,
      worktree: {
        kind: 'worktree',
        attached: true,
        worktreePath: wtDir,
        worktreeCwd: wtDir,
        checkoutRoot: wtDir,
        checkoutKey: `git:${wtDir}`,
        repoKey: `repo:${mainRepoDir}`,
        cwdRel: '.',
        scope: [],
        dirtyScopedFiles: [],
        baseline: { commitRef: 'abc1234' },
        sourceCheckoutRoot: mainRepoDir,
      },
      threadTitle: 'OVSR · salon · case-abc · m1',
      fallbackProjectName: 'main-repo',
    });
    const out1 = await h1.wait();
    assert.equal(out1.status, 'completed');
    assert.equal(out1.bindingPatch?.['desktopProjectId'], 'proj-main-repo');
    const rec1 = JSON.parse(fs.readFileSync(logPersist, 'utf8')) as {
      methods: string[];
      paramsByMethod: Record<string, Array<Record<string, unknown>>>;
    };
    const nameReq1 = rec1.paramsByMethod['thread/name/set']?.[0];
    assert.ok(nameReq1);
    assert.equal(nameReq1['name'], 'OVSR · salon · case-abc · m1');
    const startReq1 = rec1.paramsByMethod['thread/start']?.[0];
    assert.equal(startReq1?.['projectId'], 'proj-main-repo');

    // 2. 临时线程：即使传入 threadTitle 也严禁调用 thread/name/set
    const driverEph = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: logEph,
          startThreadId: 'thr-eph-1',
          turnStartId: 'turn-eph-1',
          finalText: 'ephemeral ok',
        },
        dir,
      ),
    });
    const h2 = await driverEph.start({
      runId: 'run-eph-1',
      instanceId: 'inst-1',
      caseId: 'case-eph-1',
      segment: 1,
      memberId: 'm1',
      role: 'gpt',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      brief: '临时咨询',
      ephemeralTriState: 'ephemeral',
      ephemeral: true,
      cwd: mainRepoDir,
      threadTitle: '不应被设置的临时标题',
    });
    const out2 = await h2.wait();
    assert.equal(out2.status, 'completed');
    const rec2 = JSON.parse(fs.readFileSync(logEph, 'utf8')) as {
      methods: string[];
    };
    assert.equal(rec2.methods.includes('thread/name/set'), false);

    // 3. 续聊线程：即使传入 threadTitle 也严禁调用 thread/name/set
    const driverResume = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: logResume,
          turnStartId: 'turn-res-2',
          readTurns: [{ id: 'turn-res-1', status: 'completed', items: [] }],
          finalText: 'resumed ok',
        },
        dir,
      ),
    });
    const h3 = await driverResume.start({
      runId: 'run-res-2',
      instanceId: 'inst-1',
      caseId: 'case-res-1',
      segment: 2,
      memberId: 'm1',
      role: 'gpt',
      adapter: 'codex-gpt',
      purpose: 'consult',
      access: 'read',
      brief: '继续讨论',
      ephemeralTriState: 'persistent',
      ephemeral: false,
      cwd: mainRepoDir,
      threadId: 'thr-existing-1',
      expectedLastTurnId: 'turn-res-1',
      threadTitle: '续聊不应覆盖旧标题',
    });
    const out3 = await h3.wait();
    assert.equal(out3.status, 'completed');
    const rec3 = JSON.parse(fs.readFileSync(logResume, 'utf8')) as {
      methods: string[];
    };
    assert.equal(rec3.methods.includes('thread/name/set'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SidecarService -> CaseEngine -> codex-gpt：单发持久线程传 caseTitle 与 salon_blind 持久 seed 强脱敏中性标题', async () => {
  const dir = withTempDir('ovsr-w1-e2e-codex-');
  const repoDir = path.join(dir, 'my-cool-repo');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'signals');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  const logSingle = path.join(dir, 'log-single.json');
  const logSalon = path.join(dir, 'log-salon.json');
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const signals = createSignalsStore(signalsDir);

  try {
    // 1. 单发持久线程：传递 caseTitle 且存在异盘根证据时返回 unmatched（保留实际 cwd，不误关联他盘项目）
    const singleCodex = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: logSingle,
          startThreadId: 'thr-single-1',
          turnStartId: 'turn-single-1',
          projectsPages: [[{ id: 'proj-fallback-1', name: 'my-cool-repo', roots: ['Z:\\Virtual\\other'] }]],
          finalText: 'single persistent ok',
        },
        dir,
      ),
    });
    const singleDrivers = new DriverRegistry();
    singleDrivers.registerAdapter(singleCodex);
    const singleEngine = new CaseEngine({
      instanceId: 'inst-codex-1',
      store,
      drivers: singleDrivers,
      signals,
      runsDir,
    });
    const singleService = new SidecarService({
      engine: singleEngine,
      store,
      drivers: singleDrivers,
      runsDir,
    });

    const singleRes = (await singleService.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-single-codex-1',
        adapter: 'codex-gpt',
        ephemeral: false,
        title: '单发自定义标题',
        brief: '普通单发简报',
        projectPath: repoDir,
      },
    })) as { runId: string };
    await waitForCondition(() => store.queryRunStatus(singleRes.runId)?.status === 'completed');
    const singleDetail = store.queryRunDetail(singleRes.runId)!;
    assert.equal(singleDetail.binding['desktopProjectId'], undefined);
    assert.ok(Array.isArray(singleDetail.result?.['warnings']) && (singleDetail.result['warnings'] as string[]).includes('desktop_project_unmatched'));
    const singleRec = JSON.parse(fs.readFileSync(logSingle, 'utf8')) as {
      methods: string[];
      paramsByMethod: Record<string, Array<Record<string, unknown>>>;
    };
    assert.equal(String(singleRec.paramsByMethod['thread/start']?.[0]?.['cwd'] ?? '').replaceAll('\\', '/').toLowerCase(), repoDir.replaceAll('\\', '/').toLowerCase());
    const singleNameReq = singleRec.paramsByMethod['thread/name/set']?.[0];
    assert.equal(singleNameReq?.['name'], '单发自定义标题');

    // 2. salon_blind 持久 seed：即使传了敏感 brief 与 alias，thread/name/set 仍强制中性脱敏格式
    const salonCodex = createCodexGptDriver({
      ...makeFakeCodexSpawnSpec(
        {
          logPath: logSalon,
          startThreadId: 'thr-salon-seed-1',
          turnStartId: 'turn-salon-seed-1',
          projectsPages: [[{ id: 'proj-salon-1', name: 'my-cool-repo', roots: [repoDir] }]],
          finalText: 'salon blind seed ok',
        },
        dir,
      ),
    });
    const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    capabilities: { stop: 'process' },
    defaultScript: { autoSettle: false },
  });
    const salonDrivers = new DriverRegistry();
    salonDrivers.registerAdapter(salonCodex);
    salonDrivers.registerAdapter(fakeAgy);
    const salonEngine = new CaseEngine({
      instanceId: 'inst-codex-2',
      store,
      drivers: salonDrivers,
      signals,
      runsDir,
    });
    const salonService = new SidecarService({
      engine: salonEngine,
      store,
      drivers: salonDrivers,
      runsDir,
    });

    const salonRes = (await salonService.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-salon-blind-seed-1',
        template: 'salon',
        startMode: 'blind_parallel',
        title: '机密沙龙议题',
        brief: '绝密沙龙简报绝不外泄',
        projectPath: repoDir,
        members: [
          { id: 'm1', alias: '绝密别名甲', workerId: 'gpt-expert', adapter: 'codex-gpt', role: 'peer', access: 'read', purpose: 'consult' },
          { id: 'm2', alias: '绝密别名乙', workerId: 'worker', adapter: 'agy-acp', role: 'peer', access: 'read', purpose: 'consult' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    const [codexRunId, agyRunId] = salonRes.runIds as [string, string];
    await waitForCondition(() => store.queryRunStatus(codexRunId, 'internal_gather')?.status === 'completed');

    const salonRec = JSON.parse(fs.readFileSync(logSalon, 'utf8')) as {
      methods: string[];
      paramsByMethod: Record<string, Array<Record<string, unknown>>>;
    };
    const salonNameReq = salonRec.paramsByMethod['thread/name/set']?.[0];
    assert.ok(salonNameReq, 'salon_blind 持久 seed 应调用 thread/name/set');
    assert.equal(salonNameReq['name'], `OVSR · salon · ${salonRes.caseId.replace(/^case-/, '').slice(0, 8)} · m1`);
    assert.equal(String(salonNameReq['name']).includes('绝密'), false);

    // 令 m2 失败使 Case 安全转入 waiting，避免进入下一轮 salon_turn 占用临时目录句柄
    await waitForCondition(() => Boolean(fakeAgy.getController(agyRunId)));
    fakeAgy.getController(agyRunId)!.settle({ status: 'failed', reason: 'test_stop_after_seed' });
    await waitForCondition(() => store.queryCaseStatus(salonRes.caseId)?.state === 'waiting');

    await singleEngine.disposeAll();
    await salonEngine.disposeAll();
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
