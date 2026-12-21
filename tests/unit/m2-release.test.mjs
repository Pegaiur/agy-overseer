// tests/unit/m2-release.test.mjs — v3.0 Batch 5A 同构纯静态单层 ZIP 装配验包、非 node:* 注入拦截与脱仓端到端回归。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { assertNoStaticSqliteImport, assertOnlyNodeBuiltinImports, buildBoard } from '../../scripts/build.mjs';
import {
  ALLOWED_RELEASE_PLUGIN_MANIFEST_KEYS,
  RELEASE_METADATA,
  STATIC_BUNDLE_FILES,
  assembleRelease,
  buildForbiddenPathPatterns,
  verifyReleaseArchive,
} from '../../scripts/release.mjs';
import { BOARD_URI, IPC_MAJOR, OVERSEER_VERSION } from '../../src/shared/contract.mjs';
import { runDoctor } from '../../src/ctl/doctor.mjs';
import { realpathSafe, resolveWindowsSystemRoot } from '../../src/platform/fs-security.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildCleanEnv(fakeHome) {
  const env = { ...process.env };
  delete env.AGY_OVERSEER_WORKER_ROLE;
  delete env.PLUGIN_ROOT;
  delete env.PLUGIN_DATA;
  env.USERPROFILE = fakeHome;
  env.HOME = fakeHome;
  return env;
}

// 直接调用 .NET System.IO.Compression.ZipFile::ExtractToDirectory（UTF-16 原生 2 参数签名）：
// 1) 避开 Windows System32\tar.exe 在英文 CP1252 Runner 下将中文路径退化为 ??；
// 2) 避开 GitHub Actions pwsh(PS7) 污染 PSModulePath 导致 powershell.exe(PS5.1) 加载 PS7 版 Expand-Archive 报 3 参数重载缺失；
// 3) 先经 realpathSafe 展开 8.3 短路径并设 $ErrorActionPreference='Stop'。
function extractZipUnicodeSafe(zipPath, destDir) {
  const psExe = path.win32.join(
    resolveWindowsSystemRoot(process.env),
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const resolvedZip = realpathSafe(zipPath);
  const resolvedDest = realpathSafe(destDir);
  const psEnv = {
    ...process.env,
    OVSR_ZIP: resolvedZip,
    OVSR_DEST: resolvedDest,
  };
  for (const key of Object.keys(psEnv)) {
    if (key.toLowerCase() === 'psmodulepath') delete psEnv[key];
  }
  const res = spawnSync(
    psExe,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:OVSR_ZIP, $env:OVSR_DEST)",
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: psEnv,
    },
  );
  assert.equal(res.error, undefined, `ZipFile.ExtractToDirectory 启动失败：${res.error?.message}`);
  assert.equal(res.status, 0, `ZipFile.ExtractToDirectory 解包失败：${res.stderr || res.stdout}`);
}

const TEST_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function testCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = TEST_CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function packZipFromDir(rootDir) {
  const entries = [];
  function walk(dir, prefix) {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = fs.lstatSync(full);
      if (st.isDirectory()) walk(full, rel);
      else if (st.isFile()) entries.push({ name: rel, data: fs.readFileSync(full) });
    }
  }
  walk(rootDir, '');
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const crc = testCrc32(e.data);
    const compBuf = zlib.deflateRawSync(e.data, { level: 6 });
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(e.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0314, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(e.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }
  const cdSize = centralParts.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function writeZipWithSums(dir, archiveName, zipBuf) {
  const zipPath = path.join(dir, archiveName);
  const sumsPath = path.join(dir, `${archiveName}.sha256`);
  const sha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  fs.writeFileSync(zipPath, zipBuf);
  fs.writeFileSync(sumsPath, `${sha}  ${archiveName}\n`, 'utf8');
  return { zipPath, sumsPath };
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    const st = fs.lstatSync(s);
    if (st.isDirectory()) copyDirRecursive(s, d);
    else if (st.isFile()) fs.copyFileSync(s, d);
  }
}

function listFilesRecursive(dir, prefix = '') {
  const out = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const st = fs.lstatSync(full);
    if (st.isDirectory()) out.push(...listFilesRecursive(full, rel));
    else if (st.isFile()) out.push(rel);
  }
  return out;
}

