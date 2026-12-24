// tests/unit/platform/executable-alias.test.ts — Windows App Execution Alias 重解析点可执行性校验与 Hermes 超时常量单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  DEFAULT_HERMES_PROBE_TIMEOUT_MS,
  isExecutableFile,
  resolveExecutable,
  resolveHermesExecutable,
  type ExecutableFsLike,
  type ExecutableFsStatsLike,
} from '@ovsr/platform';

function makeStats(flags: {
  isFile?: boolean;
  isDirectory?: boolean;
  isSymbolicLink?: boolean;
}): ExecutableFsStatsLike {
  return {
    isFile: () => flags.isFile === true,
    isDirectory: () => flags.isDirectory === true,
    isSymbolicLink: () => flags.isSymbolicLink === true,
  };
}

function makeErrno(code: string): NodeJS.ErrnoException {
  const err = new Error(`mock ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

test('DEFAULT_HERMES_PROBE_TIMEOUT_MS 与统一默认探测超时（15000ms）保持对齐', () => {
  assert.equal(DEFAULT_HERMES_PROBE_TIMEOUT_MS, DEFAULT_DRIVER_PROBE_TIMEOUT_MS);
  assert.equal(DEFAULT_HERMES_PROBE_TIMEOUT_MS, 15_000);
});

test('win32 App Execution Alias：statSync 报 EACCES 且 lstatSync 为非目录重解析点时放行（覆盖 .exe/.cmd 与 HERMES_CLI_PATH）', () => {
  const aliasExe = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\hermes.exe';
  const aliasFs: ExecutableFsLike = {
    statSync(p) {
      if (p.toLowerCase() === aliasExe.toLowerCase()) {
        throw makeErrno('EACCES');
      }
      throw makeErrno('ENOENT');
    },
    lstatSync(p) {
      if (p.toLowerCase() === aliasExe.toLowerCase()) {
        return makeStats({ isFile: false, isDirectory: false, isSymbolicLink: true });
      }
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };

  assert.equal(
    isExecutableFile(aliasExe, { platform: 'win32', env: {}, fsOps: aliasFs }),
    true,
  );
  assert.equal(
    resolveExecutable('hermes', {
      platform: 'win32',
      env: { PATH: 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps' },
      fsOps: aliasFs,
    }),
    aliasExe,
  );
  assert.equal(
    resolveHermesExecutable({
      platform: 'win32',
      env: { HERMES_CLI_PATH: aliasExe },
      commonPaths: [],
      fsOps: aliasFs,
    }),
    aliasExe,
  );
  assert.equal(
    resolveHermesExecutable({
      platform: 'win32',
      env: { PATH: 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps' },
      commonPaths: [],
      fsOps: aliasFs,
    }),
    aliasExe,
  );
});

test('负向用例：目录链接、普通悬空链接(ENOENT)、非链接 EACCES、非可执行扩展名与 POSIX 无执行权限文件均严格拒绝', () => {
  const dirJunction = 'C:\\Apps\\dir-link.exe';
  const danglingLink = 'C:\\Apps\\dangling.exe';
  const lockedRegular = 'C:\\Apps\\locked.exe';
  const nonExeAlias = 'C:\\Apps\\note.txt';
  const posixNoExec = '/usr/local/bin/hermes';
  const posixAlias = '/usr/local/bin/hermes-alias';

  const mockFs: ExecutableFsLike = {
    statSync(p) {
      if (p === dirJunction || p === lockedRegular || p === nonExeAlias || p === posixAlias) {
        throw makeErrno('EACCES');
      }
      if (p === danglingLink) {
        throw makeErrno('ENOENT');
      }
      if (p === posixNoExec) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      throw makeErrno('ENOENT');
    },
    lstatSync(p) {
      if (p === dirJunction) {
        return makeStats({ isFile: false, isDirectory: true, isSymbolicLink: true });
      }
      if (p === lockedRegular) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      if (p === nonExeAlias || p === posixAlias || p === danglingLink) {
        return makeStats({ isFile: false, isDirectory: false, isSymbolicLink: true });
      }
      throw makeErrno('ENOENT');
    },
    accessSync(p, mode) {
      if (p === posixNoExec && mode === fs.constants.X_OK) {
        throw makeErrno('EACCES');
      }
    },
  };

  assert.equal(isExecutableFile(dirJunction, { platform: 'win32', env: {}, fsOps: mockFs }), false);
  assert.equal(isExecutableFile(danglingLink, { platform: 'win32', env: {}, fsOps: mockFs }), false);
  assert.equal(isExecutableFile(lockedRegular, { platform: 'win32', env: {}, fsOps: mockFs }), false);
  assert.equal(isExecutableFile(nonExeAlias, { platform: 'win32', env: {}, fsOps: mockFs }), false);
  assert.equal(isExecutableFile(posixAlias, { platform: 'linux', env: {}, fsOps: mockFs }), false);
  assert.equal(isExecutableFile(posixNoExec, { platform: 'linux', env: {}, fsOps: mockFs }), false);
});

test('v4.4.1 CLI 发现回归：Hermes 遵循 HERMES_CLI_PATH -> PATH -> commonPaths，Windows 自动发现拒收 .js/.vbs', () => {
  const pathHermes = 'C:\\HermesDesktop\\bin\\hermes.exe';
  const oldCommonHermes = 'C:\\Users\\demo\\.hermes\\bin\\hermes.exe';
  const explicitHermes = 'C:\\Custom\\hermes.cmd';
  const agyJsDir = 'C:\\FirstDir';
  const agyExeDir = 'C:\\SecondDir';
  const agyJs = `${agyJsDir}\\agy.js`;
  const agyVbs = `${agyJsDir}\\agy.vbs`;
  const agyExe = `${agyExeDir}\\agy.exe`;

  const existing = new Set(
    [pathHermes, oldCommonHermes, explicitHermes, agyJs, agyVbs, agyExe].map((p) => p.toLowerCase()),
  );
  const mockFs: ExecutableFsLike = {
    statSync(p) {
      if (existing.has(p.toLowerCase())) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      throw makeErrno('ENOENT');
    },
    lstatSync(p) {
      if (existing.has(p.toLowerCase())) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };

  // 1. 新旧 Hermes 并存时，PATH 优先于 commonPaths；显式 HERMES_CLI_PATH 仍最高优先
  assert.equal(
    resolveHermesExecutable({
      platform: 'win32',
      env: {
        PATH: 'C:\\HermesDesktop\\bin',
        USERPROFILE: 'C:\\Users\\demo',
      },
      commonPaths: [oldCommonHermes],
      fsOps: mockFs,
    }),
    pathHermes,
  );
  assert.equal(
    resolveHermesExecutable({
      platform: 'win32',
      env: {
        HERMES_CLI_PATH: explicitHermes,
        PATH: 'C:\\HermesDesktop\\bin',
      },
      commonPaths: [oldCommonHermes],
      fsOps: mockFs,
    }),
    explicitHermes,
  );
  // PATH 无命中时仍回退 commonPaths
  assert.equal(
    resolveHermesExecutable({
      platform: 'win32',
      env: { PATH: 'C:\\EmptyDir' },
      commonPaths: [oldCommonHermes],
      fsOps: mockFs,
    }),
    oldCommonHermes,
  );

  // 2. Windows 自动发现：前序目录存在 agy.js / agy.vbs、后序目录存在 agy.exe 时，跳过脚本命中 .exe
  assert.equal(
    resolveExecutable('agy', {
      platform: 'win32',
      env: {
        PATH: `${agyJsDir};${agyExeDir}`,
        PATHEXT: '.JS;.VBS;.COM;.EXE;.BAT;.CMD',
      },
      fsOps: mockFs,
    }),
    agyExe,
  );
  // 即使 PATHEXT 仅含非可执行脚本扩展名，仍回落白名单命中 .exe 而不命中 .js/.vbs
  assert.equal(
    resolveExecutable('agy', {
      platform: 'win32',
      env: {
        PATH: `${agyJsDir};${agyExeDir}`,
        PATHEXT: '.JS;.VBS',
      },
      fsOps: mockFs,
    }),
    agyExe,
  );
});
