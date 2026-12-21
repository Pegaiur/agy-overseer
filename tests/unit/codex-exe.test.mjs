// Codex CLI 可执行探测回归单测：覆盖 Desktop bin\<hash> 多版本选新、CODEX_HOME/config.toml 解析、MSI/WindowsApps ACL 过滤、App Execution Alias 保留与 CODEX_EXE 最高优先级。
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { findCodexExe, probeCodexExe, resolveCodexExe } from '../../src/platform/codex-exe.mjs';

function makeNoopExecFile() {
  return () => {
    throw new Error('不应触发 reg.exe / where.exe 子进程');
  };
}

function makeFakeWinFs({
  files = new Map(),
  dirs = new Map(),
  aliasFiles = new Set(),
  readErrors = new Map(),
  realpaths = new Map(),
  realpathErrors = new Map(),
  realpathFn = null,
} = {}) {
  const norm = (p) => path.win32.normalize(String(p)).toLowerCase();
  const fileMap = new Map([...files.entries()].map(([k, v]) => [norm(k), v]));
  const dirMap = new Map([...dirs.entries()].map(([k, v]) => [norm(k), v]));
  const aliasSet = new Set([...aliasFiles].map(norm));
  const errMap = new Map([...readErrors.entries()].map(([k, v]) => [norm(k), v]));
  const realpathMap = new Map([...realpaths.entries()].map(([k, v]) => [norm(k), v]));
  const realpathErrMap = new Map([...realpathErrors.entries()].map(([k, v]) => [norm(k), v]));

  const statImpl = async (p) => {
    const key = norm(p);
    if (aliasSet.has(key)) {
      const err = new Error('EACCES');
      err.code = 'EACCES';
      throw err;
    }
    if (errMap.has(key)) {
      throw errMap.get(key);
    }
    if (fileMap.has(key)) {
      const meta = fileMap.get(key);
      return {
        isFile: () => true,
        isDirectory: () => false,
        size: meta.content ? Buffer.byteLength(meta.content, 'utf8') : 2,
        mtimeMs: meta.mtimeMs ?? 1000,
      };
    }
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    throw err;
  };

  const lstatImpl = async (p) => {
    const key = norm(p);
    if (aliasSet.has(key)) {
      return { isFile: () => false, isDirectory: () => false };
    }
    return statImpl(p);
  };

  const readdirImpl = async (p) => {
    const key = norm(p);
    if (errMap.has(key)) {
      throw errMap.get(key);
    }
    if (dirMap.has(key)) {
      return dirMap.get(key);
    }
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    throw err;
  };

  const readFileImpl = async (p) => {
    const key = norm(p);
    if (errMap.has(key)) {
      throw errMap.get(key);
    }
    if (fileMap.has(key)) {
      return fileMap.get(key).content ?? '';
    }
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    throw err;
  };

  const realpathImpl = realpathFn ?? (async (p) => {
    const key = norm(p);
    if (realpathErrMap.has(key)) {
      throw realpathErrMap.get(key);
    }
    if (realpathMap.has(key)) {
      return realpathMap.get(key);
    }
    if (aliasSet.has(key)) {
      const err = new Error('EACCES');
      err.code = 'EACCES';
      throw err;
    }
    if (fileMap.has(key) || dirMap.has(key)) {
      return p;
    }
    const err = new Error('ENOENT');
    err.code = 'ENOENT';
    throw err;
  });

  return {
    promises: {
      stat: statImpl,
      lstat: lstatImpl,
      readdir: readdirImpl,
      readFile: readFileImpl,
      realpath: realpathImpl,
    },
  };
}

