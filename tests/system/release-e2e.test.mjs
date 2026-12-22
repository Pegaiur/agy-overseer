// tests/system/release-e2e.test.mjs — 发行 ZIP 与开发静态包系统端到端验收（单次 before() 共享 assembleRelease）：
// 严格 11 文件单层白名单、负向验包矩阵、入口防递归/平台/no-sqlite 守卫，以及两条脱仓中文空格路径冷启闭环。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import {
  assertNoStaticSqliteImport,
  assertOnlyNodeBuiltinImports,
  buildAll,
  buildBoard,
} from '../../scripts/build.mjs';
import {
  ALLOWED_RELEASE_PLUGIN_MANIFEST_KEYS,
  RELEASE_METADATA,
  STATIC_BUNDLE_FILES,
  assembleRelease,
  buildForbiddenPathPatterns,
  verifyReleaseArchive,
} from '../../scripts/release.mjs';
import { installPlugin } from '../../scripts/lib/plugin-install.mjs';
import { BOARD_URI, IPC_MAJOR, OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import { runDoctor } from '../../src/ctl/doctor.mjs';
import {
  copyDirRecursive,
  listFilesRecursive,
  packZipFromDir,
  writeZipWithSums,
} from '../support/builders.mjs';
import {
  REPO_ROOT,
  buildCleanEnv,
  removeDirWithRetry,
  stripSqliteExperimentalWarning,
  withTempDir,
} from '../support/env.mjs';
import {
  assertBoardHtmlSafe,
  buildPsExtractEnv,
  createIsolatedHome,
  extractZipArchive,
  runMcpSession,
} from '../support/harness/distribution.mjs';

let sharedTmp = null;
let sharedRelease = null;
let sharedInspectDir = null;
let sharedExtractRoot = null;
let sharedZipBytes = null;
let sharedPluginManifest = null;

before(async () => {
  sharedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-release-e2e-'));
  const outDir = path.join(sharedTmp, 'release-out');
  sharedRelease = await assembleRelease({ repoRoot: REPO_ROOT, outDir });
  sharedInspectDir = path.join(sharedTmp, 'inspect');
  extractZipArchive(sharedRelease.zipPath, sharedInspectDir);
  sharedExtractRoot = path.join(sharedInspectDir, 'agy-overseer');
  sharedZipBytes = fs.readFileSync(sharedRelease.zipPath);
  sharedPluginManifest = JSON.parse(fs.readFileSync(path.join(sharedExtractRoot, 'plugin.json'), 'utf8'));
});

after(async () => {
  await removeDirWithRetry(sharedTmp);
});

async function assertDetachedBundleE2E({ pluginRoot, fakeHome, fakeData, cwd, env, expectSidecarL2 = false }) {
  const cold = await runMcpSession({
    runMcpPath: path.join(pluginRoot, 'runtime', 'run-mcp.mjs'),
    pluginRoot,
    pluginData: fakeData,
    cwd,
    env,
    requests: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: BOARD_URI } },
    ],
  });
  assert.equal(cold.results[1].result.serverInfo.version, OVERSEER_VERSION);
  assert.equal(cold.results[2].result.tools.length, 10);
  assert.equal(cold.results[3].result.contents[0].uri, BOARD_URI);
  assert.ok(cold.results[3].result.contents[0].text.includes('overseer-root'));
  assert.equal(stripSqliteExperimentalWarning(cold.stderrText), '');
  assert.equal(fs.existsSync(path.join(fakeData, 'sidecar-ipc.json')), false, 'tools/list 与资源读取不应拉起 Sidecar');

  const live = await runMcpSession({
    runMcpPath: path.join(pluginRoot, 'runtime', 'run-mcp.mjs'),
    pluginRoot,
    pluginData: fakeData,
    cwd,
    env,
    requests: [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'overseer_query', arguments: { view: 'projects' } } },
    ],
  });
  assert.equal(live.results[2].result.isError, undefined, `projects 调用失败：${JSON.stringify(live.results[2])}`);
  assert.equal(live.results[2].result.structuredContent.ok, true);
  assert.ok(Array.isArray(live.results[2].result.structuredContent.data.workspaces));
  assert.equal(stripSqliteExperimentalWarning(live.stderrText), '');

  const desc = JSON.parse(fs.readFileSync(path.join(fakeData, 'sidecar-ipc.json'), 'utf8'));
  assert.equal(desc.ipcMajor, IPC_MAJOR);

  const doc = await runDoctor({
    pluginRoot,
    userHome: fakeHome,
    dataDirOverride: fakeData,
    env,
    executorCheck: () => true,
  });
  assert.equal(doc.ok, true, `runDoctor 应返回 ok：${JSON.stringify(doc.checks)}`);
  const installCheck = doc.checks.find((c) => c.id === 'install_root');
  assert.equal(installCheck.status, 'ok');
  assert.equal(installCheck.mode, 'static');
  assert.deepEqual(installCheck.missingFiles, []);
  assert.deepEqual(installCheck.forbiddenResidue, []);
  assert.equal(installCheck.legacyReleaseManifestPresent, false);
  if (expectSidecarL2) {
    assert.equal(doc.checks.find((c) => c.id === 'sidecar_l2').status, 'ok');
  }
}

