// tests/unit/platform/fs-security.test.mjs — src/platform/fs-security.mjs 常规本地路径解析、有界读写、原子写与配置锁单元测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  assertRelativeSafePath,
  isLocalAbsoluteExePath,
  isLocalAbsolutePath,
  isStrictCandidatePath,
  normalizeLocalDataDir,
  normalizeLocalWinPathLexical,
  readBoundedTextFileStrict,
  readEnvValueCaseInsensitive,
  readJsonFileSafe,
  realpathSafe,
  resolveRealLocalDir,
  resolveWindowsSystemRoot,
  trimIncompleteUtf8Tail,
  withConfigWriteLock,
  writeJsonAtomic,
} from '../../../src/platform/fs-security.mjs';
import { resolveTestPath, withTempDir } from '../../support/env.mjs';

test('1. resolveRealLocalDir 规范化本地目录、拦截 UNC/设备路径/空字节/文件，允许 symlink/8.3 短名解析', (t) => {
  const tmpDir = withTempDir(t, 'agy-overseer-real-dir-');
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

  // 模拟 realpath 返回不同物理路径（如 8.3 短名或本地 Junction），放行并返回 realpath
  const linkDir = path.join(tmpDir, 'short~1');
  fs.mkdirSync(linkDir, { recursive: true });
  const fakeFs = {
    statSync: () => ({ isDirectory: () => true }),
    realpathSync: Object.assign(() => validDir, { native: () => validDir }),
  };
  const aliased = resolveRealLocalDir(linkDir, { fsImpl: fakeFs });
  assert.equal(aliased.ok, true);
  assert.equal(aliased.path.toLowerCase(), validDir.toLowerCase());
});

test('2. normalizeLocalWinPathLexical、resolveWindowsSystemRoot 与 normalizeLocalDataDir 边界校验', (t) => {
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
  assert.equal(resolveWindowsSystemRoot({ systemroot: 'e:/windows/' }), 'E:\\windows');
  assert.equal(resolveWindowsSystemRoot({ SystemRoot: '   ', windir: 'f:\\win\\' }), 'F:\\win');
  assert.equal(resolveWindowsSystemRoot({ systemroot: 'C:\\Win\0evil' }), 'C:\\Windows');
  assert.equal(readEnvValueCaseInsensitive({ my_var: '  val  ' }, 'MY_VAR'), 'val');
  assert.equal(readEnvValueCaseInsensitive({ MY_VAR: '   ' }, 'MY_VAR'), '');
  assert.equal(readEnvValueCaseInsensitive({ MyVar: 'second', MYVAR: 'first' }, 'MYVAR'), 'first');

  const tmpDir = withTempDir(t, 'agy-overseer-datadir-');
  const dataDir = path.join(tmpDir, 'plugin-data');
  const created = normalizeLocalDataDir(dataDir, { ensureDir: true });
  assert.equal(created.toLowerCase(), dataDir.toLowerCase());
  assert.equal(fs.statSync(dataDir).isDirectory(), true);
  assert.throws(() => normalizeLocalDataDir('\\\\server\\share\\data'));
});

test('3. isLocalAbsolutePath 与 isLocalAbsoluteExePath 纯词法校验', () => {
  assert.equal(isLocalAbsolutePath('C:\\repo\\file.txt', { platform: 'win32' }), true);
  assert.equal(isLocalAbsolutePath('\\\\?\\C:\\repo\\file.txt', { platform: 'win32' }), true);
  assert.equal(isLocalAbsolutePath('C:\\repo\\file.txt:ads', { platform: 'win32' }), false);
  assert.equal(
    isLocalAbsolutePath('C:\\repo\\file.txt:ads', { rejectAds: false, platform: 'win32' }),
    true,
  );
  assert.equal(isLocalAbsolutePath('  \\\\server\\share\\file.txt', { platform: 'win32' }), false);
  assert.equal(isLocalAbsolutePath('relative\\file.txt', { platform: 'win32' }), false);
  assert.equal(isLocalAbsolutePath('C:\\repo\0evil', { platform: 'win32' }), false);
  assert.equal(isLocalAbsolutePath('/usr/local/bin/node', { platform: 'linux' }), true);
  assert.equal(isLocalAbsolutePath('relative/file', { platform: 'linux' }), false);

  assert.equal(isLocalAbsoluteExePath('C:\\Tools\\agy.exe'), true);
  assert.equal(isLocalAbsoluteExePath('d:/bin/tool.EXE'), true);
  assert.equal(isLocalAbsoluteExePath('\\\\?\\C:\\Tools\\agy.exe'), false);
  assert.equal(isLocalAbsoluteExePath('  \\\\server\\share\\agy.exe'), false);
  assert.equal(isLocalAbsoluteExePath('\\Tools\\agy.exe'), false);
  assert.equal(isLocalAbsoluteExePath('C:\\Tools\\agy.exe:ads'), false);
  assert.equal(isLocalAbsoluteExePath('C:\\Tools\\agy.cmd'), false);
  assert.equal(isLocalAbsoluteExePath('C:\\Tools\\agy.exe\0'), false);

  assert.equal(isStrictCandidatePath('C:\\Tools\\agy.exe', 'win32'), true);
  assert.equal(isStrictCandidatePath('C:\\Tools\\agy.cmd', 'win32'), true);
  assert.equal(isStrictCandidatePath('d:/Tools/agy.bat', 'win32'), true);
  assert.equal(isStrictCandidatePath('\\\\?\\C:\\Tools\\agy.exe', 'win32'), false);
  assert.equal(isStrictCandidatePath('\\\\server\\share\\agy.exe', 'win32'), false);
  assert.equal(isStrictCandidatePath('C:\\Tools\\agy.exe:ads', 'win32'), false);
  assert.equal(isStrictCandidatePath('C:\\Tools\\agy.exe\0', 'win32'), false);
  assert.equal(isStrictCandidatePath('/usr/bin/codex', 'linux'), true);
  assert.equal(isStrictCandidatePath('bin/codex', 'linux'), false);
});

