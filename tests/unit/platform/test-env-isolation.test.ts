// tests/unit/platform/test-env-isolation.test.ts — 离线测试环境隔离构造器单测（防误启真实外部 CLI 与 Windows PATH/Path 归一化）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  WORKER_ROLE_ENV_KEY,
  parseCodexPackageRootFolder,
  parseCodexRegPackageKeys,
  resolveCodexExecutable,
  resolveExecutable,
  resolveHermesExecutable,
} from '@ovsr/platform';
import {
  createIsolatedOfflineEnv,
  createIsolatedRuntimeLayout,
  deleteEnvCaseInsensitive,
  getEnvCaseInsensitive,
  hasExternalDriverCli,
  setEnvCaseInsensitive,
  withPrependedPathEnv,
} from '../../support/test-env.ts';

test('createIsolatedOfflineEnv 隔离全部用户/驱动配置目录、清除 HERMES_CLI_PATH 并归一化收窄 PATH', () => {
  const prevRole = process.env[WORKER_ROLE_ENV_KEY];
  const prevHermesCli = process.env['HERMES_CLI_PATH'];
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-fake-bin-'));

  process.env[WORKER_ROLE_ENV_KEY] = 'reviewer';
  process.env['HERMES_CLI_PATH'] = 'C:\\fake\\real-hermes.exe';

  const iso = createIsolatedOfflineEnv({
    extraBinDirs: [fakeBinDir],
    includeGit: false,
    overrides: {
      Path: undefined,
      CUSTOM_TEST_FLAG: '1',
    },
  });

  try {
    // 1. 剥离防递归角色并阻断宿主 HERMES_CLI_PATH 与 POSIX 固定安装路径回退
    assert.equal(
      Object.keys(iso.env).some((k) => k.toUpperCase() === WORKER_ROLE_ENV_KEY),
      false,
    );
    assert.notEqual(iso.env['HERMES_CLI_PATH'], 'C:\\fake\\real-hermes.exe');
    assert.equal(resolveHermesExecutable({ env: iso.env }), null);
    assert.equal(
      resolveHermesExecutable({
        env: iso.env,
        platform: 'darwin',
        fsOps: {
          statSync(p: string) {
            if (p === '/opt/homebrew/bin/hermes' || p === '/usr/local/bin/hermes') {
              return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
            }
            const err = new Error('ENOENT') as NodeJS.ErrnoException;
            err.code = 'ENOENT';
            throw err;
          },
          lstatSync(p: string) {
            if (p === '/opt/homebrew/bin/hermes' || p === '/usr/local/bin/hermes') {
              return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
            }
            const err = new Error('ENOENT') as NodeJS.ErrnoException;
            err.code = 'ENOENT';
            throw err;
          },
          accessSync() {},
        },
      }),
      null,
      '离线环境必须阻断 POSIX /opt/homebrew/bin/hermes 与 /usr/local/bin/hermes 固定路径探测',
    );

    // 2. 隔离全部用户与外部驱动主目录
    assert.equal(iso.env['HOME'], iso.homeDir);
    assert.equal(iso.env['USERPROFILE'], iso.homeDir);
    assert.equal(iso.env['APPDATA'], iso.appDataDir);
    assert.equal(iso.env['LOCALAPPDATA'], iso.localAppDataDir);
    assert.equal(iso.env['CODEX_HOME'], iso.codexHome);
    assert.equal(iso.env['HERMES_HOME'], iso.hermesHome);
    assert.notEqual(iso.env['HOME'], os.homedir());
    assert.equal(iso.env['CUSTOM_TEST_FLAG'], '1');

    // 3. 若未显式删 PATH，验证无重复 PATH/Path 变体（本测试 overrides 显式置 undefined 时测删除分支）
    const iso2 = createIsolatedOfflineEnv({
      extraBinDirs: [fakeBinDir],
      includeGit: false,
    });
    try {
      const pathKeys = Object.keys(iso2.env).filter((k) => k.toUpperCase() === 'PATH');
      assert.deepEqual(pathKeys, ['PATH']);
      const entries = (iso2.env['PATH'] ?? '').split(process.platform === 'win32' ? ';' : ':');
      assert.equal(entries[0], fakeBinDir);
      assert.ok(entries.includes(path.dirname(process.execPath)));
      assert.equal(
        entries.some((d) => /windowsapps/i.test(d)),
        false,
        '离线收窄 PATH 严禁包含 WindowsApps',
      );
    } finally {
      iso2.cleanup();
    }
  } finally {
    iso.cleanup();
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
    if (prevRole === undefined) delete process.env[WORKER_ROLE_ENV_KEY];
    else process.env[WORKER_ROLE_ENV_KEY] = prevRole;
    if (prevHermesCli === undefined) delete process.env['HERMES_CLI_PATH'];
    else process.env['HERMES_CLI_PATH'] = prevHermesCli;
  }
});

