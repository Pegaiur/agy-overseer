// tests/unit/platform/executable-alias.test.ts — Windows App Execution Alias 重解析点可执行性校验与 Hermes 超时常量单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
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

test('DEFAULT_HERMES_PROBE_TIMEOUT_MS 保持 2500ms 契约不变', () => {
  assert.equal(DEFAULT_HERMES_PROBE_TIMEOUT_MS, 2_500);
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
