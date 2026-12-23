// tests/unit/adapters/worktree-diff.test.mjs — 纯 diff 解析、scope 裁剪、成员持久会话目录、mock 截断与超长/空格路径单测（零 Git 子进程）。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createWorktreeManager, execGitBounded, spawnGitCore } from '../../../src/adapters/worktrees.mjs';
import {
  filterUnifiedDiffByScope,
  normalizeGitStatusRelPath,
} from '../../../src/adapters/worktree-diff-parse.mjs';
import { prepareCaseContext, prepareSourceContext } from '../../../src/adapters/source-context.mjs';
import { withTempDir } from '../../support/env.mjs';

test('mock 跨范围重命名补丁裁剪、direct freezeArtifacts 显式 scope 过滤与中文 C-quote 路径匹配', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wt-mock-scope-');
  const runsDir = path.join(tmpDir, 'runs');
  const wtDir = path.join(tmpDir, 'wt');
  fs.mkdirSync(path.join(wtDir, 'sub'), { recursive: true });
  fs.mkdirSync(path.join(wtDir, 'other'), { recursive: true });
  fs.writeFileSync(path.join(wtDir, 'sub', 'ok.txt'), 'IN_SCOPE_NEW', 'utf8');
  fs.writeFileSync(path.join(wtDir, 'other', 'bad.txt'), 'OUT_SCOPE_NEW_SECRET', 'utf8');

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
  assert.ok(outDiff.includes('+b-cn'));
  assert.equal(outDiff.includes('SECRET_FROM_OUT'), false);
  assert.equal(fs.existsSync(path.join(frozen.artifactDir, 'added', 'sub', 'ok.txt')), true);
  assert.equal(fs.existsSync(path.join(frozen.artifactDir, 'added', 'other', 'bad.txt')), false);

  const manifest = JSON.parse(fs.readFileSync(frozen.filesPath, 'utf8'));
  assert.deepEqual(manifest.added, ['sub/ok.txt']);
  assert.deepEqual(manifest.outOfScope, ['other/bad.txt', 'other/ignored.mjs']);
  assert.equal(manifest.scopeGaps.length, 1);
  assert.equal(manifest.scopeGaps[0].kind, 'cross_scope_rename');
});

test('ensureMemberSessionDir / cleanupMemberSessionDir 隔离、requireExisting 与 Junction 防误删', (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wt-memdir-');
  const manager = createWorktreeManager({ baseTempDir: tmpDir });
  const expectedA = manager.getExpectedMemberSessionDir('case-42', 'm1');
  const dirA = manager.ensureMemberSessionDir('case-42', 'm1');
  assert.equal(dirA, expectedA, 'getExpectedMemberSessionDir 与 ensureMemberSessionDir 必须返回一致的真实规范路径');
  const dirB = manager.ensureMemberSessionDir('case-42', 'm2');

  // 回归：基目录尚不存在且位于 os.tmpdir() 下（Windows CI 含 8.3 短路径 RUNNER~1）时，推导路径与新建目录必须完全一致
  const nestedBase = path.join(os.tmpdir(), `ovsr-wt-shortpath-${process.pid}-${Date.now()}`);
  t.after(() => {
    fs.rmSync(nestedBase, { recursive: true, force: true });
  });
  const nestedMgr = createWorktreeManager({ baseTempDir: nestedBase });
  const expectedNested = nestedMgr.getExpectedMemberSessionDir('case-83', 'm1');
  const actualNested = nestedMgr.ensureMemberSessionDir('case-83', 'm1');
  assert.equal(actualNested, expectedNested, '未建基目录位于 os.tmpdir()（含 8.3 短路径）时推导与真实目录须一致');
  nestedMgr.cleanupMemberSessionDir('case-83', 'm1', actualNested);
  assert.notEqual(dirA.toLowerCase(), dirB.toLowerCase());
  assert.equal(fs.existsSync(dirA), true);
  fs.writeFileSync(path.join(dirA, 'state.json'), '{}', 'utf8');

  assert.equal(manager.ensureMemberSessionDir('case-42', 'm1', { requireExisting: true, expectedPath: dirA }), dirA);
  assert.throws(
    () => manager.ensureMemberSessionDir('case-42', 'm1', { requireExisting: true, expectedPath: dirB }),
    (err) => err.code === 'resume_failed',
  );
  assert.throws(() => manager.cleanupMemberSessionDir('case-42', 'm1', dirB), /归属不匹配/);

  manager.cleanupMemberSessionDir('case-42', 'm1', dirA);
  assert.equal(fs.existsSync(dirA), false);
  assert.throws(
    () => manager.ensureMemberSessionDir('case-42', 'm1', { requireExisting: true }),
    (err) => err.code === 'resume_failed',
  );
  assert.equal(fs.existsSync(dirA), false);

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
    assert.throws(() => manager.cleanupMemberSessionDir('case-42', 'm1', dirA), /真实目录与预期子目录不一致/);
    assert.throws(() => manager.cleanupIsolatedGeminiDir(dirA), /真实目录与预期子目录不一致/);
    assert.equal(fs.existsSync(path.join(dirB, 'state-b.json')), true);
    fs.unlinkSync(dirA);
  }
});

