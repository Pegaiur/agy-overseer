// tests/integration/win-fs-path-hardening.test.ts — Wave 5 真实 NTFS Junction（含改指防漂移）、诚实 Windows 8.3 短路径与跨平台可注入 resolveReal 全链路回归

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES, canonicalIntent, type WorkspaceProbeResult } from '@ovsr/protocol';
import {
  createRuntimeLayout,
  foldFrozenCwdKey,
  foldPathKey,
  isSamePhysicalCheckout,
  normalizeWinPath,
  resolveKernelMutexPath,
} from '@ovsr/platform';
import {
  extractLockedPhysicalSnapshot,
  extractRunExpectedLockedCheckout,
  openStore,
} from '@ovsr/store';
import {
  DriverRegistry,
  createFakeDriver,
  createWorktreeManager,
  matchDesktopProject,
} from '@ovsr/drivers';
import {
  PeerInlineHub,
  resolveDeliveredImageIdentity,
  resolvePendingV6WorkerImagePaths,
} from '@ovsr/sidecar';
import { buildLaunchRequestForStoredRun } from '../../packages/sidecar/src/case-engine-multi.ts';
import { prepareRunBeforeDriverStart } from '../../packages/sidecar/src/dispatch-context.ts';
import { buildDriverStartContext } from '../../packages/sidecar/src/driver-start-context.ts';
import type { SqliteDatabaseLike } from '../../packages/store/src/db-types.ts';
import { startCaseTx } from '../../packages/store/src/writes-start-run.ts';
import { makeRealTempDir, rmTempDirSafe } from '../support/test-fs.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const NOW = '2026-04-20T00:00:00.000Z';

// 最小合法 1×1 PNG（用于真实物理图片去重测试）
const MIN_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

function initGitRepo(dir: string): void {
  fs.mkdirSync(path.join(dir, 'packages', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'packages', 'sub', 'a.txt'), 'init\n', 'utf8');
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

function getGitCommonDirReal(dir: string): string {
  const raw = execFileSync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], {
    encoding: 'utf8',
  }).trim();
  const abs = path.isAbsolute(raw) ? raw : path.resolve(dir, raw);
  return normalizeWinPath(fs.realpathSync.native(abs));
}

function toExtendedWinPath(localPath: string): string {
  const abs = path.win32.resolve(localPath);
  return abs.startsWith('\\\\?\\') ? abs : `\\\\?\\${abs}`;
}

function makeWs(
  checkoutRoot: string,
  repoKey: string,
  gitState: WorkspaceProbeResult['gitState'] = 'git',
): WorkspaceProbeResult {
  const norm = normalizeWinPath(checkoutRoot);
  const prefix = gitState === 'git' ? 'git' : 'dir';
  return {
    cwd: norm,
    checkoutRoot: norm,
    checkoutKey: `${prefix}:${foldPathKey(norm)}`,
    repoKey,
    cwdRel: '.',
    gitState,
  };
}

function captureContractError(fn: () => void): ContractError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ContractError, `期望抛出 ContractError，实际：${String(err)}`);
    return err;
  }
  assert.fail('期望抛出 ContractError，但未抛出');
}

function writeSamplePng(dir: string, relPosix: string): string {
  const full = path.join(dir, ...relPosix.split('/'));
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, MIN_PNG_BYTES);
  return full;
}

/** 仅在 win32 直接创建真实 NTFS Junction（绝不使用 realpathSync 补丁冒充真 Junction）。 */
function tryCreateRealJunction(
  targetDir: string,
  junctionDir: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  try {
    fs.symlinkSync(targetDir, junctionDir, 'junction');
    return { ok: true };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'EPERM' || code === 'EACCES') {
      return {
        ok: false,
        reason: `当前沙盒拒绝创建真实 NTFS Junction（${code}）：${err instanceof Error ? err.message : String(err)}`,
      };
    }
    throw err;
  }
}

/** 安全改指真实 NTFS Junction（使用 rmdirSync 仅移除重解析点本身，绝不触碰目标目录内容）。 */
function retargetRealJunction(junctionDir: string, nextTargetDir: string): void {
  fs.rmdirSync(junctionDir);
  fs.symlinkSync(nextTargetDir, junctionDir, 'junction');
}

/** 经 OS 接口获取 Windows 8.3 短路径（/u 输出 UTF-16LE，防中文 TEMP 经 OEM 代码页乱码）。 */
function queryWindowsShortPath(longPath: string): string {
  const res = spawnSync(
    'cmd.exe',
    ['/d', '/u', '/c', `for %I in ("${longPath}") do @echo %~sI`],
    {
      windowsVerbatimArguments: true,
      encoding: 'utf16le',
      windowsHide: true,
    },
  );
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(`cmd.exe %~sI 退出码异常（${String(res.status)}）：${longPath}`);
  }
  const firstLine = (res.stdout ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    throw new Error(`cmd.exe %~sI 未返回有效路径：${longPath}`);
  }
  return firstLine.replace(/^"(.*)"$/, '$1');
}

