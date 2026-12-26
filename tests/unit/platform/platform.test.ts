// tests/unit/platform/platform.test.ts — @ovsr/platform、@ovsr/store、@ovsr/drivers 与 scripts/version.ts 单元测试

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ContractError, ERROR_CODES, IPC_MAJOR } from '@ovsr/protocol';
import {
  IpcClient,
  assertIsolatedNextDataDir,
  createRuntimeLayout,
  readRuntimeState,
  realpathSafe,
} from '@ovsr/platform';
import { runDoctor } from '@ovsr/platform/doctor';
import { openStore } from '@ovsr/store';
import { createDefaultDriverRegistry, createDriverDoctorProbe } from '@ovsr/drivers';
import { checkVersionSync, isValidSemver } from '../../../scripts/version.ts';

function withTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('RuntimeLayout 按 profile 分离 dev 数据目录、过滤空环境变量并在 next 下拦截多层未创建符号链接路径', () => {
  const tmpHome = withTempDir('ovsr-home-');
  const tmpRoot = withTempDir('ovsr-root-');

  try {
    // 1. dev 模式按 profile 隔离默认 PLUGIN_DATA，且空串/空白环境变量安全回退默认隔离目录
    const nextDev = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: tmpRoot,
      homeDir: tmpHome,
      env: { OVSR_PLUGIN_DATA: '   ', PLUGIN_DATA: '' },
    });
    const releaseDev = createRuntimeLayout({
      profile: 'release',
      mode: 'dev',
      rootDir: tmpRoot,
      homeDir: tmpHome,
      env: { PLUGIN_DATA: '' },
    });
    assert.notEqual(nextDev.pluginDataDir, releaseDev.pluginDataDir);
    assert.equal(path.basename(nextDev.pluginDataDir), 'agy-overseer-next-data');
    assert.equal(path.basename(releaseDev.pluginDataDir), 'agy-overseer-data');
    assert.ok(nextDev.mcpEntryPath.endsWith(path.join('packages', 'mcp', 'src', 'bin.ts')));
    assert.ok(nextDev.sidecarEntryPath.endsWith(path.join('packages', 'sidecar', 'src', 'bin.ts')));
    assert.equal(path.basename(nextDev.worktreesDir), 'agy-overseer-next-worktrees');

    const bundleLayout = createRuntimeLayout({
      profile: 'next',
      mode: 'bundle',
      rootDir: tmpRoot,
      pluginDataDir: path.join(tmpRoot, 'isolated-data'),
      homeDir: tmpHome,
    });
    assert.ok(bundleLayout.mcpEntryPath.endsWith(path.join('runtime', 'run-mcp.mjs')));
    assert.ok(bundleLayout.sidecarEntryPath.endsWith(path.join('runtime', 'run-sidecar.mjs')));

    // 2. 直接现役目录与 ~/.codex 拦截
    const activePluginDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'agy-overseer');
    fs.mkdirSync(activePluginDir, { recursive: true });
    assert.throws(
      () => assertIsolatedNextDataDir(activePluginDir, tmpHome),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    assert.throws(
      () => assertIsolatedNextDataDir(path.join(tmpHome, '.codex'), tmpHome),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );

    // 3. 真实 OS 目录链接（node_modules/@ovsr/protocol -> packages/protocol）+ 多层未创建子目录穿透校验
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
    const linkedPkgSub = path.join(repoRoot, 'node_modules', '@ovsr', 'protocol', 'deep1', 'deep2', 'deep3');
    const resolvedLinkedSub = realpathSafe(linkedPkgSub);
    const expectedRealSub = path.join(
      fs.realpathSync.native(path.join(repoRoot, 'packages', 'protocol')),
      'deep1',
      'deep2',
      'deep3',
    );
    assert.equal(resolvedLinkedSub.toLowerCase(), expectedRealSub.toLowerCase());

    // 4. 模拟符号链接/Junction 指向现役目录及 homeDir 别名时，多层未创建子目录与双端基准对齐均准确拦截
    const linkToActive = path.join(tmpRoot, 'link-to-active');
    const homeAlias = path.join(tmpRoot, 'home-alias');
    const normKey = (p: string) => path.resolve(p).toLowerCase();
    const fakeLinks = new Map<string, string>([
      [normKey(linkToActive), fs.realpathSync.native(activePluginDir)],
      [normKey(homeAlias), fs.realpathSync.native(tmpHome)],
    ]);
    const fakeRealpath = (p: string): string => {
      const mapped = fakeLinks.get(normKey(p));
      if (mapped) return mapped;
      return fs.realpathSync.native(p);
    };

    const deepNested = path.join(linkToActive, 'sub1', 'sub2', 'sub3');
    assert.throws(
      () => assertIsolatedNextDataDir(deepNested, tmpHome, fakeRealpath),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
    assert.throws(
      () => assertIsolatedNextDataDir(path.join(activePluginDir, 'sub1', 'sub2'), homeAlias, fakeRealpath),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('readRuntimeState 与 runDoctor 遇 ipcMajor !== 4 严格 Fail-Closed', async () => {
  const dir = withTempDir('ovsr-ipc-state-');
  try {
    const dataDir = path.join(dir, 'data');
    fs.mkdirSync(dataDir, { recursive: true });
    const stateFile = path.join(dataDir, 'sidecar-runtime.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        host: '127.0.0.1',
        port: 12345,
        pid: 9999,
        instanceId: 'legacy-v3',
        ipcMajor: 3,
        profile: 'next',
        version: '0.1.0',
        startedAt: '2026-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    assert.throws(
      () => readRuntimeState(stateFile),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_PROTOCOL,
    );

    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: dir,
      pluginDataDir: dataDir,
    });
    const report = await runDoctor({ layout });
    assert.equal(report.ok, false);
    assert.ok(report.checks.some((c) => c.name === 'sidecar-ipc' && c.status === 'fail'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('IpcClient 严格校验 ipcMajor、instanceId、profile 且写后断线绝不重投', async () => {
  let mode: 'ok' | 'bad-major' | 'bad-instance' | 'bad-profile' | 'drop-write' = 'ok';
  let writeAttempts = 0;

  const server = http.createServer((req, res) => {
    if (mode === 'drop-write') {
      writeAttempts += 1;
      req.socket.destroy();
      return;
    }
    const payload =
      mode === 'bad-major'
        ? { ok: true, instanceId: 'sc-1', profile: 'next', ipcMajor: 3 }
        : mode === 'bad-instance'
          ? { ok: true, instanceId: 'sc-other', profile: 'next', ipcMajor: IPC_MAJOR }
          : mode === 'bad-profile'
            ? { ok: true, instanceId: 'sc-1', profile: 'release', ipcMajor: IPC_MAJOR }
            : {
                ok: true,
                instanceId: 'sc-1',
                ipcMajor: IPC_MAJOR,
                profile: 'next',
                version: '0.1.0',
                pid: process.pid,
                startedAt: '2026-01-01T00:00:00.000Z',
              };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  try {
    const client = new IpcClient({
      port: address.port,
      expectedInstanceId: 'sc-1',
      expectedProfile: 'next',
    });
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
    process.on('warning', onWarning);
    try {
      // 连续 20 次复用 keep-alive 连接请求，验证无 connect 监听器泄漏（零 MaxListenersExceededWarning）
      for (let i = 0; i < 20; i += 1) {
        const health = await client.health();
        assert.equal(health.instanceId, 'sc-1');
      }
      assert.equal(
        warnings.some((msg) => msg.includes('MaxListenersExceededWarning')),
        false,
        `复用连接存在监听器泄漏警告：${warnings.join('; ')}`,
      );
    } finally {
      process.off('warning', onWarning);
    }

    mode = 'bad-major';
    await assert.rejects(
      () => client.health(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.SIDECAR_PROTOCOL,
    );

    mode = 'bad-instance';
    await assert.rejects(
      () => client.health(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );

    mode = 'bad-profile';
    await assert.rejects(
      () => client.health(),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INSTANCE_MISMATCH,
    );

    mode = 'drop-write';
    await assert.rejects(
      () => client.request({ method: 'POST', path: '/write', body: { a: 1 }, isWrite: true }),
      (err: unknown) =>
        err instanceof ContractError &&
        err.code === ERROR_CODES.WRITE_UNCERTAIN &&
        err.retryable === false,
    );
    assert.equal(writeAttempts, 1, '写请求发后断线必须严格单次尝试，禁止自动重投。');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('openStore 动态加载 node:sqlite 且 doctor 支持外部注入 drivers/probe', async () => {
  const store = await openStore(':memory:');
  try {
    assert.equal(store.schemaVersion, 5);
    assert.equal(store.ping(), 1);
  } finally {
    store.close();
  }

  const dir = withTempDir('ovsr-doctor-');
  try {
    const layout = createRuntimeLayout({
      profile: 'next',
      mode: 'dev',
      rootDir: dir,
      pluginDataDir: path.join(dir, 'data'),
    });
    const registry = createDefaultDriverRegistry();
    const report = await runDoctor({
      layout,
      probes: [createDriverDoctorProbe('agy-acp', registry)],
    });
    assert.equal(report.ok, true);
    assert.ok(report.checks.some((c) => c.name === 'driver:agy-acp' && c.status === 'skipped'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('version.ts 严格校验 SemVer 2.0（禁纯数字预发布前导零）并在版本失步时 fail-fast', () => {
  assert.equal(isValidSemver('0.1.0'), true);
  assert.equal(isValidSemver('1.2.3-0'), true);
  assert.equal(isValidSemver('1.2.3-rc.1'), true);
  assert.equal(isValidSemver('1.2.3-0a.1+001'), true);
  assert.equal(isValidSemver('v0.1.0'), false);
  assert.equal(isValidSemver('1.2.3-01'), false);
  assert.equal(isValidSemver('1.2.3-rc.01'), false);
  assert.equal(isValidSemver('01.2.3'), false);

  const synced = checkVersionSync();
  assert.equal(synced.version, '5.2.2');

  const brokenRepo = withTempDir('ovsr-bad-version-');
  try {
    fs.mkdirSync(path.join(brokenRepo, 'packages', 'protocol', 'src'), { recursive: true });
    fs.mkdirSync(path.join(brokenRepo, 'plugin'), { recursive: true });
    fs.writeFileSync(path.join(brokenRepo, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    fs.writeFileSync(
      path.join(brokenRepo, 'packages', 'protocol', 'src', 'version.ts'),
      "export const OVERSEER_VERSION = '0.2.0' as const;\n",
    );
    fs.writeFileSync(
      path.join(brokenRepo, 'plugin', 'plugin.json'),
      JSON.stringify({ version: '0.1.0', description: 'v0.1.0 test' }),
    );
    assert.throws(() => checkVersionSync(brokenRepo), /不一致/);
  } finally {
    fs.rmSync(brokenRepo, { recursive: true, force: true });
  }
});