test('含空格路径二进制块对称拆分与 cwdRel ./sub 规范化', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wt-space-mock-');
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  const wtMock = path.join(tmpDir, 'wt-mock');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(path.join(wtMock, 'sub', 'src'), { recursive: true });

  const manager = createWorktreeManager({ baseTempDir, runsDir });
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

  const frozen = await manager.freezeArtifacts({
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
  const outDiff = fs.readFileSync(frozen.diffPath, 'utf8');
  assert.ok(outDiff.includes('my image.bin'));
  assert.ok(outDiff.includes('+space-in-scope'));
  assert.equal(outDiff.includes('secret file.bin'), false);
  assert.equal(outDiff.includes('SPACE_OUT_SECRET'), false);
});

test('normalizeGitStatusRelPath 边界校验与截断 diff 头零泄漏', () => {
  const longRel = `${'a'.repeat(300)}/${'b'.repeat(260)}.mjs`;
  assert.ok(longRel.length > 512);
  assert.equal(normalizeGitStatusRelPath(longRel), longRel);
  assert.equal(normalizeGitStatusRelPath(' sub/lead.txt'), ' sub/lead.txt');
  assert.equal(normalizeGitStatusRelPath('sub/trail.txt '), 'sub/trail.txt ');
  for (const bad of ['', '../x.txt', 'a/../b.txt', './x.txt', '/abs.txt', '\\abs.txt', 'C:/x.txt', 'C:x.txt', 'CON.txt', 'foo:ads', 'a\nb.txt', 'a\0b.txt']) {
    assert.equal(normalizeGitStatusRelPath(bad), null, `应拦截非法路径：${JSON.stringify(bad)}`);
  }

  const cutDiff = 'diff --git a/sub/ok.mjs b/sub/ok.mjs\n+ok\ndiff --git a/other/secr';
  const clipped = filterUnifiedDiffByScope(cutDiff, ['sub'], [], { hasOutOfScope: true, hasInScopeTracked: true });
  assert.ok(clipped.includes('+ok'));
  assert.equal(clipped.includes('other/secr'), false);
});

test('mock execGit maxDiffBytes 有界中文 UTF-8 截断与盲审不完整披露', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wt-diffcap-mock-');
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  const wtMock = path.join(tmpDir, 'wt-mock');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(wtMock, { recursive: true });

  assert.throws(() => createWorktreeManager({ baseTempDir, runsDir, maxDiffBytes: 0 }), /maxDiffBytes/);

  const hugeCn = `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n+${'中文'.repeat(200)}\n`;
  const mockMgr = createWorktreeManager({
    baseTempDir,
    runsDir,
    maxDiffBytes: 121,
    execGit: async (args) => {
      if (args[0] === 'diff' && args.includes('--name-status')) return { exitCode: 0, stdout: 'M\0a.txt\0', stderr: '' };
      if (args[0] === 'ls-files') return { exitCode: 0, stdout: '', stderr: '' };
      if (args[0] === 'diff') return { exitCode: 0, stdout: hugeCn, stderr: '' };
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
  });
  const changes = await mockMgr.inspectChanges({ worktreePath: wtMock, baselineCommit: 'base-1' });
  assert.equal(changes.diffTruncated, true);
  assert.equal(changes.diffMaxBytes, 121);
  assert.ok(Buffer.byteLength(changes.rawDiff, 'utf8') <= 121);
  assert.equal(changes.rawDiff.includes('\uFFFD'), false);

  const frozen = await mockMgr.freezeArtifacts({
    runId: 'run-cap-mock',
    runsDir,
    worktreePath: wtMock,
    changes,
    reportText: 'PRIVATE_REPORT_SECRET',
  });
  const manifest = JSON.parse(fs.readFileSync(frozen.filesPath, 'utf8'));
  assert.equal(manifest.diffTruncated, true);
  assert.equal(manifest.diffMaxBytes, 121);
  const diffOnDisk = fs.readFileSync(frozen.diffPath, 'utf8');
  assert.ok(diffOnDisk.includes('已截断'));
  assert.equal(diffOnDisk.includes('\uFFFD'), false);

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
      result: { filesPath: frozen.filesPath, diffPath: frozen.diffPath, reportPath: frozen.reportPath },
    },
  });
  assert.equal(sc.ok, true);
  const scText = sc.sections.join('\n');
  assert.ok(scText.includes('冻结 Diff 已截断'));
  assert.ok(scText.includes('材料不完整提醒'));
  assert.equal(scText.includes('PRIVATE_REPORT_SECRET'), false);
});

