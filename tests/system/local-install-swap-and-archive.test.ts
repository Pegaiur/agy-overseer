// tests/system/local-install-swap-and-archive.test.ts — 漂移/并发锁/文档分流、备份零误删、换名/EBUSY 回滚、释放后冲突观察、单次验包字节绑定与同版本刷新回归（覆盖项 5–10）

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OVERSEER_VERSION } from '@ovsr/protocol';
import {
  tryAcquireKernelMutex,
  tryAcquireSidecarKernelMutex,
} from '@ovsr/platform';
import { RELEASE_BUNDLE_FILES, type ReleaseBundleFile } from '../../scripts/bundle-manifest.ts';
import { assembleRelease } from '../../scripts/build.ts';
import { runInstallRelease } from '../../scripts/install-release.ts';
import {
  INSTALLER_MUTEX_PREFIX,
  INSTALLER_MUTEX_UNIX_SOCKET,
  LocalInstallError,
  parseLocalInstallArgs,
  resolveDefaultChannelPaths,
  runLocalInstall,
} from '../../scripts/local-install-core.ts';
import { runRefreshNext } from '../../scripts/refresh-next.ts';
import {
  createReleaseArchive,
  verifyAndLoadReleaseArchive,
  verifyReleaseArchive,
} from '../../scripts/release.ts';
import { makeRealTempDir } from '../support/test-fs.ts';
import { killAndWaitChild, runTeardown, waitForChildExit } from '../support/test-process.ts';
import { TestTimeoutError, createUtf8LineSplitter } from '../support/test-wait.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function mkTmp(prefix: string): string {
  return makeRealTempDir(prefix);
}

function readBundleMap(dir: string): Map<ReleaseBundleFile, Buffer> {
  const map = new Map<ReleaseBundleFile, Buffer>();
  for (const rel of RELEASE_BUNDLE_FILES) {
    map.set(rel, fs.readFileSync(path.join(dir, rel)));
  }
  return map;
}

function writeBundleMap(dir: string, map: ReadonlyMap<ReleaseBundleFile, Buffer>): void {
  for (const [rel, buf] of map.entries()) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buf);
  }
}

