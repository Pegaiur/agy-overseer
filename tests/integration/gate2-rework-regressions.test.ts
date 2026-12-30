// tests/integration/gate2-rework-regressions.test.ts — Wave 2B 双盲审返工定向回归测试

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES,
  type WorktreeAttachment,
} from '@ovsr/protocol';
import {
  IpcClient,
  createRuntimeLayout,
  createSignalsStore,
  foldPathKey,
  realpathSafe,
} from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  DriverRegistry,
  createAgyAcpDriver,
  createFakeDriver,
  type WorktreeManagerOptions,
  createWorktreeManager,
} from '@ovsr/drivers';
import {
  CaseEngine,
  SidecarService,
  startSidecar,
  type WorktreeManager,
} from '@ovsr/sidecar';
import { createMcpServer } from '@ovsr/mcp';
import { createNonWorkerEnv, formatWinNodeScriptCmd } from '../support/test-env.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FAKE_ACP_WORKER = path.join(REPO_ROOT, 'tests', 'support', 'fake-acp-worker.ts');

function makeTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function createFakeAgyBinDir(baseDir: string): string {
  const binDir = path.join(baseDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), formatWinNodeScriptCmd(FAKE_ACP_WORKER), 'utf8');
  } else {
    fs.writeFileSync(path.join(binDir, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP_WORKER}" "$@"\n`, { encoding: 'utf8', mode: 0o755 });
  }
  return binDir;
}