test('超长路径(>512)与首尾空格路径全链路冻结/回读一致、碰撞阻断及非法路径拦截', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-wt-longpath-');
  const baseTempDir = path.join(tmpDir, 'wt-base');
  const runsDir = path.join(tmpDir, 'runs');
  const wtDir = path.join(tmpDir, 'wt');
  fs.mkdirSync(baseTempDir, { recursive: true });
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(path.join(wtDir, 'sub'), { recursive: true });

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

  const manager = createWorktreeManager({
    baseTempDir,
    runsDir,
    execGit: async (args) => {
      if (args[0] === 'diff' && args.includes('--name-status')) {
        return { exitCode: 0, stdout: `M\0${longRel}\0M\0${leadRootRel}\0D\0${trailRel}\0`, stderr: '' };
      }
      if (args[0] === 'ls-files') {
        return { exitCode: 0, stdout: `${leadSpaceRel}\0${plainAddedRel}\0${trailSpaceAddedRel}\0${trailFullWidthAddedRel}\0`, stderr: '' };
      }
      if (args[0] === 'diff') return { exitCode: 0, stdout: 'diff --git a/x b/x\n+ok\n', stderr: '' };
      throw new Error(`unexpected git ${args.join(' ')}`);
    },
  });

  const changes = await manager.inspectChanges({ worktreePath: wtDir, baselineCommit: 'base-lp' });
  assert.ok(changes.changed.includes(longRel));
  assert.ok(changes.changed.includes(leadRootRel));
  assert.deepEqual(changes.added, [plainAddedRel, trailSpaceAddedRel, trailFullWidthAddedRel, leadSpaceRel]);
  assert.deepEqual(changes.deleted, [trailRel]);

  const frozen = await manager.freezeArtifacts({ runId: 'run-lp-1', runsDir, worktreePath: wtDir, changes });
  const frozenByPath = new Map(frozen.addedFiles.map((item) => [item.path, item.frozenPath]));
  assert.equal(new Set(frozen.addedFiles.map((item) => item.frozenPath)).size, 4);
  assert.equal(fs.readFileSync(frozenByPath.get(plainAddedRel), 'utf8'), 'AAA');
  assert.equal(fs.readFileSync(frozenByPath.get(trailSpaceAddedRel), 'utf8'), 'SSS');
  assert.equal(fs.readFileSync(frozenByPath.get(trailFullWidthAddedRel), 'utf8'), 'FFF');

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

  // 碰撞错指阻断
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
});

function makeFakeGitChild(pid = 42424) {
  const child = new EventEmitter();
  child.pid = pid;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdout.destroyed = false;
  child.stderr.destroyed = false;
  child.stdout.destroy = () => {
    child.stdout.destroyed = true;
  };
  child.stderr.destroy = () => {
    child.stderr.destroyed = true;
  };
  child.kill = () => {
    throw Object.assign(new Error('kill EACCES'), { code: 'EACCES' });
  };
  return child;
}