test('createIsolatedOfflineEnv 遇 node 与 codex/hermes 同目录共存时，严禁将混装宿主目录整体暴露给 PATH', () => {
  const mixedNodeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-mixed-node-'));
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const codexName = process.platform === 'win32' ? 'codex.cmd' : 'codex';
  const hermesName = process.platform === 'win32' ? 'hermes.exe' : 'hermes';
  fs.writeFileSync(path.join(mixedNodeDir, nodeName), 'fake-node', 'utf8');
  fs.writeFileSync(path.join(mixedNodeDir, codexName), 'fake-codex', 'utf8');
  fs.writeFileSync(path.join(mixedNodeDir, hermesName), 'fake-hermes', 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(mixedNodeDir, nodeName), 0o755);
    fs.chmodSync(path.join(mixedNodeDir, codexName), 0o755);
    fs.chmodSync(path.join(mixedNodeDir, hermesName), 0o755);
  }

  const iso = createIsolatedOfflineEnv({ nodeBinDir: mixedNodeDir, includeGit: false });
  try {
    assert.equal(resolveExecutable('codex', { env: iso.env }), null);
    assert.equal(resolveExecutable('hermes', { env: iso.env }), null);
    const resolvedNode = resolveExecutable('node', { env: iso.env });
    assert.ok(resolvedNode, '安全隔离后的 PATH 仍须可解析 node');
    assert.notEqual(
      path.dirname(resolvedNode).toLowerCase(),
      mixedNodeDir.toLowerCase(),
      '严禁直接将混装目录放入 PATH',
    );
  } finally {
    iso.cleanup();
    fs.rmSync(mixedNodeDir, { recursive: true, force: true });
  }
});

test('hasExternalDriverCli 识别符号链接与 Windows App Execution Alias（重解析点/EACCES）并拒放行混装目录', () => {
  const dir = 'C:\\mixed-bin';
  // 1. 符号链接 / Windows AppExecLink（lstatSync 返回 isSymbolicLink=true, isFile=false）
  assert.equal(
    hasExternalDriverCli(dir, 'win32', (candidate) => {
      if (candidate.toLowerCase().endsWith('\\hermes.exe')) {
        return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true };
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }),
    true,
  );
  // 2. POSIX 符号链接 codex
  assert.equal(
    hasExternalDriverCli('/opt/mixed', 'linux', (candidate) => {
      if (candidate.replaceAll('\\', '/').endsWith('/codex')) {
        return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true };
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    }),
    true,
  );
  // 3. EACCES 按 Fail-Closed 拦截，不放行受限别名
  assert.equal(
    hasExternalDriverCli(dir, 'win32', (candidate) => {
      const err = new Error('err') as NodeJS.ErrnoException;
      err.code = candidate.toLowerCase().endsWith('\\codex.cmd') ? 'EACCES' : 'ENOENT';
      throw err;
    }),
    true,
  );
  // 4. 同名目录不误判为可执行驱动
  assert.equal(
    hasExternalDriverCli(dir, 'win32', () => ({
      isFile: () => false,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    })),
    false,
  );
});

