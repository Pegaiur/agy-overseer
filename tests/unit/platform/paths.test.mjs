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
  const whereJs = path.join(tmpDir, 'git.js');
  const whereVbs = path.join(tmpDir, 'git.vbs');
  const whereNoExt = path.join(tmpDir, 'git');
  fs.writeFileSync(whereJs, 'console.log("bad");\n', 'utf8');
  fs.writeFileSync(whereVbs, 'WScript.Quit\r\n', 'utf8');
  fs.writeFileSync(whereNoExt, '#!/bin/sh\n', 'utf8');

  const whereHit = resolveGitExe({
    env: emptyDirsEnv,
    fsImpl: whereFakeFs,
    platform: 'win32',
    spawnSyncFn: () => ({
      status: 0,
      stdout: ['\\\\evil\\share\\git.exe', dirAsExe, symExe, whereJs, whereVbs, whereNoExt, validExe].join('\r\n'),
    }),
  });
  assert.equal(whereHit.toLowerCase(), validExe.toLowerCase());

  // PATH 优先于 PROGRAMFILES 默认安装位、跳过 git.js，以及空 PATH 回落默认安装位
  const pfDir = path.join(tmpDir, 'prog-files');
  const pfGitExe = path.join(pfDir, 'Git', 'cmd', 'git.exe');
  const pathBinDir = path.join(tmpDir, 'custom-git-bin');
  const pathGitJs = path.join(pathBinDir, 'git.js');
  const pathGitCmd = path.join(pathBinDir, 'git.cmd');
  const jsOnlyDir = path.join(tmpDir, 'js-only-git');
  const jsOnlyGit = path.join(jsOnlyDir, 'git.js');
  for (const file of [pfGitExe, pathGitJs, pathGitCmd, jsOnlyGit]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'stub', 'utf8');
  }

  assert.equal(
    resolveGitExe({
      env: { ...emptyDirsEnv, PROGRAMFILES: pfDir, PATH: pathBinDir, PATHEXT: '.JS;.CMD;.EXE' },
      platform: 'win32',
      spawnSyncFn: noWhereSpawn,
    }).toLowerCase(),
    pathGitCmd.toLowerCase(),
  );
  assert.equal(
    resolveGitExe({
      env: { ...emptyDirsEnv, PROGRAMFILES: pfDir, PATH: jsOnlyDir, PATHEXT: '.JS;.VBS;.EXE' },
      platform: 'win32',
      spawnSyncFn: noWhereSpawn,
    }).toLowerCase(),
    pfGitExe.toLowerCase(),
  );
  assert.equal(
    resolveGitExe({
      env: { ...emptyDirsEnv, PROGRAMFILES: pfDir, PATH: '' },
      platform: 'win32',
      spawnSyncFn: noWhereSpawn,
    }).toLowerCase(),
    pfGitExe.toLowerCase(),
  );

  // 同步 PATH 底层 statSync 返回 ETIMEDOUT 时严禁静默降级至 PROGRAMFILES 默认安装位
  const slowPathDir = 'C:\\SlowNetGitPath';
  const slowPathLower = slowPathDir.toLowerCase();
  const pfGitLower = path.win32.normalize(pfGitExe).toLowerCase();
  const slowGitFs = {
    statSync(p) {
      const norm = path.win32.normalize(String(p)).toLowerCase();
      if (norm.startsWith(slowPathLower)) {
        throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
      }
      if (norm === pfGitLower) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    lstatSync(p) {
      return slowGitFs.statSync(p);
    },
    realpathSync: (p) => p,
  };
  assert.throws(
    () =>
      resolveGitExe({
        env: { ...emptyDirsEnv, PROGRAMFILES: pfDir, PATH: slowPathDir },
        fsImpl: slowGitFs,
        platform: 'win32',
        spawnSyncFn: noWhereSpawn,
      }),
    (err) => err?.code === 'ETIMEDOUT' && /git/.test(err.message),
  );
});