test('仓内 runtime 入口防递归与非 Windows 平台快速失败守卫', () => {
  for (const rel of [
    path.join('plugin', 'runtime', 'run-mcp.mjs'),
    path.join('plugin', 'runtime', 'run-sidecar.mjs'),
  ]) {
    const blocked = spawnSync(process.execPath, [path.join(REPO_ROOT, rel)], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, AGY_OVERSEER_WORKER_ROLE: 'acp' },
    });
    assert.equal(blocked.status, 1, `${rel} 遇非空 Worker 标记应退出 1`);
    assert.ok(blocked.stderr.includes('WORKER_CONTEXT'));

    for (const [override, expectedLabel] of [
      ['linux', 'platform=linux'],
      ['darwin', 'platform=darwin'],
      ['bad\nvalue!', 'platform=unknown'],
    ]) {
      const nonWin = spawnSync(process.execPath, [path.join(REPO_ROOT, rel)], {
        encoding: 'utf8',
        windowsHide: true,
        env: buildCleanEnv(os.tmpdir(), { AGY_OVERSEER_TEST_PLATFORM: override }),
      });
      assert.equal(nonWin.status, 1);
      assert.ok(nonWin.stderr.includes('PLATFORM_UNSUPPORTED'));
      assert.ok(nonWin.stderr.includes(expectedLabel));
      assert.ok(nonWin.stderr.includes('仅支持 Windows'));
      assert.ok(nonWin.stderr.includes('Only Windows (win32) is currently supported'));
    }
  }
});