test('4. readJsonFileSafe 与 readBoundedTextFileStrict 常规有界读取（区分 missing/invalid_file/corrupt_json/too_large/binary/invalid_utf8）', (t) => {
  const tmpDir = withTempDir(t, 'ovsr-b0-json-');
  const okFile = path.join(tmpDir, 'ok.json');
  const badJsonFile = path.join(tmpDir, 'bad.json');
  const missingFile = path.join(tmpDir, 'missing.json');
  const binFile = path.join(tmpDir, 'bin.dat');
  const badUtf8File = path.join(tmpDir, 'bad-utf8.txt');
  fs.writeFileSync(okFile, '{"v":1,"items":[1,2]}', 'utf8');
  fs.writeFileSync(badJsonFile, '{not-json', 'utf8');
  fs.writeFileSync(binFile, Buffer.from([0x61, 0x00, 0x62]));
  fs.writeFileSync(badUtf8File, Buffer.from([0xff, 0xfe]));

  const okRes = readJsonFileSafe(okFile);
  assert.equal(okRes.ok, true);
  assert.deepEqual(okRes.data, { v: 1, items: [1, 2] });

  const missOptional = readJsonFileSafe(missingFile, { allowMissing: true });
  assert.equal(missOptional.ok, false);
  assert.equal(missOptional.reason, 'missing');

  const missRequired = readJsonFileSafe(missingFile, { allowMissing: false });
  assert.equal(missRequired.ok, false);
  assert.equal(missRequired.reason, 'unreadable');

  const dirAsFile = readJsonFileSafe(tmpDir);
  assert.equal(dirAsFile.ok, false);
  assert.equal(dirAsFile.reason, 'invalid_file');

  const tooLarge = readJsonFileSafe(okFile, { maxBytes: 4 });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.reason, 'too_large');

  const corrupt = readJsonFileSafe(badJsonFile);
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.reason, 'corrupt_json');

  const unc = readJsonFileSafe('\\\\server\\share\\ok.json');
  assert.equal(unc.ok, false);

  assert.equal(readBoundedTextFileStrict({ targetPath: binFile, maxBytes: 64 }).reason, 'binary');
  assert.equal(readBoundedTextFileStrict({ targetPath: badUtf8File, maxBytes: 64 }).reason, 'invalid_utf8');
});

test('5. assertRelativeSafePath、writeJsonAtomic 与 withConfigWriteLock 常规边界', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-b0-chain-');
  const subDir = path.join(tmpDir, 'scratch', 'a');
  fs.mkdirSync(subDir, { recursive: true });

  const safe = assertRelativeSafePath('scratch/a/draft.md', tmpDir);
  assert.equal(safe.normalizedRel, 'scratch/a/draft.md');
  assert.equal(safe.resolvedPath.toLowerCase(), path.join(subDir, 'draft.md').toLowerCase());

  assert.throws(() => assertRelativeSafePath('../escape.md', tmpDir));
  assert.throws(() => assertRelativeSafePath('scratch/a/x:ads', tmpDir));
  assert.throws(() => assertRelativeSafePath('\\\\server\\share\\a', tmpDir));

  const cfgPath = path.join(tmpDir, 'cfg', 'workers.json');
  writeJsonAtomic(cfgPath, { v: 1, ok: true });
  assert.deepEqual(readJsonFileSafe(cfgPath).data, { v: 1, ok: true });

  // withConfigWriteLock 独占互斥并在结束后释放
  const res = await withConfigWriteLock(tmpDir, async () => {
    await assert.rejects(
      () => withConfigWriteLock(tmpDir, async () => 'nested'),
      (err) => err?.code === 'BUSY',
    );
    return 'first';
  });
  assert.equal(res, 'first');
  assert.equal(fs.existsSync(path.join(tmpDir, '.config-write.lock')), false);
});