async function stopSidecarGracefully(dataDir, timeoutMs = 8_000) {
  const descPath = path.join(dataDir, 'sidecar-ipc.json');
  const lockPath = path.join(dataDir, 'sidecar-lock.sqlite');
  const deadline = Date.now() + timeoutMs;
  const startupLockDeadline = Date.now() + Math.min(timeoutMs, 3_000);
  let reloadAccepted = false;
  let sawDesc = false;
  let lastDesc = null;

  while (Date.now() < deadline) {
    const hasDesc = fs.existsSync(descPath);
    const hasLock = fs.existsSync(lockPath);
    if (!hasDesc && !sawDesc) {
      if (!hasLock || Date.now() >= startupLockDeadline) {
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
      continue;
    }

    if (hasDesc) {
      sawDesc = true;
      try {
        lastDesc = JSON.parse(fs.readFileSync(descPath, 'utf8'));
      } catch {}
    }

    if (!reloadAccepted && lastDesc?.port && lastDesc?.instanceId) {
      try {
        const res = await fetch(`http://127.0.0.1:${lastDesc.port}/v1/admin/reload`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Overseer-Version': OVERSEER_VERSION,
            'X-Overseer-Instance-Id': lastDesc.instanceId,
          },
          body: JSON.stringify({ ifInstanceId: lastDesc.instanceId }),
          signal: AbortSignal.timeout(3_000),
        });
        try { await res.body?.cancel?.(); } catch {}
        if (res.status === 202 || res.status === 200) {
          reloadAccepted = true;
        } else if (res.status === 409) {
          // 遇 409 BUSY（或瞬时状态切换）短退避后重试
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
      } catch {}
    }

    if (!hasDesc) {
      let portClosed = true;
      if (lastDesc?.port) {
        try {
          const hRes = await fetch(`http://127.0.0.1:${lastDesc.port}/v1/health`, {
            headers: { 'X-Overseer-Instance-Id': lastDesc.instanceId },
            signal: AbortSignal.timeout(300),
          });
          try { await hRes.body?.cancel?.(); } catch {}
          portClosed = false;
        } catch {
          portClosed = true;
        }
      }
      if (portClosed && (reloadAccepted || sawDesc)) {
        await new Promise((r) => setTimeout(r, 250));
        return;
      }
    }

    await new Promise((r) => setTimeout(r, 100));
  }
}

async function runMcpSession({ runMcpPath, pluginRoot, pluginData, cwd, env, requests }) {
  const child = spawn(
    process.execPath,
    [runMcpPath, `--plugin-root=${pluginRoot}`, `--plugin-data=${pluginData}`],
    { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  );
  let stderrText = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderrText += chunk; });

  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const waiters = new Map();
  const responses = new Map();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    if (msg && Object.hasOwn(msg, 'id') && msg.id !== null) {
      responses.set(msg.id, msg);
      const resolve = waiters.get(msg.id);
      if (resolve) {
        waiters.delete(msg.id);
        resolve(msg);
      }
    }
  });
  const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
  const waitForId = (id, timeoutMs = 15_000) => {
    if (responses.has(id)) return Promise.resolve(responses.get(id));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`等待 MCP 响应 id=${id} 超时，stderr=${stderrText}`));
      }, timeoutMs);
      waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
    });
  };
  const results = {};
  try {
    for (const req of requests) {
      send(req);
      if (Object.hasOwn(req, 'id') && req.id !== null) {
        results[req.id] = await waitForId(req.id);
      }
    }
    return { results, stderrText };
  } finally {
    try { child.stdin.end(); } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch {} resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    rl.close();
  }
}