function makeRegistryExecFile(pkgRoot) {
  return (file, args, _opts, cb) => {
    const base = path.win32.basename(file).toLowerCase();
    if (base === 'reg.exe' && args[0] === 'query' && args.includes('/f')) {
      queueMicrotask(() =>
        cb(
          null,
          'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_1.2.3.4_x64__demo\r\n',
        ),
      );
      return { kill() {} };
    }
    if (base === 'reg.exe' && args[0] === 'query' && args.includes('PackageRootFolder')) {
      queueMicrotask(() => cb(null, `    PackageRootFolder    REG_SZ    ${pkgRoot}\r\n`));
      return { kill() {} };
    }
    if (base === 'where.exe') {
      queueMicrotask(() => cb(Object.assign(new Error('not found'), { code: 1 }), ''));
      return { kill() {} };
    }
    queueMicrotask(() => cb(null, ''));
    return { kill() {} };
  };
}

test('1. Windows 优先命中 %LOCALAPPDATA%\\OpenAI\\Codex\\bin\\<hash>\\codex.exe（多子目录选最新 mtime）且不触发 reg.exe', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const oldExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash-old', 'codex.exe');
  const newExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash-new', 'codex.exe');
  const protectedExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';

  const fsImpl = makeFakeWinFs({
    dirs: new Map([
      [path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['hash-old', 'hash-new', 'empty-dir', 'notes.txt']],
    ]),
    files: new Map([
      [oldExe, { mtimeMs: 1_000 }],
      [newExe, { mtimeMs: 5_000 }],
      [protectedExe, { mtimeMs: 9_000 }],
    ]),
  });

  const res = await probeCodexExe({
    env: { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl,
    execFile: makeNoopExecFile(),
  });
  assert.deepEqual(res, { exe: newExe, indeterminate: false, timedOut: false, error: null });
});

