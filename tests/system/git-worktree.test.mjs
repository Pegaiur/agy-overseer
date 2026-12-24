// tests/system/git-worktree.test.mjs — 真实 Git 工作树系统测试：
// 原树重挂、scope 裁剪冻结、跨范围重命名、[id] 字面量 pathspec、diff 有界截断、错误重试，以及 N=8 保留观察与 doctor 脱敏闭环。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createDriverRegistry } from '../../src/adapters/driver-registry.mjs';
import { prepareCaseContext, prepareSourceContext } from '../../src/adapters/source-context.mjs';
import { createWorktreeManager, resolveGitExe } from '../../src/adapters/worktrees.mjs';
import { runDoctor } from '../../src/ctl/doctor.mjs';
import { readHealth } from '../../src/ctl/sidecar-client.mjs';
import { resolveSpawnSpec } from '../../src/platform/discovery.mjs';
import { IPC_FEATURES, IPC_MAJOR, OVERSEER_VERSION, parseInput } from '../../src/shared/contract.mjs';
import { computeCheckoutKey, computeRepoKey } from '../../src/shared/workspace.mjs';
import {
  DEFAULT_WORKTREE_CAPACITY,
  buildHealthWorktreeRetention,
  computeBucketMetrics,
  createEmptyOtherCounts,
  createEmptyProtectedBy,
} from '../../src/shared/worktree-retention.mjs';
import { createCaseEngine } from '../../src/sidecar/case-engine.mjs';
import { startIpc } from '../../src/sidecar/ipc.mjs';
import { createWorkspaceEngine } from '../../src/sidecar/projects.mjs';
import { createSceneOpener } from '../../src/sidecar/scene.mjs';
import { createService } from '../../src/sidecar/service.mjs';
import { createWorktreeRetentionObserver } from '../../src/sidecar/worktree-retention.mjs';
import { makeActor, makeDispatchInput } from '../support/builders.mjs';
import { withTempDir } from '../support/env.mjs';
import { createFakeDriver } from '../support/fakes/driver.mjs';
import { makeTestProjectRegistry } from '../support/fakes/git.mjs';
import { createStoreHarness } from '../support/harness/store.mjs';

const ACTOR_ROOT = makeActor({ subject: 'app-root:conv-ret-v4', conversationId: 'conv-ret-v4', projectIds: ['proj-a', 'proj-b'] });

function requireGitExe(t) {
  try {
    const exe = resolveGitExe();
    if (exe) return exe;
  } catch {}
  t.skip('当前环境未检测到 git');
  return null;
}

function runGit(gitExe, cwd, args) {
  const spec = resolveSpawnSpec(gitExe, args);
  return execFileSync(spec.exe, spec.args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
  });
}

