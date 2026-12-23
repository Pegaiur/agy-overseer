// tests/integration/gate2-r3-regressions.test.ts — Wave 2B R3 双盲审 6 项精确缺陷定向回归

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
  createRuntimeLayout,
  createSignalsStore,
  foldPathKey,
} from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  DriverRegistry,
  createFakeDriver,
  createWorktreeManager,
  STATIC_DRIVER_CAPABILITIES,
} from '@ovsr/drivers';
import {
  CaseEngine,
  SidecarService,
  startSidecar,
  type WorktreeManager,
} from '@ovsr/sidecar';
import { validateDispatchInput } from '@ovsr/mcp';
import { createNonWorkerEnv } from '../support/test-env.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FAKE_ACP_WORKER = path.join(REPO_ROOT, 'tests', 'support', 'fake-acp-worker.ts');

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'a.txt'), 'v1\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'tests', 'b.txt'), 't1\n', 'utf8');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function createFakeAgyBinDir(baseDir: string): string {
  const binDir = path.join(baseDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(
      path.join(binDir, 'agy.cmd'),
      `@echo off\r\n"${process.execPath}" "${FAKE_ACP_WORKER}" %*\r\n`,
      'utf8',
    );
  } else {
    fs.writeFileSync(
      path.join(binDir, 'agy'),
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP_WORKER}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
  }
  return binDir;
}

function withPrependedPath(
  binDir: string,
  extra?: Record<string, string>,
): Record<string, string | undefined> {
  const base = createNonWorkerEnv(extra);
  const currentPath = base['PATH'] ?? base['Path'] ?? process.env['PATH'] ?? '';
  const sep = process.platform === 'win32' ? ';' : ':';
  return {
    ...base,
    PATH: `${binDir}${sep}${currentPath}`,
    ...(process.platform === 'win32' ? { Path: `${binDir}${sep}${currentPath}` } : {}),
  };
}

async function waitForTerminal(
  store: { queryRunStatus(id: string): { status: string } | null },
  runId: string,
  timeoutMs = 15_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = store.queryRunStatus(runId);
    if (snap && !['starting', 'running', 'stopping'].includes(snap.status)) {
      return snap.status;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`等待 Run ${runId} 终态超时`);
}

