// tests/unit/ctl/distribution-guards.test.mjs — 安装/卸载/同卷切换/回滚/Junction、strictRelease 与 IPC 入口纯单测（零子进程、零全量打包）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { OVERSEER_VERSION } from '../../../src/shared/contract.mjs';
import { runDoctor } from '../../../src/ctl/doctor.mjs';
import { CtlError, fetchBoundedText } from '../../../src/ctl/errors.mjs';
import { readTrustedDescriptor } from '../../../src/ctl/sidecar-client.mjs';
import { createBoardReader } from '../../../src/mcp/entry.mjs';
import { createIpcClient, pickSpawnCwd } from '../../../src/mcp/ipc-client.mjs';
import { startSidecarEntry } from '../../../src/sidecar/entry.mjs';
import { LiveStageError, STATIC_BUNDLE_FILES } from '../../../scripts/lib/common.mjs';
import { installPlugin, uninstallPlugin, verifyInstall } from '../../../scripts/lib/plugin-install.mjs';
import { makeFakeBundleRepo } from '../../support/builders.mjs';
import { buildCleanEnv, withTempDir } from '../../support/env.mjs';

test('strictRelease 仅从安装根读取 dist/board.html，缺失时绝不回退开发仓', async (t) => {
  const okRoot = withTempDir(t, 'ovsr-dist-p101-ok-');
  const emptyRoot = withTempDir(t, 'ovsr-dist-p101-empty-');
  fs.mkdirSync(path.join(okRoot, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(okRoot, 'dist', 'board.html'), '<html>ok</html>', 'utf8');

  const okReader = createBoardReader({ pluginRoot: okRoot }, { strictRelease: true });
  assert.equal(await okReader(), '<html>ok</html>');

  const emptyReader = createBoardReader({ pluginRoot: emptyRoot }, { strictRelease: true });
  await assert.rejects(() => emptyReader(), /dist\/board\.html/);
});

test('静态包同卷改名安装：清除历史残留、EBUSY/EPERM 原地回退、失败回滚与拒绝禁止残留', async (t) => {
  const tmpRepo = withTempDir(t, 'ovsr-inst-repo-');
  const tmpHome = withTempDir(t, 'ovsr-inst-home-');
  const pluginsDir = path.join(tmpHome, '.gemini', 'config', 'plugins');
  const slotDir = path.join(pluginsDir, 'agy-overseer');
  makeFakeBundleRepo(tmpRepo);

  // 预置历史残留文件（旧 setup.mjs / wait-run.mjs / repo-root.json / sidecars/daemon/）
  fs.mkdirSync(path.join(slotDir, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'runtime', 'setup.mjs'), '// stale setup\n', 'utf8');
  fs.writeFileSync(path.join(slotDir, 'runtime', 'wait-run.mjs'), '// stale wait\n', 'utf8');
  fs.writeFileSync(path.join(slotDir, 'runtime', 'repo-root.json'), '{"repoRoot":"C:\\\\old"}\n', 'utf8');
  fs.mkdirSync(path.join(slotDir, 'sidecars', 'daemon'), { recursive: true });
  fs.writeFileSync(path.join(slotDir, 'sidecars', 'daemon', 'sidecar.json'), '{}', 'utf8');

  const installed = installPlugin({ repoRoot: tmpRepo, userHome: tmpHome });
  assert.equal(installed.installed, true);
  assert.equal(fs.existsSync(path.join(slotDir, 'runtime', 'setup.mjs')), false, '应清除旧残留 setup.mjs');
  assert.equal(fs.existsSync(path.join(slotDir, 'runtime', 'wait-run.mjs')), false, '应清除旧残留 wait-run.mjs');
  assert.equal(fs.existsSync(path.join(slotDir, 'runtime', 'repo-root.json')), false, '应清除旧残留 repo-root.json');
  assert.equal(fs.existsSync(path.join(slotDir, 'sidecars')), false, '应清除旧残留 sidecars/');
  for (const rel of STATIC_BUNDLE_FILES) {
    assert.equal(fs.existsSync(path.join(slotDir, ...rel.split('/'))), true, `安装槽应包含 ${rel}`);
  }
  assert.deepEqual(fs.readdirSync(pluginsDir), ['agy-overseer'], '安装完成后不应残留 staging/backup 目录');

  const verified = verifyInstall({ userHome: tmpHome, expectedVersion: OVERSEER_VERSION });
  assert.equal(verified.ok, true);
  assert.equal(verified.version, OVERSEER_VERSION);

  // verifyInstall 拦截禁止残留，doctor 返回只读 forbiddenResidue
  const slotLocator = path.join(slotDir, 'runtime', 'repo-root.json');
  fs.writeFileSync(slotLocator, '{"repoRoot":"C:\\\\stale"}\n', 'utf8');
  assert.throws(
    () => verifyInstall({ userHome: tmpHome, expectedVersion: OVERSEER_VERSION }),
    (e) => e instanceof LiveStageError && e.code === 'INSTALLED_INVALID',
  );
  const docResidue = await runDoctor({
    pluginRoot: slotDir,
    userHome: tmpHome,
    env: buildCleanEnv(tmpHome),
    executorCheck: () => true,
  });
  assert.deepEqual(
    docResidue.checks.find((c) => c.id === 'install_root').forbiddenResidue,
    ['runtime/repo-root.json'],
  );
  fs.unlinkSync(slotLocator);

  // 预置过期备份与死 PID staging，且注入一次瞬时 EBUSY rename 重试
  const staleOldBackup = path.join(pluginsDir, '.agy-overseer.backup-old');
  const staleDeadStaging = path.join(pluginsDir, '.agy-overseer.staging-99999999-deadbeef');
  fs.mkdirSync(staleOldBackup, { recursive: true });
  fs.writeFileSync(path.join(staleOldBackup, 'old.txt'), 'old', 'utf8');
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(staleOldBackup, twoHoursAgo, twoHoursAgo);
  fs.mkdirSync(staleDeadStaging, { recursive: true });
  fs.writeFileSync(path.join(staleDeadStaging, 'tmp.txt'), 'tmp', 'utf8');

  let ebusyInjected = false;
  const retryFs = Object.create(fs);
  retryFs.renameSync = (from, to) => {
    if (!ebusyInjected) {
      ebusyInjected = true;
      const err = new Error('transient busy');
      err.code = 'EBUSY';
      throw err;
    }
    return fs.renameSync(from, to);
  };
  assert.equal(installPlugin({ repoRoot: tmpRepo, userHome: tmpHome, fsImpl: retryFs }).installed, true);
  assert.equal(ebusyInjected, true);
  assert.equal(fs.existsSync(staleOldBackup), false);
  assert.equal(fs.existsSync(staleDeadStaging), false);
  assert.deepEqual(fs.readdirSync(pluginsDir), ['agy-overseer']);

  // 模拟旧进程持有 dstDir cwd 句柄（持续 EBUSY/EPERM）回退原地同步
  for (const lockCode of ['EBUSY', 'EPERM']) {
    fs.mkdirSync(path.join(slotDir, 'sidecars', 'daemon'), { recursive: true });
    fs.writeFileSync(path.join(slotDir, 'sidecars', 'daemon', 'sidecar.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(slotDir, 'runtime', 'repo-root.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(slotDir, 'runtime', 'wait-run.mjs'), '// legacy', 'utf8');
    const lockedRootFs = Object.create(fs);
    lockedRootFs.renameSync = (from, to) => {
      if (path.resolve(from) === path.resolve(slotDir)) {
        const err = new Error(`directory cwd locked (${lockCode})`);
        err.code = lockCode;
        throw err;
      }
      return fs.renameSync(from, to);
    };
    assert.equal(installPlugin({ repoRoot: tmpRepo, userHome: tmpHome, fsImpl: lockedRootFs }).installed, true);
    assert.equal(fs.existsSync(path.join(slotDir, 'sidecars')), false);
    assert.equal(fs.existsSync(path.join(slotDir, 'runtime', 'repo-root.json')), false);
    assert.equal(fs.existsSync(path.join(slotDir, 'runtime', 'wait-run.mjs')), false);
    assert.equal(verifyInstall({ userHome: tmpHome, expectedVersion: OVERSEER_VERSION }).ok, true);
    assert.deepEqual(fs.readdirSync(pluginsDir), ['agy-overseer']);
  }

  // 同卷改名切换第二步失败时回滚旧目录
  fs.writeFileSync(path.join(slotDir, 'marker.txt'), 'OLD_VERSION', 'utf8');
  let renameCalls = 0;
  const failingFs = Object.create(fs);
  failingFs.renameSync = (from, to) => {
    renameCalls += 1;
    if (renameCalls === 2) {
      const err = new Error('simulated swap failure');
      err.code = 'EIO';
      throw err;
    }
    return fs.renameSync(from, to);
  };
  assert.throws(
    () => installPlugin({ repoRoot: tmpRepo, userHome: tmpHome, fsImpl: failingFs }),
    (e) => e instanceof LiveStageError && e.code === 'INSTALL_FAILED',
  );
  assert.equal(fs.readFileSync(path.join(slotDir, 'marker.txt'), 'utf8'), 'OLD_VERSION');
  assert.deepEqual(fs.readdirSync(pluginsDir), ['agy-overseer']);

  // 卸载干净
  assert.equal(uninstallPlugin({ userHome: tmpHome }).uninstalled, true);
  assert.equal(fs.existsSync(slotDir), false);

  // 源目录含 repo-root.json 或退役 agents/ 时拒绝安装
  const badRepoRootPath = path.join(tmpRepo, 'dist', 'agy-overseer', 'runtime', 'repo-root.json');
  fs.writeFileSync(badRepoRootPath, '{"repoRoot":"X"}', 'utf8');
  assert.throws(
    () => installPlugin({ repoRoot: tmpRepo, userHome: tmpHome }),
    (e) => e instanceof LiveStageError && e.code === 'INSTALL_FAILED',
  );
  fs.unlinkSync(badRepoRootPath);

  fs.mkdirSync(path.join(tmpRepo, 'dist', 'agy-overseer', 'agents'), { recursive: true });
  assert.throws(
    () => installPlugin({ repoRoot: tmpRepo, userHome: tmpHome }),
    (e) => e instanceof LiveStageError && e.code === 'INSTALL_FAILED',
  );
});

test('readTrustedDescriptor 精确区分 dir_missing、descriptor_missing 与 rotation_vanished', (t) => {
  const tmpHome = withTempDir(t, 'ovsr-desc-');
  const dataDir = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer');

  assert.equal(readTrustedDescriptor({ userHome: tmpHome, dataDirOverride: dataDir }).missingKind, 'dir_missing');
  fs.mkdirSync(dataDir, { recursive: true });
  assert.equal(readTrustedDescriptor({ userHome: tmpHome, dataDirOverride: dataDir }).missingKind, 'descriptor_missing');
  assert.equal(
    readTrustedDescriptor({ userHome: tmpHome, dataDirOverride: dataDir, inRotation: true }).missingKind,
    'rotation_vanished',
  );

  fs.writeFileSync(
    path.join(dataDir, 'sidecar-ipc.json'),
    JSON.stringify({ v: 1, pid: process.pid, port: 43123, instanceId: 'inst-1', token: 'tok-1' }),
    'utf8',
  );
  const okRes = readTrustedDescriptor({ userHome: tmpHome, dataDirOverride: dataDir });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.descriptor.instanceId, 'inst-1');
});

test('Sidecar 早期错误脱敏与 fetchBoundedText 3xx/超时边界', async () => {
  let stderrBuf = '';
  let exitCode = null;
  await startSidecarEntry({
    env: { PLUGIN_DATA: '\\\\server\\TOKEN_LEAK_XYZ\\invalid' },
    stderr: { write(s) { stderrBuf += String(s); } },
    exit(code) { exitCode = code; },
  });
  assert.equal(exitCode, 1);
  assert.equal(stderrBuf.includes('TOKEN_LEAK_XYZ'), false);

  let cancelled = false;
  const redirRes = await fetchBoundedText(
    async () => ({
      status: 302,
      body: { locked: false, async cancel() { cancelled = true; } },
      async text() { return 'redirect'; },
    }),
    'http://127.0.0.1:43210/v1/health',
    {},
    { timeoutMs: 1000, maxBytes: 1024 },
  );
  assert.equal(redirRes.status, 302);
  assert.equal(cancelled, true);

  const timeoutRes = await fetchBoundedText(
    async (_url, opts) => new Promise((_resolve, reject) => {
      opts.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      }, { once: true });
    }),
    'http://127.0.0.1:43210/v1/health',
    {},
    { timeoutMs: 30, maxBytes: 1024 },
  );
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.kind, 'timeout');
  assert.equal(typeof CtlError, 'function');
});