test('4. TD-P3-7：spawnGitCore 强杀等待停稳证据、未确认不谎报终止、截断须等待强杀完成', async (t) => {
  const dir = withTempDir(t, 'ovsr-git-stop-');

  // 场景 1：taskkill 返 EACCES 且 child.kill 失败、进程未退出 -> 有界收口并诚实标注 stopConfirmed=false
  {
    const child = makeFakeGitChild(51515);
    const res = await execGitBounded(['status'], dir, 'git', {
      timeoutMs: 25,
      stopBudgetMs: 90,
      platform: 'win32',
      spawnFn: () => child,
      execFileFn: (_file, _args, _opts, cb) => {
        setTimeout(() => cb(Object.assign(new Error('Access denied'), { code: 'EACCES' })), 5);
        return { kill() {} };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'timeout');
    assert.equal(res.stopConfirmed, false);
    assert.equal(res.stopEvidence.forced, true);
    assert.equal(res.stopEvidence.killExit, 'EACCES');
    assert.equal(res.stopEvidence.exitSeen, false);
    assert.equal(res.stopEvidence.closeSeen, false);
    assert.equal(res.stopEvidence.residualRisk, 'process_still_alive');
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
  }

  // 场景 2：truncateOnLimit 输出超限，Stage 1 未退出升级至 taskkill，子进程在 taskkill 返回前先触发 close -> 必须等待强杀完成后才返回截断结果
  {
    const child = makeFakeGitChild(52525);
    let killCompleted = false;
    const promise = spawnGitCore(['diff'], dir, 'git', {
      timeoutMs: 5_000,
      maxStdoutBytes: 8,
      truncateOnLimit: true,
      stopBudgetMs: 400,
      platform: 'win32',
      spawnFn: () => {
        setTimeout(() => {
          child.stdout.emit('data', Buffer.from('0123456789abcdef', 'utf8'));
        }, 5);
        return child;
      },
      execFileFn: (_file, _args, _opts, cb) => {
        // 模拟 taskkill 已发起、子进程在 taskkill 返回前先发出 exit + close
        setTimeout(() => {
          child.exitCode = 1;
          child.emit('exit', 1, null);
          child.emit('close', 1, null);
        }, 5);
        setTimeout(() => {
          killCompleted = true;
          cb(null, '', '');
        }, 45);
        return { kill() {} };
      },
    });
    const res = await promise;
    assert.equal(killCompleted, true, '强杀操作未完成前不得提前返回截断结果');
    assert.equal(res.ok, true);
    assert.equal(res.reason, 'output_truncated');
    assert.equal(res.truncated, true);
    assert.equal(res.stdout, '01234567');
    assert.equal(res.stopConfirmed, true);
    assert.equal(res.stopEvidence.killExit, 0);
    assert.equal(res.stopEvidence.exitSeen, true);
    assert.equal(res.stopEvidence.closeSeen, true);
  }

  // 场景 3：truncateOnLimit 下强杀失败且子进程未退出 -> 诚实失败而非冒充截断成功
  {
    const child = makeFakeGitChild(53535);
    const res = await spawnGitCore(['diff'], dir, 'git', {
      timeoutMs: 5_000,
      maxStdoutBytes: 8,
      truncateOnLimit: true,
      stopBudgetMs: 120,
      platform: 'win32',
      spawnFn: () => {
        setTimeout(() => child.stdout.emit('data', Buffer.from('0123456789abcdef', 'utf8')), 5);
        return child;
      },
      execFileFn: (_file, _args, _opts, cb) => {
        setTimeout(() => cb(Object.assign(new Error('Access denied'), { code: 'EACCES' })), 5);
        return { kill() {} };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'output_truncated');
    assert.equal(res.stopConfirmed, false);
    assert.match(res.errorMessage, /未确认子进程停稳/);
  }

  // 场景 4：子进程已退出但孙进程持有管道致 close 永不触发 -> 有界销毁管道收口并诚实标注 pipe_open_after_exit
  {
    const child = makeFakeGitChild(54545);
    child.kill = () => {
      child.exitCode = 1;
      child.emit('exit', 1, null);
      // 故意不触发 close，模拟孙进程继承 stdout 管道
    };
    const res = await execGitBounded(['status'], dir, 'git', {
      timeoutMs: 20,
      stopBudgetMs: 120,
      platform: 'win32',
      spawnFn: () => child,
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'timeout');
    assert.equal(res.stopConfirmed, false);
    assert.equal(res.stopEvidence.exitSeen, true);
    assert.equal(res.stopEvidence.closeSeen, false);
    assert.equal(res.stopEvidence.residualRisk, 'pipe_open_after_exit');
    assert.equal(child.stdout.destroyed, true);
    assert.equal(child.stderr.destroyed, true);
  }
});
