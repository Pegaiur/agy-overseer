// 平台层 discovery / codex-exe / hermes-exe 纯可执行探测、路径解析、MSIX WindowsApps 过滤与记忆域单测（零真实 child_process）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { probeCodexExe } from '../../../src/platform/codex-exe.mjs';
import {
  buildPathCandidates,
  discoverExecutableAsync,
  discoverExecutableSync,
  isProtectedWindowsAppsPath,
  isRunnableCandidateAsync,
  isRunnableCandidateSync,
  isSupportedWindowsExecutableExt,
  resolveSpawnSpec,
} from '../../../src/platform/discovery.mjs';
import {
  buildHermesExtraCandidates,
  probeHermesExe,
  probeHermesExeSync,
  resolveHermesExe,
  resolveHermesExeSync,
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

  const kRun1 = resolveHermesMemoryKey({ memoryScope: 'run', runId: 'r1' });
  const kRun2 = resolveHermesMemoryKey({ memoryScope: 'run', runId: 'r2' });
  const kCaseA = resolveHermesMemoryKey({ memoryScope: 'case', caseId: 'c1', memberId: 'm1' });
  const kCaseB = resolveHermesMemoryKey({ memoryScope: 'case', caseId: 'c1', memberId: 'm2' });
  const kProj1 = resolveHermesMemoryKey({ memoryScope: 'project', projectKey: 'a/b' });
  const kProj2 = resolveHermesMemoryKey({ memoryScope: 'project', projectKey: 'a_b' });
  const kWorker = resolveHermesMemoryKey({ memoryScope: 'worker', workerId: 'custom-hermes-1' });

  assert.equal(kCaseA.memoryScope, 'case');
  const allKeys = [kRun1, kRun2, kCaseA, kCaseB, kProj1, kProj2, kWorker].map((x) => x.memoryKey);
  assert.equal(new Set(allKeys).size, allKeys.length, '全部 memoryKey 必须互不重叠');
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

test('5. PATH 优先于默认安装位/包管理器、PATHEXT/PATH 顺序、脚本扩展名过滤、POSIX 优先与慢 PATH 诚实超时', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-hermes-prio-');
  const userHome = path.join(tmpDir, 'user-profile');
  const localAppData = path.join(tmpDir, 'local-appdata');
  const scoopDir = path.join(tmpDir, 'scoop');
  const spacedPathDir = path.join(tmpDir, 'Hermes Desktop', 'data', 'bin');
  const pathHermesExe = path.join(spacedPathDir, 'hermes.exe');
  const legacyDefaultExe = path.join(userHome, '.hermes', 'bin', 'hermes.exe');
  const scoopShimCmd = path.join(scoopDir, 'shims', 'hermes.cmd');
  const overrideExe = path.join(tmpDir, 'explicit', 'custom-hermes.exe');

  for (const file of [pathHermesExe, legacyDefaultExe, scoopShimCmd, overrideExe]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'stub', 'utf8');
  }

  const baseEnv = {
    USERPROFILE: userHome,
    LOCALAPPDATA: localAppData,
    SCOOP: scoopDir,
    PATHEXT: '.COM;.EXE;.BAT;.CMD;.VBS;.JS',
    SYSTEMROOT: path.join(tmpDir, 'empty-sysroot'),
  };
  const noWhere = () => ({ status: 1, stdout: '' });

  // 1) 带空格 PATH（含未加引号与带引号）优先于 %USERPROFILE%\.hermes\bin\hermes.exe（同步 + 异步）
  for (const pathVal of [spacedPathDir, `"${spacedPathDir}"`]) {
    const envWithPath = { ...baseEnv, PATH: pathVal };
    assert.equal(resolveHermesExeSync({ env: envWithPath, platform: 'win32', spawnSyncFn: noWhere }), pathHermesExe);
    assert.equal(await resolveHermesExe({ env: envWithPath, platform: 'win32', spawnSyncFn: noWhere }), pathHermesExe);
  }

  // 2) HERMES_CLI_PATH 最高优先（压过 PATH 与默认安装位）
  const envWithExplicit = { ...baseEnv, PATH: spacedPathDir, HERMES_CLI_PATH: overrideExe };
  assert.equal(resolveHermesExeSync({ env: envWithExplicit, platform: 'win32', spawnSyncFn: noWhere }), overrideExe);
  assert.equal(await resolveHermesExe({ env: envWithExplicit, platform: 'win32', spawnSyncFn: noWhere }), overrideExe);

  // 3) 同目录 .cmd/.exe 遵循 PATHEXT 顺序；跨目录遵循 PATH 目录顺序
  const sameDir = path.join(tmpDir, 'same-dir');
  const sameCmd = path.join(sameDir, 'hermes.cmd');
  const sameExe = path.join(sameDir, 'hermes.exe');
  const dirA = path.join(tmpDir, 'dir-a');
  const dirACmd = path.join(dirA, 'hermes.cmd');
  const dirB = path.join(tmpDir, 'dir-b');
  const dirBExe = path.join(dirB, 'hermes.exe');
  for (const file of [sameCmd, sameExe, dirACmd, dirBExe]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'stub', 'utf8');
  }
  const envCmdFirst = { ...baseEnv, PATH: sameDir, PATHEXT: '.JS;.CMD;.EXE;.VBS' };
  const envExeFirst = { ...baseEnv, PATH: sameDir, PATHEXT: '.VBS;.EXE;.CMD;.JS' };
  assert.equal(resolveHermesExeSync({ env: envCmdFirst, platform: 'win32', spawnSyncFn: noWhere }), sameCmd);
  assert.equal(await resolveHermesExe({ env: envCmdFirst, platform: 'win32', spawnSyncFn: noWhere }), sameCmd);
  assert.equal(resolveHermesExeSync({ env: envExeFirst, platform: 'win32', spawnSyncFn: noWhere }), sameExe);
  assert.equal(await resolveHermesExe({ env: envExeFirst, platform: 'win32', spawnSyncFn: noWhere }), sameExe);

  const envCrossDir = { ...baseEnv, PATH: `${dirA};${dirB}`, PATHEXT: '.EXE;.CMD' };
  assert.equal(resolveHermesExeSync({ env: envCrossDir, platform: 'win32', spawnSyncFn: noWhere }), dirACmd);
  assert.equal(await resolveHermesExe({ env: envCrossDir, platform: 'win32', spawnSyncFn: noWhere }), dirACmd);

  // 4) 跳过 PATH / where.exe / 带扩展名裸命令中的 .js/.vbs/无扩展名；放行裸命令 hermes.cmd 与含分隔符显式绝对路径
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\hermes.exe', 'win32'), true);
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\hermes.CMD', 'win32'), true);
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\hermes.bat', 'win32'), true);
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\hermes.com', 'win32'), true);
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\hermes.js', 'win32'), false);
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\hermes.vbs', 'win32'), false);
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\hermes', 'win32'), false);
  assert.equal(isSupportedWindowsExecutableExt('/usr/bin/hermes', 'linux'), true);

  const scriptDir = path.join(tmpDir, 'script-dir');
  const scriptJs = path.join(scriptDir, 'hermes.js');
  const scriptVbs = path.join(scriptDir, 'hermes.vbs');
  const scriptNoExt = path.join(scriptDir, 'hermes');
  const scriptCmd = path.join(scriptDir, 'hermes.cmd');
  for (const file of [scriptJs, scriptVbs, scriptNoExt, scriptCmd]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'stub', 'utf8');
  }
  const jsOnlyDir = path.join(tmpDir, 'js-only');
  const jsOnlyFile = path.join(jsOnlyDir, 'hermes.js');
  fs.mkdirSync(jsOnlyDir, { recursive: true });
  fs.writeFileSync(jsOnlyFile, 'stub', 'utf8');

  assert.deepEqual(
    buildPathCandidates(['hermes.js', 'hermes.vbs', 'hermes.cmd'], { env: { PATH: scriptDir, PATHEXT: '.JS;.VBS' }, platform: 'win32' }),
    [path.win32.join(scriptDir, 'hermes.cmd')],
  );
  // PATHEXT 仅含不受支持扩展名时回落默认 4 项
  const envBadPathext = { ...baseEnv, PATH: scriptDir, PATHEXT: '.JS;.VBS;.PS1' };
  assert.equal(resolveHermesExeSync({ env: envBadPathext, platform: 'win32', spawnSyncFn: noWhere }), scriptCmd);
  assert.equal(await resolveHermesExe({ env: envBadPathext, platform: 'win32', spawnSyncFn: noWhere }), scriptCmd);

  // 裸命令 hermes.js / hermes.vbs 被跳过，不选中脚本；裸命令 hermes.cmd 放行命中同目录 .cmd（即使 PATHEXT .EXE 在前）
  const envBareJs = { PATH: jsOnlyDir, USERPROFILE: '', LOCALAPPDATA: '', SCOOP: '', PATHEXT: '.JS;.EXE', HERMES_CLI_PATH: 'hermes.js' };
  assert.equal(resolveHermesExeSync({ env: envBareJs, platform: 'win32', spawnSyncFn: noWhere }), null);
  assert.equal(await resolveHermesExe({ env: envBareJs, platform: 'win32', spawnSyncFn: noWhere }), null);
  const envBareCmd = { ...baseEnv, PATH: sameDir, PATHEXT: '.EXE;.CMD', HERMES_CLI_PATH: 'hermes.cmd' };
  assert.equal(resolveHermesExeSync({ env: envBareCmd, platform: 'win32', spawnSyncFn: noWhere }), sameCmd);
  assert.equal(await resolveHermesExe({ env: envBareCmd, platform: 'win32', spawnSyncFn: noWhere }), sameCmd);
  // 含路径分隔符的显式绝对路径维持既有校验语义
  assert.equal(resolveHermesExeSync({ env: { ...envBareJs, HERMES_CLI_PATH: scriptJs }, platform: 'win32', spawnSyncFn: noWhere }), scriptJs);
  assert.equal(await resolveHermesExe({ env: { ...envBareJs, HERMES_CLI_PATH: scriptJs }, platform: 'win32', spawnSyncFn: noWhere }), scriptJs);

  // where.exe 兜底跳过 .js/.vbs/无扩展名并命中受支持扩展名；仅有脚本时返回 null
  const whereSysRoot = path.join(tmpDir, 'win-sys');
  const fakeWhere = path.join(whereSysRoot, 'System32', 'where.exe');
  fs.mkdirSync(path.dirname(fakeWhere), { recursive: true });
  fs.writeFileSync(fakeWhere, 'stub', 'utf8');
  const whereOnlyEnv = { PATH: '', USERPROFILE: '', LOCALAPPDATA: '', SCOOP: '', SYSTEMROOT: whereSysRoot };
  const whereMixed = `${scriptJs}\r\n${scriptVbs}\r\n${scriptNoExt}\r\n${scriptCmd}\r\n`;
  const whereScriptsOnly = `${scriptJs}\r\n${scriptVbs}\r\n${scriptNoExt}\r\n`;
  assert.equal(
    resolveHermesExeSync({ env: whereOnlyEnv, platform: 'win32', spawnSyncFn: () => ({ status: 0, stdout: whereMixed }) }),
    scriptCmd,
  );
  assert.equal(
    await resolveHermesExe({
      env: whereOnlyEnv,
      platform: 'win32',
      execFileFn: (_f, _a, _o, cb) => { queueMicrotask(() => cb(null, whereMixed)); return { kill() {} }; },
    }),
    scriptCmd,
  );
  assert.equal(
    resolveHermesExeSync({ env: whereOnlyEnv, platform: 'win32', spawnSyncFn: () => ({ status: 0, stdout: whereScriptsOnly }) }),
    null,
  );
  assert.equal(
    await resolveHermesExe({
      env: whereOnlyEnv,
      platform: 'win32',
      execFileFn: (_f, _a, _o, cb) => { queueMicrotask(() => cb(null, whereScriptsOnly)); return { kill() {} }; },
    }),
    null,
  );

  // 5) 空 PATH 与受保护 MSIX 回落 extraCandidates（%USERPROFILE%\.hermes\bin）及包管理器（Scoop）
  assert.equal(resolveHermesExeSync({ env: { ...baseEnv, PATH: '' }, platform: 'win32', spawnSyncFn: noWhere }), legacyDefaultExe);
  assert.equal(await resolveHermesExe({ env: { ...baseEnv, PATH: '' }, platform: 'win32', spawnSyncFn: noWhere }), legacyDefaultExe);
  const envOnlyScoop = { ...baseEnv, PATH: '', USERPROFILE: path.join(tmpDir, 'empty-user'), LOCALAPPDATA: path.join(tmpDir, 'empty-local') };
  assert.equal(resolveHermesExeSync({ env: envOnlyScoop, platform: 'win32', spawnSyncFn: noWhere }), scoopShimCmd);
  assert.equal(await resolveHermesExe({ env: envOnlyScoop, platform: 'win32', spawnSyncFn: noWhere }), scoopShimCmd);

  const protectedMsixDir = 'C:\\Program Files\\WindowsApps\\Hermes.Pkg_1.0_x64__abc';
  const protectedMsixExe = path.win32.join(protectedMsixDir, 'hermes.exe');
  const msixNorm = (p) => path.win32.normalize(String(p)).toLowerCase();
  const msixFiles = new Set([protectedMsixExe, legacyDefaultExe, scoopShimCmd].map(msixNorm));
  const msixFs = {
    statSync: (p) => {
      if (msixFiles.has(msixNorm(p))) return { isFile: () => true, isDirectory: () => false };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    lstatSync: (p) => msixFs.statSync(p),
    realpathSync: (p) => p,
    promises: { stat: async (p) => msixFs.statSync(p), lstat: async (p) => msixFs.statSync(p), realpath: async (p) => p },
  };
  assert.equal(resolveHermesExeSync({ env: { ...baseEnv, PATH: protectedMsixDir }, fsImpl: msixFs, platform: 'win32', spawnSyncFn: noWhere }), legacyDefaultExe);
  assert.equal(await resolveHermesExe({ env: { ...baseEnv, PATH: protectedMsixDir }, fsImpl: msixFs, platform: 'win32', spawnSyncFn: noWhere }), legacyDefaultExe);
  assert.equal(resolveHermesExeSync({ env: { ...envOnlyScoop, PATH: protectedMsixDir }, fsImpl: msixFs, platform: 'win32', spawnSyncFn: noWhere }), scoopShimCmd);
  assert.equal(await resolveHermesExe({ env: { ...envOnlyScoop, PATH: protectedMsixDir }, fsImpl: msixFs, platform: 'win32', spawnSyncFn: noWhere }), scoopShimCmd);

  // 6) POSIX PATH 优先于 extraCandidates（含冒号分隔 PATH 与空 PATH 回落验证，同步 + 异步）
  const posixPathExe = '/opt/hermes-desktop/bin/hermes';
  const posixDefaultExe = '/home/demo/.hermes/bin/hermes';
  const posixFiles = new Set([posixPathExe, posixDefaultExe]);
  const posixFs = {
    statSync: (p) => {
      if (posixFiles.has(String(p))) return { isFile: () => true, isDirectory: () => false };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    accessSync: (p) => {
      if (!posixFiles.has(String(p))) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    promises: {
      stat: async (p) => posixFs.statSync(p),
      access: async (p) => posixFs.accessSync(p),
    },
  };
  const posixEnv = { PATH: '/missing/bin:/opt/hermes-desktop/bin', HOME: '/home/demo' };
  assert.equal(
    discoverExecutableSync({ names: ['hermes'], extraCandidates: [posixDefaultExe], env: { PATH: '' }, fsImpl: posixFs, platform: 'linux' }),
    posixDefaultExe,
  );
  assert.equal(
    discoverExecutableSync({ names: ['hermes'], extraCandidates: [posixDefaultExe], env: posixEnv, fsImpl: posixFs, platform: 'linux' }),
    posixPathExe,
  );
  assert.equal(
    await discoverExecutableAsync({ names: ['hermes'], extraCandidates: [posixDefaultExe], env: posixEnv, fsImpl: posixFs, platform: 'linux' }),
    posixPathExe,
  );
  assert.equal(resolveHermesExeSync({ env: posixEnv, fsImpl: posixFs, platform: 'linux' }), posixPathExe);
  assert.equal(await resolveHermesExe({ env: posixEnv, fsImpl: posixFs, platform: 'linux' }), posixPathExe);

  // 7) 慢 PATH（预算耗尽或底层 stat/realpath 返回 ETIMEDOUT）+ 有效默认安装：同步/异步均严禁静默降级旧副本
  const slowPathDir = 'C:\\SlowNetPath';
  const slowPathLower = slowPathDir.toLowerCase();
  const legacyNorm = path.win32.normalize(legacyDefaultExe).toLowerCase();
  const makeSlowPathFs = (mode) => {
    const syncStat = (p) => {
      const lower = path.win32.normalize(String(p)).toLowerCase();
      if (lower.startsWith(slowPathLower)) {
        if (mode === 'stat_etimedout') throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        return { isFile: () => true, isDirectory: () => false };
      }
      if (lower === legacyNorm) return { isFile: () => true, isDirectory: () => false };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const syncReal = (p) => {
      if (mode === 'realpath_etimedout' && path.win32.normalize(String(p)).toLowerCase().startsWith(slowPathLower)) {
        throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
      }
      return p;
    };
    return {
      statSync: syncStat,
      lstatSync: syncStat,
      realpathSync: syncReal,
      promises: {
        stat: async (p) => {
          const lower = path.win32.normalize(String(p)).toLowerCase();
          if (lower.startsWith(slowPathLower) && mode === 'hang') {
            return new Promise((resolve) => setTimeout(() => resolve({ isFile: () => true, isDirectory: () => false }), 250));
          }
          if (lower.startsWith(slowPathLower) && mode === 'stat_etimedout') await new Promise((resolve) => setTimeout(resolve, 15));
          return syncStat(p);
        },
        lstat: async (p) => syncStat(p),
        realpath: async (p) => syncReal(p),
      },
    };
  };
  for (const [mode, budgetMs] of [['hang', 25], ['stat_etimedout', 1_000], ['realpath_etimedout', 1_000]]) {
    assert.deepEqual(
      await probeHermesExe({ env: { ...baseEnv, PATH: slowPathDir }, platform: 'win32', fsImpl: makeSlowPathFs(mode), totalTimeoutMs: budgetMs }),
      { available: false, exe: null, reason: 'ETIMEDOUT', warnings: ['hermes_probe_failed'] },
      `async:${mode}`,
    );
  }
  for (const mode of ['stat_etimedout', 'realpath_etimedout']) {
    assert.equal(resolveHermesExeSync({ env: { ...baseEnv, PATH: slowPathDir }, platform: 'win32', fsImpl: makeSlowPathFs(mode), spawnSyncFn: noWhere }), null, `sync-exe:${mode}`);
    assert.deepEqual(
      probeHermesExeSync({ env: { ...baseEnv, PATH: slowPathDir }, platform: 'win32', fsImpl: makeSlowPathFs(mode), spawnSyncFn: noWhere }),
      { available: false, exe: null, reason: 'ETIMEDOUT', warnings: ['hermes_probe_failed'] },
      `sync:${mode}`,
    );
  }
});