function assertBoardHtmlSafe(html, label) {
  const headPrefix = Buffer.from(html, 'utf8').subarray(0, 1024).toString('utf8').toLowerCase();
  assert.ok(headPrefix.includes('<meta charset="utf-8"'), `${label} 前 1024 B 内必须声明 <meta charset="utf-8">`);

  const styleOpen = '<style>';
  const styleClose = '</style>';
  const styleStart = html.indexOf(styleOpen);
  const styleEnd = styleStart === -1 ? -1 : html.indexOf(styleClose, styleStart + styleOpen.length);
  assert.ok(styleStart !== -1 && styleEnd > styleStart + styleOpen.length, `${label} 必须包含非空 <style>...</style>`);
  assert.equal(html.indexOf(styleOpen, styleStart + styleOpen.length), -1, `${label} 不得包含多个 <style> 块`);
  const styleCode = html.slice(styleStart + styleOpen.length, styleEnd);
  assert.ok(styleCode.trim().length > 0, `${label} 内联样式正文不得为空`);
  assert.equal(/<\/style/i.test(styleCode), false, `${label} 内联样式正文不得包含裸 </style`);

  const afterStyle = styleEnd + styleClose.length;
  const scriptOpen = '<script>';
  const scriptClose = '</script>';
  const scriptStart = html.indexOf(scriptOpen, afterStyle);
  const scriptEnd = scriptStart === -1 ? -1 : html.lastIndexOf(scriptClose);
  assert.ok(scriptStart !== -1 && scriptEnd > scriptStart + scriptOpen.length, `${label} 必须包含非空 <script>...</script>`);
  assert.equal(html.indexOf(scriptOpen, scriptStart + scriptOpen.length), -1, `${label} 不得包含多个 <script> 块`);
  assert.equal(html.indexOf(scriptClose, scriptStart + scriptOpen.length), scriptEnd, `${label} 不得包含嵌套或多余 </script>`);
  const scriptCode = html.slice(scriptStart + scriptOpen.length, scriptEnd);
  assert.ok(scriptCode.trim().length > 0, `${label} 内联脚本正文不得为空`);
  assert.ok(scriptCode.includes('overseer-root'), `${label} 内联脚本应包含看板挂载节点标识`);
  assert.ok(scriptCode.includes('overseer_board_list'), `${label} 内联脚本应包含看板工具调用标识`);
  assert.doesNotThrow(() => new vm.Script(scriptCode), `${label} 内联脚本必须通过 vm.Script 语法校验`);
  assert.equal(/<\/script/i.test(scriptCode), false, `${label} 内联脚本正文不得包含裸 </script`);
  assert.equal(/<!--/.test(scriptCode), false, `${label} 内联脚本正文不得包含 <!--`);
  for (const leakedToken of ['overseer_dispatch', 'overseer_salon', 'overseer_case', 'overseer_wait', 'overseer_submit_wait']) {
    assert.equal(scriptCode.includes(leakedToken), false, `${label} 不得包含后端工具声明特征：${leakedToken}`);
  }
}

