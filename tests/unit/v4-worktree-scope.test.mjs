// v4 Batch 2 单元测试：Workspace 原树重挂、子目录 scope 裁剪冻结、跨范围重命名缺口、空范围不回退全量 diff、成员持久会话目录与 prepareCaseContext。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorktreeManager, resolveGitExe } from '../../src/adapters/worktrees.mjs';
import {
  filterUnifiedDiffByScope,
  normalizeGitStatusRelPath,
} from '../../src/adapters/worktree-diff-parse.mjs';
import { prepareCaseContext, prepareSourceContext } from '../../src/adapters/source-context.mjs';

function hasGit() {
  try {
    const exe = resolveGitExe();
    return Boolean(exe);
  } catch {
    return false;
  }
}

function runGitSync(gitExe, cwd, args) {
  return execFileSync(gitExe, args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
  });
}

function initTempGitRepo(tmpDir, gitExe) {
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(path.join(repoDir, 'sub', 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'other'), { recursive: true });
  runGitSync(gitExe, repoDir, ['init']);
  runGitSync(gitExe, repoDir, ['config', 'user.name', 'Test User']);
  runGitSync(gitExe, repoDir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'in.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'rename-in.mjs'), 'export const r1 = 1;\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'other', 'out.mjs'), 'export const secret = "BASELINE";\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'other', 'rename-out.mjs'), 'export const secretRename = "OUT_SOURCE";\n', 'utf8');
  runGitSync(gitExe, repoDir, ['add', '.']);
  runGitSync(gitExe, repoDir, ['commit', '-m', 'init']);
  const baselineCommit = runGitSync(gitExe, repoDir, ['rev-parse', 'HEAD']).trim();
  return { repoDir, baselineCommit };
}

