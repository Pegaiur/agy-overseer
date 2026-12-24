// tests/unit/platform/test-env-isolation.test.ts — 离线测试环境隔离构造器单测（防误启真实外部 CLI 与 Windows PATH/Path 归一化）

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  WORKER_ROLE_ENV_KEY,
  resolveExecutable,
  resolveHermesExecutable,
} from '@ovsr/platform';
import { createIsolatedOfflineEnv, hasExternalDriverCli } from '../../support/test-env.ts';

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