function makeErrnoError(code: 'EBUSY' | 'EPERM' | 'EIO', message: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

test('回归 5：预检后目标目录漂移中止、并发刷新被安装器互斥锁拦截、纯文档变更仅改文档不覆盖运行文件', async () => {
  const root = mkTmp('ovsr-li-drift-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  const targetPlugin = path.join(fakeTemp, 'plugin');
  const targetData = path.join(fakeTemp, 'data');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(targetData, { recursive: true });

  try {
    const srcDir = path.join(root, 'src-next');
    await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
    const srcBuffers = readBundleMap(srcDir);

    // A. 预检后、提交前目标目录新增未知文件 -> target_dir_drifted 零写盘中止
    const oldBuffers = new Map(srcBuffers);
    oldBuffers.set('README.md', Buffer.from('# old readme\n', 'utf8'));
    writeBundleMap(targetPlugin, oldBuffers);

    const injectedUnknown = path.join(targetPlugin, 'DRIFT.txt');
    await assert.rejects(
      () =>
        runLocalInstall({
          profile: 'next',
          apply: true,
          sourceBuffers: srcBuffers,
          sourceLabel: 'test',
          targetPluginDir: targetPlugin,
          pluginDataDir: targetData,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
          hooks: {
            beforePreSwapDriftCheckHook: () => {
              fs.writeFileSync(injectedUnknown, 'surprise\n', 'utf8');
            },
          },
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'target_dir_drifted',
    );
    assert.equal(fs.readFileSync(path.join(targetPlugin, 'README.md'), 'utf8'), '# old readme\n');
    fs.unlinkSync(injectedUnknown);

    // B. 并发刷新同一目标目录被安装器独立互斥锁拦截（INSTALLER_LOCK_HELD）
    const lock = await tryAcquireKernelMutex(
      targetPlugin,
      INSTALLER_MUTEX_PREFIX,
      INSTALLER_MUTEX_UNIX_SOCKET,
    );
    assert.equal(lock.acquired, true);
    try {
      await assert.rejects(
        () =>
          runLocalInstall({
            profile: 'next',
            apply: true,
            sourceBuffers: srcBuffers,
            sourceLabel: 'test',
            targetPluginDir: targetPlugin,
            pluginDataDir: targetData,
            homeDir: fakeHome,
            tempDir: fakeTemp,
            repoRoot: REPO_ROOT,
          }),
        (e: unknown) => e instanceof LocalInstallError && e.code === 'installer_lock_held',
      );
    } finally {
      if (lock.acquired) await lock.handle.release();
    }

    // C. 纯文档变更分流：默认通道免排空原位更新（即便 Sidecar 内核锁被占用也不排空）；自定义隔离目录一律要求停稳且零 HTTP
    const nextDefaults = resolveDefaultChannelPaths('next', fakeHome);
    writeBundleMap(nextDefaults.pluginDir, oldBuffers);
    fs.mkdirSync(nextDefaults.pluginDataDir, { recursive: true });

    const defaultSidecarLock = await tryAcquireSidecarKernelMutex(nextDefaults.pluginDataDir);
    assert.equal(defaultSidecarLock.acquired, true);
    try {
      const mtimeBefore = fs.statSync(path.join(nextDefaults.pluginDir, 'runtime/run-mcp.mjs')).mtimeMs;
      const docRes = await runLocalInstall({
        profile: 'next',
        apply: true,
        sourceBuffers: srcBuffers,
        sourceLabel: 'test',
        homeDir: fakeHome,
        tempDir: fakeTemp,
        repoRoot: REPO_ROOT,
      });
      assert.equal(docRes.ok, true);
      assert.equal(docRes.status, 'applied');
      assert.equal(docRes.changeClass, 'non_runtime_change');
      assert.equal(docRes.swapMode, 'non_runtime_inplace');
      assert.equal(docRes.drainedRunningSidecar, false);
      assert.deepEqual(docRes.changedFiles, ['README.md']);
      assert.equal(
        fs.readFileSync(path.join(nextDefaults.pluginDir, 'README.md')).equals(srcBuffers.get('README.md')!),
        true,
      );
      const mtimeAfter = fs.statSync(path.join(nextDefaults.pluginDir, 'runtime/run-mcp.mjs')).mtimeMs;
      assert.equal(mtimeAfter, mtimeBefore, '默认通道纯文档变更不得改写运行入口文件');
    } finally {
      if (defaultSidecarLock.acquired) await defaultSidecarLock.handle.release();
    }

    // 自定义隔离目录持锁时纯文档变更也必须 Fail-Closed 拒写（sidecar_mutex_held，零 HTTP）
    const customSidecarLock = await tryAcquireSidecarKernelMutex(targetData);
    assert.equal(customSidecarLock.acquired, true);
    try {
      await assert.rejects(
        () =>
          runLocalInstall({
            profile: 'next',
            apply: true,
            sourceBuffers: srcBuffers,
            sourceLabel: 'test',
            targetPluginDir: targetPlugin,
            pluginDataDir: targetData,
            homeDir: fakeHome,
            tempDir: fakeTemp,
            repoRoot: REPO_ROOT,
          }),
        (e: unknown) => e instanceof LocalInstallError && e.code === 'sidecar_mutex_held',
      );
      assert.equal(fs.readFileSync(path.join(targetPlugin, 'README.md'), 'utf8'), '# old readme\n');
    } finally {
      if (customSidecarLock.acquired) await customSidecarLock.handle.release();
    }

    // D. runRefreshNext / runInstallRelease 入口可通过 --archive 仅用于本机隔离刷新
    const nextArc = await createReleaseArchive({ profile: 'next', outDir: path.join(root, 'next-arc') });
    const nextIsoRes = await runRefreshNext({
      apply: true,
      archivePath: nextArc.archivePath,
      targetPluginDir: path.join(fakeTemp, 'next-cli-plugin'),
      pluginDataDir: path.join(fakeTemp, 'next-cli-data'),
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
    });
    assert.equal(nextIsoRes.ok, true);
    assert.equal(nextIsoRes.changeClass, 'first_install');

    // 跨通道归档拒收
    await assert.rejects(
      () =>
        runInstallRelease({
          apply: false,
          archivePath: nextArc.archivePath,
          targetPluginDir: path.join(fakeTemp, 'rel-cli-plugin'),
          pluginDataDir: path.join(fakeTemp, 'rel-cli-data'),
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      /归档文件名不匹配/,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('回归 6：最终扫描后、首次目录改名前注入未知文件，备份清理完整保留该未知文件并输出 backupCleanupWarning', async () => {
  const root = mkTmp('ovsr-li-backup-keep-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  const targetPlugin = path.join(fakeTemp, 'plugin');
  const targetData = path.join(fakeTemp, 'data');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(targetData, { recursive: true });

  try {
    const srcDir = path.join(root, 'src-next');
    await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
    const srcBuffers = readBundleMap(srcDir);

    const oldBuffers = new Map(srcBuffers);
    oldBuffers.set('runtime/run-sidecar.mjs', Buffer.from('// old sidecar\n', 'utf8'));
    writeBundleMap(targetPlugin, oldBuffers);

    const res = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: targetPlugin,
      pluginDataDir: targetData,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 0,
      hooks: {
        beforeFirstRenameHook: ({ targetDir }) => {
          fs.writeFileSync(path.join(targetDir, 'LATE_UNKNOWN.txt'), 'do-not-delete\n', 'utf8');
        },
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.filesApplied, true);
    assert.ok(res.backupCleanupWarning, '必须输出 backupCleanupWarning');
    assert.ok(res.retainedBackupDir, '必须返回 retainedBackupDir');
    const keptFile = path.join(res.retainedBackupDir!, 'LATE_UNKNOWN.txt');
    assert.equal(fs.existsSync(keptFile), true, '未知文件必须完整保留在备份目录内');
    assert.equal(fs.readFileSync(keptFile, 'utf8'), 'do-not-delete\n');
    assert.equal(
      fs.readFileSync(path.join(targetPlugin, 'runtime/run-sidecar.mjs')).equals(
        srcBuffers.get('runtime/run-sidecar.mjs')!,
      ),
      true,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('回归 7：第二次 renameSync 失败先恢复旧目录；首次 renameSync 遇 EBUSY 降级逐文件替换并在中途遇 EBUSY 后逆序逐字节恢复旧包', async () => {
  const root = mkTmp('ovsr-li-rollback-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  const targetA = path.join(fakeTemp, 'plugin-a');
  const dataA = path.join(fakeTemp, 'data-a');
  const targetB = path.join(fakeTemp, 'plugin-b');
  const dataB = path.join(fakeTemp, 'data-b');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(dataA, { recursive: true });
  fs.mkdirSync(dataB, { recursive: true });

  try {
    const srcDir = path.join(root, 'src-next');
    await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
    const srcBuffers = readBundleMap(srcDir);

    const oldBuffers = new Map(srcBuffers);
    oldBuffers.set('runtime/run-mcp.mjs', Buffer.from('// old-mcp-v0\n', 'utf8'));
    oldBuffers.set('runtime/run-sidecar.mjs', Buffer.from('// old-sidecar-v0\n', 'utf8'));
    oldBuffers.set('README.md', Buffer.from('# old-readme-v0\n', 'utf8'));
    writeBundleMap(targetA, oldBuffers);
    writeBundleMap(targetB, oldBuffers);

    // A. 第二次 renameSync 失败 -> 立即恢复 backupDir -> targetA
    let renameCallsA = 0;
    const resA = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: targetA,
      pluginDataDir: dataA,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 0,
      hooks: {
        renameSyncImpl: (oldPath, newPath) => {
          renameCallsA += 1;
          if (renameCallsA === 2) {
            throw makeErrnoError('EIO', 'simulated second rename failure');
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    assert.equal(resA.ok, false);
    assert.equal(resA.filesApplied, false);
    assert.equal(resA.rollbackStatus, 'restored');
    assert.equal(renameCallsA, 3, '目录回滚必须经由自定义 renameSyncImpl 钩子');
    for (const rel of RELEASE_BUNDLE_FILES) {
      assert.equal(
        fs.readFileSync(path.join(targetA, rel)).equals(oldBuffers.get(rel)!),
        true,
        `旧目录恢复后 ${rel} 必须与原字节完全一致`,
      );
    }

    // A2. 自定义 renameSyncImpl 允许首次改名、拒绝第二次及后续改名 -> 回滚必须走钩子并报 rollback_failed
    const targetA2 = path.join(fakeTemp, 'plugin-a2');
    const dataA2 = path.join(fakeTemp, 'data-a2');
    fs.mkdirSync(dataA2, { recursive: true });
    writeBundleMap(targetA2, oldBuffers);
    let renameCallsA2 = 0;
    let capturedBackupA2 = '';
    const resA2 = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: targetA2,
      pluginDataDir: dataA2,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 0,
      hooks: {
        renameSyncImpl: (oldPath, newPath) => {
          renameCallsA2 += 1;
          if (renameCallsA2 === 1) {
            capturedBackupA2 = newPath;
            fs.renameSync(oldPath, newPath);
            return;
          }
          throw makeErrnoError('EIO', `simulated rename failure #${renameCallsA2}`);
        },
      },
    });
    assert.equal(resA2.ok, false);
    assert.equal(resA2.filesApplied, false);
    assert.equal(resA2.rollbackStatus, 'rollback_failed');
    assert.equal(renameCallsA2, 3, '回滚失败场景同样必须经由自定义 renameSyncImpl 钩子');
    assert.equal(capturedBackupA2.length > 0 && fs.existsSync(capturedBackupA2), true, '回滚被拒后备份目录必须保留');

    // B. 首次 renameSync 遇 EBUSY 降级逐文件替换，第 2 个文件写入遇 EBUSY -> 逆序逐字节恢复旧包
    let fileRenameCount = 0;
    const resB = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: targetB,
      pluginDataDir: dataB,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 0,
      hooks: {
        renameSyncImpl: () => {
          throw makeErrnoError('EBUSY', 'simulated first directory rename EBUSY');
        },
        fileRenameSyncImpl: (oldPath, newPath) => {
          fileRenameCount += 1;
          if (fileRenameCount === 2) {
            throw makeErrnoError('EBUSY', 'simulated mid-way file rename EBUSY');
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    assert.equal(resB.ok, false);
    assert.equal(resB.filesApplied, false);
    assert.equal(resB.swapMode, 'windows_file_fallback');
    assert.equal(resB.rollbackStatus, 'restored');
    assert.equal(fileRenameCount, 3, '逐文件回滚必须经由自定义 fileRenameSyncImpl 钩子');
    for (const rel of RELEASE_BUNDLE_FILES) {
      assert.equal(
        fs.readFileSync(path.join(targetB, rel)).equals(oldBuffers.get(rel)!),
        true,
        `降级逐文件回滚后 ${rel} 必须逐字节恢复`,
      );
    }

    // B2. 自定义 fileRenameSyncImpl 允许首个文件改名、拒绝第二个及后续改名 -> 回滚必须走钩子并报 partial_rollback_failed
    const targetB2 = path.join(fakeTemp, 'plugin-b2');
    const dataB2 = path.join(fakeTemp, 'data-b2');
    fs.mkdirSync(dataB2, { recursive: true });
    writeBundleMap(targetB2, oldBuffers);
    let fileRenameCountB2 = 0;
    const resB2 = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: targetB2,
      pluginDataDir: dataB2,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 0,
      hooks: {
        renameSyncImpl: () => {
          throw makeErrnoError('EBUSY', 'simulated first directory rename EBUSY');
        },
        fileRenameSyncImpl: (oldPath, newPath) => {
          fileRenameCountB2 += 1;
          if (fileRenameCountB2 >= 2) {
            throw makeErrnoError('EBUSY', `simulated file rename failure #${fileRenameCountB2}`);
          }
          fs.renameSync(oldPath, newPath);
        },
      },
    });
    assert.equal(resB2.ok, false);
    assert.equal(resB2.filesApplied, false);
    assert.equal(resB2.swapMode, 'windows_file_fallback');
    assert.equal(resB2.rollbackStatus, 'partial_rollback_failed');
    assert.equal(fileRenameCountB2, 3, '逐文件回滚被拒同样必须经由自定义 fileRenameSyncImpl 钩子');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('回归 8：确定性同步信号模拟旧子进程等待释放 Sidecar 内核锁后抢占，安装器检出 postReleaseConflictDetected=true + filesApplied=true 并以非 0 退出语义失败', async () => {
  const root = mkTmp('ovsr-li-conflict-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  const targetPlugin = path.join(fakeTemp, 'plugin');
  const targetData = path.join(fakeTemp, 'data');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(targetData, { recursive: true });

  // 子进程预先载入模块，收到 "GO" 信号后立刻抢占 Sidecar 内核锁并回传 "ACQUIRED"
  const waiterScript = `
    import { tryAcquireSidecarKernelMutex } from ${JSON.stringify(
      pathToFileURL(path.join(REPO_ROOT, 'packages', 'platform', 'src', 'kernel-mutex.ts')).href,
    )};
    const dataDir = process.argv[1];
    process.stdout.write('READY\\n');
    let handle = null;
    process.stdin.setEncoding('utf8');
    let buf = '';
    process.stdin.on('data', async (chunk) => {
      buf += chunk;
      while (buf.includes('\\n')) {
        const idx = buf.indexOf('\\n');
        const cmd = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (cmd === 'GO') {
          const res = await tryAcquireSidecarKernelMutex(dataDir);
          if (!res.acquired) {
            process.stdout.write('FAILED_LOCK\\n');
            process.exit(2);
          }
          handle = res.handle;
          process.stdout.write('ACQUIRED\\n');
        } else if (cmd === 'STOP') {
          if (handle) await handle.release();
          process.exit(0);
        }
      }
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', waiterScript, targetData], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const seenLines: string[] = [];
  const lineWaiters: Array<{
    readonly expected: string;
    readonly finish: (err?: Error) => void;
  }> = [];
  let childTerminalInfo: string | null = null;
  const rejectAllLineWaiters = (reason: string): void => {
    childTerminalInfo = reason;
    for (const waiter of lineWaiters.splice(0)) {
      waiter.finish(
        new Error(
          `子进程在等待 ${waiter.expected} 时提前结束（${reason}）out=${seenLines.join('|')}`,
        ),
      );
    }
  };
  const stdoutSplitter = createUtf8LineSplitter((raw) => {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return;
    seenLines.push(trimmed);
    for (let i = lineWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = lineWaiters[i]!;
      if (trimmed === waiter.expected || trimmed.includes(waiter.expected)) {
        lineWaiters.splice(i, 1);
        waiter.finish();
      }
    }
  });
  const onStdoutData = (chunk: Buffer) => stdoutSplitter.push(chunk);
  const onStdoutEnd = () => stdoutSplitter.end();
  const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
    rejectAllLineWaiters(`code=${String(code)}, signal=${String(signal)}`);
  };
  const onChildError = (err: Error) => {
    rejectAllLineWaiters(`error=${err.message}`);
  };
  child.stdout.on('data', onStdoutData);
  child.stdout.once('end', onStdoutEnd);
  child.once('exit', onChildExit);
  child.once('error', onChildError);

  const waitForLine = (expected: string, timeoutMs = 8_000): Promise<void> => {
    if (seenLines.some((line) => line === expected || line.includes(expected))) {
      return Promise.resolve();
    }
    if (childTerminalInfo !== null || child.exitCode !== null || child.signalCode !== null) {
      const info =
        childTerminalInfo ?? `code=${String(child.exitCode)}, signal=${String(child.signalCode)}`;
      return Promise.reject(
        new Error(`子进程在等待 ${expected} 前已退出（${info}）out=${seenLines.join('|')}`),
      );
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const entry = {
        expected,
        finish(err?: Error) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const idx = lineWaiters.indexOf(entry);
          if (idx !== -1) lineWaiters.splice(idx, 1);
          if (err) reject(err);
          else resolve();
        },
      };
      const timer = setTimeout(() => {
        entry.finish(new TestTimeoutError('business', timeoutMs, `等待子进程输出 ${expected}`));
      }, timeoutMs);
      lineWaiters.push(entry);
    });
  };

  try {
    await waitForLine('READY');

    const srcDir = path.join(root, 'src-next');
    await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
    const srcBuffers = readBundleMap(srcDir);
    const oldBuffers = new Map(srcBuffers);
    oldBuffers.set('runtime/run-sidecar.mjs', Buffer.from('// old-sidecar\n', 'utf8'));
    writeBundleMap(targetPlugin, oldBuffers);

    const res = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: targetPlugin,
      pluginDataDir: targetData,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 50,
      hooks: {
        beforePostReleaseCheckHook: async () => {
          const acquiredPromise = waitForLine('ACQUIRED');
          child.stdin.write('GO\n');
          await acquiredPromise;
        },
      },
    });

    assert.equal(res.filesApplied, true, '磁盘文件应已完成替换');
    assert.equal(res.postReleaseConflictDetected, true, '必须检出释放后并发占锁冲突');
    assert.equal(res.ok, false, 'CLI 必须据此以非 0 退出');
    assert.equal(res.diagnosticCode, 'POST_RELEASE_CONFLICT');
    assert.ok(res.actionHints[0]?.includes('【高优告警】'));
    assert.equal(
      fs.readFileSync(path.join(targetPlugin, 'runtime/run-sidecar.mjs')).equals(
        srcBuffers.get('runtime/run-sidecar.mjs')!,
      ),
      true,
    );

    // 同步验证真实 CLI 主入口（scripts/install-release.ts）在 POST_RELEASE_CONFLICT（ok:false + filesApplied:true）时严格以非 0 退出
    const cliArcDir = path.join(root, 'cli-conflict-arc');
    const cliArc = await createReleaseArchive({ profile: 'release', outDir: cliArcDir });
    const cliPlugin = path.join(fakeTemp, 'cli-conflict-plugin');
    const cliData = path.join(fakeTemp, 'cli-conflict-data');
    fs.mkdirSync(cliData, { recursive: true });
    const relSrcDir = path.join(root, 'cli-conflict-old');
    await assembleRelease({ profile: 'release', targetDir: relSrcDir, minify: false });
    const relOldBufs = readBundleMap(relSrcDir);
    relOldBufs.set('runtime/run-sidecar.mjs', Buffer.from('// old-rel-sidecar\n', 'utf8'));
    writeBundleMap(cliPlugin, relOldBufs);

    const preloadPath = path.join(root, 'inject-post-release-conflict.mjs');
    fs.writeFileSync(
      preloadPath,
      [
        "import net from 'node:net';",
        'const origListen = net.Server.prototype.listen;',
        'let sidecarLockCount = 0;',
        'net.Server.prototype.listen = function patchedListen(opts, ...rest) {',
        "  if (opts && typeof opts === 'object' && typeof opts.path === 'string' && opts.path.includes('ovsr-sidecar-lock')) {",
        '    sidecarLockCount += 1;',
        '    if (sidecarLockCount === 2) {',
        "      const err = new Error('simulated post-release conflict');",
        "      err.code = 'EADDRINUSE';",
        "      queueMicrotask(() => this.emit('error', err));",
        '      return this;',
        '    }',
        '  }',
        '  return origListen.call(this, opts, ...rest);',
        '};',
      ].join('\n'),
      'utf8',
    );
    const cliConflictRun = spawnSync(
      process.execPath,
      [
        '--import',
        pathToFileURL(preloadPath).href,
        path.join(REPO_ROOT, 'scripts', 'install-release.ts'),
        '--apply',
        '--json',
        '--archive',
        cliArc.archivePath,
        '--target-plugin-dir',
        cliPlugin,
        '--plugin-data',
        cliData,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(cliConflictRun.status, 1, `POST_RELEASE_CONFLICT 下 CLI 必须以 1 退出，stderr=${cliConflictRun.stderr}`);
    const cliPayload = JSON.parse(cliConflictRun.stdout) as {
      readonly ok: boolean;
      readonly filesApplied: boolean;
      readonly postReleaseConflictDetected: boolean;
      readonly diagnosticCode?: string;
    };
    assert.equal(cliPayload.ok, false);
    assert.equal(cliPayload.filesApplied, true);
    assert.equal(cliPayload.postReleaseConflictDetected, true);
    assert.equal(cliPayload.diagnosticCode, 'POST_RELEASE_CONFLICT');
  } finally {
    await runTeardown({
      stopProcesses: [
        async () => {
          child.stdout.off('data', onStdoutData);
          child.stdout.off('end', onStdoutEnd);
          child.off('exit', onChildExit);
          child.off('error', onChildError);
          if (child.exitCode === null && child.signalCode === null) {
            try {
              if (!child.stdin.destroyed && !child.stdin.writableEnded) {
                child.stdin.write('STOP\n');
                child.stdin.end();
              }
            } catch {
              // 忽略已断开管道，下方有界等待或强杀兜底
            }
            try {
              await waitForChildExit(child, 3_000, {
                kind: 'cleanup',
                destroyStreamsOnExit: true,
                label: `等待互斥抢占子进程 PID=${String(child.pid ?? 'unknown')} 优雅退出`,
              });
            } catch {
              await killAndWaitChild(child, {
                label: `强杀超时未退出的互斥抢占子进程 PID=${String(child.pid ?? 'unknown')}`,
              });
            }
          } else {
            await waitForChildExit(child, 2_000, {
              kind: 'cleanup',
              destroyStreamsOnExit: true,
              label: `等待已退出互斥抢占子进程 PID=${String(child.pid ?? 'unknown')} 管道收尾`,
            });
          }
        },
      ],
      removeDirs: [root],
    });
  }
});

test(`回归 9 & 10：ZIP 单次验包内存字节绑定（验包后篡改磁盘 ZIP 无影响）、up_to_date 不排空、无 DB 首次刷新、同版本号本地刷新且零污染 ${RELEASE_BUNDLE_FILES.length} 文件发行包`, async () => {
  const root = mkTmp('ovsr-li-arc-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  const releaseOut = path.join(root, 'release');
  const targetPlugin = path.join(fakeTemp, 'rel-plugin');
  const targetData = path.join(fakeTemp, 'rel-data');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(targetData, { recursive: true });

  try {
    const archive = await createReleaseArchive({ profile: 'release', outDir: releaseOut });

    // A. verifyReleaseArchive 对外返回对象不含 fileBuffers；verifyAndLoadReleaseArchive 直接返回内存 Buffer
    const legacyShape = verifyReleaseArchive({
      archivePath: archive.archivePath,
      profile: 'release',
      homeDir: fakeHome,
    });
    assert.equal('fileBuffers' in legacyShape, false, 'verifyReleaseArchive 不得泄漏 fileBuffers 字段');

    const loaded = verifyAndLoadReleaseArchive({
      archivePath: archive.archivePath,
      profile: 'release',
      homeDir: fakeHome,
    });
    assert.equal(loaded.fileBuffers.size, RELEASE_BUNDLE_FILES.length);

    // 验证 scripts/*.ts 绝对未污染发行包
    assert.deepEqual([...loaded.files].sort(), [...RELEASE_BUNDLE_FILES].sort());
    assert.equal(
      loaded.files.some((f) => f.includes('local-install') || f.includes('refresh-next') || f.includes('install-release')),
      false,
    );

    // B. 验包后篡改磁盘上的同名 ZIP -> 传入已验内存字节仍严格写入原验包内容
    fs.writeFileSync(archive.archivePath, Buffer.from('CORRUPTED_AFTER_VERIFY'));
    const installRes = await runLocalInstall({
      profile: 'release',
      apply: true,
      sourceBuffers: loaded.fileBuffers,
      sourceLabel: `archive:${loaded.archiveName}`,
      sourceVersion: loaded.version,
      targetPluginDir: targetPlugin,
      pluginDataDir: targetData,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 0,
    });
    assert.equal(installRes.ok, true);
    assert.equal(installRes.changeClass, 'first_install');
    for (const rel of RELEASE_BUNDLE_FILES) {
      assert.equal(
        fs.readFileSync(path.join(targetPlugin, rel)).equals(loaded.fileBuffers.get(rel)!),
        true,
        `写入文件 ${rel} 必须严格等于验包时的内存字节`,
      );
    }

    // C. 静态包全部文件字节完全一致 -> up_to_date 不排空不写盘
    const upToDateRes = await runLocalInstall({
      profile: 'release',
      apply: true,
      sourceBuffers: loaded.fileBuffers,
      sourceLabel: `archive:${loaded.archiveName}`,
      sourceVersion: loaded.version,
      targetPluginDir: targetPlugin,
      pluginDataDir: targetData,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 0,
    });
    assert.equal(upToDateRes.ok, true);
    assert.equal(upToDateRes.status, 'up_to_date');
    assert.equal(upToDateRes.filesApplied, false);
    assert.equal(upToDateRes.drainedRunningSidecar, false);
    assert.equal(upToDateRes.sidecarMutexHeldAtProbe, null);
    assert.ok(upToDateRes.message.includes('不证明内存运行中进程已更新'));

    // D. 已装未启用无 DB 场景下运行入口变更可正常刷新（allowMissing 生效）
    fs.writeFileSync(path.join(targetPlugin, 'runtime/run-sidecar.mjs'), '// older-no-db\n', 'utf8');
    assert.equal(fs.existsSync(path.join(targetData, 'overseer-v4.sqlite')), false);
    const noDbRefresh = await runLocalInstall({
      profile: 'release',
      apply: true,
      sourceBuffers: loaded.fileBuffers,
      sourceLabel: `archive:${loaded.archiveName}`,
      sourceVersion: loaded.version,
      targetPluginDir: targetPlugin,
      pluginDataDir: targetData,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 0,
    });
    assert.equal(noDbRefresh.ok, true);
    assert.equal(noDbRefresh.status, 'applied');
    assert.equal(noDbRefresh.changeClass, 'runtime_change');

    // E. install-release.ts 同版本号（v5.6.0 -> v5.6.0）本地刷新通过且不改动版本元数据
    const freshArchive = await createReleaseArchive({
      profile: 'release',
      outDir: path.join(root, 'release-same-ver'),
    });
    const sameVerTarget = path.join(fakeTemp, 'rel-same-ver-plugin');
    const sameVerData = path.join(fakeTemp, 'rel-same-ver-data');
    fs.mkdirSync(sameVerData, { recursive: true });
    writeBundleMap(sameVerTarget, loaded.fileBuffers);
    fs.writeFileSync(path.join(sameVerTarget, 'README.md'), '# prior same-version build\n', 'utf8');

    const pkgBefore = fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8');
    const sameVerRes = await runInstallRelease({
      apply: true,
      archivePath: freshArchive.archivePath,
      expectedVersion: OVERSEER_VERSION,
      targetPluginDir: sameVerTarget,
      pluginDataDir: sameVerData,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 0,
    });
    assert.equal(sameVerRes.ok, true);
    assert.equal(sameVerRes.sourceVersion, OVERSEER_VERSION);
    assert.equal(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'), pkgBefore);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('回归 11：Windows 降级前复验拦截外部修改与未知文件；外层持锁目标与实际解析漂移即刻阻断；CLI 拒绝后续选项充当缺失路径值', async () => {
  const root = mkTmp('ovsr-li-cycle2-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  const srcDir = path.join(root, 'src-next');
  const targetA = path.join(fakeTemp, 'plugin-a');
  const dataA = path.join(fakeTemp, 'data-a');
  const targetB = path.join(fakeTemp, 'plugin-b');
  fs.mkdirSync(dataA, { recursive: true });
  fs.mkdirSync(targetB, { recursive: true });

  try {
    // 1. CLI 解析拒绝后续标志被误当成缺失路径值
    assert.throws(
      () => parseLocalInstallArgs(['--apply', '--target-plugin-dir', targetA, '--plugin-data', '--apply'], 'next'),
      (err: unknown) => err instanceof LocalInstallError && err.code === 'MISSING_CLI_VALUE',
    );

    await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
    const srcBufs = readBundleMap(srcDir);
    const oldBufs = new Map(srcBufs);
    oldBufs.set('runtime/run-sidecar.mjs', Buffer.from('// old-sidecar\n', 'utf8'));
    writeBundleMap(targetA, oldBufs);

    // 2. B1 组合回归：beforeFirstRenameHook 修改 runtime/run-mcp.mjs 且首次改名遇 EBUSY -> 降级前拦截 target_dir_drifted，外部修改完好保留
    const externalMcpContent = Buffer.from('// external-edit-must-survive\n', 'utf8');
    let firstRenameHit = false;
    await assert.rejects(
      () =>
        runLocalInstall({
          profile: 'next',
          apply: true,
          sourceBuffers: srcBufs,
          sourceLabel: 'b1-drift-before-fallback',
          targetPluginDir: targetA,
          pluginDataDir: dataA,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
          postReleaseSettleMs: 0,
          hooks: {
            beforeFirstRenameHook: ({ targetDir }) => {
              fs.writeFileSync(path.join(targetDir, 'runtime/run-mcp.mjs'), externalMcpContent);
            },
            renameSyncImpl: (from, to) => {
              if (path.resolve(from) === path.resolve(targetA) && !firstRenameHit) {
                firstRenameHit = true;
                const e = new Error('simulated EBUSY') as NodeJS.ErrnoException;
                e.code = 'EBUSY';
                throw e;
              }
              fs.renameSync(from, to);
            },
          },
        }),
      (err: unknown) => err instanceof LocalInstallError && err.code === 'target_dir_drifted',
    );
    assert.equal(firstRenameHit, true);
    assert.equal(Buffer.compare(fs.readFileSync(path.join(targetA, 'runtime/run-mcp.mjs')), externalMcpContent), 0);

    // 3. B2 确定性回归：外层入口锁住 targetA2 后，resolveReal 模拟链接重指向 targetB -> 立即抛 target_dir_drifted 且 targetB 零写入
    const relArc = await createReleaseArchive({ profile: 'release', outDir: path.join(root, 'b2-arc') });
    const targetA2 = path.join(fakeTemp, 'plugin-a2-release');
    fs.mkdirSync(targetA2, { recursive: true });
    const aliasLink = path.join(fakeTemp, 'plugin-retarget-alias');
    let resolveTargetCalls = 0;
    const normAlias = path.resolve(aliasLink).toLowerCase();
    await assert.rejects(
      () =>
        runInstallRelease({
          apply: true,
          archivePath: relArc.archivePath,
          targetPluginDir: aliasLink,
          pluginDataDir: dataA,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
          postReleaseSettleMs: 0,
          hooks: {
            resolveReal: (p) => {
              if (path.resolve(p).toLowerCase() === normAlias) {
                resolveTargetCalls += 1;
                return resolveTargetCalls === 1 ? path.resolve(targetA2) : path.resolve(targetB);
              }
              return fs.realpathSync.native(p);
            },
          },
        }),
      (err: unknown) => err instanceof LocalInstallError && err.code === 'target_dir_drifted',
    );
    assert.ok(resolveTargetCalls >= 2);
    assert.deepEqual(fs.readdirSync(targetB), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