test('S1: 同构纯静态单层 ZIP 装配、.sha256 校验、严格白名单与负向验包矩阵', async () => {
  const tmpDir = makeTempDir('ovsr-m2-s1-');
  try {
    const devBoardPath = path.join(tmpDir, 'dev-board.html');
    const devBoard = await buildBoard({ repoRoot: REPO_ROOT, outHtmlPath: devBoardPath, minify: false });

    const outDir = path.join(tmpDir, 'release-out');
    const release = await assembleRelease({ repoRoot: REPO_ROOT, outDir });

    const outEntries = fs.readdirSync(outDir).sort();
    assert.deepEqual(outEntries, [
      `agy-overseer-v${OVERSEER_VERSION}-win-local.zip`,
      `agy-overseer-v${OVERSEER_VERSION}-win-local.zip.sha256`,
    ]);

    assert.equal(release.verification.ok, true);
    assert.ok(release.boardBytes > 0 && release.boardBytes < 10 * 1024 * 1024);
    assert.ok(
      release.boardBytes < devBoard.byteLength,
      `压缩看板（${release.boardBytes} B）应小于未压缩版（${devBoard.byteLength} B）`,
    );

    assertBoardHtmlSafe(fs.readFileSync(devBoard.outHtmlPath, 'utf8'), 'dev-board.html');
    assert.equal(verifyReleaseArchive({ zipPath: release.zipPath, sumsPath: release.sumsPath }).ok, true);

    const badSumsPath = path.join(tmpDir, `${release.archiveName}.sha256`);
    fs.writeFileSync(badSumsPath, `${'0'.repeat(64)}  ${release.archiveName}\n`, 'utf8');
    assert.throws(
      () => verifyReleaseArchive({ zipPath: release.zipPath, sumsPath: badSumsPath }),
      /\.sha256/,
    );

    const inspectDir = path.join(tmpDir, 'inspect');
    fs.mkdirSync(inspectDir, { recursive: true });
    extractZipUnicodeSafe(release.zipPath, inspectDir);

    // 严格单层根 agy-overseer/ 十一文件清单（含 skills/overseer/workers-config.md；无 payload/、无 INSTALL.md、无 src/、无 release-manifest.json、无 sidecars/）
    assert.deepEqual(fs.readdirSync(inspectDir), ['agy-overseer']);
    const extractRoot = path.join(inspectDir, 'agy-overseer');
    assert.deepEqual(
      listFilesRecursive(extractRoot),
      [...STATIC_BUNDLE_FILES].sort(),
    );
    const bundledReadme = fs.readFileSync(path.join(extractRoot, 'README.md'), 'utf8');
    assert.equal(bundledReadme.includes('实机联通待装机验证'), false, '随包 README 不应保留过时的 Hermes 待装机验证文案');
    assert.ok(bundledReadme.includes('workers-config.md'), '随包 README 应指引 workers-config.md');
    assert.ok(bundledReadme.includes('driverPriority'), '随包 README 应简述 driverPriority');
    for (const term of ['独立第三方开源项目', 'Google', 'Antigravity', 'Gemini', 'OpenAI', 'Codex', 'Anthropic', 'Hermes']) {
      assert.ok(bundledReadme.includes(term), `随包 README 应包含免责声明关键词：${term}`);
    }
    const bundledNotice = fs.readFileSync(path.join(extractRoot, 'NOTICE'), 'utf8');
    assert.equal(bundledNotice.includes('`sidecars/`'), false, 'NOTICE 不应再引用已拆除的 sidecars/');
    assert.equal(bundledNotice.includes('`deploy.mjs`'), false, 'NOTICE 不应再引用已拆除的 deploy.mjs');
    assert.ok(bundledNotice.includes('`runtime/run-mcp.mjs`') && bundledNotice.includes('`runtime/run-sidecar.mjs`'), 'NOTICE 应覆盖打包后的运行入口');
    for (const term of ['独立第三方开源项目', 'Google', 'Antigravity', 'Gemini', 'OpenAI', 'Codex', 'Anthropic', 'Hermes']) {
      assert.ok(bundledNotice.includes(term), `NOTICE 应包含免责声明关键词：${term}`);
    }
    for (const rel of ['runtime/run-mcp.mjs', 'runtime/run-sidecar.mjs']) {
      assert.ok(
        fs.readFileSync(path.join(extractRoot, ...rel.split('/')), 'utf8').startsWith('/*! AGY Overseer (MIT) - See LICENSE and NOTICE. */'),
        `${rel} 应保留简短许可注释头`,
      );
    }
    assert.ok(
      fs.readFileSync(path.join(extractRoot, 'skills', 'overseer', 'workers-config.md'), 'utf8').includes('driverPriority'),
      '发行包应包含完整的 workers-config.md',
    );

    assertBoardHtmlSafe(fs.readFileSync(path.join(extractRoot, 'dist', 'board.html'), 'utf8'), 'agy-overseer/dist/board.html');
    const pluginManifest = JSON.parse(fs.readFileSync(path.join(extractRoot, 'plugin.json'), 'utf8'));
    assert.deepEqual(Object.keys(pluginManifest).sort(), [...ALLOWED_RELEASE_PLUGIN_MANIFEST_KEYS].sort());
    assert.equal(pluginManifest.version, OVERSEER_VERSION);
    assert.equal(pluginManifest.description.startsWith(`v${OVERSEER_VERSION} `), true);
    assert.equal(Object.hasOwn(pluginManifest, 'disabled'), false);
    assert.equal(pluginManifest.author, RELEASE_METADATA.author);
    assert.equal(pluginManifest.repository, RELEASE_METADATA.repository);
    assert.equal(pluginManifest.homepage, RELEASE_METADATA.homepage);

    // 许可文件原样随包
    assert.equal(
      fs.readFileSync(path.join(extractRoot, 'LICENSE'), 'utf8'),
      fs.readFileSync(path.join(REPO_ROOT, 'LICENSE'), 'utf8'),
    );
    assert.equal(
      fs.readFileSync(path.join(extractRoot, 'NOTICE'), 'utf8'),
      fs.readFileSync(path.join(REPO_ROOT, 'NOTICE'), 'utf8'),
    );

    // doctor 统一静态检查通过
    const doctorRes = await runDoctor({
      pluginRoot: extractRoot,
      userHome: path.join(tmpDir, 'doctor-home'),
      executorCheck: () => true,
    });
    const installCheck = doctorRes.checks.find((c) => c.id === 'install_root');
    assert.equal(installCheck.status, 'ok');
    assert.equal(installCheck.mode, 'static');
    assert.deepEqual(installCheck.missingFiles, []);
    assert.equal(installCheck.legacyReleaseManifestPresent, false);

    // 负例 1：多出 src/ 孤立模块
    const extraSrcTree = path.join(tmpDir, 'neg-extra-src');
    copyDirRecursive(inspectDir, extraSrcTree);
    fs.mkdirSync(path.join(extraSrcTree, 'agy-overseer', 'src'), { recursive: true });
    fs.writeFileSync(path.join(extraSrcTree, 'agy-overseer', 'src', 'orphan.mjs'), 'export const x = 1;\n', 'utf8');
    const extraSrcOut = path.join(tmpDir, 'neg-extra-src-out');
    fs.mkdirSync(extraSrcOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(extraSrcOut, release.archiveName, packZipFromDir(extraSrcTree))),
      /严禁包含 node_modules\/sidecars\/src/,
    );

    // 负例 2：缺少必需文件
    const missFileTree = path.join(tmpDir, 'neg-miss-file');
    copyDirRecursive(inspectDir, missFileTree);
    fs.unlinkSync(path.join(missFileTree, 'agy-overseer', 'rules', 'AGENTS.md'));
    const missFileOut = path.join(tmpDir, 'neg-miss-file-out');
    fs.mkdirSync(missFileOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(missFileOut, release.archiveName, packZipFromDir(missFileTree))),
      /缺少必需文件/,
    );

    // 负例 3：注入 repo-root.json
    const locatorTree = path.join(tmpDir, 'neg-locator');
    copyDirRecursive(inspectDir, locatorTree);
    fs.writeFileSync(path.join(locatorTree, 'agy-overseer', 'runtime', 'repo-root.json'), '{}', 'utf8');
    const locatorOut = path.join(tmpDir, 'neg-locator-out');
    fs.mkdirSync(locatorOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(locatorOut, release.archiveName, packZipFromDir(locatorTree))),
      /严禁包含已废弃文件/,
    );

    // 负例 4：run-mcp.mjs 注入非 node:* 外部导入
    const badImportTree = path.join(tmpDir, 'neg-bad-import');
    copyDirRecursive(inspectDir, badImportTree);
    fs.appendFileSync(path.join(badImportTree, 'agy-overseer', 'runtime', 'run-mcp.mjs'), '\nimport "lodash";\n', 'utf8');
    const badImportOut = path.join(tmpDir, 'neg-bad-import-out');
    fs.mkdirSync(badImportOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(badImportOut, release.archiveName, packZipFromDir(badImportTree))),
      /非 node:\* 外部导入/,
    );

    // 负例 4b：run-sidecar.mjs 注入静态 node:sqlite 导入
    const badSqliteTree = path.join(tmpDir, 'neg-bad-sqlite');
    copyDirRecursive(inspectDir, badSqliteTree);
    fs.writeFileSync(
      path.join(badSqliteTree, 'agy-overseer', 'runtime', 'run-sidecar.mjs'),
      `import { DatabaseSync } from "node:sqlite";\n${fs.readFileSync(path.join(badSqliteTree, 'agy-overseer', 'runtime', 'run-sidecar.mjs'), 'utf8')}`,
      'utf8',
    );
    const badSqliteOut = path.join(tmpDir, 'neg-bad-sqlite-out');
    fs.mkdirSync(badSqliteOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(badSqliteOut, release.archiveName, packZipFromDir(badSqliteTree))),
      /静态 node:sqlite 导入/,
    );

    // 负例 5：plugin.json 注入 disabled: true
    const disabledTree = path.join(tmpDir, 'neg-disabled');
    copyDirRecursive(inspectDir, disabledTree);
    const badManifest = { ...pluginManifest, disabled: true };
    fs.writeFileSync(path.join(disabledTree, 'agy-overseer', 'plugin.json'), JSON.stringify(badManifest), 'utf8');
    const disabledOut = path.join(tmpDir, 'neg-disabled-out');
    fs.mkdirSync(disabledOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(disabledOut, release.archiveName, packZipFromDir(disabledTree))),
      /严禁包含 disabled/,
    );

    // 负例 6：个人路径泄漏
    const pathLeakTree = path.join(tmpDir, 'neg-path-leak');
    copyDirRecursive(inspectDir, pathLeakTree);
    fs.appendFileSync(path.join(pathLeakTree, 'agy-overseer', 'NOTICE'), '\nW:\\dev\\secret.txt\n', 'utf8');
    const leakOut = path.join(tmpDir, 'neg-path-out');
    fs.mkdirSync(leakOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(leakOut, release.archiveName, packZipFromDir(pathLeakTree))),
      /个人路径/,
    );

    // 负例 6b：POSIX /root 主目录边界回归（不误伤 notifications/roots/list_changed，仍拦截真实 /root 路径）
    const rootPatterns = buildForbiddenPathPatterns(['/root']);
    for (const safeSample of [
      'notifications/roots/list_changed',
      '/roots/list_changed',
      '/srv/root/file.txt',
      '/root-old/cache',
    ]) {
      assert.equal(rootPatterns.some((re) => re.test(safeSample)), false, `/root 正则不应误命中：${safeSample}`);
    }
    for (const leakSample of [
      '/root',
      '/root/',
      '/root/.ssh/id_rsa',
      '"/root/.config/app.json"',
      'HOME=/root',
      'file:///root/.env',
    ]) {
      assert.equal(rootPatterns.some((re) => re.test(leakSample)), true, `/root 正则应拦截真实路径泄漏：${leakSample}`);
    }
    const nonUsersWinPatterns = buildForbiddenPathPatterns(['D:\\Home\\alice']);
    assert.equal(nonUsersWinPatterns.some((re) => re.test('D:\\Home\\alice2\\a.txt')), false);
    assert.equal(nonUsersWinPatterns.some((re) => re.test('D:\\Home\\alice\\a.txt')), true);
    assert.equal(nonUsersWinPatterns.some((re) => re.test('D:/Home/alice/a.txt')), true);
    assert.equal(nonUsersWinPatterns.some((re) => re.test('file:///D:/Home/alice/a.txt')), true);

    const prevUserProfile = process.env.USERPROFILE;
    try {
      process.env.USERPROFILE = '/root';
      assert.equal(
        verifyReleaseArchive({ zipPath: release.zipPath, sumsPath: release.sumsPath }).ok,
        true,
        'USERPROFILE=/root 时真实发行包（含 notifications/roots/list_changed）必须通过验包',
      );
      const rootLeakTree = path.join(tmpDir, 'neg-root-leak');
      copyDirRecursive(inspectDir, rootLeakTree);
      fs.appendFileSync(path.join(rootLeakTree, 'agy-overseer', 'NOTICE'), '\n/root/.ssh/id_rsa\n', 'utf8');
      const rootLeakOut = path.join(tmpDir, 'neg-root-leak-out');
      fs.mkdirSync(rootLeakOut, { recursive: true });
      assert.throws(
        () => verifyReleaseArchive(writeZipWithSums(rootLeakOut, release.archiveName, packZipFromDir(rootLeakTree))),
        /个人路径/,
      );
    } finally {
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }

    // 负例 7：ZIP LFH/CD 元信息不一致与分卷磁盘号非零与破坏 ZIP 头
    const badLfhBuf = Buffer.from(fs.readFileSync(release.zipPath));
    badLfhBuf.writeUInt16LE(badLfhBuf.readUInt16LE(6) ^ 0x0001, 6);
    const lfhOut = path.join(tmpDir, 'neg-lfh-out');
    fs.mkdirSync(lfhOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(lfhOut, release.archiveName, badLfhBuf)),
      /本地文件头与中央目录元信息不一致/,
    );

    const badDiskBuf = Buffer.from(fs.readFileSync(release.zipPath));
    const eocdPos = badDiskBuf.length - 22;
    badDiskBuf.writeUInt16LE(1, eocdPos + 4);
    const diskOut = path.join(tmpDir, 'neg-disk-out');
    fs.mkdirSync(diskOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(diskOut, release.archiveName, badDiskBuf)),
      /分卷磁盘号非零/,
    );

    const badHeaderBuf = Buffer.from(fs.readFileSync(release.zipPath));
    badHeaderBuf.writeUInt32LE(0x12345678, 0);
    const hdrOut = path.join(tmpDir, 'neg-hdr-out');
    fs.mkdirSync(hdrOut, { recursive: true });
    assert.throws(
      () => verifyReleaseArchive(writeZipWithSums(hdrOut, release.archiveName, badHeaderBuf)),
      /本地文件头签名/,
    );

    const pkgJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkgJson.version, OVERSEER_VERSION);
    assert.equal(pkgJson.private, true);
    assert.equal(pkgJson.scripts.release, 'node scripts/release.mjs');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S1 负例: assertOnlyNodeBuiltinImports 仅放行 node:* 并拦截相对/裸/动态表达式导入', () => {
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

