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
  const prevAgyExe = process.env.AGY_EXE;
  const prevLocalAppData = process.env.LOCALAPPDATA;
  const prevSystemRoot = process.env.SystemRoot;
  t.after(() => {
    clearAgyExeCache();
    if (prevAgyExe === undefined) delete process.env.AGY_EXE;
    else process.env.AGY_EXE = prevAgyExe;
    if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocalAppData;
    if (prevSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = prevSystemRoot;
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
});
