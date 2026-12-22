// scripts/release.mjs — 同构纯静态单层 ZIP 发行装配与验包流水线（与 dist/agy-overseer/ 完全同构，输出 .zip 与 .sha256）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OVERSEER_VERSION } from '../src/shared/contract.mjs';
import {
  assertSafeRuntimeBundleImports,
  buildBundledReadme,
  buildStaticBundle,
} from './build.mjs';
import { PLUGIN_NAME, STATIC_BUNDLE_FILES } from './lib/common.mjs';
import { buildZipBuffer, readZipEntries } from './lib/zip.mjs';
import { checkVersionSync } from './version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_BOARD_BYTES = 10 * 1024 * 1024;

export const RELEASE_METADATA = Object.freeze({
  author: 'Pegaiur',
  repository: 'https://github.com/Pegaiur/agy-overseer',
  homepage: 'https://github.com/Pegaiur/agy-overseer#readme',
  platform: 'win32',
  delivery: 'github-local',
});

export const ALLOWED_RELEASE_PLUGIN_MANIFEST_KEYS = Object.freeze([
  'name',
  'displayName',
  'description',
  'version',
  'author',
  'homepage',
  'repository',
  'suggestedPrompts',
]);

export { STATIC_BUNDLE_FILES, buildBundledReadme };

function collectFilesRecursive(dirPath, prefix = '') {
  const result = [];
  const entries = fs.readdirSync(dirPath);
  for (const name of entries) {
    const full = path.join(dirPath, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink()) {
      throw new Error(`装配暂存区出现符号链接：${rel}`);
    }
    if (lst.isDirectory()) {
      result.push(...collectFilesRecursive(full, rel));
    } else if (lst.isFile()) {
      result.push({ name: rel, data: fs.readFileSync(full) });
    }
  }
  return result;
}