test('真实 NTFS Junction 全链路回归：折叠键/互斥锁/历史锁与异树不误拦/复挂放行与改指漂移/运行中改指仍拦并发写/项目匹配/图片去重', async (t) => {
  if (process.platform !== 'win32') {
    t.skip(`真实 NTFS Junction 回归仅在 win32 执行（当前平台：${process.platform}）`);
    return;
  }

  const tmp = makeRealTempDir('ovsr-win-junc-');
  const mainRepo = path.join(tmp, 'main-repo');
  const wt1 = path.join(tmp, 'wt1');
  const wt2 = path.join(tmp, 'wt2');
  const junctionJ = path.join(tmp, 'junction-j');
  const siblingProject = path.join(tmp, 'other-repo');
  fs.mkdirSync(mainRepo, { recursive: true });
  fs.mkdirSync(siblingProject, { recursive: true });

  let store: Awaited<ReturnType<typeof openStore>> | null = null;
  let rawDb: import('node:sqlite').DatabaseSync | null = null;
  try {
    initGitRepo(mainRepo);
    execFileSync('git', ['worktree', 'add', '-b', 'wt1-branch', wt1], {
      cwd: mainRepo,
      stdio: 'ignore',
    });
    execFileSync('git', ['worktree', 'add', '-b', 'wt2-branch', wt2], {
      cwd: mainRepo,
      stdio: 'ignore',
    });

    const junctionRes = tryCreateRealJunction(wt1, junctionJ);
    if (!junctionRes.ok) {
      t.skip(junctionRes.reason);
      return;
    }

    // 确认确实为操作系统级重解析点，且 WT1 与 WT2 共享同一 Git commonDir
    assert.equal(fs.lstatSync(junctionJ).isSymbolicLink(), true, '必须为真实 NTFS Junction');
    const commonDirWT1 = getGitCommonDirReal(wt1);
    const commonDirWT2 = getGitCommonDirReal(wt2);
    assert.equal(commonDirWT1, commonDirWT2, 'WT1 与 WT2 必须属于同仓（commonDir 一致）');
    const sharedRepoKey = `git:${foldPathKey(commonDirWT1)}`;
    const realWT1 = normalizeWinPath(fs.realpathSync.native(wt1));
    const realWT2 = normalizeWinPath(fs.realpathSync.native(wt2));

    // 1. foldFrozenCwdKey（含尚未创建的多层子目录）
    const nonExistentSub = path.join('missing-dir', 'deep-child');
    assert.equal(
      foldFrozenCwdKey(path.join(junctionJ, nonExistentSub)),
      foldFrozenCwdKey(path.join(wt1, nonExistentSub)),
    );
    assert.equal(
      foldFrozenCwdKey(toExtendedWinPath(path.join(junctionJ, nonExistentSub))),
      foldFrozenCwdKey(path.join(wt1, nonExistentSub)),
    );

    // 2. resolveKernelMutexPath（含 \\?\ 扩展路径与尾斜杠）
    const mutexWT1 = resolveKernelMutexPath(wt1);
    assert.equal(resolveKernelMutexPath(junctionJ), mutexWT1);
    assert.equal(resolveKernelMutexPath(`${junctionJ}\\`), mutexWT1);
    assert.equal(resolveKernelMutexPath(toExtendedWinPath(junctionJ)), mutexWT1);
    assert.equal(resolveKernelMutexPath(toExtendedWinPath(`${wt1}\\`)), mutexWT1);
    assert.notEqual(resolveKernelMutexPath(wt2), mutexWT1);

    // 3. isSamePhysicalCheckout
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutRoot: junctionJ,
        sourceCheckoutKey: `git:${foldPathKey(junctionJ)}`,
        targetCheckoutRoot: wt1,
        targetCheckoutKey: `git:${foldPathKey(wt1)}`,
      }),
      true,
    );
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutRoot: toExtendedWinPath(wt1),
        targetCheckoutRoot: junctionJ,
      }),
      true,
    );
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutRoot: junctionJ,
        sourceCheckoutKey: `git:${foldPathKey(junctionJ)}`,
        targetCheckoutRoot: wt2,
        targetCheckoutKey: `git:${foldPathKey(wt2)}`,
      }),
      false,
    );

    // 4. matchDesktopProject
    const projects = [
      { id: 'proj-j', name: 'proj-j', roots: [junctionJ] },
      { id: 'proj-other', name: 'proj-other', roots: [siblingProject] },
    ];
    assert.equal(matchDesktopProject(projects, { cwd: wt1 })?.id, 'proj-j');
    assert.equal(matchDesktopProject(projects, { cwd: path.join(wt1, 'packages', 'sub') })?.id, 'proj-j');
    assert.equal(matchDesktopProject(projects, { cwd: toExtendedWinPath(wt1) })?.id, 'proj-j');
    assert.equal(matchDesktopProject(projects, { cwd: wt2 }), null);

    // 5. deliveredImagePaths 物理去重（绝对/Junction/扩展前缀/相对工作区路径）
    const imgInWT1 = writeSamplePng(wt1, 'shots/screen.png');
    const imgViaJ = path.join(junctionJ, 'shots', 'screen.png');
    const imgInWT2 = writeSamplePng(wt2, 'shots/screen.png');
    const idWT1 = resolveDeliveredImageIdentity(imgInWT1);
    const idViaJ = resolveDeliveredImageIdentity(imgViaJ);
    const idExt = resolveDeliveredImageIdentity(toExtendedWinPath(imgViaJ));
    const idRelViaJ = resolveDeliveredImageIdentity('shots/screen.png', { workspaceDir: junctionJ });
    const idWT2 = resolveDeliveredImageIdentity(imgInWT2);
    assert.ok(idWT1 && idViaJ && idExt && idRelViaJ && idWT2);
    assert.equal(idViaJ.dedupKey, idWT1.dedupKey);
    assert.equal(idExt.dedupKey, idWT1.dedupKey);
    assert.equal(idRelViaJ.dedupKey, idWT1.dedupKey);
    assert.equal(idViaJ.physicalAbsPath, idWT1.physicalAbsPath);
    assert.equal(idRelViaJ.physicalAbsPath, idWT1.physicalAbsPath);
    assert.notEqual(idWT2.dedupKey, idWT1.dedupKey);

    // 6. Store 写锁与复挂防漂移全链路
    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: REPO_ROOT,
      pluginDataDir: path.join(tmp, 'data'),
      tempDir: path.join(tmp, 'temp'),
    });
    store = await openStore(layout.dbPath);
    const { DatabaseSync } = await import('node:sqlite');
    rawDb = new DatabaseSync(layout.dbPath);
    rawDb.exec('PRAGMA foreign_keys = ON;');

    // 6a. 历史 Junction 持锁行（无 lockedPhysical*）：拦 WT1 双写，且不误拦同仓 WT2
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-legacy-j', 'single', 'p1', ?, 'legacy-j', 'b', '{"maxRuns":2}', '[]', 'running', 1, 1, 1, '{}', 0, 0, ?, ?)`,
      )
      .run(junctionJ, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-legacy-j', ?, ?, ?, 'direct', 'case-legacy-j', 'run-legacy-j', '{"gitState":"git"}', ?, ?)`,
      )
      .run(`git:${foldPathKey(junctionJ)}`, junctionJ, sharedRepoKey, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, created_at, updated_at)
         VALUES ('run-legacy-j', 'case-legacy-j', 1, 'm1', 'ws-legacy-j', 'agy-acp', 'implement', 'write', 'inst-j', '{}', '{}', '{}', 'running', 'bound', ?, ?)`,
      )
      .run(NOW, NOW);

    const errLegacyBlock = captureContractError(() =>
      store!.startCase({
        requestId: 'req-j-legacy-collide-wt1',
        instanceId: 'inst-j',
        projectId: 'p1',
        projectRoot: wt1,
        frozenCwd: wt1,
        workspace: makeWs(wt1, sharedRepoKey),
        title: 'wt1-write',
        brief: 'should collide with legacy J',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        canonicalIntent: canonicalIntent({ action: 'start', brief: 'collide' }),
        now: NOW,
      }),
    );
    assert.equal(errLegacyBlock.code, ERROR_CODES.BUSY);
    assert.equal(errLegacyBlock.reason, 'workspace_busy');
    assert.deepEqual(errLegacyBlock.details?.['conflictingRunIds'], ['run-legacy-j']);

    // J 稳定指 WT1 时，并发写同仓 WT2 不得被误拦
    const wt2Allowed = store.startCase({
      requestId: 'req-j-allow-wt2',
      instanceId: 'inst-j',
      projectId: 'p1',
      projectRoot: wt2,
      frozenCwd: wt2,
      workspace: makeWs(wt2, sharedRepoKey),
      title: 'wt2-write',
      brief: 'must not collide with J->WT1',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'wt2-ok' }),
      now: NOW,
    });
    assert.ok(wt2Allowed.runId);
    // 清理测试 WT2 与历史 J 行（先删 runs 再删 posts 满足 trigger_post_id 外键），进入 t0 冻结快照与复挂验证
    rawDb.prepare(`DELETE FROM runs WHERE id IN (?, 'run-legacy-j')`).run(wt2Allowed.runId);
    rawDb.prepare(`DELETE FROM posts WHERE case_id = ?`).run(wt2Allowed.caseId);
    rawDb.prepare(`DELETE FROM workspaces WHERE id = 'ws-legacy-j' OR owner_case_id = ?`).run(wt2Allowed.caseId);
    rawDb.prepare(`DELETE FROM cases WHERE id IN (?, 'case-legacy-j')`).run(wt2Allowed.caseId);

    // 6b. t0 取锁冻结 real(WT1) 快照（author 写席持 writer_run_id）；J 恒指 WT1 复挂放行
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
      instanceId: 'inst-j',
      store,
      drivers: registry,
      launchChildRun: () => true,
      cancelChildRun: () => {},
    });

    const opened = store.openV6Room({
      requestId: 'req-j-room-open',
      instanceId: 'inst-j',
      projectId: 'p1',
      projectRoot: wt1,
      frozenCwd: junctionJ,
      workspace: makeWs(junctionJ, sharedRepoKey),
      workspaceMode: 'reuse',
      workspaceKind: 'direct',
      brief: 'verify junction t0 freeze and drift guard',
      policy: 'verify_loop',
      members: [
        { id: 'm1', role: 'author', profile: 'agy-acp', adapter: 'agy-acp', access: 'write' },
        { id: 'm2', role: 'reviewer', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' },
      ],
    });
    const runId = opened.runIds[0]!;
    const runDetailT0 = store.queryRunDetail(runId, 'internal_gather')!;
    const wsT0 = store.queryWorkspace(runDetailT0.workspaceId!)!;
    const frozenWsSnap = extractLockedPhysicalSnapshot(wsT0.lifecycle);
    const frozenRunCheckout = extractRunExpectedLockedCheckout(runDetailT0.input);
    assert.equal(wsT0.writerRunId, runId, 'author 写席必须在 t0 持有 writer_run_id');
    assert.equal(frozenWsSnap?.lockedPhysicalCheckoutRoot, realWT1);
    assert.equal(frozenRunCheckout?.checkoutRoot, realWT1);
    assert.equal(frozenRunCheckout?.checkoutKey, `git:${foldPathKey(realWT1)}`);

    // 同步测试 resolvePendingV6WorkerImagePaths 跨 Junction 物理去重，完成后恢复干净 binding_json
    rawDb
      .prepare(`UPDATE runs SET binding_json = ? WHERE id = ?`)
      .run(JSON.stringify({ deliveredImagePaths: [imgViaJ] }), runId);
    const pendingImages = resolvePendingV6WorkerImagePaths({
      store,
      workerId: opened.caseId,
      memberId: 'm1',
      candidateImagePaths: [imgInWT1, toExtendedWinPath(imgInWT1), imgInWT2],
      contextMode: 'delta',
      resumedFromRunId: runId,
      workspaceDir: wt1,
    });
    assert.deepEqual(pendingImages, [imgInWT2]);
    rawDb.prepare(`UPDATE runs SET binding_json = '{}' WHERE id = ?`).run(runId);

    // 6b. 稳定指向 WT1 复挂放行，并经生产 buildDriverStartContext.hooks 真正推进至 running
    const launchReqStable = buildLaunchRequestForStoredRun({
      store,
      runId,
      peerInline: hub,
    })!;
    assert.ok(launchReqStable.reuseWorktree);
    assert.equal(launchReqStable.expectedLockedCheckout?.checkoutRoot, realWT1);
    const prepOk = await prepareRunBeforeDriverStart({
      req: launchReqStable,
      instanceId: 'inst-j',
      store,
      drivers: registry,
      runsDir: layout.runsDir,
      worktreeManager,
      onAfterReuseAttach: async () => {},
    });
    assert.equal(prepOk.ok, true);
    if (!prepOk.ok) return;

    const startCtx = buildDriverStartContext({
      req: prepOk.effectiveReq,
      instanceId: 'inst-j',
      store,
      runsDir: layout.runsDir,
      worktree: prepOk.worktree,
      preparedPrompt: prepOk.preparedPrompt,
      enqueueRunOp: async (_id, op) => await op(),
      assertEligible: () => {},
    });
    assert.ok(startCtx.hooks, 'buildDriverStartContext 必须提供 lifecycle hooks');
    await startCtx.hooks.onBeforeSend?.();
    await startCtx.hooks.onStarted?.({ activityText: 'running on real junction' });
    assert.equal(store.queryRunStatus(runId)?.status, 'running', '必须真正进入 running 态后再验证运行中改指');
    assert.equal(
      extractLockedPhysicalSnapshot(store.queryWorkspace(wsT0.id)!.lifecycle)?.lockedPhysicalCheckoutRoot,
      realWT1,
      '进入 running 后仍须完整保留 t0 冻结物理锁快照',
    );

    // 6c. runId 运行中且 J 稳定指向 WT1 时，并发写同仓 WT2 不得被误拦
    const wt2WhileRunning = store.startCase({
      requestId: 'req-j-running-allow-wt2',
      instanceId: 'inst-j',
      projectId: 'p1',
      projectRoot: wt2,
      frozenCwd: wt2,
      workspace: makeWs(wt2, sharedRepoKey),
      title: 'wt2-running-ok',
      brief: 'same repo WT2 must stay unblocked while J->WT1 is running',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'wt2-running-ok' }),
      now: NOW,
    });
    assert.ok(wt2WhileRunning.runId);
    // 清理 WT2 并发测试行，确保下一步改指 WT2 后仅受原 WT1 冻结锁约束
    rawDb.prepare(`DELETE FROM runs WHERE id = ?`).run(wt2WhileRunning.runId);
    rawDb.prepare(`DELETE FROM posts WHERE case_id = ?`).run(wt2WhileRunning.caseId);
    rawDb.prepare(`DELETE FROM workspaces WHERE owner_case_id = ?`).run(wt2WhileRunning.caseId);
    rawDb.prepare(`DELETE FROM cases WHERE id = ?`).run(wt2WhileRunning.caseId);

    // 6d. 运行中真实改指 J -> WT2（同仓 commonDir 一致）后，对原 WT1 的二次并发写仍必报 BUSY/workspace_busy
    retargetRealJunction(junctionJ, wt2);
    assert.equal(normalizeWinPath(fs.realpathSync.native(junctionJ)), realWT2);
    const errAfterRetarget = captureContractError(() =>
      store!.startCase({
        requestId: 'req-j-after-retarget-write-wt1',
        instanceId: 'inst-j',
        projectId: 'p1',
        projectRoot: wt1,
        frozenCwd: wt1,
        workspace: makeWs(wt1, sharedRepoKey),
        title: 'wt1-second-write',
        brief: 'must still be blocked by t0 frozen WT1 snapshot while running',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        canonicalIntent: canonicalIntent({ action: 'start', brief: 'wt1-second' }),
        now: NOW,
      }),
    );
    assert.equal(errAfterRetarget.code, ERROR_CODES.BUSY);
    assert.equal(errAfterRetarget.reason, 'workspace_busy');
    assert.deepEqual(errAfterRetarget.details?.['conflictingRunIds'], [runId]);

    // 6e. t0 取锁后复挂前真实改指 J -> WT2（同仓 commonDir 一致）：必触发 worktree_identity_drift
    rawDb.prepare(`DELETE FROM runs WHERE id = ?`).run(runId);
    rawDb.prepare(`DELETE FROM posts WHERE case_id = ?`).run(opened.caseId);
    rawDb.prepare(`DELETE FROM workspaces WHERE id = ?`).run(wsT0.id);
    rawDb.prepare(`DELETE FROM cases WHERE id = ?`).run(opened.caseId);
    retargetRealJunction(junctionJ, wt1);

    const openedDrift = store.openV6Room({
      requestId: 'req-j-drift-open',
      instanceId: 'inst-j',
      projectId: 'p1',
      projectRoot: wt1,
      frozenCwd: junctionJ,
      workspace: makeWs(junctionJ, sharedRepoKey),
      workspaceMode: 'reuse',
      workspaceKind: 'direct',
      brief: 'verify junction retarget before reattach triggers drift',
      policy: 'verify_loop',
      members: [
        { id: 'm1', role: 'author', profile: 'agy-acp', adapter: 'agy-acp', access: 'write' },
        { id: 'm2', role: 'reviewer', profile: 'agy-acp', adapter: 'agy-acp', access: 'read' },
      ],
    });
    const driftRunId = openedDrift.runIds[0]!;
    retargetRealJunction(junctionJ, wt2);
    assert.equal(normalizeWinPath(fs.realpathSync.native(junctionJ)), realWT2);
    const launchReqDrift = buildLaunchRequestForStoredRun({
      store,
      runId: driftRunId,
      peerInline: hub,
    })!;
    const prepDrift = await prepareRunBeforeDriverStart({
      req: launchReqDrift,
      instanceId: 'inst-j',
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
    rawDb?.close();
    store?.close();
    try {
      if (fs.lstatSync(junctionJ).isSymbolicLink()) {
        fs.rmdirSync(junctionJ);
      }
    } catch {
      // 不存在或已清理时忽略
    }
    await rmTempDirSafe(tmp);
  }
});

test('诚实 Windows 8.3 短路径回归：经 OS 接口核验异构表达与相同 (dev, ino) 后执行全链路断言', async (t) => {
  if (process.platform !== 'win32') {
    t.skip(`Windows 8.3 短路径真卷回归仅在 win32 执行（当前平台：${process.platform}）`);
    return;
  }

  const tmp = makeRealTempDir('ovsr-win-83-');
  const longDir = path.join(tmp, 'ovsr 8dot3 long segment directory name with spaces');
  const otherDir = path.join(tmp, 'ovsr unrelated sibling directory');
  fs.mkdirSync(longDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  let store: Awaited<ReturnType<typeof openStore>> | null = null;
  let rawDb: import('node:sqlite').DatabaseSync | null = null;
  try {
    const shortDir = queryWindowsShortPath(longDir);
    if (normalizeWinPath(shortDir).toLowerCase() === normalizeWinPath(longDir).toLowerCase()) {
      t.skip(`当前宿主卷未生成独立 8.3 短路径（OS 返回同路径：${shortDir}），如实跳过真卷 8.3 用例`);
      return;
    }

    // 严格核验两项物理一致性条件（不依赖 '~' 字符特征）
    assert.notEqual(
      normalizeWinPath(shortDir).toLowerCase(),
      normalizeWinPath(longDir).toLowerCase(),
      '短路径与长路径必须为不同词法表达',
    );
    assert.equal(
      fs.realpathSync.native(shortDir),
      fs.realpathSync.native(longDir),
      '短路径与长路径的 realpathSync.native 必须完全一致',
    );
    const statShort = fs.statSync(shortDir, { bigint: true });
    const statLong = fs.statSync(longDir, { bigint: true });
    assert.equal(statShort.dev, statLong.dev, '短路径与长路径必须位于同一卷（dev 一致）');
    assert.equal(statShort.ino, statLong.ino, '短路径与长路径必须指向同一物理对象（ino 一致）');

    // 1. foldFrozenCwdKey（含未创建子目录）
    const nestedMissing = path.join('missing-child', 'leaf');
    assert.equal(
      foldFrozenCwdKey(path.join(shortDir, nestedMissing)),
      foldFrozenCwdKey(path.join(longDir, nestedMissing)),
    );

    // 2. resolveKernelMutexPath（含 \\?\ 扩展路径）
    const mutexLong = resolveKernelMutexPath(longDir);
    assert.equal(resolveKernelMutexPath(shortDir), mutexLong);
    assert.equal(resolveKernelMutexPath(toExtendedWinPath(shortDir)), mutexLong);
    assert.notEqual(resolveKernelMutexPath(otherDir), mutexLong);

    // 3. isSamePhysicalCheckout
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutRoot: shortDir,
        sourceCheckoutKey: `dir:${foldPathKey(shortDir)}`,
        targetCheckoutRoot: longDir,
        targetCheckoutKey: `dir:${foldPathKey(longDir)}`,
      }),
      true,
    );
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutRoot: shortDir,
        targetCheckoutRoot: otherDir,
      }),
      false,
    );

    // 4. matchDesktopProject
    const projects = [{ id: 'proj-83', name: 'proj-83', roots: [shortDir] }];
    assert.equal(matchDesktopProject(projects, { cwd: longDir })?.id, 'proj-83');
    assert.equal(
      matchDesktopProject(projects, { cwd: path.join(longDir, 'packages', 'sub') })?.id,
      'proj-83',
    );
    assert.equal(matchDesktopProject(projects, { cwd: otherDir }), null);

    // 5. 图片去重
    const imgLong = writeSamplePng(longDir, 'shots/shot.png');
    const imgShort = path.join(shortDir, 'shots', 'shot.png');
    const idLong = resolveDeliveredImageIdentity(imgLong);
    const idShort = resolveDeliveredImageIdentity(imgShort);
    const idRelShort = resolveDeliveredImageIdentity('shots/shot.png', { workspaceDir: shortDir });
    assert.ok(idLong && idShort && idRelShort);
    assert.equal(idShort.dedupKey, idLong.dedupKey);
    assert.equal(idRelShort.dedupKey, idLong.dedupKey);

    // 6. Store 写锁冲突检测（历史 8.3 持锁拦长路径双写，且不误拦无关目录）
    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: REPO_ROOT,
      pluginDataDir: path.join(tmp, 'data'),
      tempDir: path.join(tmp, 'temp'),
    });
    store = await openStore(layout.dbPath);
    const { DatabaseSync } = await import('node:sqlite');
    rawDb = new DatabaseSync(layout.dbPath);
    rawDb.exec('PRAGMA foreign_keys = ON;');

    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-real-83', 'single', 'p83', ?, 'legacy-83', 'b', '{"maxRuns":2}', '[]', 'running', 1, 1, 1, '{}', 0, 0, ?, ?)`,
      )
      .run(shortDir, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-real-83', ?, ?, ?, 'direct', 'case-real-83', 'run-real-83', '{"gitState":"non_git"}', ?, ?)`,
      )
      .run(`dir:${foldPathKey(shortDir)}`, shortDir, `dir:${foldPathKey(shortDir)}`, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, created_at, updated_at)
         VALUES ('run-real-83', 'case-real-83', 1, 'm1', 'ws-real-83', 'agy-acp', 'implement', 'write', 'inst-83', '{}', '{}', ?, 'running', 'bound', ?, ?)`,
      )
      .run(JSON.stringify({ deliveredImagePaths: [imgShort] }), NOW, NOW);

    const errCollide = captureContractError(() =>
      store!.startCase({
        requestId: 'req-real-83-collide',
        instanceId: 'inst-83',
        projectId: 'p83',
        projectRoot: longDir,
        frozenCwd: longDir,
        workspace: makeWs(longDir, `dir:${foldPathKey(longDir)}`, 'non_git'),
        title: 'long-write',
        brief: 'must collide with real 8.3 lock',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        canonicalIntent: canonicalIntent({ action: 'start', brief: 'collide-83' }),
        now: NOW,
      }),
    );
    assert.equal(errCollide.code, ERROR_CODES.BUSY);
    assert.equal(errCollide.reason, 'workspace_busy');
    assert.deepEqual(errCollide.details?.['conflictingRunIds'], ['run-real-83']);

    // 经真实 delta 链验证 8.3 已投递图片拦下长路径重复候选
    const pendingImages = resolvePendingV6WorkerImagePaths({
      store,
      workerId: 'case-real-83',
      memberId: 'm1',
      candidateImagePaths: [imgLong, toExtendedWinPath(imgLong)],
      contextMode: 'delta',
      resumedFromRunId: 'run-real-83',
      workspaceDir: longDir,
    });
    assert.equal(pendingImages, undefined);

    const otherAllowed = store.startCase({
      requestId: 'req-real-83-other',
      instanceId: 'inst-83',
      projectId: 'p-other',
      projectRoot: otherDir,
      frozenCwd: otherDir,
      workspace: makeWs(otherDir, `dir:${foldPathKey(otherDir)}`, 'non_git'),
      title: 'other-write',
      brief: 'unrelated dir must pass',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'other-83' }),
      now: NOW,
    });
    assert.ok(otherAllowed.runId);
  } finally {
    rawDb?.close();
    store?.close();
    await rmTempDirSafe(tmp);
  }
});

test('跨平台确定性可注入 resolveReal 8.3 短路径全链路回归（全 OS 恒绿 + 零事务内 realpath）', async () => {
  const isWin = process.platform === 'win32';
  const shortBase = isWin
    ? 'C:\\ovsr workspace\\SHORT83\\repo'
    : '/ovsr workspace/SHORT83/repo';
  const longBase = isWin
    ? 'C:\\ovsr workspace\\very long repo directory name\\repo'
    : '/ovsr workspace/very long repo directory name/repo';
  const siblingBase = isWin
    ? 'C:\\ovsr workspace\\other sibling repo\\repo'
    : '/ovsr workspace/other sibling repo/repo';
  const extShortBase = isWin ? `\\\\?\\${shortBase}` : shortBase;

  const tmp = makeRealTempDir('ovsr-xplat-83-');
  const dbPath = path.join(tmp, 'overseer-v4.sqlite');
  const store = await openStore(dbPath);
  const { DatabaseSync } = await import('node:sqlite');
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = ON;');

  let inImmediateTx = false;
  let callsInsideTx = 0;
  let callsOutsideTx = 0;
  const db: SqliteDatabaseLike = {
    exec(sql: string) {
      const upper = sql.trim().toUpperCase();
      if (upper.startsWith('BEGIN IMMEDIATE')) inImmediateTx = true;
      try {
        rawDb.exec(sql);
      } finally {
        if (upper.startsWith('COMMIT') || upper === 'ROLLBACK;' || upper === 'ROLLBACK') {
          inImmediateTx = false;
        }
      }
    },
    prepare(sql: string) {
      return rawDb.prepare(sql) as unknown as ReturnType<SqliteDatabaseLike['prepare']>;
    },
    close() {
      rawDb.close();
    },
  };

  const resolveReal = (inputPath: string): string => {
    if (inImmediateTx) callsInsideTx += 1;
    else callsOutsideTx += 1;
    const clean = inputPath.replace(/^\\\\\?\\/, '');
    const folded = foldPathKey(clean, process.platform);
    const shortFold = foldPathKey(shortBase, process.platform);
    if (folded === shortFold) {
      return longBase;
    }
    if (folded.startsWith(`${shortFold}/`)) {
      const suffix = normalizeWinPath(clean).slice(normalizeWinPath(shortBase).length);
      return normalizeWinPath(`${longBase}${suffix}`);
    }
    return clean;
  };

  try {
    // 1. foldFrozenCwdKey（含未创建多层子目录）
    const sub = isWin ? 'missing\\nested' : 'missing/nested';
    assert.equal(
      foldFrozenCwdKey(path.join(shortBase, sub), process.platform, resolveReal),
      foldFrozenCwdKey(path.join(longBase, sub), process.platform, resolveReal),
    );
    assert.equal(
      foldFrozenCwdKey(extShortBase, process.platform, resolveReal),
      foldFrozenCwdKey(longBase, process.platform, resolveReal),
    );

    // 2. 经生产 resolveKernelMutexPath 校验注入短路径/扩展前缀/长路径收敛至同一锁端点且异目录不同端点
    const mutexLong = resolveKernelMutexPath(longBase, undefined, undefined, resolveReal);
    assert.equal(resolveKernelMutexPath(shortBase, undefined, undefined, resolveReal), mutexLong);
    assert.equal(resolveKernelMutexPath(extShortBase, undefined, undefined, resolveReal), mutexLong);
    assert.notEqual(
      resolveKernelMutexPath(siblingBase, undefined, undefined, resolveReal),
      mutexLong,
    );
    const realTmpMutex = resolveKernelMutexPath(tmp);
    assert.equal(resolveKernelMutexPath(`${tmp}${path.sep}`), realTmpMutex);
    if (isWin) {
      assert.equal(resolveKernelMutexPath(toExtendedWinPath(tmp)), realTmpMutex);
    }

    // 3. isSamePhysicalCheckout
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutRoot: shortBase,
        sourceCheckoutKey: `dir:${foldPathKey(shortBase, process.platform)}`,
        targetCheckoutRoot: longBase,
        targetCheckoutKey: `dir:${foldPathKey(longBase, process.platform)}`,
        platform: process.platform,
        resolveReal,
      }),
      true,
    );
    assert.equal(
      isSamePhysicalCheckout({
        sourceCheckoutRoot: shortBase,
        targetCheckoutRoot: siblingBase,
        platform: process.platform,
        resolveReal,
      }),
      false,
    );

    // 4. matchDesktopProject
    const projects = [{ id: 'proj-inj', name: 'proj-inj', roots: [shortBase] }];
    assert.equal(
      matchDesktopProject(projects, { cwd: longBase, platform: process.platform, resolveReal })?.id,
      'proj-inj',
    );
    assert.equal(
      matchDesktopProject(projects, {
        cwd: path.join(longBase, 'src', 'deep'),
        platform: process.platform,
        resolveReal,
      })?.id,
      'proj-inj',
    );
    assert.equal(
      matchDesktopProject(projects, { cwd: siblingBase, platform: process.platform, resolveReal }),
      null,
    );

    // 5. 图片去重（short/long/rel 折叠一致，已交付短路径拦长路径重复候选）
    const imgShort = path.join(shortBase, 'shots', 'ui.png');
    const imgLong = path.join(longBase, 'shots', 'ui.png');
    const imgSibling = path.join(siblingBase, 'shots', 'ui.png');
    const idShort = resolveDeliveredImageIdentity(imgShort, { platform: process.platform, resolveReal });
    const idLong = resolveDeliveredImageIdentity(imgLong, { platform: process.platform, resolveReal });
    const idRel = resolveDeliveredImageIdentity('shots/ui.png', {
      workspaceDir: shortBase,
      platform: process.platform,
      resolveReal,
    });
    const idSibling = resolveDeliveredImageIdentity(imgSibling, {
      platform: process.platform,
      resolveReal,
    });
    assert.ok(idShort && idLong && idRel && idSibling);
    assert.equal(idShort.dedupKey, idLong.dedupKey);
    assert.equal(idRel.dedupKey, idLong.dedupKey);
    assert.notEqual(idSibling.dedupKey, idLong.dedupKey);

    // 6. Store 写锁冲突检测（事务内零 resolveReal I/O）+ delta 链图片去重
    rawDb
      .prepare(
        `INSERT INTO cases (id, template, project_id, project_root, title, brief, config_json, members_json, state, revision, segment, remaining_runs, return_holds_json, current_v, current_q, created_at, updated_at)
         VALUES ('case-xplat-83', 'single', 'px', ?, 'inj-83', 'b', '{"maxRuns":2}', '[]', 'running', 1, 1, 1, '{}', 0, 0, ?, ?)`,
      )
      .run(shortBase, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO workspaces (id, checkout_key, checkout_root, repo_key, kind, owner_case_id, writer_run_id, lifecycle_json, created_at, updated_at)
         VALUES ('ws-xplat-83', ?, ?, ?, 'direct', 'case-xplat-83', 'run-xplat-83', '{"gitState":"non_git"}', ?, ?)`,
      )
      .run(`dir:${foldPathKey(shortBase, process.platform)}`, shortBase, `dir:${foldPathKey(shortBase, process.platform)}`, NOW, NOW);
    rawDb
      .prepare(
        `INSERT INTO runs (id, case_id, segment, member_id, workspace_id, adapter, purpose, access, instance_id, input_json, execution_json, binding_json, status, send_state, created_at, updated_at)
         VALUES ('run-xplat-83', 'case-xplat-83', 1, 'm1', 'ws-xplat-83', 'agy-acp', 'implement', 'write', 'inst-x', '{}', '{}', ?, 'running', 'bound', ?, ?)`,
      )
      .run(JSON.stringify({ deliveredImagePaths: [imgShort] }), NOW, NOW);

    callsInsideTx = 0;
    callsOutsideTx = 0;
    const errCollide = captureContractError(() =>
      startCaseTx(db, {
        requestId: 'req-xplat-collide',
        instanceId: 'inst-x',
        projectId: 'px',
        projectRoot: longBase,
        frozenCwd: longBase,
        workspace: makeWs(longBase, `dir:${foldPathKey(longBase, process.platform)}`, 'non_git'),
        title: 'long-write',
        brief: 'collide with injected 8.3',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        canonicalIntent: canonicalIntent({ action: 'start', brief: 'collide-xplat' }),
        resolveReal,
        now: NOW,
      }),
    );
    assert.equal(errCollide.code, ERROR_CODES.BUSY);
    assert.equal(errCollide.reason, 'workspace_busy');
    assert.deepEqual(errCollide.details?.['conflictingRunIds'], ['run-xplat-83']);
    assert.equal(callsInsideTx, 0, 'BEGIN IMMEDIATE 写事务内严禁触发任何 resolveReal');
    assert.ok(callsOutsideTx > 0, '写事务外预解析必须调用 resolveReal');

    const pendingImages = resolvePendingV6WorkerImagePaths({
      store,
      workerId: 'case-xplat-83',
      memberId: 'm1',
      candidateImagePaths: [imgLong, imgSibling],
      contextMode: 'delta',
      resumedFromRunId: 'run-xplat-83',
      workspaceDir: longBase,
      platform: process.platform,
      resolveReal,
    });
    assert.deepEqual(pendingImages, [imgSibling]);

    const siblingOk = startCaseTx(db, {
      requestId: 'req-xplat-sibling',
      instanceId: 'inst-x',
      projectId: 'p-sib',
      projectRoot: siblingBase,
      frozenCwd: siblingBase,
      workspace: makeWs(siblingBase, `dir:${foldPathKey(siblingBase, process.platform)}`, 'non_git'),
      title: 'sib-write',
      brief: 'sibling must not collide',
      adapter: 'agy-acp',
      purpose: 'implement',
      access: 'write',
      canonicalIntent: canonicalIntent({ action: 'start', brief: 'sib-xplat' }),
      resolveReal,
      now: NOW,
    });
    assert.ok(siblingOk.runId);
  } finally {
    rawDb.close();
    store.close();
    await rmTempDirSafe(tmp);
  }
});