test('R3 P1#1：同项目检出下 worktree -> direct(changes) 与 direct -> worktree 正常互通，跨仓仍拦截 source_checkout_mismatch', async () => {
  const tmp = makeTempDir('ovsr-w2b-r3-src-');
  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);
  const binDir = createFakeAgyBinDir(tmp);
  const env = withPrependedPath(binDir, {
    FAKE_ACP_TOUCH_FILE: 'docs/a.txt',
    FAKE_ACP_TOUCH_CONTENT: 'v2-from-worktree\n',
  });
  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
    env,
  });

  const handle = await startSidecar({ layout, env });
  try {
    const store = handle.store!;
    const service = new SidecarService({
      engine: handle.engine!,
      store,
      drivers: handle.engine!['#drivers' as never] as never,
    });
    void service;

    const callOp = async (op: string, input: Record<string, unknown>) => {
      const res = await fetch(`http://${handle.runtime.host}:${handle.runtime.port}/v1/call`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-ovsr-instance-id': handle.runtime.instanceId,
          'x-ovsr-profile': layout.profile,
        },
        body: JSON.stringify({ op, input }),
      });
      return (await res.json()) as { ok: boolean; data?: Record<string, unknown>; error?: { code: string; reason?: string } };
    };

    // 1) worktree implement 在 repoA 产出冻结变更
    const r1 = await callOp('dispatch', {
      requestId: 'r3-wt-1',
      adapter: 'agy-acp',
      purpose: 'implement',
      isolation: 'worktree',
      brief: 'modify docs/a.txt in worktree',
      projectPath: repoA,
    });
    assert.equal(r1.ok, true);
    const run1 = String(r1.data!['runId']);
    assert.equal(await waitForTerminal(store, run1), 'completed');

    // 2) worktree -> direct(sourceMode: 'changes') 同检出必须成功加载冻结变更
    const r2 = await callOp('dispatch', {
      requestId: 'r3-direct-review',
      adapter: 'agy-acp',
      purpose: 'consult',
      sourceRunId: run1,
      sourceMode: 'changes',
      brief: 'review frozen changes from direct',
      projectPath: repoA,
    });
    assert.equal(r2.ok, true);
    const run2 = String(r2.data!['runId']);
    assert.equal(await waitForTerminal(store, run2), 'completed');
    const detail2 = store.queryRunDetail(run2);
    assert.equal(detail2?.binding['deliveredSourceRunId'], run1);
    assert.equal(detail2?.binding['deliveredSourceMode'], 'changes');

    // 3) direct -> worktree(sourceRunId) 同检出必须成功加载上游报告
    const r3 = await callOp('dispatch', {
      requestId: 'r3-wt-followup',
      adapter: 'agy-acp',
      purpose: 'implement',
      isolation: 'worktree',
      sourceRunId: run2,
      brief: 'implement in worktree from direct consult',
      projectPath: repoA,
    });
    assert.equal(r3.ok, true);
    const run3 = String(r3.data!['runId']);
    assert.equal(await waitForTerminal(store, run3), 'completed');
    const detail3 = store.queryRunDetail(run3);
    assert.equal(detail3?.binding['deliveredSourceRunId'], run2);

    // 4) 跨独立仓库 repoB 引用 repoA 的 run1 必须阻断 source_checkout_mismatch
    const r4 = await callOp('dispatch', {
      requestId: 'r3-cross-repo',
      adapter: 'agy-acp',
      purpose: 'consult',
      sourceRunId: run1,
      sourceMode: 'changes',
      brief: 'cross repo should fail',
      projectPath: repoB,
    });
    assert.equal(r4.ok, true);
    const run4 = String(r4.data!['runId']);
    assert.equal(await waitForTerminal(store, run4), 'blocked');
    assert.equal(store.queryRunStatus(run4)?.reason, 'source_checkout_mismatch');
  } finally {
    await handle.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('R3 P1#2 + P2#1 + P2#2 + MCP scope 归一：reuse 漂移阻断、direct 不覆写共享坐标、能力预检覆盖 resumeSession/reuse-worktree', async () => {
  const tmp = makeTempDir('ovsr-w2b-r3-unit-');
  const repoA = path.join(tmp, 'repo-a');
  const repoB = path.join(tmp, 'repo-b');
  initGitRepo(repoA);
  initGitRepo(repoB);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const signals = createSignalsStore(layout.signalsDir);

  let fakeAttachReturn: WorktreeAttachment | null = null;
  const realWtMgr = createWorktreeManager({ baseTempDir: layout.worktreesDir, runsDir: layout.runsDir });
  const wrappedWtMgr: WorktreeManager = {
    ...realWtMgr,
    async attachExistingWorktree(input) {
      if (fakeAttachReturn) return fakeAttachReturn;
      return await realWtMgr.attachExistingWorktree(input);
    },
  };

  let narrowResumeFalse = false;
  let narrowWorktreeFalse = false;
  const fake = createFakeDriver({
    id: 'agy-acp',
    defaultScript: { autoSettle: true, outcome: { status: 'completed', reportText: 'ok', endTurnReceived: true } },
  });
  const registry = new DriverRegistry();
  registry.registerAdapter({
    id: 'agy-acp',
    label: fake.label,
    transport: fake.transport,
    implemented: true,
    capabilities: STATIC_DRIVER_CAPABILITIES['agy-acp'],
    start: (ctx) => fake.start(ctx),
    dispose: () => fake.dispose(),
    async probe() {
      return {
        id: 'agy-acp',
        available: true,
        reason: null,
        warnings: [],
        capabilities: {
          ...STATIC_DRIVER_CAPABILITIES['agy-acp'],
          ...(narrowResumeFalse ? { resumeSession: false } : {}),
          ...(narrowWorktreeFalse ? { supportsWorktree: false } : {}),
        },
      };
    },
  });

  const engine = new CaseEngine({
    instanceId: 'inst-r3',
    store,
    drivers: registry,
    signals,
    runsDir: layout.runsDir,
    worktreeManager: wrappedWtMgr,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    worktreeManager: wrappedWtMgr,
  });

  try {
    // A. 在 docs 子目录登记 direct 工作区
    const d1 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3-docs-1',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'register docs',
        projectPath: path.join(repoA, 'docs'),
      },
    })) as { runId: string };
    await waitForTerminal(store, d1.runId);
    const wsId = store.queryRunDetail(d1.runId)!.workspaceId!;

    // 首次 reuse (不传 projectPath) 落于 docs
    const ru1 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3-reuse-same',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'reuse docs',
        workspace: { mode: 'reuse', workspaceId: wsId },
      },
    })) as { runId: string };
    await waitForTerminal(store, ru1.runId);

    // 在同仓 tests 子目录发起无关 direct 只读咨询，严禁覆写 wsId 坐标
    const dOther = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3-tests-other',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'unrelated tests',
        projectPath: path.join(repoA, 'tests'),
      },
    })) as { runId: string };
    await waitForTerminal(store, dOther.runId);

    // 重放同 requestId 不应报 REQUEST_CONFLICT，新 requestId 仍落于 docs
    const ruReplay = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3-reuse-same',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'reuse docs',
        workspace: { mode: 'reuse', workspaceId: wsId },
      },
    })) as { replayed: boolean; runId: string };
    assert.equal(ruReplay.replayed, true);
    assert.equal(ruReplay.runId, ru1.runId);

    const wsSnap = store.queryWorkspace(wsId);
    assert.equal(wsSnap?.lifecycle['cwdRel'], 'docs');

    // B. 模拟重挂检出身份漂移（原路径被替换指向 repoB），必须启前阻断 worktree_identity_drift
    fakeAttachReturn = {
      attached: true,
      preverified: true,
      kind: 'direct',
      worktreePath: repoB,
      worktreeCwd: repoB,
      cwdRel: '.',
      checkoutRoot: repoB,
      checkoutKey: `git:${foldPathKey(repoB)}`,
      repoKey: `git:${foldPathKey(path.join(repoB, '.git'))}`,
      scope: [],
      dirtyScopedFiles: [],
      baseline: { commitRef: null },
    };
    const driftRun = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3-reuse-drift',
        adapter: 'agy-acp',
        purpose: 'implement',
        brief: 'should block on drift',
        workspace: { mode: 'reuse', workspaceId: wsId },
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, driftRun.runId), 'blocked');
    assert.equal(store.queryRunStatus(driftRun.runId)?.reason, 'worktree_identity_drift');
    fakeAttachReturn = null;

    // C. 能力预检：resumeSession=false 时拒收 resumeSessionId 与 sessionId
    narrowResumeFalse = true;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'r3-cap-resume-1',
            adapter: 'agy-acp',
            purpose: 'consult',
            resumeSessionId: 's-123',
            brief: 'resume test',
            projectPath: repoA,
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
    );
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'r3-cap-resume-2',
            adapter: 'agy-acp',
            purpose: 'consult',
            sessionId: 's-123',
            brief: 'session test',
            projectPath: repoA,
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
    );
    narrowResumeFalse = false;

    // 先建一个隔离 worktree，再将 supportsWorktree 收窄为 false，reuse 该隔离树须被拒绝
    const wtCreated = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3-wt-create-cap',
        adapter: 'agy-acp',
        purpose: 'implement',
        isolation: 'worktree',
        brief: 'create wt',
        projectPath: repoA,
      },
    })) as { runId: string };
    await waitForTerminal(store, wtCreated.runId);
    const isoWsId = store.queryRunDetail(wtCreated.runId)!.workspaceId!;

    narrowWorktreeFalse = true;
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'r3-reuse-iso-cap',
            adapter: 'agy-acp',
            purpose: 'consult',
            brief: 'reuse isolated wt without cap',
            workspace: { mode: 'reuse', workspaceId: isoWsId },
          },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.UNSUPPORTED,
    );
    narrowWorktreeFalse = false;

    // D. MCP 校验共享协议归一化：scope: ['./src/'] 与 workspace.scope: ['src'] 视为一致
    const validated = validateDispatchInput({
      brief: 'scope norm',
      scope: ['./src/'],
      workspace: { mode: 'direct', scope: ['src'] },
    });
    assert.ok(validated);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
