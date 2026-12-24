// tests/unit/platform/agy-exe.test.mjs — src/platform/agy-exe.mjs 同步/异步定位、单飞缓存与选项解析单元测试。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  clearAgyExeCache,
  findConfigOption,
  flattenOptionChoices,
  resolveAgyExe,
  resolveAgyExeSync,
} from '../../../src/platform/agy-exe.mjs';
import { withTempDir } from '../../support/env.mjs';

test('src/platform/agy-exe.mjs 统一同步/异步定位、单飞缓存、NoDefaultCurrentDirectoryInExePath 与选项解析', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-b0-agy-');
  const savedEnv = new Map();
  for (const key of ['AGY_EXE', 'LOCALAPPDATA', 'SystemRoot', 'PATH', 'PATHEXT', 'USERPROFILE', 'SCOOP']) {
    savedEnv.set(key, process.env[key]);
  }
  t.after(() => {
    clearAgyExeCache();
    for (const [key, val] of savedEnv.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });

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
  assert.equal(resolveAgyExeSync({ env: { AGY_EXE: exeA }, platform: 'win32' }), exeA);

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

  // LOCALAPPDATA 候选命中（空 PATH 回落）
  assert.equal(
    resolveAgyExeSync({
      env: { LOCALAPPDATA: path.join(tmpDir, 'localappdata'), PATH: '' },
      platform: 'win32',
    }),
    localInstall,
  );

  // PATH 优先于 LOCALAPPDATA 且跳过 agy.js（同步 + 异步 + where.exe）
  const pathBinDir = path.join(tmpDir, 'path-bin');
  const pathAgyJs = path.join(pathBinDir, 'agy.js');
  const pathAgyCmd = path.join(pathBinDir, 'agy.cmd');
  const jsOnlyDir = path.join(tmpDir, 'path-js-only');
  const jsOnlyAgy = path.join(jsOnlyDir, 'agy.js');
  fs.mkdirSync(pathBinDir, { recursive: true });
  fs.mkdirSync(jsOnlyDir, { recursive: true });
  fs.writeFileSync(pathAgyJs, 'console.log("bad");\n', 'utf8');
  fs.writeFileSync(pathAgyCmd, '@echo off\r\n', 'utf8');
  fs.writeFileSync(jsOnlyAgy, 'console.log("bad");\n', 'utf8');

  const envPathPriority = {
    PATH: pathBinDir,
    PATHEXT: '.JS;.CMD;.EXE',
    LOCALAPPDATA: path.join(tmpDir, 'localappdata'),
    SystemRoot: emptySysRoot,
  };
  assert.equal(resolveAgyExeSync({ env: envPathPriority, platform: 'win32' }), pathAgyCmd);
  assert.equal(await resolveAgyExe({ env: envPathPriority, platform: 'win32', useCache: false }), pathAgyCmd);

  const envJsOnlyFallback = {
    PATH: jsOnlyDir,
    PATHEXT: '.JS;.VBS;.EXE',
    LOCALAPPDATA: path.join(tmpDir, 'localappdata'),
    SystemRoot: emptySysRoot,
  };
  assert.equal(resolveAgyExeSync({ env: envJsOnlyFallback, platform: 'win32' }), localInstall);
  assert.equal(await resolveAgyExe({ env: envJsOnlyFallback, platform: 'win32', useCache: false }), localInstall);

  // where.exe 回落且携带 NoDefaultCurrentDirectoryInExePath: '1'，同时跳过 agy.js
  let capturedEnv = null;
  const foundByWhere = resolveAgyExeSync({
    env: { LOCALAPPDATA: '', PATH: '', SystemRoot: tmpDir },
    platform: 'win32',
    spawnSyncFn: (_exe, args, opts) => {
      capturedEnv = opts.env;
      assert.deepEqual(args, ['agy']);
      return { status: 0, stdout: `${pathAgyJs}\r\n${exeB}\r\n` };
    },
  });
  assert.equal(foundByWhere, exeB);
  assert.equal(capturedEnv.NoDefaultCurrentDirectoryInExePath, '1');

  // discovery.mjs 放行合法符号链接目标（以可运行为准）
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

  // 异步默认宿主并发单飞：隔离宿主机 PATH/PATHEXT/USERPROFILE/SCOOP，spy 验证并发调用仅触发单次底层探测
  clearAgyExeCache();
  process.env.AGY_EXE = exeA;
  process.env.LOCALAPPDATA = path.join(tmpDir, 'localappdata');
  process.env.USERPROFILE = '';
  process.env.SCOOP = '';
  process.env.PATH = '';
  process.env.PATHEXT = '.EXE;.CMD;.BAT;.COM';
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

  // PATH 的 stat 抛 ETIMEDOUT 且 LOCALAPPDATA 有效时：严禁降级旧副本，诚实上报 ETIMEDOUT（非单飞 + 并发单飞 + AbortSignal）
  const slowPathDir = path.win32.join(tmpDir, 'slow-agy-path');
  const slowPathLower = path.win32.normalize(slowPathDir).toLowerCase();
  const localInstallLower = path.win32.normalize(localInstall).toLowerCase();
  const slowAgyFs = {
    promises: {
      stat: async (p) => {
        const lower = path.win32.normalize(String(p)).toLowerCase();
        if (lower.startsWith(slowPathLower)) {
          throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        }
        if (lower === localInstallLower) return { isFile: () => true, isDirectory: () => false };
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      lstat: async (p) => slowAgyFs.promises.stat(p),
      realpath: async (p) => p,
    },
  };
  const slowEnv = {
    PATH: slowPathDir,
    PATHEXT: '.EXE;.CMD;.BAT;.COM',
    LOCALAPPDATA: path.join(tmpDir, 'localappdata'),
    USERPROFILE: '',
    SCOOP: '',
    SystemRoot: emptySysRoot,
  };
  let nonCacheStop = null;
  assert.equal(
    await resolveAgyExe({
      env: slowEnv,
      fsImpl: slowAgyFs,
      platform: 'win32',
      useCache: false,
      throwOnMissing: false,
      onTimeout: (info) => { nonCacheStop = info; },
    }),
    null,
  );
  assert.deepEqual(nonCacheStop, { timedOut: true, aborted: false });
  await assert.rejects(
    () => resolveAgyExe({ env: slowEnv, fsImpl: slowAgyFs, platform: 'win32', useCache: false, throwOnMissing: true }),
    (err) => err?.code === 'ETIMEDOUT' && /agy/.test(err.message),
  );

  // AbortSignal 预中止透传 ABORTED
  const preAc = new AbortController();
  preAc.abort();
  let abortStop = null;
  await assert.rejects(
    () => resolveAgyExe({
      env: slowEnv,
      fsImpl: slowAgyFs,
      platform: 'win32',
      useCache: false,
      throwOnMissing: true,
      signal: preAc.signal,
      onTimeout: (info) => { abortStop = info; },
    }),
    (err) => err?.code === 'ABORTED' && /agy/.test(err.message),
  );
  assert.deepEqual(abortStop, { timedOut: false, aborted: true });

  // 默认宿主并发单飞共享 { exe, stopInfo }：所有并发调用方均收到 ETIMEDOUT
  clearAgyExeCache();
  delete process.env.AGY_EXE;
  process.env.LOCALAPPDATA = path.join(tmpDir, 'localappdata');
  process.env.USERPROFILE = '';
  process.env.SCOOP = '';
  process.env.PATH = slowPathDir;
  process.env.PATHEXT = '.EXE;.CMD;.BAT;.COM';
  process.env.SystemRoot = emptySysRoot;
  let sharedStop1 = null;
  let sharedStop2 = null;
  const timeoutSpy = t.mock.method(fs.promises, 'stat', async (p, ...rest) => {
    if (path.win32.normalize(String(p)).toLowerCase().startsWith(slowPathLower)) {
      await new Promise((resolve) => setImmediate(resolve));
      throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
    }
    return origPromiseStat.call(fs.promises, p, ...rest);
  });
  try {
    const [resNull, resThrow] = await Promise.allSettled([
      resolveAgyExe({ throwOnMissing: false, onTimeout: (info) => { sharedStop1 = info; } }),
      resolveAgyExe({ throwOnMissing: true, onTimeout: (info) => { sharedStop2 = info; } }),
    ]);
    assert.equal(resNull.status, 'fulfilled');
    assert.equal(resNull.value, null);
    assert.equal(resThrow.status, 'rejected');
    assert.equal(resThrow.reason?.code, 'ETIMEDOUT');
    assert.deepEqual(sharedStop1, { timedOut: true, aborted: false });
    assert.deepEqual(sharedStop2, { timedOut: true, aborted: false });
  } finally {
    timeoutSpy.mock.restore();
  }
});
