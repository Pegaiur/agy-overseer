// tests/system/local-install.test.ts — 本机双入口刷新隔离/归属/门禁系统回归（覆盖项 1–4）

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IPC_MAJOR, OVERSEER_VERSION, resolvePluginIdentity } from '@ovsr/protocol';
import {
  realpathSafe,
  resolveKernelMutexPath,
  resolveSidecarKernelMutexPath,
  tryAcquireSidecarKernelMutex,
} from '@ovsr/platform';
import { openStore } from '@ovsr/store';
import { RELEASE_BUNDLE_FILES, type ReleaseBundleFile } from '../../scripts/bundle-manifest.ts';
import { assembleRelease } from '../../scripts/build.ts';
import {
  INSTALLER_MUTEX_PREFIX,
  INSTALLER_MUTEX_UNIX_SOCKET,
  LocalInstallError,
  buildActionHints,
  inspectLockFile,
  parseLocalInstallArgs,
  resolveAndValidateInstallPaths,
  resolveDefaultChannelPaths,
  runLocalInstall,
} from '../../scripts/local-install-core.ts';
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

function seedEmptyStore(dbPath: string): Promise<void> {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  return openStore(dbPath).then((s) => s.close());
}

/** 启动独立子进程占用指定数据目录的 Sidecar 内核互斥锁，并有界等待其发送 ready 信号；启动失败在内部立即强杀回收。 */
async function spawnMutexHolderProcess(
  dataDir: string,
  options: {
    readonly readyTimeoutMs?: number;
    readonly onCleanupFailure?: (err: unknown) => void;
  } = {},
): Promise<{
  readonly pid: number;
  readonly stop: () => Promise<void>;
}> {
  const readyTimeoutMs = options.readyTimeoutMs ?? 8_000;
  const script = `
    import { tryAcquireSidecarKernelMutex } from ${JSON.stringify(
      pathToFileURL(path.join(REPO_ROOT, 'packages', 'platform', 'src', 'kernel-mutex.ts')).href,
    )};
    const res = await tryAcquireSidecarKernelMutex(process.argv[1]);
    if (!res.acquired) {
      process.stdout.write('LOCK_FAILED\\n');
      process.exit(2);
    }
    process.stdout.write('LOCK_HELD\\n');
    const timer = setInterval(() => {}, 10_000);
    process.stdin.resume();
    process.stdin.once('data', async () => {
      clearInterval(timer);
      await res.handle.release();
      process.stdout.write('LOCK_RELEASED\\n');
      process.exit(0);
    });
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dataDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const lines: string[] = [];
      const stderrDecoder = new StringDecoder('utf8');
      let errText = '';
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.stdout.off('data', onData);
        child.stdout.off('end', onStdoutEnd);
        child.stderr.off('data', onErr);
        child.off('exit', onExit);
        child.off('error', onError);
        if (err) reject(err);
        else resolve();
      };
      const splitter = createUtf8LineSplitter((raw) => {
        const line = raw.trim();
        if (line.length === 0) return;
        lines.push(line);
        if (line === 'LOCK_HELD') {
          finish();
        } else if (line === 'LOCK_FAILED') {
          finish(new Error(`子进程未能取得互斥锁：${lines.join('|')} ${errText}`));
        }
      });
      const onData = (buf: Buffer) => splitter.push(buf);
      const onStdoutEnd = () => splitter.end();
      const onErr = (buf: Buffer) => {
        errText += stderrDecoder.write(buf);
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        errText += stderrDecoder.end();
        finish(new Error(`互斥子进程提前退出 code=${String(code)} signal=${String(signal)} err=${errText}`));
      };
      const onError = (err: Error) => {
        errText += stderrDecoder.end();
        finish(new Error(`互斥子进程启动失败：${err.message} err=${errText}`, { cause: err }));
      };
      const timer = setTimeout(() => {
        finish(new TestTimeoutError('business', readyTimeoutMs, '等待互斥锁辅助子进程输出 LOCK_HELD'));
      }, readyTimeoutMs);
      child.stdout.on('data', onData);
      child.stdout.once('end', onStdoutEnd);
      child.stderr.on('data', onErr);
      child.once('exit', onExit);
      child.once('error', onError);
    });
  } catch (err) {
    try {
      await killAndWaitChild(child, { label: '回收启动失败的互斥锁辅助子进程' });
    } catch (cleanupErr) {
      // 同步通知外层 runTeardown，确保回收失败时 Phase 1 仍标记失败并跳过 Phase 2 删目录
      options.onCleanupFailure?.(cleanupErr);
      throw new AggregateError(
        [err, cleanupErr],
        '互斥锁辅助子进程启动失败且强杀回收也失败。',
      );
    }
    throw err;
  }
  return {
    pid: child.pid!,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) {
        await waitForChildExit(child, 2_000, {
          kind: 'cleanup',
          destroyStreamsOnExit: true,
          label: `收敛已退出互斥锁辅助子进程 PID=${String(child.pid ?? 'unknown')}`,
        });
        return;
      }
      try {
        if (!child.stdin.destroyed && !child.stdin.writableEnded) {
          child.stdin.write('stop\n');
          child.stdin.end();
        }
      } catch {
        // 忽略已断开管道，下方有界等待或强杀兜底
      }
      try {
        await waitForChildExit(child, 3_000, {
          kind: 'cleanup',
          destroyStreamsOnExit: true,
          label: `等待互斥锁辅助子进程 PID=${String(child.pid ?? 'unknown')} 优雅退出`,
        });
      } catch {
        await killAndWaitChild(child, {
          label: `强杀超时未退出的互斥锁辅助子进程 PID=${String(child.pid ?? 'unknown')}`,
        });
      }
    },
  };
}

test('回归 1：跨通道、未成对自定义路径、默认现役与隔离混配、双向重叠、未知文件与符号链接/Junction 逃逸均 Fail-Closed', async () => {
  const root = mkTmp('ovsr-li-iso-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeTemp, { recursive: true });

  const relDefaults = resolveDefaultChannelPaths('release', fakeHome);
  const nextDefaults = resolveDefaultChannelPaths('next', fakeHome);
  const safePlugin = path.join(fakeTemp, 'safe-plugin');
  const safeData = path.join(fakeTemp, 'safe-data');
  fs.mkdirSync(safePlugin, { recursive: true });
  fs.mkdirSync(safeData, { recursive: true });

  try {
    // 1. CLI 解析：拒 --profile 覆盖、拒重复参数、拒单侧自定义路径
    assert.throws(() => parseLocalInstallArgs(['--profile=release'], 'next'), /硬锁通道/);
    assert.throws(() => parseLocalInstallArgs(['--apply', '--apply'], 'next'), /不允许重复/);
    assert.throws(() => parseLocalInstallArgs(['--target-plugin-dir', safePlugin], 'next'), /成对/);
    assert.throws(() => parseLocalInstallArgs(['--plugin-data', safeData], 'next'), /成对/);

    // 2. 安装器命名空间互斥锁与 Sidecar 数据目录锁物理隔离
    assert.notEqual(
      resolveKernelMutexPath(safeData, INSTALLER_MUTEX_PREFIX, INSTALLER_MUTEX_UNIX_SOCKET),
      resolveSidecarKernelMutexPath(safeData),
    );

    // 3. 跨通道目录互禁、默认与自定义混配拦截
    assert.throws(
      () =>
        resolveAndValidateInstallPaths({
          profile: 'next',
          targetPluginDir: relDefaults.pluginDir,
          pluginDataDir: safeData,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'CROSS_CHANNEL_PATH',
    );
    assert.throws(
      () =>
        resolveAndValidateInstallPaths({
          profile: 'release',
          targetPluginDir: nextDefaults.pluginDir,
          pluginDataDir: safeData,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'CROSS_CHANNEL_PATH',
    );
    assert.throws(
      () =>
        resolveAndValidateInstallPaths({
          profile: 'release',
          targetPluginDir: relDefaults.pluginDir,
          pluginDataDir: safeData,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'DEFAULT_PAIR_MISMATCH',
    );
    assert.throws(
      () =>
        resolveAndValidateInstallPaths({
          profile: 'release',
          targetPluginDir: safePlugin,
          pluginDataDir: relDefaults.pluginDataDir,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'DEFAULT_PAIR_MISMATCH',
    );

    // 4. 双向重叠与祖先包含 + 禁区拦截（含 ~/.codex / ~/.hermes / config.json / 仓根）
    assert.throws(
      () =>
        resolveAndValidateInstallPaths({
          profile: 'next',
          targetPluginDir: safePlugin,
          pluginDataDir: path.join(safePlugin, 'nested-data'),
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'TARGET_DATA_OVERLAP',
    );
    assert.throws(
      () =>
        resolveAndValidateInstallPaths({
          profile: 'next',
          targetPluginDir: path.join(safeData, 'nested-plugin'),
          pluginDataDir: safeData,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'TARGET_DATA_OVERLAP',
    );
    for (const bad of [
      path.join(fakeHome, '.codex'),
      path.join(fakeHome, '.hermes'),
      path.join(fakeHome, '.gemini', 'config', 'config.json'),
      REPO_ROOT,
    ]) {
      assert.throws(
        () =>
          resolveAndValidateInstallPaths({
            profile: 'next',
            targetPluginDir: bad,
            pluginDataDir: safeData,
            homeDir: fakeHome,
            tempDir: fakeTemp,
            repoRoot: REPO_ROOT,
          }),
        (e: unknown) => e instanceof LocalInstallError && e.code === 'FORBIDDEN_PATH_OVERLAP',
      );
    }

    // 5. 自定义目录已有 plugin.json 且 name 跨通道 -> 拒写
    const wrongManifestDir = path.join(fakeTemp, 'wrong-manifest');
    fs.mkdirSync(wrongManifestDir, { recursive: true });
    fs.writeFileSync(
      path.join(wrongManifestDir, 'plugin.json'),
      JSON.stringify({ name: resolvePluginIdentity('release').pluginName }),
      'utf8',
    );
    assert.throws(
      () =>
        resolveAndValidateInstallPaths({
          profile: 'next',
          targetPluginDir: wrongManifestDir,
          pluginDataDir: safeData,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'CROSS_CHANNEL_TARGET_MANIFEST',
    );

    // 6. PLUGIN_DATA 关键文件经 resolveReal/符号链接指向禁区现役文件 -> 拒写
    const linkDataDir = path.join(fakeTemp, 'link-data');
    fs.mkdirSync(linkDataDir, { recursive: true });
    const fakeSqlitePath = path.join(linkDataDir, 'overseer-v4.sqlite');
    fs.writeFileSync(fakeSqlitePath, 'dummy', 'utf8');
    const activeDb = path.join(relDefaults.pluginDataDir, 'overseer-v4.sqlite');
    const norm = (p: string) => path.resolve(p).toLowerCase();
    assert.throws(
      () =>
        resolveAndValidateInstallPaths({
          profile: 'next',
          targetPluginDir: safePlugin,
          pluginDataDir: linkDataDir,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
          resolveReal: (p: string) =>
            norm(p) === norm(fakeSqlitePath) ? path.resolve(activeDb) : realpathSafe(p),
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'DATA_FILE_SYMLINK_ESCAPE',
    );

    // 7. 目标目录存在未知文件或未知目录 -> Fail-Closed 且绝不自动删除
    const stageSrc = path.join(root, 'src-next');
    await assembleRelease({ profile: 'next', targetDir: stageSrc, minify: false });
    const srcBuffers = readBundleMap(stageSrc);

    const dirtyTarget = path.join(fakeTemp, 'dirty-plugin');
    writeBundleMap(dirtyTarget, srcBuffers);
    const unknownFile = path.join(dirtyTarget, 'EXTRA_KEEP.txt');
    fs.writeFileSync(unknownFile, 'must-stay\n', 'utf8');
    await assert.rejects(
      () =>
        runLocalInstall({
          profile: 'next',
          apply: true,
          sourceBuffers: srcBuffers,
          sourceLabel: 'test',
          targetPluginDir: dirtyTarget,
          pluginDataDir: safeData,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'target_unknown_entries',
    );
    assert.equal(fs.readFileSync(unknownFile, 'utf8'), 'must-stay\n');

    // 8. 目标目录内符号链接/Junction 拒写
    const symTarget = path.join(fakeTemp, 'sym-plugin');
    writeBundleMap(symTarget, srcBuffers);
    const outsideDir = path.join(fakeTemp, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    let symlinkCreated = false;
    try {
      fs.symlinkSync(
        outsideDir,
        path.join(symTarget, 'escape-link'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      symlinkCreated = true;
    } catch {
      // 受限沙盒不允许创建 Junction 时跳过真实 symlink 子断言
    }
    if (symlinkCreated) {
      await assert.rejects(
        () =>
          runLocalInstall({
            profile: 'next',
            apply: true,
            sourceBuffers: srcBuffers,
            sourceLabel: 'test',
            targetPluginDir: symTarget,
            pluginDataDir: safeData,
            homeDir: fakeHome,
            tempDir: fakeTemp,
            repoRoot: REPO_ROOT,
          }),
        (e: unknown) => e instanceof LocalInstallError && e.code === 'target_symlink_detected',
      );
    }

    // 9. inspectLockFile 严格区分 absent / corrupt / present
    assert.equal(inspectLockFile(path.join(root, 'missing.lock')).status, 'absent');
    const badLock = path.join(root, 'corrupt.lock');
    fs.writeFileSync(badLock, '{broken', 'utf8');
    assert.equal(inspectLockFile(badLock).status, 'corrupt');
    const okLock = path.join(root, 'ok.lock');
    fs.writeFileSync(okLock, JSON.stringify({ pid: process.pid, instanceId: 'sc-1', profile: 'next' }), 'utf8');
    assert.equal(inspectLockFile(okLock).status, 'present');

    // 10. 诚实提示矩阵：MCP 变更提示勿调 overseer_query，规则变更不作“下轮必然生效”承诺
    const mcpHints = buildActionHints({
      changeClass: 'runtime_change',
      changedFiles: ['runtime/run-mcp.mjs'],
      postReleaseConflictDetected: false,
      filesApplied: true,
      apply: true,
    });
    assert.ok(mcpHints.some((h) => h.includes('overseer_query')));
    const ruleHints = buildActionHints({
      changeClass: 'non_runtime_change',
      changedFiles: ['rules/AGENTS.md'],
      postReleaseConflictDetected: false,
      filesApplied: true,
      apply: true,
    });
    assert.ok(ruleHints.some((h) => h.includes('按宿主 Antigravity Desktop 的刷新机制')));
    assert.ok(ruleHints.every((h) => !h.includes('下轮对话必然生效') || h.includes('不承诺')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('回归 2 & 3：复制在线 running state/lock 至自定义隔离目录并叠加独立持锁子进程零 HTTP 拒写；默认目录锁空闲 PID 存活零 HTTP；运行态缺失但持锁拒换', async () => {
  const root = mkTmp('ovsr-li-foreign-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  const customPlugin = path.join(fakeTemp, 'custom-plugin');
  const customData = path.join(fakeTemp, 'custom-data');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(customData, { recursive: true });

  let httpHitCount = 0;
  const server = http.createServer((_req, res) => {
    httpHitCount += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ipcMajor: IPC_MAJOR, instanceId: 'sc-live' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  let holder: { readonly pid: number; readonly stop: () => Promise<void> } | null = null;
  const holderCleanupFailures: unknown[] = [];
  const spawnTrackedHolder = (dataDir: string) =>
    spawnMutexHolderProcess(dataDir, {
      onCleanupFailure: (err) => holderCleanupFailures.push(err),
    });
  try {
    const srcDir = path.join(root, 'src-next');
    await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
    const srcBuffers = readBundleMap(srcDir);

    // 预置旧包（修改 run-sidecar.mjs 触发 runtime_change）
    const oldBuffers = new Map(srcBuffers);
    oldBuffers.set('runtime/run-sidecar.mjs', Buffer.from('// old sidecar\n', 'utf8'));
    writeBundleMap(customPlugin, oldBuffers);
    await seedEmptyStore(path.join(customData, 'overseer-v4.sqlite'));

    const runtimeJson = JSON.stringify({
      host: '127.0.0.1',
      port: addr.port,
      pid: process.pid,
      instanceId: 'sc-live',
      ipcMajor: IPC_MAJOR,
      profile: 'next',
      version: OVERSEER_VERSION,
      startedAt: new Date().toISOString(),
    });
    const lockJson = JSON.stringify({
      pid: process.pid,
      instanceId: 'sc-live',
      profile: 'next',
    });
    fs.writeFileSync(path.join(customData, 'sidecar-runtime.json'), runtimeJson, 'utf8');
    fs.writeFileSync(path.join(customData, 'sidecar.lock'), lockJson, 'utf8');

    // A. 独立进程占用 customData 内核互斥锁 -> 自定义目录严禁发起任何 HTTP/自动排空
    holder = await spawnTrackedHolder(customData);
    await assert.rejects(
      () =>
        runLocalInstall({
          profile: 'next',
          apply: true,
          sourceBuffers: srcBuffers,
          sourceLabel: 'test',
          targetPluginDir: customPlugin,
          pluginDataDir: customData,
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'sidecar_mutex_held',
    );
    assert.equal(httpHitCount, 0, '自定义隔离目录遇占锁严禁发送任何 HTTP 请求');

    // B. 干跑绝不发 GET /v1/health
    const dryRes = await runLocalInstall({
      profile: 'next',
      apply: false,
      sourceBuffers: srcBuffers,
      sourceLabel: 'test',
      targetPluginDir: customPlugin,
      pluginDataDir: customData,
      homeDir: fakeHome,
      tempDir: fakeTemp,
      repoRoot: REPO_ROOT,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.status, 'dry_run');
    assert.equal(httpHitCount, 0, '干跑绝不得发起 GET /v1/health');

    // C. 默认目录：互斥锁空闲但 PID 存活 -> foreign_sidecar_runtime 零 HTTP 阻断
    const nextDefaults = resolveDefaultChannelPaths('next', fakeHome);
    writeBundleMap(nextDefaults.pluginDir, oldBuffers);
    fs.mkdirSync(nextDefaults.pluginDataDir, { recursive: true });
    await seedEmptyStore(path.join(nextDefaults.pluginDataDir, 'overseer-v4.sqlite'));
    fs.writeFileSync(path.join(nextDefaults.pluginDataDir, 'sidecar-runtime.json'), runtimeJson, 'utf8');
    fs.writeFileSync(path.join(nextDefaults.pluginDataDir, 'sidecar.lock'), lockJson, 'utf8');

    await assert.rejects(
      () =>
        runLocalInstall({
          profile: 'next',
          apply: true,
          sourceBuffers: srcBuffers,
          sourceLabel: 'test',
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'foreign_sidecar_runtime',
    );
    assert.equal(httpHitCount, 0, '默认目录锁空闲但 PID 存活时必须零 HTTP 阻断');

    // D. 回归 3：运行态缺失但 Sidecar 内核互斥锁被占用 -> sidecar_mutex_held 拒换
    fs.unlinkSync(path.join(nextDefaults.pluginDataDir, 'sidecar-runtime.json'));
    fs.unlinkSync(path.join(nextDefaults.pluginDataDir, 'sidecar.lock'));
    await holder.stop();
    holder = null;
    holder = await spawnTrackedHolder(nextDefaults.pluginDataDir);
    await assert.rejects(
      () =>
        runLocalInstall({
          profile: 'next',
          apply: true,
          sourceBuffers: srcBuffers,
          sourceLabel: 'test',
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'sidecar_mutex_held',
    );
    assert.equal(httpHitCount, 0);
  } finally {
    await runTeardown({
      stopProcesses: [
        ...holderCleanupFailures.map((err) => () => Promise.reject(err)),
        () => (holder ? holder.stop() : undefined),
        () =>
          new Promise<void>((resolve, reject) => {
            server.close((err) => (err ? reject(err) : resolve()));
          }),
      ],
      removeDirs: [root],
    });
  }
});

test('回归 4：排空收到 409 BUSY、排空期间新落盘未释放 unknown 与二次门禁 DB 消失漂移均零覆盖', async () => {
  const root = mkTmp('ovsr-li-drain-');
  const fakeHome = path.join(root, 'home');
  const fakeTemp = path.join(root, 'temp');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeTemp, { recursive: true });
  const nextDefaults = resolveDefaultChannelPaths('next', fakeHome);
  fs.mkdirSync(nextDefaults.pluginDataDir, { recursive: true });

  const sampleRepo = path.join(root, 'sample-repo');
  fs.mkdirSync(sampleRepo, { recursive: true });

  const srcDir = path.join(root, 'src-next');
  await assembleRelease({ profile: 'next', targetDir: srcDir, minify: false });
  const srcBuffers = readBundleMap(srcDir);
  const oldBuffers = new Map(srcBuffers);
  oldBuffers.set('runtime/run-sidecar.mjs', Buffer.from('// old-sidecar-v0\n', 'utf8'));
  writeBundleMap(nextDefaults.pluginDir, oldBuffers);

  const dbPath = path.join(nextDefaults.pluginDataDir, 'overseer-v4.sqlite');
  await seedEmptyStore(dbPath);

  let mode: 'busy' | 'accept_then_unknown' | 'accept_then_delete_db' = 'busy';
  let reloadCalls = 0;
  const activeMutexBox: { current: { release(): Promise<void> } | null } = { current: null };
  let fakePidAlive = true;

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/admin/reload') {
      reloadCalls += 1;
      if (mode === 'busy') {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            ipcMajor: IPC_MAJOR,
            instanceId: 'sc-drain-1',
            profile: 'next',
            error: { code: 'BUSY', message: 'active runs exist' },
          }),
        );
        return;
      }
      res.writeHead(202, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          accepted: true,
          draining: true,
          ipcMajor: IPC_MAJOR,
          instanceId: 'sc-drain-1',
          profile: 'next',
        }),
      );
      setImmediate(async () => {
        if (mode === 'accept_then_unknown') {
          const store = await openStore(dbPath);
          try {
            const started = store.startCase({
              requestId: 'req-unknown-during-drain',
              projectId: 'proj-drain',
              projectRoot: sampleRepo,
              frozenCwd: sampleRepo,
              workspace: {
                cwd: sampleRepo,
                checkoutRoot: sampleRepo,
                checkoutKey: 'direct:proj-drain',
                repoKey: 'repo-drain',
                cwdRel: '.',
                gitState: 'non_git',
              },
              workspaceKind: 'direct',
              title: 'Unknown Run',
              brief: 'lands during drain',
              adapter: 'agy-acp',
              purpose: 'implement',
              access: 'write',
              instanceId: 'sc-drain-1',
              canonicalIntent: JSON.stringify({ kind: 'single' }),
            });
            store.commitRunSettlementAndAdvance({
              runId: started.runId,
              instanceId: 'sc-drain-1',
              status: 'unknown',
              reason: 'handle_lost',
            });
          } finally {
            store.close();
          }
        }
        fakePidAlive = false;
        if (activeMutexBox.current) {
          const m = activeMutexBox.current;
          activeMutexBox.current = null;
          await m.release();
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  try {
    fs.writeFileSync(
      path.join(nextDefaults.pluginDataDir, 'sidecar-runtime.json'),
      JSON.stringify({
        host: '127.0.0.1',
        port: addr.port,
        pid: 424242,
        instanceId: 'sc-drain-1',
        ipcMajor: IPC_MAJOR,
        profile: 'next',
        version: OVERSEER_VERSION,
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(nextDefaults.pluginDataDir, 'sidecar.lock'),
      JSON.stringify({ pid: 424242, instanceId: 'sc-drain-1', profile: 'next' }),
      'utf8',
    );

    const holdSidecarMutex = async () => {
      const m = await tryAcquireSidecarKernelMutex(nextDefaults.pluginDataDir);
      assert.equal(m.acquired, true);
      if (m.acquired) activeMutexBox.current = m.handle;
    };

    // A. 409 BUSY -> 零覆盖，不重投
    mode = 'busy';
    fakePidAlive = true;
    await holdSidecarMutex();
    await assert.rejects(
      () =>
        runLocalInstall({
          profile: 'next',
          apply: true,
          sourceBuffers: srcBuffers,
          sourceLabel: 'test',
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
          hooks: { isPidAliveFn: () => fakePidAlive },
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'SIDECAR_BUSY',
    );
    assert.equal(reloadCalls, 1, '收到 409 BUSY 严禁重投');
    assert.equal(
      fs.readFileSync(path.join(nextDefaults.pluginDir, 'runtime/run-sidecar.mjs'), 'utf8'),
      '// old-sidecar-v0\n',
    );

    // B. 排空期间新落盘未释放 unknown -> 二次门禁零覆盖拦截
    mode = 'accept_then_unknown';
    fakePidAlive = true;
    await assert.rejects(
      () =>
        runLocalInstall({
          profile: 'next',
          apply: true,
          sourceBuffers: srcBuffers,
          sourceLabel: 'test',
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
          hooks: { isPidAliveFn: () => fakePidAlive },
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'ACTIVE_OR_UNKNOWN_RUNS_BLOCKING',
    );
    assert.equal(
      fs.readFileSync(path.join(nextDefaults.pluginDir, 'runtime/run-sidecar.mjs'), 'utf8'),
      '// old-sidecar-v0\n',
    );

    // C. 首次门禁存在 DB，二次门禁前 DB 被移走 -> DB_DISAPPEARED_DRIFT 零覆盖拦截（先重置干净账本）
    for (const suffix of ['', '-wal', '-shm']) {
      const f = `${dbPath}${suffix}`;
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    await seedEmptyStore(dbPath);
    mode = 'accept_then_delete_db';
    fakePidAlive = true;
    await holdSidecarMutex();
    await assert.rejects(
      () =>
        runLocalInstall({
          profile: 'next',
          apply: true,
          sourceBuffers: srcBuffers,
          sourceLabel: 'test',
          homeDir: fakeHome,
          tempDir: fakeTemp,
          repoRoot: REPO_ROOT,
          hooks: {
            isPidAliveFn: () => fakePidAlive,
            beforeGate2Hook: () => {
              fs.renameSync(dbPath, `${dbPath}.moved`);
            },
          },
        }),
      (e: unknown) => e instanceof LocalInstallError && e.code === 'DB_DISAPPEARED_DRIFT',
    );
    assert.equal(
      fs.readFileSync(path.join(nextDefaults.pluginDir, 'runtime/run-sidecar.mjs'), 'utf8'),
      '// old-sidecar-v0\n',
    );
  } finally {
    if (activeMutexBox.current) {
      const m = activeMutexBox.current;
      activeMutexBox.current = null;
      await m.release();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