function initRichRepo(repoDir, gitExe) {
  fs.mkdirSync(path.join(repoDir, 'sub', 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'other'), { recursive: true });
  runGit(gitExe, repoDir, ['init']);
  runGit(gitExe, repoDir, ['config', 'user.name', 'Test User']);
  runGit(gitExe, repoDir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'in.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'rename-in.mjs'), 'export const r1 = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'other', 'out.mjs'), 'export const secret = "BASELINE";\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'other', 'rename-out.mjs'), 'export const secretRename = "OUT_SOURCE";\n', 'utf8');
  runGit(gitExe, repoDir, ['add', '.']);
  runGit(gitExe, repoDir, ['commit', '-m', 'init']);
  const baselineCommit = runGit(gitExe, repoDir, ['rev-parse', 'HEAD']).trim();
  const commonDir = path.normalize(runGit(gitExe, repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
  return { repoDir, baselineCommit, commonDir };
}

function initSimpleRepo(repoDir, gitExe) {
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(gitExe, repoDir, ['init']);
  runGit(gitExe, repoDir, ['config', 'user.email', 'test@example.com']);
  runGit(gitExe, repoDir, ['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
  runGit(gitExe, repoDir, ['add', 'a.txt']);
  runGit(gitExe, repoDir, ['commit', '-m', 'init']);
  return {
    head: runGit(gitExe, repoDir, ['rev-parse', 'HEAD']).trim(),
    commonDir: path.normalize(runGit(gitExe, repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()),
  };
}

function setupRetentionFixture(t, gitExe, prefix) {
  const storeHarness = createStoreHarness(t, { prefix, instanceId: 'inst-ret-v4', autoRecover: true });
  const repoA = path.join(storeHarness.rootDir, 'repo-a');
  const repoB = path.join(storeHarness.rootDir, 'repo-b');
  const gitA = initSimpleRepo(repoA, gitExe);
  const gitB = initSimpleRepo(repoB, gitExe);
  const wtBaseDir = path.join(storeHarness.rootDir, 'worktrees');
  fs.mkdirSync(wtBaseDir, { recursive: true });
  const projects = makeTestProjectRegistry({
    'proj-a': { projectId: 'proj-a', root: repoA },
    'proj-b': { projectId: 'proj-b', root: repoB },
  });
  const wsEngine = createWorkspaceEngine({ store: storeHarness.store, legacyRegistry: projects });
  const observer = createWorktreeRetentionObserver({ store: storeHarness.store, capacity: DEFAULT_WORKTREE_CAPACITY });
  storeHarness.registerBeforeClose(() => observer.dispose());
  return { ...storeHarness, repoA, repoB, gitA, gitB, wtBaseDir, projects, wsEngine, observer };
}

function createWorktreeCase({ store, reqId, projectId, repoRoot, wtDir, repoKey, baseCommit, instanceId = 'inst-ret-v4', closeCase = false }) {
  const created = store.startCase({
    actor: ACTOR_ROOT,
    kind: 'dispatch',
    input: parseInput('dispatch', makeDispatchInput({ requestId: reqId, projectId, isolation: 'worktree', prompt: reqId })),
    project: { projectId, root: repoRoot },
    workspace: {
      checkoutRoot: wtDir,
      checkoutKey: computeCheckoutKey(wtDir, { isGit: true }),
      repoKey,
      kind: 'worktree',
      baseCommit,
      gitState: 'git',
    },
    instanceId,
  });
  const { runId, caseId } = created.receipt;
  store.applyRunEvent({ runId, instanceId, event: { type: 'bound', binding: { worktree: wtDir, baselineCommit: baseCommit } } });
  if (closeCase) {
    store.settleRun({ runId, instanceId, status: 'completed', reason: 'completed' });
    const c = store.getCase(caseId);
    if (c && c.state !== 'closed') {
      store.controlCase({ actor: ACTOR_ROOT, input: { action: 'close', requestId: `${reqId}-close`, caseId, expectedRevision: c.revision } });
    }
  }
  return { runId, caseId };
}

function makeRetentionService(fx, openScene) {
  const driverRegistry = createDriverRegistry({
    drivers: [createFakeDriver({ id: 'codex-gpt' }), createFakeDriver({ id: 'agy-acp' }), createFakeDriver({ id: 'hermes-acp' })],
  });
  const caseEngine = createCaseEngine({ store: fx.store, driverRegistry, runsDir: fx.runsDir, instanceId: 'inst-ret-v4' });
  return createService({
    store: fx.store,
    caseEngine,
    driverRegistry,
    projects: fx.projects,
    workspaceEngine: fx.wsEngine,
    worktreeRetention: fx.observer,
    instanceId: 'inst-ret-v4',
    runsDir: fx.runsDir,
    openScene,
  });
}

function rawGet(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('attachExistingWorktree：linked/direct 原树重挂、保留脏文件、拒错误 root / 缺 cwdRel / 坏 .git 回指', async (t) => {
  const gitExe = requireGitExe(t);
  if (!gitExe) return;
  const tmpDir = withTempDir(t, 'ovsr-wt-attach-', { realpath: false });
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const { repoDir, baselineCommit } = initRichRepo(path.join(tmpDir, 'repo'), gitExe);
  const manager = createWorktreeManager({ baseTempDir, runsDir });
  const created = await manager.prepareWorktree({
    projectRoot: repoDir,
    cwd: path.join(repoDir, 'sub'),
    cwdRel: 'sub',
    runId: 'orig-1',
    scope: ['src/in.mjs'],
  });

  const dirtyTracked = path.join(created.worktreePath, 'sub', 'src', 'in.mjs');
  const dirtyUntracked = path.join(created.worktreePath, 'sub', 'src', 'keep-me.txt');
  fs.writeFileSync(dirtyTracked, 'export const a = 2;\n', 'utf8');
  fs.writeFileSync(dirtyUntracked, 'DO_NOT_CLEAN', 'utf8');

  const wtBefore = fs.readdirSync(baseTempDir).sort();
  const attached = await manager.attachExistingWorktree({
    worktreePath: created.worktreePath,
    expectedCheckoutRoot: repoDir,
    cwdRel: 'sub',
    baselineCommit,
    scope: ['src/in.mjs'],
    gitExe,
  });
  assert.deepEqual(fs.readdirSync(baseTempDir).sort(), wtBefore);
  assert.equal(attached.attached, true);
  assert.equal(attached.kind, 'worktree');
  assert.equal(attached.cwdRel, 'sub');
  assert.deepEqual(attached.scope, ['sub/src/in.mjs']);
  assert.equal(fs.readFileSync(dirtyTracked, 'utf8'), 'export const a = 2;\n');
  assert.equal(fs.readFileSync(dirtyUntracked, 'utf8'), 'DO_NOT_CLEAN');

  assert.equal((await manager.attachExistingWorktree({ worktreePath: repoDir, expectedCheckoutRoot: repoDir, cwdRel: 'sub' })).kind, 'direct');

  const otherRepo = path.join(tmpDir, 'other-repo');
  fs.mkdirSync(otherRepo, { recursive: true });
  runGit(gitExe, otherRepo, ['init']);
  await assert.rejects(manager.attachExistingWorktree({ worktreePath: created.worktreePath, expectedCheckoutRoot: otherRepo }), /反向链接|commondir/);
  await assert.rejects(manager.attachExistingWorktree({ worktreePath: repoDir, expectedCheckoutRoot: otherRepo }), /不一致/);
  await assert.rejects(manager.attachExistingWorktree({ worktreePath: created.worktreePath, expectedCheckoutRoot: repoDir, cwdRel: 'missing-sub' }), /缺少目标子目录/);

  const brokenWt = path.join(tmpDir, 'broken-wt');
  fs.mkdirSync(brokenWt, { recursive: true });
  fs.writeFileSync(path.join(brokenWt, '.git'), 'gitdir: C:\\nonexistent\\admin\n', 'utf8');
  await assert.rejects(manager.attachExistingWorktree({ worktreePath: brokenWt }), /反向链接|commondir/);
});

test('scope 裁剪冻结、空 inScope 不回退全量 diff 与跨范围重命名 scopeGaps（真实 Git）', async (t) => {
  const gitExe = requireGitExe(t);
  if (!gitExe) return;
  const tmpDir = withTempDir(t, 'ovsr-wt-scope-', { realpath: false });
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  const { repoDir, baselineCommit } = initRichRepo(path.join(tmpDir, 'repo'), gitExe);
  const manager = createWorktreeManager({ baseTempDir, runsDir });

  fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'in.mjs'), 'export const a = 999;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'new-in.mjs'), 'export const addedIn = true;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'other', 'out.mjs'), 'export const secret = "OUT_OF_SCOPE_PATCH_SECRET";\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'other', 'new-out.mjs'), 'OUT_OF_SCOPE_ADDED_SECRET\n', 'utf8');

  const changes = await manager.inspectChanges({ worktreePath: repoDir, baselineCommit, cwdRel: 'sub', scope: ['src'] });
  assert.deepEqual(changes.changed, ['sub/src/in.mjs']);
  assert.deepEqual(changes.added, ['sub/src/new-in.mjs']);
  assert.deepEqual(changes.outOfScope, ['other/new-out.mjs', 'other/out.mjs']);
  assert.ok(changes.rawDiff.includes('export const a = 999;'));
  assert.equal(changes.rawDiff.includes('OUT_OF_SCOPE_PATCH_SECRET'), false);

  const frozen = await manager.freezeArtifacts({
    runId: 'run-scope-1',
    runsDir,
    worktreePath: repoDir,
    changes,
    reportText: 'AUTHOR_PRIVATE_REPORT_DO_NOT_LEAK_IN_DELIVERY',
  });
  const diffText = fs.readFileSync(frozen.diffPath, 'utf8');
  assert.ok(diffText.includes('export const a = 999;'));
  assert.equal(diffText.includes('OUT_OF_SCOPE_PATCH_SECRET'), false);
  assert.equal(fs.existsSync(path.join(frozen.artifactDir, 'added', 'sub', 'src', 'new-in.mjs')), true);
  assert.equal(fs.existsSync(path.join(frozen.artifactDir, 'added', 'other', 'new-out.mjs')), false);

  const scRes = await prepareSourceContext({
    runsDir,
    project: { projectId: 'p1', root: repoDir },
    input: { sourceRunId: 'run-scope-1', sourceMode: 'changes' },
    sourceRun: {
      runId: 'run-scope-1',
      projectRoot: repoDir,
      isolation: 'worktree',
      status: 'completed',
      reason: 'completed',
      result: { filesPath: frozen.filesPath, diffPath: frozen.diffPath, reportPath: frozen.reportPath },
    },
  });
  assert.equal(scRes.ok, true);
  assert.equal(scRes.sections.join('\n').includes('OUT_OF_SCOPE_PATCH_SECRET'), false);
  assert.equal(scRes.sections.join('\n').includes('AUTHOR_PRIVATE_REPORT_DO_NOT_LEAK_IN_DELIVERY'), false);

  const caseCtx = prepareCaseContext({
    caseRecord: { caseId: 'c-scope-1', template: 'review_loop', segment: 1 },
    delivery: { postId: 5, runId: 'run-scope-1', filesPath: frozen.filesPath, diffPath: frozen.diffPath },
    replies: [{ id: 6, fromMember: 'r1', payload: { text: '公开审阅意见 1' } }],
    runsDir,
  });
  const caseText = caseCtx.sections.join('\n');
  assert.ok(caseText.includes('export const a = 999;'));
  assert.ok(caseText.includes('export const addedIn = true;'));
  assert.ok(caseText.includes('other/out.mjs'));
  assert.equal(caseText.includes('OUT_OF_SCOPE_PATCH_SECRET'), false);
  assert.equal(caseText.includes('OUT_OF_SCOPE_ADDED_SECRET'), false);
  assert.equal(caseText.includes('AUTHOR_PRIVATE_REPORT_DO_NOT_LEAK_IN_DELIVERY'), false);

  runGit(gitExe, repoDir, ['checkout', '--', 'sub/src/in.mjs']);
  const emptyInScope = await manager.inspectChanges({ worktreePath: repoDir, baselineCommit, cwdRel: 'sub', scope: ['src'] });
  assert.deepEqual(emptyInScope.changed, []);
  assert.deepEqual(emptyInScope.added, ['sub/src/new-in.mjs']);
  assert.equal(emptyInScope.rawDiff, '');
  assert.ok(emptyInScope.outOfScope.includes('other/out.mjs'));

  runGit(gitExe, repoDir, ['mv', 'other/rename-out.mjs', 'sub/src/moved-in.mjs']);
  runGit(gitExe, repoDir, ['mv', 'sub/src/rename-in.mjs', 'other/moved-out.mjs']);
  const renameChanges = await manager.inspectChanges({ worktreePath: repoDir, baselineCommit, cwdRel: 'sub', scope: ['src'] });
  assert.ok(renameChanges.scopeGaps.length >= 2);
  assert.equal(renameChanges.rawDiff.includes('OUT_SOURCE'), false);
  assert.ok(renameChanges.outOfScope.includes('other/rename-out.mjs'));
  assert.ok(renameChanges.outOfScope.includes('other/moved-out.mjs'));
  assert.equal(renameChanges.added.includes('other/moved-out.mjs'), false);
  assert.ok(renameChanges.added.includes('sub/src/moved-in.mjs'));
});

test('[id] 字面量 pathspec、含空格路径、UTF-8 有界 diff 截断与超长 stderr 重试（真实 Git）', async (t) => {
  const gitExe = requireGitExe(t);
  if (!gitExe) return;
  const tmpDir = withTempDir(t, 'ovsr-wt-git-edge-', { realpath: false });
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  // 1) [id] 字面量 pathspec 与 inspectRepoCommonDir
  const repoGlob = path.join(tmpDir, 'git-repo');
  fs.mkdirSync(path.join(repoGlob, 'sub', 'app', '[id]'), { recursive: true });
  fs.mkdirSync(path.join(repoGlob, 'sub', 'app', 'i'), { recursive: true });
  fs.mkdirSync(path.join(repoGlob, 'sub', 'src'), { recursive: true });
  runGit(gitExe, repoGlob, ['init']);
  runGit(gitExe, repoGlob, ['config', 'user.name', 'Test User']);
  runGit(gitExe, repoGlob, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repoGlob, 'sub', 'app', '[id]', 'page.mjs'), 'export const id = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoGlob, 'sub', 'app', 'i', 'page.mjs'), 'export const globBait = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoGlob, 'sub', 'src', 'with space.mjs'), 'export const sp = 1;\n', 'utf8');
  runGit(gitExe, repoGlob, ['add', '.']);
  runGit(gitExe, repoGlob, ['commit', '-m', 'init']);
  const baseGlob = runGit(gitExe, repoGlob, ['rev-parse', 'HEAD']).trim();

  fs.writeFileSync(path.join(repoGlob, 'sub', 'app', '[id]', 'page.mjs'), 'export const id = 2;\n', 'utf8');
  fs.writeFileSync(path.join(repoGlob, 'sub', 'app', 'i', 'page.mjs'), 'export const globBait = "SHOULD_NOT_MATCH_GLOB";\n', 'utf8');
  fs.writeFileSync(path.join(repoGlob, 'sub', 'src', 'with space.mjs'), 'export const sp = 2;\n', 'utf8');

  const manager = createWorktreeManager({ baseTempDir, runsDir });
  const commonInfo = await manager.inspectRepoCommonDir(repoGlob, { gitExe });
  assert.equal(commonInfo.ok, true);
  assert.equal(commonInfo.isRepoRoot, true);

  const globChanges = await manager.inspectChanges({
    worktreePath: repoGlob,
    baselineCommit: baseGlob,
    cwdRel: './sub',
    scope: ['app/[id]/page.mjs', 'src/with space.mjs'],
  });
  assert.deepEqual(globChanges.changed, ['sub/app/[id]/page.mjs', 'sub/src/with space.mjs']);
  assert.deepEqual(globChanges.outOfScope, ['sub/app/i/page.mjs']);
  assert.ok(globChanges.rawDiff.includes('export const id = 2;'));
  assert.ok(globChanges.rawDiff.includes('export const sp = 2;'));
  assert.equal(globChanges.rawDiff.includes('SHOULD_NOT_MATCH_GLOB'), false);

  // 2) 真实 Git UTF-8 有界 diff 截断
  const { repoDir: repoCap, baselineCommit: baseCap } = initRichRepo(path.join(tmpDir, 'repo-cap'), gitExe);
  fs.writeFileSync(path.join(repoCap, 'sub', 'src', 'in.mjs'), `// ${'汉字测试内容'.repeat(2000)}\n`, 'utf8');
  const capMgr = createWorktreeManager({ baseTempDir, runsDir, maxDiffBytes: 257 });
  const capChanges = await capMgr.inspectChanges({ worktreePath: repoCap, baselineCommit: baseCap });
  assert.equal(capChanges.diffTruncated, true);
  assert.equal(capChanges.diffMaxBytes, 257);
  assert.ok(Buffer.byteLength(capChanges.rawDiff, 'utf8') <= 257);
  assert.equal(capChanges.rawDiff.includes('\uFFFD'), false);
  assert.ok(capChanges.rawDiff.startsWith('diff --git '));

  // 3) 超长 stderr 中段 already exists 重试、尾部关键字保留与已拒绝退回直写前置
  const addCalls = [];
  const retryMgr = createWorktreeManager({
    baseTempDir,
    runsDir,
    execGit: async (args, cwd) => {
      if (args[0] === 'worktree' && args[1] === 'add') {
        addCalls.push(args[3]);
        if (addCalls.length === 1) {
          return { exitCode: 128, stdout: '', stderr: `${'x'.repeat(220)} already exists ${'y'.repeat(220)} tail-reason-EPERM` };
        }
        return { exitCode: 128, stdout: '', stderr: `fatal: ${'p'.repeat(300)} final-cause-ENOENT` };
      }
      return { exitCode: 0, stdout: runGit(gitExe, cwd, args), stderr: '' };
    },
  });
  await assert.rejects(
    () => retryMgr.prepareWorktree({ projectRoot: repoCap, runId: 'retry-long-err' }),
    (err) => {
      assert.equal(addCalls.length, 2);
      assert.ok(err.message.endsWith('final-cause-ENOENT'));
      return true;
    },
  );
  const missingSub = path.join(repoCap, 'untracked-long-' + 'seg'.repeat(25));
  fs.mkdirSync(missingSub, { recursive: true });
  await assert.rejects(
    () => retryMgr.prepareWorktree({
      projectRoot: repoCap,
      cwd: missingSub,
      runId: 'missing-sub-long',
      plannedWorktreePath: path.join(baseTempDir, 'wt-planned-' + 'p'.repeat(120)),
    }),
    (err) => err.message.startsWith('[worktrees] 已拒绝退回直写：'),
  );
});

test('retention 真实 Git + SQLite：创建绑定零写入扫描、revalidateRun、N=8 容量透传与 drain 零 BUSY', async (t) => {
  const gitExe = requireGitExe(t);
  if (!gitExe) return;
  const fx = setupRetentionFixture(t, gitExe, 'ovsr-ret-git-');
  const wtMgr = createWorktreeManager({ baseTempDir: fx.wtBaseDir });
  const prepared = await wtMgr.prepareWorktree({
    projectRoot: fx.repoA,
    cwd: fx.repoA,
    cwdRel: '',
    plannedBaselineCommit: fx.gitA.head,
    runId: 'run-wt-v4-1',
  });
  const { runId } = createWorktreeCase({
    store: fx.store,
    reqId: 'req-wt-1',
    projectId: 'proj-a',
    repoRoot: fx.repoA,
    wtDir: prepared.worktreePath,
    repoKey: computeRepoKey(fx.gitA.commonDir),
    baseCommit: prepared.baseline.commitRef,
  });
  fx.store.settleRun({ runId, instanceId: 'inst-ret-v4', status: 'completed', reason: 'completed' });

  const dbBefore = fs.statSync(fx.dbPath).mtimeMs;
  const health = await fx.observer.runScan();
  assert.deepEqual([health.coverage, health.buckets, health.present, health.cohort, health.protected, health.fullBuckets], ['complete', 1, 1, 0, 1, 0]);
  assert.equal(fx.observer.observeWorktree({ runId: null, workspaceId: fx.store.getRun(runId).workspaceId }).worktreeState, 'available');
  assert.equal(fs.statSync(fx.dbPath).mtimeMs, dbBefore, '观察器扫描不得写入 SQLite');

  fs.rmSync(prepared.worktreePath, { recursive: true, force: true });
  const reval = await fx.observer.revalidateRun(runId);
  assert.equal(reval.applies, true);
  assert.equal(reval.worktreeState, 'missing');
  const healthAfter = await fx.observer.runScan();
  assert.equal(healthAfter.present, 0);
  assert.equal(healthAfter.other.missingOnly, 1);

  // N=8 满桶 + B 仓 1 个 + drain 零 BUSY
  const fx2 = setupRetentionFixture(t, gitExe, 'ovsr-ret-cap-');
  const service = makeRetentionService(fx2, createSceneOpener({ launchUri: async () => true, launchFolder: async () => true }));
  fx2.registerBeforeClose(async () => { await service.disposeAll({ timeoutMs: 1_000 }); });
  const liveIds = [];
  for (let i = 0; i < 8; i += 1) {
    const wtDir = path.join(fx2.wtBaseDir, `wt-a-${i}`);
    fs.mkdirSync(wtDir, { recursive: true });
    const created = createWorktreeCase({
      store: fx2.store,
      reqId: `req-cap-a-${i}`,
      projectId: 'proj-a',
      repoRoot: fx2.repoA,
      wtDir,
      repoKey: computeRepoKey(fx2.gitA.commonDir),
      baseCommit: fx2.gitA.head,
      closeCase: i < 7,
    });
    if (i === 7) liveIds.push(created);
  }
  const wtB = path.join(fx2.wtBaseDir, 'wt-b-0');
  fs.mkdirSync(wtB, { recursive: true });
  createWorktreeCase({
    store: fx2.store,
    reqId: 'req-cap-b-0',
    projectId: 'proj-b',
    repoRoot: fx2.repoB,
    wtDir: wtB,
    repoKey: computeRepoKey(fx2.gitB.commonDir),
    baseCommit: fx2.gitB.head,
    closeCase: true,
  });

  const h2 = await fx2.observer.runScan();
  assert.deepEqual([h2.coverage, h2.buckets, h2.fullBuckets, h2.present, h2.cohort, h2.protected, h2.protectedBy.active], ['complete', 2, 1, 9, 8, 1, 1]);
  const projRes = await service.call({ actor: ACTOR_ROOT, op: 'query', input: { view: 'projects', includeActivity: true } });
  assert.equal(projRes.ok, true);
  assert.ok(Array.isArray(projRes.data.workspaces));
  assert.deepEqual(projRes.data.projects.find((p) => p.projectId === 'proj-a').worktreeBuffer, { state: 'full', capacity: 8, present: 8 });
  assert.deepEqual(projRes.data.projects.find((p) => p.projectId === 'proj-b').worktreeBuffer, { state: 'room', capacity: 8, present: 1 });

  for (const live of liveIds) {
    fx2.store.settleRun({ runId: live.runId, instanceId: 'inst-ret-v4', status: 'completed', reason: 'completed' });
  }
  assert.equal((await service.drain({ ifInstanceId: 'inst-ret-v4' })).draining, true);
});

test('open_scene 现场重验、/v1/health → doctor 脱敏闭环与 handle_lost 保留占位', async (t) => {
  const gitExe = requireGitExe(t);
  if (!gitExe) return;
  const fx = setupRetentionFixture(t, gitExe, 'ovsr-ret-scene-');
  const launchedFolders = [];
  let launchOk = true;
  const service = makeRetentionService(fx, createSceneOpener({
    launchUri: async () => true,
    launchFolder: async (folder) => { launchedFolders.push(folder); return launchOk; },
  }));
  fx.registerBeforeClose(async () => { await service.disposeAll({ timeoutMs: 1_000 }); });

  const wtDir = path.join(fx.wtBaseDir, 'wt-scene-1');
  fs.mkdirSync(wtDir, { recursive: true });
  const { runId } = createWorktreeCase({
    store: fx.store,
    reqId: 'req-scene-1',
    projectId: 'proj-a',
    repoRoot: fx.repoA,
    wtDir,
    repoKey: computeRepoKey(fx.gitA.commonDir),
    baseCommit: fx.gitA.head,
  });
  fx.store.settleRun({ runId, instanceId: 'inst-ret-v4', status: 'completed', reason: 'completed' });
  await fx.observer.runScan();

  assert.equal((await service.call({ actor: ACTOR_ROOT, op: 'open_scene', input: { runId } })).data.scene.opened, true);
  assert.equal(launchedFolders.length, 1);

  launchOk = false;
  const openFail = await service.call({ actor: ACTOR_ROOT, op: 'open_scene', input: { runId } });
  assert.equal(openFail.data.scene.opened, false);
  assert.equal(typeof openFail.data.scene.copyId, 'string');
  assert.equal(typeof openFail.data.scene.fallback, 'string');

  fs.rmSync(wtDir, { recursive: true, force: true });
  const openMissing = await service.call({ actor: ACTOR_ROOT, op: 'open_scene', input: { runId } });
  assert.equal(openMissing.data.scene.opened, false);
  assert.equal(launchedFolders.length, 2, '缺失 worktree 不得回退打开主仓库');

  // recover 后仍保留 writer_run_id / owner_case_id
  const wtLost = path.join(fx.wtBaseDir, 'wt-lost-1');
  fs.mkdirSync(wtLost, { recursive: true });
  const lost = createWorktreeCase({
    store: fx.store,
    reqId: 'req-lost-1',
    projectId: 'proj-a',
    repoRoot: fx.repoA,
    wtDir: wtLost,
    repoKey: computeRepoKey(fx.gitA.commonDir),
    baseCommit: fx.gitA.head,
  });
  fx.recover({ instanceId: 'inst-ret-v4-after-crash' });
  assert.equal(fx.store.getRun(lost.runId).status, 'unknown');
  assert.equal(fx.store.getRun(lost.runId).reason, 'handle_lost');
  const lostRow = fx.store.listWorkspacesForRetention({ limit: 10 }).items.find((it) => it.writerRunId === lost.runId);
  assert.equal(lostRow.ownerCaseId, lost.caseId);
  assert.equal(lostRow.writerRunStatus, 'unknown');

  // /v1/health → readHealth → runDoctor 脱敏闭环
  const tmpHome = withTempDir(t, 'ovsr-ret-doc-');
  const dataDir = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer');
  fs.mkdirSync(dataDir, { recursive: true });
  const sampleComplete = buildHealthWorktreeRetention({
    coverage: 'complete',
    capacity: 8,
    buckets: [computeBucketMetrics({ cohort: 2, protectedBy: createEmptyProtectedBy() })],
    other: createEmptyOtherCounts(),
  });
  const ipc = await startIpc({
    dataDir,
    instanceId: 'inst-doc-v4',
    service: { getWorktreeRetentionHealth: () => sampleComplete, call: async () => ({ ok: true, data: {} }), drain: async () => ({ draining: true }) },
  });
  t.after(async () => { await ipc.close(); });

  const desc = JSON.parse(fs.readFileSync(ipc.descriptorPath, 'utf8'));
  assert.equal(desc.ipcMajor, IPC_MAJOR);
  assert.equal((await rawGet(ipc.port, '/v1/health', { 'X-Overseer-Instance-Id': 'inst-doc-v4' })).status, 200);
  assert.equal((await rawGet(ipc.port, '/v1/health', { 'X-Overseer-Instance-Id': 'wrong' })).status, 409);

  const hOk = await readHealth(desc);
  assert.equal(hOk.ok, true);
  assert.equal(hOk.health.worktreeRetentionStatus, 'valid');
  assert.equal(JSON.stringify(hOk.health).includes(tmpHome), false);

  const baseHealth = {
    ok: true, ipcMajor: IPC_MAJOR, features: [...IPC_FEATURES], version: OVERSEER_VERSION,
    instanceId: 'inst-doc-v4', port: desc.port, ready: true, draining: false,
    activeRuns: 0, activeCases: 0, waitingCases: 0, workersStatus: 'ok', workersRevision: 0, workerWarnings: [],
  };
  const docWith = (body) => runDoctor({
    userHome: tmpHome,
    executorCheck: () => true,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body }),
  });

  const docOk = await docWith({ ...baseHealth, worktreeRetention: sampleComplete });
  assert.equal(docOk.checks.find((c) => c.id === 'worktree_retention').status, 'ok');
  assert.ok(docOk.checks.find((c) => c.id === 'worktree_retention').note.includes('仅盘点，不自动清理'));
  assert.equal((await docWith(baseHealth)).checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_UNSUPPORTED');
  assert.equal((await docWith({ ...baseHealth, worktreeRetention: buildHealthWorktreeRetention({ coverage: 'not_scanned' }) })).checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_NOT_SCANNED');
  const fullExact = buildHealthWorktreeRetention({ coverage: 'complete', capacity: 8, buckets: [computeBucketMetrics({ cohort: 0, protectedBy: { ...createEmptyProtectedBy(), active: 8 } })], other: createEmptyOtherCounts() });
  assert.equal((await docWith({ ...baseHealth, worktreeRetention: fullExact })).checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_FULL');
  assert.equal((await docWith({ ...baseHealth, worktreeRetention: { ...sampleComplete, fullBuckets: 0, overflowBuckets: 1 } })).checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_INVALID');
  assert.equal((await docWith({ ...baseHealth, worktreeRetention: buildHealthWorktreeRetention({ coverage: 'unavailable', reason: 'git_unavailable' }) })).checks.find((c) => c.id === 'worktree_retention').code, 'RETENTION_GIT_UNAVAILABLE');
});