test('resolveCodexExecutable 支持 Windows MSIX AppModel 发现，且 CODEX_CLI_PATH 哨兵与 commonPaths=[] 阻断离线误发现', () => {
  const sampleListOut = [
    '',
    'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1000.1.0_x64__abc',
    'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_26.1218.5643.0_x64__abc',
  ].join('\r\n');
  const parsedKeys = parseCodexRegPackageKeys(sampleListOut);
  assert.equal(parsedKeys.length, 2);
  assert.ok(parsedKeys[0]?.includes('26.1218.5643.0'), '应优先按降序尝试最新版本');

  const pkgRoot = parseCodexPackageRootFolder(
    '    PackageRootFolder    REG_SZ    C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.5643.0_x64__abc\r\n',
  );
  assert.equal(pkgRoot, 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.5643.0_x64__abc');

  const expectedExe = `${pkgRoot}\\app\\resources\\codex.exe`;
  const fakeFsOps = {
    statSync(p: string) {
      if (p.toLowerCase() === expectedExe.toLowerCase()) {
        return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
    lstatSync(p: string) {
      if (p.toLowerCase() === expectedExe.toLowerCase()) {
        return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
      }
      const err = new Error('ENOENT') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
    accessSync() {},
  };

  // 1. PATH 缺失时通过 Windows MSIX 注册表回退发现 codex.exe
  assert.equal(
    resolveCodexExecutable({
      platform: 'win32',
      env: { PATH: '' },
      fsOps: fakeFsOps,
      queryMsixPackageRoots: () => [pkgRoot!],
    }),
    expectedExe,
  );

  // 2. commonPaths=[] 跳过桌面/注册表回退
  assert.equal(
    resolveCodexExecutable({
      platform: 'win32',
      env: { PATH: '' },
      commonPaths: [],
      fsOps: fakeFsOps,
      queryMsixPackageRoots: () => [pkgRoot!],
    }),
    null,
  );

  // 3. createIsolatedOfflineEnv 注入的 CODEX_CLI_PATH 哨兵彻底阻断 MSIX 回退
  const iso = createIsolatedOfflineEnv({ includeGit: false });
  try {
    assert.equal(
      resolveCodexExecutable({
        platform: 'win32',
        env: iso.env,
        fsOps: fakeFsOps,
        queryMsixPackageRoots: () => [pkgRoot!],
      }),
      null,
    );
  } finally {
    iso.cleanup();
  }
});

test('createIsolatedOfflineEnv 归一化隔离 TEMP/TMP/TMPDIR，保持 overrides 有效目录单一归属且不误删外部目录', async () => {
  const externalTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-ext-temp-'));
  const overrideTempA = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-ovr-a-'));
  const overrideTempB = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-ovr-b-'));
  const explicitLayoutTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-layout-temp-'));
  const hostMixedBase = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-host-mixed-'));

  // 先完整快照全部匹配键再统一删除，避免 Windows 大小写无关环境下边存边删污染后续用例
  const savedTempEntries = Object.entries(process.env).filter(([k]) =>
    /^(?:TEMP|TMP|TMPDIR)$/i.test(k),
  );
  for (const [k] of savedTempEntries) {
    delete process.env[k];
  }

  // 使用真实可写目录作为混合大小写宿主临时键，兼容 Windows 大小写无关的 os.tmpdir()
  process.env['Temp'] = hostMixedBase;
  process.env['Tmp'] = hostMixedBase;
  process.env['TmpDir'] = hostMixedBase;

  try {
    // 1. 默认自建 iso.tempDir 位于 rootDir/tmp，清除大小写变体后仅留单一规范键
    const isoDefault = createIsolatedOfflineEnv({ includeGit: false });
    try {
      assert.equal(path.dirname(isoDefault.tempDir), isoDefault.rootDir);
      assert.equal(path.basename(isoDefault.tempDir), 'tmp');
      for (const key of ['TEMP', 'TMP', 'TMPDIR'] as const) {
        const matches = Object.keys(isoDefault.env).filter((k) => k.toUpperCase() === key);
        assert.deepEqual(matches, [key]);
        assert.equal(isoDefault.env[key], isoDefault.tempDir);
      }
      const layout = createIsolatedRuntimeLayout(isoDefault, { profile: 'next' });
      assert.equal(layout.signalsDir, path.join(isoDefault.tempDir, 'agy-overseer-next-signals'));
      assert.equal(layout.worktreesDir, path.join(isoDefault.tempDir, 'agy-overseer-next-worktrees'));
    } finally {
      await isoDefault.cleanupAsync();
    }
    assert.equal(fs.existsSync(isoDefault.rootDir), false, 'cleanupAsync 必须删净自建 rootDir');

    // 2. 显式传入外部 options.tempDir：规范化并透传，cleanup 与 cleanupAsync 绝不误删外部目录
    const isoExt = createIsolatedOfflineEnv({ tempDir: externalTemp, includeGit: false });
    assert.equal(isoExt.tempDir, fs.realpathSync.native(externalTemp));
    assert.equal(isoExt.env['TEMP'], isoExt.tempDir);
    isoExt.cleanup();
    assert.equal(fs.existsSync(externalTemp), true, 'cleanup() 严禁删除外部 options.tempDir');
    await isoExt.cleanupAsync();
    assert.equal(fs.existsSync(externalTemp), true, 'cleanupAsync() 严禁删除外部 options.tempDir');

    // 3. overrides 覆写 TEMP/TMP（含混合大小写键）按平台 os.tmpdir() 优先级同步反映至 iso.tempDir 与 layout
    const highKey = process.platform === 'win32' ? 'Temp' : 'TmpDir';
    const lowKey = process.platform === 'win32' ? 'TMPDIR' : 'TEMP';
    const isoOverride = createIsolatedOfflineEnv({
      includeGit: false,
      overrides: {
        [highKey]: overrideTempA,
        [lowKey]: overrideTempB,
      },
    });
    const realOverrideA = fs.realpathSync.native(overrideTempA);
    assert.equal(isoOverride.tempDir, realOverrideA);
    const highCanonical = highKey.toUpperCase();
    assert.deepEqual(
      Object.keys(isoOverride.env).filter((k) => k.toUpperCase() === highCanonical),
      [highCanonical],
    );
    const ovrLayout = createIsolatedRuntimeLayout(isoOverride, { profile: 'next' });
    assert.equal(ovrLayout.signalsDir, path.join(realOverrideA, 'agy-overseer-next-signals'));
    assert.equal(ovrLayout.worktreesDir, path.join(realOverrideA, 'agy-overseer-next-worktrees'));
    isoOverride.cleanup();
    assert.equal(fs.existsSync(overrideTempA), true, 'cleanup() 严禁删除 overrides 指定的外部目录');
    assert.equal(fs.existsSync(overrideTempB), true);

    // 3b. 既有系统测试调用形态：仅显式覆写 TEMP/TMP（省略 TMPDIR）时，TMPDIR 必须同步指向 overrideTempA，避免 POSIX 架空覆写
    const isoGateStyle = createIsolatedOfflineEnv({
      includeGit: false,
      overrides: { TEMP: overrideTempA, TMP: overrideTempA },
    });
    assert.equal(isoGateStyle.tempDir, realOverrideA);
    assert.equal(isoGateStyle.env['TEMP'], realOverrideA);
    assert.equal(isoGateStyle.env['TMP'], realOverrideA);
    assert.equal(isoGateStyle.env['TMPDIR'], realOverrideA);
    const gateStyleLayout = createIsolatedRuntimeLayout(isoGateStyle, { profile: 'next' });
    assert.equal(
      gateStyleLayout.signalsDir,
      path.join(realOverrideA, 'agy-overseer-next-signals'),
    );
    assert.equal(
      gateStyleLayout.worktreesDir,
      path.join(realOverrideA, 'agy-overseer-next-worktrees'),
    );
    isoGateStyle.cleanup();
    assert.equal(fs.existsSync(overrideTempA), true);

    // 3c. 仅显式覆写 TMPDIR 时，TEMP/TMP 同步指向 overrideTempA（兼顾 Windows os.tmpdir() 不读 TMPDIR）
    const isoTmpdirOnly = createIsolatedOfflineEnv({
      includeGit: false,
      overrides: { TMPDIR: overrideTempA },
    });
    assert.equal(isoTmpdirOnly.tempDir, realOverrideA);
    assert.equal(isoTmpdirOnly.env['TEMP'], realOverrideA);
    assert.equal(isoTmpdirOnly.env['TMP'], realOverrideA);
    assert.equal(isoTmpdirOnly.env['TMPDIR'], realOverrideA);
    isoTmpdirOnly.cleanup();
    assert.equal(fs.existsSync(overrideTempA), true);

    // 3d. 显式设置 TEMP 并显式删除 TMP 时，保留 TMP 删除语义且同步未提及的 TMPDIR
    const isoPartialDelete = createIsolatedOfflineEnv({
      includeGit: false,
      overrides: { TEMP: overrideTempA, TMP: undefined },
    });
    assert.equal(isoPartialDelete.tempDir, realOverrideA);
    assert.equal(isoPartialDelete.env['TEMP'], realOverrideA);
    assert.equal(isoPartialDelete.env['TMP'], undefined);
    assert.equal(isoPartialDelete.env['TMPDIR'], realOverrideA);
    isoPartialDelete.cleanup();

    // 3e. 高优先级键置空/删除时，按平台优先级自动回落至次优先级键
    const isoFallback = createIsolatedOfflineEnv({
      includeGit: false,
      overrides: {
        [highKey.toUpperCase()]: '',
        TMP: overrideTempB,
      },
    });
    const realOverrideB = fs.realpathSync.native(overrideTempB);
    assert.equal(isoFallback.tempDir, realOverrideB);
    isoFallback.cleanup();
    assert.equal(fs.existsSync(overrideTempB), true);

    // 3b. overrides 传入相对路径临时目录时，父子 env 均规范化为同一绝对路径，不同 cwd 子进程不错位（不落盘）
    const relCandidate = path.join('.ovsr-rel-tmp-probe', 'sub');
    const expectedAbsRel = path.resolve(relCandidate);
    const isoRel = createIsolatedOfflineEnv({
      includeGit: false,
      overrides: { TEMP: relCandidate, TMP: relCandidate },
    });
    try {
      assert.equal(path.isAbsolute(isoRel.tempDir), true);
      assert.equal(isoRel.tempDir.toLowerCase(), expectedAbsRel.toLowerCase());
      assert.equal(getEnvCaseInsensitive(isoRel.env, 'TEMP'), isoRel.tempDir);
      assert.equal(getEnvCaseInsensitive(isoRel.env, 'TMP'), isoRel.tempDir);
      const relLayout = createIsolatedRuntimeLayout(isoRel, { profile: 'next' });
      assert.equal(
        relLayout.signalsDir,
        path.join(isoRel.tempDir, 'agy-overseer-next-signals'),
      );
    } finally {
      isoRel.cleanup();
    }

    // 4. 负向测试删除全部临时键时，createIsolatedRuntimeLayout 以显式 layoutOptions.tempDir 为准
    const isoCleared = createIsolatedOfflineEnv({
      includeGit: false,
      overrides: { TEMP: undefined, TMP: undefined, TMPDIR: undefined },
    });
    try {
      assert.equal(getEnvCaseInsensitive(isoCleared.env, 'TEMP'), undefined);
      assert.equal(getEnvCaseInsensitive(isoCleared.env, 'TMP'), undefined);
      assert.equal(getEnvCaseInsensitive(isoCleared.env, 'TMPDIR'), undefined);
      const explicitLayout = createIsolatedRuntimeLayout(isoCleared, {
        profile: 'next',
        tempDir: explicitLayoutTemp,
      });
      assert.equal(
        explicitLayout.signalsDir,
        path.join(fs.realpathSync.native(explicitLayoutTemp), 'agy-overseer-next-signals'),
      );
    } finally {
      isoCleared.cleanup();
    }
  } finally {
    for (const k of Object.keys(process.env)) {
      if (/^(?:TEMP|TMP|TMPDIR)$/i.test(k)) {
        delete process.env[k];
      }
    }
    for (const [k, v] of savedTempEntries) {
      if (v !== undefined) process.env[k] = v;
    }
    fs.rmSync(externalTemp, { recursive: true, force: true });
    fs.rmSync(overrideTempA, { recursive: true, force: true });
    fs.rmSync(overrideTempB, { recursive: true, force: true });
    fs.rmSync(explicitLayoutTemp, { recursive: true, force: true });
    fs.rmSync(hostMixedBase, { recursive: true, force: true });
  }
});

test('大小写不敏感 env 辅助与 withPrependedPathEnv 清除全部 PATH/Path 变体并仅写单一规范 PATH', () => {
  const sampleEnv: Record<string, string | undefined> = { Path: 'C:\\old', pAtH: 'C:\\dup' };
  assert.ok(getEnvCaseInsensitive(sampleEnv, 'PATH'));
  setEnvCaseInsensitive(sampleEnv, 'PATH', 'C:\\new');
  assert.deepEqual(Object.keys(sampleEnv), ['PATH']);
  assert.equal(sampleEnv['PATH'], 'C:\\new');
  deleteEnvCaseInsensitive(sampleEnv, 'path');
  assert.deepEqual(Object.keys(sampleEnv), []);

  const prevRole = process.env[WORKER_ROLE_ENV_KEY];
  const savedPathEntries = Object.entries(process.env).filter(([k]) => /^PATH$/i.test(k));
  for (const [k] of savedPathEntries) {
    delete process.env[k];
  }
  process.env[WORKER_ROLE_ENV_KEY] = 'author';
  process.env['Path'] = 'C:\\host-only-path';

  try {
    const sep = process.platform === 'win32' ? ';' : ':';
    const env = withPrependedPathEnv('C:\\fake-bin', { CUSTOM_KEY: 'ok' });
    assert.equal(
      Object.keys(env).some((k) => k.toUpperCase() === WORKER_ROLE_ENV_KEY),
      false,
    );
    assert.deepEqual(
      Object.keys(env).filter((k) => k.toUpperCase() === 'PATH'),
      ['PATH'],
    );
    assert.equal(env['PATH'], `C:\\fake-bin${sep}C:\\host-only-path`);
    assert.equal(env['CUSTOM_KEY'], 'ok');

    // 显式清空 PATH 时不得回退复活宿主 Path
    const cleared = withPrependedPathEnv('C:\\fake-bin', { Path: undefined });
    assert.equal(cleared['PATH'], 'C:\\fake-bin');
  } finally {
    if (prevRole === undefined) delete process.env[WORKER_ROLE_ENV_KEY];
    else process.env[WORKER_ROLE_ENV_KEY] = prevRole;
    for (const k of Object.keys(process.env)) {
      if (/^PATH$/i.test(k)) {
        delete process.env[k];
      }
    }
    for (const [k, v] of savedPathEntries) {
      if (v !== undefined) process.env[k] = v;
    }
  }
});