test('1. attachExistingWorktree：核验既有 linked worktree 与主检出、保留未提交改动、拒错误 root / 缺 cwdRel / 坏 .git 回指', async (t) => {
  if (!hasGit()) {
    t.skip('当前环境未检测到 git');
    return;
  }
  const gitExe = resolveGitExe();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v4-attach-'));
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    const { repoDir, baselineCommit } = initTempGitRepo(tmpDir, gitExe);
    const manager = createWorktreeManager({ baseTempDir, runsDir });

    const created = await manager.prepareWorktree({
      projectRoot: repoDir,
      cwd: path.join(repoDir, 'sub'),
      cwdRel: 'sub',
      runId: 'orig-1',
      scope: ['src/in.mjs'],
    });

    // 在原树写入未提交改动与未跟踪文件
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
    const wtAfter = fs.readdirSync(baseTempDir).sort();

    assert.equal(attached.attached, true);
    assert.equal(attached.kind, 'worktree');
    assert.equal(attached.cwdRel, 'sub');
    assert.deepEqual(attached.scope, ['sub/src/in.mjs']);
    assert.deepEqual(wtAfter, wtBefore, 'attachExistingWorktree 严禁创建新工作树');
    assert.equal(fs.readFileSync(dirtyTracked, 'utf8'), 'export const a = 2;\n', '严禁重置未提交改动');
    assert.equal(fs.readFileSync(dirtyUntracked, 'utf8'), 'DO_NOT_CLEAN', '严禁清理未跟踪文件');

    // 主检出重挂
    const mainAttached = await manager.attachExistingWorktree({
      worktreePath: repoDir,
      expectedCheckoutRoot: repoDir,
      cwdRel: 'sub',
    });
    assert.equal(mainAttached.kind, 'direct');

    // 错误 expectedCheckoutRoot 拒绝
    const otherRepo = path.join(tmpDir, 'other-repo');
    fs.mkdirSync(otherRepo, { recursive: true });
    runGitSync(gitExe, otherRepo, ['init']);
    await assert.rejects(
      manager.attachExistingWorktree({ worktreePath: created.worktreePath, expectedCheckoutRoot: otherRepo }),
      /反向链接|commondir/,
    );
    await assert.rejects(
      manager.attachExistingWorktree({ worktreePath: repoDir, expectedCheckoutRoot: otherRepo }),
      /不一致/,
    );

    // 缺失 cwdRel 子目录拒绝
    await assert.rejects(
      manager.attachExistingWorktree({ worktreePath: created.worktreePath, expectedCheckoutRoot: repoDir, cwdRel: 'missing-sub' }),
      /缺少目标子目录/,
    );

    // 损坏 .git 指针拒绝
    const brokenWt = path.join(tmpDir, 'broken-wt');
    fs.mkdirSync(brokenWt, { recursive: true });
    fs.writeFileSync(path.join(brokenWt, '.git'), 'gitdir: C:\\nonexistent\\admin\n', 'utf8');
    await assert.rejects(
      manager.attachExistingWorktree({ worktreePath: brokenWt }),
      /反向链接|commondir/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. scope 裁剪冻结（真实 Git 仓库）：子目录 cwdRel 坐标、仅冻结 inScope added、空 inScope 不回退全量 diff、跨范围重命名标缺口且不夹带越界内容', async (t) => {
  if (!hasGit()) {
    t.skip('当前环境未检测到 git');
    return;
  }
  const gitExe = resolveGitExe();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v4-scope-'));
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    const { repoDir, baselineCommit } = initTempGitRepo(tmpDir, gitExe);
    const manager = createWorktreeManager({ baseTempDir, runsDir });

    // 2a) inScope 有改动 + outOfScope 有追踪改动与未跟踪文件
    fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'in.mjs'), 'export const a = 999;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'new-in.mjs'), 'export const addedIn = true;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'other', 'out.mjs'), 'export const secret = "OUT_OF_SCOPE_PATCH_SECRET";\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'other', 'new-out.mjs'), 'OUT_OF_SCOPE_ADDED_SECRET\n', 'utf8');

    const changes = await manager.inspectChanges({
      worktreePath: repoDir,
      baselineCommit,
      cwdRel: 'sub',
      scope: ['src'],
    });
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

    const manifest = JSON.parse(fs.readFileSync(frozen.filesPath, 'utf8'));
    assert.deepEqual(manifest.added, ['sub/src/new-in.mjs']);
    assert.equal(manifest.addedFiles.length, 1);
    assert.deepEqual(manifest.outOfScope, ['other/new-out.mjs', 'other/out.mjs']);

    // 验证 prepareSourceContext(sourceMode='changes') 与 prepareCaseContext 均可读取裁剪后的 files.json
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
    assert.ok(caseText.includes('other/out.mjs'), 'prepareCaseContext 应披露 outOfScope 路径清单');
    assert.equal(caseText.includes('OUT_OF_SCOPE_PATCH_SECRET'), false, '绝不泄露越界文件内容');
    assert.equal(caseText.includes('OUT_OF_SCOPE_ADDED_SECRET'), false, '绝不泄露越界新增文件内容');
    assert.equal(caseText.includes('AUTHOR_PRIVATE_REPORT_DO_NOT_LEAK_IN_DELIVERY'), false);

    // 2b) inScope 仅无追踪改动（或完全无追踪改动），而 outOfScope 有追踪改动 -> 空补丁，绝不回退全量 diff
    runGitSync(gitExe, repoDir, ['checkout', '--', 'sub/src/in.mjs']);
    const emptyInScopeChanges = await manager.inspectChanges({
      worktreePath: repoDir,
      baselineCommit,
      cwdRel: 'sub',
      scope: ['src'],
    });
    assert.deepEqual(emptyInScopeChanges.changed, []);
    assert.deepEqual(emptyInScopeChanges.added, ['sub/src/new-in.mjs']);
    assert.equal(emptyInScopeChanges.rawDiff, '', 'inScope 无追踪改动时必须返回空补丁，绝不回退全量 diff');
    assert.ok(emptyInScopeChanges.outOfScope.includes('other/out.mjs'));

    // 2c) 跨范围重命名：other/rename-out.mjs (out) -> sub/src/moved-in.mjs (in)，以及 sub/src/rename-in.mjs (in) -> other/moved-out.mjs (out)
    runGitSync(gitExe, repoDir, ['mv', 'other/rename-out.mjs', 'sub/src/moved-in.mjs']);
    runGitSync(gitExe, repoDir, ['mv', 'sub/src/rename-in.mjs', 'other/moved-out.mjs']);
    const renameChanges = await manager.inspectChanges({
      worktreePath: repoDir,
      baselineCommit,
      cwdRel: 'sub',
      scope: ['src'],
    });
    assert.ok(renameChanges.scopeGaps.length >= 2, '跨范围重命名必须记录 scopeGaps');
    assert.equal(renameChanges.rawDiff.includes('OUT_SOURCE'), false, '跨范围重命名补丁不得夹带越界源文件内容');
    assert.ok(renameChanges.outOfScope.includes('other/rename-out.mjs'));
    assert.ok(renameChanges.outOfScope.includes('other/moved-out.mjs'));
    assert.equal(renameChanges.added.includes('other/moved-out.mjs'), false);
    assert.ok(renameChanges.added.includes('sub/src/moved-in.mjs'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. mock 跨范围重命名补丁裁剪、direct freezeArtifacts 显式 scope 过滤与中文 C-quote 路径匹配', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v4-mock-scope-'));
  const runsDir = path.join(tmpDir, 'runs');
  const wtDir = path.join(tmpDir, 'wt');
  fs.mkdirSync(path.join(wtDir, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(wtDir, 'other'), { recursive: true });
  fs.writeFileSync(path.join(wtDir, 'sub', 'ok.txt'), 'IN_SCOPE_NEW', 'utf8');
  fs.writeFileSync(path.join(wtDir, 'other', 'bad.txt'), 'OUT_SCOPE_NEW_SECRET', 'utf8');

  try {
    const manager = createWorktreeManager({ baseTempDir: tmpDir, runsDir });
    const mixedDiff = [
      'diff --git a/sub/ok.mjs b/sub/ok.mjs',
      '--- a/sub/ok.mjs',
      '+++ b/sub/ok.mjs',
      '@@ -1 +1 @@',
      '-old',
      '+new-in-scope',
      'diff --git a/other/src.mjs b/sub/dest.mjs',
      'similarity index 80%',
      'rename from other/src.mjs',
      'rename to sub/dest.mjs',
      '--- a/other/src.mjs',
      '+++ b/sub/dest.mjs',
      '@@ -1 +1 @@',
      '-SECRET_FROM_OUT',
      '+DEST_LINE',
      'diff --git "a/sub/\\344\\270\\255\\346\\226\\207.mjs" "b/sub/\\344\\270\\255\\346\\226\\207.mjs"',
      '--- "a/sub/\\344\\270\\255\\346\\226\\207.mjs"',
      '+++ "b/sub/\\344\\270\\255\\346\\226\\207.mjs"',
      '@@ -1 +1 @@',
      '-a',
      '+b-cn',
    ].join('\n') + '\n';

    const frozen = await manager.freezeArtifacts({
      runId: 'run-mock-scope',
      runsDir,
      worktreePath: wtDir,
      scope: ['ok.mjs', 'ok.txt', '中文.mjs', 'dest.mjs'],
      cwdRel: 'sub',
      changes: {
        changed: ['sub/ok.mjs', 'sub/中文.mjs', 'other/ignored.mjs'],
        added: ['sub/ok.txt', 'other/bad.txt'],
        deleted: [],
        outOfScope: [],
        rawDiff: mixedDiff,
      },
    });

    const outDiff = fs.readFileSync(frozen.diffPath, 'utf8');
    assert.ok(outDiff.includes('+new-in-scope'));
    assert.ok(outDiff.includes('+b-cn'), 'C-quote 中文路径应精准保留');
    assert.equal(outDiff.includes('SECRET_FROM_OUT'), false, '跨范围 rename 段必须整段丢弃');
    assert.equal(fs.existsSync(path.join(frozen.artifactDir, 'added', 'sub', 'ok.txt')), true);
    assert.equal(fs.existsSync(path.join(frozen.artifactDir, 'added', 'other', 'bad.txt')), false);

    const manifest = JSON.parse(fs.readFileSync(frozen.filesPath, 'utf8'));
    assert.deepEqual(manifest.added, ['sub/ok.txt']);
    assert.deepEqual(manifest.outOfScope, ['other/bad.txt', 'other/ignored.mjs']);
    assert.equal(manifest.scopeGaps.length, 1);
    assert.equal(manifest.scopeGaps[0].kind, 'cross_scope_rename');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. ensureMemberSessionDir / cleanupMemberSessionDir：按 caseId+memberId 隔离、requireExisting 缺失拒建、归属校验防误删', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v4-memdir-'));
  try {
    const manager = createWorktreeManager({ baseTempDir: tmpDir });
    const dirA = manager.ensureMemberSessionDir('case-42', 'm1');
    const dirB = manager.ensureMemberSessionDir('case-42', 'm2');
    assert.notEqual(dirA.toLowerCase(), dirB.toLowerCase());
    assert.equal(fs.existsSync(dirA), true);
    fs.writeFileSync(path.join(dirA, 'state.json'), '{}', 'utf8');

    // requireExisting 正常复用既有目录
    assert.equal(manager.ensureMemberSessionDir('case-42', 'm1', { requireExisting: true, expectedPath: dirA }), dirA);

    // 归属不匹配拒绝
    assert.throws(
      () => manager.ensureMemberSessionDir('case-42', 'm1', { requireExisting: true, expectedPath: dirB }),
      (err) => err.code === 'resume_failed',
    );
    assert.throws(
      () => manager.cleanupMemberSessionDir('case-42', 'm1', dirB),
      /归属不匹配/,
    );

    // 清理后 requireExisting 必须抛 resume_failed 且不得静默重建
    manager.cleanupMemberSessionDir('case-42', 'm1', dirA);
    assert.equal(fs.existsSync(dirA), false);
    assert.throws(
      () => manager.ensureMemberSessionDir('case-42', 'm1', { requireExisting: true }),
      (err) => err.code === 'resume_failed',
    );
    assert.equal(fs.existsSync(dirA), false);

    // 若 m1 目录被 Junction 重定向到 m2，复用与两类清理均须拒绝且绝不误删 m2
    fs.writeFileSync(path.join(dirB, 'state-b.json'), '{"member":"m2"}', 'utf8');
    let junctionCreated = false;
    try {
      fs.symlinkSync(dirB, dirA, 'junction');
      junctionCreated = true;
    } catch (err) {
      if (err?.code !== 'EPERM') throw err;
    }
    if (junctionCreated) {
      assert.throws(
        () => manager.ensureMemberSessionDir('case-42', 'm1', { requireExisting: true, expectedPath: dirA }),
        (err) => err.code === 'resume_failed' && /真实目录与预期子目录不一致/.test(err.message),
      );
      assert.throws(
        () => manager.cleanupMemberSessionDir('case-42', 'm1', dirA),
        /真实目录与预期子目录不一致/,
      );
      assert.throws(
        () => manager.cleanupIsolatedGeminiDir(dirA),
        /真实目录与预期子目录不一致/,
      );
      assert.equal(fs.existsSync(path.join(dirB, 'state-b.json')), true, '不得跨成员误删 m2 目录');
      fs.unlinkSync(dirA);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. 回归 P1-6/P2-3：含空格路径、二进制/纯权限块对称拆分、[id] 字面量 pathspec 与 cwdRel ./sub/. 规范化', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-v4-space-glob-'));
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    // 5a) mock: 含空格二进制块对称拆分 + 含空格跨范围 rename
    const wtMock = path.join(tmpDir, 'wt-mock');
    fs.mkdirSync(path.join(wtMock, 'sub', 'src'), { recursive: true });
    const mockManager = createWorktreeManager({ baseTempDir, runsDir });
    const trickyDiff = [
      'diff --git a/sub/src/my image.bin b/sub/src/my image.bin',
      'index 1111111..2222222 100644',
      'Binary files a/sub/src/my image.bin and b/sub/src/my image.bin differ',
      'diff --git a/other/secret file.bin b/other/secret file.bin',
      'index 3333333..4444444 100644',
      'Binary files a/other/secret file.bin and b/other/secret file.bin differ',
      'diff --git a/sub/src/code file.mjs b/sub/src/code file.mjs',
      '--- a/sub/src/code file.mjs',
      '+++ b/sub/src/code file.mjs',
      '@@ -1 +1 @@',
      '-old',
      '+space-in-scope',
      'diff --git a/other/out file.mjs b/other/out file.mjs',
      '--- a/other/out file.mjs',
      '+++ b/other/out file.mjs',
      '@@ -1 +1 @@',
      '-x',
      '+SPACE_OUT_SECRET',
    ].join('\n') + '\n';

    const frozenSpace = await mockManager.freezeArtifacts({
      runId: 'run-space-mock',
      runsDir,
      worktreePath: wtMock,
      scope: ['src'],
      cwdRel: './sub',
      changes: {
        changed: ['sub/src/my image.bin', 'sub/src/code file.mjs', 'other/out file.mjs'],
        added: [],
        deleted: [],
        outOfScope: ['other/secret file.bin'],
        rawDiff: trickyDiff,
      },
    });
    const spaceDiff = fs.readFileSync(frozenSpace.diffPath, 'utf8');
    assert.ok(spaceDiff.includes('my image.bin'));
    assert.ok(spaceDiff.includes('+space-in-scope'));
    assert.equal(spaceDiff.includes('secret file.bin'), false);
    assert.equal(spaceDiff.includes('SPACE_OUT_SECRET'), false);

    if (!hasGit()) {
      t.skip('当前环境未检测到 git，跳过真实 Git 通配符 pathspec 验证');
      return;
    }

    // 5b) 真实 Git 仓库：含空格路径 + [id] 动态路由字面量 pathspec + inspectRepoCommonDir(gitExe)
    const gitExe = resolveGitExe();
    const repoDir = path.join(tmpDir, 'git-repo');
    fs.mkdirSync(path.join(repoDir, 'sub', 'app', '[id]'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'sub', 'app', 'i'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'sub', 'src'), { recursive: true });
    runGitSync(gitExe, repoDir, ['init']);
    runGitSync(gitExe, repoDir, ['config', 'user.name', 'Test User']);
    runGitSync(gitExe, repoDir, ['config', 'user.email', 'test@example.com']);
    fs.writeFileSync(path.join(repoDir, 'sub', 'app', '[id]', 'page.mjs'), 'export const id = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'sub', 'app', 'i', 'page.mjs'), 'export const globBait = 1;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'with space.mjs'), 'export const sp = 1;\n', 'utf8');
    runGitSync(gitExe, repoDir, ['add', '.']);
    runGitSync(gitExe, repoDir, ['commit', '-m', 'init']);
    const baselineCommit = runGitSync(gitExe, repoDir, ['rev-parse', 'HEAD']).trim();

    fs.writeFileSync(path.join(repoDir, 'sub', 'app', '[id]', 'page.mjs'), 'export const id = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'sub', 'app', 'i', 'page.mjs'), 'export const globBait = "SHOULD_NOT_MATCH_GLOB";\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'with space.mjs'), 'export const sp = 2;\n', 'utf8');

    const commonInfo = await mockManager.inspectRepoCommonDir(repoDir, { gitExe });
    assert.equal(commonInfo.ok, true);
    assert.equal(commonInfo.isRepoRoot, true);

    const globChanges = await mockManager.inspectChanges({
      worktreePath: repoDir,
      baselineCommit,
      cwdRel: './sub',
      scope: ['app/[id]/page.mjs', 'src/with space.mjs'],
    });
    assert.deepEqual(globChanges.changed, ['sub/app/[id]/page.mjs', 'sub/src/with space.mjs']);
    assert.deepEqual(globChanges.outOfScope, ['sub/app/i/page.mjs']);
    assert.ok(globChanges.rawDiff.includes('export const id = 2;'));
    assert.ok(globChanges.rawDiff.includes('export const sp = 2;'));
    assert.equal(globChanges.rawDiff.includes('SHOULD_NOT_MATCH_GLOB'), false, '[id] 不得被按 glob 展开匹配 i/');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. Batch 6 (P1-7)：纯解析模块 normalizeGitStatusRelPath 边界与截断补丁头零泄漏', () => {
  const longRel = `${'a'.repeat(300)}/${'b'.repeat(260)}.mjs`;
  assert.ok(longRel.length > 512);
  assert.equal(normalizeGitStatusRelPath(longRel), longRel);
  assert.equal(normalizeGitStatusRelPath(' sub/lead.txt'), ' sub/lead.txt');
  assert.equal(normalizeGitStatusRelPath('sub/trail.txt '), 'sub/trail.txt ');
  for (const bad of ['', '../x.txt', 'a/../b.txt', './x.txt', '/abs.txt', '\\abs.txt', 'C:/x.txt', 'C:x.txt', 'CON.txt', 'foo:ads', 'a\nb.txt', 'a\0b.txt']) {
    assert.equal(normalizeGitStatusRelPath(bad), null, `应拦截非法路径：${JSON.stringify(bad)}`);
  }

  // 截断的 diff --git 头不得泄露范围外路径
  const cutDiff = 'diff --git a/sub/ok.mjs b/sub/ok.mjs\n+ok\ndiff --git a/other/secr';
  const clipped = filterUnifiedDiffByScope(cutDiff, ['sub'], [], { hasOutOfScope: true, hasInScopeTracked: true });
  assert.ok(clipped.includes('+ok'));
  assert.equal(clipped.includes('other/secr'), false);
});

