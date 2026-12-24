// tests/system/gate6-r3-regressions.test.ts — Wave 6 R3 双盲审 4 项根因定向回归测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ContractError, ERROR_CODES } from '@ovsr/protocol';
import { foldPathKey, realpathSafe } from '@ovsr/platform';
import { LIVE_WORKTREES_DIR_NAME, assertLiveIsolation } from '../../scripts/live.ts';
import { resolveSidecarKernelMutexPath } from '../../scripts/takeover-helpers.ts';
import {
  createRehearsalBackup,
  drainAndStopSidecar,
  probeOldSidecarIdle,
  rollbackFromBackup,
  runTakeoverRehearsal,
} from '../../scripts/takeover-rehearsal.ts';

function mkTempDir(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function acquireTestMutex(dataDir: string): Promise<net.Server> {
  const mutexPath = resolveSidecarKernelMutexPath(dataDir);
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen({ path: mutexPath, exclusive: true }, () => resolve(srv));
  });
}

test('W6-R3-1：运行态文件缺失但 OS 内核单飞锁仍被持有时，probe 与 drain 绝不误放行；锁释放后恢复放行', async () => {
  const root = mkTempDir('ovsr-w6-r3-1-');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const srv = await acquireTestMutex(dataDir);

  try {
    // sidecar-runtime.json 不存在，但内核锁正被关停中的 Sidecar 持有
    await assert.rejects(
      () => probeOldSidecarIdle(dataDir, 300),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'sidecar_mutex_held',
    );
    await assert.rejects(
      () => drainAndStopSidecar(dataDir, 200),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.BUSY &&
        err.reason === 'sidecar_mutex_held',
    );

    // 100ms 后释放内核锁 -> drainAndStopSidecar 等待并成功确认停稳
    setTimeout(() => {
      srv.close();
    }, 100);
    const res = await drainAndStopSidecar(dataDir, 2_000);
    assert.equal(res.hadRunningSidecar, true);
    assert.equal(res.drained, true);
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W6-R3-2：演练 childEnv.TEMP 指向宿主临时目录内正式数据目录（<TEMP>/agy-overseer-data）时停旧前即刻拒收零写入', async () => {
  const root = mkTempDir('ovsr-w6-r3-2-');
  const mockHome = path.join(root, 'home');
  const mockTemp = path.join(root, 'tmp');
  const pluginDir = path.join(mockTemp, 'rehearsal-plugin');
  const dataDir = path.join(mockTemp, 'rehearsal-data');
  const backupDir = path.join(mockTemp, 'rehearsal-backup');
  const liveReleaseDataDir = path.join(mockTemp, 'agy-overseer-data');
  for (const d of [mockHome, mockTemp, pluginDir, dataDir, backupDir, liveReleaseDataDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  try {
    await assert.rejects(
      () =>
        runTakeoverRehearsal({
          profile: 'release',
          targetPluginDir: pluginDir,
          targetDataDir: dataDir,
          backupRootDir: backupDir,
          archivePath: path.join(mockTemp, 'dummy.zip'),
          homeDir: mockHome,
          tempDir: mockTemp,
          childEnv: { TEMP: liveReleaseDataDir },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    // 确认正式数据目录内未创建任何 .rehearsal-home-* 子目录
    assert.deepEqual(fs.readdirSync(liveReleaseDataDir), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W6-R3-3：回退第二目录改名遭遇 EBUSY 时，两目录同步原子回滚保持一致状态（绝不残留旧插件+新数据混用）', async () => {
  const root = mkTempDir('ovsr-w6-r3-3-');
  const pluginDir = path.join(root, 'plugin');
  const dataDir = path.join(root, 'data');
  const backupRoot = path.join(root, 'backups');
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(backupRoot, { recursive: true });

  try {
    // 1. 写入旧版本内容并备份
    fs.writeFileSync(path.join(pluginDir, 'version.txt'), 'OLD-PLUGIN-V1', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'state.txt'), 'OLD-DATA-V1', 'utf8');
    const backup = createRehearsalBackup(pluginDir, dataDir, backupRoot);

    // 2. 模拟已切换至新版本内容
    fs.writeFileSync(path.join(pluginDir, 'version.txt'), 'NEW-PLUGIN-V2', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'state.txt'), 'NEW-DATA-V2', 'utf8');

    // 3. 注入改名故障：在替换 dataDir 时抛出 Windows EBUSY
    const failingRename = (oldPath: string, newPath: string): void => {
      if (foldPathKey(realpathSafe(oldPath)) === foldPathKey(realpathSafe(dataDir))) {
        const err = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
        err.code = 'EBUSY';
        throw err;
      }
      fs.renameSync(oldPath, newPath);
    };

    await assert.rejects(
      () =>
        rollbackFromBackup({
          targetPluginDir: pluginDir,
          targetDataDir: dataDir,
          backup,
          profile: 'release',
          renameFn: failingRename,
        }),
      /EBUSY/,
    );

    // 4. 断言两目录保持一致的新版本状态，严禁变成 OLD-PLUGIN-V1 + NEW-DATA-V2 混用！
    assert.equal(fs.readFileSync(path.join(pluginDir, 'version.txt'), 'utf8'), 'NEW-PLUGIN-V2');
    assert.equal(fs.readFileSync(path.join(dataDir, 'state.txt'), 'utf8'), 'NEW-DATA-V2');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('W6-R3-4：实机工作树固定根通过链接重定向至同 %TEMP% 内其他目录时必须 Fail-Closed 拦截', () => {
  const root = mkTempDir('ovsr-w6-r3-4-');
  const mockHome = path.join(root, 'home');
  const mockTemp = path.join(root, 'tmp');
  const dataDir = path.join(mockTemp, 'next-live-data');
  const fixedWorktreeRoot = path.join(mockTemp, LIVE_WORKTREES_DIR_NAME);
  const redirectedOtherProject = path.join(mockTemp, 'another-project');
  for (const d of [mockHome, mockTemp, dataDir, fixedWorktreeRoot, redirectedOtherProject]) {
    fs.mkdirSync(d, { recursive: true });
  }

  try {
    const fakeResolveReal = (p: string): string => {
      const resolved = path.resolve(p);
      if (resolved.toLowerCase() === path.resolve(fixedWorktreeRoot).toLowerCase()) {
        return fs.realpathSync.native(redirectedOtherProject);
      }
      return fs.realpathSync.native(resolved);
    };

    assert.throws(
      () =>
        assertLiveIsolation({
          profile: 'next',
          pluginDataDir: dataDir,
          homeDir: mockHome,
          tempDir: mockTemp,
          resolveReal: fakeResolveReal,
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
