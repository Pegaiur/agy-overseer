// Codex CLI 可执行探测回归单测：覆盖 Desktop bin\<hash> 选新、config.toml 解析、MSIX WindowsApps ACL 过滤、8.3 短路径与 realpath 回落。
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { findCodexExe, probeCodexExe, resolveCodexExe } from '../../../src/platform/codex-exe.mjs';
import { parseCodexCliPathFromConfigToml } from '../../../src/platform/codex-config-toml.mjs';
import { runBoundedExecFileAsync } from '../../../src/platform/probe-budget.mjs';

const noopExecFile = () => {
  throw new Error('不应触发 reg.exe / where.exe 子进程');
};

const probeWin = (env, fsImpl, execFile = noopExecFile, extra = {}) =>
  probeCodexExe({ env, platform: 'win32', fsImpl, execFile, ...extra });

const normWin = (p) => path.win32.normalize(String(p)).toLowerCase();
const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

function makeFakeWinFs({
  files = new Map(),
  dirs = new Map(),
  aliasFiles = new Set(),
  readErrors = new Map(),
  realpaths = new Map(),
  realpathErrors = new Map(),
  realpathFn = null,
} = {}) {
  const fileMap = new Map([...files.entries()].map(([k, v]) => [normWin(k), v]));
  const dirMap = new Map([...dirs.entries()].map(([k, v]) => [normWin(k), v]));
  const aliasSet = new Set([...aliasFiles].map(normWin));
  const errMap = new Map([...readErrors.entries()].map(([k, v]) => [normWin(k), v]));
  const realpathMap = new Map([...realpaths.entries()].map(([k, v]) => [normWin(k), v]));
  const realpathErrMap = new Map([...realpathErrors.entries()].map(([k, v]) => [normWin(k), v]));

  const stat = async (p) => {
    const k = normWin(p);
    if (aliasSet.has(k)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    if (errMap.has(k)) throw errMap.get(k);
    if (fileMap.has(k)) {
      const meta = fileMap.get(k);
      return { isFile: () => true, isDirectory: () => false, size: meta.content ? Buffer.byteLength(meta.content, 'utf8') : 2, mtimeMs: meta.mtimeMs ?? 1000 };
    }
    throw enoent();
  };
  const lstat = async (p) => (aliasSet.has(normWin(p)) ? { isFile: () => false, isDirectory: () => false } : stat(p));
  const readdir = async (p) => {
    const k = normWin(p);
    if (errMap.has(k)) throw errMap.get(k);
    if (dirMap.has(k)) return dirMap.get(k);
    throw enoent();
  };
  const readFile = async (p) => {
    const k = normWin(p);
    if (errMap.has(k)) throw errMap.get(k);
    if (fileMap.has(k)) return fileMap.get(k).content ?? '';
    throw enoent();
  };
  const realpath = realpathFn ?? (async (p) => {
    const k = normWin(p);
    if (realpathErrMap.has(k)) throw realpathErrMap.get(k);
    if (realpathMap.has(k)) return realpathMap.get(k);
    if (aliasSet.has(k)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    if (fileMap.has(k) || dirMap.has(k)) return p;
    throw enoent();
  });
  return { promises: { stat, lstat, readdir, readFile, realpath } };
}

function makeRegistryExecFile(pkgRoot) {
  return (file, args, _opts, cb) => {
    const base = path.win32.basename(file).toLowerCase();
    if (base === 'reg.exe' && args[0] === 'query' && args.includes('/f')) {
      queueMicrotask(() => cb(null, 'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_1.2.3.4_x64__demo\r\n'));
    } else if (base === 'reg.exe' && args[0] === 'query' && args.includes('PackageRootFolder')) {
      queueMicrotask(() => cb(null, `    PackageRootFolder    REG_SZ    ${pkgRoot}\r\n`));
    } else if (base === 'where.exe') {
      queueMicrotask(() => cb(Object.assign(new Error('not found'), { code: 1 }), ''));
    } else {
      queueMicrotask(() => cb(null, ''));
    }
    return { kill() {} };
  };
}

test('1. Windows 优先命中 %LOCALAPPDATA%\\OpenAI\\Codex\\bin\\<hash>\\codex.exe（多子目录选最新 mtime）且不触发 reg.exe', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const oldExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash-old', 'codex.exe');
  const newExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash-new', 'codex.exe');
  const protectedExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const fsImpl = makeFakeWinFs({
    dirs: new Map([[path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['hash-old', 'hash-new', 'empty-dir', 'notes.txt']]]),
    files: new Map([[oldExe, { mtimeMs: 1_000 }], [newExe, { mtimeMs: 5_000 }], [protectedExe, { mtimeMs: 9_000 }]]),
  });
  const res = await probeWin({ USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '', SYSTEMROOT: 'C:\\Windows' }, fsImpl);
  assert.deepEqual(res, { exe: newExe, indeterminate: false, timedOut: false, error: null });
});

test('2. 兼容 CODEX_HOME 与 ~/.codex/config.toml 中顶层 CODEX_CLI_PATH，拒绝嵌套段与受保护路径', async () => {
  const userProfile = 'C:\\Users\\demo';
  const customHome = 'C:\\Users\\demo\\custom-codex-home';
  const defaultHome = path.win32.join(userProfile, '.codex');
  const emptyLocal = path.win32.join(userProfile, 'empty-local');
  const localAppData = path.win32.join(userProfile, 'AppData', 'Local');
  const targetExe = 'C:\\Users\\demo\\bin\\my #1 codex.exe';
  const nestedExe = 'C:\\Users\\demo\\bin\\nested-codex.exe';
  const protectedExe = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__demo\\app\\resources\\codex.exe';
  const desktopBinExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'abc123', 'codex.exe');
  const regExe = 'C:\\Windows\\System32\\reg.exe';

  const fsCustom = makeFakeWinFs({
    files: new Map([
      [targetExe, { mtimeMs: 1_000 }],
      [nestedExe, { mtimeMs: 1_000 }],
      [path.win32.join(customHome, 'config.toml'), { content: `\uFEFF# comment\nCODEX_CLI_PATH = '${targetExe}' # desktop binary\n` }],
      [path.win32.join(defaultHome, 'config.toml'), { content: `CODEX_CLI_PATH = '${nestedExe}'\n` }],
    ]),
  });
  assert.equal((await probeWin({ USERPROFILE: userProfile, CODEX_HOME: customHome, LOCALAPPDATA: emptyLocal, PATH: '' }, fsCustom)).exe, targetExe);

  const fsDefault = makeFakeWinFs({
    files: new Map([
      [targetExe, { mtimeMs: 1_000 }],
      [path.win32.join(defaultHome, 'config.toml'), { content: `codex_cli_path = "${targetExe.replace(/\\/g, '\\\\')}"\n` }],
    ]),
  });
  assert.equal((await probeWin({ USERPROFILE: userProfile, LOCALAPPDATA: emptyLocal, PATH: '' }, fsDefault)).exe, targetExe);

  const fsNested = makeFakeWinFs({
    files: new Map([
      [nestedExe, { mtimeMs: 1_000 }],
      [protectedExe, { mtimeMs: 1_000 }],
      [regExe, { mtimeMs: 1_000 }],
      [path.win32.join(customHome, 'config.toml'), { content: `[mcp_servers.x.env]\nCODEX_CLI_PATH = '${nestedExe}'\n` }],
    ]),
  });
  assert.equal((await probeWin({ USERPROFILE: userProfile, CODEX_HOME: customHome, LOCALAPPDATA: emptyLocal, PATH: '', SYSTEMROOT: 'C:\\Windows' }, fsNested, makeRegistryExecFile('C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__demo'))).exe, null);

  const fsFallback = makeFakeWinFs({
    dirs: new Map([[path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['abc123']]]),
    files: new Map([
      [protectedExe, { mtimeMs: 9_000 }],
      [desktopBinExe, { mtimeMs: 5_000 }],
      [path.win32.join(customHome, 'config.toml'), { content: `CODEX_CLI_PATH = '${protectedExe}'\n` }],
    ]),
  });
  assert.equal((await probeWin({ USERPROFILE: userProfile, CODEX_HOME: customHome, LOCALAPPDATA: localAppData, PATH: '' }, fsFallback)).exe, desktopBinExe);
});