test('pickSpawnCwd 永不指向 pluginRoot 或入口目录，createIpcClient 懒拉起使用临时工作目录', async (t) => {
  const baseTmp = withTempDir(t, 'ovsr-cwd-');
  const fakePluginRoot = path.join(baseTmp, 'plugin-root');
  const fakeRuntimeDir = path.join(fakePluginRoot, 'runtime');
  const fakeEntry = path.join(fakeRuntimeDir, 'run-sidecar.mjs');
  const fakeData = path.join(baseTmp, 'data');
  fs.mkdirSync(fakeRuntimeDir, { recursive: true });
  fs.mkdirSync(fakeData, { recursive: true });
  fs.writeFileSync(fakeEntry, '// stub\n', 'utf8');

  const cwdValue = pickSpawnCwd(fakePluginRoot, fakeEntry);
  assert.equal(path.resolve(cwdValue), path.resolve(os.tmpdir()));
  assert.notEqual(path.resolve(cwdValue).toLowerCase(), path.resolve(fakePluginRoot).toLowerCase());
  assert.notEqual(path.resolve(cwdValue).toLowerCase(), path.resolve(fakeRuntimeDir).toLowerCase());

  const spawnedOpts = [];
  const client = createIpcClient({
    dataDir: fakeData,
    pluginRoot: fakePluginRoot,
    sidecarEntryPath: fakeEntry,
    coldStartTimeoutMs: 120,
    pollIntervalMs: 30,
    spawnImpl: (_exe, _args, opts) => {
      spawnedOpts.push(opts);
      return { on() {}, unref() {}, pid: 12345 };
    },
  });
  const res = await client.call({ actor: 'model', op: 'query', input: { view: 'projects' } });
  assert.equal(res.ok, false);
  assert.ok(spawnedOpts.length >= 1, '应触发懒拉起 spawn');
  assert.equal(path.resolve(spawnedOpts[0].cwd), path.resolve(os.tmpdir()));
  assert.notEqual(path.resolve(spawnedOpts[0].cwd).toLowerCase(), path.resolve(fakePluginRoot).toLowerCase());
});