test('同构纯静态单层 ZIP 产物白名单、元数据、看板安全与 sha256 校核', async (t) => {
  const tmpDir = withTempDir(t, 'ovsr-rel-meta-');
  const devBoard = await buildBoard({ repoRoot: REPO_ROOT, outHtmlPath: path.join(tmpDir, 'dev-board.html'), minify: false });

  assert.deepEqual(fs.readdirSync(path.dirname(sharedRelease.zipPath)).sort(), [
    `agy-overseer-v${OVERSEER_VERSION}-win-local.zip`,
    `agy-overseer-v${OVERSEER_VERSION}-win-local.zip.sha256`,
  ]);
  assert.equal(sharedRelease.verification.ok, true);
  assert.ok(sharedRelease.boardBytes > 0 && sharedRelease.boardBytes < 10 * 1024 * 1024);
  assert.ok(sharedRelease.boardBytes < devBoard.byteLength);
  assertBoardHtmlSafe(fs.readFileSync(devBoard.outHtmlPath, 'utf8'), 'dev-board.html');
  assert.equal(verifyReleaseArchive({ zipPath: sharedRelease.zipPath, sumsPath: sharedRelease.sumsPath }).ok, true);

  const badSumsPath = path.join(tmpDir, `${sharedRelease.archiveName}.sha256`);
  fs.writeFileSync(badSumsPath, `${'0'.repeat(64)}  ${sharedRelease.archiveName}\n`, 'utf8');
  assert.throws(() => verifyReleaseArchive({ zipPath: sharedRelease.zipPath, sumsPath: badSumsPath }), /\.sha256/);

  assert.deepEqual(fs.readdirSync(sharedInspectDir), ['agy-overseer']);
  assert.deepEqual(listFilesRecursive(sharedExtractRoot), [...STATIC_BUNDLE_FILES].sort());

  const bundledReadme = fs.readFileSync(path.join(sharedExtractRoot, 'README.md'), 'utf8');
  assert.equal(bundledReadme.includes('实机联通待装机验证'), false);
  assert.ok(bundledReadme.includes('workers-config.md') && bundledReadme.includes('driverPriority'));
  const bundledNotice = fs.readFileSync(path.join(sharedExtractRoot, 'NOTICE'), 'utf8');
  assert.equal(bundledNotice.includes('`sidecars/`'), false);
  assert.equal(bundledNotice.includes('`deploy.mjs`'), false);
  assert.ok(bundledNotice.includes('`runtime/run-mcp.mjs`') && bundledNotice.includes('`runtime/run-sidecar.mjs`'));
  for (const term of ['独立第三方开源项目', 'Google', 'Antigravity', 'Gemini', 'OpenAI', 'Codex', 'Anthropic', 'Hermes']) {
    assert.ok(bundledReadme.includes(term), `随包 README 缺少免责声明关键词：${term}`);
    assert.ok(bundledNotice.includes(term), `NOTICE 缺少免责声明关键词：${term}`);
  }
  for (const rel of ['runtime/run-mcp.mjs', 'runtime/run-sidecar.mjs']) {
    assert.ok(
      fs.readFileSync(path.join(sharedExtractRoot, ...rel.split('/')), 'utf8').startsWith('/*! AGY Overseer (MIT) - See LICENSE and NOTICE. */'),
    );
  }
  assert.ok(fs.readFileSync(path.join(sharedExtractRoot, 'skills', 'overseer', 'workers-config.md'), 'utf8').includes('driverPriority'));
  assertBoardHtmlSafe(fs.readFileSync(path.join(sharedExtractRoot, 'dist', 'board.html'), 'utf8'), 'agy-overseer/dist/board.html');

  assert.deepEqual(Object.keys(sharedPluginManifest).sort(), [...ALLOWED_RELEASE_PLUGIN_MANIFEST_KEYS].sort());
  assert.equal(sharedPluginManifest.version, OVERSEER_VERSION);
  assert.equal(sharedPluginManifest.description.startsWith(`v${OVERSEER_VERSION} `), true);
  assert.equal(Object.hasOwn(sharedPluginManifest, 'disabled'), false);
  assert.equal(sharedPluginManifest.author, RELEASE_METADATA.author);
  assert.equal(sharedPluginManifest.repository, RELEASE_METADATA.repository);
  assert.equal(sharedPluginManifest.homepage, RELEASE_METADATA.homepage);

  assert.equal(fs.readFileSync(path.join(sharedExtractRoot, 'LICENSE'), 'utf8'), fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(sharedExtractRoot, 'NOTICE'), 'utf8'), fs.readFileSync(path.join(REPO_ROOT, 'NOTICE'), 'utf8'));

  const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkgJson.version, OVERSEER_VERSION);
  assert.equal(pkgJson.private, true);
  assert.equal(pkgJson.scripts.release, 'node scripts/release.mjs');
});

