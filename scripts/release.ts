// scripts/release.ts — 13 文件纯静态插件包发行归档打包与严格 verifyReleaseArchive 校验流水线

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OVERSEER_VERSION,
  isPluginProfile,
  resolvePluginIdentity,
  type PluginProfile,
} from '@ovsr/protocol';
import { assembleRelease, REPO_ROOT } from './build.ts';
import {
  MAX_BOARD_HTML_BYTES,
  MAX_RUNTIME_BUNDLE_BYTES,
  RUNTIME_FORBIDDEN_TOKENS,
  RUNTIME_REQUIRED_TOKENS,
  assertRuntimeBundleCodeAst,
  evaluateBoardHtmlSizeAdvisory,
  type BoardHtmlSizeAdvisory,
} from './build-guards.ts';
import {
  FORBIDDEN_ARCHIVE_BASENAMES,
  FORBIDDEN_ARCHIVE_DIR_SEGMENTS,
  FORBIDDEN_README_TOKENS,
  MCP_SERVER_CONFIG_SPEC,
  PLUGIN_JSON_ALLOWED_KEYS,
  PLUGIN_METADATA,
  RELEASE_BUNDLE_FILES,
  type ReleaseBundleFile,
} from './bundle-manifest.ts';
import { checkVersionSync } from './version.ts';
import {
  DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES,
  DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES,
  readZipEntries,
  createZipFromDirectory,
  type ZipExtractedEntry,
} from './zip.ts';

const FORBIDDEN_DIR_SEGMENTS = new Set<string>(FORBIDDEN_ARCHIVE_DIR_SEGMENTS);
const FORBIDDEN_BASENAMES = new Set<string>(FORBIDDEN_ARCHIVE_BASENAMES);

const TEXT_SCAN_EXTENSIONS = new Set(['.md', '.mjs', '.js', '.json', '.html', '.txt']);
const TEXT_SCAN_BASENAMES = new Set(['LICENSE', 'NOTICE']);

export interface CreateReleaseArchiveOptions {
  readonly profile?: PluginProfile;
  readonly outDir?: string;
  readonly minify?: boolean;
  readonly repoRoot?: string;
  readonly verifyFn?: (options: VerifyReleaseArchiveOptions) => VerifyReleaseArchiveResult;
}

export interface CreateReleaseArchiveResult {
  readonly profile: PluginProfile;
  readonly pluginName: string;
  readonly version: string;
  readonly archiveName: string;
  readonly archivePath: string;
  readonly checksumPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly files: readonly string[];
  readonly boardHtmlAdvisory: BoardHtmlSizeAdvisory | null;
}

export interface VerifyReleaseArchiveOptions {
  readonly archivePath: string;
  readonly checksumPath?: string;
  readonly profile?: PluginProfile;
  readonly expectedVersion?: string;
  readonly homeDir?: string;
  /** 默认 true（对正式压缩归档输出膨胀速率/体量软告警，硬上限统一为 10 MiB）；传 false 跳过压缩软告警。 */
  readonly minified?: boolean;
  /** 可选软告警回调（触发膨胀速率或体量软告警时调用，不阻断验包）。 */
  readonly onWarning?: (advisory: BoardHtmlSizeAdvisory) => void;
}

export interface VerifyReleaseArchiveResult {
  readonly profile: PluginProfile;
  readonly pluginName: string;
  readonly version: string;
  readonly archiveName: string;
  readonly sha256: string;
  readonly files: readonly string[];
  readonly totalUncompressedBytes: number;
  readonly boardHtmlAdvisory: BoardHtmlSizeAdvisory | null;
}