test('S1-sqlite: 打包后 run-sidecar.mjs 在 --no-experimental-sqlite 下先命中 WORKER_CONTEXT / SQLITE_UNAVAILABLE 且无 ERR_UNKNOWN_BUILTIN_MODULE', async () => {
  const tmpDir = makeTempDir('ovsr-m2-nosqlite-');
  try {
    const outDir = path.join(tmpDir, 'release-out');
    const release = await assembleRelease({ repoRoot: REPO_ROOT, outDir });
    const extractDir = path.join(tmpDir, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    extractZipUnicodeSafe(release.zipPath, extractDir);

    const runSidecarPath = path.join(extractDir, 'agy-overseer', 'runtime', 'run-sidecar.mjs');
    const baseEnv = buildCleanEnv(path.join(tmpDir, 'home'));

    const workerRes = spawnSync(
      process.execPath,
      ['--no-experimental-sqlite', runSidecarPath],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...baseEnv, AGY_OVERSEER_WORKER_ROLE: 'acp' },
      },
    );
    assert.equal(workerRes.status, 1);
    assert.ok(workerRes.stderr.includes('WORKER_CONTEXT'), `期望 WORKER_CONTEXT，实际 stderr=${workerRes.stderr}`);
    assert.equal(workerRes.stderr.includes('ERR_UNKNOWN_BUILTIN_MODULE'), false, `不得出现 ERR_UNKNOWN_BUILTIN_MODULE：${workerRes.stderr}`);

    const noRoleRes = spawnSync(
      process.execPath,
      ['--no-experimental-sqlite', runSidecarPath],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: baseEnv,
      },
    );
    assert.equal(noRoleRes.status, 1);
    assert.ok(noRoleRes.stderr.includes('SQLITE_UNAVAILABLE'), `期望 SQLITE_UNAVAILABLE，实际 stderr=${noRoleRes.stderr}`);
    assert.equal(noRoleRes.stderr.includes('ERR_UNKNOWN_BUILTIN_MODULE'), false, `不得出现 ERR_UNKNOWN_BUILTIN_MODULE：${noRoleRes.stderr}`);

    for (const rel of ['runtime/run-mcp.mjs', 'runtime/run-sidecar.mjs']) {
      const bundledPath = path.join(extractDir, 'agy-overseer', ...rel.split('/'));
      const nonWinBundled = spawnSync(
        process.execPath,
        [bundledPath],
        {
          encoding: 'utf8',
          windowsHide: true,
          env: { ...baseEnv, AGY_OVERSEER_TEST_PLATFORM: 'linux' },
        },
      );
      assert.equal(nonWinBundled.status, 1, `打包入口 ${rel} 在非 Windows 下应退出 1`);
      assert.ok(nonWinBundled.stderr.includes('PLATFORM_UNSUPPORTED'), `打包入口 ${rel} 应输出 PLATFORM_UNSUPPORTED`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function stripSqliteExperimentalWarning(text) {
  return String(text || '')
    .replace(/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n/gm, '')
    .replace(/^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/gm, '')
    .trim();
}

async function removeDirWithRetry(dirPath, { maxAttempts = 30, delayMs = 100 } = {}) {
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      if ((err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'ENOTEMPTY') && i < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      throw err;
    }
  }
}

test('S2: 真实脱仓纯静态 ZIP 端到端回归（中文空格路径：10 工具零起 Sidecar → projects 自动懒起返回 workspaces[] → doctor ok）', async () => {
  const baseTmp = makeTempDir('ovsr-m2-s2-');
  const fakeHome = path.join(baseTmp, '模拟 用户目录');
  const fakeDataDir = path.join(fakeHome, 'data');
  const unrelatedCwd = path.join(baseTmp, '无关 工作目录');
  fs.mkdirSync(fakeDataDir, { recursive: true });
  fs.mkdirSync(unrelatedCwd, { recursive: true });

  try {
    const outDir = path.join(baseTmp, 'dist-out');
    const release = await assembleRelease({ repoRoot: REPO_ROOT, outDir });
    const pkgExtractDir = path.join(baseTmp, '发布 测试包');
    fs.mkdirSync(pkgExtractDir, { recursive: true });
    extractZipUnicodeSafe(release.zipPath, pkgExtractDir);

    const extractRoot = path.join(pkgExtractDir, 'agy-overseer');
    assert.equal(fs.existsSync(path.join(extractRoot, 'src')), false);
    assert.equal(fs.existsSync(path.join(extractRoot, 'node_modules')), false);

    // 1) initialize + tools/list 返回 10 工具 + resources/read(BOARD_URI)，零拉起 Sidecar
    const cold = await runMcpSession({
      runMcpPath: path.join(extractRoot, 'runtime', 'run-mcp.mjs'),
      pluginRoot: extractRoot,
      pluginData: fakeDataDir,
      cwd: unrelatedCwd,
      env: buildCleanEnv(fakeHome),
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
    assert.equal(fs.existsSync(path.join(fakeDataDir, 'sidecar-ipc.json')), false, 'tools/list 与资源读取不应拉起 Sidecar');

    // 2) 调用 overseer_query({ view: "projects" }) 自动按需懒拉起解压包内 runtime/run-sidecar.mjs
    const live = await runMcpSession({
      runMcpPath: path.join(extractRoot, 'runtime', 'run-mcp.mjs'),
      pluginRoot: extractRoot,
      pluginData: fakeDataDir,
      cwd: unrelatedCwd,
      env: buildCleanEnv(fakeHome),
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

    const descPath = path.join(fakeDataDir, 'sidecar-ipc.json');
    assert.equal(fs.existsSync(descPath), true, 'projects 调用应按需懒拉起 Sidecar 并生成 sidecar-ipc.json');
    const desc = JSON.parse(fs.readFileSync(descPath, 'utf8'));
    assert.equal(desc.ipcMajor, IPC_MAJOR);

    // 3) 对解压后的 agy-overseer/ 调用 runDoctor 返回 ok（隔离宿主环境变量）
    const doc = await runDoctor({
      pluginRoot: extractRoot,
      userHome: fakeHome,
      dataDirOverride: fakeDataDir,
      env: buildCleanEnv(fakeHome),
      executorCheck: () => true,
    });
    assert.equal(doc.ok, true, `runDoctor 应返回 ok：${JSON.stringify(doc.checks)}`);
    assert.equal(doc.checks.find((c) => c.id === 'install_root').mode, 'static');
    assert.equal(doc.checks.find((c) => c.id === 'sidecar_l2').status, 'ok');
  } finally {
    await stopSidecarGracefully(fakeDataDir);
    await removeDirWithRetry(baseTmp);
  }
});