test('3. 明确区分受保护 MSIX WindowsApps 包目录与用户 App Execution Alias', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const aliasExe = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');
  const protectedC = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const protectedX86 = 'C:\\Program Files (x86)\\WindowsApps\\OpenAI.Codex_1.2.3.4_x86__demo\\app\\resources\\codex.exe';
  const protectedD = 'D:\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const regExe = 'C:\\Windows\\System32\\reg.exe';
  const whereExe = 'C:\\Windows\\System32\\where.exe';

  const fsWithAlias = makeFakeWinFs({ aliasFiles: new Set([aliasExe]), files: new Map([[protectedC, { mtimeMs: 9_000 }]]) });
  assert.equal((await probeWin({ USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '', SYSTEMROOT: 'C:\\Windows' }, fsWithAlias)).exe, aliasExe);

  for (const pkgPath of [protectedC, protectedX86, protectedD]) {
    const pkgRoot = path.win32.dirname(path.win32.dirname(path.win32.dirname(pkgPath)));
    const fsOnlyProtected = makeFakeWinFs({ files: new Map([[pkgPath, { mtimeMs: 1_000 }], [regExe, { mtimeMs: 1_000 }], [whereExe, { mtimeMs: 1_000 }]]) });
    const env = { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: path.win32.dirname(pkgPath), SYSTEMROOT: 'C:\\Windows' };
    const execWhere = (file, args, opts, cb) => {
      if (path.win32.basename(file).toLowerCase() === 'where.exe') {
        queueMicrotask(() => cb(null, `${pkgPath}\r\n`));
        return { kill() {} };
      }
      return makeRegistryExecFile(pkgRoot)(file, args, opts, cb);
    };
    assert.deepEqual(await probeWin(env, fsOnlyProtected, execWhere), { exe: null, indeterminate: false, timedOut: false, error: null });
    assert.equal(await findCodexExe({ env, platform: 'win32', fsImpl: fsOnlyProtected, execFile: makeRegistryExecFile(pkgRoot) }), null);
    await assert.rejects(
      () => resolveCodexExe({ env, platform: 'win32', fsImpl: fsOnlyProtected, execFile: makeRegistryExecFile(pkgRoot) }),
      (err) => err?.code === 'CODEX_UNAVAILABLE',
    );
  }

  const fsWhereFallback = makeFakeWinFs({ aliasFiles: new Set([aliasExe]), files: new Map([[protectedC, { mtimeMs: 1_000 }], [whereExe, { mtimeMs: 1_000 }]]) });
  const whereRes = await probeWin({ USERPROFILE: '', LOCALAPPDATA: '', PATH: '', SYSTEMROOT: 'C:\\Windows' }, fsWhereFallback, (file, _args, _opts, cb) => {
    queueMicrotask(() => cb(null, path.win32.basename(file).toLowerCase() === 'where.exe' ? `${protectedC}\r\n${aliasExe}\r\n` : ''));
    return { kill() {} };
  });
  assert.equal(whereRes.exe, aliasExe);
});

