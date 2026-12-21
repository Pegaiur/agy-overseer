// 基础模块单元测试：primitives.mjs、fs-security v3.0 常规 I/O 原语与 agy-exe.mjs（src/shared/salon.mjs 已于 v4 退役）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as sharedPrimitives from '../../src/shared/primitives.mjs';
import {
  assertRelativeSafePath,
  isLocalAbsoluteExePath,
  isLocalAbsolutePath,
  readBoundedTextFileStrict,
  readJsonFileSafe,
  realpathSafe,
  resolveRealLocalDir,
  withConfigWriteLock,
  writeJsonAtomic,
} from '../../src/platform/fs-security.mjs';
import {
  clearAgyExeCache,
  findConfigOption,
  flattenOptionChoices,
  resolveAgyExe,
  resolveAgyExeSync,
} from '../../src/platform/agy-exe.mjs';

test('1. src/shared/primitives.mjs 零 Node 依赖，原语、常量与脱敏口径完整', () => {
  const src = fs.readFileSync(new URL('../../src/shared/primitives.mjs', import.meta.url), 'utf8');
  assert.equal(/node:|process\.env/.test(src), false);

  const {
    MAX_FROZEN_ADDED_FILE_BYTES,
    RESERVED_WIN_NAMES,
    SAFE_MODEL_DISPLAY_RE,
    isHighSurrogate,
    isNetworkPath,
    isPlainObject,
    isSameOrAncestorWin,
    pickNonEmptyString,
    redactSensitiveText,
  } = sharedPrimitives;

  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject(Object.create(null)), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject(new Date()), false);
  class Sample {}
  assert.equal(isPlainObject(new Sample()), false);

  assert.equal(Object.isFrozen(RESERVED_WIN_NAMES), true);
  for (const name of ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM9', 'LPT1', 'LPT9']) {
    assert.equal(RESERVED_WIN_NAMES.has(name), true);
  }
  assert.equal(RESERVED_WIN_NAMES.size, 22);

  assert.equal(isNetworkPath('\\\\server\\share\\a'), true);
  assert.equal(isNetworkPath('\\\\?\\UNC\\server\\share'), true);
  assert.equal(isNetworkPath('\\\\.\\Pipe\\x'), true);
  assert.equal(isNetworkPath('\\\\?\\C:\\repo\\file.js'), false);
  assert.equal(isNetworkPath('C:\\repo\\file.js'), false);

  assert.equal(isHighSurrogate(0xd83d), true);
  assert.equal(isHighSurrogate(0xde00), false);
  assert.equal(isHighSurrogate(0x0041), false);

  assert.equal(pickNonEmptyString('', '   ', null, '  hit  ', 'other'), 'hit');
  assert.equal(pickNonEmptyString('', undefined, 123), null);

  assert.equal(isSameOrAncestorWin('C:\\', 'c:\\repo\\a'), true);
  assert.equal(isSameOrAncestorWin('C:\\repo', 'c:\\REPO\\sub'), true);
  assert.equal(isSameOrAncestorWin('C:\\repo', 'C:\\repo2\\sub'), false);
  assert.equal(isSameOrAncestorWin('C:\\repo', 'C:\\repo'), true);

  assert.equal(MAX_FROZEN_ADDED_FILE_BYTES, 1024 * 1024);
  assert.equal(SAFE_MODEL_DISPLAY_RE.test('gpt-5.4-codex'), true);
  assert.equal(SAFE_MODEL_DISPLAY_RE.test('org/model:v1@2026'), true);
  assert.equal(SAFE_MODEL_DISPLAY_RE.test('bad model\n'), false);

  const sample = [
    'hdr=Bearer abcdef123456\0',
    'openai=sk-1234567890abcdef',
    'google=AIzaSyAbCdEfGhIjKlMnOpQr',
    'ANTIGRAVITY_CSRF_TOKEN=supersecretvalue',
    'ANTIGRAVITY_API_KEY: "anothersecret"',
    'api_key=rawkeyvalue password=hunter2',
  ].join('\n');
  const redacted = redactSensitiveText(sample);
  assert.equal(redacted.includes('\0'), false);
  assert.equal(redacted.includes('\n'), true);
  for (const leaked of [
    'abcdef123456',
    'sk-1234567890abcdef',
    'AIzaSyAbCdEfGhIjKlMnOpQr',
    'supersecretvalue',
    'anothersecret',
    'rawkeyvalue',
    'hunter2',
  ]) {
    assert.equal(redacted.includes(leaked), false, `敏感串未被脱敏: ${leaked}`);
  }
  assert.match(redacted, /Bearer \[REDACTED\]/);
  assert.match(redacted, /ANTIGRAVITY_CSRF_TOKEN=\[REDACTED\]/);

  // 确认带 /g 状态的正则常量不再导出
  for (const name of [
    'BEARER_TOKEN_RE',
    'SK_API_KEY_RE',
    'AIZA_API_KEY_RE',
    'ANTIGRAVITY_ENV_SECRET_RE',
    'ANTIGRAVITY_COLON_SECRET_RE',
    'SECRET_KV_RE',
  ]) {
    assert.equal(Object.hasOwn(sharedPrimitives, name), false, `不应导出有状态正则: ${name}`);
  }
});