test('负向验包矩阵（复用共享解包副本，各负例独立拷贝不互扰）', (t) => {
  const tmpDir = withTempDir(t, 'ovsr-rel-neg-');
  const assertMutatedFails = (label, mutate, expectedRe) => {
    const tree = path.join(tmpDir, label);
    copyDirRecursive(sharedInspectDir, tree);
    mutate(path.join(tree, 'agy-overseer'));
    const outDir = path.join(tmpDir, `${label}-out`);
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(outDir, sharedRelease.archiveName, packZipFromDir(tree))),
      expectedRe,
    );
  };

  assertMutatedFails('extra-src', (root) => {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'orphan.mjs'), 'export const x = 1;\n', 'utf8');
  }, /严禁包含 node_modules\/sidecars\/src/);

  assertMutatedFails('miss-file', (root) => {
    fs.unlinkSync(path.join(root, 'rules', 'AGENTS.md'));
  }, /缺少必需文件/);

  assertMutatedFails('locator', (root) => {
    fs.writeFileSync(path.join(root, 'runtime', 'repo-root.json'), '{}', 'utf8');
  }, /严禁包含已废弃文件/);

  assertMutatedFails('bad-import', (root) => {
    fs.appendFileSync(path.join(root, 'runtime', 'run-mcp.mjs'), '\nimport "lodash";\n', 'utf8');
  }, /非 node:\* 外部导入/);

  assertMutatedFails('bad-sqlite', (root) => {
    const file = path.join(root, 'runtime', 'run-sidecar.mjs');
    fs.writeFileSync(file, `import { DatabaseSync } from "node:sqlite";\n${fs.readFileSync(file, 'utf8')}`, 'utf8');
  }, /静态 node:sqlite 导入/);

  assertMutatedFails('disabled', (root) => {
    fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ ...sharedPluginManifest, disabled: true }), 'utf8');
  }, /严禁包含 disabled/);

  assertMutatedFails('path-leak', (root) => {
    fs.appendFileSync(path.join(root, 'NOTICE'), '\nW:\\dev\\secret.txt\n', 'utf8');
  }, /个人路径/);

  // POSIX /root 主目录边界回归（不误伤 notifications/roots/list_changed，仍拦截真实 /root 路径）
  const rootPatterns = buildForbiddenPathPatterns(['/root']);
  for (const safe of ['notifications/roots/list_changed', '/roots/list_changed', '/srv/root/file.txt', '/root-old/cache']) {
    assert.equal(rootPatterns.some((re) => re.test(safe)), false, `不应误命中：${safe}`);
  }
  for (const leak of ['/root', '/root/', '/root/.ssh/id_rsa', '"/root/.config/app.json"', 'HOME=/root', 'file:///root/.env']) {
    assert.equal(rootPatterns.some((re) => re.test(leak)), true, `应拦截真实路径泄漏：${leak}`);
  }
  const winPatterns = buildForbiddenPathPatterns(['D:\\Home\\alice']);
  assert.equal(winPatterns.some((re) => re.test('D:\\Home\\alice2\\a.txt')), false);
  assert.equal(winPatterns.some((re) => re.test('D:\\Home\\alice\\a.txt')), true);
  assert.equal(winPatterns.some((re) => re.test('file:///D:/Home/alice/a.txt')), true);

  const prevUserProfile = process.env.USERPROFILE;
  try {
    process.env.USERPROFILE = '/root';
    assert.equal(verifyReleaseArchive({ zipPath: sharedRelease.zipPath, sumsPath: sharedRelease.sumsPath }).ok, true);
    assertMutatedFails('root-leak', (root) => {
      fs.appendFileSync(path.join(root, 'NOTICE'), '\n/root/.ssh/id_rsa\n', 'utf8');
    }, /个人路径/);
  } finally {
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }

  // ZIP LFH/CD 元信息不一致、分卷磁盘号非零、破坏 ZIP 头
  const badLfh = Buffer.from(sharedZipBytes);
  badLfh.writeUInt16LE(badLfh.readUInt16LE(6) ^ 0x0001, 6);
  assert.throws(
    () => verifyReleaseArchive(writeZipWithSums(path.join(tmpDir, 'bad-lfh'), sharedRelease.archiveName, badLfh)),
    /本地文件头与中央目录元信息不一致/,
  );

  const badDisk = Buffer.from(sharedZipBytes);
  badDisk.writeUInt16LE(1, badDisk.length - 22 + 4);
  assert.throws(
    () => verifyReleaseArchive(writeZipWithSums(path.join(tmpDir, 'bad-disk'), sharedRelease.archiveName, badDisk)),
    /分卷磁盘号非零/,
  );

  const badHeader = Buffer.from(sharedZipBytes);
  badHeader.writeUInt32LE(0x12345678, 0);
  assert.throws(
    () => verifyReleaseArchive(writeZipWithSums(path.join(tmpDir, 'bad-hdr'), sharedRelease.archiveName, badHeader)),
    /本地文件头签名/,
  );
});

