// tests/integration/wave1b1-checkout-isolation-and-coords.test.ts — Wave 1b-1 锁释后来源隔离、inline-peer 只读 reuse 冻结与 project-id/workspace-coords 回归

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import {
  createRuntimeLayout,
  createSignalsStore,
  foldPathKey,
  normalizeWinPath,
  probeWorkspace,
} from '@ovsr/platform';
import { extractRunExpectedLockedCheckout, openStore } from '@ovsr/store';
import {
  DriverRegistry,
  createDefaultDriverRegistry,
  createFakeDriver,
  createWorktreeManager,
} from '@ovsr/drivers';
import {
  CaseEngine,
  PeerInlineHub,
  SidecarService,
  resolveSourceRunFromStore,
} from '@ovsr/sidecar';
import { buildLaunchRequestForStoredRun } from '../../packages/sidecar/src/case-engine-multi.ts';
import { prepareRunBeforeDriverStart } from '../../packages/sidecar/src/dispatch-context.ts';
import {
  collectRepoProjectIdAliases,
  resolveProjectIdForRepo,
  resolveReuseWorkspaceSourceRoot,
} from '../../packages/sidecar/src/project-id.ts';
import {
  resolveFrozenWorkerContinueWorkspace,
  resolveReuseStartWorkspaceCoords,
} from '../../packages/sidecar/src/workspace-coords.ts';
import { formatWinNodeScriptCmd, withPrependedPathEnv } from '../support/test-env.ts';
import { createSwitchableDirLink } from '../support/test-fs.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const FAKE_ACP_WORKER = path.join(REPO_ROOT, 'tests', 'support', 'fake-acp-worker.ts');

function createFakeAgyBinDir(baseDir: string): string {
  const binDir = path.join(baseDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'agy.cmd'), formatWinNodeScriptCmd(FAKE_ACP_WORKER), 'utf8');
  } else {
    fs.writeFileSync(
      path.join(binDir, 'agy'),
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE_ACP_WORKER}" "$@"\n`,
      { encoding: 'utf8', mode: 0o755 },
    );
  }
  return binDir;
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  fs.mkdirSync(path.join(dir, 'packages', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'packages', 'sub', 'a.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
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
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`等待 Run ${runId} 终态超时`);
}