export interface VerifyAndLoadReleaseArchiveResult extends VerifyReleaseArchiveResult {
  readonly fileBuffers: ReadonlyMap<ReleaseBundleFile, Buffer>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sha256Hex(data: Uint8Array): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function assertNoForbiddenArchivePath(entryName: string): void {
  const segments = entryName.split('/');
  const basename = segments[segments.length - 1] ?? '';
  const lowerBase = basename.toLowerCase();

  if (lowerBase.endsWith('.exe')) {
    throw new Error(`[release:verify] 归档严禁包含 .exe 文件：${entryName}`);
  }
  for (const seg of segments.slice(0, -1)) {
    if (FORBIDDEN_DIR_SEGMENTS.has(seg.toLowerCase())) {
      throw new Error(`[release:verify] 归档严禁包含目录段 ${seg}：${entryName}`);
    }
  }
  if (FORBIDDEN_BASENAMES.has(lowerBase)) {
    throw new Error(`[release:verify] 归档严禁包含禁用文件 ${basename}：${entryName}`);
  }
  if (lowerBase.includes('win-acl-check')) {
    throw new Error(`[release:verify] 归档严禁包含 win-acl-check 文件：${entryName}`);
  }
}

function shouldScanTextEntry(relPath: string): boolean {
  const base = path.posix.basename(relPath);
  if (TEXT_SCAN_BASENAMES.has(base)) return true;
  const ext = path.posix.extname(base).toLowerCase();
  return TEXT_SCAN_EXTENSIONS.has(ext);
}

function assertNoPathLeaks(relPath: string, content: string, homeDir: string): void {
  const normalized = content.replaceAll('\\', '/');
  const checks: Array<{ readonly label: string; readonly re: RegExp }> = [
    { label: '盘符 dev/repos 路径', re: /[A-Za-z]:\/+dev\/+repos(?=\/|$|[^A-Za-z0-9_-])/i },
    { label: 'W:/dev 路径', re: /(?:^|[^A-Za-z0-9_])W:\/+dev(?=\/|$|[^A-Za-z0-9_-])/i },
    { label: 'skills/codex-dispatch 路径', re: /skills\/+codex-dispatch/i },
    { label: 'Users/<用户名> 路径', re: /(?:^|[^A-Za-z0-9_])Users\/+[^\s/\\"'`<>|:;?*]+/i },
    { label: 'agent-install.md 引用', re: /agent-install\.md/i },
    { label: 'release-entry.md 引用', re: /release-entry\.md/i },
  ];

  const normalizedHome = homeDir.replaceAll('\\', '/').replace(/\/+$/, '');
  const homeSegments = normalizedHome.split(/\/+/).filter((seg) => seg.length > 0);
  if (homeSegments.length > 0) {
    const leadingSlash = normalizedHome.startsWith('/') ? '\\/+' : '';
    checks.push({
      label: '当前宿主主目录路径',
      re: new RegExp(`${leadingSlash}${homeSegments.map(escapeRegExp).join('\\/+')}`, 'i'),
    });
  }

  for (const check of checks) {
    if (check.re.test(normalized)) {
      throw new Error(`[release:verify] 文本路径泄漏扫描命中（${check.label}）：${relPath}`);
    }
  }
}

function validatePluginJsonContent(
  rawText: string,
  expectedPluginName: string,
  expectedVersion: string,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `[release:verify] plugin.json 非合法 JSON：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error('[release:verify] plugin.json 顶层必须为 JSON 对象。');
  }
  if (Object.prototype.hasOwnProperty.call(parsed, 'disabled')) {
    throw new Error('[release:verify] plugin.json 严禁包含 disabled 字段（即便为 false）。');
  }

  const keys = Object.keys(parsed).sort();
  const allowed = [...PLUGIN_JSON_ALLOWED_KEYS].sort();
  if (keys.length !== allowed.length || keys.some((k, idx) => k !== allowed[idx])) {
    throw new Error(
      `[release:verify] plugin.json 顶层键与 8 项规范白名单不一致。\n实际：${keys.join(', ')}\n期望：${allowed.join(', ')}`,
    );
  }

  if (parsed['name'] !== expectedPluginName) {
    throw new Error(
      `[release:verify] plugin.json name 不匹配：期望 ${expectedPluginName}，实际 ${String(parsed['name'])}`,
    );
  }
  if (typeof parsed['displayName'] !== 'string' || parsed['displayName'].trim().length === 0) {
    throw new Error('[release:verify] plugin.json displayName 必须为非空字符串。');
  }
  const expectedDescPrefix = `v${expectedVersion} `;
  if (
    typeof parsed['description'] !== 'string' ||
    !parsed['description'].startsWith(expectedDescPrefix)
  ) {
    throw new Error(
      `[release:verify] plugin.json description 必须以 "${expectedDescPrefix}" 开头。`,
    );
  }
  if (parsed['version'] !== expectedVersion) {
    throw new Error(
      `[release:verify] plugin.json version 不匹配：期望 ${expectedVersion}，实际 ${String(parsed['version'])}`,
    );
  }
  if (parsed['author'] !== PLUGIN_METADATA.author) {
    throw new Error(
      `[release:verify] plugin.json author 不匹配：期望 ${PLUGIN_METADATA.author}，实际 ${String(parsed['author'])}`,
    );
  }
  if (parsed['repository'] !== PLUGIN_METADATA.repository) {
    throw new Error(
      `[release:verify] plugin.json repository 不匹配：期望 ${PLUGIN_METADATA.repository}，实际 ${String(parsed['repository'])}`,
    );
  }
  if (parsed['homepage'] !== PLUGIN_METADATA.homepage) {
    throw new Error(
      `[release:verify] plugin.json homepage 不匹配：期望 ${PLUGIN_METADATA.homepage}，实际 ${String(parsed['homepage'])}`,
    );
  }

  const prompts = parsed['suggestedPrompts'];
  if (
    !Array.isArray(prompts) ||
    prompts.length < 1 ||
    prompts.length > 3 ||
    prompts.some((item) => typeof item !== 'string' || item.trim().length === 0)
  ) {
    throw new Error('[release:verify] plugin.json suggestedPrompts 必须为 1..3 项非空字符串数组。');
  }
}

function validateMcpConfigContent(rawText: string, expectedServerName: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `[release:verify] mcp_config.json 非合法 JSON：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed['mcpServers'])) {
    throw new Error('[release:verify] mcp_config.json 缺少合法 mcpServers 对象。');
  }
  const servers = parsed['mcpServers'];
  const serverKeys = Object.keys(servers);
  if (serverKeys.length !== 1 || serverKeys[0] !== expectedServerName) {
    throw new Error(
      `[release:verify] mcp_config.json mcpServers 仅允许包含唯一键 ${expectedServerName}，实际为：${serverKeys.join(', ')}`,
    );
  }

  const server = servers[expectedServerName];
  if (!isPlainObject(server)) {
    throw new Error(`[release:verify] mcp_config.json mcpServers.${expectedServerName} 必须为对象。`);
  }
  if (server['command'] !== MCP_SERVER_CONFIG_SPEC.command) {
    throw new Error(
      `[release:verify] mcp_config.json command 必须为 "${MCP_SERVER_CONFIG_SPEC.command}"，实际为：${String(server['command'])}`,
    );
  }
  const args = server['args'];
  if (
    !Array.isArray(args) ||
    args.length !== MCP_SERVER_CONFIG_SPEC.args.length ||
    args.some((arg, idx) => arg !== MCP_SERVER_CONFIG_SPEC.args[idx])
  ) {
    throw new Error(
      `[release:verify] mcp_config.json args 必须精确按序为 ${JSON.stringify(MCP_SERVER_CONFIG_SPEC.args)}，实际为：${JSON.stringify(args)}`,
    );
  }
  if (server['timeoutSeconds'] !== MCP_SERVER_CONFIG_SPEC.timeoutSeconds) {
    throw new Error(
      `[release:verify] mcp_config.json timeoutSeconds 必须为 ${MCP_SERVER_CONFIG_SPEC.timeoutSeconds}，实际为：${String(server['timeoutSeconds'])}`,
    );
  }

  const tools = server['tools'];
  if (!isPlainObject(tools)) {
    throw new Error('[release:verify] mcp_config.json 缺少 tools 配置。');
  }
  const toolKeys = Object.keys(tools).sort();
  const expectedToolKeys = [...MCP_SERVER_CONFIG_SPEC.backgroundTools].sort();
  if (
    toolKeys.length !== expectedToolKeys.length ||
    toolKeys.some((k, idx) => k !== expectedToolKeys[idx])
  ) {
    throw new Error(
      `[release:verify] mcp_config.json tools 必须恰含 overseer_wait 与 overseer_submit_wait，实际为：${toolKeys.join(', ')}`,
    );
  }
  for (const key of expectedToolKeys) {
    const cfg = tools[key];
    if (
      !isPlainObject(cfg) ||
      Object.keys(cfg).length !== 1 ||
      cfg['background'] !== 'always'
    ) {
      throw new Error(
        `[release:verify] mcp_config.json tools.${key} 必须为 { background: "always" }。`,
      );
    }
  }
}

/**
 * 单次读盘并严格校验发行 ZIP 与同名 .zip.sha256（完整落实 10 项发行归档与安全门禁），
 * 校验通过后直接返回内存中的精确 ${RELEASE_BUNDLE_FILES.length} 文件 Buffer 映射（零二次读盘）。
 */
export function verifyAndLoadReleaseArchive(
  options: VerifyReleaseArchiveOptions,
): VerifyAndLoadReleaseArchiveResult {
  const profile: PluginProfile = options.profile ?? 'release';
  const identity = resolvePluginIdentity(profile);
  const expectedVersion = options.expectedVersion ?? OVERSEER_VERSION;
  const expectedArchiveName = `${identity.pluginName}-v${expectedVersion}-win-local.zip`;
  const archivePath = path.resolve(options.archivePath);
  const checksumPath = path.resolve(options.checksumPath ?? `${archivePath}.sha256`);
  const homeDir = options.homeDir ?? os.homedir();

  // 1. 归档命名、同名 .zip.sha256 命名、文件类型与唯一行校验
  const expectedChecksumName = `${expectedArchiveName}.sha256`;
  if (path.basename(archivePath) !== expectedArchiveName) {
    throw new Error(
      `[release:verify] 归档文件名不匹配：期望 ${expectedArchiveName}，实际 ${path.basename(archivePath)}`,
    );
  }
  if (path.basename(checksumPath) !== expectedChecksumName) {
    throw new Error(
      `[release:verify] 校验摘要文件名不匹配：期望 ${expectedChecksumName}，实际 ${path.basename(checksumPath)}`,
    );
  }
  if (!fs.existsSync(archivePath) || !fs.lstatSync(archivePath).isFile()) {
    throw new Error(`[release:verify] 归档文件不存在或不是普通文件：${archivePath}`);
  }
  if (!fs.existsSync(checksumPath) || !fs.lstatSync(checksumPath).isFile()) {
    throw new Error(`[release:verify] 校验摘要文件不存在或不是普通文件：${checksumPath}`);
  }

  const checksumRaw = fs.readFileSync(checksumPath, 'utf8');
  const checksumMatch = /^([0-9a-f]{64})  ([^\r\n]+)\n$/.exec(checksumRaw);
  if (!checksumMatch) {
    throw new Error(
      '[release:verify] .zip.sha256 格式非法（必须为唯一行：<64位小写十六进制>  <归档文件名>\\n）。',
    );
  }
  const declaredSha256 = checksumMatch[1]!;
  const declaredName = checksumMatch[2]!;
  if (declaredName !== expectedArchiveName) {
    throw new Error(
      `[release:verify] .zip.sha256 归档文件名不匹配：期望 ${expectedArchiveName}，实际 ${declaredName}`,
    );
  }

  const zipBytes = fs.readFileSync(archivePath);
  const actualSha256 = sha256Hex(zipBytes);
  if (actualSha256 !== declaredSha256) {
    throw new Error(
      `[release:verify] SHA-256 摘要校验失败：期望 ${declaredSha256}，实际 ${actualSha256}`,
    );
  }

  // 2. ZIP32 完整结构/头一致性/无重复/无符号链接/32MiB 单项 & 64MiB 总计/CRC32 与长度核验
  const entries = readZipEntries(zipBytes, {
    maxEntryBytes: DEFAULT_MAX_ENTRY_UNCOMPRESSED_BYTES,
    maxTotalBytes: DEFAULT_MAX_TOTAL_UNCOMPRESSED_BYTES,
  });

  // 3 & 4. 显式拒绝禁止项 + 唯一顶层目录 <pluginName>/ + 精确白名单（RELEASE_BUNDLE_FILES）
  const rootPrefix = `${identity.pluginName}/`;
  const entryMap = new Map<string, ZipExtractedEntry>();
  let totalUncompressedBytes = 0;

  for (const entry of entries) {
    totalUncompressedBytes += entry.data.length;
    assertNoForbiddenArchivePath(entry.name);

    if (!entry.name.startsWith(rootPrefix)) {
      throw new Error(
        `[release:verify] 归档条目未归属唯一顶层目录 ${rootPrefix}：${entry.name}`,
      );
    }
    const relPath = entry.name.slice(rootPrefix.length);
    if (relPath.startsWith(rootPrefix)) {
      throw new Error(`[release:verify] 归档存在双层根目录嵌套：${entry.name}`);
    }
    entryMap.set(relPath, entry);
  }

  const actualFiles = [...entryMap.keys()].sort();
  const expectedFiles = [...RELEASE_BUNDLE_FILES].sort();
  if (
    actualFiles.length !== expectedFiles.length ||
    actualFiles.some((file, idx) => file !== expectedFiles[idx])
  ) {
    const missing = expectedFiles.filter((f) => !entryMap.has(f));
    const extra = actualFiles.filter((f) => !expectedFiles.includes(f as (typeof RELEASE_BUNDLE_FILES)[number]));
    throw new Error(
      `[release:verify] 归档文件集合与 ${RELEASE_BUNDLE_FILES.length} 文件白名单不精确相等。缺失：[${missing.join(', ')}]；多余：[${extra.join(', ')}]`,
    );
  }

  // 5. 全文本路径泄漏扫描
  for (const [relPath, entry] of entryMap.entries()) {
    if (shouldScanTextEntry(relPath)) {
      assertNoPathLeaks(relPath, entry.data.toString('utf8'), homeDir);
    }
  }

  // 6. plugin.json 严格校验
  validatePluginJsonContent(
    entryMap.get('plugin.json')!.data.toString('utf8'),
    identity.pluginName,
    expectedVersion,
  );

  // 7. mcp_config.json 严格校验
  validateMcpConfigContent(
    entryMap.get('mcp_config.json')!.data.toString('utf8'),
    identity.mcpServerName,
  );

  // 8. dist/board.html 通用硬上限（< 10 MiB）+ 压缩归档非阻塞膨胀速率软告警 & README.md 禁用开发期令牌
  const boardBytes = entryMap.get('dist/board.html')!.data.length;
  if (boardBytes <= 0 || boardBytes >= MAX_BOARD_HTML_BYTES) {
    throw new Error(
      `[release:verify] dist/board.html 体积非法：${boardBytes} bytes（要求 0 < bytes < ${MAX_BOARD_HTML_BYTES}）。`,
    );
  }
  const minified = options.minified ?? true;
  const boardHtmlAdvisory = minified ? evaluateBoardHtmlSizeAdvisory(boardBytes) : null;
  if (boardHtmlAdvisory?.level === 'warn') {
    options.onWarning?.(boardHtmlAdvisory);
  }

  const readmeText = entryMap.get('README.md')!.data.toString('utf8');
  for (const badToken of FORBIDDEN_README_TOKENS) {
    if (readmeText.includes(badToken)) {
      throw new Error(`[release:verify] 随包 README.md 包含禁用开发期令牌：${badToken}`);
    }
  }

  // 9. 双运行入口体积、令牌与安全导入 AST 重复断言
  const mcpCode = entryMap.get('runtime/run-mcp.mjs')!.data.toString('utf8');
  assertRuntimeBundleCodeAst('run-mcp.mjs', mcpCode, {
    forbidAllSqlite: true,
    forbidStaticSqlite: true,
    maxBytes: MAX_RUNTIME_BUNDLE_BYTES,
    requiredTokens: RUNTIME_REQUIRED_TOKENS,
    forbiddenTokens: RUNTIME_FORBIDDEN_TOKENS,
  });

  const sidecarCode = entryMap.get('runtime/run-sidecar.mjs')!.data.toString('utf8');
  assertRuntimeBundleCodeAst('run-sidecar.mjs', sidecarCode, {
    forbidAllSqlite: false,
    forbidStaticSqlite: true,
    maxBytes: MAX_RUNTIME_BUNDLE_BYTES,
    requiredTokens: RUNTIME_REQUIRED_TOKENS,
    forbiddenTokens: RUNTIME_FORBIDDEN_TOKENS,
  });

  const fileBuffers = new Map<ReleaseBundleFile, Buffer>();
  for (const relPath of RELEASE_BUNDLE_FILES) {
    const entry = entryMap.get(relPath)!;
    fileBuffers.set(relPath, Buffer.from(entry.data));
  }

  return {
    profile,
    pluginName: identity.pluginName,
    version: expectedVersion,
    archiveName: expectedArchiveName,
    sha256: actualSha256,
    files: actualFiles,
    totalUncompressedBytes,
    boardHtmlAdvisory,
    fileBuffers,
  };
}

/**
 * 严格校验发行 ZIP 与同名 .zip.sha256（对外形状不包含 fileBuffers，内部委托 verifyAndLoadReleaseArchive）。
 */
export function verifyReleaseArchive(
  options: VerifyReleaseArchiveOptions,
): VerifyReleaseArchiveResult {
  const { fileBuffers: _fileBuffers, ...result } = verifyAndLoadReleaseArchive(options);
  return result;
}

/**
 * 构建完整纯静态包（RELEASE_BUNDLE_FILES）、确定性打包为单卷 ZIP32 与 .zip.sha256，并立即执行 verifyReleaseArchive；
 * 验包失败立即删除本次生成的 .zip 与 .zip.sha256，finally 始终清理临时暂存目录。
 */
export async function createReleaseArchive(
  options: CreateReleaseArchiveOptions = {},
): Promise<CreateReleaseArchiveResult> {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const sync = checkVersionSync(repoRoot);

  const profile: PluginProfile = options.profile ?? 'release';
  const identity = resolvePluginIdentity(profile);
  const version = sync.version;
  const outDir = path.resolve(options.outDir ?? path.join(repoRoot, 'dist', 'release'));
  const archiveName = `${identity.pluginName}-v${version}-win-local.zip`;
  const archivePath = path.join(outDir, archiveName);
  const checksumPath = `${archivePath}.sha256`;
  const verifyFn = options.verifyFn ?? verifyReleaseArchive;

  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), `ovsr-release-stage-${profile}-`));
  let wroteArchive = false;
  let wroteChecksum = false;

  try {
    const bundleTargetDir = path.join(stagingRoot, identity.pluginName);
    const minify = options.minify ?? true;
    await assembleRelease({
      profile,
      minify,
      targetDir: bundleTargetDir,
      repoRoot,
    });

    fs.mkdirSync(outDir, { recursive: true });
    const zipBuffer = createZipFromDirectory(bundleTargetDir, identity.pluginName, archivePath);
    wroteArchive = true;

    const digest = sha256Hex(zipBuffer);
    fs.writeFileSync(checksumPath, `${digest}  ${archiveName}\n`, 'utf8');
    wroteChecksum = true;

    const verified = verifyFn({
      archivePath,
      checksumPath,
      profile,
      expectedVersion: version,
      minified: minify,
    });

    return {
      profile,
      pluginName: identity.pluginName,
      version,
      archiveName,
      archivePath,
      checksumPath,
      sha256: verified.sha256,
      bytes: zipBuffer.length,
      files: verified.files,
      boardHtmlAdvisory: verified.boardHtmlAdvisory,
    };
  } catch (err) {
    if (wroteArchive && fs.existsSync(archivePath)) {
      fs.rmSync(archivePath, { force: true });
    }
    if (wroteChecksum && fs.existsSync(checksumPath)) {
      fs.rmSync(checksumPath, { force: true });
    }
    throw err;
  } finally {
    if (fs.existsSync(stagingRoot)) {
      fs.rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}

export function parseReleaseCliOptions(argv: readonly string[]): CreateReleaseArchiveOptions {
  let profile: PluginProfile = 'release';
  let outDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--profile' && i + 1 < argv.length) {
      const value = argv[i + 1];
      if (!isPluginProfile(value)) {
        throw new Error(`无效的 --profile 值：${String(value)}`);
      }
      profile = value;
      i += 1;
    } else if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length);
      if (!isPluginProfile(value)) {
        throw new Error(`无效的 --profile 值：${value}`);
      }
      profile = value;
    } else if (arg === '--out-dir' && i + 1 < argv.length) {
      outDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--out-dir=')) {
      outDir = arg.slice('--out-dir='.length);
    } else if (arg.startsWith('-')) {
      throw new Error(`不支持的命令行参数：${arg}`);
    }
  }

  return { profile, outDir };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const options = parseReleaseCliOptions(process.argv.slice(2));
  const result = await createReleaseArchive(options);
  console.log(
    `[release] OK profile=${result.profile} | ${result.archiveName} (${result.bytes}B) | sha256=${result.sha256}`,
  );
  if (result.boardHtmlAdvisory?.level === 'warn' && result.boardHtmlAdvisory.message) {
    console.warn(result.boardHtmlAdvisory.message);
  }
}
