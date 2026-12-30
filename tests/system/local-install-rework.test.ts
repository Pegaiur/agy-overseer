// tests/system/local-install-rework.test.ts — Batch 2 盲审返工专项回归（B1–B5 与 NB1–NB3）

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { IPC_MAJOR, OVERSEER_VERSION } from '@ovsr/protocol';
import { realpathSafe, tryAcquireKernelMutex } from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import {
  RELEASE_BUNDLE_FILES,
  STATIC_RUNTIME_REQUIRED_FILES,
  type ReleaseBundleFile,
} from '../../scripts/bundle-manifest.ts';
import { diffBundleBuffers, scanTargetBundleStrict } from '../../scripts/local-install-scan.ts';
import { assembleRelease } from '../../scripts/build.ts';
import { runInstallRelease } from '../../scripts/install-release.ts';
import {
  INSTALLER_MUTEX_PREFIX,
  INSTALLER_MUTEX_UNIX_SOCKET,
  LocalInstallError,
  buildActionHints,
  formatLocalInstallReport,
  resolveAndValidateInstallPaths,
  resolveDefaultChannelPaths,
  runLocalInstall,
} from '../../scripts/local-install-core.ts';
import { runRefreshNext } from '../../scripts/refresh-next.ts';
import { createReleaseArchive } from '../../scripts/release.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function mkTmp(prefix: string): string {
  return realpathSafe(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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

test('返工 B1：install-release 省略 archivePath 读取仓内 dist/release/ 默认 ZIP 放行（干跑与实刷），仓内源码目录仍拒绝', async () => {
  const root = mkTmp('ovsr-li-b1-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  const fakeRepo = path.join(root, 'fake-repo');
  const targetPlugin = path.join(fakeTemp, 'rel-plugin');
  const targetData = path.join(fakeTemp, 'rel-data');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(targetData, { recursive: true });
  fs.mkdirSync(path.join(fakeRepo, 'packages', 'protocol'), { recursive: true });

  try {
    // 将真实已验包的 release ZIP 放到模拟仓根的 dist/release/ 下
    const releaseOut = path.join(fakeRepo, 'dist', 'release');
    await createReleaseArchive({ profile: 'release', outDir: releaseOut });

    // A. 省略 archivePath 的干跑与实际刷新均必须通过
    const dryRes = await runInstallRelease({
      apply: false,
      repoRoot: fakeRepo,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      targetPluginDir: targetPlugin,
      pluginDataDir: targetData,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.status, 'dry_run');
    // NB1：first_install 干跑也必须包含干跑副作用提示
    assert.ok(dryRes.actionHints[0]?.includes('当前为干跑预览'));

    const applyRes = await runInstallRelease({
      apply: true,
      repoRoot: fakeRepo,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      targetPluginDir: targetPlugin,
      pluginDataDir: targetData,
      postReleaseSettleMs: 0,
    });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.filesApplied, true);

    // B. 指向仓内非 dist/release/ 目录（如 packages/protocol）仍必须拒绝
    const badArchiveInSrc = path.join(fakeRepo, 'packages', 'protocol', 'agy-overseer-v5.6.0-win-local.zip');
    fs.writeFileSync(badArchiveInSrc, 'fake', 'utf8');
    assert.throws(
      () =>
        resolveAndValidateInstallPaths({
          profile: 'release',
          repoRoot: fakeRepo,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          archivePath: badArchiveInSrc,
          targetPluginDir: targetPlugin,
          pluginDataDir: targetData,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'FORBIDDEN_SOURCE_PATH',
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('返工 B2：逐文件替换中第 2 个文件改名成功后读回复验失败，必须同时回滚第 1 与第 2 个文件', async () => {
  const root = mkTmp('ovsr-li-b2-');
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
    oldBuffers.set('README.md', Buffer.from('# old-readme-b2\n', 'utf8'));
    oldBuffers.set('LICENSE', Buffer.from('OLD-LICENSE-B2\n', 'utf8'));
    writeBundleMap(targetPlugin, oldBuffers);

    // 模拟非运行文件原位更新：第 1 个文件正常读回，第 2 个文件 rename 成功后读回抛 I/O 错误
    let readCount = 0;
    const inplaceRes = await runLocalInstall({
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
        readFileSyncImpl: (filePath) => {
          readCount += 1;
          if (readCount === 2) {
            throw new Error('simulated readback EIO after rename');
          }
          return fs.readFileSync(filePath);
        },
      },
    });
    assert.equal(inplaceRes.ok, false);
    assert.equal(inplaceRes.filesApplied, false);
    assert.equal(inplaceRes.rollbackStatus, 'restored');
    assert.equal(fs.readFileSync(path.join(targetPlugin, 'README.md'), 'utf8'), '# old-readme-b2\n');
    assert.equal(fs.readFileSync(path.join(targetPlugin, 'LICENSE'), 'utf8'), 'OLD-LICENSE-B2\n');

    // 同步验证 Windows 第一步 rename 遇 EBUSY 降级路径（改动运行入口文件真实触发）下第 2 个文件读回字节不匹配完整回滚全部 3 个文件
    const fallbackBuffers = new Map(oldBuffers);
    fallbackBuffers.set('runtime/run-sidecar.mjs', Buffer.from('// old-sidecar-b2\n', 'utf8'));
    writeBundleMap(targetPlugin, fallbackBuffers);
    let firstRenameCalled = false;
    let fallbackReadCount = 0;
    const fallbackRes = await runLocalInstall({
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
        renameSyncImpl: () => {
          firstRenameCalled = true;
          const err = new Error('EBUSY') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        },
        readFileSyncImpl: (filePath) => {
          fallbackReadCount += 1;
          if (fallbackReadCount === 2) {
            return Buffer.from('CORRUPTED_READBACK');
          }
          return fs.readFileSync(filePath);
        },
      },
    });
    assert.equal(firstRenameCalled, true, '必须真实触发目录 renameSyncImpl EBUSY 降级');
    assert.equal(fallbackRes.ok, false);
    assert.equal(fallbackRes.filesApplied, false);
    assert.equal(fallbackRes.swapMode, 'windows_file_fallback');
    assert.equal(fallbackRes.rollbackStatus, 'restored');
    assert.equal(fs.readFileSync(path.join(targetPlugin, 'runtime/run-sidecar.mjs'), 'utf8'), '// old-sidecar-b2\n');
    assert.equal(fs.readFileSync(path.join(targetPlugin, 'README.md'), 'utf8'), '# old-readme-b2\n');
    assert.equal(fs.readFileSync(path.join(targetPlugin, 'LICENSE'), 'utf8'), 'OLD-LICENSE-B2\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('返工 B3：首次门禁缺库时仍必须执行二次门禁，拦截二次门禁前出现的未释放 unknown 账本', async () => {
  const root = mkTmp('ovsr-li-b3-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  const targetPlugin = path.join(fakeTemp, 'plugin');
  const targetData = path.join(fakeTemp, 'data');
  const sampleRepo = path.join(root, 'sample-repo');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(targetData, { recursive: true });
  fs.mkdirSync(sampleRepo, { recursive: true });

  try {
    const srcDir = path.join(root, 'src-next');
    await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
    const srcBuffers = readBundleMap(srcDir);

    const dbPath = path.join(targetData, 'overseer-v4.sqlite');
    assert.equal(fs.existsSync(dbPath), false);

    // beforeGate2Hook 异步创建含未释放 unknown 的 DB -> 用同步方式直接预先写好一个 DB 再在钩子 rename 就位
    const stagedDbDir = path.join(root, 'staged-db');
    fs.mkdirSync(stagedDbDir, { recursive: true });
    const stagedDbPath = path.join(stagedDbDir, 'overseer-v4.sqlite');
    const store = await openStore(stagedDbPath);
    try {
      const started = store.startCase({
        requestId: 'req-b3-late-unknown',
        projectId: 'proj-b3',
        projectRoot: sampleRepo,
        frozenCwd: sampleRepo,
        workspace: {
          cwd: sampleRepo,
          checkoutRoot: sampleRepo,
          checkoutKey: 'direct:proj-b3',
          repoKey: 'repo-b3',
          cwdRel: '.',
          gitState: 'non_git',
        },
        workspaceKind: 'direct',
        title: 'Late DB Unknown',
        brief: 'appears between gate 1 and gate 2',
        adapter: 'agy-acp',
        purpose: 'implement',
        access: 'write',
        instanceId: 'sc-b3',
        canonicalIntent: JSON.stringify({ kind: 'single' }),
      });
      store.commitRunSettlementAndAdvance({
        runId: started.runId,
        instanceId: 'sc-b3',
        status: 'unknown',
        reason: 'handle_lost',
      });
    } finally {
      store.close();
    }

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
            beforeGate2Hook: () => {
              fs.renameSync(stagedDbPath, dbPath);
            },
          },
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'ACTIVE_OR_UNKNOWN_RUNS_BLOCKING',
    );
    assert.equal(fs.existsSync(targetPlugin), false, '二次门禁拦截后不得创建或覆盖目标目录');
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('返工 B4/B5/NB1/NB3：自定义目录纯文档遇存活 PID 拒写、入口在源包准备前持锁、禁区 tempDir 拒收、报告展示阻塞 Run 与 CLI 非零退出', async () => {
  const root = mkTmp('ovsr-li-b45-');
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
    oldBuffers.set('README.md', Buffer.from('# old-doc-b4\n', 'utf8'));
    writeBundleMap(targetPlugin, oldBuffers);

    // B4：自定义隔离目录纯文档变更，互斥锁空闲但 PID 存活 -> foreign_sidecar_runtime 拒写零 HTTP
    fs.writeFileSync(
      path.join(targetData, 'sidecar-runtime.json'),
      JSON.stringify({
        host: '127.0.0.1',
        port: 1,
        pid: process.pid,
        instanceId: 'sc-alive-doc',
        ipcMajor: IPC_MAJOR,
        profile: 'next',
        version: OVERSEER_VERSION,
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    );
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
      (e: unknown) => e instanceof LocalInstallError && e.code === 'foreign_sidecar_runtime',
    );
    assert.equal(fs.readFileSync(path.join(targetPlugin, 'README.md'), 'utf8'), '# old-doc-b4\n');

    // B5：入口先获取安装器锁再准备源包（即使 archive 不存在，持锁时也立即报 INSTALLER_LOCK_HELD）
    const relPluginB5 = path.join(fakeTemp, 'rel-plugin-b5');
    const relDataB5 = path.join(fakeTemp, 'rel-data-b5');
    fs.mkdirSync(relPluginB5, { recursive: true });
    fs.mkdirSync(relDataB5, { recursive: true });
    const lockRel = await tryAcquireKernelMutex(
      relPluginB5,
      INSTALLER_MUTEX_PREFIX,
      INSTALLER_MUTEX_UNIX_SOCKET,
    );
    const lock = await tryAcquireKernelMutex(
      targetPlugin,
      INSTALLER_MUTEX_PREFIX,
      INSTALLER_MUTEX_UNIX_SOCKET,
    );
    assert.equal(lockRel.acquired, true);
    assert.equal(lock.acquired, true);
    try {
      await assert.rejects(
        () =>
          runInstallRelease({
            apply: true,
            archivePath: path.join(fakeTemp, 'nonexistent-agy-overseer-v5.6.0-win-local.zip'),
            targetPluginDir: relPluginB5,
            pluginDataDir: relDataB5,
            homeDir: fakeHome,
            tempDir: fakeTemp,
            repoRoot: REPO_ROOT,
          }),
        (e: unknown) => e instanceof LocalInstallError && e.code === 'installer_lock_held',
      );
      await assert.rejects(
        () =>
          runRefreshNext({
            apply: true,
            archivePath: path.join(fakeTemp, 'nonexistent-agy-overseer-next-v5.6.0-win-local.zip'),
            targetPluginDir: targetPlugin,
            pluginDataDir: targetData,
            homeDir: fakeHome,
            tempDir: fakeTemp,
            repoRoot: REPO_ROOT,
          }),
        (e: unknown) => e instanceof LocalInstallError && e.code === 'installer_lock_held',
      );
    } finally {
      if (lockRel.acquired) await lockRel.handle.release();
      if (lock.acquired) await lock.handle.release();
    }

    // NB3：refresh-next 传入指向正式数据目录的 tempDir 时立即拒收零写入
    const relDefaults = resolveDefaultChannelPaths('release', fakeHome);
    fs.mkdirSync(relDefaults.pluginDataDir, { recursive: true });
    await assert.rejects(
      () =>
        runRefreshNext({
          apply: false,
          homeDir: fakeHome,
          tempDir: relDefaults.pluginDataDir,
          targetPluginDir: targetPlugin,
          pluginDataDir: targetData,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'FORBIDDEN_STAGING_TEMP_DIR',
    );
    assert.deepEqual(fs.readdirSync(relDefaults.pluginDataDir), []);

    // NB1：no_change 干跑含副作用说明；文本报告展示 blockingRunIds
    const noChangeDryHints = buildActionHints({
      changeClass: 'no_change',
      changedFiles: [],
      postReleaseConflictDetected: false,
      filesApplied: false,
      apply: false,
    });
    assert.ok(noChangeDryHints[0]?.includes('当前为干跑预览'));

    const reportText = formatLocalInstallReport({
      ok: true,
      status: 'dry_run',
      profile: 'next',
      pluginName: 'agy-overseer-next',
      apply: false,
      isCustomTarget: true,
      targetPluginDir: targetPlugin,
      pluginDataDir: targetData,
      sourceLabel: 'test',
      changeClass: 'runtime_change',
      changedFiles: ['runtime/run-sidecar.mjs'],
      filesApplied: false,
      rollbackStatus: 'none',
      drainedRunningSidecar: false,
      postReleaseConflictDetected: false,
      runtimeStateStatus: 'absent',
      lockFileStatus: 'absent',
      sidecarMutexHeldAtProbe: false,
      dbExistsAtProbe: true,
      blockingRunIds: ['run-blocking-xyz'],
      actionHints: [],
      message: 'dry run',
    });
    assert.ok(reportText.includes('run-blocking-xyz'));

    // NB2：真实 CLI 子进程遇错误（如未知文件拒写）严格以非 0 退出
    fs.writeFileSync(path.join(targetPlugin, 'CLI_UNKNOWN.txt'), 'keep\n', 'utf8');
    const cliRun = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, 'scripts', 'refresh-next.ts'),
        '--target-plugin-dir',
        targetPlugin,
        '--plugin-data',
        targetData,
        '--json',
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(cliRun.status, 0, 'CLI 失败时必须以非 0 退出');
    assert.ok(cliRun.stderr.includes('target_unknown_entries') || cliRun.stderr.includes('ERROR'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('二轮返工 B1/B2/B3/B4：默认目录对调与子目录拦截、缺失文档免排空、临时文件 ENOSPC 清理与失败诚实上报、陈旧死 PID 运行态不误报冲突', async () => {
  const root = mkTmp('ovsr-li-r2-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeTemp, { recursive: true });

  const relDefaults = resolveDefaultChannelPaths('release', fakeHome);
  const nextDefaults = resolveDefaultChannelPaths('next', fakeHome);

  let reloadHits = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/admin/reload') reloadHits += 1;
    res.writeHead(409, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, ipcMajor: IPC_MAJOR, instanceId: 'sc-r2', profile: 'next' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    // B1：正式默认目录对调、目标落入默认数据子目录、数据落入默认插件子目录均抛 DEFAULT_PAIR_MISMATCH
    for (const [targetDir, dataDir] of [
      [relDefaults.pluginDataDir, relDefaults.pluginDir],
      [path.join(relDefaults.pluginDataDir, 'nested-plugin'), relDefaults.pluginDataDir],
      [relDefaults.pluginDir, path.join(relDefaults.pluginDir, 'nested-data')],
      [path.join(relDefaults.pluginDataDir, 'nested-plugin'), path.join(fakeTemp, 'safe-data')],
      [path.join(fakeTemp, 'safe-plugin'), path.join(relDefaults.pluginDir, 'nested-data')],
    ] as const) {
      assert.throws(
        () =>
          resolveAndValidateInstallPaths({
            profile: 'release',
            targetPluginDir: targetDir,
            pluginDataDir: dataDir,
            homeDir: fakeHome,
            tempDir: fakeTemp,
            repoRoot: REPO_ROOT,
          }),
        (e: unknown) => e instanceof LocalInstallError && e.code === 'DEFAULT_PAIR_MISMATCH',
      );
    }

    // B2：在线默认通道分别单独缺失 README.md / LICENSE / NOTICE，一律走 non_runtime_inplace 零排空
    const srcDir = path.join(root, 'src-next');
    await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
    const srcBuffers = readBundleMap(srcDir);
    fs.mkdirSync(nextDefaults.pluginDataDir, { recursive: true });
    for (const docFile of ['README.md', 'LICENSE', 'NOTICE'] as const) {
      writeBundleMap(nextDefaults.pluginDir, srcBuffers);
      fs.unlinkSync(path.join(nextDefaults.pluginDir, docFile));
      const res = await runLocalInstall({
        profile: 'next',
        apply: true,
        sourceBuffers: srcBuffers,
        sourceLabel: 'test',
        homeDir: fakeHome,
        tempDir: fakeTemp,
        repoRoot: REPO_ROOT,
      });
      assert.equal(res.ok, true);
      assert.equal(res.changeClass, 'non_runtime_change');
      assert.equal(res.swapMode, 'non_runtime_inplace');
      assert.equal(res.drainedRunningSidecar, false);
      assert.deepEqual(res.changedFiles, [docFile]);
      assert.equal(fs.existsSync(path.join(nextDefaults.pluginDir, docFile)), true);
      assert.ok(res.actionHints.some((h) => h.includes('已免排空原位更新')));
    }
    assert.equal(reloadHits, 0);

    // B3：写第 2 个临时文件遇 ENOSPC -> 删除残留 .ovsr-tmp-* 并完整回滚；清理也失败则诚实报 partial_rollback_failed
    const b3Plugin = path.join(fakeTemp, 'b3-plugin');
    const b3Data = path.join(fakeTemp, 'b3-data');
    fs.mkdirSync(b3Data, { recursive: true });
    const b3Old = new Map(srcBuffers);
    b3Old.set('README.md', Buffer.from('# old-b3\n', 'utf8'));
    b3Old.set('LICENSE', Buffer.from('OLD-LIC-B3\n', 'utf8'));
    writeBundleMap(b3Plugin, b3Old);

    let writeCall = 0;
    const enospcRes = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: b3Plugin,
      pluginDataDir: b3Data,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      hooks: {
        writeFileSyncImpl: (filePath, data) => {
          writeCall += 1;
          if (writeCall === 2) {
            fs.writeFileSync(filePath, data.subarray(0, 4));
            const err = new Error('ENOSPC: no space left on device') as NodeJS.ErrnoException;
            err.code = 'ENOSPC';
            throw err;
          }
          fs.writeFileSync(filePath, data);
        },
      },
    });
    assert.equal(writeCall, 2);
    assert.equal(enospcRes.ok, false);
    assert.equal(enospcRes.rollbackStatus, 'restored');
    assert.equal(fs.readdirSync(b3Plugin).some((n) => n.startsWith('.ovsr-tmp-')), false, '不得残留 .ovsr-tmp-*');
    assert.equal(fs.readFileSync(path.join(b3Plugin, 'README.md'), 'utf8'), '# old-b3\n');

    writeCall = 0;
    const enospcCleanupFailRes = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: b3Plugin,
      pluginDataDir: b3Data,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      hooks: {
        writeFileSyncImpl: (filePath, data) => {
          writeCall += 1;
          if (writeCall === 2) {
            fs.writeFileSync(filePath, data.subarray(0, 4));
            const err = new Error('ENOSPC') as NodeJS.ErrnoException;
            err.code = 'ENOSPC';
            throw err;
          }
          fs.writeFileSync(filePath, data);
        },
        unlinkSyncImpl: () => {
          throw new Error('simulated unlink EPERM');
        },
      },
    });
    assert.equal(writeCall, 2);
    assert.equal(enospcCleanupFailRes.ok, false);
    assert.equal(enospcCleanupFailRes.rollbackStatus, 'partial_rollback_failed');
    for (const f of fs.readdirSync(b3Plugin)) {
      if (f.startsWith('.ovsr-tmp-')) fs.unlinkSync(path.join(b3Plugin, f));
    }

    // B4：切换前已存在陈旧死 PID sidecar-runtime.json 且互斥始终空闲 -> 正常成功不误报冲突；若释放后被替换则检出冲突
    const b4Plugin = path.join(fakeTemp, 'b4-plugin');
    const b4Data = path.join(fakeTemp, 'b4-data');
    fs.mkdirSync(b4Data, { recursive: true });
    const b4Old = new Map(srcBuffers);
    b4Old.set('runtime/run-sidecar.mjs', Buffer.from('// old-b4\n', 'utf8'));
    writeBundleMap(b4Plugin, b4Old);
    const b4Db = await openStore(path.join(b4Data, 'overseer-v4.sqlite'));
    b4Db.close();
    const b4RuntimePath = path.join(b4Data, 'sidecar-runtime.json');
    fs.writeFileSync(
      b4RuntimePath,
      JSON.stringify({
        host: '127.0.0.1',
        port: addr.port,
        pid: 999999,
        instanceId: 'sc-stale-dead',
        ipcMajor: IPC_MAJOR,
        profile: 'next',
        version: OVERSEER_VERSION,
        startedAt: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    const staleOkRes = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: b4Plugin,
      pluginDataDir: b4Data,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 30,
      hooks: { isPidAliveFn: () => false },
    });
    assert.equal(staleOkRes.ok, true);
    assert.equal(staleOkRes.postReleaseConflictDetected, false);
    assert.equal(staleOkRes.filesApplied, true);

    writeBundleMap(b4Plugin, b4Old);
    const changedConflictRes = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: b4Plugin,
      pluginDataDir: b4Data,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
      postReleaseSettleMs: 30,
      hooks: {
        isPidAliveFn: () => false,
        beforePostReleaseCheckHook: () => {
          fs.writeFileSync(
            b4RuntimePath,
            JSON.stringify({
              host: '127.0.0.1',
              port: addr.port,
              pid: 888888,
              instanceId: 'sc-newly-spawned',
              ipcMajor: IPC_MAJOR,
              profile: 'next',
              version: OVERSEER_VERSION,
              startedAt: '2026-01-02T00:00:00.000Z',
            }),
            'utf8',
          );
        },
      },
    });
    assert.equal(changedConflictRes.ok, false);
    assert.equal(changedConflictRes.filesApplied, true);
    assert.equal(changedConflictRes.postReleaseConflictDetected, true);
    assert.equal(changedConflictRes.diagnosticCode, 'POST_RELEASE_CONFLICT');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('P1a 回归：旧 11 文件齐全仅新增 2 篇同级专题判 non_runtime_change（不排空），缺运行必检 8 项判 runtime_change，未知文件仍报 target_unknown_entries', async () => {
  const root = mkTmp('ovsr-li-p1a-13files-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeTemp, { recursive: true });

  const newTopics: readonly ReleaseBundleFile[] = [
    'skills/overseer/multi-window.md',
    'skills/overseer/ops-and-params.md',
  ];

  try {
    // 1. 显式 8 项运行必检契约：必须完整包含原 8 项，绝不被新增专题挤出
    assert.deepEqual([...STATIC_RUNTIME_REQUIRED_FILES], [
      'plugin.json',
      'mcp_config.json',
      'rules/AGENTS.md',
      'skills/overseer/SKILL.md',
      'skills/overseer/workers-config.md',
      'dist/board.html',
      'runtime/run-mcp.mjs',
      'runtime/run-sidecar.mjs',
    ]);

    const srcDir = path.join(root, 'src-next-13');
    await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
    const srcBuffers = readBundleMap(srcDir);

    // 2. 旧 11 文件齐全、仅缺 2 篇新增同级专题 -> 默认通道判 non_runtime_change 且不排空
    const nextDefaults = resolveDefaultChannelPaths('next', fakeHome);
    const old11Buffers = new Map<ReleaseBundleFile, Buffer>(srcBuffers);
    for (const rel of newTopics) {
      old11Buffers.delete(rel);
    }
    writeBundleMap(nextDefaults.pluginDir, old11Buffers);
    fs.mkdirSync(nextDefaults.pluginDataDir, { recursive: true });

    const preScan = scanTargetBundleStrict(nextDefaults.pluginDir);
    assert.equal(preScan.ok, true);
    if (preScan.ok) {
      const preDiff = diffBundleBuffers(preScan, srcBuffers);
      assert.equal(preDiff.changeClass, 'non_runtime_change');
      assert.deepEqual([...preDiff.addedFiles].sort(), [...newTopics].sort());
    }

    const applied = await runLocalInstall({
      profile: 'next',
      apply: true,
      sourceBuffers: srcBuffers,
      sourceLabel: 'p1a-11-to-13',
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.changeClass, 'non_runtime_change');
    assert.equal(applied.swapMode, 'non_runtime_inplace');
    assert.equal(applied.drainedRunningSidecar, false);
    assert.deepEqual([...applied.changedFiles].sort(), [...newTopics].sort());

    // 3. 缺失原 8 项运行必检之一（分别测非入口文档 workers-config.md 与运行入口 run-sidecar.mjs）-> 均必须判为 runtime_change
    for (const reqRel of ['skills/overseer/workers-config.md', 'runtime/run-sidecar.mjs'] as const) {
      const missingRequiredDir = path.join(fakeTemp, `missing-${path.posix.basename(reqRel)}`);
      const missingOneBuffers = new Map<ReleaseBundleFile, Buffer>(srcBuffers);
      missingOneBuffers.delete(reqRel);
      writeBundleMap(missingRequiredDir, missingOneBuffers);
      const missingScan = scanTargetBundleStrict(missingRequiredDir);
      assert.equal(missingScan.ok, true);
      if (missingScan.ok) {
        const missingDiff = diffBundleBuffers(missingScan, srcBuffers);
        assert.equal(missingDiff.changeClass, 'runtime_change', `缺失原 8 项必检 ${reqRel} 应判 runtime_change`);
      }
    }

    // 4. 白名单外未知文件 -> 严禁放宽保护，仍以 target_unknown_entries 拒收
    const unknownDir = path.join(fakeTemp, 'unknown-entry-plugin');
    writeBundleMap(unknownDir, srcBuffers);
    fs.writeFileSync(path.join(unknownDir, 'skills', 'overseer', 'extra.md'), '# unknown\n', 'utf8');
    const unknownScan = scanTargetBundleStrict(unknownDir);
    assert.equal(unknownScan.ok, false);
    if (!unknownScan.ok) {
      assert.equal(unknownScan.reason, 'target_unknown_entries');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