test('assertOnlyNodeBuiltinImports 与 assertNoStaticSqliteImport 边界校验', () => {
  assert.deepEqual(
    assertOnlyNodeBuiltinImports('import fs from "node:fs";\nconst msg = "import \\"lodash\\"";\n// import "./x.mjs"\nexport async function f(){ return import("node:path"); }'),
    ['node:fs', 'node:path'],
  );
  assert.throws(() => assertOnlyNodeBuiltinImports('import x from "lodash";'), /非 node:\* 外部导入/);
  assert.throws(() => assertOnlyNodeBuiltinImports('import "./local.mjs";'), /非 node:\* 外部导入/);
  assert.throws(() => assertOnlyNodeBuiltinImports('import(dynamicPath);'), /非字面量动态 import/);
  assert.throws(() => assertOnlyNodeBuiltinImports('export const f = () => import(\n  foo(\n    1\n  )\n);'), /非字面量动态 import/);
  assert.throws(() => assertOnlyNodeBuiltinImports('export const f = (x) => import(`node:\n${x}`);'), /非字面量动态 import/);
  assert.doesNotThrow(() => assertNoStaticSqliteImport('const x = process.getBuiltinModule("node:sqlite");\nconst s = "from \\"node:sqlite\\"";'));
  assert.doesNotThrow(() => assertNoStaticSqliteImport('export async function f(){ return import("node:sqlite"); }'));
  assert.throws(() => assertNoStaticSqliteImport('import { DatabaseSync } from "node:sqlite";'), /静态 node:sqlite 导入/);
  assert.throws(() => assertNoStaticSqliteImport("export { DatabaseSync } from 'node:sqlite';"), /静态 node:sqlite 导入/);
  assert.throws(() => assertNoStaticSqliteImport('async function f(){ return import("node:fs"); }\nconst s = require("node:sqlite");'), /静态 node:sqlite 导入/);
});

test('打包入口在 --no-experimental-sqlite 与非 Windows 下快速诚实失败', (t) => {
  const baseEnv = buildCleanEnv(withTempDir(t, 'ovsr-nosql-home-'));
  const runSidecarPath = path.join(sharedExtractRoot, 'runtime', 'run-sidecar.mjs');

  const workerRes = spawnSync(process.execPath, ['--no-experimental-sqlite', runSidecarPath], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...baseEnv, AGY_OVERSEER_WORKER_ROLE: 'acp' },
  });
  assert.equal(workerRes.status, 1);
  assert.ok(workerRes.stderr.includes('WORKER_CONTEXT'));
  assert.equal(workerRes.stderr.includes('ERR_UNKNOWN_BUILTIN_MODULE'), false);

  const noRoleRes = spawnSync(process.execPath, ['--no-experimental-sqlite', runSidecarPath], {
    encoding: 'utf8',
    windowsHide: true,
    env: baseEnv,
  });
  assert.equal(noRoleRes.status, 1);
  assert.ok(noRoleRes.stderr.includes('SQLITE_UNAVAILABLE'));
  assert.equal(noRoleRes.stderr.includes('ERR_UNKNOWN_BUILTIN_MODULE'), false);

  for (const rel of ['runtime/run-mcp.mjs', 'runtime/run-sidecar.mjs']) {
    const nonWin = spawnSync(process.execPath, [path.join(sharedExtractRoot, ...rel.split('/'))], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...baseEnv, AGY_OVERSEER_TEST_PLATFORM: 'linux' },
    });
    assert.equal(nonWin.status, 1);
    assert.ok(nonWin.stderr.includes('PLATFORM_UNSUPPORTED'));
  }
});

test('脱仓路径 1：开发静态包 installPlugin 至中文空格路径冷启闭环', async (t) => {
  const iso = createIsolatedHome(t, { prefix: 'ovsr-dev-e2e-' });
  const buildTmp = path.join(iso.baseTmp, 'build-out');
  const built = await buildAll({
    repoRoot: REPO_ROOT,
    bundleDir: path.join(buildTmp, 'dist', 'agy-overseer'),
    boardOutPath: path.join(buildTmp, 'board.html'),
  });
  assert.ok(built.mcpBytes > 0 && built.sidecarBytes > 0);

  const installed = installPlugin({ repoRoot: buildTmp, userHome: iso.fakeHome });
  assert.equal(installed.installed, true);
  assert.equal(fs.existsSync(path.join(installed.pluginDir, 'src')), false);
  assert.equal(fs.existsSync(path.join(installed.pluginDir, 'node_modules')), false);
  assert.equal(fs.existsSync(path.join(installed.pluginDir, 'runtime', 'repo-root.json')), false);

  await assertDetachedBundleE2E({
    pluginRoot: installed.pluginDir,
    fakeHome: iso.fakeHome,
    fakeData: iso.fakeData,
    cwd: iso.unrelatedCwd,
    env: iso.env,
  });
});

