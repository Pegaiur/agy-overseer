// M1 分发优化定向与回归单元测试（v3.0 Batch 5A）：纯静态单层包安装/同卷切换/回滚、无 repo-root.json 入口守卫、脱仓安装槽端到端回归。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BOARD_URI, IPC_MAJOR, OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import { CtlError, fetchBoundedText } from '../../src/ctl/errors.mjs';
import { runDoctor } from '../../src/ctl/doctor.mjs';
import { readTrustedDescriptor } from '../../src/ctl/sidecar-client.mjs';
import { createBoardReader } from '../../src/mcp/entry.mjs';
import { createIpcClient, pickSpawnCwd } from '../../src/mcp/ipc-client.mjs';
import { startSidecarEntry } from '../../src/sidecar/entry.mjs';
import { buildAll } from '../../scripts/build.mjs';
import { installPlugin, uninstallPlugin, verifyInstall } from '../../scripts/lib/plugin-install.mjs';
import { LiveStageError, STATIC_BUNDLE_FILES } from '../../scripts/lib/common.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeBundleRepo(repoRoot, { version = OVERSEER_VERSION } = {}) {
  const write = (rel, content) => {
    const full = path.join(repoRoot, 'dist', 'agy-overseer', ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  };
  write('plugin.json', JSON.stringify({
    name: 'agy-overseer',
    version,
    description: `v${version} static bundle test`,
  }));
  write('mcp_config.json', JSON.stringify({
    mcpServers: {
      overseer: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/runtime/run-mcp.mjs', '--plugin-root=${PLUGIN_ROOT}', '--plugin-data=${PLUGIN_DATA}'],
        timeoutSeconds: 660,
        tools: {
          overseer_wait: { background: 'always' },
          overseer_submit_wait: { background: 'always' },
        },
      },
    },
  }));
  write('rules/AGENTS.md', '# rule\n');
  write('skills/overseer/SKILL.md', '# skill\n');
  write('skills/overseer/workers-config.md', '# workers config\n');
  write('dist/board.html', '<!doctype html><html><body>board</body></html>');
  write('runtime/run-mcp.mjs', '// mcp\n');
  write('runtime/run-sidecar.mjs', '// sidecar\n');
  write('README.md', '# README\n');
  write('LICENSE', 'MIT\n');
  write('NOTICE', 'NOTICE\n');
}

function buildCleanEnv(fakeHome) {
  const env = { ...process.env };
  delete env.AGY_OVERSEER_WORKER_ROLE;
  delete env.PLUGIN_ROOT;
  delete env.PLUGIN_DATA;
  env.USERPROFILE = fakeHome;
  env.HOME = fakeHome;
  return env;
}

async function stopSidecarGracefully(dataDir, timeoutMs = 8_000) {
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  const lockPath = path.join(dataDir, 'sidecar-lock.sqlite');
  const deadline = Date.now() + timeoutMs;
  const startupLockDeadline = Date.now() + Math.min(timeoutMs, 3_000);
  let reloadAccepted = false;
  let sawDesc = false;
  let lastDesc = null;

  while (Date.now() < deadline) {
    const hasDesc = fs.existsSync(descPath);
    const hasLock = fs.existsSync(lockPath);
    if (!hasDesc && !sawDesc) {
      if (!hasLock || Date.now() >= startupLockDeadline) {
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }

    if (hasDesc) {
      sawDesc = true;
      try {
        lastDesc = JSON.parse(fs.readFileSync(descPath, 'utf8'));
      } catch {}
    }

    if (!reloadAccepted && lastDesc?.port && lastDesc?.instanceId) {
      try {
        const res = await fetch(`http://127.0.0.1:${lastDesc.port}/v1/admin/reload`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Overseer-Version': OVERSEER_VERSION,
            'X-Overseer-Instance-Id': lastDesc.instanceId,
          },
          body: JSON.stringify({ ifInstanceId: lastDesc.instanceId }),
          signal: AbortSignal.timeout(3_000),
        });
        try { await res.body?.cancel?.(); } catch {}
        if (res.status === 202 || res.status === 200) {
          reloadAccepted = true;
        } else if (res.status === 409) {
          // 遇 409 BUSY（或瞬时状态切换）短退避后重试
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
      } catch {}
    }

    if (!hasDesc) {
      let portClosed = true;
      if (lastDesc?.port) {
        try {
          const hRes = await fetch(`http://127.0.0.1:${lastDesc.port}/v1/health`, {
            headers: { 'X-Overseer-Instance-Id': lastDesc.instanceId },
            signal: AbortSignal.timeout(300),
          });
          try { await hRes.body?.cancel?.(); } catch {}
          portClosed = false;
        } catch {
          portClosed = true;
        }
      }
      if (portClosed && (reloadAccepted || sawDesc)) {
        await new Promise((r) => setTimeout(r, 250));
        return;
      }
    }

    await new Promise((r) => setTimeout(r, 100));
  }
}

