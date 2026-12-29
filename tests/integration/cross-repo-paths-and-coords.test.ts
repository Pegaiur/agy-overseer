// tests/integration/cross-repo-paths-and-coords.test.ts — Wave 2.2 跨仓路径发现、选择器、复挂坐标、非 Git 回溯与能力交集回归（契约 D + P1-6 + P1-7 + P2-3）

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ContractError,
  ERROR_CODES,
  STATIC_DRIVER_CAPABILITIES,
  extractReuseWorkspaceId,
  hasExplicitWorkspaceSelectorOrReuse,
  type DriverRunHandlePort,
  type DriverStartContextPort,
  type StopEvidence,
} from '@ovsr/protocol';
import { createSignalsStore, foldPathKey, probeWorkspace, realpathSafe } from '@ovsr/platform';
import {
  DriverRegistry,
  createAgyAcpDriver,
  createCodexGptDriver,
  createHermesAcpDriver,
  createWorktreeManager,
  type DriverAdapter,
  type SourceRunRecordLike,
} from '@ovsr/drivers';
import { openStore } from '@ovsr/store';
import { CaseEngine, PeerInlineHub, SidecarService, WorkersConfigLoader } from '@ovsr/sidecar';
import {
  InvalidParamsError,
  RootsManager,
  hasExplicitWorkspaceInPayload,
  validateCaseInput,
  validateDispatchInput,
  validateSubmitWaitInput,
} from '@ovsr/mcp';

const FAKE_ACP_WORKER = path.resolve(process.cwd(), 'tests/support/fake-acp-worker.ts');
const FAKE_CODEX_SCRIPT = path.resolve(process.cwd(), 'tests/support/fake-codex-server.ts');