test('脱仓路径 2：发行 ZIP 解包至中文空格路径冷启闭环（含 sidecar_l2）', async (t) => {
  const iso = createIsolatedHome(t, {
    prefix: 'ovsr-zip-e2e-',
    homeName: '模拟 用户目录',
    dataName: '数据 目录',
    cwdName: '无关 工作目录',
  });
  const pkgExtractDir = path.join(iso.baseTmp, '发布 测试包');
  extractZipArchive(sharedRelease.zipPath, pkgExtractDir);
  const extractRoot = path.join(pkgExtractDir, 'agy-overseer');
  assert.equal(fs.existsSync(path.join(extractRoot, 'src')), false);
  assert.equal(fs.existsSync(path.join(extractRoot, 'node_modules')), false);

  await assertDetachedBundleE2E({
    pluginRoot: extractRoot,
    fakeHome: iso.fakeHome,
    fakeData: iso.fakeData,
    cwd: iso.unrelatedCwd,
    env: iso.env,
    expectSidecarL2: true,
  });
});

test('Windows 解包环境隔离：大小写混合 PSModulePath 在子进程副本剥离且不改父环境，Unicode 路径走环境变量', (t) => {
  const iso = createIsolatedHome(t, {
    prefix: 'ovsr-ps-env-',
    homeName: '中文 用户',
    dataName: '数据 目录',
    cwdName: '解包 目标',
  });
  const unicodeZip = path.join(iso.baseTmp, '归档 测试 包.zip');
  const unicodeDest = path.join(iso.baseTmp, '解压 输出 目录');
  const parentPsSnap = Object.entries(process.env).filter(([k]) => k.toLowerCase() === 'psmodulepath');

  const pollutedBaseEnv = {
    ...process.env,
    PSModulePath: 'C:\\pwsh7\\Modules',
    psmodulepath: 'C:\\pwsh7-lower\\Modules',
    PsModulePath: 'C:\\pwsh7-mixed\\Modules',
  };
  const childEnv = buildPsExtractEnv(pollutedBaseEnv, unicodeZip, unicodeDest);
  assert.deepEqual(
    Object.keys(childEnv).filter((k) => k.toLowerCase() === 'psmodulepath'),
    [],
    '子进程环境副本必须大小写不敏感剥离全部 PSModulePath 键',
  );
  assert.equal(childEnv.OVSR_ZIP, unicodeZip);
  assert.equal(childEnv.OVSR_DEST, unicodeDest);
  assert.equal(pollutedBaseEnv.PSModulePath, 'C:\\pwsh7\\Modules', '不得修改传入的父环境副本');
  assert.equal(pollutedBaseEnv.psmodulepath, 'C:\\pwsh7-lower\\Modules');
  assert.equal(pollutedBaseEnv.PsModulePath, 'C:\\pwsh7-mixed\\Modules');
  assert.deepEqual(
    Object.entries(process.env).filter(([k]) => k.toLowerCase() === 'psmodulepath'),
    parentPsSnap,
    '不得修改当前进程 process.env',
  );

  // 真实打包并携带混合大小写 PSModulePath 污染调用 extractZipArchive 解包到含中文空格路径
  const payloadDir = path.join(iso.baseTmp, '源 文件');
  fs.mkdirSync(payloadDir, { recursive: true });
  fs.writeFileSync(path.join(payloadDir, '说明.txt'), '中文解包验证 OK', 'utf8');
  fs.writeFileSync(unicodeZip, packZipFromDir(payloadDir));

  extractZipArchive(unicodeZip, unicodeDest, { env: pollutedBaseEnv });
  assert.equal(fs.readFileSync(path.join(unicodeDest, '说明.txt'), 'utf8'), '中文解包验证 OK');
  assert.equal(pollutedBaseEnv.PSModulePath, 'C:\\pwsh7\\Modules');
  assert.deepEqual(
    Object.entries(process.env).filter(([k]) => k.toLowerCase() === 'psmodulepath'),
    parentPsSnap,
  );
});