function withPrependedPath(binDir: string, extra?: Record<string, string>): Record<string, string | undefined> {
  const base = createNonWorkerEnv(extra);
  const currentPath = base['PATH'] ?? base['Path'] ?? process.env['PATH'] ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  return { ...base, PATH: `${binDir}${sep}${currentPath}`, ...(process.platform === 'win32' ? { Path: `${binDir}${sep}${currentPath}` } : {}) };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitUntil 超时（${timeoutMs}ms）。`);
}

test('P1 #1 回归：自定义 stop reason（changed plans）遇缺取消终帧仍落 unknown 留锁，绝不误落 failed 放锁', async () => {
  const dir = makeTempDir('ovsr-g2-rw-cause-');
  const workspaceDir = path.join(dir, 'repo');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const binDir = createFakeAgyBinDir(dir);
  const scenarioFile = path.join(dir, 'scenario.json');
  const env = withPrependedPath(binDir, { OVSR_FAKE_ACP_SCENARIO_FILE: scenarioFile });

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  // 使用较短 stopBudgetMs 的真实 agy-acp 驱动以快速验证完整强杀/缺终帧仲裁路径
  const registry = new DriverRegistry().registerAdapter(
    createAgyAcpDriver({
      baseTempDir: layout.worktreesDir,
      baseEnv: env,
      stopBudgetMs: 900,
    }),
  );

  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    // Worker 忽略 session/cancel 但响应 session/close 正常退出 -> 无 cancelled 终帧，应落 unknown/stop_without_terminal_frame 并留锁
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        sessionNewId: 'acp-custom-reason-1',
        promptMode: 'hang_cancel_delayed',
        cancelDelayMs: 60_000,
      }),
      'utf8',
    );

    const client = new IpcClient({
      host: sidecar.runtime.host,
      port: sidecar.runtime.port,
      expectedInstanceId: sidecar.runtime.instanceId,
      expectedProfile: 'next',
      timeoutMs: 10_000,
    });

    const disp = await client.request<{ ok: boolean; data: { runId: string; caseId: string } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-custom-stop-1',
          adapter: 'agy-acp',
          purpose: 'implement',
          brief: 'custom stop reason missing terminal frame',
          projectPath: workspaceDir,
          sessionKey: 'sess-custom-stop-1',
        },
      },
    });
    assert.equal(disp.statusCode, 200);
    const { runId } = disp.body.data;

    await waitUntil(() => sidecar.store!.queryRunStatus(runId)?.status === 'running');

    const stopRes = await client.request<{
      ok: boolean;
      data: { stoppedRunIds: string[]; unresolvedRunIds: string[] };
    }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'stop',
        input: { requestId: 'stop-custom-reason-1', runId, reason: 'changed plans' },
      },
    });
    assert.equal(stopRes.statusCode, 200);
    assert.deepEqual(stopRes.body.data.stoppedRunIds, []);
    assert.deepEqual(stopRes.body.data.unresolvedRunIds, [runId]);

    await waitUntil(() => {
      const s = sidecar.store!.queryRunStatus(runId)?.status;
      return s !== 'starting' && s !== 'running' && s !== 'stopping';
    });

    const runAfter = sidecar.store!.queryRunStatus(runId)!;
    assert.equal(runAfter.status, 'unknown', '缺取消终帧必须落 unknown，严禁因自定义 reason 误落 failed');
    assert.equal(runAfter.isUnresolvedUnknown, true);

    // 同一 sessionKey 必须仍被占位阻断（BUSY）
    const busyRetry = await client.request<{ ok: boolean; error: { code: string } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-custom-stop-busy',
          adapter: 'agy-acp',
          purpose: 'consult',
          brief: 'must hit session lock',
          projectPath: workspaceDir,
          sessionKey: 'sess-custom-stop-1',
        },
      },
    });
    assert.equal(busyRetry.statusCode, 409);
    assert.equal(busyRetry.body.error.code, ERROR_CODES.BUSY);
  } finally {
    await sidecar.close();
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
    } catch {
      // Windows 强杀后子进程工作目录句柄延迟释放兜底
    }
  }
});

test('P1 #2 回归：真实 agy-acp 在 onBeforeSend 前遇停止且子进程顽固拒退，严禁提前 cancelled_before_send 放锁，必须停稳落 unknown 留锁', async () => {
  const dir = makeTempDir('ovsr-g2-rw-beforesend-');
  const workspaceDir = path.join(dir, 'repo');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const binDir = createFakeAgyBinDir(dir);
  const scenarioFile = path.join(dir, 'scenario.json');
  const env = withPrependedPath(binDir, { OVSR_FAKE_ACP_SCENARIO_FILE: scenarioFile });

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: dir,
    pluginDataDir: path.join(dir, 'data'),
    tempDir: path.join(dir, 'tmp'),
    env,
  });

  const registry = new DriverRegistry().registerAdapter(
    createAgyAcpDriver({
      baseTempDir: layout.worktreesDir,
      baseEnv: env,
      stopBudgetMs: 900,
    }),
  );

  const sidecar = await startSidecar({
    layout,
    onExisting: 'error',
    idleTimeoutMs: 0,
    driverRegistry: registry,
    env,
  });

  try {
    // set_config_option 延迟 300ms（已 spawn 真实子进程，尚未进入 onBeforeSend），且关闭时顽固拒退触发强杀
    fs.writeFileSync(
      scenarioFile,
      JSON.stringify({
        sessionNewId: 'acp-beforesend-stubborn',
        setConfigDelayMs: 300,
        stubbornOnClose: true,
      }),
      'utf8',
    );

    const client = new IpcClient({
      host: sidecar.runtime.host,
      port: sidecar.runtime.port,
      expectedInstanceId: sidecar.runtime.instanceId,
      expectedProfile: 'next',
      timeoutMs: 10_000,
    });

    const disp = await client.request<{ ok: boolean; data: { runId: string; caseId: string } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-beforesend-stubborn',
          adapter: 'agy-acp',
          purpose: 'implement',
          brief: 'stop before send while child is stubborn',
          projectPath: workspaceDir,
          model: 'gemini-pro',
          sessionKey: 'sess-beforesend-stubborn',
        },
      },
    });
    assert.equal(disp.statusCode, 200);
    const { runId, caseId } = disp.body.data;

    // 等待 onBound 完成（此时子进程已启动并正处于 set_config_option -> onBeforeSend 之前窗口）
    await waitUntil(() => Boolean(sidecar.store!.queryRunDetail(runId)?.binding['geminiDir']));
    await new Promise((r) => setTimeout(r, 120));

    const stopRes = await client.request<{
      ok: boolean;
      data: { stoppedRunIds: string[]; unresolvedRunIds: string[] };
    }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'stop',
        input: { requestId: 'stop-beforesend-stubborn', runId, reason: 'abort_early' },
      },
    });
    assert.equal(stopRes.statusCode, 200);
    assert.deepEqual(stopRes.body.data.stoppedRunIds, []);
    assert.deepEqual(stopRes.body.data.unresolvedRunIds, [runId]);

    await waitUntil(() => {
      const s = sidecar.store!.queryRunStatus(runId)?.status;
      return s !== 'starting' && s !== 'running' && s !== 'stopping';
    });

    const finalRun = sidecar.store!.queryRunStatus(runId)!;
    assert.equal(finalRun.status, 'unknown', '顽固子进程强杀后严禁按 cancelled_before_send 提前放锁');
    assert.equal(finalRun.isUnresolvedUnknown, true);
    assert.equal(finalRun.stopEvidence?.forced, true);
    assert.equal(sidecar.store!.queryCaseStatus(caseId)?.remainingRuns, 0, 'unknown 严禁退还预算');

    // 写锁必须保持，并发写必报 BUSY
    const busyWrite = await client.request<{ ok: boolean; error: { code: string } }>({
      method: 'POST',
      path: '/v1/call',
      isWrite: true,
      body: {
        op: 'dispatch',
        input: {
          requestId: 'req-beforesend-busy',
          adapter: 'agy-acp',
          purpose: 'implement',
          brief: 'blocked by unsettled unknown lock',
          projectPath: workspaceDir,
        },
      },
    });
    assert.equal(busyWrite.statusCode, 409);
    assert.equal(busyWrite.body.error.code, ERROR_CODES.BUSY);
  } finally {
    await sidecar.close();
    await new Promise((r) => setTimeout(r, 150));
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
    } catch {
      // Windows 强杀后子进程工作目录句柄延迟释放兜底
    }
  }
});

test('P2 #2/#3/#4/#5 回归：worktree 并发重放回收、只读禁建树、持久目录准备失败 preStartBlocked 退预算、非法 scope 与直连类型校验', async () => {
  const dir = makeTempDir('ovsr-g2-rw-p2-');
  const workspaceDir = path.join(dir, 'repo');
  fs.mkdirSync(workspaceDir, { recursive: true });
  const store = await openStore(':memory:');
  const signalsDir = path.join(dir, 'signals');

  try {
    // 1. 并发同 requestId 幂等重放竞争：第 2 次多建的 worktree 必须被立即回收（create=2, remove=1, runs=1）
    let createCalls = 0;
    let removeCalls = 0;
    let bothCreatedResolve!: () => void;
    const bothCreated = new Promise<void>((r) => {
      bothCreatedResolve = r;
    });

    const baseMgr = createWorktreeManager({ baseTempDir: path.join(dir, 'wt') } as WorktreeManagerOptions);
    const countingMgr: WorktreeManager = {
      ...baseMgr,
      async createWorktree() {
        createCalls += 1;
        const seq = createCalls;
        if (createCalls === 2) bothCreatedResolve();
        await bothCreated;
        const wtPath = path.join(dir, `wt-${seq}`);
        fs.mkdirSync(wtPath, { recursive: true });
        return {
          attached: true,
          preverified: true,
          kind: 'worktree',
          worktreePath: wtPath,
          worktreeCwd: wtPath,
          cwdRel: '.',
          checkoutRoot: wtPath,
          checkoutKey: `git:${foldPathKey(wtPath)}`,
          repoKey: `git:${foldPathKey(workspaceDir)}`,
          scope: [],
          dirtyScopedFiles: [],
          baseline: { commitRef: 'deadbeef' },
        } satisfies WorktreeAttachment;
      },
      async removeWorktree() {
        removeCalls += 1;
        return { ok: true, stdout: '', stderr: '', exitCode: 0 };
      },
    };

    const fakeDriver = createFakeDriver({
      id: 'agy-acp',
      defaultScript: { autoSettle: true },
    });
    const registry = new DriverRegistry().registerAdapter(fakeDriver);
    const engine = new CaseEngine({
      instanceId: 'sc-p2-1',
      store,
      drivers: registry,
      signals: createSignalsStore(signalsDir),
      worktreeManager: countingMgr,
    });
    const service = new SidecarService({
      engine,
      store,
      drivers: registry,
      worktreeManager: countingMgr,
      probeWorkspaceFn: async (cwd) => ({
        cwd,
        checkoutRoot: cwd,
        checkoutKey: `git:${foldPathKey(cwd)}`,
        repoKey: `git:${foldPathKey(cwd)}`,
        cwdRel: '.',
        gitState: 'git',
      }),
    });

    const reqBody = {
      requestId: 'req-wt-race-replay',
      adapter: 'agy-acp',
      purpose: 'implement',
      isolation: 'worktree',
      brief: 'concurrent idempotent worktree dispatch',
      projectPath: workspaceDir,
    };
    const [rA, rB] = (await Promise.all([
      service.handleCall({ op: 'dispatch', input: reqBody }),
      service.handleCall({ op: 'dispatch', input: reqBody }),
    ])) as Array<{ runId: string; replayed: boolean }>;

    assert.equal(rA.runId, rB.runId);
    assert.equal(Number(rA.replayed) + Number(rB.replayed), 1);
    assert.equal(createCalls, 2);
    assert.equal(removeCalls, 1, '重放竞争败者多建的孤立 worktree 必须被回收');

    // 2. 只读成员（purpose='review'）显式指定 isolation='worktree' 必须拒绝建树
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-ro-wt',
            adapter: 'agy-acp',
            purpose: 'review',
            isolation: 'worktree',
            brief: 'read-only cannot create worktree',
            projectPath: workspaceDir,
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'worktree_requires_write_access',
    );
    assert.equal(createCalls, 2, '只读成员绝不得触发 createWorktree');

    // 3. 非法 scope（../src、绝对路径）与 Sidecar 直连非法字段类型在派发边界即拦截
    const invalidInputs: Array<Record<string, unknown>> = [
      { brief: 'bad scope rel', projectPath: workspaceDir, scope: ['../src'] },
      { brief: 'bad scope abs', projectPath: workspaceDir, scope: ['/etc/passwd'] },
      { brief: 'bad scope type', projectPath: workspaceDir, scope: 'src' },
      { brief: 'bad entry elem', projectPath: workspaceDir, entryPaths: [123] },
      { brief: 'bad sourceMode type', projectPath: workspaceDir, sourceMode: 123 },
      { brief: 'bad ephemeral type', projectPath: workspaceDir, ephemeral: 'true' },
      { brief: 'bad ws unknown key', projectPath: workspaceDir, workspace: { mode: 'direct', extra: 1 } },
      { brief: 'bad ws scope type', projectPath: workspaceDir, workspace: { mode: 'direct', scope: 'src' } },
    ];
    for (const badInput of invalidInputs) {
      await assert.rejects(
        () => service.handleCall({ op: 'dispatch', input: badInput }),
        (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
        `非法入参应报 INVALID_INPUT：${JSON.stringify(badInput)}`,
      );
    }

    // 同步校验 MCP 边界对非法 scope 与只读 worktree 均返 -32602
    const mcp = createMcpServer({
      layout: createRuntimeLayout({
        profile: 'next',
        mode: 'dev',
        rootDir: dir,
        pluginDataDir: path.join(dir, 'mcp-data'),
        tempDir: path.join(dir, 'mcp-tmp'),
        env: createNonWorkerEnv(),
      }),
      env: createNonWorkerEnv(),
    });
    const badScopeRpc = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'overseer_dispatch',
        arguments: { brief: 'bad scope', projectPath: workspaceDir, scope: ['../src'] },
      },
    });
    assert.equal(badScopeRpc?.error?.code, -32602);

    const roWtRpc = await mcp.handleMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'overseer_dispatch',
        arguments: { brief: 'ro wt', projectPath: workspaceDir, purpose: 'review', isolation: 'worktree' },
      },
    });
    assert.equal(roWtRpc?.error?.code, -32602);

    // 4. 持久会话目录准备失败（baseTempDir 被普通文件占用）-> blocked/session_dir_prepare_failed + preStartBlocked 退预算释放写锁
    const blockedBaseFile = path.join(dir, 'occupied-worktrees-file');
    fs.writeFileSync(blockedBaseFile, 'not-a-directory', 'utf8');
    const agyBlockedRegistry = new DriverRegistry().registerAdapter(
      createAgyAcpDriver({
        baseTempDir: blockedBaseFile,
        resolveExe: () => process.execPath,
      }),
    );
    const blockedEngine = new CaseEngine({
      instanceId: 'sc-p2-dir',
      store,
      drivers: agyBlockedRegistry,
      signals: createSignalsStore(signalsDir),
    });
    const blockedService = new SidecarService({
      engine: blockedEngine,
      store,
      drivers: agyBlockedRegistry,
      probeWorkspaceFn: async (cwd) => ({
        cwd,
        checkoutRoot: cwd,
        checkoutKey: `dir:${foldPathKey(cwd)}`,
        repoKey: `dir:${foldPathKey(cwd)}`,
        cwdRel: '.',
        gitState: 'non_git',
      }),
    });

    const dirFailDisp = (await blockedService.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-dir-prep-fail',
        adapter: 'agy-acp',
        purpose: 'implement',
        brief: 'persistent dir blocked by file',
        projectPath: workspaceDir,
        keepSessionDir: true,
      },
    })) as { caseId: string; runId: string };

    await waitUntil(() => {
      const s = store.queryRunStatus(dirFailDisp.runId)?.status;
      return s !== 'starting' && s !== 'running' && s !== 'stopping';
    });

    const dirFailRun = store.queryRunStatus(dirFailDisp.runId)!;
    assert.equal(dirFailRun.status, 'blocked', '持久目录准备失败必须落 blocked，严禁误落 unknown');
    assert.equal(dirFailRun.reason, 'session_dir_prepare_failed');
    assert.equal(dirFailRun.sendState, 'none');
    assert.equal(dirFailRun.isUnresolvedUnknown, false);
    assert.notEqual(dirFailRun.releasedAt, null, '启前阻断必须释放写锁占位');
    assert.equal(store.queryCaseStatus(dirFailDisp.caseId)?.state, 'waiting', '非干净终态保留 waiting 供排查续问');
    assert.equal(store.queryCaseStatus(dirFailDisp.caseId)?.remainingRuns, 0, 'V6 独立 Worker 恒守 remainingRuns=0 哨兵');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('R2 回归：只读 reuse 严禁冻结作者改动、direct 重挂保留子目录 cwdRel、派发能力预检消费实时 probe()', async () => {
  const dir = makeTempDir('ovsr-g2-r2-');
  const repoDir = path.join(dir, 'repo');
  const subDir = path.join(repoDir, 'packages', 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'index.ts'), 'export const a = 1;\n', 'utf8');
  const git = (args: string[]) =>
    execFileSync('git', ['-C', repoDir, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }).trim();
  git(['init']);
  git(['config', 'user.email', 'r2@example.com']);
  git(['config', 'user.name', 'R2 Test']);
  git(['add', '.']);
  git(['commit', '-m', 'init']);

  const store = await openStore(':memory:');
  const runsDir = path.join(dir, 'runs');
  const signalsDir = path.join(dir, 'signals');
  const wtMgr = createWorktreeManager({ baseTempDir: path.join(dir, 'wt'), runsDir });

  try {
    // --- 1. 只读 review + reuse 在原作者仍在途且有未提交草稿时，严禁把作者改动冻结为自身 frozen 交付 ---
    const drv = createFakeDriver({
      id: 'agy-acp',
      defaultScript: { autoSettle: false },
    });
    const reg = new DriverRegistry().registerAdapter(drv);
    const eng = new CaseEngine({
      instanceId: 'sc-r2-1',
      store,
      drivers: reg,
      signals: createSignalsStore(signalsDir),
      runsDir,
      worktreeManager: wtMgr,
    });
    const svc = new SidecarService({
      engine: eng,
      store,
      drivers: reg,
      worktreeManager: wtMgr,
    });

    const authorDisp = (await svc.handleCall({
      op: 'dispatch',
      input: { requestId: 'req-r2-author-wt', adapter: 'agy-acp', purpose: 'implement', isolation: 'worktree', brief: 'author edits draft', projectPath: repoDir },
    })) as { runId: string; caseId: string };
    await waitUntil(() => store.queryRunStatus(authorDisp.runId)?.status === 'running');
    const authorDetail = store.queryRunDetail(authorDisp.runId)!;
    const authorWsId = authorDetail.workspace!.id;
    fs.writeFileSync(path.join(authorDetail.workspace!.checkoutRoot, 'draft.md'), '# in-flight author draft\n', 'utf8');

    // 作者仍在途时，只读评审并发 reuse 同一工作树并先完成
    drv.enqueueScript({ autoSettle: true, outcome: { status: 'completed', summary: 'review report', reportText: 'review ok', endTurnReceived: true } });
    const revDisp = (await svc.handleCall({
      op: 'dispatch',
      input: { requestId: 'req-r2-review-reuse', adapter: 'agy-acp', purpose: 'review', workspace: { mode: 'reuse', workspaceId: authorWsId }, brief: 'read-only review', projectPath: repoDir },
    })) as { runId: string };
    await waitUntil(() => store.queryRunStatus(revDisp.runId)?.status === 'completed');

    const revDetail = store.queryRunDetail(revDisp.runId)!;
    assert.equal(revDetail.result?.['reviewBasis'], undefined, '只读 Run 绝不能产出 frozen ReviewBasis');
    assert.equal(revDetail.result?.['filesPath'], undefined);
    assert.equal(fs.existsSync(path.join(runsDir, revDisp.runId, 'files.json')), false);
    assert.equal(fs.existsSync(path.join(runsDir, revDisp.runId, 'diff.patch')), false);

    drv.getController(authorDisp.runId)?.complete({ summary: 'author done', reportText: 'done' });
    await waitUntil(() => store.queryRunStatus(authorDisp.runId)?.status === 'completed');

    // --- 2. direct 子目录首次运行 + reuse 重挂（显式子目录 & 省略路径）均保留 packages/sub 坐标 ---
    const runDirectAndWait = async (input: Record<string, unknown>) => {
      drv.enqueueScript({ autoSettle: true, outcome: { status: 'completed', summary: 'ok', reportText: 'ok', endTurnReceived: true } });
      const res = (await svc.handleCall({ op: 'dispatch', input })) as { runId: string };
      await waitUntil(() => store.queryRunStatus(res.runId)?.status === 'completed');
      return res.runId;
    };
    const subFirstId = await runDirectAndWait({ requestId: 'req-r2-direct-sub-1', adapter: 'agy-acp', purpose: 'consult', brief: 'direct in subdir', cwd: subDir });
    const directWsId = store.queryRunDetail(subFirstId)!.workspace!.id;
    const subExplicitId = await runDirectAndWait({ requestId: 'req-r2-direct-reuse-explicit', adapter: 'agy-acp', purpose: 'consult', workspace: { mode: 'reuse', workspaceId: directWsId }, brief: 'reuse explicit', cwd: subDir });
    const subOmittedId = await runDirectAndWait({ requestId: 'req-r2-direct-reuse-omitted', adapter: 'agy-acp', purpose: 'consult', workspace: { mode: 'reuse', workspaceId: directWsId }, brief: 'reuse omitted' });

    const normSub = foldPathKey(subDir);
    assert.equal(foldPathKey(drv.getController(subFirstId)!.context.cwd ?? ''), normSub);
    assert.equal(foldPathKey(drv.getController(subExplicitId)!.context.cwd ?? ''), normSub, '显式子目录重挂主检出必须保持 packages/sub');
    assert.equal(foldPathKey(drv.getController(subOmittedId)!.context.cwd ?? ''), normSub, '省略路径重挂主检出必须沿用已持久化 cwdRel');

    // --- 3. 派发能力预检必须消费实时 probe()：空 PATH 缺失 agy 在入账与建树前直接报 DRIVER_UNAVAILABLE ---
    const casesBeforeProbeFail = store.listCases({ limit: 100 }).items.length;
    const missingExeReg = new DriverRegistry().registerAdapter(
      createAgyAcpDriver({ baseTempDir: path.join(dir, 'wt'), resolveExe: () => null }),
    );
    const missingExeSvc = new SidecarService({ engine: eng, store, drivers: missingExeReg, worktreeManager: wtMgr });
    await assert.rejects(
      () => missingExeSvc.handleCall({
        op: 'dispatch',
        input: { requestId: 'req-r2-missing-exe', adapter: 'agy-acp', purpose: 'implement', isolation: 'worktree', brief: 'fail preflight', projectPath: repoDir },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.DRIVER_UNAVAILABLE && err.reason === 'executable_not_found',
    );
    assert.equal(store.listCases({ limit: 100 }).items.length, casesBeforeProbeFail, '实时探测不可用必须在入账前拒绝');

    // 实时 probe 收窄 supportsImages=false 时，带 imagePaths 的请求在入账前报 UNSUPPORTED/capability_unsupported
    const baseFakeImg = createFakeDriver({ id: 'agy-acp' });
    const narrowedImgReg = new DriverRegistry().registerAdapter({
      id: 'agy-acp',
      label: baseFakeImg.label,
      transport: baseFakeImg.transport,
      implemented: true,
      capabilities: baseFakeImg.capabilities,
      start: (ctx) => baseFakeImg.start(ctx),
      async probe() {
        return {
          id: 'agy-acp', available: true, reason: null, warnings: [],
          capabilities: { adapter: 'agy-acp', role: 'acp', stop: 'process', inlinePeer: true, resumeSession: true, supportsImages: false, supportsWorktree: true, memoryIsolation: 'none', defaultMemoryScope: null },
        };
      },
    });
    const narrowedImgSvc = new SidecarService({ engine: eng, store, drivers: narrowedImgReg, worktreeManager: wtMgr });
    await assert.rejects(
      () => narrowedImgSvc.handleCall({
        op: 'dispatch',
        input: { requestId: 'req-r2-narrowed-img', adapter: 'agy-acp', purpose: 'consult', imagePaths: ['shot.png'], brief: 'fail cap preflight', projectPath: repoDir },
      }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED && err.reason === 'capability_unsupported',
    );
    assert.equal(store.listCases({ limit: 100 }).items.length, casesBeforeProbeFail);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 80 });
  }
});
