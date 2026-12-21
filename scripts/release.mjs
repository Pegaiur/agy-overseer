// scripts/release.mjs — 同构纯静态单层 ZIP 发行装配与验包流水线（与 dist/agy-overseer/ 完全同构，输出 .zip 与 .sha256）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { OVERSEER_VERSION } from '../src/shared/contract.mjs';
import {
  assertSafeRuntimeBundleImports,
  buildBundledReadme,
  buildStaticBundle,
} from './build.mjs';
import { PLUGIN_NAME, STATIC_BUNDLE_FILES } from './lib/common.mjs';
import { checkVersionSync } from './version.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MAX_BOARD_BYTES = 10 * 1024 * 1024;
const MAX_ENTRY_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;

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

// ── 纯 Node 确定性 ZIP 写入与读取（UTF-8 文件名、无外部命令依赖）──────────────

const CRC32_TABLE = (() => {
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

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  // 确定性排序，DOS 时间固定为 2026-01-01 00:00:00
  const sorted = [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = entry.data;
    const checksum = crc32(rawBuf);
    const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawBuf.length;
    const compBuf = useDeflate ? deflated : rawBuf;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(compBuf.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra len
    localParts.push(lfh, nameBuf, compBuf);

    // Central directory header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x0314, 4); // version made by (Unix 2.0)
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(compBuf.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra len
    cdh.writeUInt16LE(0, 32); // comment len
    cdh.writeUInt16LE(0, 34); // disk start
    cdh.writeUInt16LE(0, 36); // internal attrs
    cdh.writeUInt32LE((0o100644 << 16) >>> 0, 38); // regular file external attrs
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function readZipEntries(zipBuf) {
  if (zipBuf.length < 22) {
    throw new Error('ZIP 归档过小或损坏。');
  }
  if (zipBuf.readUInt32LE(0) !== 0x04034b50) {
    throw new Error('ZIP 归档缺少有效本地文件头签名（PK\\x03\\x04）。');
  }
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('ZIP 归档缺少中央目录结束记录（EOCD）。');
  }

  const diskNum = zipBuf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = zipBuf.readUInt16LE(eocdOffset + 6);
  const diskEntries = zipBuf.readUInt16LE(eocdOffset + 8);
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const eocdCommentLen = zipBuf.readUInt16LE(eocdOffset + 20);

  if (eocdOffset + 22 + eocdCommentLen !== zipBuf.length) {
    throw new Error('ZIP 归档 EOCD 注释长度或尾部字节不一致。');
  }
  if (diskNum !== 0 || cdStartDisk !== 0) {
    throw new Error('ZIP32 归档不允许分卷磁盘号非零。');
  }
  if (diskEntries === 0xffff || totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error('不支持 ZIP64 归档格式。');
  }
  if (diskEntries !== totalEntries) {
    throw new Error('ZIP 归档中央目录条数记录不一致。');
  }
  if (cdOffset + cdSize !== eocdOffset) {
    throw new Error('ZIP 归档中央目录结束偏移与 EOCD 不一致。');
  }

  const entries = [];
  const seenLower = new Set();
  let totalUncompressed = 0;
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdEnd || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('ZIP 归档中央目录条目损坏。');
    }
    const versionMadeBy = zipBuf.readUInt16LE(pos + 4);
    const flags = zipBuf.readUInt16LE(pos + 8);
    const method = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const entryDiskStart = zipBuf.readUInt16LE(pos + 34);
    const extAttrs = zipBuf.readUInt32LE(pos + 38);
    const localHeaderOffset = zipBuf.readUInt32LE(pos + 42);

    const entryEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (entryEnd > cdEnd) {
      throw new Error('ZIP 归档中央目录变长字段越界。');
    }
    if (entryDiskStart !== 0) {
      throw new Error('ZIP32 归档中央目录条目磁盘号必须为 0。');
    }

    const cdNameBuf = zipBuf.subarray(pos + 46, pos + 46 + nameLen);
    const name = cdNameBuf.toString('utf8');
    pos = entryEnd;

    if (
      !name ||
      name.includes('\0') ||
      name.includes('\\') ||
      name.startsWith('/') ||
      /^[A-Za-z]:/.test(name) ||
      name.includes(':') ||
      name.split('/').some((seg) => seg === '..' || seg === '.' || (seg.length === 0 && !name.endsWith('/')))
    ) {
      throw new Error(`ZIP 包含非法路径条目：${name}`);
    }
    const lower = name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`ZIP 包含大小写重复条目：${name}`);
    }
    seenLower.add(lower);

    const madeByUnix = (versionMadeBy >>> 8) === 3;
    if (madeByUnix && ((extAttrs >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`ZIP 包含禁止的符号链接条目：${name}`);
    }

    if (uncompSize > MAX_ENTRY_UNCOMPRESSED_BYTES) {
      throw new Error(`ZIP 条目解压体积超限：${name}`);
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error('ZIP 总解压体积超限。');
    }

    if (localHeaderOffset + 30 > cdOffset || zipBuf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`ZIP 本地文件头损坏：${name}`);
    }
    const lFlags = zipBuf.readUInt16LE(localHeaderOffset + 6);
    const lMethod = zipBuf.readUInt16LE(localHeaderOffset + 8);
    const lCrc = zipBuf.readUInt32LE(localHeaderOffset + 14);
    const lCompSize = zipBuf.readUInt32LE(localHeaderOffset + 18);
    const lUncompSize = zipBuf.readUInt32LE(localHeaderOffset + 22);
    const lNameLen = zipBuf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = zipBuf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > cdOffset) {
      throw new Error(`ZIP 条目数据越界：${name}`);
    }
    const lNameBuf = zipBuf.subarray(localHeaderOffset + 30, localHeaderOffset + 30 + lNameLen);
    if (!cdNameBuf.equals(lNameBuf)) {
      throw new Error(`ZIP 本地文件头与中央目录文件名不一致：${name}`);
    }
    if (
      lFlags !== flags ||
      lMethod !== method ||
      lCrc !== expectedCrc ||
      lCompSize !== compSize ||
      lUncompSize !== uncompSize
    ) {
      throw new Error(`ZIP 本地文件头与中央目录元信息不一致：${name}`);
    }

    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    let data;
    if (method === 0) {
      data = Buffer.from(compData);
    } else if (method === 8) {
      data = zlib.inflateRawSync(compData, { maxOutputLength: MAX_ENTRY_UNCOMPRESSED_BYTES });
    } else {
      throw new Error(`ZIP 使用了不支持的压缩方法 ${method}：${name}`);
    }
    if (data.length !== uncompSize || crc32(data) !== expectedCrc) {
      throw new Error(`ZIP 条目 CRC 或体积校验失败：${name}`);
    }
    entries.push({ name, data });
  }
  if (pos !== cdEnd) {
    throw new Error('ZIP 归档中央目录遍历终点不一致。');
  }
  return entries;
}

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