test('7. Batch 6 (P1-7)：git diff 有界截断（真实 Git 中文 UTF-8 边界无 U+FFFD、files.json/diff.patch 诚实披露、严格盲审标记不完整）', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-b6-diffcap-'));
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    assert.throws(
      () => createWorktreeManager({ baseTempDir, runsDir, maxDiffBytes: 0 }),
      /maxDiffBytes/,
    );

    // 7a) 注入 execGit 返回超长中文 diff：验证字节上限、无孤立 UTF-8 替代符、披露传递
    const wtMock = path.join(tmpDir, 'wt-mock');
    fs.mkdirSync(wtMock, { recursive: true });
    const hugeCn = `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n+${'中文'.repeat(200)}\n`;
    const mockMgr = createWorktreeManager({
      baseTempDir,
      runsDir,
      maxDiffBytes: 121,
      execGit: async (args) => {
        if (args[0] === 'diff' && args.includes('--name-status')) {
          return { exitCode: 0, stdout: 'M\0a.txt\0', stderr: '' };
        }
        if (args[0] === 'ls-files') {
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'diff') {
          return { exitCode: 0, stdout: hugeCn, stderr: '' };
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });
    const mockChanges = await mockMgr.inspectChanges({ worktreePath: wtMock, baselineCommit: 'base-1' });
    assert.equal(mockChanges.diffTruncated, true);
    assert.equal(mockChanges.diffMaxBytes, 121);
    assert.ok(Buffer.byteLength(mockChanges.rawDiff, 'utf8') <= 121);
    assert.equal(mockChanges.rawDiff.includes('\uFFFD'), false, '截断不得产生 U+FFFD');

    const mockFrozen = await mockMgr.freezeArtifacts({
      runId: 'run-cap-mock',
      runsDir,
      worktreePath: wtMock,
      changes: mockChanges,
      reportText: 'PRIVATE_REPORT_SECRET',
    });
    const manifest = JSON.parse(fs.readFileSync(mockFrozen.filesPath, 'utf8'));
    assert.equal(manifest.diffTruncated, true);
    assert.equal(manifest.diffMaxBytes, 121);
    const diffOnDisk = fs.readFileSync(mockFrozen.diffPath, 'utf8');
    assert.ok(diffOnDisk.includes('已截断'));
    assert.equal(diffOnDisk.includes('\uFFFD'), false);

    // 严格盲审回读：即使裁剪后 diff.patch < DIFF_READ_BYTES，也必须因 files.json diffTruncated=true 标注不完整且零报告泄漏
    const sc = await prepareSourceContext({
      runsDir,
      project: { projectId: 'p1', root: wtMock },
      input: { sourceRunId: 'run-cap-mock', sourceMode: 'changes' },
      sourceRun: {
        runId: 'run-cap-mock',
        projectRoot: wtMock,
        isolation: 'worktree',
        status: 'completed',
        reason: 'completed',
        result: { filesPath: mockFrozen.filesPath, diffPath: mockFrozen.diffPath, reportPath: mockFrozen.reportPath },
      },
    });
    assert.equal(sc.ok, true);
    const scText = sc.sections.join('\n');
    assert.ok(scText.includes('冻结 Diff 已截断'));
    assert.ok(scText.includes('材料不完整提醒'));
    assert.equal(scText.includes('PRIVATE_REPORT_SECRET'), false);

    // 7b) 真实 Git 仓库：spawnGitCore 在 maxDiffBytes 处杀进程并保留 UTF-8 安全前缀
    if (!hasGit()) {
      t.skip('当前环境未检测到 git，跳过真实 Git diff 截断验证');
      return;
    }
    const gitExe = resolveGitExe();
    const { repoDir, baselineCommit } = initTempGitRepo(tmpDir, gitExe);
    fs.writeFileSync(path.join(repoDir, 'sub', 'src', 'in.mjs'), `// ${'汉字测试内容'.repeat(2000)}\n`, 'utf8');
    const realMgr = createWorktreeManager({ baseTempDir, runsDir, maxDiffBytes: 257 });
    const realChanges = await realMgr.inspectChanges({ worktreePath: repoDir, baselineCommit });
    assert.equal(realChanges.diffTruncated, true);
    assert.equal(realChanges.diffMaxBytes, 257);
    assert.ok(Buffer.byteLength(realChanges.rawDiff, 'utf8') <= 257);
    assert.equal(realChanges.rawDiff.includes('\uFFFD'), false);
    assert.ok(realChanges.rawDiff.startsWith('diff --git '));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. Batch 6 (P1-7)：超长路径(>512)与首尾空格路径在 inspectChanges → freezeArtifacts → files.json 回读全链路一致且仍拦截非法路径', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-b6-longpath-'));
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  const wtDir = path.join(tmpDir, 'wt');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(path.join(wtDir, 'sub'), { recursive: true });

  // 真实 NTFS 前导空格与同名/尾随 ASCII 空格/尾随全角空格等长新增文件
  const leadSpaceRel = 'sub/ lead-added.txt';
  const plainAddedRel = 'a.txt';
  const trailSpaceAddedRel = 'a.txt ';
  const trailFullWidthAddedRel = 'a.txt\u3000';
  fs.writeFileSync(path.join(wtDir, 'sub', ' lead-added.txt'), 'LEAD_SPACE_CONTENT\n', 'utf8');
  fs.writeFileSync(path.join(wtDir, plainAddedRel), 'AAA', 'utf8');
  fs.writeFileSync(path.join(wtDir, trailSpaceAddedRel), 'SSS', 'utf8');
  fs.writeFileSync(path.join(wtDir, trailFullWidthAddedRel), 'FFF', 'utf8');

  const longRel = `deep/${'d'.repeat(260)}/${'f'.repeat(260)}.mjs`;
  const leadRootRel = ' lead-changed.txt';
  const trailRel = 'sub/trail-deleted.txt ';
  assert.ok(longRel.length > 512);

  try {
    const manager = createWorktreeManager({
      baseTempDir,
      runsDir,
      execGit: async (args) => {
        if (args[0] === 'diff' && args.includes('--name-status')) {
          return {
            exitCode: 0,
            stdout: `M\0${longRel}\0M\0${leadRootRel}\0D\0${trailRel}\0`,
            stderr: '',
          };
        }
        if (args[0] === 'ls-files') {
          return {
            exitCode: 0,
            stdout: `${leadSpaceRel}\0${plainAddedRel}\0${trailSpaceAddedRel}\0${trailFullWidthAddedRel}\0`,
            stderr: '',
          };
        }
        if (args[0] === 'diff') {
          return { exitCode: 0, stdout: 'diff --git a/x b/x\n+ok\n', stderr: '' };
        }
        throw new Error(`unexpected git ${args.join(' ')}`);
      },
    });

    const changes = await manager.inspectChanges({ worktreePath: wtDir, baselineCommit: 'base-lp' });
    assert.ok(changes.changed.includes(longRel));
    assert.ok(changes.changed.includes(leadRootRel));
    assert.deepEqual(changes.added, [plainAddedRel, trailSpaceAddedRel, trailFullWidthAddedRel, leadSpaceRel]);
    assert.deepEqual(changes.deleted, [trailRel]);

    const frozen = await manager.freezeArtifacts({
      runId: 'run-lp-1',
      runsDir,
      worktreePath: wtDir,
      changes,
    });

    // 同名、尾随 ASCII 空格、尾随全角空格冻结路径与磁盘内容必须严格一一对应、互不覆盖
    const frozenByPath = new Map(frozen.addedFiles.map((item) => [item.path, item.frozenPath]));
    assert.equal(new Set(frozen.addedFiles.map((item) => item.frozenPath)).size, 4);
    assert.equal(fs.readFileSync(frozenByPath.get(plainAddedRel), 'utf8'), 'AAA');
    assert.equal(fs.readFileSync(frozenByPath.get(trailSpaceAddedRel), 'utf8'), 'SSS');
    assert.equal(fs.readFileSync(frozenByPath.get(trailFullWidthAddedRel), 'utf8'), 'FFF');

    // 严格盲审回读与 prepareCaseContext 回读均通过
    const sc = await prepareSourceContext({
      runsDir,
      project: { projectId: 'p1', root: wtDir },
      input: { sourceRunId: 'run-lp-1', sourceMode: 'changes' },
      sourceRun: {
        runId: 'run-lp-1',
        projectRoot: wtDir,
        isolation: 'worktree',
        status: 'completed',
        reason: 'completed',
        result: { filesPath: frozen.filesPath, diffPath: frozen.diffPath },
      },
    });
    assert.equal(sc.ok, true);
    const scText = sc.sections.join('\n');
    assert.ok(scText.includes(longRel));
    assert.ok(scText.includes('LEAD_SPACE_CONTENT'));
    assert.ok(scText.includes(`--- ${plainAddedRel} ---\nAAA`));
    assert.ok(scText.includes(`--- ${trailSpaceAddedRel} ---\nSSS`));
    assert.ok(scText.includes(`--- ${trailFullWidthAddedRel} ---\nFFF`));

    // 若清单把尾随空格文件的 frozenPath 错指无空格文件，严格盲审必须阻断而非静默回读覆盖
    const collideRunDir = path.join(runsDir, 'run-lp-collide');
    fs.mkdirSync(path.join(collideRunDir, 'added'), { recursive: true });
    const collidePlain = path.join(collideRunDir, 'added', 'a.txt');
    fs.writeFileSync(collidePlain, 'AAA', 'utf8');
    const collideFiles = path.join(collideRunDir, 'files.json');
    const collideDiff = path.join(collideRunDir, 'diff.patch');
    fs.writeFileSync(
      collideFiles,
      JSON.stringify({
        changed: [],
        added: [plainAddedRel, trailSpaceAddedRel],
        deleted: [],
        addedFiles: [
          { path: plainAddedRel, frozenPath: collidePlain, bytes: 3, truncated: false },
          { path: trailSpaceAddedRel, frozenPath: collidePlain, bytes: 3, truncated: false },
        ],
      }),
      'utf8',
    );
    fs.writeFileSync(collideDiff, '', 'utf8');
    const collideSc = await prepareSourceContext({
      runsDir,
      project: { projectId: 'p1', root: wtDir },
      input: { sourceRunId: 'run-lp-collide', sourceMode: 'changes' },
      sourceRun: {
        runId: 'run-lp-collide',
        projectRoot: wtDir,
        isolation: 'worktree',
        status: 'completed',
        reason: 'completed',
        result: { filesPath: collideFiles, diffPath: collideDiff },
      },
    });
    assert.equal(collideSc.ok, false);
    assert.equal(collideSc.reason, 'source_artifacts_unavailable');

    const ctx = prepareCaseContext({
      caseRecord: { caseId: 'c-lp-1', template: 'review_loop', segment: 1 },
      delivery: { postId: 1, runId: 'run-lp-1', filesPath: frozen.filesPath, diffPath: frozen.diffPath },
      runsDir,
    });
    assert.equal(ctx.incomplete, false);
    assert.ok(ctx.sections.join('\n').includes(longRel));

    // freezeArtifacts 与 parseAndValidateFilesManifest 仍硬拒 .. / 盘符 / 绝对路径 / 控制字符
    for (const badPath of ['../evil.txt', 'C:/evil.txt', '/abs.txt', 'sub/a\nb.txt']) {
      await assert.rejects(
        manager.freezeArtifacts({
          runId: 'run-lp-bad',
          runsDir,
          worktreePath: wtDir,
          changes: { changed: [], added: [badPath], deleted: [], outOfScope: [], rawDiff: '' },
        }),
        /非法相对路径/,
      );
      const badRunDir = path.join(runsDir, 'run-lp-manifest-bad');
      fs.mkdirSync(badRunDir, { recursive: true });
      const badFiles = path.join(badRunDir, 'files.json');
      const badDiff = path.join(badRunDir, 'diff.patch');
      fs.writeFileSync(badFiles, JSON.stringify({ changed: [badPath], added: [], deleted: [], addedFiles: [] }), 'utf8');
      fs.writeFileSync(badDiff, 'diff --git a/x b/x\n+ok\n', 'utf8');
      const badSc = await prepareSourceContext({
        runsDir,
        project: { projectId: 'p1', root: wtDir },
        input: { sourceRunId: 'run-lp-manifest-bad', sourceMode: 'changes' },
        sourceRun: {
          runId: 'run-lp-manifest-bad',
          projectRoot: wtDir,
          isolation: 'worktree',
          status: 'completed',
          reason: 'completed',
          result: { filesPath: badFiles, diffPath: badDiff },
        },
      });
      assert.equal(badSc.ok, false);
      assert.equal(badSc.reason, 'source_artifacts_unavailable');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('worktrees 回归：超长 stderr 中段 already exists 原文重试、尾部关键字保留与已拒绝退回直写前置', async (t) => {
  if (!hasGit()) {
    t.skip('当前环境未检测到 git');
    return;
  }
  const gitExe = resolveGitExe();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-wt-err-'));
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });

  try {
    const { repoDir } = initTempGitRepo(tmpDir, gitExe);
    const addCalls = [];
    const manager = createWorktreeManager({
      baseTempDir,
      runsDir,
      execGit: async (args, cwd) => {
        if (args[0] === 'worktree' && args[1] === 'add') {
          addCalls.push(args[3]);
          if (addCalls.length === 1) {
            return {
              exitCode: 128,
              stdout: '',
              stderr: `${'x'.repeat(220)} already exists ${'y'.repeat(220)} tail-reason-EPERM`,
            };
          }
          return {
            exitCode: 128,
            stdout: '',
            stderr: `fatal: ${'p'.repeat(300)} final-cause-ENOENT`,
          };
        }
        const out = runGitSync(gitExe, cwd, args);
        return { exitCode: 0, stdout: out, stderr: '' };
      },
    });

    await assert.rejects(
      () => manager.prepareWorktree({ projectRoot: repoDir, runId: 'retry-long-err' }),
      (err) => {
        assert.equal(addCalls.length, 2, '应基于未截断原始错误中的 already exists 重试一次');
        assert.ok(err.message.endsWith('final-cause-ENOENT'), `应保留尾部原因词：${err.message}`);
        return true;
      },
    );

    // 基线缺失子目录：核心结论「已拒绝退回直写」置于超长路径之前（控制 cwd < 260 避开 Windows CreateProcess MAX_PATH）
    const missingSub = path.join(repoDir, 'untracked-long-' + 'seg'.repeat(25));
    const longPlannedPath = path.join(baseTempDir, 'wt-planned-' + 'p'.repeat(120));
    fs.mkdirSync(missingSub, { recursive: true });
    await assert.rejects(
      () => manager.prepareWorktree({
        projectRoot: repoDir,
        cwd: missingSub,
        runId: 'missing-sub-long',
        plannedWorktreePath: longPlannedPath,
      }),
      (err) => {
        assert.ok(err.message.startsWith('[worktrees] 已拒绝退回直写：'), err.message);
        return true;
      },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