test('4. CODEX_EXE 最高优先级、跳过受保护 MSIX 路径、总超时预算与非受保护 reg.exe 回退', async () => {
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
    files: new Map([[overrideExe, { mtimeMs: 1_000 }], [protectedExe, { mtimeMs: 9_000 }], [desktopExe, { mtimeMs: 5_000 }], [customPkgExe, { mtimeMs: 1_000 }], [regExe, { mtimeMs: 1_000 }]]),
  });
  const baseEnv = { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' };
  assert.equal((await probeWin({ ...baseEnv, CODEX_EXE: overrideExe }, fsImpl)).exe, overrideExe);
  assert.equal((await probeWin({ ...baseEnv, CODEX_EXE: aliasExe }, fsImpl)).exe, aliasExe);
  assert.deepEqual(await probeWin({ ...baseEnv, CODEX_EXE: protectedExe }, fsImpl), { exe: desktopExe, indeterminate: false, timedOut: false, error: null });

  const fsOnlyProtected = makeFakeWinFs({ files: new Map([[protectedExe, { mtimeMs: 9_000 }], [regExe, { mtimeMs: 1_000 }]]) });
  assert.deepEqual(
    await probeWin({ ...baseEnv, CODEX_EXE: protectedExe, SYSTEMROOT: 'C:\\Windows' }, fsOnlyProtected, makeRegistryExecFile('C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo')),
    { exe: null, indeterminate: false, timedOut: false, error: null },
  );

  const fsOnlyReg = makeFakeWinFs({ files: new Map([[customPkgExe, { mtimeMs: 1_000 }], [regExe, { mtimeMs: 1_000 }]]) });
  assert.equal((await probeWin({ ...baseEnv, SYSTEMROOT: 'C:\\Windows' }, fsOnlyReg, makeRegistryExecFile(customPkgRoot))).exe, customPkgExe);

  let now = 0;
  const timeoutRes = await probeWin(baseEnv, { promises: { stat: () => new Promise(() => {}), readdir: () => new Promise(() => {}) } }, noopExecFile, { totalTimeoutMs: 40, clock: () => now });
  assert.deepEqual(timeoutRes, { exe: null, indeterminate: true, timedOut: true, error: 'ETIMEDOUT' });
  now = 100;
});