test('锁释后历史来源隔离：direct 工作区 J->WT1 完成 Run R 并释放锁后 J 改指 WT2，sources[] 与 sourceRunId 对 WT2 均报 source_checkout_mismatch、对 WT1 及其别名放行', async () => {
  const tmp = makeTempDir('ovsr-w1b1-postrel-src-');
  const wt1 = path.join(tmp, 'wt1');
  const wt2 = path.join(tmp, 'wt2');
  const junctionJ = path.join(tmp, 'junction-j');
  const aliasWT1 = path.join(tmp, 'alias-wt1');
  initGitRepo(wt1);
  execFileSync('git', ['worktree', 'add', '-b', 'wt2-branch', wt2], { cwd: wt1, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(wt1, junctionJ);
  const linkAlias = createSwitchableDirLink(wt1, aliasWT1);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const signals = createSignalsStore(layout.signalsDir);
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });

  const binDir = createFakeAgyBinDir(tmp);
  const env = withPrependedPathEnv(binDir);
  const registry = createDefaultDriverRegistry({
    includeAdapters: true,
    baseTempDir: layout.worktreesDir,
    baseEnv: env,
    resolveSourceRun: (sourceRunId) => resolveSourceRunFromStore(store, layout.runsDir, sourceRunId),
  });

  const engine = new CaseEngine({
    instanceId: 'inst-w1b1-src',
    store,
    drivers: registry,
    signals,
    runsDir: layout.runsDir,
    worktreeManager,
  });
  const service = new SidecarService({
    engine,
    store,
    drivers: registry,
    worktreeManager,
  });

  try {
    // 种子历史 direct 工作区 wsJ（checkout_root=junctionJ -> wt1）
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    const commonDir = fs.realpathSync(path.join(wt1, '.git'));
    const wsId = 'ws-j-post-release';
    try {
      rawDb
        .prepare(
          `INSERT INTO workspaces (
             id, checkout_key, checkout_root, repo_key, kind, base_commit,
             owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'direct', NULL, NULL, NULL, ?, ?, ?)`,
        )
        .run(
          wsId,
          `git:${foldPathKey(junctionJ)}`,
          junctionJ,
          `git:${foldPathKey(commonDir)}`,
          JSON.stringify({ gitState: 'git', cwdRel: '.' }),
          '2026-04-01T00:00:00.000Z',
          '2026-04-01T00:00:00.000Z',
        );
    } finally {
      rawDb.close();
    }

    // 1. 在 J -> WT1 上完成写 Run R 并关闭（彻底释放写锁与 owner_case_id）
    const produced = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'w1b1-src-produce',
        adapter: 'agy-acp',
        purpose: 'implement',
        brief: 'produce report on J->WT1',
        keep: false,
        workspace: { mode: 'reuse', workspaceId: wsId },
      },
    })) as { caseId: string; runId: string };
    assert.equal(await waitForTerminal(store, produced.runId), 'completed');
    assert.equal(store.queryCaseStatus(produced.caseId)?.state, 'closed');

    // 验证锁与归属全释且 lockedPhysical* 已清，但 Run R 保留了不可变 expectedLockedCheckout = real(WT1)
    const wsAfterClose = store.queryWorkspace(wsId)!;
    assert.equal(wsAfterClose.writerRunId, null);
    assert.equal(wsAfterClose.ownerCaseId, null);
    assert.equal(wsAfterClose.lifecycle['lockedPhysicalCheckoutRoot'], undefined);

    const runDetailR = store.queryRunDetail(produced.runId, 'internal_gather')!;
    const frozenR = extractRunExpectedLockedCheckout(runDetailR.input);
    const realWT1 = normalizeWinPath(fs.realpathSync(wt1));
    assert.equal(frozenR?.checkoutRoot, realWT1);
    assert.equal(frozenR?.checkoutKey, `git:${foldPathKey(realWT1)}`);

    // 2. 锁释后将 Junction J 改指同仓 WT2
    linkJ.retarget(wt2);

    // 验证 resolveSourceRunFromStore 仍返回产生期冻结的 real(WT1)（绝不随共享 wsJ 漂移到 WT2）
    const resolvedSrcRecord = resolveSourceRunFromStore(store, layout.runsDir, produced.runId);
    assert.equal(resolvedSrcRecord?.checkoutRoot, realWT1);
    assert.equal(resolvedSrcRecord?.checkoutKey, `git:${foldPathKey(realWT1)}`);

    // 3a. sources[]（runId + caseId）：WT2 必报 source_checkout_mismatch
    for (const [idx, srcSpec] of [
      { runId: produced.runId },
      { caseId: produced.caseId },
    ].entries()) {
      await assert.rejects(
        () =>
          service.handleCall({
            op: 'dispatch',
            input: {
              requestId: `w1b1-src-wt2-reject-${idx}`,
              adapter: 'agy-acp',
              purpose: 'consult',
              brief: 'wt2 must reject frozen WT1 source',
              projectPath: wt2,
              sources: [srcSpec],
            },
          }),
        (err: unknown) =>
          err instanceof ContractError &&
          err.code === ERROR_CODES.INVALID_INPUT &&
          err.reason === 'source_checkout_mismatch',
      );
    }

    // 3b. sources[]：原 WT1 与等价别名 aliasWT1 均继续放行
    for (const [label, targetPath] of [
      ['wt1', wt1],
      ['alias-wt1', aliasWT1],
    ] as const) {
      const okRes = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: `w1b1-src-allow-${label}`,
          adapter: 'agy-acp',
          purpose: 'consult',
          brief: `allow frozen source on ${label}`,
          projectPath: targetPath,
          sources: [{ runId: produced.runId }],
        },
      })) as { runId: string };
      assert.equal(await waitForTerminal(store, okRes.runId), 'completed');
    }

    // 4a. sourceRunId：WT2 必阻断 source_checkout_mismatch
    const wt2SrcRun = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'w1b1-srcrun-wt2-reject',
        adapter: 'agy-acp',
        purpose: 'consult',
        brief: 'wt2 sourceRunId must fail',
        projectPath: wt2,
        sourceRunId: produced.runId,
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, wt2SrcRun.runId), 'blocked');
    assert.equal(store.queryRunStatus(wt2SrcRun.runId)?.reason, 'source_checkout_mismatch');

    // 4b. sourceRunId：原 WT1 与等价别名 aliasWT1 均继续放行并完成投递
    for (const [label, targetPath] of [
      ['wt1', wt1],
      ['alias-wt1', aliasWT1],
    ] as const) {
      const okSrcRun = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: `w1b1-srcrun-allow-${label}`,
          adapter: 'agy-acp',
          purpose: 'consult',
          brief: `allow sourceRunId on ${label}`,
          projectPath: targetPath,
          sourceRunId: produced.runId,
        },
      })) as { runId: string };
      assert.equal(await waitForTerminal(store, okSrcRun.runId), 'completed');
      const det = store.queryRunDetail(okSrcRun.runId, 'internal_gather');
      assert.equal(det?.binding['deliveredSourceRunId'], produced.runId);
    }
  } finally {
    await engine.disposeAll();
    store.close();
    linkJ.dispose();
    linkAlias.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('writes-inline-peer 非盲只读 reuse 子 Run 冻结 t0 快照，复挂前 Junction 改指必报 worktree_identity_drift', async () => {
  const tmp = makeTempDir('ovsr-w1b1-inline-reuse-');
  const wt1 = path.join(tmp, 'wt1');
  const wt2 = path.join(tmp, 'wt2');
  const junctionJ = path.join(tmp, 'junction-j');
  initGitRepo(wt1);
  execFileSync('git', ['worktree', 'add', '-b', 'wt2-inline', wt2], { cwd: wt1, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(wt1, junctionJ);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });
  const fake = createFakeDriver({
    id: 'agy-acp',
    defaultScript: { autoSettle: true, outcome: { status: 'completed', reportText: 'ok', endTurnReceived: true } },
  });
  const registry = new DriverRegistry();
  registry.registerAdapter(fake);
  const hub = new PeerInlineHub({
    instanceId: 'inst-inline-reuse',
    store,
    drivers: registry,
    launchChildRun: () => true,
    cancelChildRun: () => {},
  });

  try {
    const commonDir = fs.realpathSync(path.join(wt1, '.git'));
    const opened = store.openV6Room({
      requestId: 'w1b1-open-ro-reuse',
      instanceId: 'inst-inline-reuse',
      projectId: 'wt1',
      projectRoot: wt1,
      frozenCwd: junctionJ,
      workspace: {
        cwd: junctionJ,
        checkoutRoot: junctionJ,
        checkoutKey: `git:${foldPathKey(junctionJ)}`,
        repoKey: `git:${foldPathKey(commonDir)}`,
        cwdRel: '.',
        gitState: 'git',
      },
      workspaceMode: 'reuse',
      workspaceKind: 'direct',
      brief: 'non-blind readonly reuse room',
      policy: null,
      blind: false,
      members: [
        { id: 'm1', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' },
        { id: 'm2', role: 'advisor', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' },
      ],
    });
    const parentRunId = opened.runIds[0]!;
    // 若非盲 consult 同时拉起了 m2，先结算 m2 令其空闲再由 m1 发起轮内问询
    for (const siblingId of opened.runIds.slice(1)) {
      store.settleRunAndAdvanceWithSavepoint({
        runId: siblingId,
        instanceId: 'inst-inline-reuse',
        status: 'completed',
      });
    }
    const parentWsId = store.queryRunDetail(parentRunId, 'internal_gather')!.workspaceId!;
    const realWT1 = normalizeWinPath(fs.realpathSync(wt1));

    const child = store.reserveInlinePeerAsk({
      caseId: opened.caseId,
      segment: 1,
      parentRunId,
      parentMemberId: 'm1',
      instanceId: 'inst-inline-reuse',
      toMemberId: 'm2',
      toAdapter: 'agy-acp',
      workspaceId: parentWsId,
      question: 'readonly peer check',
      inlineSeq: 1,
      parentStage: 'consult',
    });

    const childDetail = store.queryRunDetail(child.childRunId, 'internal_gather')!;
    const childFrozen = extractRunExpectedLockedCheckout(childDetail.input);
    assert.equal(childFrozen?.checkoutRoot, realWT1);
    assert.equal(childFrozen?.checkoutKey, `git:${foldPathKey(realWT1)}`);

    // 复挂前将 J 改指同仓 WT2，非盲只读 reuse 子 Run 经真实 attachExistingWorktree 必报 worktree_identity_drift
    linkJ.retarget(wt2);
    const childReq = buildLaunchRequestForStoredRun({
      store,
      runId: child.childRunId,
      peerInline: hub,
    })!;
    assert.ok(childReq.reuseWorktree, '非盲只读 reuse 子 Run 应走 reuseWorktree 复挂校验');
    assert.equal(childReq.expectedLockedCheckout?.checkoutRoot, realWT1);

    const prepDrift = await prepareRunBeforeDriverStart({
      req: childReq,
      instanceId: 'inst-inline-reuse',
      store,
      drivers: registry,
      runsDir: layout.runsDir,
      worktreeManager,
      onAfterReuseAttach: async () => {},
    });
    assert.equal(prepDrift.ok, false);
    if (!prepDrift.ok) {
      assert.equal(prepDrift.reason, 'worktree_identity_drift');
    }
  } finally {
    store.close();
    linkJ.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('project-id 与 workspace-coords：物理根/仓比对（跨 Junction 别名一致）与复挂工作树子目录符号链接逃逸拦截', async () => {
  const tmp = makeTempDir('ovsr-w1b1-proj-coords-');
  const repoA = path.join(tmp, 'repo-alpha');
  const repoOutside = path.join(tmp, 'outside-secret');
  const junctionA = path.join(tmp, 'junction-alpha');
  const wtDir = path.join(tmp, 'wt-alpha');
  initGitRepo(repoA);
  fs.mkdirSync(repoOutside, { recursive: true });
  execFileSync('git', ['worktree', 'add', '-b', 'wt-alpha-branch', wtDir], { cwd: repoA, stdio: 'ignore' });
  const linkAlpha = createSwitchableDirLink(repoA, junctionA);

  // 在工作树内创建指向树外的目录链接，验证 resolveReuseStartWorkspaceCoords 拦截逃逸
  const escapeSubDir = path.join(wtDir, 'escape-link');
  const linkEscape = createSwitchableDirLink(repoOutside, escapeSubDir);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);

  try {
    const probedReal = await probeWorkspace(repoA);
    const probedWt = await probeWorkspace(wtDir);

    // 登记一条使用 Junction 路径的旧项目记录与旧 direct 工作区
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
           VALUES ('case-j-proj', 'single', 'repo-alpha-legacy', ?, 't', 'b', '{"maxRuns":1}', '[]', 'closed', 1, 1, 0, '{}', 0, 0, '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
        )
        .run(junctionA);
      rawDb
        .prepare(
          `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
           VALUES ('ws-direct-j', ?, ?, ?, 'direct', NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
        )
        .run(`git:${foldPathKey(junctionA)}`, junctionA, `git:${foldPathKey(path.join(junctionA, '.git'))}`);
    } finally {
      rawDb.close();
    }

    // 1. project-id.ts：物理根比对复用旧 projectId、收集别名并从 Junction direct 恢复 worktree sourceRoot
    const resolvedPid = resolveProjectIdForRepo({
      store,
      repoKey: probedReal.repoKey,
      projectRoot: probedReal.checkoutRoot,
    });
    assert.equal(resolvedPid, 'repo-alpha-legacy');
    const aliases = collectRepoProjectIdAliases({
      store,
      repoKey: probedReal.repoKey,
      projectRoot: probedReal.checkoutRoot,
    });
    assert.equal(aliases.has('repo-alpha-legacy'), true);

    const recoveredSrc = resolveReuseWorkspaceSourceRoot({
      store,
      workspace: {
        id: 'ws-wt-legacy',
        checkoutKey: probedWt.checkoutKey,
        checkoutRoot: probedWt.checkoutRoot,
        repoKey: probedWt.repoKey,
        kind: 'worktree',
        baseCommit: null,
        ownerCaseId: null,
        writerRunId: null,
        lifecycle: { gitState: 'git' },
      },
    });
    assert.equal(
      foldPathKey(fs.realpathSync(recoveredSrc)),
      foldPathKey(fs.realpathSync(repoA)),
      '应通过物理 repoKey 比对恢复 Junction direct 源根',
    );

    // 2. workspace-coords.ts：Junction direct 工作区接受真实路径 repoA 复挂，不误报 source_checkout_mismatch
    const directWsSnap = store.queryWorkspace('ws-direct-j')!;
    const okCoords = resolveReuseStartWorkspaceCoords({
      store,
      workspace: directWsSnap,
      hasCallerPath: true,
      hasExplicitPath: true,
      callerCwd: repoA,
      callerProbe: probedReal,
    });
    assert.equal(okCoords.projectId, 'repo-alpha-legacy');

    // 3. workspace-coords.ts：复挂工作树子目录为指向树外的符号链接/Junction -> 必拦 worktree_subdir_escape
    assert.throws(
      () =>
        resolveReuseStartWorkspaceCoords({
          store,
          workspace: {
            id: 'ws-wt-escape',
            checkoutKey: probedWt.checkoutKey,
            checkoutRoot: wtDir,
            repoKey: probedWt.repoKey,
            kind: 'worktree',
            baseCommit: null,
            ownerCaseId: null,
            writerRunId: null,
            lifecycle: { gitState: 'git', sourceCheckoutRoot: repoA },
          },
          hasCallerPath: true,
          hasExplicitPath: true,
          callerCwd: escapeSubDir,
          callerProbe: {
            ...probedWt,
            cwd: normalizeWinPath(escapeSubDir),
            cwdRel: 'escape-link',
          },
        }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.INVALID_INPUT &&
        err.reason === 'worktree_subdir_escape',
    );

    // 合法树内真实子目录仍放行
    const okSub = resolveReuseStartWorkspaceCoords({
      store,
      workspace: {
        id: 'ws-wt-escape',
        checkoutKey: probedWt.checkoutKey,
        checkoutRoot: wtDir,
        repoKey: probedWt.repoKey,
        kind: 'worktree',
        baseCommit: null,
        ownerCaseId: null,
        writerRunId: null,
        lifecycle: { gitState: 'git', sourceCheckoutRoot: repoA },
      },
      hasCallerPath: true,
      hasExplicitPath: true,
      callerCwd: path.join(wtDir, 'packages', 'sub'),
      callerProbe: {
        ...probedWt,
        cwd: normalizeWinPath(path.join(wtDir, 'packages', 'sub')),
        cwdRel: 'packages/sub',
      },
    });
    assert.equal(okSub.cwdRel, 'packages/sub');

    // 4. resolveFrozenWorkerContinueWorkspace：经物理根比对接受等价 Junction 别名续问
    const wCreate = store.createWorkerDispatch({
      requestId: 'w1b1-wrk-coords-1',
      instanceId: 'sc-coords',
      projectId: 'repo-alpha-legacy',
      projectRoot: probedReal.checkoutRoot,
      frozenCwd: probedReal.checkoutRoot,
      workspace: probedReal,
      title: 'wrk-coords',
      brief: 'first',
      profile: 'worker',
      adapter: 'agy-acp',
      purpose: 'consult',
      access: 'read',
      keep: true,
    });
    store.commitRunSettlementAndAdvance({
      runId: wCreate.runId,
      instanceId: 'sc-coords',
      status: 'completed',
    });
    const detail = store.queryCaseDetailAllPosts(wCreate.workerId, { viewer: 'internal_gather' })!;
    const contWs = await resolveFrozenWorkerContinueWorkspace({
      store,
      workerId: wCreate.workerId,
      existingDetail: detail,
      hasExplicitSelector: true,
      resolveExplicitPath: async () => ({ cwd: junctionA }),
      probeWorkspaceFn: (p: string) => probeWorkspace(p),
    });
    assert.equal(contWs.workspaceKind, 'direct');
  } finally {
    store.close();
    linkAlpha.dispose();
    linkEscape.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P1-1 回归：只读 direct 持久 Worker 复用历史 J->WT1 行后 J 改指 WT2，续问执行目录、来源目标与新 Run 快照一致锚定 WT1', async () => {
  const tmp = makeTempDir('ovsr-w1b1-p11-ro-cont-');
  const wt1 = path.join(tmp, 'wt1');
  const wt2 = path.join(tmp, 'wt2');
  const junctionJ = path.join(tmp, 'junction-j');
  const aliasWT1 = path.join(tmp, 'alias-wt1');
  initGitRepo(wt1);
  execFileSync('git', ['worktree', 'add', '-b', 'wt2-p11', wt2], { cwd: wt1, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(wt1, junctionJ);
  const linkAlias = createSwitchableDirLink(wt1, aliasWT1);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const signals = createSignalsStore(layout.signalsDir);
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });

  const executedByRun = new Map<string, string>();
  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    capabilities: { stop: 'protocol', inlinePeer: true, supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      executedByRun.set(ctx.runId, ctx.cwd ?? '');
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      ctrl.complete({ reportText: `REPORT_${ctx.runId}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\`` });
    },
  });
  const drivers = new DriverRegistry().registerAdapter(fakeAgy);
  const engine = new CaseEngine({
    instanceId: 'sc-p11',
    store,
    drivers,
    signals,
    runsDir: layout.runsDir,
    worktreesDir: layout.worktreesDir,
    worktreeManager,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir: layout.runsDir,
    worktreeManager,
    probeWorkspaceFn: (p: string) => probeWorkspace(p),
  });

  try {
    const probedWt1 = await probeWorkspace(wt1);
    // 预置一条无锁的历史 direct 工作区行：checkout_root = junctionJ（当前指向 WT1）
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
           VALUES ('ws-p11-j', ?, ?, ?, 'direct', NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
        )
        .run(`git:${foldPathKey(junctionJ)}`, normalizeWinPath(junctionJ), probedWt1.repoKey);
    } finally {
      rawDb.close();
    }

    // 显式指定真实路径 WT1 创建持久只读 Worker -> 复用历史行 ws-p11-j，首轮结束后无写锁无归属
    const w1 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'p11-create-w1',
        brief: 'read-only round 1 on wt1',
        projectPath: wt1,
        adapter: 'agy-acp',
        purpose: 'consult',
        keep: true,
      },
    })) as { workerId: string; runId: string };
    assert.equal(await waitForTerminal(store, w1.runId), 'completed');
    const r1Detail = store.queryRunDetail(w1.runId, 'internal_gather')!;
    assert.equal(r1Detail.workspaceId, 'ws-p11-j', '首轮应复用物理等价的历史 direct 行');
    const wsAfterR1 = store.queryWorkspace('ws-p11-j')!;
    assert.equal(wsAfterR1.writerRunId, null);
    assert.equal(wsAfterR1.ownerCaseId, null);

    // 准备两条分别归属 WT1 与 WT2 的已完成上游运行
    const upWt1 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'p11-up-wt1',
        brief: 'upstream wt1',
        projectPath: wt1,
        adapter: 'agy-acp',
        purpose: 'consult',
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, upWt1.runId), 'completed');
    const upWt2 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'p11-up-wt2',
        brief: 'upstream wt2',
        projectPath: wt2,
        adapter: 'agy-acp',
        purpose: 'consult',
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, upWt2.runId), 'completed');

    // 两轮之间将 J 从 WT1 改指 WT2
    linkJ.retarget(wt2);

    // 1. 显式传 WT2 续问 -> 必拒 source_checkout_mismatch
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'p11-cont-wt2-path',
            workerId: w1.workerId,
            brief: 'should reject wt2 path',
            projectPath: wt2,
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'source_checkout_mismatch',
    );

    // 2. 携带 WT2 来源续问 -> 必拒 source_checkout_mismatch
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'p11-cont-wt2-src',
            workerId: w1.workerId,
            brief: 'should reject wt2 source',
            sources: [{ runId: upWt2.runId }],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'source_checkout_mismatch',
    );

    // 3. 使用 WT1 等价别名并引用 WT1 来源续问 -> 放行，且实际执行 cwd 与新 Run 快照均锚定 WT1
    const w2 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'p11-cont-wt1-ok',
        workerId: w1.workerId,
        brief: 'round 2 anchored to wt1',
        projectPath: aliasWT1,
        sources: [{ runId: upWt1.runId }],
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, w2.runId), 'completed');

    const realWt1 = normalizeWinPath(fs.realpathSync(wt1));
    const r2Cwd = executedByRun.get(w2.runId);
    assert.ok(r2Cwd);
    assert.equal(
      foldPathKey(fs.realpathSync(r2Cwd)),
      foldPathKey(realWt1),
      '续问实际执行目录必须为 WT1',
    );
    const r2Detail = store.queryRunDetail(w2.runId, 'internal_gather')!;
    const r2Frozen = extractRunExpectedLockedCheckout(JSON.stringify(r2Detail.input));
    assert.ok(r2Frozen, '续问新 Run 必须冻结 expectedLockedCheckout');
    assert.equal(
      foldPathKey(r2Frozen.checkoutRoot),
      foldPathKey(realWt1),
      '续问新 Run 产生期归属必须锚定 WT1 而非改指后的 J=WT2',
    );

    // 4. 续问结束后，WT2 引用 R2 必拒 source_checkout_mismatch，WT1 与其别名放行
    assert.throws(
      () =>
        store.freezeCaseSources({
          sources: [{ kind: 'run', runId: w2.runId, mode: 'default' }],
          targetCheckoutRoot: wt2,
          runsDir: layout.runsDir,
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'source_checkout_mismatch',
    );
    const okFromWt1 = store.freezeCaseSources({
      sources: [{ kind: 'run', runId: w2.runId, mode: 'default' }],
      targetCheckoutRoot: aliasWT1,
      runsDir: layout.runsDir,
    });
    assert.equal(okFromWt1.length, 1);
  } finally {
    await engine.disposeAll();
    store.close();
    linkJ.dispose();
    linkAlias.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P1-3 回归：缺 lifecycle.sourceCheckoutRoot 的旧 worktree 经唯一 direct J->WT1 恢复后，dispatch 与 case(open) reuse 均冻结 WT1 并在改指 WT2 后拒收 WT2', async () => {
  const tmp = makeTempDir('ovsr-w1b1-p13-legacy-wt-');
  const wt1 = path.join(tmp, 'wt1');
  const wt2 = path.join(tmp, 'wt2');
  const wtLegacy = path.join(tmp, 'wt-legacy');
  const junctionJ = path.join(tmp, 'junction-j');
  const aliasWT1 = path.join(tmp, 'alias-wt1');
  initGitRepo(wt1);
  execFileSync('git', ['worktree', 'add', '-b', 'wt2-p13', wt2], { cwd: wt1, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '--detach', wtLegacy], { cwd: wt1, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(wt1, junctionJ);
  const linkAlias = createSwitchableDirLink(wt1, aliasWT1);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const signals = createSignalsStore(layout.signalsDir);
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });

  const binDir = createFakeAgyBinDir(tmp);
  const env = withPrependedPathEnv(binDir);
  const drivers = createDefaultDriverRegistry({
    includeAdapters: true,
    baseTempDir: layout.worktreesDir,
    baseEnv: env,
    resolveSourceRun: (sourceRunId: string) =>
      resolveSourceRunFromStore(store, layout.runsDir, sourceRunId),
  });
  const engine = new CaseEngine({
    instanceId: 'sc-p13',
    store,
    drivers,
    signals,
    runsDir: layout.runsDir,
    worktreesDir: layout.worktreesDir,
    worktreeManager,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir: layout.runsDir,
    worktreeManager,
    probeWorkspaceFn: (p: string) => probeWorkspace(p),
  });

  try {
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt1, encoding: 'utf8' }).trim();
    const probedWt1 = await probeWorkspace(wt1);
    const probedWtLegacy = await probeWorkspace(wtLegacy);
    const realWt1 = normalizeWinPath(fs.realpathSync(wt1));

    const { DatabaseSync } = await import('node:sqlite');
    const resetLegacyWorktree = () => {
      const rawDb = new DatabaseSync(layout.dbPath);
      try {
        rawDb
          .prepare(
            `INSERT OR REPLACE INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
             VALUES ('ws-p13-direct-j', ?, ?, ?, 'direct', NULL, NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
          )
          .run(`git:${foldPathKey(junctionJ)}`, normalizeWinPath(junctionJ), probedWt1.repoKey);
        rawDb
          .prepare(
            `INSERT OR REPLACE INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
             VALUES ('ws-p13-wt-legacy', ?, ?, ?, 'worktree', ?, NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
          )
          .run(probedWtLegacy.checkoutKey, probedWtLegacy.checkoutRoot, probedWtLegacy.repoKey, baseCommit);
      } finally {
        rawDb.close();
      }
    };

    // 1. dispatch reuse 入口（省略 projectPath，从唯一 direct J->WT1 恢复来源根）
    resetLegacyWorktree();
    const dRes = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'p13-dispatch-reuse',
        brief: 'legacy wt reuse via dispatch',
        adapter: 'agy-acp',
        purpose: 'consult',
        workspace: { mode: 'reuse', workspaceId: 'ws-p13-wt-legacy' },
      },
    })) as { runId: string; caseId: string };
    const dStatus = await waitForTerminal(store, dRes.runId);
    const dDetail = store.queryRunDetail(dRes.runId, 'internal_gather')!;
    assert.equal(dStatus, 'completed', `dispatch reuse failed: reason=${String(dDetail.reason)}`);
    const dFrozen = extractRunExpectedLockedCheckout(JSON.stringify(dDetail.input));
    assert.ok(dFrozen?.sourceCheckoutRoot, 'dispatch reuse 必须冻结 sourceCheckoutRoot');
    assert.equal(foldPathKey(dFrozen.sourceCheckoutRoot), foldPathKey(realWt1));

    // 2. case(open) reuse 入口（再次清空 lifecycle.sourceCheckoutRoot 后复用）
    resetLegacyWorktree();
    const cRes = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'p13-case-open-reuse',
        brief: 'legacy wt reuse via case open',
        workspace: { mode: 'reuse', workspaceId: 'ws-p13-wt-legacy' },
        members: [{ id: 'm1', profile: 'worker', adapter: 'agy-acp', access: 'read' }],
      },
    })) as { caseId: string; runIds: string[] };
    const cRunId = cRes.runIds[0]!;
    assert.equal(await waitForTerminal(store, cRunId), 'completed');
    const cDetail = store.queryRunDetail(cRunId, 'internal_gather')!;
    const cFrozen = extractRunExpectedLockedCheckout(JSON.stringify(cDetail.input));
    assert.ok(cFrozen?.sourceCheckoutRoot, 'case(open) reuse 必须冻结 sourceCheckoutRoot');
    assert.equal(foldPathKey(cFrozen.sourceCheckoutRoot), foldPathKey(realWt1));

    // 锁释后将 J 改指 WT2
    linkJ.retarget(wt2);

    // 3. 两条 reuse 产出的 Run 在 sources[] 与 sourceRunId 上均拒收 WT2、放行 WT1 及别名
    for (const upstreamRunId of [dRes.runId, cRunId]) {
      assert.throws(
        () =>
          store.freezeCaseSources({
            sources: [{ kind: 'run', runId: upstreamRunId, mode: 'default' }],
            targetCheckoutRoot: wt2,
            runsDir: layout.runsDir,
          }),
        (err: unknown) => err instanceof ContractError && err.reason === 'source_checkout_mismatch',
      );
      const okSources = store.freezeCaseSources({
        sources: [{ kind: 'run', runId: upstreamRunId, mode: 'default' }],
        targetCheckoutRoot: aliasWT1,
        runsDir: layout.runsDir,
      });
      assert.equal(okSources.length, 1);

      const srcFromWt2 = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: `p13-srcrun-wt2-${upstreamRunId}`,
          brief: 'try sourceRunId from wt2',
          projectPath: wt2,
          adapter: 'agy-acp',
          purpose: 'consult',
          sourceRunId: upstreamRunId,
        },
      })) as { runId: string };
      assert.equal(await waitForTerminal(store, srcFromWt2.runId), 'blocked');
      const wt2RunDetail = store.queryRunDetail(srcFromWt2.runId, 'internal_gather');
      assert.equal(wt2RunDetail?.reason, 'source_checkout_mismatch');

      const srcFromWt1 = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: `p13-srcrun-wt1-${upstreamRunId}`,
          brief: 'sourceRunId from wt1 alias',
          projectPath: aliasWT1,
          adapter: 'agy-acp',
          purpose: 'consult',
          sourceRunId: upstreamRunId,
        },
      })) as { runId: string };
      assert.equal(await waitForTerminal(store, srcFromWt1.runId), 'completed');
    }
  } finally {
    await engine.disposeAll();
    store.close();
    linkJ.dispose();
    linkAlias.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('P1-4 回归：隔离只读成员实际 cwd 锚定冻结来源根（稳定别名放行，改指 WT2 或作者工作树后绝不进入另一检出或作者工作树）', async () => {
  const tmp = makeTempDir('ovsr-w1b1-p14-ro-iso-');
  const wt1 = path.join(tmp, 'wt1');
  const wt2 = path.join(tmp, 'wt2');
  const authorWt = path.join(tmp, 'author-wt');
  const junctionJ = path.join(tmp, 'junction-j');
  initGitRepo(wt1);
  execFileSync('git', ['worktree', 'add', '-b', 'wt2-p14', wt2], { cwd: wt1, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '--detach', authorWt], { cwd: wt1, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(wt1, junctionJ);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const fakeDrivers = new DriverRegistry().registerAdapter(
    createFakeDriver({
      id: 'agy-acp',
      defaultScript: { autoSettle: true, outcome: { status: 'completed', reportText: 'ok', endTurnReceived: true } },
    }),
  );
  const peerInline = new PeerInlineHub({
    instanceId: 'sc-p14',
    store,
    drivers: fakeDrivers,
    launchChildRun: () => true,
    cancelChildRun: () => {},
  });
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });

  try {
    const probedAuthorWt = await probeWorkspace(authorWt);
    const realWt1 = normalizeWinPath(fs.realpathSync(wt1));
    const realAuthorWt = normalizeWinPath(fs.realpathSync(authorWt));
    const expectedSubCwd = normalizeWinPath(path.join(realWt1, 'packages', 'sub'));

    // 打开 verify_loop 房间，作者工作树 lifecycle.sourceCheckoutRoot 为可变 Junction J（t0 指向 WT1）
    const opened = store.openV6Room({
      requestId: 'p14-open-room',
      instanceId: 'sc-p14',
      projectId: 'proj-p14',
      projectRoot: normalizeWinPath(junctionJ),
      frozenCwd: normalizeWinPath(path.join(junctionJ, 'packages', 'sub')),
      workspace: {
        cwd: normalizeWinPath(path.join(authorWt, 'packages', 'sub')),
        checkoutRoot: probedAuthorWt.checkoutRoot,
        checkoutKey: probedAuthorWt.checkoutKey,
        repoKey: probedAuthorWt.repoKey,
        cwdRel: 'packages/sub',
        gitState: 'git',
      },
      workspaceMode: 'worktree',
      workspaceKind: 'worktree',
      workspaceLifecycleExtra: {
        sourceCheckoutRoot: normalizeWinPath(junctionJ),
        cwdRel: 'packages/sub',
      },
      policy: 'verify_loop',
      brief: 'verify isolated reviewer cwd',
      members: [
        { id: 'author', role: 'author', profile: 'worker', adapter: 'agy-acp', purpose: 'implement', access: 'write' },
        { id: 'rev1', role: 'reviewer', profile: 'worker', adapter: 'agy-acp', purpose: 'review', access: 'read' },
      ],
    });
    const authorRunId = opened.runIds[0]!;
    const authorRun = store.queryRunDetail(authorRunId, 'internal_gather')!;

    // 结算作者轮并通过 planAdvance 预留隔离只读评审 Run（t0 仍为 J->WT1 -> 冻结 expectedLockedCheckout.sourceCheckoutRoot = real(WT1)）
    const settled = store.settleRunAndAdvanceWithSavepoint({
      runId: authorRunId,
      instanceId: 'sc-p14',
      status: 'completed',
      delivery: {
        payload: { effective: true, text: 'author v1' },
        effective: true,
      },
      planAdvance: () => ({
        reserve: {
          kind: 'solicit',
          stage: 'review',
          cycle: 1,
          triggerPost: { kind: 'question', payload: { brief: 'review round 1' } },
          setCurrentQ: true,
          runs: [
            {
              memberId: 'rev1',
              adapter: 'agy-acp',
              purpose: 'review',
              access: 'read',
              workspaceId: authorRun.workspaceId,
              turnContext: { stage: 'review', cycle: 1 },
            },
          ],
        },
      }),
    });
    const revRunId = settled.reservedRunIds[0]!;
    const revDetail = store.queryRunDetail(revRunId, 'internal_gather')!;
    const revFrozen = extractRunExpectedLockedCheckout(JSON.stringify(revDetail.input));
    assert.ok(revFrozen?.sourceCheckoutRoot);
    assert.equal(foldPathKey(revFrozen.sourceCheckoutRoot), foldPathKey(realWt1));

    // 1. 稳定别名（J -> WT1）：正常通过启动前校验，实际 cwd 落在 WT1/packages/sub
    const reqStable = buildLaunchRequestForStoredRun({ store, runId: revRunId, peerInline })!;
    const prepStable = await prepareRunBeforeDriverStart({
      req: reqStable,
      instanceId: 'sc-p14',
      store,
      runsDir: layout.runsDir,
      worktreesDir: layout.worktreesDir,
      worktreeManager,
      onAfterReuseAttach: async () => {},
    });
    assert.equal(prepStable.ok, true);
    if (prepStable.ok) {
      assert.equal(foldPathKey(fs.realpathSync(prepStable.effectiveReq.cwd)), foldPathKey(expectedSubCwd));
    }

    // 2. 启动前将 J 改指另一检出 WT2：cwd 仍牢牢锚定冻结 WT1/packages/sub，绝不进入 WT2
    linkJ.retarget(wt2);
    const reqAfterWt2 = buildLaunchRequestForStoredRun({ store, runId: revRunId, peerInline })!;
    const prepAfterWt2 = await prepareRunBeforeDriverStart({
      req: reqAfterWt2,
      instanceId: 'sc-p14',
      store,
      runsDir: layout.runsDir,
      worktreesDir: layout.worktreesDir,
      worktreeManager,
      onAfterReuseAttach: async () => {},
    });
    assert.equal(prepAfterWt2.ok, true);
    if (prepAfterWt2.ok) {
      assert.equal(
        foldPathKey(fs.realpathSync(prepAfterWt2.effectiveReq.cwd)),
        foldPathKey(expectedSubCwd),
        'J 改指 WT2 后隔离只读成员 cwd 仍须锚定冻结 WT1，不得进入 WT2',
      );
    }

    // 3. 启动前将 J 改指作者工作树本身：cwd 仍牢牢锚定冻结 WT1/packages/sub，绝不进入作者工作树
    linkJ.retarget(authorWt);
    const reqAfterAuthorWt = buildLaunchRequestForStoredRun({ store, runId: revRunId, peerInline })!;
    const prepAfterAuthorWt = await prepareRunBeforeDriverStart({
      req: reqAfterAuthorWt,
      instanceId: 'sc-p14',
      store,
      runsDir: layout.runsDir,
      worktreesDir: layout.worktreesDir,
      worktreeManager,
      onAfterReuseAttach: async () => {},
    });
    assert.equal(prepAfterAuthorWt.ok, true);
    if (prepAfterAuthorWt.ok) {
      const actualRealCwd = foldPathKey(fs.realpathSync(prepAfterAuthorWt.effectiveReq.cwd));
      assert.equal(actualRealCwd, foldPathKey(expectedSubCwd));
      assert.notEqual(
        actualRealCwd.startsWith(foldPathKey(realAuthorWt)),
        true,
        '隔离只读成员绝不得进入作者工作树',
      );
    }

    // 4. 超旧无快照在途行（缺少 expectedLockedCheckout.sourceCheckoutRoot）且 J 被改指作者工作树：启动前守卫必须直接拦截 worktree_identity_drift
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      const strippedInput = { ...revDetail.input };
      delete strippedInput['expectedLockedCheckout'];
      rawDb
        .prepare(`UPDATE runs SET input_json = ? WHERE id = ?`)
        .run(JSON.stringify(strippedInput), revRunId);
    } finally {
      rawDb.close();
    }
    const reqLegacyDrifted = buildLaunchRequestForStoredRun({ store, runId: revRunId, peerInline })!;
    const prepLegacyDrifted = await prepareRunBeforeDriverStart({
      req: reqLegacyDrifted,
      instanceId: 'sc-p14',
      store,
      runsDir: layout.runsDir,
      worktreesDir: layout.worktreesDir,
      worktreeManager,
      onAfterReuseAttach: async () => {},
    });
    assert.equal(prepLegacyDrifted.ok, false);
    if (!prepLegacyDrifted.ok) {
      assert.equal(prepLegacyDrifted.reason, 'worktree_identity_drift');
    }
  } finally {
    store.close();
    linkJ.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R2-P1-1 回归：direct 只读 consult 房间复用历史 J->WT1 行，J 稳定正常续轮，J 改指 WT2 后直接 step(continue) 仍锚定 WT1 并拒收 WT2', async () => {
  const tmp = makeTempDir('ovsr-w1b1-r2p11-ro-room-');
  const wt1 = path.join(tmp, 'wt1');
  const wt2 = path.join(tmp, 'wt2');
  const junctionJ = path.join(tmp, 'junction-j');
  const aliasWT1 = path.join(tmp, 'alias-wt1');
  initGitRepo(wt1);
  execFileSync('git', ['worktree', 'add', '-b', 'wt2-r2p11', wt2], { cwd: wt1, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(wt1, junctionJ);
  const linkAlias = createSwitchableDirLink(wt1, aliasWT1);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const signals = createSignalsStore(layout.signalsDir);
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });

  const binDir = createFakeAgyBinDir(tmp);
  const env = withPrependedPathEnv(binDir);
  const drivers = createDefaultDriverRegistry({
    includeAdapters: true,
    baseTempDir: layout.worktreesDir,
    baseEnv: env,
    resolveSourceRun: (sourceRunId: string) =>
      resolveSourceRunFromStore(store, layout.runsDir, sourceRunId),
  });
  const engine = new CaseEngine({
    instanceId: 'sc-r2p11',
    store,
    drivers,
    signals,
    runsDir: layout.runsDir,
    worktreesDir: layout.worktreesDir,
    worktreeManager,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir: layout.runsDir,
    worktreeManager,
    probeWorkspaceFn: (p: string) => probeWorkspace(p),
  });

  try {
    const probedWt1 = await probeWorkspace(wt1);
    const realWt1 = normalizeWinPath(fs.realpathSync(wt1));

    // 预置无锁历史 direct 工作区行：checkout_root = junctionJ（当前指向 WT1）
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
           VALUES ('ws-r2p11-j', ?, ?, ?, 'direct', NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
        )
        .run(`git:${foldPathKey(junctionJ)}`, normalizeWinPath(junctionJ), probedWt1.repoKey);
    } finally {
      rawDb.close();
    }

    // 1. 通过真实路径 WT1 创建只读 consult 房间 -> 复用历史行 ws-r2p11-j
    const opened = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'r2p11-open-ro-consult',
        brief: 'read-only consult round 1 on wt1',
        projectPath: wt1,
        members: [{ id: 'm1', profile: 'worker', adapter: 'agy-acp', access: 'read' }],
      },
    })) as { caseId: string; runIds: string[]; revision: number };
    const r1Id = opened.runIds[0]!;
    assert.equal(await waitForTerminal(store, r1Id), 'completed');
    const r1Detail = store.queryRunDetail(r1Id, 'internal_gather')!;
    assert.equal(r1Detail.workspaceId, 'ws-r2p11-j', '首轮应复用物理等价的历史 direct 行');
    const wsAfterR1 = store.queryWorkspace('ws-r2p11-j')!;
    assert.equal(wsAfterR1.ownerCaseId, null);
    assert.equal(wsAfterR1.writerRunId, null);

    // 2. 相邻场景：J 稳定指向 WT1 时，step(next=continue) 正常续轮
    const st1 = store.queryCaseStatus(opened.caseId)!;
    assert.equal(st1.state, 'waiting');
    const stepStable = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'r2p11-step-stable',
        caseId: opened.caseId,
        expectedRevision: st1.revision,
        next: 'continue',
        message: 'round 2 while J is stable',
      },
    })) as { runIds: string[] };
    const r2Id = stepStable.runIds[0]!;
    assert.equal(await waitForTerminal(store, r2Id), 'completed');
    const r2Frozen = extractRunExpectedLockedCheckout(
      JSON.stringify(store.queryRunDetail(r2Id, 'internal_gather')!.input),
    );
    assert.ok(r2Frozen);
    assert.equal(foldPathKey(r2Frozen.checkoutRoot), foldPathKey(realWt1));

    // 3. 将 J 改指 WT2 且不切回 WT1，直接 step(next=continue) 续轮
    linkJ.retarget(wt2);
    const st2 = store.queryCaseStatus(opened.caseId)!;
    assert.equal(st2.state, 'waiting');
    const stepDrifted = (await service.handleCall({
      op: 'case',
      input: {
        action: 'step',
        requestId: 'r2p11-step-after-retarget',
        caseId: opened.caseId,
        expectedRevision: st2.revision,
        next: 'continue',
        message: 'round 3 after J retargeted to WT2',
      },
    })) as { runIds: string[] };
    const r3Id = stepDrifted.runIds[0]!;
    assert.equal(await waitForTerminal(store, r3Id), 'completed');

    // 验证新 Run R3 的执行目录与产生期快照均锚定 WT1（绝不漂移到 WT2）
    const r3Detail = store.queryRunDetail(r3Id, 'internal_gather')!;
    const r3Frozen = extractRunExpectedLockedCheckout(JSON.stringify(r3Detail.input));
    assert.ok(r3Frozen, 'direct 只读房间后继轮必须冻结 expectedLockedCheckout');
    assert.equal(
      foldPathKey(r3Frozen.checkoutRoot),
      foldPathKey(realWt1),
      '后继轮冻结物理根必须延续 WT1 而非改指后的 J=WT2',
    );
    const launchReq3 = buildLaunchRequestForStoredRun({
      store,
      runId: r3Id,
      peerInline: new PeerInlineHub({
        instanceId: 'sc-r2p11',
        store,
        drivers,
        launchChildRun: () => true,
        cancelChildRun: () => {},
      }),
    })!;
    assert.equal(foldPathKey(fs.realpathSync(launchReq3.cwd)), foldPathKey(realWt1));

    // 4. sources[]（runId 与 caseId）和 sourceRunId 对 R3 均拒收 WT2、放行 WT1 及别名
    for (const src of [
      { kind: 'run' as const, runId: r3Id, mode: 'default' as const },
      { kind: 'case' as const, caseId: opened.caseId },
    ]) {
      assert.throws(
        () =>
          store.freezeCaseSources({
            sources: [src],
            targetCheckoutRoot: wt2,
            runsDir: layout.runsDir,
          }),
        (err: unknown) => err instanceof ContractError && err.reason === 'source_checkout_mismatch',
        `sources[${src.kind}] 必须拒收 WT2`,
      );
      const okSrc = store.freezeCaseSources({
        sources: [src],
        targetCheckoutRoot: aliasWT1,
        runsDir: layout.runsDir,
      });
      assert.equal(okSrc.length, 1, `sources[${src.kind}] 必须放行 WT1 别名`);
    }

    const srcRunWt2 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r2p11-srcrun-wt2',
        brief: 'sourceRunId from wt2 must fail',
        projectPath: wt2,
        adapter: 'agy-acp',
        purpose: 'consult',
        sourceRunId: r3Id,
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, srcRunWt2.runId), 'blocked');
    assert.equal(
      store.queryRunDetail(srcRunWt2.runId, 'internal_gather')?.reason,
      'source_checkout_mismatch',
    );

    const srcRunWt1 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r2p11-srcrun-wt1',
        brief: 'sourceRunId from wt1 alias must succeed',
        projectPath: aliasWT1,
        adapter: 'agy-acp',
        purpose: 'consult',
        sourceRunId: r3Id,
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, srcRunWt1.runId), 'completed');
  } finally {
    await engine.disposeAll();
    store.close();
    linkJ.dispose();
    linkAlias.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R2-P1-2 回归：他案 Worker B 在共享 direct 行持 WT2 写锁时，不得改变持久只读 Worker A（J->WT1）的续问身份，自身稳定归属正常续用', async () => {
  const tmp = makeTempDir('ovsr-w1b1-r2p12-other-lock-');
  const wt1 = path.join(tmp, 'wt1');
  const wt2 = path.join(tmp, 'wt2');
  const junctionJ = path.join(tmp, 'junction-j');
  initGitRepo(wt1);
  execFileSync('git', ['worktree', 'add', '-b', 'wt2-r2p12', wt2], { cwd: wt1, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(wt1, junctionJ);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const signals = createSignalsStore(layout.signalsDir);
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });

  const workerBGate: { release: (() => void) | null; notifyStarted: (() => void) | null } = {
    release: null,
    notifyStarted: null,
  };
  const workerBRunningPromise = new Promise<void>((resolve) => {
    workerBGate.notifyStarted = resolve;
  });

  const fakeAgy = createFakeDriver({
    id: 'agy-acp',
    capabilities: { stop: 'protocol', inlinePeer: true, supportsWorktree: true },
    onStart: async (ctrl, ctx) => {
      await ctrl.triggerBeforeSend();
      await ctrl.triggerStarted();
      if ((ctx.brief ?? '').includes('HOLD_WRITE_LOCK_B')) {
        workerBGate.notifyStarted?.();
        await new Promise<void>((resolve) => {
          workerBGate.release = resolve;
        });
      }
      ctrl.complete({
        reportText: `OK_${ctx.runId}\n\n\`\`\`ovsr-action\n{"action":"complete"}\n\`\`\``,
      });
    },
  });
  const drivers = new DriverRegistry().registerAdapter(fakeAgy);
  const engine = new CaseEngine({
    instanceId: 'sc-r2p12',
    store,
    drivers,
    signals,
    runsDir: layout.runsDir,
    worktreesDir: layout.worktreesDir,
    worktreeManager,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir: layout.runsDir,
    worktreeManager,
    probeWorkspaceFn: (p: string) => probeWorkspace(p),
  });

  try {
    const probedWt1 = await probeWorkspace(wt1);
    const realWt1 = normalizeWinPath(fs.realpathSync(wt1));
    const realWt2 = normalizeWinPath(fs.realpathSync(wt2));

    // 预置无锁历史 direct 行 ws-r2p12-j（checkout_root = junctionJ -> WT1）
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
           VALUES ('ws-r2p12-j', ?, ?, ?, 'direct', NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
        )
        .run(`git:${foldPathKey(junctionJ)}`, normalizeWinPath(junctionJ), probedWt1.repoKey);
    } finally {
      rawDb.close();
    }

    // 1. 只读持久 Worker A 显式 reuse 历史 direct 行 J -> WT1，首轮完成后无锁
    const workerA = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r2p12-worker-a-create',
        brief: 'worker A round 1 on J->WT1',
        adapter: 'agy-acp',
        purpose: 'consult',
        keep: true,
        workspace: { mode: 'reuse', workspaceId: 'ws-r2p12-j' },
      },
    })) as { workerId: string; runId: string };
    assert.equal(await waitForTerminal(store, workerA.runId), 'completed');
    const wsAfterA1 = store.queryWorkspace('ws-r2p12-j')!;
    assert.equal(wsAfterA1.ownerCaseId, null);
    assert.equal(wsAfterA1.writerRunId, null);

    // 准备一条 WT2 已完成上游运行
    const upWt2 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r2p12-up-wt2',
        brief: 'upstream wt2',
        projectPath: wt2,
        adapter: 'agy-acp',
        purpose: 'consult',
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, upWt2.runId), 'completed');

    // 2. 将 J 改指 WT2，先确认无他案持锁时续问 A 必报 worktree_identity_drift
    linkJ.retarget(wt2);
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'r2p12-a-cont-unlocked',
            workerId: workerA.workerId,
            brief: 'continue A without B lock',
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'worktree_identity_drift',
    );

    // 3. Worker B 在同一共享行 ws-r2p12-j 上取得 WT2 写锁
    const workerB = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r2p12-worker-b-lock-wt2',
        brief: 'HOLD_WRITE_LOCK_B on WT2',
        adapter: 'agy-acp',
        purpose: 'implement',
        workspace: { mode: 'reuse', workspaceId: 'ws-r2p12-j' },
      },
    })) as { workerId: string; runId: string };
    await workerBRunningPromise;
    const wsHeldByB = store.queryWorkspace('ws-r2p12-j')!;
    assert.equal(wsHeldByB.ownerCaseId, workerB.workerId);
    assert.equal(wsHeldByB.writerRunId, workerB.runId);
    assert.equal(
      foldPathKey(String(wsHeldByB.lifecycle['lockedPhysicalCheckoutRoot'] ?? '')),
      foldPathKey(realWt2),
      'B 应已将共享行锁期快照冻结为 WT2',
    );

    // 4. 在 B 持 WT2 写锁期间续问 A（含携带 WT2 来源），必须仍按 A 的 WT1 判定漂移并拒收
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'r2p12-a-cont-under-b-lock',
            workerId: workerA.workerId,
            brief: 'continue A while B holds WT2 lock',
            sources: [{ runId: upWt2.runId }],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'worktree_identity_drift',
      '他案 B 的 WT2 写锁绝不得覆盖 A 自身上轮 WT1 快照使 A 静默切往 WT2',
    );

    // 同时验证 Store 直调 continueWorkerDispatch 也不会让 A 继承他案 B 的 WT2 冻结身份
    const directCont = store.continueWorkerDispatch({
      requestId: 'r2p12-store-direct-cont-a',
      instanceId: 'sc-r2p12',
      workerId: workerA.workerId,
      brief: 'store direct check',
      frozenCwd: realWt1,
      workspaceId: 'ws-r2p12-j',
      workspaceKind: 'direct',
      workspace: {
        cwd: realWt1,
        checkoutRoot: realWt1,
        checkoutKey: `git:${foldPathKey(realWt1)}`,
        repoKey: probedWt1.repoKey,
        cwdRel: '.',
        gitState: 'git',
      },
    });
    const directContFrozen = extractRunExpectedLockedCheckout(
      JSON.stringify(store.queryRunDetail(directCont.runId, 'internal_gather')!.input),
    );
    assert.ok(directContFrozen);
    assert.equal(
      foldPathKey(directContFrozen.checkoutRoot),
      foldPathKey(realWt1),
      'Store 直调续问 A 严禁继承他案 B 的 WT2 锁快照',
    );

    // 释放 B 使其正常结束
    workerBGate.release?.();
    assert.equal(await waitForTerminal(store, workerB.runId), 'completed');

    // 5. 相邻场景：自身持有稳定写归属的持久 Worker C 正常续用
    const workerC = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r2p12-worker-c-create',
        brief: 'worker C own stable write ownership',
        projectPath: wt1,
        adapter: 'agy-acp',
        purpose: 'implement',
        keep: true,
      },
    })) as { workerId: string; runId: string };
    assert.equal(await waitForTerminal(store, workerC.runId), 'completed');
    const cR1Detail = store.queryRunDetail(workerC.runId, 'internal_gather')!;
    const wsOwnedByC = store.queryWorkspace(cR1Detail.workspaceId!)!;
    assert.equal(wsOwnedByC.ownerCaseId, workerC.workerId);

    const workerC2 = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r2p12-worker-c-continue',
        workerId: workerC.workerId,
        brief: 'worker C round 2',
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, workerC2.runId), 'completed');
    const cR2Frozen = extractRunExpectedLockedCheckout(
      JSON.stringify(store.queryRunDetail(workerC2.runId, 'internal_gather')!.input),
    );
    assert.ok(cR2Frozen);
    assert.equal(foldPathKey(cR2Frozen.checkoutRoot), foldPathKey(realWt1));
  } finally {
    workerBGate.release?.();
    await engine.disposeAll();
    store.close();
    linkJ.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R2-P1-3 回归：无独立 direct/项目根可恢复的旧 worktree（checkoutRoot=J->WT1）只读 reuse 锁释改指 WT2 后，sources[] 与 sourceRunId 均拒 WT2 放 WT1', async () => {
  const tmp = makeTempDir('ovsr-w1b1-r2p13-wt-nohost-');
  const mainRepo = path.join(tmp, 'main-repo');
  const wt1 = path.join(tmp, 'wt1');
  const wt2 = path.join(tmp, 'wt2');
  const junctionJ = path.join(tmp, 'junction-j');
  const aliasWT1 = path.join(tmp, 'alias-wt1');
  initGitRepo(mainRepo);
  execFileSync('git', ['worktree', 'add', '-b', 'wt1-r2p13', wt1], { cwd: mainRepo, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'wt2-r2p13', wt2], { cwd: mainRepo, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(wt1, junctionJ);
  const linkAlias = createSwitchableDirLink(wt1, aliasWT1);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const signals = createSignalsStore(layout.signalsDir);
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });

  const binDir = createFakeAgyBinDir(tmp);
  const env = withPrependedPathEnv(binDir);
  const drivers = createDefaultDriverRegistry({
    includeAdapters: true,
    baseTempDir: layout.worktreesDir,
    baseEnv: env,
    resolveSourceRun: (sourceRunId: string) =>
      resolveSourceRunFromStore(store, layout.runsDir, sourceRunId),
  });
  const engine = new CaseEngine({
    instanceId: 'sc-r2p13',
    store,
    drivers,
    signals,
    runsDir: layout.runsDir,
    worktreesDir: layout.worktreesDir,
    worktreeManager,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir: layout.runsDir,
    worktreeManager,
    probeWorkspaceFn: (p: string) => probeWorkspace(p),
  });

  try {
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: mainRepo, encoding: 'utf8' }).trim();
    const probedWt1 = await probeWorkspace(wt1);
    const realWt1 = normalizeWinPath(fs.realpathSync(wt1));

    // 库中仅存在一条缺 lifecycle.sourceCheckoutRoot 的旧 worktree 行（checkoutRoot=J->WT1），无任何 direct 行或历史项目
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
           VALUES ('ws-r2p13-wt', ?, ?, ?, 'worktree', ?, NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
        )
        .run(`git:${foldPathKey(junctionJ)}`, normalizeWinPath(junctionJ), probedWt1.repoKey, baseCommit);
    } finally {
      rawDb.close();
    }

    // 1. 省略路径执行只读 reuse（覆盖 dispatch 与 case(open) 双入口）
    const dRes = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r2p13-dispatch-reuse',
        brief: 'legacy wt no-host reuse via dispatch',
        adapter: 'agy-acp',
        purpose: 'consult',
        workspace: { mode: 'reuse', workspaceId: 'ws-r2p13-wt' },
      },
    })) as { runId: string; caseId: string };
    assert.equal(await waitForTerminal(store, dRes.runId), 'completed');
    const dFrozen = extractRunExpectedLockedCheckout(
      JSON.stringify(store.queryRunDetail(dRes.runId, 'internal_gather')!.input),
    );
    assert.ok(dFrozen);
    assert.equal(foldPathKey(dFrozen.checkoutRoot), foldPathKey(realWt1));
    assert.equal(
      foldPathKey(dFrozen.sourceCheckoutRoot ?? ''),
      foldPathKey(realWt1),
      '无独立宿主根时也不得丢弃冻结物理根',
    );

    const cRes = (await service.handleCall({
      op: 'case',
      input: {
        action: 'open',
        requestId: 'r2p13-case-open-reuse',
        brief: 'legacy wt no-host reuse via case open',
        workspace: { mode: 'reuse', workspaceId: 'ws-r2p13-wt' },
        members: [{ id: 'm1', profile: 'worker', adapter: 'agy-acp', access: 'read' }],
      },
    })) as { caseId: string; runIds: string[] };
    const cRunId = cRes.runIds[0]!;
    assert.equal(await waitForTerminal(store, cRunId), 'completed');
    const cFrozen = extractRunExpectedLockedCheckout(
      JSON.stringify(store.queryRunDetail(cRunId, 'internal_gather')!.input),
    );
    assert.ok(cFrozen);
    assert.equal(foldPathKey(cFrozen.checkoutRoot), foldPathKey(realWt1));
    assert.equal(foldPathKey(cFrozen.sourceCheckoutRoot ?? ''), foldPathKey(realWt1));

    // 2. 完成后将 J 改指同仓 WT2
    linkJ.retarget(wt2);

    // 3. 验证两条入口产出在 sources[]（runId/caseId）与 sourceRunId 上均拒收 WT2、放行 WT1 及别名
    for (const [upstreamRunId, upstreamCaseId] of [
      [dRes.runId, dRes.caseId],
      [cRunId, cRes.caseId],
    ] as const) {
      for (const src of [
        { kind: 'run' as const, runId: upstreamRunId, mode: 'default' as const },
        { kind: 'case' as const, caseId: upstreamCaseId },
      ]) {
        assert.throws(
          () =>
            store.freezeCaseSources({
              sources: [src],
              targetCheckoutRoot: wt2,
              runsDir: layout.runsDir,
            }),
          (err: unknown) => err instanceof ContractError && err.reason === 'source_checkout_mismatch',
        );
        const okSrc = store.freezeCaseSources({
          sources: [src],
          targetCheckoutRoot: aliasWT1,
          runsDir: layout.runsDir,
        });
        assert.equal(okSrc.length, 1);
      }

      const srcFromWt2 = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: `r2p13-srcrun-wt2-${upstreamRunId}`,
          brief: 'sourceRunId from wt2 must fail',
          projectPath: wt2,
          adapter: 'agy-acp',
          purpose: 'consult',
          sourceRunId: upstreamRunId,
        },
      })) as { runId: string };
      assert.equal(await waitForTerminal(store, srcFromWt2.runId), 'blocked');
      assert.equal(
        store.queryRunDetail(srcFromWt2.runId, 'internal_gather')?.reason,
        'source_checkout_mismatch',
      );

      const srcFromWt1 = (await service.handleCall({
        op: 'dispatch',
        input: {
          requestId: `r2p13-srcrun-wt1-${upstreamRunId}`,
          brief: 'sourceRunId from wt1 alias must succeed',
          projectPath: aliasWT1,
          adapter: 'agy-acp',
          purpose: 'consult',
          sourceRunId: upstreamRunId,
        },
      })) as { runId: string };
      assert.equal(await waitForTerminal(store, srcFromWt1.runId), 'completed');
    }
  } finally {
    await engine.disposeAll();
    store.close();
    linkJ.dispose();
    linkAlias.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R3-P1 回归：已登记为 OVSR worktree（宿主=WT1）的 WT2 在 direct 派发引用 WT1 的 Run R 时，sources[] 与 sourceRunId 均拒收 source_checkout_mismatch', async () => {
  const tmp = makeTempDir('ovsr-w1b1-r3p1-regwt-direct-');
  const wt1 = path.join(tmp, 'wt1-main');
  const wt2 = path.join(tmp, 'wt2-registered');
  const junctionJ = path.join(tmp, 'junction-j');
  const aliasWT1 = path.join(tmp, 'alias-wt1');
  initGitRepo(wt1);
  execFileSync('git', ['worktree', 'add', '-b', 'wt2-reg', wt2], { cwd: wt1, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(wt1, junctionJ);
  const linkAlias = createSwitchableDirLink(wt1, aliasWT1);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const signals = createSignalsStore(layout.signalsDir);
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });

  const binDir = createFakeAgyBinDir(tmp);
  const env = withPrependedPathEnv(binDir);
  const drivers = createDefaultDriverRegistry({
    includeAdapters: true,
    baseTempDir: layout.worktreesDir,
    baseEnv: env,
    resolveSourceRun: (sourceRunId: string) =>
      resolveSourceRunFromStore(store, layout.runsDir, sourceRunId),
  });
  const engine = new CaseEngine({
    instanceId: 'sc-r3p1',
    store,
    drivers,
    signals,
    runsDir: layout.runsDir,
    worktreesDir: layout.worktreesDir,
    worktreeManager,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir: layout.runsDir,
    worktreeManager,
    probeWorkspaceFn: (p: string) => probeWorkspace(p),
  });

  try {
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt1, encoding: 'utf8' }).trim();
    const probedWt1 = await probeWorkspace(wt1);
    const probedWt2 = await probeWorkspace(wt2);
    const realWt1 = normalizeWinPath(fs.realpathSync(wt1));
    const realWt2 = normalizeWinPath(fs.realpathSync(wt2));

    // 预置：历史 direct 行 J->WT1 + 已登记 OVSR worktree 行 WT2（宿主 sourceCheckoutRoot=WT1）
    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
           VALUES ('ws-r3p1-direct-j', ?, ?, ?, 'direct', ?, NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
        )
        .run(`git:${foldPathKey(junctionJ)}`, normalizeWinPath(junctionJ), probedWt1.repoKey, baseCommit);
      rawDb
        .prepare(
          `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
           VALUES ('ws-r3p1-wt2', ?, ?, ?, 'worktree', ?, NULL, NULL, ?, '2026-04-02T00:00:00.000Z', '2026-04-02T00:00:00.000Z')`,
        )
        .run(
          probedWt2.checkoutKey,
          realWt2,
          probedWt2.repoKey,
          baseCommit,
          JSON.stringify({ gitState: 'git', sourceCheckoutRoot: realWt1, worktreePath: realWt2 }),
        );
    } finally {
      rawDb.close();
    }

    // 1. 历史 direct J->WT1 上完成 Run R 并释放锁
    const runR = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3p1-run-r',
        brief: 'direct run R on J->WT1',
        projectPath: junctionJ,
        adapter: 'agy-acp',
        purpose: 'consult',
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, runR.runId), 'completed');

    // 2. 锁释后将 J 改指已登记工作树 WT2，再以 projectPath=WT2 发起普通 direct 派发引用 R
    linkJ.retarget(wt2);

    // 2a. sources[] 拒收
    await assert.rejects(
      () =>
        service.handleCall({
          op: 'dispatch',
          input: {
            requestId: 'r3p1-direct-wt2-sources',
            brief: 'direct WT2 citing R via sources[] must reject',
            projectPath: wt2,
            adapter: 'agy-acp',
            purpose: 'consult',
            sources: [{ runId: runR.runId }],
          },
        }),
      (err: unknown) => err instanceof ContractError && err.reason === 'source_checkout_mismatch',
    );

    // 2b. sourceRunId 同样必须拒收（不得借历史 worktree 行继承宿主 WT1 绕过）
    const directSrcRun = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3p1-direct-wt2-srcrun',
        brief: 'direct WT2 citing R via sourceRunId must reject',
        projectPath: wt2,
        adapter: 'agy-acp',
        purpose: 'consult',
        sourceRunId: runR.runId,
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, directSrcRun.runId), 'blocked');
    assert.equal(
      store.queryRunDetail(directSrcRun.runId, 'internal_gather')?.reason,
      'source_checkout_mismatch',
    );

    // 3. 原 WT1 等价别名继续放行
    const okFromAlias = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3p1-direct-wt1-alias',
        brief: 'direct WT1 alias citing R must succeed',
        projectPath: aliasWT1,
        adapter: 'agy-acp',
        purpose: 'consult',
        sourceRunId: runR.runId,
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, okFromAlias.runId), 'completed');
  } finally {
    await engine.disposeAll();
    store.close();
    linkJ.dispose();
    linkAlias.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('R3-P2 回归：旧 worktree（J->WT1）复挂前改指同仓主检出 WT2 时精确报 worktree_identity_drift，目录缺失仍报 worktree_attach_failed', async () => {
  const tmp = makeTempDir('ovsr-w1b1-r3p2-retarget-main-');
  const mainCheckout = path.join(tmp, 'main-checkout');
  const linkedWt1 = path.join(tmp, 'linked-wt1');
  const junctionJ = path.join(tmp, 'junction-j');
  initGitRepo(mainCheckout);
  execFileSync('git', ['worktree', 'add', '-b', 'wt1-r3p2', linkedWt1], { cwd: mainCheckout, stdio: 'ignore' });
  const linkJ = createSwitchableDirLink(linkedWt1, junctionJ);

  const layout = createRuntimeLayout({
    profile: 'next',
    mode: 'dev',
    rootDir: REPO_ROOT,
    pluginDataDir: path.join(tmp, 'data'),
    tempDir: path.join(tmp, 'temp'),
  });
  const store = await openStore(layout.dbPath);
  const signals = createSignalsStore(layout.signalsDir);
  const worktreeManager = createWorktreeManager({
    baseTempDir: layout.worktreesDir,
    runsDir: layout.runsDir,
  });

  const binDir = createFakeAgyBinDir(tmp);
  const env = withPrependedPathEnv(binDir);
  const drivers = createDefaultDriverRegistry({
    includeAdapters: true,
    baseTempDir: layout.worktreesDir,
    baseEnv: env,
    resolveSourceRun: (sourceRunId: string) =>
      resolveSourceRunFromStore(store, layout.runsDir, sourceRunId),
  });
  const engine = new CaseEngine({
    instanceId: 'sc-r3p2',
    store,
    drivers,
    signals,
    runsDir: layout.runsDir,
    worktreesDir: layout.worktreesDir,
    worktreeManager,
  });
  const service = new SidecarService({
    store,
    engine,
    drivers,
    runsDir: layout.runsDir,
    worktreeManager,
    probeWorkspaceFn: (p: string) => probeWorkspace(p),
  });

  try {
    const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: mainCheckout, encoding: 'utf8' }).trim();
    const probedWt1 = await probeWorkspace(linkedWt1);

    const { DatabaseSync } = await import('node:sqlite');
    const rawDb = new DatabaseSync(layout.dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
           VALUES ('ws-r3p2-wt', ?, ?, ?, 'worktree', ?, NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
        )
        .run(`git:${foldPathKey(junctionJ)}`, normalizeWinPath(junctionJ), probedWt1.repoKey, baseCommit);
    } finally {
      rawDb.close();
    }

    // 1. 稳定指向 WT1 时先跑一轮建案，确保 t0 冻结为 linked-wt1
    const firstRes = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3p2-first-wt1',
        brief: 'first reuse on J->WT1',
        adapter: 'agy-acp',
        purpose: 'consult',
        keep: true,
        workspace: { mode: 'reuse', workspaceId: 'ws-r3p2-wt' },
      },
    })) as { workerId: string; runId: string };
    assert.equal(await waitForTerminal(store, firstRes.runId), 'completed');

    // 2. 复挂前将 J 改指同仓主检出 mainCheckout（kind='direct'，commonDir 一致）
    linkJ.retarget(mainCheckout);

    const retargetedRes = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3p2-retargeted-main',
        workerId: firstRes.workerId,
        brief: 'followup after retargeting J to main checkout',
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, retargetedRes.runId), 'blocked');
    assert.equal(
      store.queryRunDetail(retargetedRes.runId, 'internal_gather')?.reason,
      'worktree_identity_drift',
      '改指同仓主检出应精确报 worktree_identity_drift 而非笼统 worktree_attach_failed',
    );

    // 3. 普通非法/损坏工作树目录（非 Git 工作树）在复挂期仍保留 worktree_attach_failed 诊断
    const brokenWtDir = path.join(tmp, 'broken-non-git-wt');
    fs.mkdirSync(brokenWtDir, { recursive: true });
    const rawDb2 = new DatabaseSync(layout.dbPath);
    try {
      rawDb2
        .prepare(
          `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, base_commit, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
           VALUES ('ws-r3p2-broken', ?, ?, ?, 'worktree', ?, NULL, NULL, '{"gitState":"git"}', '2026-04-01T00:00:00.000Z', '2026-04-01T00:00:00.000Z')`,
        )
        .run(`git:${foldPathKey(brokenWtDir)}`, normalizeWinPath(brokenWtDir), probedWt1.repoKey, baseCommit);
    } finally {
      rawDb2.close();
    }
    const brokenRes = (await service.handleCall({
      op: 'dispatch',
      input: {
        requestId: 'r3p2-broken-dir',
        brief: 'broken worktree dir should fail attach',
        adapter: 'agy-acp',
        purpose: 'consult',
        workspace: { mode: 'reuse', workspaceId: 'ws-r3p2-broken' },
      },
    })) as { runId: string };
    assert.equal(await waitForTerminal(store, brokenRes.runId), 'blocked');
    assert.equal(
      store.queryRunDetail(brokenRes.runId, 'internal_gather')?.reason,
      'worktree_attach_failed',
    );
  } finally {
    await engine.disposeAll();
    store.close();
    linkJ.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