test('6. realpathSafe 与 resolveTestPath：.native 展开 8.3 短名、EPERM/EACCES 回落与错误传播一致', () => {
  const shortPath = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\ovsr-demo';
  const longPath = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\ovsr-demo';

  // 普通 realpathSync 保留短名、.native 展开长名时，平台与测试底座均返回长名
  const shortVsNativeFs = {
    realpathSync: Object.assign(
      () => shortPath,
      { native: () => longPath },
    ),
  };
  assert.equal(realpathSafe(shortPath, { fsImpl: shortVsNativeFs }), longPath);
  assert.equal(resolveTestPath(shortPath, { fsImpl: shortVsNativeFs }), longPath);

  // .native 报 EPERM / EACCES 时回落纯 JS realpathSync
  for (const code of ['EPERM', 'EACCES']) {
    const fallbackFs = {
      realpathSync: Object.assign(
        () => shortPath,
        { native() { throw Object.assign(new Error(code), { code }); } },
      ),
    };
    assert.equal(realpathSafe(shortPath, { fsImpl: fallbackFs }), shortPath, `${code} 应回落 realpathSync`);
    assert.equal(resolveTestPath(shortPath, { fsImpl: fallbackFs }), shortPath, `${code} 下测试路径助手应回落 realpathSync`);
  }

  // 非 EPERM/EACCES 错误：realpathSafe 向外传播，resolveTestPath 捕获并回落 path.resolve
  const enoentFs = {
    realpathSync: Object.assign(
      () => { throw new Error('不应回落普通 realpathSync'); },
      { native() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } },
    ),
  };
  assert.throws(() => realpathSafe(shortPath, { fsImpl: enoentFs }), (err) => err?.code === 'ENOENT');
  assert.equal(resolveTestPath(shortPath, { fsImpl: enoentFs }), path.resolve(shortPath));

  // 普通 realpathSync（无 .native）抛错时同样传播 / 回落
  const noNativeErrFs = {
    realpathSync() { throw Object.assign(new Error('EIO'), { code: 'EIO' }); },
  };
  assert.throws(() => realpathSafe(shortPath, { fsImpl: noNativeErrFs }), (err) => err?.code === 'EIO');
  assert.equal(resolveTestPath(shortPath, { fsImpl: noNativeErrFs }), path.resolve(shortPath));
});

test('7. trimIncompleteUtf8Tail 严格 RFC 3629 边界与 totalBytes=Infinity 流式截断', () => {
  const utf8Sample = Buffer.from('a汉', 'utf8');
  const cases = [
    [utf8Sample, 2, 4, 1],
    [utf8Sample, 3, 4, 1],
    [utf8Sample, 4, 4, 4],
    [Buffer.from([0x61, 0xc0]), 2, 10, 2],
    [Buffer.from([0x61, 0xf5]), 2, 10, 2],
    [Buffer.from([0x61, 0xe0, 0x80]), 3, 10, 3],
    [Buffer.from([0x61, 0xed, 0xa0]), 3, 10, 3],
    [Buffer.from([0x61, 0xf0, 0x80, 0x80]), 4, 10, 4],
    [Buffer.from([0x61, 0xf4, 0x90]), 3, 10, 3],
    [Buffer.from([0x61, 0xf0, 0x90]), 3, 4, 3],
    [Buffer.from([0x61, 0xf0, 0x90]), 3, 5, 1],
    // totalBytes=Infinity（未知流总长）：3/4 字节字符即使仅余 1~2 字节也应安全回退，避免残留 U+FFFD；非法前缀保留
    [Buffer.from([0x61, 0xe4]), 2, Infinity, 1],
    [Buffer.from([0x61, 0xe4, 0xb8]), 3, Infinity, 1],
    [Buffer.from([0x61, 0xf0]), 2, Infinity, 1],
    [Buffer.from([0x61, 0xf0, 0x9f]), 3, Infinity, 1],
    [Buffer.from([0x61, 0xf0, 0x9f, 0x9a]), 4, Infinity, 1],
    [Buffer.from([0x61, 0xc2]), 2, Infinity, 1],
    [Buffer.from([0x61, 0xe0, 0x80]), 3, Infinity, 3],
    [Buffer.from([0x61, 0xed, 0xa0]), 3, Infinity, 3],
    [Buffer.from([0x61, 0xf0, 0x80, 0x80]), 4, Infinity, 4],
    [Buffer.from([0x61, 0xf4, 0x90]), 3, Infinity, 3],
  ];
  for (const [buf, len, total, expected] of cases) {
    assert.equal(trimIncompleteUtf8Tail(buf, len, total), expected);
  }
});