function writeFileEnsureParent(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildForbiddenPathPatterns(
  homeCandidates = [os.homedir(), process.env.USERPROFILE],
) {
  const patterns = [
    /[A-Za-z]:\\dev\\repos\\/i,
    /[A-Za-z]:\/dev\/repos\//i,
    /\bW:\\dev(?:\b|\\)/i,
    /\bW:\/dev(?:\b|\/)/i,
    /[A-Za-z]:\\skills\\codex-dispatch/i,
    /[A-Za-z]:\/skills\/codex-dispatch/i,
    /[A-Za-z]:\\Users\\[^\\/\s]+/i,
    /[A-Za-z]:\/Users\/[^\\/\s]+/i,
    /agent-install\.md/i,
    /release-entry\.md/i,
  ];
  const seen = new Set();
  for (const candidate of homeCandidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim().replace(/[\\/]+$/, '');
    if (trimmed.length < 4) continue;
    const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
    const isPosixAbs = trimmed.startsWith('/');
    if (!isWinAbs && !isPosixAbs) continue;
    const normalized = trimmed.replace(/\\/g, '/');
    const lead = isWinAbs ? '(?<![A-Za-z0-9])' : '(?<![A-Za-z0-9._~-])';
    for (const variant of [trimmed, normalized]) {
      const key = variant.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      // 补齐前后路径边界，避免 POSIX 主目录为 /root 时误命中 notifications/roots/list_changed 等非路径标识符
      patterns.push(new RegExp(`${lead}${escapeRegExp(variant)}(?![A-Za-z0-9._-])`, 'i'));
    }
  }
  return patterns;
}

function assertNoLocalMachinePaths(text, label, patterns) {
  for (const re of patterns) {
    if (re.test(text)) {
      throw new Error(`发行文件 ${label} 检测到本机个人路径或草稿链接泄漏（命中 ${re}）。`);
    }
  }
}

/**
 * 校验生成的单层静态 ZIP 与 .sha256（重解包至隔离临时目录逐项核查红线）。
 */
export function verifyReleaseArchive({
  zipPath,
  sumsPath,
  expectedVersion = OVERSEER_VERSION,
} = {}) {
  const expectedArchiveName = `agy-overseer-v${expectedVersion}-win-local.zip`;
  const expectedSumsName = `${expectedArchiveName}.sha256`;
  if (path.basename(zipPath) !== expectedArchiveName) {
    throw new Error(`发行归档命名不符合规范：期望 ${expectedArchiveName}，实际 ${path.basename(zipPath)}`);
  }
  if (path.basename(sumsPath) !== expectedSumsName) {
    throw new Error(`校验和文件命名不符合规范：期望 ${expectedSumsName}，实际 ${path.basename(sumsPath)}`);
  }

  const zipBuf = fs.readFileSync(zipPath);
  const actualSha = sha256Buffer(zipBuf);
  const sumsText = fs.readFileSync(sumsPath, 'utf8').trim();
  const sumsLines = sumsText.split(/\r?\n/).filter(Boolean);
  if (sumsLines.length !== 1) {
    throw new Error(`${expectedSumsName} 必须仅包含一行唯一发行资产摘要。`);
  }
  const m = sumsLines[0].match(/^([0-9a-f]{64})  (.+)$/);
  if (!m || m[1] !== actualSha || m[2] !== expectedArchiveName) {
    throw new Error(`${expectedSumsName} 校验失败。`);
  }

  const entries = readZipEntries(zipBuf);
  const rootPrefix = `${PLUGIN_NAME}/`;
  const allowedSet = new Set(STATIC_BUNDLE_FILES);
  const seenNames = new Set();

  const tmpExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'ovsr-verify-'));
  try {
    for (const entry of entries) {
      const lower = entry.name.toLowerCase();
      const segments = lower.split('/');
      const base = path.posix.basename(lower);
      if (lower.endsWith('.exe')) {
        throw new Error(`发行 ZIP 严禁包含任何 .exe 文件：${entry.name}`);
      }
      if (
        base === 'repo-root.json' ||
        base === 'release-manifest.json' ||
        base === 'setup.mjs' ||
        base === 'deploy.mjs' ||
        base === 'wait-run.mjs' ||
        base.includes('win-acl-check')
      ) {
        throw new Error(`发行 ZIP 严禁包含已废弃文件：${entry.name}`);
      }
      if (segments.includes('node_modules') || segments.includes('sidecars') || segments.includes('src')) {
        throw new Error(`发行 ZIP 严禁包含 node_modules/sidecars/src 目录：${entry.name}`);
      }
      if (!entry.name.startsWith(rootPrefix)) {
        throw new Error(`发行 ZIP 必须为单层 ${rootPrefix} 根目录结构，发现越界条目：${entry.name}`);
      }
      const subRel = entry.name.slice(rootPrefix.length);
      if (!allowedSet.has(subRel)) {
        throw new Error(`发行 ZIP 包含未在白名单中的文件：${entry.name}`);
      }
      seenNames.add(subRel);

      const outPath = path.join(tmpExtract, ...entry.name.split('/'));
      writeFileEnsureParent(outPath, entry.data);
    }

    for (const rel of STATIC_BUNDLE_FILES) {
      if (!seenNames.has(rel)) {
        throw new Error(`发行 ZIP 缺少必需文件：${rootPrefix}${rel}`);
      }
    }

    // 扫描全包全部文本文件防止个人路径与草稿链接泄漏
    const forbiddenPathPatterns = buildForbiddenPathPatterns();
    const textExts = new Set(['.md', '.mjs', '.js', '.json', '.html', '.txt']);
    for (const entry of entries) {
      const ext = path.posix.extname(entry.name.toLowerCase());
      const base = path.posix.basename(entry.name.toUpperCase());
      if (textExts.has(ext) || base === 'LICENSE' || base === 'NOTICE') {
        assertNoLocalMachinePaths(entry.data.toString('utf8'), entry.name, forbiddenPathPatterns);
      }
    }

    const extractRoot = path.join(tmpExtract, PLUGIN_NAME);

    // 校验 plugin.json：无 disabled，保留 v<version> 前缀
    const pluginManifest = JSON.parse(fs.readFileSync(path.join(extractRoot, 'plugin.json'), 'utf8'));
    if (Object.hasOwn(pluginManifest, 'disabled')) {
      throw new Error('发行 plugin.json 严禁包含 disabled 字段。');
    }
    const allowedKeysSet = new Set(ALLOWED_RELEASE_PLUGIN_MANIFEST_KEYS);
    for (const k of Object.keys(pluginManifest)) {
      if (!allowedKeysSet.has(k)) {
        throw new Error(`发行 plugin.json 包含未允许顶层字段：${k}`);
      }
    }
    if (
      pluginManifest.name !== PLUGIN_NAME ||
      typeof pluginManifest.displayName !== 'string' ||
      pluginManifest.displayName.trim().length === 0 ||
      typeof pluginManifest.description !== 'string' ||
      !pluginManifest.description.startsWith(`v${expectedVersion} `) ||
      pluginManifest.version !== expectedVersion ||
      pluginManifest.author !== RELEASE_METADATA.author ||
      pluginManifest.repository !== RELEASE_METADATA.repository ||
      pluginManifest.homepage !== RELEASE_METADATA.homepage ||
      !Array.isArray(pluginManifest.suggestedPrompts) ||
      pluginManifest.suggestedPrompts.length === 0 ||
      pluginManifest.suggestedPrompts.length > 3 ||
      pluginManifest.suggestedPrompts.some((p) => typeof p !== 'string' || p.trim().length === 0)
    ) {
      throw new Error('发行 plugin.json 内容校验失败。');
    }

    // 校验 mcp_config.json 启动参数与后台工具声明
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(extractRoot, 'mcp_config.json'), 'utf8'));
    const overseerServer = mcpCfg?.mcpServers?.overseer;
    const toolsCfg = overseerServer?.tools;
    const toolNames = toolsCfg && typeof toolsCfg === 'object' ? Object.keys(toolsCfg).sort() : [];
    if (
      overseerServer?.command !== 'node' ||
      !Array.isArray(overseerServer?.args) ||
      overseerServer.args.length !== 3 ||
      overseerServer.args[0] !== '${PLUGIN_ROOT}/runtime/run-mcp.mjs' ||
      overseerServer.args[1] !== '--plugin-root=${PLUGIN_ROOT}' ||
      overseerServer.args[2] !== '--plugin-data=${PLUGIN_DATA}' ||
      overseerServer.timeoutSeconds !== 660 ||
      toolNames.join(',') !== 'overseer_submit_wait,overseer_wait' ||
      toolsCfg.overseer_wait?.background !== 'always' ||
      toolsCfg.overseer_submit_wait?.background !== 'always'
    ) {
      throw new Error('发行 mcp_config.json 内容校验失败。');
    }

    // 校验看板体积
    const boardBuf = fs.readFileSync(path.join(extractRoot, 'dist', 'board.html'));
    if (boardBuf.length <= 0 || boardBuf.length >= MAX_BOARD_BYTES) {
      throw new Error(`压缩看板体积异常：${boardBuf.length} bytes`);
    }

    // 校验随包 README 无开发/草稿内容
    const bundledReadme = fs.readFileSync(path.join(extractRoot, 'README.md'), 'utf8');
    for (const forbiddenTerm of ['reload-dev', 'scripts/live.mjs', 'dev-temp/']) {
      if (bundledReadme.includes(forbiddenTerm)) {
        throw new Error(`随包 README.md 不得包含开发/草稿内容：${forbiddenTerm}`);
      }
    }

    // 校验自包含 ESM 入口：零 repo-root.json、仅允许 node:* 外部导入、关键防递归与参数特征齐全
    const mcpBundle = fs.readFileSync(path.join(extractRoot, 'runtime', 'run-mcp.mjs'), 'utf8');
    const sidecarBundle = fs.readFileSync(path.join(extractRoot, 'runtime', 'run-sidecar.mjs'), 'utf8');
    for (const [label, code] of [
      ['runtime/run-mcp.mjs', mcpBundle],
      ['runtime/run-sidecar.mjs', sidecarBundle],
    ]) {
      if (code.includes('repo-root.json') || code.includes('DEV_LOCATOR_MISSING')) {
        throw new Error(`发行入口 ${label} 严禁引用 repo-root.json 或 DEV_LOCATOR_MISSING。`);
      }
      assertSafeRuntimeBundleImports(code, label);
      for (const marker of ['PLATFORM_UNSUPPORTED', 'WORKER_CONTEXT', 'NODE_UNSUPPORTED', 'SQLITE_UNAVAILABLE', '--plugin-root=', '--plugin-data=']) {
        if (!code.includes(marker)) {
          throw new Error(`发行入口 ${label} 缺少必要运行期守卫或参数标记：${marker}`);
        }
      }
    }

    return {
      ok: true,
      archiveName: expectedArchiveName,
      sumsName: expectedSumsName,
      sha256: actualSha,
      zipBytes: zipBuf.length,
      entryCount: entries.length,
      boardBytes: boardBuf.length,
      mcpBytes: Buffer.byteLength(mcpBundle, 'utf8'),
      sidecarBytes: Buffer.byteLength(sidecarBundle, 'utf8'),
      version: expectedVersion,
    };
  } finally {
    fs.rmSync(tmpExtract, { recursive: true, force: true });
  }
}