test('5. 8.3 短路径、符号链接/Junction 与 \\\\?\\ 扩展前缀无法绕过 MSIX 过滤，保留合法短名与超时预算', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const aliasExe = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');
  const shortProgFilesExe = 'C:\\PROGRA~1\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const shortWinAppsExe = 'C:\\Program Files\\WINDOW~1\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const linkedExe = 'C:\\Tools\\codex-junction\\codex.exe';
  const canonicalProtected = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const desktopExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash1', 'codex.exe');
  const shortDesktopExe = 'C:\\Users\\RUNNER~1\\AppData\\Local\\OpenAI\\Codex\\bin\\hash1\\codex.exe';
  const regExe = 'C:\\Windows\\System32\\reg.exe';

  const fsImpl = makeFakeWinFs({
    dirs: new Map([[path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['hash1']], ['C:\\Users\\RUNNER~1\\AppData\\Local\\OpenAI\\Codex\\bin', ['hash1']]]),
    aliasFiles: new Set([aliasExe]),
    files: new Map([[shortProgFilesExe, { mtimeMs: 9_000 }], [shortWinAppsExe, { mtimeMs: 9_000 }], [linkedExe, { mtimeMs: 9_000 }], [desktopExe, { mtimeMs: 5_000 }], [shortDesktopExe, { mtimeMs: 5_000 }], [regExe, { mtimeMs: 1_000 }]]),
    realpaths: new Map([[shortProgFilesExe, canonicalProtected], [shortWinAppsExe, canonicalProtected], [linkedExe, `\\\\?\\${canonicalProtected}`], [shortDesktopExe, 'C:\\Users\\runneradmin\\AppData\\Local\\OpenAI\\Codex\\bin\\hash1\\codex.exe']]),
  });

  for (const bypassPath of [shortProgFilesExe, shortWinAppsExe, linkedExe]) {
    assert.deepEqual(await probeWin({ CODEX_EXE: bypassPath, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' }, fsImpl), { exe: desktopExe, indeterminate: false, timedOut: false, error: null });
  }

  const fsOnlyShortProtected = makeFakeWinFs({ files: new Map([[shortProgFilesExe, { mtimeMs: 9_000 }], [regExe, { mtimeMs: 1_000 }]]), realpaths: new Map([[shortProgFilesExe, canonicalProtected]]) });
  assert.deepEqual(
    await probeWin({ CODEX_EXE: shortProgFilesExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: path.win32.dirname(shortProgFilesExe), SYSTEMROOT: 'C:\\Windows' }, fsOnlyShortProtected, makeRegistryExecFile('C:\\PROGRA~1\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo')),
    { exe: null, indeterminate: false, timedOut: false, error: null },
  );

  const fsAliasOnly = makeFakeWinFs({ aliasFiles: new Set([aliasExe]), files: new Map([[shortProgFilesExe, { mtimeMs: 9_000 }]]), realpaths: new Map([[shortProgFilesExe, canonicalProtected]]) });
  assert.equal((await probeWin({ CODEX_EXE: shortProgFilesExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' }, fsAliasOnly)).exe, aliasExe);
  assert.equal((await probeWin({ USERPROFILE: 'C:\\Users\\RUNNER~1', LOCALAPPDATA: 'C:\\Users\\RUNNER~1\\AppData\\Local', PATH: '' }, fsImpl)).exe, shortDesktopExe);

  const fsSandboxEperm = makeFakeWinFs({
    dirs: new Map([[path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['hash1']]]),
    files: new Map([[desktopExe, { mtimeMs: 5_000 }]]),
    realpathErrors: new Map([[desktopExe, Object.assign(new Error('EPERM'), { code: 'EPERM' })]]),
  });
  assert.equal((await probeWin({ USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' }, fsSandboxEperm)).exe, desktopExe);

  const fsSlowRealpath = makeFakeWinFs({ files: new Map([[linkedExe, { mtimeMs: 1_000 }]]), realpathFn: () => new Promise(() => {}) });
  assert.deepEqual(await probeWin({ CODEX_EXE: linkedExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' }, fsSlowRealpath, noopExecFile, { totalTimeoutMs: 40 }), { exe: null, indeterminate: true, timedOut: true, error: 'ETIMEDOUT' });
});

test('6. config.toml 解析正确跨越 TOML 多行字符串、转义引号、含三引号单行串、带引号键与多行数组', async () => {
  const userProfile = 'C:\\Users\\demo';
  const codexHome = 'C:\\Users\\demo\\.codex';
  const oldExe = 'C:/Tools/old-codex.exe';
  const currentExe = 'C:/Tools/current-codex.exe';

  const cases = [
    ['基础多行字符串内含诱饵 CODEX_CLI_PATH', `developer_instructions = """\nCODEX_CLI_PATH = '${oldExe}'\n"""\nCODEX_CLI_PATH = '${currentExe}'`],
    ['基础多行字符串内含 [example] 与转义三引号', `developer_instructions = """\n[example]\nnot closing \\"\\"\\"\nCODEX_CLI_PATH = '${oldExe}'\nstill inside \\\\"""\nCODEX_CLI_PATH = '${currentExe}'`],
    ['字面量多行字符串内含 [section] 与反斜杠', `notes = '''\n[section]\nCODEX_CLI_PATH = '${oldExe}'\nclose after backslash \\\\'''\nCODEX_CLI_PATH = '${currentExe}'`],
    ['单行字符串与注释内包含三引号不误开多行状态', `# comment with """\nsingle_q = 'use """ to quote'\ndouble_q = "use ''' to quote"\none_line = """hello""" # trailing\nCODEX_CLI_PATH = '${currentExe}'`],
    ['带引号键含等号且值为多行字符串', `"a=b" = """\nCODEX_CLI_PATH = '${oldExe}'\n"""\nCODEX_CLI_PATH = '${currentExe}'`],
    ['多行数组内含 [table] 与诱饵赋值', `tags = [\n  "[table]",\n  "CODEX_CLI_PATH = '${oldExe}'",\n]\nCODEX_CLI_PATH = '${currentExe}'`],
    ['多行数组含行内 # 注释与嵌套子数组不丢失深度', `tags = [ # group\n  ["a"],\n  "[table]", # nested comment\n  "CODEX_CLI_PATH = '${oldExe}'",\n]\nCODEX_CLI_PATH = '${currentExe}'`],
    ['顶层双引号带大小写键名', `"Codex_Cli_Path" = '${currentExe}'\n`],
    ['顶层单引号小写键名且跳过点号键', `"CODEX_CLI_PATH".sub = '${oldExe}'\n'codex_cli_path' = '${currentExe}'`],
    ['多行 inline table 内含诱饵与嵌套花括号/[table] 且文字列含 }', `env = { # inline table\n  mark = "} not closing {",\n  nested = { a = "[table]" },\n  CODEX_CLI_PATH = '${oldExe}',\n}\nCODEX_CLI_PATH = '${currentExe}'`],
    ['双引号键保持转义限制（\\t 不解码为制表符）与值允许 \\t/\\u 转义', `"CODEX\\tCLI" = '${oldExe}'\n"CODEX_\\u0043LI_PATH" = "${currentExe}"`],
  ];
  for (const [name, toml] of cases) {
    const fsImpl = makeFakeWinFs({ files: new Map([[oldExe, { mtimeMs: 1_000 }], [currentExe, { mtimeMs: 1_000 }], [path.win32.join(codexHome, 'config.toml'), { content: toml }]]) });
    assert.equal((await probeWin({ USERPROFILE: userProfile, LOCALAPPDATA: 'C:\\Users\\demo\\empty-local', PATH: '' }, fsImpl)).exe, currentExe, name);
  }
  assert.equal(parseCodexCliPathFromConfigToml(`env = {\n  CODEX_CLI_PATH = '${oldExe}'`), null, '未闭合 inline table 应安全返回 null');
  assert.equal(parseCodexCliPathFromConfigToml('CODEX_CLI_PATH = "C:/Tools/a\\tb.exe"'), 'C:/Tools/a\tb.exe');
  assert.equal(parseCodexCliPathFromConfigToml('CODEX_CLI_PATH = "C:/Tools/a\\nb.exe"'), null);
  assert.equal(parseCodexCliPathFromConfigToml('"codex_cli_path\\t" = "C:/Tools/a.exe"'), null);
});

test('7. Scoop 与 WinGet 候选优先级高于 Microsoft\\WindowsApps App Execution Alias', async () => {
  const userProfile = 'C:\\Users\\demo';
  const localAppData = path.win32.join(userProfile, 'AppData', 'Local');
  const scoopShim = path.win32.join(userProfile, 'scoop', 'shims', 'codex.cmd');
  const wingetLink = path.win32.join(localAppData, 'Microsoft', 'WinGet', 'Links', 'codex.exe');
  const aliasExe = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');
  const env = { USERPROFILE: userProfile, LOCALAPPDATA: localAppData, PATH: '' };
  assert.equal((await probeWin(env, makeFakeWinFs({ aliasFiles: new Set([aliasExe]), files: new Map([[scoopShim, { mtimeMs: 1_000 }]]) }))).exe, scoopShim);
  assert.equal((await probeWin(env, makeFakeWinFs({ aliasFiles: new Set([aliasExe]), files: new Map([[wingetLink, { mtimeMs: 1_000 }]]) }))).exe, wingetLink);
});

test('8. Node 22 原生 realpath 全报 EACCES 时回落普通异步 fs.realpath 拦截受保护 Junction 并保留合法别名', async () => {
  const localAppData = 'C:\\Users\\demo\\AppData\\Local';
  const junctionExe = 'C:\\Tools\\codex-junction\\codex.exe';
  const canonicalProtected = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.3.4_x64__demo\\app\\resources\\codex.exe';
  const aliasExe = path.win32.join(localAppData, 'Microsoft', 'WindowsApps', 'codex.exe');
  const desktopExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash1', 'codex.exe');
  const [aliasKey, junctionKey, desktopKey, binDirKey] = [aliasExe, junctionExe, desktopExe, path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin')].map(normWin);

  const makeNode22Fs = (includeDesktop) => {
    const stat = async (p) => {
      const k = normWin(p);
      if (k === aliasKey) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      if (k === junctionKey || (includeDesktop && k === desktopKey)) return { isFile: () => true, isDirectory: () => false, size: 2, mtimeMs: 5_000 };
      throw enoent();
    };
    const resolveCb = (p, cb) => {
      const k = normWin(p);
      if (k === aliasKey) return queueMicrotask(() => cb(Object.assign(new Error('EACCES'), { code: 'EACCES' })));
      queueMicrotask(() => cb(null, k === junctionKey ? canonicalProtected : p));
    };
    return {
      realpathSync: Object.assign(
        (p) => {
          const k = normWin(p);
          if (k === aliasKey) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
          return k === junctionKey ? canonicalProtected : p;
        },
        { native() { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } },
      ),
      realpath: Object.assign(resolveCb, { native: (_p, cb) => queueMicrotask(() => cb(Object.assign(new Error('EACCES'), { code: 'EACCES' }))) }),
      promises: {
        stat,
        lstat: async (p) => (normWin(p) === aliasKey ? { isFile: () => false, isDirectory: () => false } : stat(p)),
        readdir: async (p) => (includeDesktop && normWin(p) === binDirKey ? ['hash1'] : Promise.reject(enoent())),
        readFile: async () => { throw enoent(); },
        realpath: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); },
      },
    };
  };

  const env = { CODEX_EXE: junctionExe, USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: localAppData, PATH: '' };
  assert.deepEqual(await probeWin(env, makeNode22Fs(true)), { exe: desktopExe, indeterminate: false, timedOut: false, error: null });
  assert.deepEqual(await probeWin(env, makeNode22Fs(false)), { exe: aliasExe, indeterminate: false, timedOut: false, error: null });
});

test('9. Codex 探测不确定态（EACCES）、确定未安装、AbortSignal 全链路中止（含 reg.exe/where.exe 子进程终止）', async () => {
  const whereExe = 'C:\\Windows\\System32\\where.exe';
  const regExe = 'C:\\Windows\\System32\\reg.exe';
  const baseEnv = { USERPROFILE: 'C:\\Users\\demo', LOCALAPPDATA: 'C:\\Users\\demo\\empty-local', PATH: '', SYSTEMROOT: 'C:\\Windows' };
  const fsWhereOnly = makeFakeWinFs({ files: new Map([[whereExe, { mtimeMs: 1_000 }]]) });
  const fsRegAndWhere = makeFakeWinFs({ files: new Map([[regExe, { mtimeMs: 1_000 }], [whereExe, { mtimeMs: 1_000 }]]) });

  // where.exe 返回非数字系统错误 EACCES：必须诚实落 indeterminate=true 且保留错误码
  const eaccesRes = await probeWin(baseEnv, fsWhereOnly, (_file, _args, _opts, cb) => {
    queueMicrotask(() => cb(Object.assign(new Error('permission denied'), { code: 'EACCES' }), ''));
    return { kill() {} };
  });
  assert.deepEqual(eaccesRes, { exe: null, indeterminate: true, timedOut: false, error: 'EACCES' });

  // reg.exe 报 EACCES 且 where.exe 确定未找到（退出码 1）：仍应保留 reg.exe 的不确定态错误码
  const regEaccesRes = await probeWin(baseEnv, fsRegAndWhere, (file, _args, _opts, cb) => {
    const base = path.win32.basename(file).toLowerCase();
    queueMicrotask(() => {
      if (base === 'reg.exe') cb(Object.assign(new Error('reg denied'), { code: 'EACCES' }), '');
      else cb(Object.assign(new Error('not found'), { code: 1 }), '');
    });
    return { kill() {} };
  });
  assert.deepEqual(regEaccesRes, { exe: null, indeterminate: true, timedOut: false, error: 'EACCES' });

  // where.exe 返回数字退出码 1（确定未安装）：indeterminate=false, timedOut=false, error=null
  const notInstalled = await probeWin(baseEnv, fsWhereOnly, (_file, _args, _opts, cb) => {
    queueMicrotask(() => cb(Object.assign(new Error('not found'), { code: 1 }), ''));
    return { kill() {} };
  });
  assert.deepEqual(notInstalled, { exe: null, indeterminate: false, timedOut: false, error: null });

  // 预中止 signal：直接短路返 ABORTED，不派生子进程
  const preAc = new AbortController();
  preAc.abort();
  const preAborted = await probeWin(baseEnv, fsRegAndWhere, noopExecFile, { signal: preAc.signal });
  assert.deepEqual(preAborted, { exe: null, indeterminate: true, timedOut: false, error: 'ABORTED' });

  // 在途 config.toml / Desktop bin / 候选 realpath 中止：均返 ABORTED（非 ETIMEDOUT）
  const fsHangConfig = { promises: { stat: () => new Promise(() => {}), readFile: () => new Promise(() => {}), readdir: () => new Promise(() => {}) } };
  const cfgAc = new AbortController();
  const cfgTask = probeWin(baseEnv, fsHangConfig, noopExecFile, { signal: cfgAc.signal, totalTimeoutMs: 5_000 });
  queueMicrotask(() => cfgAc.abort());
  assert.deepEqual(await cfgTask, { exe: null, indeterminate: true, timedOut: false, error: 'ABORTED' });

  const slowRealpathFs = makeFakeWinFs({
    files: new Map([['C:\\Tools\\slow-codex.exe', { mtimeMs: 1_000 }]]),
    realpathFn: () => new Promise(() => {}),
  });
  const realAc = new AbortController();
  const realTask = probeWin({ ...baseEnv, CODEX_EXE: 'C:\\Tools\\slow-codex.exe' }, slowRealpathFs, noopExecFile, { signal: realAc.signal, totalTimeoutMs: 5_000 });
  queueMicrotask(() => realAc.abort());
  assert.deepEqual(await realTask, { exe: null, indeterminate: true, timedOut: false, error: 'ABORTED' });

  // 在途 reg.exe 中止：kill 被调用且返回 ABORTED（不续跑 where.exe）
  let regKills = 0;
  let whereCalled = false;
  const regAc = new AbortController();
  const regTask = probeWin(baseEnv, fsRegAndWhere, (file) => {
    const base = path.win32.basename(file).toLowerCase();
    if (base === 'where.exe') whereCalled = true;
    queueMicrotask(() => regAc.abort());
    return { kill() { regKills += 1; return true; } };
  }, { signal: regAc.signal, totalTimeoutMs: 5_000 });
  assert.deepEqual(await regTask, { exe: null, indeterminate: true, timedOut: false, error: 'ABORTED' });
  assert.equal(regKills, 1);
  assert.equal(whereCalled, false);

  // 在途 where.exe 中止：kill 被调用且返回 ABORTED
  let whereKills = 0;
  const whereAc = new AbortController();
  const whereTask = probeWin(baseEnv, fsWhereOnly, () => {
    queueMicrotask(() => whereAc.abort());
    return { kill() { whereKills += 1; return true; } };
  }, { signal: whereAc.signal, totalTimeoutMs: 5_000 });
  assert.deepEqual(await whereTask, { exe: null, indeterminate: true, timedOut: false, error: 'ABORTED' });
  assert.equal(whereKills, 1);

  // runBoundedExecFileAsync：execFileFn 返回前同步触发 abort() 仍会终止 child
  let syncAbortKills = 0;
  const syncAc = new AbortController();
  const syncAbortRes = await runBoundedExecFileAsync('fake.exe', [], {
    cwd: 'C:\\Windows',
    signal: syncAc.signal,
    execFileFn: () => {
      syncAc.abort();
      return { kill() { syncAbortKills += 1; return true; } };
    },
  });
  assert.equal(syncAbortRes.aborted, true);
  assert.equal(syncAbortRes.timedOut, false);
  assert.equal(syncAbortRes.errorCode, 'ABORTED');
  assert.equal(syncAbortKills, 1);
});

test('10. PATH 优先于静态安装位/包管理器/扩展目录、Desktop bin\\<hash> 仍优先于 PATH，且 PATH 与 where.exe 均跳过 .js/.vbs/无扩展名脚本', async () => {
  const userProfile = 'C:\\Users\\demo';
  const localAppData = path.win32.join(userProfile, 'AppData', 'Local');
  const desktopExe = path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin', 'hash-new', 'codex.exe');
  const staticExe = path.win32.join(localAppData, 'Programs', 'Codex', 'Codex.exe');
  const scoopShim = path.win32.join(userProfile, 'scoop', 'shims', 'codex.cmd');
  const extDir = path.win32.join(userProfile, '.vscode', 'extensions');
  const extExe = path.win32.join(extDir, 'openai.chatgpt-1.0.0', 'bin', 'windows-x86_64', 'codex.exe');
  const pathDir = 'C:\\CustomCodexBin';
  const pathCmd = path.win32.join(pathDir, 'codex.cmd');
  const pathJs = path.win32.join(pathDir, 'codex.js');
  const pathVbs = path.win32.join(pathDir, 'codex.vbs');
  const pathNoExt = path.win32.join(pathDir, 'codex');
  const whereExe = 'C:\\Windows\\System32\\where.exe';

  // 1) 无 Desktop bin 时，PATH 优先于静态安装位、Scoop 与 VSCode 扩展目录，且跳过 PATH 中的 .js/.vbs
  const fsPathWins = makeFakeWinFs({
    dirs: new Map([[extDir, ['openai.chatgpt-1.0.0']]]),
    files: new Map([
      [staticExe, { mtimeMs: 1_000 }],
      [scoopShim, { mtimeMs: 1_000 }],
      [extExe, { mtimeMs: 1_000 }],
      [pathJs, { mtimeMs: 2_000 }],
      [pathVbs, { mtimeMs: 2_000 }],
      [pathCmd, { mtimeMs: 2_000 }],
    ]),
  });
  const envBase = {
    USERPROFILE: userProfile,
    LOCALAPPDATA: localAppData,
    PATH: pathDir,
    PATHEXT: '.JS;.VBS;.CMD;.EXE',
    SYSTEMROOT: 'C:\\Windows',
  };
  assert.deepEqual(
    await probeWin(envBase, fsPathWins),
    { exe: pathCmd, indeterminate: false, timedOut: false, error: null },
  );

  // 2) Desktop bin\<hash> 仍优先于 PATH
  const fsDesktopWins = makeFakeWinFs({
    dirs: new Map([
      [path.win32.join(localAppData, 'OpenAI', 'Codex', 'bin'), ['hash-new']],
      [extDir, ['openai.chatgpt-1.0.0']],
    ]),
    files: new Map([
      [desktopExe, { mtimeMs: 5_000 }],
      [staticExe, { mtimeMs: 1_000 }],
      [extExe, { mtimeMs: 1_000 }],
      [pathCmd, { mtimeMs: 2_000 }],
    ]),
  });
  assert.deepEqual(
    await probeWin(envBase, fsDesktopWins),
    { exe: desktopExe, indeterminate: false, timedOut: false, error: null },
  );

  // 3) PATH 仅含 .js/.vbs（即使 PATHEXT 仅列 .JS;.VBS）时跳过脚本并回落静态安装位
  const fsPathScriptsOnly = makeFakeWinFs({
    files: new Map([
      [pathJs, { mtimeMs: 2_000 }],
      [pathVbs, { mtimeMs: 2_000 }],
      [staticExe, { mtimeMs: 1_000 }],
    ]),
  });
  assert.deepEqual(
    await probeWin({ ...envBase, PATHEXT: '.JS;.VBS' }, fsPathScriptsOnly),
    { exe: staticExe, indeterminate: false, timedOut: false, error: null },
  );

  // 4) where.exe 跳过 codex.js / codex.vbs / 无扩展名 codex，仅放行受支持扩展名；仅有脚本时返回 null
  const fsWhere = makeFakeWinFs({
    files: new Map([
      [whereExe, { mtimeMs: 1_000 }],
      [pathJs, { mtimeMs: 1_000 }],
      [pathVbs, { mtimeMs: 1_000 }],
      [pathNoExt, { mtimeMs: 1_000 }],
      [pathCmd, { mtimeMs: 1_000 }],
    ]),
  });
  const emptyWhereEnv = { USERPROFILE: '', LOCALAPPDATA: '', PATH: '', SYSTEMROOT: 'C:\\Windows' };
  assert.deepEqual(
    await probeWin(emptyWhereEnv, fsWhere, (_f, _a, _o, cb) => {
      queueMicrotask(() => cb(null, `${pathJs}\r\n${pathVbs}\r\n${pathNoExt}\r\n${pathCmd}\r\n`));
      return { kill() {} };
    }),
    { exe: pathCmd, indeterminate: false, timedOut: false, error: null },
  );
  assert.deepEqual(
    await probeWin(emptyWhereEnv, fsWhere, (_f, _a, _o, cb) => {
      queueMicrotask(() => cb(null, `${pathJs}\r\n${pathVbs}\r\n${pathNoExt}\r\n`));
      return { kill() {} };
    }),
    { exe: null, indeterminate: false, timedOut: false, error: null },
  );

  // 5) PATH 候选自身底层 stat / realpath 返回 ETIMEDOUT（仍在总预算内）时诚实返回超时，严禁静默降级静态安装位
  const slowPathDir = 'C:\\SlowNetCodexPath';
  const slowPathLower = normWin(slowPathDir);
  const staticKey = normWin(staticExe);
  const fsPathStatEtimedout = {
    promises: {
      stat: async (p) => {
        const k = normWin(p);
        if (k.startsWith(slowPathLower)) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        }
        if (k === staticKey) return { isFile: () => true, isDirectory: () => false, size: 2, mtimeMs: 1_000 };
        throw enoent();
      },
      lstat: async (p) => fsPathStatEtimedout.promises.stat(p),
      readdir: async () => { throw enoent(); },
      readFile: async () => { throw enoent(); },
      realpath: async (p) => p,
    },
  };
  assert.deepEqual(
    await probeWin({ ...envBase, PATH: slowPathDir }, fsPathStatEtimedout, noopExecFile, { totalTimeoutMs: 1_000 }),
    { exe: null, indeterminate: true, timedOut: true, error: 'ETIMEDOUT' },
  );

  const slowPathExe = path.win32.join(slowPathDir, 'codex.exe');
  const fsPathRealpathEtimedout = makeFakeWinFs({
    files: new Map([[slowPathExe, { mtimeMs: 1_000 }], [staticExe, { mtimeMs: 1_000 }]]),
    realpathErrors: new Map([[slowPathExe, Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })]]),
  });
  assert.deepEqual(
    await probeWin({ ...envBase, PATH: slowPathDir }, fsPathRealpathEtimedout, noopExecFile, { totalTimeoutMs: 1_000 }),
    { exe: null, indeterminate: true, timedOut: true, error: 'ETIMEDOUT' },
  );

  // 6) .vscode\extensions 的 readdir 抛出 ETIMEDOUT 时，高优先级 PATH 中的有效 codex.exe 仍能先校验命中，不被扩展目录阻断
  const standaloneDir = 'D:\\Standalone';
  const standaloneExe = path.win32.join(standaloneDir, 'codex.exe');
  let extReaddirCalls = 0;
  const fsExtTimeout = makeFakeWinFs({
    files: new Map([[standaloneExe, { mtimeMs: 2_000 }]]),
    readErrors: new Map([[extDir, Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })]]),
  });
  const origReaddir = fsExtTimeout.promises.readdir;
  fsExtTimeout.promises.readdir = async (p) => {
    if (normWin(p) === normWin(extDir)) extReaddirCalls += 1;
    return origReaddir(p);
  };
  assert.deepEqual(
    await probeWin({ ...envBase, PATH: standaloneDir }, fsExtTimeout, noopExecFile, { totalTimeoutMs: 1_000 }),
    { exe: standaloneExe, indeterminate: false, timedOut: false, error: null },
  );
  assert.equal(extReaddirCalls, 0, '高优先级 PATH 命中后不应再扫描扩展目录');
});
