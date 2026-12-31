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
  buildWinCmdSpawnSpec,
  createRuntimeLayout,
  deleteEnvCaseInsensitive,
  readEnvCaseInsensitive,
  readRuntimeState,
  realpathSafe,
  setEnvCaseInsensitive,
} from '@ovsr/platform';
import { runDoctor } from '@ovsr/platform/doctor';
import { openStore } from '@ovsr/store';
import { createDefaultDriverRegistry, createDriverDoctorProbe } from '@ovsr/drivers';
import {
  prepareIsolatedChildEnv,
  resolveValidatedExplicitChildTemp,
} from '../../../scripts/takeover-helpers.ts';
import { checkVersionSync, isValidSemver } from '../../../scripts/version.ts';
import { extractChangelogReleaseNotes } from '../../../scripts/release-notes.ts';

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
  assert.equal(synced.version, '6.1.0');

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

test('Wave 2.1/2.3：env 大小写无关纯函数、layout options.env 与 next 双检、takeover-helpers 大小写清理、buildWinCmdSpawnSpec', () => {
  // 1. read/set/deleteEnvCaseInsensitive 纯函数语义（精确键优先、清重大小写变体、保留空串、忽略非字符串与原型链）
  const envObj: Record<string, unknown> = {
    Temp: 'C:\\lower',
    NUM: 123,
  };
  assert.equal(readEnvCaseInsensitive(envObj, 'TEMP'), 'C:\\lower');
  assert.equal(readEnvCaseInsensitive(envObj, 'NUM'), undefined);
  assert.equal(readEnvCaseInsensitive(envObj, 'toString'), undefined);
  envObj['TEMP'] = '';
  assert.equal(readEnvCaseInsensitive(envObj, 'TEMP'), '');

  const mutEnv: Record<string, string | undefined> = {
    temp: 'A',
    Temp: 'B',
    OTHER: 'keep',
  };
  setEnvCaseInsensitive(mutEnv, 'TEMP', 'C');
  assert.deepEqual(mutEnv, { TEMP: 'C', OTHER: 'keep' });
  deleteEnvCaseInsensitive(mutEnv, 'temp');
  assert.deepEqual(mutEnv, { OTHER: 'keep' });

  // 2. createRuntimeLayout：大小写无关 OVSR_PLUGIN_DATA/PLUGIN_DATA、消费 options.env HOME/USERPROFILE/TEMP/TMP/TMPDIR 与 next 双检
  const fakeHome = withTempDir('ovsr-fake-home-');
  const fakeTemp = withTempDir('ovsr-fake-temp-');
  const customData = withTempDir('ovsr-custom-data-');
  try {
    const layoutFromEnv = createRuntimeLayout({
      profile: 'next',
      mode: 'bundle',
      rootDir: customData,
      env: {
        ovsr_plugin_data: '   ',
        plugin_data: customData,
        userprofile: fakeHome,
        tmp: fakeTemp,
      },
    });
    assert.equal(layoutFromEnv.pluginDataDir, realpathSafe(customData));
    assert.equal(layoutFromEnv.worktreesDir, path.join(realpathSafe(fakeTemp), 'agy-overseer-next-worktrees'));

    const layoutFromOvsrEnv = createRuntimeLayout({
      profile: 'next',
      mode: 'bundle',
      rootDir: customData,
      env: {
        Ovsr_Plugin_Data: customData,
        PLUGIN_DATA: path.join(fakeHome, '.codex'),
        USERPROFILE: fakeHome,
        tmpdir: fakeTemp,
      },
    });
    assert.equal(layoutFromOvsrEnv.pluginDataDir, realpathSafe(customData));

    // profile === 'next' 且未显式覆盖 options.homeDir / options.tempDir 时，严禁凭 options.env 绕过宿主真实禁区
    const hostActiveDir = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agy-overseer');
    assert.throws(
      () =>
        createRuntimeLayout({
          profile: 'next',
          mode: 'bundle',
          rootDir: customData,
          pluginDataDir: hostActiveDir,
          env: { USERPROFILE: fakeHome, HOME: fakeHome, TEMP: fakeTemp },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
      '未传 options.homeDir 时，注入 fake USERPROFILE/HOME 不得绕过宿主现役目录拦截',
    );
    const hostTempActive = path.join(os.tmpdir(), 'agy-overseer-data');
    assert.throws(
      () =>
        createRuntimeLayout({
          profile: 'next',
          mode: 'bundle',
          rootDir: customData,
          pluginDataDir: hostTempActive,
          homeDir: fakeHome,
          env: { TEMP: fakeTemp, TMP: fakeTemp, TMPDIR: fakeTemp },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
      '未传 options.tempDir 时，注入 fake TEMP/TMP/TMPDIR 不得绕过宿主现役临时目录拦截',
    );
    // 即使 pluginDataDir 指向安全目录，注入 options.env.Temp 指向宿主敏感目录 ~/.codex 同样必须拒收（保护 worktreesDir/signalsDir）
    const hostCodexDir = path.join(os.homedir(), '.codex');
    assert.throws(
      () =>
        createRuntimeLayout({
          profile: 'next',
          mode: 'bundle',
          rootDir: customData,
          pluginDataDir: customData,
          env: { USERPROFILE: fakeHome, Temp: hostCodexDir },
        }),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_ARGUMENT,
      '注入 Temp 指向宿主 ~/.codex 时必须拦截 worktreesDir/signalsDir 越界',
    );
    // 相邻合法场景：pluginDataDir 与注入 Temp 均指向普通独立目录时正常放行
    const safeInjectedTemp = path.join(fakeTemp, 'safe-injected-temp');
    fs.mkdirSync(safeInjectedTemp, { recursive: true });
    const safeTempLayout = createRuntimeLayout({
      profile: 'next',
      mode: 'bundle',
      rootDir: customData,
      pluginDataDir: customData,
      env: { Temp: safeInjectedTemp },
    });
    assert.equal(
      safeTempLayout.worktreesDir,
      path.join(realpathSafe(safeInjectedTemp), 'agy-overseer-next-worktrees'),
    );
    assert.equal(
      safeTempLayout.signalsDir,
      path.join(realpathSafe(safeInjectedTemp), 'agy-overseer-next-signals'),
    );

    // 3. takeover-helpers：大小写变体 TEMP/TMP/TMPDIR 校验与清理
    const childSub = path.join(fakeTemp, 'child-sub');
    fs.mkdirSync(childSub, { recursive: true });
    const seenLabels: string[] = [];
    const validated = resolveValidatedExplicitChildTemp(
      { Temp: childSub },
      fakeTemp,
      (label, candidate) => {
        seenLabels.push(label);
        return candidate;
      },
    );
    assert.equal(validated, childSub);
    assert.deepEqual(seenLabels, ['childEnv.TEMP']);

    const iso = prepareIsolatedChildEnv(fakeTemp, {
      temp: childSub,
      tMp: childSub,
      TmpDir: childSub,
    }, undefined, fakeTemp);
    try {
      const tempKeys = Object.keys(iso.env).filter((k) =>
        ['TEMP', 'TMP', 'TMPDIR'].includes(k.toUpperCase()),
      ).sort();
      assert.deepEqual(tempKeys, ['TEMP', 'TMP', 'TMPDIR'], 'TEMP/TMP/TMPDIR 大小写变体必须被清除并收敛为规范键');
      assert.equal(iso.env['TEMP'], realpathSafe(childSub));
      assert.equal(iso.env['TMP'], realpathSafe(childSub));
      assert.equal(iso.env['TMPDIR'], realpathSafe(childSub));
    } finally {
      iso.cleanup();
    }
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(fakeTemp, { recursive: true, force: true });
    fs.rmSync(customData, { recursive: true, force: true });
  }

  // 4. buildWinCmdSpawnSpec：win32 .cmd/.bat 使用大小写无关 ComSpec + /v:off /d /s /c + windowsVerbatimArguments
  const cmdSpec = buildWinCmdSpawnSpec(
    'C:\\工具 (1)\\git & ^ !VAR!.cmd',
    ['-C', 'C:\\工作区 中文 (1) & !VAR!\\', '--msg=a^b'],
    { comspec: 'C:\\Windows\\System32\\cmd.exe' },
    'win32',
  );
  assert.equal(cmdSpec.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(cmdSpec.windowsVerbatimArguments, true);
  assert.deepEqual(cmdSpec.args.slice(0, 4), ['/v:off', '/d', '/s', '/c']);
  assert.ok(cmdSpec.args[4]?.includes('!VAR!'), '必须原样保留 !VAR! 交由 /v:off 禁展开');

  for (const unsafe of ['%VAR%', 'has"quote', 'line\nbreak', 'cr\rchar', 'nul\0char']) {
    assert.throws(
      () => buildWinCmdSpawnSpec('C:\\bin\\git.cmd', [unsafe], {}, 'win32'),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `.cmd 参数含不可无损表达字符必须 Fail-Closed 拒收：${JSON.stringify(unsafe)}`,
    );
    assert.throws(
      () => buildWinCmdSpawnSpec(`C:\\bin\\${unsafe}.bat`, [], {}, 'win32'),
      (err: unknown) => err instanceof ContractError && err.code === ERROR_CODES.INVALID_INPUT,
      `.bat 命令含不可无损表达字符必须 Fail-Closed 拒收：${JSON.stringify(unsafe)}`,
    );
  }

  // 原生 .exe 与 POSIX 二进制严禁受 .cmd 字符限制
  const exeSpec = buildWinCmdSpawnSpec('C:\\Program Files\\Git\\cmd\\git.exe', ['%VAR%', '"quoted"'], {}, 'win32');
  assert.deepEqual(exeSpec, {
    command: 'C:\\Program Files\\Git\\cmd\\git.exe',
    args: ['%VAR%', '"quoted"'],
    windowsVerbatimArguments: false,
  });
  const posixSpec = buildWinCmdSpawnSpec('/usr/bin/git.cmd', ['%VAR%', '"quoted"'], {}, 'linux');
  assert.deepEqual(posixSpec, {
    command: '/usr/bin/git.cmd',
    args: ['%VAR%', '"quoted"'],
    windowsVerbatimArguments: false,
  });
});

test('release-notes.ts 严格提取 CHANGELOG.md 指定版本正文并附加对比链接', () => {
  const sample = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '',
    '## [6.1.0] - 2026-12-31',
    '',
    '### Added',
    '- Feature A',
    '',
    '## [6.0.0] - 2026-12-30',
    '',
    '### Fixed',
    '- Fix B',
    '',
    '[Unreleased]: https://github.com/Pegaiur/agy-overseer/compare/v6.1.0...HEAD',
    '[6.1.0]: https://github.com/Pegaiur/agy-overseer/compare/v6.0.0...v6.1.0',
    '[6.0.0]: https://github.com/Pegaiur/agy-overseer/releases/tag/v6.0.0',
  ].join('\r\n');

  const notes610 = extractChangelogReleaseNotes(sample, 'v6.1.0');
  assert.equal(
    notes610,
    '### Added\n- Feature A\n\n**Full Changelog**: https://github.com/Pegaiur/agy-overseer/compare/v6.0.0...v6.1.0\n',
  );

  // 末节遇文末引用链接即截断，不混入 [Unreleased] 等链接定义
  const notes600 = extractChangelogReleaseNotes(sample, '6.0.0');
  assert.equal(
    notes600,
    '### Fixed\n- Fix B\n\n**Full Changelog**: https://github.com/Pegaiur/agy-overseer/releases/tag/v6.0.0\n',
  );
  assert.equal(notes600.includes('[Unreleased]:'), false);

  // 缺失、重复、空正文、非法 SemVer 一律 fail-fast
  assert.throws(() => extractChangelogReleaseNotes(sample, '9.9.9'), /缺少版本/);
  assert.throws(() => extractChangelogReleaseNotes(sample, 'not-semver'), /SemVer/);
  assert.throws(
    () => extractChangelogReleaseNotes('## [1.0.0]\n\n## [0.9.0]\n- ok\n', '1.0.0'),
    /正文为空/,
  );
  assert.throws(
    () => extractChangelogReleaseNotes('## [1.0.0]\n- a\n## [1.0.0]\n- b\n', '1.0.0'),
    /重复的版本/,
  );

  // 真实仓内 CHANGELOG.md 必须与当前同步版本一致且可提取
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  const realChangelog = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
  const currentVersion = checkVersionSync(repoRoot).version;
  const realNotes = extractChangelogReleaseNotes(realChangelog, currentVersion);
  assert.ok(realNotes.includes('### '), '当前版本 CHANGELOG 段落应包含至少一个小节标题');
  assert.ok(
    realNotes.includes(`**Full Changelog**: https://github.com/Pegaiur/agy-overseer/`),
    '当前版本发布说明应附带 Full Changelog 链接',
  );
});
