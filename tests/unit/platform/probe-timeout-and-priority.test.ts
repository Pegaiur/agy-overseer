// tests/unit/platform/probe-timeout-and-priority.test.ts — 可执行探测 PATH 优先级、扩展名过滤、超时禁降级与 IPC AbortSignal 回归

import assert from 'node:assert/strict';
import test from 'node:test';
import { ERROR_CODES } from '@ovsr/protocol';
import {
  IpcClient,
  isSupportedWindowsExecutableExt,
  probeHermesCli,
  resolveCodexExecutable,
  resolveExecutable,
  resolveGitExecutable,
  resolveHermesExecutable,
  type CodexExecutableFsLike,
  type ExecutableFsLike,
  type ProbeStopInfo,
} from '@ovsr/platform';

function makeFileStat() {
  return {
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  };
}

function makeErrno(code: string, message?: string): NodeJS.ErrnoException {
  const err = new Error(message ?? code) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

test('Windows PATHEXT 严格过滤非可执行脚本扩展名，拒绝 .js/.vbs/.ps1 误命中', () => {
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\codex.exe', 'win32'), true);
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\codex.cmd', 'win32'), true);
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\codex.js', 'win32'), false);
  assert.equal(isSupportedWindowsExecutableExt('C:\\bin\\codex.vbs', 'win32'), false);
  assert.equal(isSupportedWindowsExecutableExt('/usr/bin/codex', 'linux'), true);

  const files = new Set([
    'C:\\tools\\agy.js',
    'C:\\tools\\agy.vbs',
    'C:\\tools\\agy.exe',
  ]);
  const fsOps: ExecutableFsLike = {
    statSync(p) {
      if (files.has(p)) return makeFileStat();
      throw makeErrno('ENOENT');
    },
    lstatSync(p) {
      if (files.has(p)) return makeFileStat();
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };

  // PATHEXT 含 .JS;.VBS 在前时，仅命中白名单 .exe，绝不命中 .js/.vbs
  const found = resolveExecutable('agy', {
    platform: 'win32',
    env: { PATH: 'C:\\tools', PATHEXT: '.JS;.VBS;.EXE' },
    fsOps,
  });
  assert.equal(found, 'C:\\tools\\agy.exe');

  // 显式指定脚本扩展名直接拒绝，绝不拼接 .js.exe
  assert.equal(
    resolveExecutable('agy.js', {
      platform: 'win32',
      env: { PATH: 'C:\\tools', PATHEXT: '.EXE' },
      fsOps,
    }),
    null,
  );
  assert.equal(
    resolveExecutable('C:\\tools\\agy.js', {
      platform: 'win32',
      env: { PATHEXT: '.EXE' },
      fsOps,
    }),
    null,
  );
});

test('resolveExecutable 遇 ETIMEDOUT / ABORTED 立即终止，严禁静默降级后续 PATH 候选', () => {
  const probed: string[] = [];
  const stops: ProbeStopInfo[] = [];
  const fsOps: ExecutableFsLike = {
    statSync(p) {
      probed.push(p);
      if (p.startsWith('C:\\slow\\')) {
        throw makeErrno('ETIMEDOUT', 'network path stalled');
      }
      if (p === 'C:\\fallback\\git.exe') return makeFileStat();
      throw makeErrno('ENOENT');
    },
    lstatSync() {
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };

  const hit = resolveExecutable('git', {
    platform: 'win32',
    env: { PATH: 'C:\\slow;C:\\fallback', PATHEXT: '.EXE' },
    fsOps,
    onTimeout: (info) => stops.push(info),
  });
  assert.equal(hit, null);
  assert.deepEqual(stops, [{ timedOut: true, aborted: false }]);
  assert.equal(probed.some((p) => p.includes('fallback')), false);

  // resolveGitExecutable 传播 ETIMEDOUT 错误而非返回 null
  assert.throws(
    () =>
      resolveGitExecutable({
        platform: 'win32',
        env: { PATH: 'C:\\slow;C:\\fallback', PATHEXT: '.EXE' },
        fsOps,
      }),
    (err: unknown) => (err as { code?: string })?.code === 'ETIMEDOUT',
  );
});

test('resolveCodexExecutable PATH 优先于 Desktop/扩展目录，Desktop 命中时不触发扩展目录 readdir，超时禁降级', () => {
  let extReadCount = 0;
  const fsOpsDesktopHit: CodexExecutableFsLike = {
    existsSync(p) {
      if (p === 'C:\\Local\\OpenAI\\Codex\\bin') return true;
      if (p.includes('.vscode') || p.includes('.antigravity')) return true;
      return false;
    },
    readdirSync(dir) {
      if (dir === 'C:\\Local\\OpenAI\\Codex\\bin') return ['codex.exe'];
      extReadCount += 1;
      throw makeErrno('ETIMEDOUT', 'slow extension dir should not be touched');
    },
    statSync(p) {
      if (p === 'C:\\Local\\OpenAI\\Codex\\bin\\codex.exe') return makeFileStat();
      throw makeErrno('ENOENT');
    },
    lstatSync() {
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };

  const fromDesktop = resolveCodexExecutable({
    platform: 'win32',
    env: {
      PATH: 'C:\\empty',
      PATHEXT: '.EXE',
      LOCALAPPDATA: 'C:\\Local',
      USERPROFILE: 'C:\\Users\\demo',
    },
    fsOps: fsOpsDesktopHit,
    queryMsixPackageRoots: () => {
      throw new Error('should not query MSIX when Desktop bin hits');
    },
  });
  assert.equal(fromDesktop, 'C:\\Local\\OpenAI\\Codex\\bin\\codex.exe');
  assert.equal(extReadCount, 0, 'Desktop bin 命中后严禁再去扫慢扩展目录');

  // PATH 优先于 Desktop bin
  const fsOpsPathHit: CodexExecutableFsLike = {
    ...fsOpsDesktopHit,
    statSync(p) {
      if (p === 'C:\\user-bin\\codex.exe' || p === 'C:\\Local\\OpenAI\\Codex\\bin\\codex.exe') {
        return makeFileStat();
      }
      throw makeErrno('ENOENT');
    },
  };
  const fromPath = resolveCodexExecutable({
    platform: 'win32',
    env: {
      PATH: 'C:\\user-bin',
      PATHEXT: '.EXE',
      LOCALAPPDATA: 'C:\\Local',
      USERPROFILE: 'C:\\Users\\demo',
    },
    fsOps: fsOpsPathHit,
  });
  assert.equal(fromPath, 'C:\\user-bin\\codex.exe');

  // PATH 遇 ETIMEDOUT 时严禁降级到 Desktop/扩展/MSIX，并通知 onTimeout
  const timeoutStops: ProbeStopInfo[] = [];
  let msixCalled = false;
  const fsOpsPathTimeout: CodexExecutableFsLike = {
    ...fsOpsDesktopHit,
    statSync(p) {
      if (p.startsWith('C:\\hung\\')) throw makeErrno('ETIMEDOUT');
      if (p === 'C:\\Local\\OpenAI\\Codex\\bin\\codex.exe') return makeFileStat();
      throw makeErrno('ENOENT');
    },
  };
  const timedOutHit = resolveCodexExecutable({
    platform: 'win32',
    env: {
      PATH: 'C:\\hung',
      PATHEXT: '.EXE',
      LOCALAPPDATA: 'C:\\Local',
      USERPROFILE: 'C:\\Users\\demo',
    },
    fsOps: fsOpsPathTimeout,
    queryMsixPackageRoots: () => {
      msixCalled = true;
      return ['C:\\msix\\pkg'];
    },
    onTimeout: (info) => timeoutStops.push(info),
  });
  assert.equal(timedOutHit, null);
  assert.equal(msixCalled, false);
  assert.deepEqual(timeoutStops, [{ timedOut: true, aborted: false }]);

  // reg.exe 同步探测超时时通知 onTimeout 并返回 null
  const regStops: ProbeStopInfo[] = [];
  const regTimeoutHit = resolveCodexExecutable({
    platform: 'win32',
    env: { PATH: 'C:\\empty', PATHEXT: '.EXE', SystemRoot: 'C:\\Windows' },
    fsOps: {
      existsSync: () => false,
      readdirSync: () => [],
      statSync: () => {
        throw makeErrno('ENOENT');
      },
      lstatSync: () => {
        throw makeErrno('ENOENT');
      },
      accessSync: () => {},
    },
    execReg: () => {
      throw makeErrno('ETIMEDOUT', 'reg query timed out');
    },
    onTimeout: (info) => regStops.push(info),
  });
  assert.equal(regTimeoutHit, null);
  assert.deepEqual(regStops, [{ timedOut: true, aborted: false }]);
});

test('resolveHermesExecutable / probeHermesCli：PATH 优先于 commonPaths，超时返回 ETIMEDOUT + hermes_probe_failed', async () => {
  const fsOps: ExecutableFsLike = {
    statSync(p) {
      if (p === '/usr/local/bin/hermes' || p === '/opt/common/hermes') return makeFileStat();
      throw makeErrno('ENOENT');
    },
    lstatSync() {
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };

  const fromPath = resolveHermesExecutable({
    platform: 'linux',
    env: { PATH: '/usr/local/bin' },
    commonPaths: ['/opt/common/hermes'],
    fsOps,
  });
  assert.equal(fromPath, '/usr/local/bin/hermes');

  // PATH 探测遇 ETIMEDOUT：禁降级 commonPaths 且 probeHermesCli 诚实报 ETIMEDOUT + hermes_probe_failed
  let commonTouched = false;
  const timeoutFsOps: ExecutableFsLike = {
    statSync(p) {
      if (p.startsWith('/hung-path/')) throw makeErrno('ETIMEDOUT');
      if (p === '/opt/common/hermes') {
        commonTouched = true;
        return makeFileStat();
      }
      throw makeErrno('ENOENT');
    },
    lstatSync() {
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };

  const probeRes = await probeHermesCli({
    platform: 'linux',
    env: { PATH: '/hung-path' },
    commonPaths: ['/opt/common/hermes'],
    fsOps: timeoutFsOps,
  });
  assert.equal(commonTouched, false);
  assert.equal(probeRes.available, false);
  assert.equal(probeRes.reason, 'ETIMEDOUT');
  assert.deepEqual(probeRes.warnings, ['hermes_probe_failed']);

  // 预取消 AbortSignal 诚实报 ABORTED
  const ac = new AbortController();
  ac.abort();
  const abortedRes = await probeHermesCli({
    platform: 'linux',
    signal: ac.signal,
  });
  assert.equal(abortedRes.available, false);
  assert.equal(abortedRes.reason, 'ABORTED');
  assert.deepEqual(abortedRes.warnings, ['hermes_probe_failed']);
});

test('IpcClient.requestReload / health 预取消 AbortSignal 诚实返回 not_attempted 且不触发网络请求', async () => {
  const client = new IpcClient({
    host: '127.0.0.1',
    port: 1,
    expectedInstanceId: 'inst-1',
    expectedProfile: 'next',
  });
  const ac = new AbortController();
  ac.abort();

  const reloadRes = await client.requestReload({ signal: ac.signal });
  assert.equal(reloadRes.ok, false);
  assert.equal(reloadRes.attempted, false);
  assert.equal(reloadRes.aborted, true);
  assert.equal(reloadRes.reloadState, 'not_attempted');

  await assert.rejects(
    () => client.health('inst-1', ac.signal),
    (err: unknown) => {
      const e = err as { code?: string; reason?: string; details?: Record<string, unknown> };
      return e.code === ERROR_CODES.CANCELLED && e.reason === 'aborted' && e.details?.['attempted'] === false;
    },
  );
});