async function runMcpSession({ runMcpPath, pluginRoot, pluginData, cwd, env, requests }) {
  const child = spawn(
    process.execPath,
    [runMcpPath, `--plugin-root=${pluginRoot}`, `--plugin-data=${pluginData}`],
    { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  let stderrText = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderrText += chunk; });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = new Map();
  const responses = new Map();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg && Object.hasOwn(msg, 'id') && msg.id !== null) {
      responses.set(msg.id, msg);
      const resolve = waiters.get(msg.id);
      if (resolve) {
        waiters.delete(msg.id);
        resolve(msg);
      }
    }
  });
  const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
  const waitForId = (id, timeoutMs = 15_000) => {
    if (responses.has(id)) return Promise.resolve(responses.get(id));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`等待 MCP 响应 id=${id} 超时，stderr=${stderrText}`));
      }, timeoutMs);
      waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    });
  };
  const results = {};
  try {
    for (const req of requests) {
      send(req);
      if (Object.hasOwn(req, 'id') && req.id !== null) {
        results[req.id] = await waitForId(req.id);
      }
    }
    return { results, stderrText };
  } finally {
    try { child.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    rl.close();
  }
}

test('P1-01: strictRelease 仅从安装根读取 dist/board.html，缺失时绝不回退开发仓', async () => {
  const okRoot = mkTmp('ovsr-m1-p101-ok-');
  const emptyRoot = mkTmp('ovsr-m1-p101-empty-');
  try {
    fs.mkdirSync(path.join(okRoot, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(okRoot, 'dist', 'board.html'), '<html>ok</html>', 'utf8');
    const okReader = createBoardReader({ pluginRoot: okRoot }, { strictRelease: true });
    assert.equal(await okReader(), '<html>ok</html>');

    const emptyReader = createBoardReader({ pluginRoot: emptyRoot }, { strictRelease: true });
    await assert.rejects(() => emptyReader(), /dist\/board\.html/);
  } finally {
    fs.rmSync(okRoot, { recursive: true, force: true });
    fs.rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('v3.0 静态包同卷改名安装：清除历史残留、零 repo-root.json、失败回滚旧目录与拒绝退役/禁止残留', async () => {
  const tmpRepo = mkTmp('ovsr-m1-inst-repo-');
  const tmpHome = mkTmp('ovsr-m1-inst-home-');
  const pluginsDir = path.join(tmpHome, '.gemini', 'config', 'plugins');
  const slotDir = path.join(pluginsDir, 'agy-overseer');
  makeFakeBundleRepo(tmpRepo);

  try {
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
    assert.deepEqual(
      fs.readdirSync(pluginsDir),
      ['agy-overseer'],
      '安装完成后 plugins 目录不应残留 staging/backup 目录',
    );

    const verified = verifyInstall({ userHome: tmpHome, expectedVersion: OVERSEER_VERSION });
    assert.equal(verified.ok, true);
    assert.equal(verified.version, OVERSEER_VERSION);

    // verifyInstall 拦截遗留禁止残留项（如 runtime/repo-root.json、sidecars/），doctor 返回只读 forbiddenResidue 提示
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

    // 预置遗留过期 .agy-overseer.backup-* / .agy-overseer.staging-*，且模拟一次瞬时 EBUSY rename 重试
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
    assert.equal(fs.existsSync(staleOldBackup), false, '安装前应清理过期 .agy-overseer.backup-*');
    assert.equal(fs.existsSync(staleDeadStaging), false, '安装前应清理死 PID 遗留 .agy-overseer.staging-*');
    assert.deepEqual(fs.readdirSync(pluginsDir), ['agy-overseer']);

    // 模拟旧版常驻进程持有 dstDir 自身 cwd 句柄（Windows rename dstDir 持续 EBUSY/EPERM）：自动回退原地同步并清理旧残留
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
      assert.equal(fs.existsSync(path.join(slotDir, 'sidecars')), false, `${lockCode} 原地回退同步应清除旧 sidecars/ 目录`);
      assert.equal(fs.existsSync(path.join(slotDir, 'runtime', 'repo-root.json')), false, `${lockCode} 原地回退同步应清除旧 repo-root.json`);
      assert.equal(fs.existsSync(path.join(slotDir, 'runtime', 'wait-run.mjs')), false, `${lockCode} 原地回退同步应清除旧 wait-run.mjs`);
      assert.equal(verifyInstall({ userHome: tmpHome, expectedVersion: OVERSEER_VERSION }).ok, true);
      assert.deepEqual(fs.readdirSync(pluginsDir), ['agy-overseer']);
    }

    // 同卷改名切换第二步失败时必须回滚旧目录并清理 staging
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
    assert.equal(fs.readFileSync(path.join(slotDir, 'marker.txt'), 'utf8'), 'OLD_VERSION', '切入失败应回滚旧目录');
    assert.deepEqual(fs.readdirSync(pluginsDir), ['agy-overseer'], '失败回滚后不应残留 staging/backup 目录');

    // 卸载干净
    const uninst = uninstallPlugin({ userHome: tmpHome });
    assert.equal(uninst.uninstalled, true);
    assert.equal(fs.existsSync(slotDir), false);

    // 源静态包目录含禁止残留 repo-root.json 时拒绝安装
    const badRepoRootPath = path.join(tmpRepo, 'dist', 'agy-overseer', 'runtime', 'repo-root.json');
    fs.writeFileSync(badRepoRootPath, '{"repoRoot":"X"}', 'utf8');
    assert.throws(
      () => installPlugin({ repoRoot: tmpRepo, userHome: tmpHome }),
      (e) => e instanceof LiveStageError && e.code === 'INSTALL_FAILED',
    );
    fs.unlinkSync(badRepoRootPath);

    // 源静态包目录含退役 agents/ 目录时拒绝安装
    fs.mkdirSync(path.join(tmpRepo, 'dist', 'agy-overseer', 'agents'), { recursive: true });
    assert.throws(
      () => installPlugin({ repoRoot: tmpRepo, userHome: tmpHome }),
      (e) => e instanceof LiveStageError && e.code === 'INSTALL_FAILED',
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('readTrustedDescriptor 精确区分 dir_missing、descriptor_missing 与 rotation_vanished（零 ACL）', () => {
  const tmpHome = mkTmp('ovsr-m1-desc-');
  const dataDir = path.join(tmpHome, '.gemini', 'antigravity', 'plugin_data', 'agy-overseer');
  try {
    const dirMissingRes = readTrustedDescriptor({ userHome: tmpHome, dataDirOverride: dataDir });
    assert.equal(dirMissingRes.missing, true);
    assert.equal(dirMissingRes.missingKind, 'dir_missing');

    fs.mkdirSync(dataDir, { recursive: true });
    const descMissingRes = readTrustedDescriptor({ userHome: tmpHome, dataDirOverride: dataDir });
    assert.equal(descMissingRes.missing, true);
    assert.equal(descMissingRes.missingKind, 'descriptor_missing');

    const rotVanishedRes = readTrustedDescriptor({ userHome: tmpHome, dataDirOverride: dataDir, inRotation: true });
    assert.equal(rotVanishedRes.missing, true);
    assert.equal(rotVanishedRes.missingKind, 'rotation_vanished');

    fs.writeFileSync(
      path.join(dataDir, 'sidecar-ipc.json'),
      JSON.stringify({ v: 1, pid: process.pid, port: 43123, instanceId: 'inst-1', token: 'tok-1' }),
      'utf8',
    );
    const okRes = readTrustedDescriptor({ userHome: tmpHome, dataDirOverride: dataDir });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.descriptor.instanceId, 'inst-1');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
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
      body: {
        locked: false,
        async cancel() { cancelled = true; },
      },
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

test('仓内 runtime/run-mcp.mjs 与 runtime/run-sidecar.mjs 移除 repo-root.json 定位器并保留防递归守卫', () => {
  for (const rel of [
    path.join('plugin', 'runtime', 'run-mcp.mjs'),
    path.join('plugin', 'runtime', 'run-sidecar.mjs'),
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(src.includes('repo-root.json'), false, `${rel} 不得再引用 repo-root.json`);
    assert.equal(src.includes('DEV_LOCATOR_MISSING'), false, `${rel} 不得再包含 DEV_LOCATOR_MISSING`);

    const blocked = spawnSync(process.execPath, [path.join(REPO_ROOT, rel)], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, AGY_OVERSEER_WORKER_ROLE: 'acp' },
    });
    assert.equal(blocked.status, 1, `${rel} 遇非空 Worker 标记应退出 1`);
    assert.ok(blocked.stderr.includes('WORKER_CONTEXT'), `${rel} stderr 应含 WORKER_CONTEXT`);

    for (const [override, expectedLabel] of [
      ['linux', 'platform=linux'],
      ['darwin', 'platform=darwin'],
      ['bad\nvalue!', 'platform=unknown'],
    ]) {
      const nonWin = spawnSync(process.execPath, [path.join(REPO_ROOT, rel)], {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...buildCleanEnv(os.tmpdir()), AGY_OVERSEER_TEST_PLATFORM: override },
      });
      assert.equal(nonWin.status, 1, `${rel} 在非 Windows (${override}) 下应快速退出 1`);
      assert.ok(nonWin.stderr.includes('PLATFORM_UNSUPPORTED'), `${rel} stderr 应含 PLATFORM_UNSUPPORTED`);
      assert.ok(nonWin.stderr.includes(expectedLabel), `${rel} stderr 应含 ${expectedLabel}`);
      assert.ok(nonWin.stderr.includes('仅支持 Windows'), `${rel} stderr 应含中文平台提示`);
      assert.ok(nonWin.stderr.includes('Only Windows (win32) is currently supported'), `${rel} stderr 应含英文平台提示`);
    }
  }
});

function stripSqliteExperimentalWarning(text) {
  return String(text || '')
    .replace(/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n/gm, '')
    .replace(/^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/gm, '')
    .trim();
}

async function removeDirWithRetry(dirPath, { maxAttempts = 30, delayMs = 100 } = {}) {
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if ((err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'ENOTEMPTY') && i < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
}

test('P1-2: pickSpawnCwd 永不指向 pluginRoot 或入口目录，createIpcClient 懒拉起使用临时工作目录', async () => {
  const baseTmp = mkTmp('ovsr-m1-cwd-');
  const fakePluginRoot = path.join(baseTmp, 'plugin-root');
  const fakeRuntimeDir = path.join(fakePluginRoot, 'runtime');
  const fakeEntry = path.join(fakeRuntimeDir, 'run-sidecar.mjs');
  const fakeData = path.join(baseTmp, 'data');
  fs.mkdirSync(fakeRuntimeDir, { recursive: true });
  fs.mkdirSync(fakeData, { recursive: true });
  fs.writeFileSync(fakeEntry, '// stub\n', 'utf8');

  try {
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
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('P1-2: installPlugin 与 uninstallPlugin 兼容旧目录联接（Junction），绝不递归穿透目标目录', () => {
  const tmpRepo = mkTmp('ovsr-m1-junc-repo-');
  const tmpHome = mkTmp('ovsr-m1-junc-home-');
  const targetDir = mkTmp('ovsr-m1-junc-target-');
  const pluginsDir = path.join(tmpHome, '.gemini', 'config', 'plugins');
  const slotDir = path.join(pluginsDir, 'agy-overseer');
  makeFakeBundleRepo(tmpRepo);

  try {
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

    // 1) installPlugin 替换 NTFS 目录联接（优先 rmdirSync，不触碰目标目录）
    const instJunc = makeJunctionFs('junction');
    assert.equal(installPlugin({ repoRoot: tmpRepo, userHome: tmpHome, fsImpl: instJunc.mockFs }).installed, true);
    assert.equal(instJunc.isLinkPresent(), false);
    assert.deepEqual(instJunc.events, ['rmdirSync']);
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'SAFE_TARGET_CONTENT');

    // 2) uninstallPlugin 移除 NTFS 目录联接（优先 rmdirSync，不触碰目标目录）
    const uninstJunc = makeJunctionFs('junction');
    assert.equal(uninstallPlugin({ userHome: tmpHome, fsImpl: uninstJunc.mockFs }).uninstalled, true);
    assert.equal(uninstJunc.isLinkPresent(), false);
    assert.deepEqual(uninstJunc.events, ['rmdirSync']);
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'SAFE_TARGET_CONTENT');

    // 3) uninstallPlugin 移除文件符号链接（rmdirSync 报 ENOTDIR 后降级 unlinkSync）
    const uninstFileLink = makeJunctionFs('file-symlink');
    assert.equal(uninstallPlugin({ userHome: tmpHome, fsImpl: uninstFileLink.mockFs }).uninstalled, true);
    assert.equal(uninstFileLink.isLinkPresent(), false);
    assert.deepEqual(uninstFileLink.events, ['rmdirSync', 'unlinkSync']);
    assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'SAFE_TARGET_CONTENT');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
});

test('开发静态构建 dist/agy-overseer/ 安装至中文空格路径后脱仓端到端回归（10 工具、按需懒起 Sidecar 与 doctor）', async () => {
  const baseTmp = mkTmp('ovsr-m1-e2e-');
  const buildTmp = path.join(baseTmp, 'build-out');
  const fakeHome = path.join(baseTmp, '用户 主目录');
  const fakeData = path.join(baseTmp, '数据 目录');
  const unrelatedCwd = path.join(baseTmp, '无关 工作区');
  fs.mkdirSync(fakeData, { recursive: true });
  fs.mkdirSync(unrelatedCwd, { recursive: true });

  try {
    const built = await buildAll({
      repoRoot: REPO_ROOT,
      bundleDir: path.join(buildTmp, 'dist', 'agy-overseer'),
      boardOutPath: path.join(buildTmp, 'board.html'),
    });
    assert.ok(built.mcpBytes > 0 && built.sidecarBytes > 0);

    const installed = installPlugin({ repoRoot: buildTmp, userHome: fakeHome });
    assert.equal(installed.installed, true);
    assert.equal(fs.existsSync(path.join(installed.pluginDir, 'src')), false);
    assert.equal(fs.existsSync(path.join(installed.pluginDir, 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(installed.pluginDir, 'runtime', 'repo-root.json')), false);

    // 1) tools/list + resources/read 不应拉起 Sidecar
    const cold = await runMcpSession({
      runMcpPath: path.join(installed.pluginDir, 'runtime', 'run-mcp.mjs'),
      pluginRoot: installed.pluginDir,
      pluginData: fakeData,
      cwd: unrelatedCwd,
      env: buildCleanEnv(fakeHome),
      requests: [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: BOARD_URI } },
      ],
    });
    assert.equal(cold.results[2].result.tools.length, 10);
    assert.equal(cold.results[3].result.contents[0].uri, BOARD_URI);
    assert.equal(stripSqliteExperimentalWarning(cold.stderrText), '');
    assert.equal(fs.existsSync(path.join(fakeData, 'sidecar-ipc.json')), false, 'tools/list 不得拉起 Sidecar');

    // 2) overseer_query(projects) 自动懒起安装槽内 runtime/run-sidecar.mjs 并返回结构化 workspaces[]
    const live = await runMcpSession({
      runMcpPath: path.join(installed.pluginDir, 'runtime', 'run-mcp.mjs'),
      pluginRoot: installed.pluginDir,
      pluginData: fakeData,
      cwd: unrelatedCwd,
      env: buildCleanEnv(fakeHome),
      requests: [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_query', arguments: { view: 'projects' } } },
      ],
    });
    assert.equal(live.results[2].result.isError, undefined, `projects 查询失败：${JSON.stringify(live.results[2])}`);
    assert.equal(live.results[2].result.structuredContent.ok, true);
    assert.ok(Array.isArray(live.results[2].result.structuredContent.data.workspaces));
    assert.equal(stripSqliteExperimentalWarning(live.stderrText), '');

    const desc = JSON.parse(fs.readFileSync(path.join(fakeData, 'sidecar-ipc.json'), 'utf8'));
    assert.equal(desc.ipcMajor, IPC_MAJOR);

    // 3) doctor 统一静态检查通过（隔离当前进程环境变量，模拟真实宿主调用）
    const doc = await runDoctor({
      pluginRoot: installed.pluginDir,
      userHome: fakeHome,
      dataDirOverride: fakeData,
      env: buildCleanEnv(fakeHome),
      executorCheck: () => true,
    });
    assert.equal(doc.ok, true, `doctor 应返回 ok：${JSON.stringify(doc.checks)}`);
    const installCheck = doc.checks.find((c) => c.id === 'install_root');
    assert.equal(installCheck.status, 'ok');
    assert.equal(installCheck.mode, 'static');
    assert.deepEqual(installCheck.missingFiles, []);
    assert.deepEqual(installCheck.forbiddenResidue, []);
  } finally {
    await stopSidecarGracefully(fakeData);
    await removeDirWithRetry(baseTmp);
  }
});