const CLEAN_STOP: StopEvidence = {
  protocolStop: true,
  forced: false,
  killExit: null,
  exitSeen: true,
  closeSeen: true,
  residualRisk: null,
};

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir: string): void {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  fs.mkdirSync(path.join(repoDir, 'packages', 'sub-a'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'packages', 'sub-b'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'root\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'packages', 'sub-a', 'README.md'), 'sub-a\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'packages', 'sub-b', 'README.md'), 'sub-b\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
}

async function waitUntil(pred: () => boolean, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('等待超时');
}

function makeFakeCodexScenarioFile(dir: string, finalText: string): string {
  const scenarioPath = path.join(dir, 'codex-ng-scenario.json');
  fs.writeFileSync(
    scenarioPath,
    JSON.stringify({ startThreadId: 'thr-ng-1', turnStartId: 'turn-ng-1', finalText }),
    'utf8',
  );
  return scenarioPath;
}

test('Wave 2.2 MCP 封闭键路径校验、远程 file://host/ 拒绝、WORKSPACE_AMBIGUOUS 指引与 config.workspace.reuse 识别', async () => {
  // 1. dispatch 仅校验 projectPath/cwd 且严禁扩展 DISPATCH_KEYS
  assert.throws(
    () => validateDispatchInput({ brief: 'rel cwd', cwd: './packages/a' }),
    (err: unknown) => err instanceof InvalidParamsError && err.code === -32602,
  );
  assert.throws(
    () => validateDispatchInput({ brief: 'remote file uri', cwd: 'file://remote-host/share/repo' }),
    (err: unknown) => err instanceof InvalidParamsError && err.code === -32602,
  );
  assert.throws(
    () => validateDispatchInput({ brief: 'forbidden key', workspacePath: 'C:\\repo' }),
    (err: unknown) => err instanceof InvalidParamsError && err.code === -32602,
  );
  assert.throws(
    () => validateDispatchInput({ brief: 'forbidden key', targetPath: 'C:\\repo' }),
    (err: unknown) => err instanceof InvalidParamsError && err.code === -32602,
  );

  // 2. case(open) 校验全部 4 个路径选择器键（projectPath / cwd / workspacePath / targetPath）
  for (const key of ['projectPath', 'cwd', 'workspacePath', 'targetPath'] as const) {
    assert.throws(
      () =>
        validateCaseInput({
          action: 'open',
          requestId: `req-rel-${key}`,
          brief: 'rel case path',
          members: [{ id: 'm1', adapter: 'agy-acp' }],
          [key]: 'relative/subdir',
        }),
      (err: unknown) => err instanceof InvalidParamsError && err.code === -32602,
      `case 必须拒收相对路径 ${key}`,
    );
  }

  // 3. workspace.reuse 优先级共享识别（MCP + submit_wait + protocol）
  const cfgReusePayload = {
    action: 'open',
    requestId: 'req-cfg-reuse-1',
    brief: 'reuse via workspace',
    members: [{ id: 'm1', adapter: 'agy-acp' }],
    workspace: { mode: 'reuse', workspaceId: 'ws-123' },
  };
  assert.equal(extractReuseWorkspaceId({ config: { workspace: { mode: 'reuse', workspaceId: 'ws-123' } } }), 'ws-123');
  assert.equal(extractReuseWorkspaceId(cfgReusePayload), 'ws-123');
  assert.equal(hasExplicitWorkspaceSelectorOrReuse(cfgReusePayload), true);
  assert.equal(hasExplicitWorkspaceInPayload(cfgReusePayload), true);
  const swValidated = validateSubmitWaitInput(cfgReusePayload);
  assert.equal(swValidated.needsWorkspaceRoot, false, '无根宿主 workspace.reuse 必须跳过 roots/list');

  // 4. roots.ts 拒绝远程 file://host/ URI，并在多根时给出明确传参指引
  const rootsRemoteOnly = new RootsManager({
    sendRequest: async () => ({
      roots: [{ uri: 'file://remote-host/share/repo', name: 'remote' }],
    }),
  });
  rootsRemoteOnly.setCapabilities({ supported: true, listChanged: false });
  await assert.rejects(
    () => rootsRemoteOnly.resolveUniqueRoot(),
    (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.WORKSPACE_REQUIRED,
  );

  const dir = makeTempDir('ovsr-w22-roots-');
  const r1 = path.join(dir, 'repo-one');
  const r2 = path.join(dir, 'repo-two');
  fs.mkdirSync(r1, { recursive: true });
  fs.mkdirSync(r2, { recursive: true });
  try {
    const toFileUri = (p: string) =>
      `file:///${p.replaceAll('\\', '/').replace(/^\/+/, '')}`;
    const rootsMulti = new RootsManager({
      sendRequest: async () => ({
        roots: [
          { uri: 'file://evil-host/share/ignored' },
          { uri: toFileUri(r1) },
          { uri: toFileUri(r2) },
        ],
      }),
    });
    rootsMulti.setCapabilities({ supported: true, listChanged: false });
    await assert.rejects(
      () => rootsMulti.resolveUniqueRoot(),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.WORKSPACE_AMBIGUOUS &&
        err.message.includes('projectPath') &&
        err.message.includes('workspace:{mode:"reuse",workspaceId}'),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Wave 2.2 无根宿主 config.workspace.reuse（单发与多席）、worktree 复挂三态坐标优先级与首轮坐标锚点', async () => {
  const dir = makeTempDir('ovsr-w22-reuse-');
  const repoDir = path.join(dir, 'repo');
  const wtBase = path.join(dir, 'wt');
  const runsDir = path.join(dir, 'runs');
  fs.mkdirSync(wtBase, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  initGitRepo(repoDir);

  const recorded: Array<{
    readonly caseId: string;
    readonly runId: string;
    readonly cwd: string;
    readonly cwdRel: string;
    readonly rawPrompt: string;
  }> = [];

  const adapter: DriverAdapter = {
    id: 'agy-acp',
    label: 'Fake AGY',
    transport: 'acp',
    implemented: true,
    capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
    async probe() {
      return {
        id: 'agy-acp',
        available: true,
        reason: null,
        warnings: [],
        capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
      };
    },
    async start(ctx): Promise<DriverRunHandlePort> {
      const binding = {
        ...(ctx.sessionMeta ?? {}),
        acpSessionId: `sess-${ctx.memberId}`,
        sessionId: `sess-${ctx.memberId}`,
        ...(ctx.sessionDir ? { geminiDir: ctx.sessionDir } : {}),
      };
      if (ctx.sessionDir) fs.mkdirSync(ctx.sessionDir, { recursive: true });
      recorded.push({
        caseId: ctx.caseId,
        runId: ctx.runId,
        cwd: ctx.worktree?.worktreeCwd ?? ctx.cwd ?? '',
        cwdRel: ctx.worktree?.cwdRel ?? ctx.cwdRel ?? '.',
        rawPrompt: ctx.rawPrompt ?? '',
      });
      await ctx.hooks?.onBeforeSend?.({ binding });
      await ctx.hooks?.onStarted?.({ binding });
      return {
        runId: ctx.runId,
        capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
        endTurnReceived: true,
        async stop() {
          return CLEAN_STOP;
        },
        async wait() {
          return {
            status: 'completed',
            reportText: 'ok\n```ovsr-action\n{"action":"complete"}\n```',
            bindingPatch: binding,
            stopEvidence: CLEAN_STOP,
          };
        },
      };
    },
  };

  const registry = new DriverRegistry({ enableProbeCache: false }).registerAdapter(adapter);
  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  const wtMgr = createWorktreeManager({ baseTempDir: wtBase, runsDir });
  const engine = new CaseEngine({
    instanceId: 'sc-w22-reuse',
    store,
    drivers: registry,
    signals: createSignalsStore(path.join(dir, 'sig')),
    runsDir,
    worktreesDir: wtBase,
    worktreeManager: wtMgr,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    worktreeManager: wtMgr,
    probeWorkspaceFn: probeWorkspace,
  });

  try {
    // 0. 在 packages/sub-a 新建隔离 worktree（lifecycle.cwdRel = 'packages/sub-a'）
    const subA = path.join(repoDir, 'packages', 'sub-a');
    const subB = path.join(repoDir, 'packages', 'sub-b');
    const created = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w22-create-wt',
        adapter: 'agy-acp',
        purpose: 'implement',
        isolation: 'worktree',
        brief: 'create wt in sub-a',
        projectPath: subA,
      },
    })) as { runId: string; caseId: string };
    await waitUntil(() => store.queryRunStatus(created.runId)?.status === 'completed');
    const wtRow = store.queryRunDetail(created.runId)!.workspace!;
    const wtRoot = realpathSafe(wtRow.checkoutRoot);
    assert.equal(wtRow.lifecycle['cwdRel'], 'packages/sub-a');

    // 首轮必须注入 1 行工作区坐标锚点
    const firstRec = recorded.find((r) => r.runId === created.runId)!;
    assert.ok(firstRec.rawPrompt.includes('实际工作目录='));
    assert.ok(firstRec.rawPrompt.includes('相对检出偏移=packages/sub-a'));
    assert.ok(firstRec.rawPrompt.includes('路径基准='));

    // 1. 无根宿主 + 无 members 单发 case(start) 走 config.workspace.reuse（规则 ③：省略路径回落 lifecycle.cwdRel = packages/sub-a）
    const singleCfgReuse = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-w22-single-cfg-reuse',
        template: 'single',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'headless single config.workspace reuse',
        config: { workspace: { mode: 'reuse', workspaceId: wtRow.id } },
      },
    })) as { runId: string };
    await waitUntil(() => store.queryRunStatus(singleCfgReuse.runId)?.status === 'completed');
    const singleRec = recorded.find((r) => r.runId === singleCfgReuse.runId)!;
    assert.equal(singleRec.cwdRel, 'packages/sub-a');
    assert.equal(foldPathKey(singleRec.cwd), foldPathKey(path.join(wtRoot, 'packages', 'sub-a')));

    // 2. 规则 ①：显式传入 worktree 内合法子目录 packages/sub-b（多席 case + config.workspace.reuse）-> cwdRel='packages/sub-b'
    const multiSubB = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-w22-multi-sub-b',
        template: 'consult',
        brief: 'reuse at sub-b',
        projectPath: subB,
        config: { workspace: { mode: 'reuse', workspaceId: wtRow.id } },
        members: [{ id: 'm1', role: 'advisor', adapter: 'agy-acp', workerId: 'agy-acp' }],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryCaseStatus(multiSubB.caseId)?.state === 'waiting');
    const subBRec = recorded.find((r) => r.runId === multiSubB.runIds[0])!;
    assert.equal(subBRec.cwdRel, 'packages/sub-b');
    assert.equal(foldPathKey(subBRec.cwd), foldPathKey(path.join(wtRoot, 'packages', 'sub-b')));

    // 2b. 同案 resume 仍消费 Case 冻结坐标 packages/sub-b（绝不回退 workspace.lifecycle.cwdRel='packages/sub-a'）且 delta 省略坐标锚点
    const stSubB = store.queryCaseStatus(multiSubB.caseId)!;
    const resumed = (await service.handleCall({
      op: 'case',
      input: {
        action: 'resume',
        requestId: 'req-w22-multi-sub-b-resume',
        caseId: multiSubB.caseId,
        expectedRevision: stSubB.revision,
        next: 'continue',
        message: 'follow up in sub-b',
      },
    })) as { runIds: string[] };
    await waitUntil(() => store.queryRunStatus(resumed.runIds[0]!)?.status === 'completed');
    const resumeRec = recorded.find((r) => r.runId === resumed.runIds[0])!;
    assert.equal(resumeRec.cwdRel, 'packages/sub-b', 'resume 必须消费 Case 冻结坐标而非退回 lifecycle.cwdRel');
    assert.equal(foldPathKey(resumeRec.cwd), foldPathKey(path.join(wtRoot, 'packages', 'sub-b')));
    if (resumeRec.rawPrompt.includes('[同一会话增量续聊]')) {
      assert.equal(resumeRec.rawPrompt.includes('实际工作目录='), false, 'delta 续聊必须省略坐标锚点防重复');
    }

    // 3. 规则 ②：显式传入仓根 -> cwdRel='.' 在 worktree 根执行
    const explicitRoot = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'req-w22-explicit-root',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'reuse at repo root',
        projectPath: repoDir,
        workspace: { mode: 'reuse', workspaceId: wtRow.id },
      },
    })) as { runId: string };
    await waitUntil(() => store.queryRunStatus(explicitRoot.runId)?.status === 'completed');
    const rootRec = recorded.find((r) => r.runId === explicitRoot.runId)!;
    assert.equal(rootRec.cwdRel, '.');
    assert.equal(foldPathKey(rootRec.cwd), foldPathKey(wtRoot));

    // 4. 显式传入 worktree 内不存在的子目录 -> 拒收 INVALID_INPUT
    const onlyInMainSub = path.join(repoDir, 'only-in-main');
    fs.mkdirSync(onlyInMainSub, { recursive: true });
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'req-w22-missing-wt-subdir',
            adapter: 'agy-acp',
            purpose: 'consult',
            brief: 'missing subdir in worktree',
            projectPath: onlyInMainSub,
            workspace: { mode: 'reuse', workspaceId: wtRow.id },
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'worktree_subdir_not_found',
    );
  } finally {
    await engine.disposeAll();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

test('Wave 2.2 三驱动非 Git 子目录显式 cwdRel 检出根回溯一致（agy-acp / codex-gpt / hermes-acp）', async () => {
  const dir = makeTempDir('ovsr-w22-nongit-');
  const rootDir = path.join(dir, 'non-git-workspace');
  const subDir = path.join(rootDir, 'packages', 'app');
  const otherDir = path.join(dir, 'other-workspace');
  const runsDir = path.join(dir, 'runs');
  const baseTemp = path.join(dir, 'wt');
  fs.mkdirSync(subDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });
  fs.mkdirSync(path.join(runsDir, 'run-src-ng'), { recursive: true });
  fs.mkdirSync(baseTemp, { recursive: true });
  fs.writeFileSync(path.join(runsDir, 'run-src-ng', 'report.md'), 'upstream non-git report', 'utf8');

  const sourceRunRecord: SourceRunRecordLike = {
    runId: 'run-src-ng',
    status: 'completed',
    access: 'read',
    workspaceKind: 'direct',
    checkoutRoot: realpathSafe(rootDir),
    checkoutKey: `dir:${foldPathKey(realpathSafe(rootDir))}`,
    runsDir,
  };
  const resolveSourceRun = (id: string) => (id === 'run-src-ng' ? sourceRunRecord : null);

  const agy = createAgyAcpDriver({
    baseTempDir: baseTemp,
    stopBudgetMs: 2_500,
    resolveExe: () => process.execPath,
    resolveSourceRun,
    buildSpawnSpec: ({ defaultArgs, env }) => ({
      command: process.execPath,
      args: [FAKE_ACP_WORKER, ...defaultArgs],
      env: { ...env, OVSR_FAKE_ACP_SCENARIO: JSON.stringify({ promptReplyText: 'agy-ng-ok' }) },
    }),
  });
  const codexScenarioFile = makeFakeCodexScenarioFile(dir, 'codex-ng-ok');
  const codex = createCodexGptDriver({
    stopBudgetMs: 2_500,
    resolveExe: () => process.execPath,
    resolveSourceRun,
    buildSpawnSpec: ({ defaultArgs, env }) => ({
      command: process.execPath,
      args: [FAKE_CODEX_SCRIPT, ...defaultArgs],
      env: { ...env, OVSR_FAKE_CODEX_SCENARIO_FILE: codexScenarioFile },
    }),
  });
  const hermes = createHermesAcpDriver({
    stopBudgetMs: 2_500,
    resolveExe: () => process.execPath,
    resolveSourceRun,
    buildSpawnSpec: ({ defaultArgs, env }) => ({
      command: process.execPath,
      args: [FAKE_ACP_WORKER, ...defaultArgs],
      env: { ...env, OVSR_FAKE_ACP_SCENARIO: JSON.stringify({ promptReplyText: 'hermes-ng-ok' }) },
    }),
  });

  const baseCtx = (adapter: string, cwd: string, cwdRel: string): DriverStartContextPort => ({
    runId: `run-${adapter}-${cwdRel.replaceAll('/', '_')}`,
    instanceId: 'sc-ng',
    caseId: 'case-ng',
    segment: 1,
    memberId: 'm1',
    role: 'worker',
    adapter,
    purpose: 'consult',
    access: 'read',
    brief: 'check non-git backtrack',
    ephemeralTriState: 'ephemeral',
    ephemeral: true,
    cwd,
    cwdRel,
    runsDir,
    sourceRunId: 'run-src-ng',
    sourceMode: 'default',
  });

  try {
    // 三驱动在非 Git 子目录带显式 cwdRel='packages/app' 时均能向上回溯到 rootDir 并通过同检出核验
    for (const [name, drv] of [
      ['agy-acp', agy],
      ['codex-gpt', codex],
      ['hermes-acp', hermes],
    ] as const) {
      const okOut = await (await drv.start(baseCtx(name, subDir, 'packages/app'))).wait();
      assert.equal(okOut.status, 'completed', `${name} 应通过非 Git 显式 cwdRel 回溯核验`);

      // 另一不相关非 Git 目录即使无 Git 探测也必须被拦截为 source_checkout_mismatch
      const mismatchOut = await (await drv.start(baseCtx(name, otherDir, '.'))).wait();
      assert.equal(mismatchOut.status, 'blocked', `${name} 跨目录必须阻断`);
      assert.equal(mismatchOut.reason, 'source_checkout_mismatch');
      assert.equal(mismatchOut.preStartBlocked, true);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});

test('Wave 2.2 目录（workers.ts）与轮内直连（peer-inline.ts）有效能力交集对齐实探收窄（P2-3）', async () => {
  const dir = makeTempDir('ovsr-w22-caps-');
  const repoDir = path.join(dir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

  const agyBase = STATIC_DRIVER_CAPABILITIES['agy-acp'];
  const narrowedAgy: DriverAdapter = {
    id: 'agy-acp',
    label: 'Narrowed AGY',
    transport: 'acp',
    implemented: true,
    capabilities: agyBase,
    async probe() {
      return {
        id: 'agy-acp',
        available: true,
        reason: null,
        warnings: [],
        capabilities: { ...agyBase, supportsImages: false, inlinePeer: false },
      };
    },
    async start(ctx): Promise<DriverRunHandlePort> {
      return {
        runId: ctx.runId,
        capabilities: agyBase,
        endTurnReceived: true,
        async stop() {
          return CLEAN_STOP;
        },
        async wait() {
          return {
            status: 'completed',
            reportText: 'done\n```ovsr-action\n{"action":"complete"}\n```',
            stopEvidence: CLEAN_STOP,
          };
        },
      };
    },
  };
  const unavailableCodex: DriverAdapter = {
    id: 'codex-gpt',
    label: 'Unavail Codex',
    transport: 'stdio',
    implemented: true,
    capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
    async probe() {
      return {
        id: 'codex-gpt',
        available: false,
        reason: 'executable_not_found',
        warnings: [],
        capabilities: STATIC_DRIVER_CAPABILITIES['codex-gpt'],
      };
    },
    async start(): Promise<DriverRunHandlePort> {
      throw new Error('should not start');
    },
  };

  const registry = new DriverRegistry({ enableProbeCache: false })
    .registerAdapter(narrowedAgy)
    .registerAdapter(unavailableCodex);

  const store = await openStore(path.join(dir, 'overseer-v4.sqlite'));
  try {
    // 1. workers.ts 目录返回的有效能力交集对齐实探收窄，同时保留 unavailableReason
    const loader = new WorkersConfigLoader();
    const catalog = await loader.buildCatalogProjection(registry);
    const agyEntry = catalog.workers.find((w) => w.id === 'agy-expert')!;
    const gptEntry = catalog.workers.find((w) => w.id === 'gpt-expert')!;
    assert.equal(agyEntry.available, true);
    assert.equal(agyEntry.capabilities.supportsImages, false, '目录必须反映实探收窄后的 supportsImages=false');
    assert.equal(agyEntry.capabilities.inlinePeer, false, '目录必须反映实探收窄后的 inlinePeer=false');
    assert.equal(agyEntry.inlinePeer, false);
    assert.equal(gptEntry.available, false);
    assert.equal(gptEntry.unavailableReason, 'executable_not_found');

    // 2. PeerInlineHub.prepareForParentRun 与 revalidateGrantWithProbe 均遵循实探有效能力交集
    const hub = new PeerInlineHub({
      instanceId: 'sc-peer-cap',
      store,
      drivers: registry,
      launchChildRun: () => false,
      cancelChildRun: () => {},
    });
    hub.setEndpoint({ port: 43123, mcpEntryPath: '/tmp/mcp.mjs', profile: 'next' });
    const agyProbe = await registry.probe('agy-acp');
    const dummyPlan = {
      protocolVersion: 1,
      template: 'salon' as const,
      brief: 'b',
      title: 't',
      members: [
        {
          id: 'p1',
          role: 'peer' as const,
          profile: 'agy-expert',
          workerId: 'agy-expert',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read' as const,
          inlinePeer: true,
          canAsk: ['p2'],
          canHandover: [],
          ephemeralTriState: 'unspecified' as const,
        },
        {
          id: 'p2',
          role: 'peer' as const,
          profile: 'agy-expert',
          workerId: 'agy-expert',
          adapter: 'agy-acp',
          purpose: 'consult',
          access: 'read' as const,
          inlinePeer: true,
          canAsk: ['p1'],
          canHandover: [],
          ephemeralTriState: 'unspecified' as const,
        },
      ],
      memberIds: ['p1', 'p2'],
      maxRuns: 4,
      maxReworks: 0,
      startMode: 'sequential' as const,
      independentReview: false,
      peerMode: 'inline' as const,
      codexDefaultEphemeral: false,
      workspaceMode: 'direct' as const,
      producers: [],
      reviewers: [],
      advisors: [],
      participants: ['p1', 'p2'],
      legacyPauseAfterRework: false,
      diagnostics: [],
      canonicalIntent: '{}',
    };

    const deniedWithProbe = hub.prepareForParentRun({
      parentRunId: 'run-p1-probe',
      caseId: 'case-nonexistent',
      segment: 1,
      plan: dummyPlan,
      member: dummyPlan.members[0]!,
      workspaceId: null,
      probeResult: agyProbe,
    });
    assert.equal(deniedWithProbe.inlinePeerActive, false, '传入实探收窄 inlinePeer=false 时严禁签发轮内凭据');

    // 启动前经 CaseEngine 端到端验证：静态允许但实探收窄 inlinePeer=false 时自动撤销凭据并回落回合末 ovsr-action
    let observedMcpServers: unknown;
    let observedPrompt = '';
    const capturingAgy: DriverAdapter = {
      ...narrowedAgy,
      async start(ctx) {
        observedMcpServers = ctx.mcpServers;
        observedPrompt = ctx.rawPrompt ?? '';
        return await narrowedAgy.start(ctx);
      },
    };
    const reg2 = new DriverRegistry({ enableProbeCache: false }).registerAdapter(capturingAgy);
    const engine = new CaseEngine({
      instanceId: 'sc-peer-cap-e2e',
      store,
      drivers: reg2,
      signals: createSignalsStore(path.join(dir, 'sig')),
      runsDir: path.join(dir, 'runs'),
    });
    engine.setPeerServerEndpoint({ port: 43123, mcpEntryPath: '/tmp/mcp.mjs', profile: 'next' });
    const service = new SidecarService({ engine, store, drivers: reg2 });
    const started = (await service.handleCall({
      op: 'case',
      input: {
        action: 'start',
        requestId: 'req-w22-peer-narrowed',
        template: 'salon',
        startMode: 'sequential',
        peerMode: 'inline',
        brief: 'inline peer narrowed by probe',
        projectPath: repoDir,
        members: [
          { id: 'p1', role: 'peer', workerId: 'agy-expert' },
          { id: 'p2', role: 'peer', workerId: 'agy-expert' },
        ],
      },
    })) as { caseId: string; runIds: string[] };
    await waitUntil(() => store.queryRunStatus(started.runIds[0]!)?.status === 'completed');
    assert.equal(observedMcpServers, undefined, '实探收窄 inlinePeer=false 时不得注入 ovsr-peer mcpServers');
    assert.equal(observedPrompt.includes('ovsr-peer/ask_peer'), false, '实探收窄后应回落回合末 ask_peer 指引');
    assert.ok(observedPrompt.includes('回合末可经 `ovsr-action` 发起只读问询'));
    await engine.disposeAll();

    // P2-1：实探 stop=null 时目录视图同步输出 inlinePeer=false（与轮内授权口径完全一致）
    const noStopAgy: DriverAdapter = {
      ...narrowedAgy,
      async probe() {
        return {
          adapter: 'agy-acp',
          available: true,
          capabilities: { ...STATIC_DRIVER_CAPABILITIES['agy-acp'], inlinePeer: true, stop: null },
        };
      },
    };
    const regNoStop = new DriverRegistry({ enableProbeCache: false }).registerAdapter(noStopAgy);
    const catalogNoStop = await new WorkersConfigLoader().buildCatalogProjection(regNoStop);
    const workerNoStop = catalogNoStop.workers.find((w) => w.id === 'worker');
    assert.equal(workerNoStop?.inlinePeer, false, 'stop=null 时目录视图不得声称支持 inlinePeer');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
