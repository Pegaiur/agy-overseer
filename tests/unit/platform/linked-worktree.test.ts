// tests/unit/platform/linked-worktree.test.ts — 纯同步只读 Git linked worktree 五步指针核验单测（零子进程）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { inspectLinkedWorktreePointersSync, realpathSafe } from '@ovsr/platform';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function scaffoldLinkedWorktree(baseDir: string, useRelativePointers = false): {
  readonly commonDir: string;
  readonly adminDir: string;
  readonly wtDir: string;
  readonly dotGitFile: string;
} {
  const commonDir = path.join(baseDir, 'repo', '.git');
  const adminDir = path.join(commonDir, 'worktrees', 'wt-1');
  const wtDir = path.join(baseDir, 'wt-1');
  fs.mkdirSync(adminDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  const dotGitFile = path.join(wtDir, '.git');
  const gitdirRef = useRelativePointers ? path.relative(wtDir, adminDir) : adminDir;
  const commonRef = useRelativePointers ? '../..' : commonDir;
  const backRef = useRelativePointers ? path.relative(adminDir, dotGitFile) : dotGitFile;

  fs.writeFileSync(dotGitFile, `gitdir: ${gitdirRef}\n`, 'utf8');
  fs.writeFileSync(path.join(adminDir, 'commondir'), `${commonRef}\n`, 'utf8');
  fs.writeFileSync(path.join(adminDir, 'gitdir'), `${backRef}\n`, 'utf8');

  return { commonDir, adminDir, wtDir, dotGitFile };
}

test('inspectLinkedWorktreePointersSync：合法绝对与相对指针均通过并返回 realpathSafe 路径', () => {
  const tmp = makeTempDir('ovsr-linked-wt-ok-');
  try {
    const absCase = scaffoldLinkedWorktree(path.join(tmp, 'abs'), false);
    const resAbs = inspectLinkedWorktreePointersSync(absCase.wtDir, {
      expectedCommonDir: absCase.commonDir,
    });
    assert.equal(resAbs.ok, true);
    if (resAbs.ok) {
      assert.equal(resAbs.worktreePath, realpathSafe(absCase.wtDir));
      assert.equal(resAbs.adminDir, realpathSafe(absCase.adminDir));
      assert.equal(resAbs.commonDir, realpathSafe(absCase.commonDir));
    }

    const relCase = scaffoldLinkedWorktree(path.join(tmp, 'rel'), true);
    const resRel = inspectLinkedWorktreePointersSync(relCase.wtDir, {
      expectedCommonDir: relCase.commonDir,
    });
    assert.equal(resRel.ok, true);
    if (resRel.ok) {
      assert.equal(resRel.worktreePath, realpathSafe(relCase.wtDir));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('inspectLinkedWorktreePointersSync：严格拦截缺失目录、非 linked .git、越界 adminDir、commondir 失配与反向指针篡改', () => {
  const tmp = makeTempDir('ovsr-linked-wt-bad-');
  try {
    // 1. 缺失目录
    const missing = inspectLinkedWorktreePointersSync(path.join(tmp, 'does-not-exist'));
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.code, 'missing_dir');

    // 2. 普通目录 / .git 目录（非 linked 文件）
    const plainDir = path.join(tmp, 'plain');
    fs.mkdirSync(path.join(plainDir, '.git'), { recursive: true });
    const notLinked = inspectLinkedWorktreePointersSync(plainDir);
    assert.equal(notLinked.ok, false);
    if (!notLinked.ok) assert.equal(notLinked.code, 'not_linked_dot_git');

    // 3. .git 文件格式非法
    const badHeader = scaffoldLinkedWorktree(path.join(tmp, 'bad-header'));
    fs.writeFileSync(badHeader.dotGitFile, 'not-a-gitdir-line\n', 'utf8');
    const badHeaderRes = inspectLinkedWorktreePointersSync(badHeader.wtDir);
    assert.equal(badHeaderRes.ok, false);
    if (!badHeaderRes.ok) assert.equal(badHeaderRes.code, 'invalid_gitdir_pointer');

    // 4. adminDir 位于 <commonDir>/worktrees 之外
    const outsideBase = path.join(tmp, 'outside');
    const commonDir = path.join(outsideBase, 'repo', '.git');
    const rogueAdmin = path.join(commonDir, 'rogue-admin');
    const wtOutside = path.join(outsideBase, 'wt');
    fs.mkdirSync(path.join(commonDir, 'worktrees'), { recursive: true });
    fs.mkdirSync(rogueAdmin, { recursive: true });
    fs.mkdirSync(wtOutside, { recursive: true });
    fs.writeFileSync(path.join(wtOutside, '.git'), `gitdir: ${rogueAdmin}\n`, 'utf8');
    fs.writeFileSync(path.join(rogueAdmin, 'commondir'), `${commonDir}\n`, 'utf8');
    fs.writeFileSync(path.join(rogueAdmin, 'gitdir'), `${path.join(wtOutside, '.git')}\n`, 'utf8');
    const outsideRes = inspectLinkedWorktreePointersSync(wtOutside);
    assert.equal(outsideRes.ok, false);
    if (!outsideRes.ok) assert.equal(outsideRes.code, 'admin_outside_worktrees');

    // 5. expectedCommonDir 不一致
    const otherCommon = path.join(tmp, 'other-repo', '.git');
    fs.mkdirSync(otherCommon, { recursive: true });
    const mismatchCase = scaffoldLinkedWorktree(path.join(tmp, 'mismatch'));
    const mismatchRes = inspectLinkedWorktreePointersSync(mismatchCase.wtDir, {
      expectedCommonDir: otherCommon,
    });
    assert.equal(mismatchRes.ok, false);
    if (!mismatchRes.ok) assert.equal(mismatchRes.code, 'common_dir_mismatch');

    // 6. 反向 gitdir 指回其他路径
    const badBack = scaffoldLinkedWorktree(path.join(tmp, 'bad-back'));
    const fakeTarget = path.join(tmp, 'bad-back', 'other.git');
    fs.writeFileSync(fakeTarget, 'stub', 'utf8');
    fs.writeFileSync(path.join(badBack.adminDir, 'gitdir'), `${fakeTarget}\n`, 'utf8');
    const badBackRes = inspectLinkedWorktreePointersSync(badBack.wtDir);
    assert.equal(badBackRes.ok, false);
    if (!badBackRes.ok) assert.equal(badBackRes.code, 'back_gitdir_mismatch');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