test('installPlugin 与 uninstallPlugin 兼容旧目录联接（Junction），绝不递归穿透目标目录', (t) => {
  const tmpRepo = withTempDir(t, 'ovsr-junc-repo-');
  const tmpHome = withTempDir(t, 'ovsr-junc-home-');
  const targetDir = withTempDir(t, 'ovsr-junc-target-');
  const pluginsDir = path.join(tmpHome, '.gemini', 'config', 'plugins');
  const slotDir = path.join(pluginsDir, 'agy-overseer');
  makeFakeBundleRepo(tmpRepo);

  const sentinelFile = path.join(targetDir, 'keep-me.txt');
  fs.writeFileSync(sentinelFile, 'SAFE_TARGET_CONTENT', 'utf8');
  fs.mkdirSync(pluginsDir, { recursive: true });

  const normSlot = path.resolve(slotDir).toLowerCase();
  const makeJunctionFs = (mode) => {
    let linkPresent = true;
    const events = [];
    const mockFs = Object.create(fs);
    mockFs.lstatSync = (p) => {
      if (path.resolve(p).toLowerCase() === normSlot && linkPresent) {
        return { isSymbolicLink: () => true, isDirectory: () => false, isFile: () => false };
      }
      return fs.lstatSync(p);
    };
    mockFs.rmdirSync = (p) => {
      if (path.resolve(p).toLowerCase() === normSlot && linkPresent) {
        events.push('rmdirSync');
        if (mode === 'file-symlink') {
          const err = new Error('not a directory');
          err.code = 'ENOTDIR';
          throw err;
        }
        linkPresent = false;
        return;
      }
      return fs.rmdirSync(p);
    };
    mockFs.unlinkSync = (p) => {
      if (path.resolve(p).toLowerCase() === normSlot && linkPresent) {
        events.push('unlinkSync');
        if (mode === 'junction') {
          const err = new Error('operation not permitted');
          err.code = 'EPERM';
          throw err;
        }
        linkPresent = false;
        return;
      }
      return fs.unlinkSync(p);
    };
    mockFs.rmSync = (p, opts) => {
      if (path.resolve(p).toLowerCase() === normSlot && opts?.recursive) {
        throw new Error('严禁对符号链接/目录联接递归删除');
      }
      return fs.rmSync(p, opts);
    };
    return { mockFs, events, isLinkPresent: () => linkPresent };
  };

  const instJunc = makeJunctionFs('junction');
  assert.equal(installPlugin({ repoRoot: tmpRepo, userHome: tmpHome, fsImpl: instJunc.mockFs }).installed, true);
  assert.equal(instJunc.isLinkPresent(), false);
  assert.deepEqual(instJunc.events, ['rmdirSync']);
  assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'SAFE_TARGET_CONTENT');

  const uninstJunc = makeJunctionFs('junction');
  assert.equal(uninstallPlugin({ userHome: tmpHome, fsImpl: uninstJunc.mockFs }).uninstalled, true);
  assert.equal(uninstJunc.isLinkPresent(), false);
  assert.deepEqual(uninstJunc.events, ['rmdirSync']);
  assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'SAFE_TARGET_CONTENT');

  const uninstFileLink = makeJunctionFs('file-symlink');
  assert.equal(uninstallPlugin({ userHome: tmpHome, fsImpl: uninstFileLink.mockFs }).uninstalled, true);
  assert.equal(uninstFileLink.isLinkPresent(), false);
  assert.deepEqual(uninstFileLink.events, ['rmdirSync', 'unlinkSync']);
  assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'SAFE_TARGET_CONTENT');
});