/**
 * 复用 buildStaticBundle 从干净暂存区装配同构单层 agy-overseer/ ZIP 与 .sha256，并立即执行 verifyReleaseArchive。
 */
export async function assembleRelease({
  repoRoot = REPO_ROOT,
  outDir = path.join(repoRoot, 'dist', 'release'),
  minify = true,
} = {}) {
  const versionCheck = checkVersionSync(repoRoot);
  if (!versionCheck.ok) {
    throw new Error(`版本一致性校验失败，已中止发行装配：\n- ${versionCheck.errors.join('\n- ')}`);
  }
  const version = versionCheck.version;
  const archiveName = `agy-overseer-v${version}-win-local.zip`;
  const sumsName = `${archiveName}.sha256`;
  fs.mkdirSync(outDir, { recursive: true });

  const stageRoot = fs.mkdtempSync(path.join(outDir, '.stage-'));
  const bundleStageDir = path.join(stageRoot, PLUGIN_NAME);

  try {
    await buildStaticBundle({
      repoRoot,
      bundleDir: bundleStageDir,
      minify,
      version,
    });

    const zipEntries = collectFilesRecursive(stageRoot);
    const zipBuf = buildZipBuffer(zipEntries);
    const zipPath = path.join(outDir, archiveName);
    const sumsPath = path.join(outDir, sumsName);
    const sha256 = sha256Buffer(zipBuf);

    fs.writeFileSync(zipPath, zipBuf);
    fs.writeFileSync(sumsPath, `${sha256}  ${archiveName}\n`, 'utf8');

    let verification;
    try {
      verification = verifyReleaseArchive({
        zipPath,
        sumsPath,
        expectedVersion: version,
      });
    } catch (err) {
      try { fs.unlinkSync(zipPath); } catch {}
      try { fs.unlinkSync(sumsPath); } catch {}
      throw err;
    }

    return {
      zipPath,
      sumsPath,
      archiveName,
      sumsName,
      sha256,
      zipBytes: zipBuf.length,
      boardBytes: verification.boardBytes,
      mcpBytes: verification.mcpBytes,
      sidecarBytes: verification.sidecarBytes,
      verification,
    };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true });
  }
}

const entryPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const selfPath = fileURLToPath(import.meta.url);
const isMain =
  entryPath.length > 0 &&
  (process.platform === 'win32'
    ? entryPath.toLowerCase() === selfPath.toLowerCase()
    : entryPath === selfPath);
if (isMain) {
  const result = await assembleRelease();
  process.stdout.write(
    `[release.mjs] 装配并验包完成：${result.archiveName} (${result.zipBytes} bytes, sha256=${result.sha256}, board=${result.boardBytes} bytes, run-mcp=${result.mcpBytes} bytes, run-sidecar=${result.sidecarBytes} bytes)\n`,
  );
}
