// 平台层 discovery / codex-exe / hermes-exe 纯可执行探测、路径解析、MSIX WindowsApps 过滤与记忆域单测（零真实 child_process）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { probeCodexExe } from '../../../src/platform/codex-exe.mjs';
import {
  discoverExecutableAsync,
  discoverExecutableSync,
  isProtectedWindowsAppsPath,
  isRunnableCandidateAsync,
  isRunnableCandidateSync,
  resolveSpawnSpec,
} from '../../../src/platform/discovery.mjs';
import {
  buildHermesExtraCandidates,
  probeHermesExe,
  probeHermesExeSync,
  resolveHermesExe,
  resolveHermesExeSync,
  resolveHermesMemoryDir,
  resolveHermesMemoryKey,
} from '../../../src/platform/hermes-exe.mjs';
import { createHermesProbeCache } from '../../../src/sidecar/workers.mjs';
import { withTempDir } from '../../support/env.mjs';

function makeWinAppsFakeFs() {
  const aliasExe = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\tool.exe';
  const protectedPaths = [
    'C:\\Program Files\\WindowsApps\\Demo.Pkg_1.0_x64__abc\\tool.exe',
    '\\\\?\\C:\\Program Files\\WindowsApps\\Demo.Pkg_1.0_x64__abc\\tool.exe',
    'C:\\Program Files (x86)\\WindowsApps\\Demo.Pkg_1.0_x86__abc\\tool.exe',
    'D:\\WindowsApps\\Demo.Pkg_1.0_x64__abc\\tool.exe',
  ];
  const junctionExe = 'C:\\Tools\\junction\\tool.exe';
  const goodExe = 'C:\\Tools\\safe\\tool.exe';
  const whereExe = 'C:\\Windows\\System32\\where.exe';
  const norm = (p) => path.win32.normalize(p).toLowerCase();
  const files = new Set([protectedPaths[0], junctionExe, goodExe, whereExe].map(norm));
  const aliasSet = new Set([norm(aliasExe)]);
  const realMap = new Map([
    [norm(junctionExe), '\\\\?\\C:\\Program Files\\WindowsApps\\Demo.Pkg_1.0_x64__abc\\tool.exe'],
    [norm(goodExe), goodExe],
  ]);

  const fakeFs = {
    statSync(p) {
      const k = norm(p);
      if (aliasSet.has(k)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (files.has(k)) return { isFile: () => true, isDirectory: () => false };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    lstatSync(p) {
      const k = norm(p);
      if (aliasSet.has(k)) return { isFile: () => false, isDirectory: () => false };
      return fakeFs.statSync(p);
    },
    realpathSync: Object.assign(
      (p) => {
        const k = norm(p);
        if (aliasSet.has(k)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return realMap.get(k) ?? p;
      },
      {
        native(p) {
          const k = norm(p);
          if (aliasSet.has(k)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          if (k === norm(goodExe)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
          return realMap.get(k) ?? p;
        },
      },
    ),
    realpath: {
      native(p, cb) {
        const k = norm(p);
        if (aliasSet.has(k)) return queueMicrotask(() => cb(Object.assign(new Error('EACCES'), { code: 'EACCES' })));
        if (k === norm(goodExe)) return queueMicrotask(() => cb(Object.assign(new Error('EPERM'), { code: 'EPERM' })));
        queueMicrotask(() => cb(null, realMap.get(k) ?? p));
      },
    },
    promises: {
      stat: async (p) => fakeFs.statSync(p),
      lstat: async (p) => fakeFs.lstatSync(p),
      realpath: async (p) => {
        const k = norm(p);
        if (aliasSet.has(k)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return realMap.get(k) ?? p;
      },
    },
  };

  return { aliasExe, protectedPaths, junctionExe, goodExe, norm, aliasSet, realMap, fakeFs };
}

test('1. discovery.mjs 兼容 Scoop / .cmd 转义规则、WindowsApps 目录排除与 windows-arm64 Codex 探测', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-disc-');
  const scoopShim = path.join(tmpDir, 'scoop', 'shims', 'agy.cmd');
  fs.mkdirSync(path.dirname(scoopShim), { recursive: true });
  fs.writeFileSync(scoopShim, '@echo off\n', 'utf8');
  const hit = discoverExecutableSync({
    names: ['agy'],
    env: { SCOOP: path.join(tmpDir, 'scoop'), LOCALAPPDATA: '', PATH: '' },
    platform: 'win32',
  });
  assert.equal(hit, scoopShim);

  const spec = resolveSpawnSpec(scoopShim, ['acp', '--gemini-dir', 'C:\\tmp\\g dir'], { platform: 'win32' });
  assert.equal(spec.isCmdShim, true);
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.deepEqual(spec.args.slice(0, 3), ['/d', '/s', '/c']);

  assert.throws(() => resolveSpawnSpec('C:\\bin\\git.cmd', ['status\necho bad'], { platform: 'win32' }), /换行|空字节/);
  assert.throws(() => resolveSpawnSpec('C:\\bin\\git.cmd', ['a\rb'], { platform: 'win32' }), /换行|空字节/);
  assert.throws(() => resolveSpawnSpec('C:\\bin\\"bad".cmd', [], { platform: 'win32' }), /双引号/);
  assert.throws(() => resolveSpawnSpec('C:\\bin\\git.cmd', ['say "a&calc"'], { platform: 'win32' }), /双引号/);

  // WindowsApps 兜底 lstat 必须排除目录
  const fakeWinAppsDirFs = {
    statSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); },
    lstatSync: () => ({ isDirectory: () => true, isFile: () => false }),
  };
  assert.equal(
    isRunnableCandidateSync('C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\subdir', {
      fsImpl: fakeWinAppsDirFs,
      platform: 'win32',
    }),
    false,
  );

  // windows-arm64 Codex 扩展位发现
  const armExe = path.join(tmpDir, '.vscode', 'extensions', 'openai.chatgpt-1.0.0', 'bin', 'windows-arm64', 'codex.exe');
  fs.mkdirSync(path.dirname(armExe), { recursive: true });
  fs.writeFileSync(armExe, 'MZ', 'utf8');
  const probe = await probeCodexExe({
    env: { USERPROFILE: tmpDir, LOCALAPPDATA: path.join(tmpDir, 'empty'), PATH: '' },
    platform: 'win32',
    arch: 'arm64',
    execFile: (_f, _a, _o, cb) => {
      queueMicrotask(() => cb(null, ''));
      return { kill() {} };
    },
  });
  assert.equal(probe.exe, armExe);
});

test('2. discovery 共享层 MSIX WindowsApps 过滤（explicit/extra/PATH/where/realpath）与 async 预算/AbortSignal', async () => {
  const { aliasExe, protectedPaths, junctionExe, goodExe, norm, aliasSet, realMap, fakeFs } = makeWinAppsFakeFs();
  for (const p of protectedPaths) {
    assert.equal(isProtectedWindowsAppsPath(p, 'win32'), true, p);
  }
  assert.equal(isProtectedWindowsAppsPath(aliasExe, 'win32'), false);
  assert.equal(isProtectedWindowsAppsPath(protectedPaths[0], 'linux'), false);

  assert.equal(isRunnableCandidateSync(protectedPaths[0], { fsImpl: fakeFs, platform: 'win32' }), false);
  assert.equal(isRunnableCandidateSync(junctionExe, { fsImpl: fakeFs, platform: 'win32' }), false);
  assert.equal(isRunnableCandidateSync(aliasExe, { fsImpl: fakeFs, platform: 'win32' }), true);
  assert.equal(isRunnableCandidateSync(goodExe, { fsImpl: fakeFs, platform: 'win32' }), true);
  assert.equal(await isRunnableCandidateAsync(junctionExe, { fsImpl: fakeFs, platform: 'win32' }), false);
  assert.equal(await isRunnableCandidateAsync(aliasExe, { fsImpl: fakeFs, platform: 'win32' }), true);
  assert.equal(await isRunnableCandidateAsync(goodExe, { fsImpl: fakeFs, platform: 'win32' }), true);

  const syncHit = discoverExecutableSync({
    names: ['tool'],
    explicitPath: protectedPaths[0],
    extraCandidates: [junctionExe],
    env: { PATH: path.win32.dirname(protectedPaths[0]), SYSTEMROOT: 'C:\\Windows' },
    fsImpl: fakeFs,
    platform: 'win32',
    spawnSyncFn: () => ({ status: 0, stdout: `${protectedPaths[0]}\r\n${junctionExe}\r\n${goodExe}\r\n` }),
  });
  assert.equal(syncHit, goodExe);

  const asyncHit = await discoverExecutableAsync({
    names: ['tool'],
    explicitPath: junctionExe,
    extraCandidates: [protectedPaths[0]],
    env: { PATH: '', SYSTEMROOT: 'C:\\Windows' },
    fsImpl: fakeFs,
    platform: 'win32',
    execFileFn: (_exe, _args, _opts, cb) => {
      queueMicrotask(() => cb(null, `${protectedPaths[0]}\r\n${aliasExe}\r\n`));
      return { kill() {} };
    },
  });
  assert.equal(asyncHit, aliasExe);

  let killCalls = 0;
  const startedAt = Date.now();
  const timedOutHit = await discoverExecutableAsync({
    names: ['missing-tool'],
    env: { PATH: '', SYSTEMROOT: 'C:\\Windows' },
    fsImpl: fakeFs,
    platform: 'win32',
    totalTimeoutMs: 40,
    execFileFn: () => ({
      kill() {
        killCalls += 1;
        return true;
      },
    }),
  });
  assert.equal(timedOutHit, null);
  assert.equal(killCalls, 1, '预算耗尽应立即终止 where.exe 子进程');
  assert.ok(Date.now() - startedAt < 2_000, '超时退出过慢');

  let abortKills = 0;
  const ac = new AbortController();
  const abortTask = discoverExecutableAsync({
    names: ['missing-tool'],
    env: { PATH: '', SYSTEMROOT: 'C:\\Windows' },
    fsImpl: fakeFs,
    platform: 'win32',
    signal: ac.signal,
    execFileFn: () => {
      queueMicrotask(() => ac.abort());
      return {
        kill() {
          abortKills += 1;
          return true;
        },
      };
    },
  });
  assert.equal(await abortTask, null);
  assert.equal(abortKills, 1);

  // Node 22 仿真：native / promises realpath 报 EACCES，仅普通异步 fs.realpath 能解开 Junction
  let promiseRealpathCalls = 0;
  let callbackRealpathCalls = 0;
  const node22Fs = {
    statSync: fakeFs.statSync,
    lstatSync: fakeFs.lstatSync,
    realpathSync: Object.assign(
      (p) => {
        const k = norm(p);
        if (aliasSet.has(k)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return realMap.get(k) ?? p;
      },
      { native() { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } },
    ),
    realpath: Object.assign(
      (p, cb) => {
        callbackRealpathCalls += 1;
        const k = norm(p);
        if (aliasSet.has(k)) return queueMicrotask(() => cb(Object.assign(new Error('EACCES'), { code: 'EACCES' })));
        queueMicrotask(() => cb(null, realMap.get(k) ?? p));
      },
      { native(_p, cb) { queueMicrotask(() => cb(Object.assign(new Error('EACCES'), { code: 'EACCES' }))); } },
    ),
    promises: {
      stat: async (p) => fakeFs.statSync(p),
      lstat: async (p) => fakeFs.lstatSync(p),
      realpath: async () => {
        promiseRealpathCalls += 1;
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    },
  };
  assert.equal(await isRunnableCandidateAsync(junctionExe, { fsImpl: node22Fs, platform: 'win32' }), false);
  assert.equal(promiseRealpathCalls, 0, '存在 realpath.native 时不应重复调用同源 promises.realpath');
  assert.ok(callbackRealpathCalls >= 1, 'native realpath 报 EACCES 后应回落普通异步 fs.realpath');
  assert.equal(await isRunnableCandidateAsync(aliasExe, { fsImpl: node22Fs, platform: 'win32' }), true);
  assert.equal(
    await discoverExecutableAsync({
      names: ['tool'],
      explicitPath: junctionExe,
      extraCandidates: [goodExe],
      env: { PATH: '', SYSTEMROOT: 'C:\\Windows' },
      fsImpl: node22Fs,
      platform: 'win32',
    }),
    goodExe,
  );

  // 普通异步 fs.realpath 挂起仍受 totalTimeoutMs 预算约束
  let hangRealpathStop = null;
  const hangRealpathFs = {
    promises: {
      stat: async () => ({ isFile: () => true, isDirectory: () => false }),
      lstat: async () => ({ isFile: () => true, isDirectory: () => false }),
    },
    realpath: Object.assign(
      () => {},
      { native(_p, cb) { queueMicrotask(() => cb(Object.assign(new Error('EACCES'), { code: 'EACCES' }))); } },
    ),
  };
  const hangRealpathStart = Date.now();
  assert.equal(
    await isRunnableCandidateAsync(junctionExe, {
      fsImpl: hangRealpathFs,
      platform: 'win32',
      timeoutMs: 30,
      onTimeout: (info) => { hangRealpathStop = info; },
    }),
    false,
  );
  assert.equal(hangRealpathStop?.timedOut, true);
  assert.ok(Date.now() - hangRealpathStart < 500);

  // 慢 stat / lstat / access 受预算约束，仅传 AbortSignal 不误触发 1ms 超时
  const slowStatFs = {
    promises: {
      stat: () => new Promise((resolve) => setTimeout(() => resolve({ isFile: () => true }), 200)),
      lstat: () => new Promise((resolve) => setTimeout(() => resolve({ isFile: () => true }), 200)),
      access: () => new Promise((resolve) => setTimeout(resolve, 200)),
      realpath: async (p) => p,
    },
  };
  let statStop = null;
  const slowStatStart = Date.now();
  assert.equal(
    await discoverExecutableAsync({
      names: ['tool'],
      extraCandidates: [goodExe],
      env: { PATH: '', SYSTEMROOT: 'C:\\Windows' },
      fsImpl: slowStatFs,
      platform: 'win32',
      totalTimeoutMs: 25,
      onTimeout: (info) => { statStop = info; },
    }),
    null,
  );
  assert.deepEqual(statStop, { timedOut: true, aborted: false });
  assert.ok(Date.now() - slowStatStart < 150);

  let signalOnlyStop = null;
  const sigOnlyAc = new AbortController();
  assert.equal(
    await isRunnableCandidateAsync('/usr/local/bin/tool', {
      fsImpl: {
        promises: {
          stat: async () => {
            await new Promise((resolve) => setTimeout(resolve, 15));
            return { isFile: () => true };
          },
          access: async () => {},
        },
      },
      platform: 'linux',
      signal: sigOnlyAc.signal,
      onTimeout: (info) => { signalOnlyStop = info; },
    }),
    true,
  );
  assert.equal(signalOnlyStop, null);

  let missStop = null;
  assert.equal(
    await discoverExecutableAsync({
      names: ['missing-tool'],
      env: { PATH: '', SYSTEMROOT: 'C:\\Windows' },
      fsImpl: fakeFs,
      platform: 'win32',
      totalTimeoutMs: 500,
      onTimeout: (info) => { missStop = info; },
      execFileFn: (_exe, _args, _opts, cb) => {
        queueMicrotask(() => cb(Object.assign(new Error('not found'), { code: 1 }), ''));
        return { kill() {} };
      },
    }),
    null,
  );
  assert.equal(missStop, null);

  let timeoutStop = null;
  await discoverExecutableAsync({
    names: ['missing-tool'],
    env: { PATH: '', SYSTEMROOT: 'C:\\Windows' },
    fsImpl: fakeFs,
    platform: 'win32',
    totalTimeoutMs: 25,
    onTimeout: (info) => { timeoutStop = info; },
    execFileFn: () => ({ kill() { return true; } }),
  });
  assert.deepEqual(timeoutStop, { timedOut: true, aborted: false });

  let abortStop = null;
  const abortOnlyAc = new AbortController();
  await discoverExecutableAsync({
    names: ['missing-tool'],
    env: { PATH: '', SYSTEMROOT: 'C:\\Windows' },
    fsImpl: fakeFs,
    platform: 'win32',
    signal: abortOnlyAc.signal,
    onTimeout: (info) => { abortStop = info; },
    execFileFn: () => {
      queueMicrotask(() => abortOnlyAc.abort());
      return { kill() { return true; } };
    },
  });
  assert.deepEqual(abortStop, { timedOut: false, aborted: true });
});

test('3. platform/hermes-exe：缺 CLI 诚实返回、HERMES_CLI_PATH/PATH 探测与四档 memoryScope 隔离', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-hermes-exe-');
  const emptyEnv = { PATH: '', USERPROFILE: path.join(tmpDir, 'user'), LOCALAPPDATA: path.join(tmpDir, 'local') };
  const missingAsync = await probeHermesExe({ env: emptyEnv, spawnSyncFn: () => ({ status: 1, stdout: '' }) });
  assert.deepEqual(missingAsync, {
    available: false,
    exe: null,
    reason: 'executable_not_found',
    warnings: ['hermes_not_installed'],
  });
  const missingSync = probeHermesExeSync({ env: emptyEnv, spawnSyncFn: () => ({ status: 1, stdout: '' }) });
  assert.deepEqual(missingSync, missingAsync);

  const binDir = path.join(tmpDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const fakeExe = path.join(binDir, process.platform === 'win32' ? 'hermes.cmd' : 'hermes');
  fs.writeFileSync(fakeExe, '@echo off\r\n', 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(fakeExe, 0o755);

  const viaEnv = await resolveHermesExe({ env: { HERMES_CLI_PATH: fakeExe, PATH: '' } });
  assert.equal(viaEnv, fakeExe);
  const viaPath = resolveHermesExeSync({ env: { PATH: binDir, PATHEXT: '.CMD;.EXE' } });
  assert.equal(viaPath.toLowerCase(), fakeExe.toLowerCase());

  const dataDir = path.join(tmpDir, 'plugin-data');
  const rRun1 = resolveHermesMemoryDir({ dataDir, memoryScope: 'run', runId: 'r1', ensureDir: true });
  const rRun2 = resolveHermesMemoryDir({ dataDir, memoryScope: 'run', runId: 'r2' });
  const rCaseA = resolveHermesMemoryDir({ dataDir, memoryScope: 'case', caseId: 'c1', memberId: 'm1' });
  const rCaseB = resolveHermesMemoryDir({ dataDir, memoryScope: 'case', caseId: 'c1', memberId: 'm2' });
  const rProj1 = resolveHermesMemoryDir({ dataDir, memoryScope: 'project', projectKey: 'a/b' });
  const rProj2 = resolveHermesMemoryDir({ dataDir, memoryScope: 'project', projectKey: 'a_b' });
  const rWorker = resolveHermesMemoryDir({ dataDir, memoryScope: 'worker', workerId: 'custom-hermes-1' });

  assert.equal(fs.existsSync(rRun1.hermesHome), true);
  const kCaseA = resolveHermesMemoryKey({ memoryScope: 'case', caseId: 'c1', memberId: 'm1' });
  assert.equal(kCaseA.memoryKey, rCaseA.memoryKey);
  assert.equal(kCaseA.memoryScope, 'case');
  assert.equal(fs.existsSync(rCaseA.hermesHome), false);
  const allHomes = [rRun1, rRun2, rCaseA, rCaseB, rProj1, rProj2, rWorker].map((x) => x.hermesHome.toLowerCase());
  assert.equal(new Set(allHomes).size, allHomes.length, '全部隔离目录必须互不重叠');
  const allKeys = [rRun1, rRun2, rCaseA, rCaseB, rProj1, rProj2, rWorker].map((x) => x.memoryKey);
  assert.equal(new Set(allKeys).size, allKeys.length, '全部 memoryKey 必须互不重叠');
  assert.ok(allHomes.every((h) => h.startsWith(path.join(dataDir, 'hermes').toLowerCase())));
  assert.throws(() => resolveHermesMemoryDir({ dataDir, memoryScope: 'invalid' }), /memoryScope/);
  assert.throws(() => resolveHermesMemoryKey({ memoryScope: 'invalid' }), /memoryScope/);
});

test('4. hermes-exe：大小写不敏感读取 APPDATA/HOME 并下传 totalTimeoutMs/signal 中止 where.exe 与缓存超时回归', async () => {
  const winCands = buildHermesExtraCandidates({ appdata: 'D:\\RoamingDemo', userprofile: 'D:\\UserDemo' }, { platform: 'win32' });
  assert.ok(winCands.some((p) => p.toLowerCase() === 'd:\\roamingdemo\\npm\\hermes.cmd'));

  const posixCands = buildHermesExtraCandidates({ home: '/opt/demo-home' }, { platform: 'linux' });
  assert.ok(posixCands.includes(path.join('/opt/demo-home', '.hermes', 'bin', 'hermes')));
  assert.ok(posixCands.includes(path.join('/opt/demo-home', '.local', 'bin', 'hermes')));

  let killed = 0;
  const fakeWinFs = {
    promises: {
      stat: async (p) => {
        if (String(p).toLowerCase().endsWith('\\system32\\where.exe')) {
          return { isFile: () => true, isDirectory: () => false };
        }
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      lstat: async (p) => fakeWinFs.promises.stat(p),
      realpath: async (p) => p,
    },
  };
  const res = await probeHermesExe({
    env: { PATH: '', USERPROFILE: '', LOCALAPPDATA: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: fakeWinFs,
    totalTimeoutMs: 30,
    execFileFn: () => ({
      kill() {
        killed += 1;
        return true;
      },
    }),
  });
  assert.deepEqual(res, {
    available: false,
    exe: null,
    reason: 'ETIMEDOUT',
    warnings: ['hermes_probe_failed'],
  });
  assert.equal(killed, 1);

  const missRes = await probeHermesExe({
    env: { PATH: '', USERPROFILE: '', LOCALAPPDATA: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: fakeWinFs,
    totalTimeoutMs: 500,
    execFileFn: (_exe, _args, _opts, cb) => {
      queueMicrotask(() => cb(Object.assign(new Error('not found'), { code: 1 }), ''));
      return { kill() {} };
    },
  });
  assert.deepEqual(missRes, {
    available: false,
    exe: null,
    reason: 'executable_not_found',
    warnings: ['hermes_not_installed'],
  });

  const slowStatFs = {
    promises: {
      stat: () => new Promise((resolve) => setTimeout(() => resolve({ isFile: () => true }), 200)),
      lstat: () => new Promise((resolve) => setTimeout(() => resolve({ isFile: () => true }), 200)),
      realpath: async (p) => p,
    },
  };
  const slowStart = Date.now();
  const slowStatRes = await probeHermesExe({
    env: { PATH: 'C:\\SlowBin', USERPROFILE: '', LOCALAPPDATA: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: slowStatFs,
    totalTimeoutMs: 25,
  });
  assert.deepEqual(slowStatRes, {
    available: false,
    exe: null,
    reason: 'ETIMEDOUT',
    warnings: ['hermes_probe_failed'],
  });
  assert.ok(Date.now() - slowStart < 150);

  // 经真实 createHermesProbeCache 反复注入挂起 where.exe：绝不把超时误判为 executable_not_found
  for (let i = 0; i < 12; i += 1) {
    let runKills = 0;
    const cache = createHermesProbeCache({
      env: { PATH: '', USERPROFILE: '', LOCALAPPDATA: '', SYSTEMROOT: 'C:\\Windows' },
      probeTimeoutMs: 15,
      probeHermes: (opts) => probeHermesExe({
        ...opts,
        platform: 'win32',
        fsImpl: fakeWinFs,
        execFileFn: () => ({
          kill() {
            runKills += 1;
            return true;
          },
        }),
      }),
    });
    const cachedRes = await cache.probe();
    assert.deepEqual(cachedRes, {
      hermesAvailable: false,
      hermesReason: 'ETIMEDOUT',
      hermesWarnings: ['hermes_probe_failed'],
    });
    assert.equal(runKills, 1);
  }
});