test('2. fs-security.mjs 新增 isLocalAbsolutePath 与 isLocalAbsoluteExePath 纯词法校验', () => {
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
});

test('3. readJsonFileSafe 与 readBoundedTextFileStrict 常规有界读取（区分 missing/invalid_file/corrupt_json/too_large/binary/invalid_utf8）', () => {
  const tmpDir = fs.mkdtempSync(path.join(realpathSafe(os.tmpdir()), 'ovsr-b0-json-'));
  try {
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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. assertRelativeSafePath、resolveRealLocalDir、writeJsonAtomic 与 withConfigWriteLock 常规边界', async () => {
  const tmpDir = fs.mkdtempSync(path.join(realpathSafe(os.tmpdir()), 'ovsr-b0-chain-'));
  try {
    const subDir = path.join(tmpDir, 'scratch', 'a');
    fs.mkdirSync(subDir, { recursive: true });

    const real = resolveRealLocalDir(subDir);
    assert.equal(real.ok, true);
    assert.equal(real.path.toLowerCase(), subDir.toLowerCase());

    assert.equal(resolveRealLocalDir('\\\\server\\share\\x').reason, 'network');
    assert.equal(resolveRealLocalDir(path.join(tmpDir, 'missing')).reason, 'missing');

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
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. src/platform/agy-exe.mjs 统一同步/异步定位、单飞缓存、NoDefaultCurrentDirectoryInExePath 与选项解析', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(realpathSafe(os.tmpdir()), 'ovsr-b0-agy-'));
  const prevAgyExe = process.env.AGY_EXE;
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevSystemRoot = process.env.SystemRoot;
  try {
    const exeA = path.join(tmpDir, 'agy-a.exe');
    const exeB = path.join(tmpDir, 'agy-b.exe');
    const localInstall = path.join(tmpDir, 'localappdata', 'agy', 'bin', 'agy.exe');
    const fakeWhere = path.join(tmpDir, 'System32', 'where.exe');
    const emptySysRoot = path.join(tmpDir, 'empty-sysroot');
    fs.mkdirSync(path.dirname(localInstall), { recursive: true });
    fs.mkdirSync(path.dirname(fakeWhere), { recursive: true });
    fs.mkdirSync(emptySysRoot, { recursive: true });
    fs.writeFileSync(exeA, 'stub', 'utf8');
    fs.writeFileSync(exeB, 'stub', 'utf8');
    fs.writeFileSync(localInstall, 'stub', 'utf8');
    fs.writeFileSync(fakeWhere, 'stub', 'utf8');

    // AGY_EXE 优先
    assert.equal(
      resolveAgyExeSync({ env: { AGY_EXE: exeA }, platform: 'win32' }),
      exeA,
    );

    // 非 Windows 分支接受 POSIX 绝对路径并拒绝相对/网络路径
    const posixFs = {
      lstatSync: (p) =>
        String(p) === '/usr/local/bin/agy'
          ? { isSymbolicLink: () => false, isFile: () => true }
          : (() => { throw new Error('ENOENT'); })(),
      realpathSync: (p) => String(p),
    };
    assert.equal(
      resolveAgyExeSync({ env: { AGY_EXE: '/usr/local/bin/agy' }, fsImpl: posixFs, platform: 'linux' }),
      '/usr/local/bin/agy',
    );
    assert.equal(
      resolveAgyExeSync({ env: { AGY_EXE: 'relative/agy' }, fsImpl: posixFs, platform: 'linux' }),
      null,
    );
    assert.equal(
      resolveAgyExeSync({ env: { AGY_EXE: '//server/share/agy' }, fsImpl: posixFs, platform: 'linux' }),
      null,
    );

    // LOCALAPPDATA 候选命中
    assert.equal(
      resolveAgyExeSync({
        env: { LOCALAPPDATA: path.join(tmpDir, 'localappdata') },
        platform: 'win32',
      }),
      localInstall,
    );

    // where.exe 回落且携带 NoDefaultCurrentDirectoryInExePath: '1'
    let capturedEnv = null;
    const foundByWhere = resolveAgyExeSync({
      env: { LOCALAPPDATA: '', SystemRoot: tmpDir },
      platform: 'win32',
      spawnSyncFn: (_exe, args, opts) => {
        capturedEnv = opts.env;
        assert.deepEqual(args, ['agy']);
        return { status: 0, stdout: `${exeB}\r\n` };
      },
    });
    assert.equal(foundByWhere, exeB);
    assert.equal(capturedEnv.NoDefaultCurrentDirectoryInExePath, '1');

    // v3 discovery.mjs 放行合法符号链接目标（以可运行为准）
    const origLstat = fs.lstatSync;
    const symFs = {
      statSync: (p) => fs.statSync(p),
      lstatSync: (p) =>
        String(p) === exeA
          ? { isSymbolicLink: () => true, isFile: () => true }
          : origLstat.call(fs, p),
      realpathSync: fs.realpathSync,
    };
    assert.equal(
      resolveAgyExeSync({ env: { AGY_EXE: exeA, LOCALAPPDATA: '' }, fsImpl: symFs, platform: 'win32' }),
      exeA,
    );

    // 异步默认宿主并发单飞：spy 验证并发调用仅触发单次底层探测
    clearAgyExeCache();
    process.env.AGY_EXE = exeA;
    process.env.LOCALAPPDATA = path.join(tmpDir, 'localappdata');
    process.env.SystemRoot = emptySysRoot;
    const origPromiseStat = fs.promises.stat;
    let exeAStatCalls = 0;
    const singleFlightSpy = t.mock.method(fs.promises, 'stat', async (p, ...rest) => {
      if (String(p).toLowerCase() === exeA.toLowerCase()) {
        exeAStatCalls += 1;
        await new Promise((resolve) => setImmediate(resolve));
      }
      return origPromiseStat.call(fs.promises, p, ...rest);
    });
    try {
      const [r1, r2] = await Promise.all([resolveAgyExe(), resolveAgyExe()]);
      assert.equal(r1, exeA);
      assert.equal(r2, exeA);
      assert.equal(exeAStatCalls, 1);
    } finally {
      singleFlightSpy.mock.restore();
    }

    // 删除 exeA 且清空 AGY_EXE，验证 cachedAgyExe 失效后重新定位到 LOCALAPPDATA 候选
    fs.unlinkSync(exeA);
    delete process.env.AGY_EXE;
    const r3 = await resolveAgyExe();
    assert.equal(r3, localInstall);

    // 并发执行默认宿主 throwOnMissing: false/true，验证单飞共享且互不污染
    const prevPath = process.env.PATH;
    const prevUserProfile = process.env.USERPROFILE;
    const prevScoop = process.env.SCOOP;
    clearAgyExeCache();
    delete process.env.AGY_EXE;
    process.env.LOCALAPPDATA = '';
    process.env.USERPROFILE = '';
    process.env.SCOOP = '';
    process.env.PATH = '';
    process.env.SystemRoot = emptySysRoot;
    const missWhereExe = path.win32.join(emptySysRoot, 'System32', 'where.exe');
    let whereStatCalls = 0;
    const missSpy = t.mock.method(fs.promises, 'stat', async (p, ...rest) => {
      if (String(p).toLowerCase() === missWhereExe.toLowerCase()) {
        whereStatCalls += 1;
        await new Promise((resolve) => setImmediate(resolve));
      }
      return origPromiseStat.call(fs.promises, p, ...rest);
    });
    try {
      const [missNullable, missRejected] = await Promise.allSettled([
        resolveAgyExe({ throwOnMissing: false }),
        resolveAgyExe({ throwOnMissing: true }),
      ]);
      assert.equal(missNullable.status, 'fulfilled');
      assert.equal(missNullable.value, null);
      assert.equal(missRejected.status, 'rejected');
      assert.match(missRejected.reason?.message || '', /agy/);
      assert.equal(whereStatCalls, 1);
    } finally {
      missSpy.mock.restore();
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
      if (prevScoop === undefined) delete process.env.SCOOP;
      else process.env.SCOOP = prevScoop;
    }

    // findConfigOption（单键、空/非法键跳过与数组键）与 flattenOptionChoices
    const configOptions = [
      { id: '', category: undefined, options: [] },
      { id: 'model', options: [{ group: 'g', options: [{ value: 'm1' }] }, { value: 'm2' }] },
      { category: 'thought_level', currentValue: 'high', options: [] },
    ];
    assert.equal(findConfigOption(configOptions, ''), null);
    assert.equal(findConfigOption(configOptions, [null, '', undefined, 'model'])?.id, 'model');
    assert.equal(findConfigOption(configOptions, 'model')?.id, 'model');
    assert.equal(findConfigOption(configOptions, ['reasoning', 'thought_level'])?.currentValue, 'high');
    assert.equal(findConfigOption(configOptions, 'missing'), null);
    assert.deepEqual(flattenOptionChoices(configOptions[1]), [{ value: 'm1' }, { value: 'm2' }]);
  } finally {
    clearAgyExeCache();
    if (prevAgyExe === undefined) delete process.env.AGY_EXE;
    else process.env.AGY_EXE = prevAgyExe;
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    if (prevSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = prevSystemRoot;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('truncateHeadTail 保留头部上下文与尾部诊断关键字且不超长度上限/不切半代理对', () => {
  const { truncateHeadTail } = sharedPrimitives;
  assert.equal(truncateHeadTail('short', 20), 'short');
  const longErr = `[worktrees] 创建隔离 worktree 失败: ${'a/very/long/segment/'.repeat(20)}already exists (EPERM)`;
  const truncated = truncateHeadTail(longErr, 120);
  assert.ok(truncated.length <= 120);
  assert.ok(truncated.startsWith('[worktrees] 创建隔离 worktree 失败:'));
  assert.ok(truncated.includes('…'));
  assert.ok(truncated.endsWith('already exists (EPERM)'));

  const emoji = 'prefix-' + '😀'.repeat(30) + '-ENOENT';
  const emojiCut = truncateHeadTail(emoji, 30);
  assert.ok(emojiCut.length <= 30);
  assert.ok(emojiCut.endsWith('-ENOENT'));
  for (let i = 0; i < emojiCut.length; i += 1) {
    const code = emojiCut.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = emojiCut.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, '不应产生孤立高代理项');
      i += 1;
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), '不应产生孤立低代理项');
    }
  }
});