test('2. 兼容 CODEX_HOME 与 ~/.codex/config.toml 中顶层 CODEX_CLI_PATH（含大小写、单/双引号、BOM、行内注释），拒绝嵌套段与受保护路径', async () => {
  const userProfile = 'C:\\Users\\demo';
  const customHome = 'C:\\Users\\demo\\custom-codex-home';
  const defaultHome = path.win32.join(userProfile, '.codex');
  const emptyLocalAppData = path.win32.join(userProfile, 'empty-local');
  const localAppData = path.win32.join(userProfile, 'AppData', 'Local');
  const targetExe = 'C:\\Users\\demo\\bin\\my #1 codex.exe';
  const nestedExe = 'C:\\Users\\demo\\bin\\nested-codex.exe';
  const protectedExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__demo\\app\\resources\\codex.exe';
  const desktopBinExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'abc123', 'codex.exe');
  const regExe = 'C:\\Windows\\System32\\reg.exe';

  // 2a) CODEX_HOME 优先级高于 ~/.codex，且支持 BOM + 单引号路径（含 # 与反斜杠）+ 行内注释
  const fsCustom = makeFakeWinFs({
    files: new Map([
      [targetExe, { mtimeMs: 1_000 }],
      [nestedExe, { mtimeMs: 1_000 }],
      [
        path.win32.join(customHome, 'config.toml'),
        { content: `\uFEFF# comment\nCODEX_CLI_PATH = '${targetExe}' # desktop binary\n` },
      ],
      [
        path.win32.join(defaultHome, 'config.toml'),
        { content: `CODEX_CLI_PATH = '${nestedExe}'\n` },
      ],
    ]),
  });
  const hitCustom = await probeCodexExe({
    env: { USERPROFILE: userProfile, CODEX_HOME: customHome, LOCALAPPDATA: emptyLocalAppData, PATH: '' },
    platform: 'win32',
    fsImpl: fsCustom,
    execFile: makeNoopExecFile(),
  });
  assert.equal(hitCustom.exe, targetExe);

  // 2b) 未设 CODEX_HOME 时读取 ~/.codex/config.toml（大小写不敏感键名 + 双引号转义路径）
  const escapedTarget = targetExe.replace(/\\/g, '\\\\');
  const fsDefault = makeFakeWinFs({
    files: new Map([
      [targetExe, { mtimeMs: 1_000 }],
      [
        path.win32.join(defaultHome, 'config.toml'),
        { content: `codex_cli_path = "${escapedTarget}"\n` },
      ],
    ]),
  });
  const hitDefault = await probeCodexExe({
    env: { USERPROFILE: userProfile, LOCALAPPDATA: emptyLocalAppData, PATH: '' },
    platform: 'win32',
    fsImpl: fsDefault,
    execFile: makeNoopExecFile(),
  });
  assert.equal(hitDefault.exe, targetExe);

  // 2c) 仅在 [mcp_servers.x.env] 嵌套段中声明 CODEX_CLI_PATH 不得被误采纳
  const fsNested = makeFakeWinFs({
    files: new Map([
      [nestedExe, { mtimeMs: 1_000 }],
      [protectedExe, { mtimeMs: 1_000 }],
      [regExe, { mtimeMs: 1_000 }],
      [
        path.win32.join(customHome, 'config.toml'),
        { content: `[mcp_servers.x.env]\nCODEX_CLI_PATH = '${nestedExe}'\n` },
      ],
    ]),
  });
  const skipNested = await probeCodexExe({
    env: { USERPROFILE: userProfile, CODEX_HOME: customHome, LOCALAPPDATA: emptyLocalAppData, PATH: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: fsNested,
    execFile: makeRegistryExecFile('C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__demo'),
  });
  assert.equal(skipNested.exe, null);

  // 2d) config.toml 指向受保护 Program Files\WindowsApps 时应跳过并回退到 Desktop bin 副本
  const fsFallback = makeFakeWinFs({
    dirs: new Map([[path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['abc123']]]),
    files: new Map([
      [protectedExe, { mtimeMs: 9_000 }],
      [desktopBinExe, { mtimeMs: 5_000 }],
      [
        path.win32.join(customHome, 'config.toml'),
        { content: `CODEX_CLI_PATH = '${protectedExe}'\n` },
      ],
    ]),
  });
  const fallbackBin = await probeCodexExe({
    env: { USERPROFILE: userProfile, CODEX_HOME: customHome, LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl: fsFallback,
    execFile: makeNoopExecFile(),
  });
  assert.equal(fallbackBin.exe, desktopBinExe);
});

test('3. 明确区分受保护 MSIX WindowsApps 包目录与用户 App Execution Alias', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const aliasExe = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');
  const protectedC = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const protectedX86 = 'C:\\Program Files (x86)\\WindowsApps\\OpenAI.Codex_1.2.3.4_x86__demo\\app\\resources\\codex.exe';
  const protectedD = 'D:\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const regExe = 'C:\\Windows\\System32\\reg.exe';
  const whereExe = 'C:\\Windows\\System32\\where.exe';

  // 3a) App Execution Alias（即使 stat 报 EACCES 但 lstat 存在）必须被保留并选中
  const fsWithAlias = makeFakeWinFs({
    aliasFiles: new Set([aliasExe]),
    files: new Map([[protectedC, { mtimeMs: 9_000 }]]),
  });
  const aliasRes = await probeCodexExe({
    env: { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: fsWithAlias,
    execFile: makeNoopExecFile(),
  });
  assert.equal(aliasRes.exe, aliasExe);

  // 3b) 仅有受保护 Program Files\WindowsApps / (x86) / 非系统盘 D:\WindowsApps 包路径时，绝不能返回误导绿灯
  for (const pkgPath of [protectedC, protectedX86, protectedD]) {
    const pkgRoot = path.win32.dirname(path.win32.dirname(path.win32.dirname(pkgPath)));
    const fsOnlyProtected = makeFakeWinFs({
      files: new Map([
        [pkgPath, { mtimeMs: 1_000 }],
        [regExe, { mtimeMs: 1_000 }],
        [whereExe, { mtimeMs: 1_000 }],
      ]),
    });
    const onlyProtectedRes = await probeCodexExe({
      env: {
        USERPROFILE: 'C:\\Users\\demo',
        LOCALAPPDATA: localAppData,
        PATH: `${path.win32.dirname(pkgPath)}`,
        SYSTEMROOT: 'C:\\Windows',
      },
      platform: 'win32',
      fsImpl: fsOnlyProtected,
      execFile: (file, args, opts, cb) => {
        if (path.win32.basename(file).toLowerCase() === 'where.exe') {
          queueMicrotask(() => cb(null, `${pkgPath}\r\n`));
          return { kill() {} };
        }
        return makeRegistryExecFile(pkgRoot)(file, args, opts, cb);
      },
    });
    assert.deepEqual(onlyProtectedRes, { exe: null, indeterminate: false, timedOut: false, error: null });
    assert.equal(
      await findCodexExe({
        env: { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: path.win32.dirname(pkgPath), SYSTEMROOT: 'C:\\Windows' },
        platform: 'win32',
        fsImpl: fsOnlyProtected,
        execFile: makeRegistryExecFile(pkgRoot),
      }),
      null,
    );
    await assert.rejects(
      () => resolveCodexExe({
        env: { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: path.win32.dirname(pkgPath), SYSTEMROOT: 'C:\\Windows' },
        platform: 'win32',
        fsImpl: fsOnlyProtected,
        execFile: makeRegistryExecFile(pkgRoot),
      }),
      (err) => err?.code === 'CODEX_UNAVAILABLE',
    );
  }

  // 3c) where.exe 返回受保护路径在前、App Execution Alias 在后时，跳过前者并命中后者
  const fsWhereFallback = makeFakeWinFs({
    aliasFiles: new Set([aliasExe]),
    files: new Map([
      [protectedC, { mtimeMs: 1_000 }],
      [whereExe, { mtimeMs: 1_000 }],
    ]),
  });
  // 移除默认 LOCALAPPDATA 以确保直达 where.exe 回退分支
  const whereRes = await probeCodexExe({
    env: { USERPROFILE: '', LOCALAPPDATA: '', PATH: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: fsWhereFallback,
    execFile: (file, _args, _opts, cb) => {
      if (path.win32.basename(file).toLowerCase() === 'where.exe') {
        queueMicrotask(() => cb(null, `${protectedC}\r\n${aliasExe}\r\n`));
        return { kill() {} };
      }
      queueMicrotask(() => cb(null, ''));
      return { kill() {} };
    },
  });
  assert.equal(whereRes.exe, aliasExe);
});

test('4. 保持 CODEX_EXE 最高优先级语义、跳过受保护 MSIX 路径、总超时预算与非受保护 reg.exe 回退兼容', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const overrideExe = 'C:\\Tools\\custom-codex.exe';
  const protectedExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const aliasExe = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');
  const desktopExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash1', 'codex.exe');
  const customPkgRoot = 'C:\\CustomCodexPkg';
  const customPkgExe = path.win32.join(customPkgRoot, 'app', 'resources', 'codex.exe');
  const regExe = 'C:\\Windows\\System32\\reg.exe';

  const fsImpl = makeFakeWinFs({
    dirs: new Map([[path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['hash1']]]),
    aliasFiles: new Set([aliasExe]),
    files: new Map([
      [overrideExe, { mtimeMs: 1_000 }],
      [protectedExe, { mtimeMs: 9_000 }],
      [desktopExe, { mtimeMs: 5_000 }],
      [customPkgExe, { mtimeMs: 1_000 }],
      [regExe, { mtimeMs: 1_000 }],
    ]),
  });

  // 4a) CODEX_EXE 正常路径与用户 App Execution Alias 保持最高优先级
  const envHit = await probeCodexExe({
    env: { CODEX_EXE: overrideExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl,
    execFile: makeNoopExecFile(),
  });
  assert.equal(envHit.exe, overrideExe);

  const envAliasHit = await probeCodexExe({
    env: { CODEX_EXE: aliasExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl,
    execFile: makeNoopExecFile(),
  });
  assert.equal(envAliasHit.exe, aliasExe);

  // 4b) CODEX_EXE 误指受保护 MSIX WindowsApps 包路径时必须跳过并回退到可用 Desktop 副本；无副本时返回 null
  const envProtectedFallback = await probeCodexExe({
    env: { CODEX_EXE: protectedExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl,
    execFile: makeNoopExecFile(),
  });
  assert.deepEqual(envProtectedFallback, { exe: desktopExe, indeterminate: false, timedOut: false, error: null });

  const fsOnlyProtected = makeFakeWinFs({
    files: new Map([
      [protectedExe, { mtimeMs: 9_000 }],
      [regExe, { mtimeMs: 1_000 }],
    ]),
  });
  const envProtectedOnly = await probeCodexExe({
    env: { CODEX_EXE: protectedExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: fsOnlyProtected,
    execFile: makeRegistryExecFile('C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo'),
  });
  assert.deepEqual(envProtectedOnly, { exe: null, indeterminate: false, timedOut: false, error: null });

  // 4c) 注册表返回非受保护目录时仍可回退命中
  const fsOnlyReg = makeFakeWinFs({
    files: new Map([
      [customPkgExe, { mtimeMs: 1_000 }],
      [regExe, { mtimeMs: 1_000 }],
    ]),
  });
  const regHit = await probeCodexExe({
    env: { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '', SYSTEMROOT: 'C:\\Windows' },
    platform: 'win32',
    fsImpl: fsOnlyReg,
    execFile: makeRegistryExecFile(customPkgRoot),
  });
  assert.equal(regHit.exe, customPkgExe);

  // 4d) 总超时预算耗尽返回 indeterminate + timedOut
  let now = 0;
  const timeoutRes = await probeCodexExe({
    env: { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl: {
      promises: {
        stat: () => new Promise(() => {}),
        readdir: () => new Promise(() => {}),
      },
    },
    totalTimeoutMs: 40,
    clock: () => now,
  });
  assert.deepEqual(timeoutRes, { exe: null, indeterminate: true, timedOut: true, error: 'ETIMEDOUT' });
  now = 100;
});

test('5. 8.3 短路径、符号链接/Junction 与 \\\\?\\ 扩展前缀无法绕过 MSIX 过滤，同时保留别名、合法短名与 realpath 超时预算', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const aliasExe = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');
  const shortProgFilesExe = 'C:\\PROGRA~1\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const shortWinAppsExe = 'C:\\Program Files\\WINDOW~1\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const linkedExe = 'C:\\Tools\\codex-junction\\codex.exe';
  const canonicalProtected = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const extendedProtected = `\\\\?\\${canonicalProtected}`;
  const desktopExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash1', 'codex.exe');
  const shortDesktopExe = 'C:\\Users\\RUNNER~1\\AppData\\Local\\OpenAI\\Codex\\bin\\hash1\\codex.exe';
  const realDesktopExe = 'C:\\Users\\runneradmin\\AppData\\Local\\OpenAI\\Codex\\bin\\hash1\\codex.exe';
  const regExe = 'C:\\Windows\\System32\\reg.exe';

  const fsImpl = makeFakeWinFs({
    dirs: new Map([
      [path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['hash1']],
      ['C:\\Users\\RUNNER~1\\AppData\\Local\\OpenAI\\Codex\\bin', ['hash1']],
    ]),
    aliasFiles: new Set([aliasExe]),
    files: new Map([
      [shortProgFilesExe, { mtimeMs: 9_000 }],
      [shortWinAppsExe, { mtimeMs: 9_000 }],
      [linkedExe, { mtimeMs: 9_000 }],
      [desktopExe, { mtimeMs: 5_000 }],
      [shortDesktopExe, { mtimeMs: 5_000 }],
      [regExe, { mtimeMs: 1_000 }],
    ]),
    realpaths: new Map([
      [shortProgFilesExe, canonicalProtected],
      [shortWinAppsExe, canonicalProtected],
      [linkedExe, extendedProtected],
      [shortDesktopExe, realDesktopExe],
    ]),
  });

  // 5a) CODEX_EXE 指向 PROGRA~1、WINDOW~1 或 Junction->\\?\Program Files\WindowsApps 时均须跳过并回退
  for (const bypassPath of [shortProgFilesExe, shortWinAppsExe, linkedExe]) {
    const res = await probeCodexExe({
      env: { CODEX_EXE: bypassPath, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
      platform: 'win32',
      fsImpl,
      execFile: makeNoopExecFile(),
    });
    assert.deepEqual(res, { exe: desktopExe, indeterminate: false, timedOut: false, error: null });
  }

  // 5b) 仅有受保护短路径且无可用副本时返回 null（不误报可用）
  const fsOnlyShortProtected = makeFakeWinFs({
    files: new Map([
      [shortProgFilesExe, { mtimeMs: 9_000 }],
      [regExe, { mtimeMs: 1_000 }],
    ]),
    realpaths: new Map([[shortProgFilesExe, canonicalProtected]]),
  });
  const onlyShortRes = await probeCodexExe({
    env: {
      CODEX_EXE: shortProgFilesExe,
      USERPROFILE: 'C:\\Users\\demo',
      LOCALAPPDATA: localAppData,
      PATH: path.win32.dirname(shortProgFilesExe),
      SYSTEMROOT: 'C:\\Windows',
    },
    platform: 'win32',
    fsImpl: fsOnlyShortProtected,
    execFile: makeRegistryExecFile('C:\\PROGRA~1\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo'),
  });
  assert.deepEqual(onlyShortRes, { exe: null, indeterminate: false, timedOut: false, error: null });

  // 5c) 用户 App Execution Alias 在 stat 与 realpath 均报 EACCES 时仍被保留
  const fsAliasOnly = makeFakeWinFs({
    aliasFiles: new Set([aliasExe]),
    files: new Map([[shortProgFilesExe, { mtimeMs: 9_000 }]]),
    realpaths: new Map([[shortProgFilesExe, canonicalProtected]]),
  });
  const aliasRes = await probeCodexExe({
    env: { CODEX_EXE: shortProgFilesExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl: fsAliasOnly,
    execFile: makeNoopExecFile(),
  });
  assert.equal(aliasRes.exe, aliasExe);

  // 5d) 合法的 8.3 短名（如 C:\Users\RUNNER~1\...）不得误杀
  const legitShortRes = await probeCodexExe({
    env: { USERPROFILE: 'C:\\Users\\RUNNER~1', LOCALAPPDATA: 'C:\\Users\\RUNNER~1\\AppData\\Local', PATH: '' },
    platform: 'win32',
    fsImpl,
    execFile: makeNoopExecFile(),
  });
  assert.equal(legitShortRes.exe, shortDesktopExe);

  // 5e) realpath 在受限环境下返回 EPERM 时不误杀合法 Desktop 副本
  const fsSandboxEperm = makeFakeWinFs({
    dirs: new Map([[path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['hash1']]]),
    files: new Map([[desktopExe, { mtimeMs: 5_000 }]]),
    realpathErrors: new Map([[desktopExe, Object.assign(new Error('EPERM'), { code: 'EPERM' })]]),
  });
  const sandboxRes = await probeCodexExe({
    env: { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl: fsSandboxEperm,
    execFile: makeNoopExecFile(),
  });
  assert.equal(sandboxRes.exe, desktopExe);

  // 5f) realpath 挂起超过 totalTimeoutMs 时严格返回 indeterminate + timedOut
  const fsSlowRealpath = makeFakeWinFs({
    files: new Map([[linkedExe, { mtimeMs: 1_000 }]]),
    realpathFn: () => new Promise(() => {}),
  });
  const slowRes = await probeCodexExe({
    env: { CODEX_EXE: linkedExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl: fsSlowRealpath,
    execFile: makeNoopExecFile(),
    totalTimeoutMs: 40,
  });
  assert.deepEqual(slowRes, { exe: null, indeterminate: true, timedOut: true, error: 'ETIMEDOUT' });
});

test('6. config.toml 解析正确跨越 TOML 多行字符串、转义引号、含三引号单行串、带引号键与多行数组，避免误命中或提前停止', async () => {
  const userProfile = 'C:\\Users\\demo';
  const codexHome = 'C:\\Users\\demo\\.codex';
  const emptyLocalAppData = 'C:\\Users\\demo\\empty-local';
  const oldExe = 'C:/Tools/old-codex.exe';
  const currentExe = 'C:/Tools/current-codex.exe';

  const cases = [
    {
      name: '基础多行字符串内含诱饵 CODEX_CLI_PATH',
      toml: [
        'developer_instructions = """',
        `CODEX_CLI_PATH = '${oldExe}'`,
        '"""',
        `CODEX_CLI_PATH = '${currentExe}'`,
      ].join('\n'),
    },
    {
      name: '基础多行字符串内含 [example] 与转义三引号，随后 \\\\""" 正常闭合',
      toml: [
        'developer_instructions = """',
        '[example]',
        'not closing \\"\\"\\"',
        `CODEX_CLI_PATH = '${oldExe}'`,
        'still inside \\\\"""',
        `CODEX_CLI_PATH = '${currentExe}'`,
      ].join('\n'),
    },
    {
      name: '字面量多行字符串内含 [section] 与反斜杠（不转义）',
      toml: [
        "notes = '''",
        '[section]',
        `CODEX_CLI_PATH = '${oldExe}'`,
        "close after backslash \\\\'''",
        `CODEX_CLI_PATH = '${currentExe}'`,
      ].join('\n'),
    },
    {
      name: '单行字符串与注释内包含三引号不误开多行状态',
      toml: [
        '# comment with """',
        'single_q = \'use """ to quote\'',
        'double_q = "use \'\'\' to quote"',
        'one_line = """hello""" # trailing',
        `CODEX_CLI_PATH = '${currentExe}'`,
      ].join('\n'),
    },
    {
      name: '带引号键含等号且值为多行字符串',
      toml: [
        '"a=b" = """',
        `CODEX_CLI_PATH = '${oldExe}'`,
        '"""',
        `CODEX_CLI_PATH = '${currentExe}'`,
      ].join('\n'),
    },
    {
      name: '多行数组内含 [table] 与诱饵赋值',
      toml: [
        'tags = [',
        '  "[table]",',
        `  "CODEX_CLI_PATH = '${oldExe}'",`,
        ']',
        `CODEX_CLI_PATH = '${currentExe}'`,
      ].join('\n'),
    },
    {
      name: '多行数组含行内 # 注释与嵌套子数组不丢失深度',
      toml: [
        'tags = [ # group',
        '  ["a"],',
        '  "[table]", # nested comment',
        `  "CODEX_CLI_PATH = '${oldExe}'",`,
        ']',
        `CODEX_CLI_PATH = '${currentExe}'`,
      ].join('\n'),
    },
    {
      name: '顶层双引号带大小写键名',
      toml: `"Codex_Cli_Path" = '${currentExe}'\n`,
    },
    {
      name: '顶层单引号小写键名且跳过点号键',
      toml: [
        `"CODEX_CLI_PATH".sub = '${oldExe}'`,
        `'codex_cli_path' = '${currentExe}'`,
      ].join('\n'),
    },
  ];

  for (const tc of cases) {
    const fsImpl = makeFakeWinFs({
      files: new Map([
        [oldExe, { mtimeMs: 1_000 }],
        [currentExe, { mtimeMs: 1_000 }],
        [path.win32.join(codexHome, 'config.toml'), { content: tc.toml }],
      ]),
    });
    const res = await probeCodexExe({
      env: { USERPROFILE: userProfile, LOCALAPPDATA: emptyLocalAppData, PATH: '' },
      platform: 'win32',
      fsImpl,
      execFile: makeNoopExecFile(),
    });
    assert.equal(res.exe, currentExe, tc.name);
  }
});

test('7. buildStaticCandidates 不再把 Microsoft\\WindowsApps 置于 Scoop/WinGet 之前', async () => {
  const userProfile = 'C:\\Users\\demo';
  const localAppData = path.win32.join(userProfile, 'AppData', 'Local');
  const scoopShim = path.win32.join(userProfile, 'scoop', 'shims', 'codex.cmd');
  const wingetLink = path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'codex.exe');
  const aliasExe = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');

  const fsScoopAndAlias = makeFakeWinFs({
    aliasFiles: new Set([aliasExe]),
    files: new Map([[scoopShim, { mtimeMs: 1_000 }]]),
  });
  const scoopRes = await probeCodexExe({
    env: { USERPROFILE: userProfile, LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl: fsScoopAndAlias,
    execFile: makeNoopExecFile(),
  });
  assert.equal(scoopRes.exe, scoopShim);

  const fsWingetAndAlias = makeFakeWinFs({
    aliasFiles: new Set([aliasExe]),
    files: new Map([[wingetLink, { mtimeMs: 1_000 }]]),
  });
  const wingetRes = await probeCodexExe({
    env: { USERPROFILE: userProfile, LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl: fsWingetAndAlias,
    execFile: makeNoopExecFile(),
  });
  assert.equal(wingetRes.exe, wingetLink);
});

test('8. Node 22 原生 realpath 全报 EACCES 时回落普通异步 fs.realpath 拦截受保护 Junction 并保留合法别名', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const junctionExe = 'C:\\Tools\\codex-junction\\codex.exe';
  const canonicalProtected = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const aliasExe = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');
  const desktopExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash1', 'codex.exe');
  const norm = (p) => path.win32.normalize(String(p)).toLowerCase();
  const aliasKey = norm(aliasExe);
  const junctionKey = norm(junctionExe);
  const desktopKey = norm(desktopExe);
  const binDirKey = norm(path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'));

  const makeNode22Fs = ({ includeDesktop }) => {
    const statImpl = async (p) => {
      const k = norm(p);
      if (k === aliasKey) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (k === junctionKey || (includeDesktop && k === desktopKey)) {
        return { isFile: () => true, isDirectory: () => false, size: 2, mtimeMs: 5_000 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const lstatImpl = async (p) => {
      if (norm(p) === aliasKey) return { isFile: () => false, isDirectory: () => false };
      return statImpl(p);
    };
    return {
      realpathSync: Object.assign(
        (p) => {
          const k = norm(p);
          if (k === aliasKey) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          if (k === junctionKey) return canonicalProtected;
          return p;
        },
        {
          native() {
            throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          },
        },
      ),
      realpath: Object.assign(
        (p, cb) => {
          const k = norm(p);
          if (k === aliasKey) return queueMicrotask(() => cb(Object.assign(new Error('EACCES'), { code: 'EACCES' })));
          if (k === junctionKey) return queueMicrotask(() => cb(null, canonicalProtected));
          queueMicrotask(() => cb(null, p));
        },
        {
          native(_p, cb) {
            queueMicrotask(() => cb(Object.assign(new Error('EACCES'), { code: 'EACCES' })));
          },
        },
      ),
      promises: {
        stat: statImpl,
        lstat: lstatImpl,
        readdir: async (p) => {
          if (includeDesktop && norm(p) === binDirKey) return ['hash1'];
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        readFile: async () => {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        },
        realpath: async () => {
          throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        },
      },
    };
  };

  const fallbackRes = await probeCodexExe({
    env: { CODEX_EXE: junctionExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl: makeNode22Fs({ includeDesktop: true }),
    execFile: makeNoopExecFile(),
  });
  assert.deepEqual(fallbackRes, { exe: desktopExe, indeterminate: false, timedOut: false, error: null });

  const aliasRes = await probeCodexExe({
    env: { CODEX_EXE: junctionExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' },
    platform: 'win32',
    fsImpl: makeNode22Fs({ includeDesktop: false }),
    execFile: makeNoopExecFile(),
  });
  assert.deepEqual(aliasRes, { exe: aliasExe, indeterminate: false, timedOut: false, error: null });
});
