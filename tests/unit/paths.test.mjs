// v3.0 paths.mjs 纯度、fs-security.mjs 常规本地路径解析与 discovery.mjs resolveGitExe 单元测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as sharedPaths from '../../src/shared/paths.mjs';
import {
  normalizeLocalDataDir,
  normalizeLocalWinPathLexical,
  realpathSafe,
  resolveRealLocalDir,
  resolveWindowsSystemRoot,
} from '../../src/platform/fs-security.mjs';
import { resolveGitExe } from '../../src/adapters/worktrees.mjs';

test('1. src/shared/paths.mjs 保持纯路径词法计算，精确导出 3 个符号且零副作用依赖', () => {
  assert.deepEqual(
    Object.keys(sharedPaths).sort(),
    ['isNetworkPath', 'isWithinRootWin', 'normalizeWinPath'],
  );
  const pathsSrc = fs.readFileSync(new URL('../../src/shared/paths.mjs', import.meta.url), 'utf8');
  assert.equal(
    /node:fs|node:child_process|node:os|node:url|\.\.\/platform\/|process\.env/.test(pathsSrc),
    false,
  );
});

test('2. resolveRealLocalDir 规范化本地目录、拦截 UNC/设备路径/空字节/文件，允许 symlink/8.3 短名解析', () => {
  const realTmpBase = realpathSafe(os.tmpdir());
  const tmpDir = fs.mkdtempSync(path.join(realTmpBase, 'agy-overseer-real-dir-'));
  try {
    const validDir = path.join(tmpDir, 'repo');
    const filePath = path.join(tmpDir, 'not-a-dir.txt');
    const missingDir = path.join(tmpDir, 'does-not-exist');
    fs.mkdirSync(validDir, { recursive: true });
    fs.writeFileSync(filePath, 'hello', 'utf8');

    assert.equal(resolveRealLocalDir(null).reason, 'invalid');
    assert.equal(resolveRealLocalDir('').reason, 'empty');
    assert.equal(resolveRealLocalDir('   ').reason, 'empty');
    assert.equal(resolveRealLocalDir('   \t ').reason, 'invalid');
    assert.equal(resolveRealLocalDir(12345).reason, 'invalid');
    assert.equal(resolveRealLocalDir(`${validDir}\0evil`).reason, 'invalid');

    // UNC / 扩展 UNC / 设备命名空间（含前置空格绕过尝试）一律拒绝；前置 \t 因控制字符在词法层先返 invalid
    for (const [netPath, expectedReason] of [
      ['\\\\server\\share', 'network'],
      ['   \\\\server\\share', 'network'],
      ['\t //server/share/sub', 'invalid'],
      ['  \\\\?\\UNC\\server\\share', 'network'],
      ['  \\\\.\\PhysicalDrive0', 'network'],
    ]) {
      const res = resolveRealLocalDir(netPath);
      assert.equal(res.ok, false, `应拦截网络路径：${JSON.stringify(netPath)}`);
      assert.equal(res.reason, expectedReason, `网络路径原因不符：${JSON.stringify(netPath)}`);
    }

    const missRes = resolveRealLocalDir(missingDir);
    assert.equal(missRes.ok, false);
    assert.equal(missRes.reason, 'missing');
    assert.ok(typeof missRes.normalized === 'string' && missRes.normalized.length > 0);

    const fileRes = resolveRealLocalDir(filePath);
    assert.equal(fileRes.ok, false);
    assert.equal(fileRes.reason, 'not_dir');

    const okRes = resolveRealLocalDir(`  ${validDir}  `);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.path.toLowerCase(), realpathSafe(validDir).toLowerCase());

    // 模拟 realpath 返回不同物理路径（如 8.3 短名或本地 Junction），v3.0 放行并返回 realpath
    const linkDir = path.join(tmpDir, 'short~1');
    fs.mkdirSync(linkDir, { recursive: true });
    const fakeFs = {
      statSync: () => ({ isDirectory: () => true }),
      realpathSync: Object.assign(() => validDir, { native: () => validDir }),
    };
    const aliased = resolveRealLocalDir(linkDir, { fsImpl: fakeFs });
    assert.equal(aliased.ok, true);
    assert.equal(aliased.path.toLowerCase(), validDir.toLowerCase());
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('3. normalizeLocalWinPathLexical、resolveWindowsSystemRoot 与 normalizeLocalDataDir 边界校验', () => {
  assert.deepEqual(normalizeLocalWinPathLexical('\\\\?\\C:\\Users\\demo'), {
    ok: true,
    cleaned: 'C:\\Users\\demo',
    normalized: 'C:\\Users\\demo',
  });
  assert.deepEqual(normalizeLocalWinPathLexical('//?/c:/Users/demo/'), {
    ok: true,
    cleaned: 'c:/Users/demo/',
    normalized: 'C:\\Users\\demo',
  });
  assert.equal(normalizeLocalWinPathLexical('\\\\?\\C:\\Users\\demo:ads').reason, 'ads');
  assert.equal(normalizeLocalWinPathLexical('\\\\?\\C:\\Users\\demo\\..\\evil').reason, 'traversal');
  assert.equal(normalizeLocalWinPathLexical('\\\\?\\UNC\\server\\share\\x').reason, 'network');
  assert.equal(normalizeLocalWinPathLexical('\\\\.\\PhysicalDrive0').reason, 'network');

  assert.equal(resolveWindowsSystemRoot({ SystemRoot: '\\\\evil\\share\\win' }), 'C:\\Windows');
  assert.equal(resolveWindowsSystemRoot({ SystemRoot: 'd:\\win\\' }), 'D:\\win');

  const tmpDir = realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-overseer-datadir-')));
  try {
    const dataDir = path.join(tmpDir, 'plugin-data');
    const created = normalizeLocalDataDir(dataDir, { ensureDir: true });
    assert.equal(created.toLowerCase(), dataDir.toLowerCase());
    assert.equal(fs.statSync(dataDir).isDirectory(), true);
    assert.throws(() => normalizeLocalDataDir('\\\\server\\share\\data'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. resolveGitExe 统一按 discovery.mjs 探测（允许 .cmd shim/symlink，拦截 UNC 与目录）', () => {
  const tmpDir = realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-git-exe-')));
  try {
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
      realpathSync: (p) => fs.realpathSync(p),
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
