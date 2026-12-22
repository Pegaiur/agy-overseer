// tests/unit/platform/paths.test.mjs — resolveGitExe 按 discovery.mjs 探测（允许 .cmd shim/symlink，拦截 UNC 与目录）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { resolveGitExe } from '../../../src/adapters/worktrees.mjs';
import { withTempDir } from '../../support/env.mjs';

test('resolveGitExe 统一按 discovery.mjs 探测（允许 .cmd shim/symlink，拦截 UNC 与目录）', (t) => {
  const tmpDir = withTempDir(t, 'ovsr-git-exe-');
  const dirAsExe = path.join(tmpDir, 'git.exe');
  const cmdFile = path.join(tmpDir, 'git.cmd');
  const validExe = path.join(tmpDir, 'real-git.exe');
  const symExe = path.join(tmpDir, 'sym-git.exe');
  const whereExePath = 'C:\\Windows\\System32\\where.exe';
  fs.mkdirSync(dirAsExe, { recursive: true });
  fs.writeFileSync(cmdFile, '@echo off\n', 'utf8');
  fs.writeFileSync(validExe, 'MZ', 'utf8');

  const emptyDirsEnv = {
    PROGRAMFILES: path.join(tmpDir, 'empty-pf'),
    'PROGRAMFILES(X86)': path.join(tmpDir, 'empty-pf86'),
    LOCALAPPDATA: path.join(tmpDir, 'empty-lad'),
    USERPROFILE: path.join(tmpDir, 'empty-up'),
    SCOOP: path.join(tmpDir, 'empty-scoop'),
    PATH: '',
    SystemRoot: 'C:\\Windows',
  };
  const noWhereSpawn = () => ({ status: 1, stdout: '' });

  for (const badGitExe of ['\\\\server\\share\\git.exe', dirAsExe]) {
    assert.throws(
      () =>
        resolveGitExe({
          env: { ...emptyDirsEnv, GIT_EXE: badGitExe },
          spawnSyncFn: noWhereSpawn,
        }),
      /git/,
      `应拒绝非法 GIT_EXE：${badGitExe}`,
    );
  }

  assert.equal(
    resolveGitExe({ env: { ...emptyDirsEnv, GIT_EXE: cmdFile }, spawnSyncFn: noWhereSpawn }).toLowerCase(),
    cmdFile.toLowerCase(),
  );
  assert.equal(
    resolveGitExe({ env: { ...emptyDirsEnv, GIT_EXE: validExe }, spawnSyncFn: noWhereSpawn }).toLowerCase(),
    validExe.toLowerCase(),
  );

  const whereFakeFs = {
    statSync(p) {
      const lower = path.resolve(p).toLowerCase();
      if (lower === whereExePath.toLowerCase()) return { isFile: () => true };
      return fs.statSync(p);
    },
    lstatSync(p) {
      const lower = path.resolve(p).toLowerCase();
      if (lower === whereExePath.toLowerCase()) return { isSymbolicLink: () => false, isFile: () => true };
      return fs.lstatSync(p);
    },
    realpathSync: Object.assign(
      (p) => fs.realpathSync(p),
      typeof fs.realpathSync.native === 'function' ? { native: (p) => fs.realpathSync.native(p) } : {},
    ),
  };
  const whereHit = resolveGitExe({
    env: emptyDirsEnv,
    fsImpl: whereFakeFs,
    spawnSyncFn: () => ({
      status: 0,
      stdout: ['\\\\evil\\share\\git.exe', dirAsExe, symExe, validExe].join('\r\n'),
    }),
  });
  assert.equal(whereHit.toLowerCase(), validExe.toLowerCase());
});
