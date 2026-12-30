// tests/unit/platform/executable-alias.test.ts — Windows App Execution Alias 重解析点可执行性校验与 Hermes 超时常量单测

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
  DEFAULT_DRIVER_PROBE_TIMEOUT_MS,
  DEFAULT_HERMES_PROBE_TIMEOUT_MS,
  isExecutableFile,
  resolveCodexExecutable,
  resolveExecutable,
  resolveHermesExecutable,
  type CodexExecutableFsLike,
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

test('win32 App Execution Alias：statSync 报 EACCES 且 readlink 目标核验通过时放行（覆盖 .exe/.cmd 与 HERMES_CLI_PATH）', () => {
  const aliasExe = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\hermes.exe';
  const aliasTarget = 'C:\\Program Files\\WindowsApps\\NousResearch.Hermes_1.0\\hermes.exe';
  const aliasFs: ExecutableFsLike = {
    statSync(p) {
      if (p.toLowerCase() === aliasTarget.toLowerCase()) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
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
    readlinkSync(p) {
      if (p.toLowerCase() === aliasExe.toLowerCase()) {
        return aliasTarget;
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
      // 按 Node 22 / libuv Windows 实际行为模拟：目录 Junction 的 lstatSync 同样返回 isSymbolicLink=true && isDirectory=false
      if (
        p === dirJunction ||
        p === nonExeAlias ||
        p === posixAlias ||
        p === danglingLink
      ) {
        return makeStats({ isFile: false, isDirectory: false, isSymbolicLink: true });
      }
      if (p === lockedRegular) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      throw makeErrno('ENOENT');
    },
    readlinkSync(p) {
      if (p === dirJunction) {
        return 'C:\\restricted-dir';
      }
      if (p === nonExeAlias) {
        return 'C:\\Apps\\note-target.txt';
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

test('Wave 2.2：win32 EPERM/EACCES 受限目录 Junction 精准拒收、真实别名放行、普通文件扩展名白名单与 UNC/设备/ADS 拒收', () => {
  const aliasExe = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\hermes.exe';
  const aliasCmd = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\hermes.cmd';
  const aliasExeTarget = 'C:\\Program Files\\WindowsApps\\NousResearch.Hermes_1.0\\hermes.exe';
  const aliasCmdTarget = 'C:\\Program Files\\WindowsApps\\NousResearch.Hermes_1.0\\hermes.cmd';
  const dirJunction = 'C:\\Apps\\git.exe';
  const dirJunctionExeName = 'C:\\Apps\\dir-target-exe.exe';
  const winAppsDirJunction = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\git.exe';
  const spoofedWinAppsDirJunction = 'C:\\demo\\Microsoft\\WindowsApps\\git.exe';
  const dataDriveSpoofedJunction = 'D:\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\git.exe';
  const trailingSlashWinAppsJunction = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\junc-git.exe';
  const uncTargetAlias = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\unc-alias.exe';
  const noReadlinkAlias = 'C:\\Users\\demo\\AppData\\Local\\Microsoft\\WindowsApps\\noreadlink.exe';
  const danglingLink = 'C:\\Apps\\dangling.exe';
  const lockedRegular = 'C:\\Apps\\locked.exe';
  const nonExeAlias = 'C:\\Apps\\note.txt';
  const posixAlias = '/usr/local/bin/hermes-alias';

  const statCalls: string[] = [];
  const makeLinkFs = (errCode: 'EPERM' | 'EACCES', targetStatMode: 'file' | 'locked' | 'dir'): ExecutableFsLike => ({
    statSync(p) {
      statCalls.push(p);
      if (p === aliasExeTarget || p === aliasCmdTarget) {
        if (targetStatMode === 'locked') throw makeErrno(errCode);
        return makeStats({
          isFile: targetStatMode === 'file',
          isDirectory: targetStatMode === 'dir',
          isSymbolicLink: false,
        });
      }
      if (
        p === 'C:\\restricted-dir' ||
        p === 'C:\\restricted-dir.exe' ||
        p === 'C:\\other-locked.exe' ||
        p === 'C:\\demo\\WindowsApps\\private\\git.exe' ||
        p === 'D:\\Windows\\SystemApps\\pkg\\git.exe' ||
        p === 'C:\\Program Files\\WindowsApps\\pkg\\git.exe'
      ) {
        throw makeErrno(errCode);
      }
      if (
        p === aliasExe ||
        p === aliasCmd ||
        p === dirJunction ||
        p === dirJunctionExeName ||
        p === winAppsDirJunction ||
        p === spoofedWinAppsDirJunction ||
        p === dataDriveSpoofedJunction ||
        p === trailingSlashWinAppsJunction ||
        p === uncTargetAlias ||
        p === noReadlinkAlias ||
        p === lockedRegular ||
        p === nonExeAlias ||
        p === posixAlias
      ) {
        throw makeErrno(errCode);
      }
      if (p === danglingLink) {
        throw makeErrno('ENOENT');
      }
      throw makeErrno('ENOENT');
    },
    lstatSync(p) {
      // 忠实模拟 Node 22 / libuv Windows 语义：Junction 与 App Execution Alias 均为 isSymbolicLink=true && isDirectory=false
      if (
        p === aliasExe ||
        p === aliasCmd ||
        p === dirJunction ||
        p === dirJunctionExeName ||
        p === winAppsDirJunction ||
        p === spoofedWinAppsDirJunction ||
        p === dataDriveSpoofedJunction ||
        p === trailingSlashWinAppsJunction ||
        p === uncTargetAlias ||
        p === noReadlinkAlias ||
        p === nonExeAlias ||
        p === posixAlias ||
        p === danglingLink
      ) {
        return makeStats({ isFile: false, isDirectory: false, isSymbolicLink: true });
      }
      if (p === lockedRegular) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      throw makeErrno('ENOENT');
    },
    readlinkSync(p) {
      if (p === aliasExe) return aliasExeTarget;
      if (p === aliasCmd) return aliasCmdTarget;
      if (p === dirJunction) return 'C:\\restricted-dir';
      if (p === dirJunctionExeName) return 'C:\\restricted-dir.exe';
      if (p === winAppsDirJunction) return 'C:\\other-locked.exe';
      if (p === spoofedWinAppsDirJunction) return 'C:\\demo\\WindowsApps\\private\\git.exe';
      if (p === dataDriveSpoofedJunction) return 'D:\\Windows\\SystemApps\\pkg\\git.exe';
      if (p === trailingSlashWinAppsJunction) return 'C:\\Program Files\\WindowsApps\\pkg\\git.exe\\';
      if (p === uncTargetAlias) return '\\\\server\\share\\hermes.exe';
      if (p === nonExeAlias) return 'C:\\Apps\\note-target.txt';
      throw makeErrno(errCode);
    },
    accessSync() {},
  });

  for (const errCode of ['EPERM', 'EACCES'] as const) {
    // 正例：真实 WindowsApps 别名（目标可读文件 与 目标受限 store 路径）在 EPERM/EACCES 下均放行
    const fileTargetFs = makeLinkFs(errCode, 'file');
    const lockedStoreFs = makeLinkFs(errCode, 'locked');
    assert.equal(isExecutableFile(aliasExe, { platform: 'win32', env: {}, fsOps: fileTargetFs }), true);
    assert.equal(isExecutableFile(aliasCmd, { platform: 'win32', env: {}, fsOps: fileTargetFs }), true);
    assert.equal(isExecutableFile(aliasExe, { platform: 'win32', env: {}, fsOps: lockedStoreFs }), true);
    assert.equal(isExecutableFile(aliasCmd, { platform: 'win32', env: {}, fsOps: lockedStoreFs }), true);
    assert.equal(
      isExecutableFile(aliasExe, {
        platform: 'win32',
        env: {
          LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
          ProgramFiles: 'C:\\Program Files',
          SystemRoot: 'C:\\Windows',
        },
        fsOps: lockedStoreFs,
      }),
      true,
    );
    assert.equal(
      resolveHermesExecutable({
        platform: 'win32',
        env: { hermes_cli_path: aliasExe },
        commonPaths: [],
        fsOps: fileTargetFs,
      }),
      aliasExe,
    );

    // 反例：目标实为目录、受限目录 Junction（含仿冒目录名、数据盘 D:\demo\AppData\Local\... -> D:\Windows\SystemApps\... 与带尾斜杠 Junction）、WindowsApps 内指向外部受限目录、UNC 目标、缺少 readlinkSync、悬空链接、非重解析点受限文件、非白名单扩展名与 POSIX 链接全部拒收
    const dirTargetFs = makeLinkFs(errCode, 'dir');
    assert.equal(isExecutableFile(aliasExe, { platform: 'win32', env: {}, fsOps: dirTargetFs }), false);
    assert.equal(isExecutableFile(dirJunction, { platform: 'win32', env: {}, fsOps: fileTargetFs }), false);
    assert.equal(isExecutableFile(dirJunctionExeName, { platform: 'win32', env: {}, fsOps: fileTargetFs }), false);
    assert.equal(isExecutableFile(winAppsDirJunction, { platform: 'win32', env: {}, fsOps: fileTargetFs }), false);
    assert.equal(isExecutableFile(spoofedWinAppsDirJunction, { platform: 'win32', env: {}, fsOps: lockedStoreFs }), false);
    assert.equal(isExecutableFile(dataDriveSpoofedJunction, { platform: 'win32', env: {}, fsOps: lockedStoreFs }), false);
    assert.equal(
      isExecutableFile(dataDriveSpoofedJunction, {
        platform: 'win32',
        env: {
          LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
          ProgramFiles: 'C:\\Program Files',
          SystemRoot: 'C:\\Windows',
        },
        fsOps: lockedStoreFs,
      }),
      false,
    );
    assert.equal(isExecutableFile(trailingSlashWinAppsJunction, { platform: 'win32', env: {}, fsOps: lockedStoreFs }), false);
    assert.equal(isExecutableFile(uncTargetAlias, { platform: 'win32', env: {}, fsOps: fileTargetFs }), false);
    assert.equal(isExecutableFile(danglingLink, { platform: 'win32', env: {}, fsOps: fileTargetFs }), false);
    assert.equal(isExecutableFile(lockedRegular, { platform: 'win32', env: {}, fsOps: fileTargetFs }), false);
    assert.equal(isExecutableFile(nonExeAlias, { platform: 'win32', env: {}, fsOps: fileTargetFs }), false);
    assert.equal(isExecutableFile(posixAlias, { platform: 'linux', env: {}, fsOps: fileTargetFs }), false);

    // 未提供 readlinkSync 的自定义 fsOps 无法排除目录 Junction，必须 Fail-Closed 拒收
    const noReadlinkFs: ExecutableFsLike = {
      statSync: fileTargetFs.statSync,
      lstatSync: fileTargetFs.lstatSync,
      accessSync: fileTargetFs.accessSync,
    };
    assert.equal(isExecutableFile(aliasExe, { platform: 'win32', env: {}, fsOps: noReadlinkFs }), false);
  }

  // 普通存在文件也必须受 Windows 扩展名白名单约束（HERMES_CLI_PATH 与 commonPaths 均拒收 .js/.ps1，放行相邻 .exe/.cmd）
  const plainFiles = new Set([
    'C:\\tools\\hermes.js',
    'C:\\tools\\hermes.ps1',
    'C:\\tools\\hermes.exe',
    'C:\\tools\\hermes.cmd',
  ]);
  const plainStatCalls: string[] = [];
  const plainFs: ExecutableFsLike = {
    statSync(p) {
      plainStatCalls.push(p);
      if (plainFiles.has(p)) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      throw makeErrno('ENOENT');
    },
    lstatSync(p) {
      if (plainFiles.has(p)) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };
  for (const badPlain of ['C:\\tools\\hermes.js', 'C:\\tools\\hermes.ps1']) {
    plainStatCalls.length = 0;
    assert.equal(isExecutableFile(badPlain, { platform: 'win32', env: {}, fsOps: plainFs }), false);
    assert.equal(
      resolveHermesExecutable({
        platform: 'win32',
        env: { HERMES_CLI_PATH: badPlain },
        commonPaths: [],
        fsOps: plainFs,
      }),
      null,
    );
    assert.equal(
      resolveHermesExecutable({
        platform: 'win32',
        env: { PATH: '' },
        commonPaths: [badPlain],
        fsOps: plainFs,
      }),
      null,
    );
    assert.equal(plainStatCalls.length, 0, `非白名单普通文件应在 statSync 前拒收：${badPlain}`);
  }
  assert.equal(isExecutableFile('C:\\tools\\hermes.exe', { platform: 'win32', env: {}, fsOps: plainFs }), true);
  assert.equal(isExecutableFile('C:\\tools\\hermes.cmd', { platform: 'win32', env: {}, fsOps: plainFs }), true);
  assert.equal(
    resolveHermesExecutable({
      platform: 'win32',
      env: { HERMES_CLI_PATH: 'C:\\tools\\hermes.cmd' },
      commonPaths: [],
      fsOps: plainFs,
    }),
    'C:\\tools\\hermes.cmd',
  );
  assert.equal(
    resolveHermesExecutable({
      platform: 'win32',
      env: { PATH: '' },
      commonPaths: ['C:\\tools\\hermes.js', 'C:\\tools\\hermes.ps1', 'C:\\tools\\hermes.exe'],
      fsOps: plainFs,
    }),
    'C:\\tools\\hermes.exe',
  );

  // UNC / 设备路径 / NTFS ADS 在 statSync 前直接拒收（Fail-Closed，零 FS 探测）
  const epermFs = makeLinkFs('EPERM', 'file');
  statCalls.length = 0;
  for (const unsafe of [
    '\\\\server\\share\\git.exe',
    '//server/share/git.exe',
    '\\\\?\\UNC\\server\\share\\git.exe',
    '\\\\.\\pipe\\git.exe',
    'C:\\bin\\git.exe:ads',
    '\\\\?\\C:\\bin\\git.exe:$DATA',
  ]) {
    assert.equal(
      isExecutableFile(unsafe, { platform: 'win32', env: {}, fsOps: epermFs }),
      false,
      `应拒收不安全可执行路径：${unsafe}`,
    );
    assert.equal(
      resolveExecutable(unsafe, { platform: 'win32', env: {}, fsOps: epermFs }),
      null,
      `resolveExecutable 应拒收：${unsafe}`,
    );
  }
  assert.equal(statCalls.length, 0, 'UNC/设备/ADS 路径必须在调用 statSync 前被拦截');

  // PATH 仅含 UNC/ADS 目录时 resolveExecutable 零 statSync 返回 null
  assert.equal(
    resolveExecutable('git', {
      platform: 'win32',
      env: { PATH: '\\\\server\\share\\bin;C:\\bin:ads', PATHEXT: '.EXE' },
      fsOps: epermFs,
    }),
    null,
  );
  assert.equal(statCalls.length, 0);
});

test('Wave 2.2：codex-exe 拒收不安全 CODEX_CLI_PATH 与 MSIX pkgRoot，放行合法 \\\\?\\ 本地扩展路径', () => {
  const safeMsixRoot = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_2.0';
  const safeMsixExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_2.0\\app\\resources\\codex.exe';
  const extendedExe = '\\\\?\\C:\\Tools\\codex.exe';
  const statCalls: string[] = [];

  const fsOps: CodexExecutableFsLike = {
    existsSync: () => false,
    readdirSync: () => [],
    statSync(p) {
      statCalls.push(p);
      if (p === safeMsixExe || p === extendedExe) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      throw makeErrno('ENOENT');
    },
    lstatSync() {
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };

  // 1. 显式 CODEX_CLI_PATH（含小写键）为 UNC / 设备 / ADS 时立即 Fail-Closed 返回 null 且不回退 MSIX
  for (const unsafeExplicit of [
    '\\\\server\\share\\codex.exe',
    '//server/share/codex.exe',
    '\\\\.\\pipe\\codex.exe',
    'C:\\Tools\\codex.exe:ads',
  ]) {
    statCalls.length = 0;
    assert.equal(
      resolveCodexExecutable({
        platform: 'win32',
        env: { codex_cli_path: unsafeExplicit, PATH: '' },
        fsOps,
        queryMsixPackageRoots: () => {
          throw new Error('显式 CODEX_CLI_PATH 被拒收后严禁回退查询 MSIX');
        },
      }),
      null,
      `应拒收显式 CODEX_CLI_PATH：${unsafeExplicit}`,
    );
    assert.equal(statCalls.length, 0);
  }

  // 2. 合法 \\?\C:\ 本地扩展路径放行
  assert.equal(
    resolveCodexExecutable({
      platform: 'win32',
      env: { CODEX_CLI_PATH: extendedExe },
      fsOps,
    }),
    extendedExe,
  );

  // 3. MSIX 注册表 pkgRoot 跳过 UNC / 设备 / ADS，命中后续安全 pkgRoot
  statCalls.length = 0;
  assert.equal(
    resolveCodexExecutable({
      platform: 'win32',
      env: { PATH: '' },
      fsOps,
      queryMsixPackageRoots: () => [
        '\\\\server\\share\\OpenAI.Codex_9.9',
        '\\\\.\\pipe\\OpenAI.Codex_8.8',
        'C:\\Bad:ads\\OpenAI.Codex_7.7',
        safeMsixRoot,
      ],
    }),
    safeMsixExe,
  );
  assert.deepEqual(statCalls, [safeMsixExe], '不安全 MSIX pkgRoot 必须在 statSync 前被跳过');

  // 4. Hermes win32 commonPaths 使用 path.win32.join（跨平台验证使用反斜杠）
  const winCommonExe = 'C:\\Users\\demo\\AppData\\Local\\Programs\\hermes\\hermes.exe';
  const winCommonFs: ExecutableFsLike = {
    statSync(p) {
      if (p === winCommonExe) {
        return makeStats({ isFile: true, isDirectory: false, isSymbolicLink: false });
      }
      throw makeErrno('ENOENT');
    },
    lstatSync() {
      throw makeErrno('ENOENT');
    },
    accessSync() {},
  };
  assert.equal(
    resolveHermesExecutable({
      platform: 'win32',
      env: { PATH: '', localappdata: 'C:\\Users\\demo\\AppData\\Local' },
      fsOps: winCommonFs,
    }),
    winCommonExe,
  );
});
