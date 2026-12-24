// scripts/build.ts — 零正则 Hack 静态构建与 11 文件纯静态单层插件包原子装配

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import {
  OVERSEER_VERSION,
  isPluginProfile,
  resolvePluginIdentity,
  type PluginProfile,
} from '@ovsr/protocol';
import {
  MAX_BOARD_HTML_BYTES,
  MAX_RUNTIME_BUNDLE_BYTES,
  RUNTIME_FORBIDDEN_TOKENS,
  RUNTIME_REQUIRED_TOKENS,
  assertBoardHtmlIsolation,
  assertNodeBundleIsolation,
  normalizePosix,
} from './build-guards.ts';
import {
  FORBIDDEN_BUNDLE_PATHS,
  PLUGIN_JSON_ALLOWED_KEYS,
  RELEASE_BUNDLE_FILES,
} from './bundle-manifest.ts';
import { checkVersionSync } from './version.ts';

export {
  MAX_BOARD_HTML_BYTES,
  MAX_RUNTIME_BUNDLE_BYTES,
  assertBoardHtmlIsolation,
  assertNodeBundleIsolation,
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');

const FORBIDDEN_README_TOKENS = Object.freeze([
  'reload-dev',
  'scripts/live',
  'dev-temp/',
] as const);

export interface BuildOptions {
  readonly profile?: PluginProfile;
  readonly outDir?: string;
  readonly minify?: boolean;
  readonly assembleBundle?: boolean;
}

export interface BuildArtifacts {
  readonly profile: PluginProfile;
  readonly mcpBundlePath: string;
  readonly sidecarBundlePath: string;
  readonly boardHtmlPath: string;
  readonly bundleDir: string;
  readonly bundleFiles: readonly string[];
  readonly mcpBytes: number;
  readonly sidecarBytes: number;
  readonly boardHtmlBytes: number;
}

export interface AssembleReleaseOptions {
  readonly profile?: PluginProfile;
  readonly targetDir?: string;
  readonly minify?: boolean;
  readonly repoRoot?: string;
}

export interface AssembleReleaseResult {
  readonly profile: PluginProfile;
  readonly pluginName: string;
  readonly targetDir: string;
  readonly files: readonly string[];
  readonly mcpBytes: number;
  readonly sidecarBytes: number;
  readonly boardHtmlBytes: number;
}

function escapeInlineTagClose(text: string): string {
  return text.replace(/<\/(script|style)/gi, '<\\/$1');
}

function buildBoardHtmlDocument(profile: PluginProfile, cssText: string, jsCode: string): string {
  const identity = resolvePluginIdentity(profile);
  const safeCss = escapeInlineTagClose(cssText.trim());
  const safeJs = escapeInlineTagClose(jsCode.trim());
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1">',
    `  <title>${identity.displayName} v${OVERSEER_VERSION}</title>`,
    `  <style>\n${safeCss}\n  </style>`,
    '</head>',
    '<body>',
    `  <main id="overseer-root" data-profile="${profile}" data-resource-uri="${identity.boardResourceUri}"></main>`,
    `  <script>\n${safeJs}\n  </script>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** 生成按 profile 规范化的 plugin.json 内容（仅含 8 个规范顶层键，严禁 disabled）。 */
export function buildPluginJson(profile: PluginProfile): Record<string, unknown> {
  const identity = resolvePluginIdentity(profile);
  const isNext = profile === 'next';
  const manifest: Record<string, unknown> = {
    name: identity.pluginName,
    displayName: identity.displayName,
    description: isNext
      ? `v${OVERSEER_VERSION} Multi-agent heterogeneous orchestration plugin for Antigravity Desktop (clean-room next channel).`
      : `v${OVERSEER_VERSION} Multi-agent heterogeneous orchestration plugin for Antigravity Desktop.`,
    version: OVERSEER_VERSION,
    author: 'Pegaiur',
    homepage: 'https://github.com/Pegaiur/agy-overseer#readme',
    repository: 'https://github.com/Pegaiur/agy-overseer',
    suggestedPrompts: [
      '打开 AGY Overseer 协作看板查看当前运行与待决策任务',
      '发起一个多席盲审协作（review_loop）审查当前工作区改动',
      '并行咨询多个异构 Worker 并汇总结论',
    ],
  };

  const keys = Object.keys(manifest);
  const allowed = new Set<string>(PLUGIN_JSON_ALLOWED_KEYS);
  if (keys.length !== allowed.size || keys.some((k) => !allowed.has(k))) {
    throw new Error('[build:plugin.json] 顶层键集合偏离 8 项规范键白名单。');
  }
  return manifest;
}

/** 生成按 profile 规范化的 mcp_config.json 内容。 */
export function buildMcpConfigJson(profile: PluginProfile): Record<string, unknown> {
  const identity = resolvePluginIdentity(profile);
  return {
    mcpServers: {
      [identity.mcpServerName]: {
        command: 'node',
        args: [
          '${PLUGIN_ROOT}/runtime/run-mcp.mjs',
          '--plugin-root=${PLUGIN_ROOT}',
          '--plugin-data=${PLUGIN_DATA}',
        ],
        timeoutSeconds: 660,
        tools: {
          overseer_wait: {
            background: 'always',
          },
          overseer_submit_wait: {
            background: 'always',
          },
        },
      },
    },
  };
}

/** 生成随包 README.md（纯净终端用户说明，严禁包含开发期脚本或本机路径）。 */
export function buildBundledReadme(profile: PluginProfile = 'release'): string {
  const identity = resolvePluginIdentity(profile);
  const readme = [
    `# ${identity.displayName} v${OVERSEER_VERSION}`,
    '',
    '面向 Antigravity Desktop 的多代理异构协作插件纯静态发行包（服务端运行期零 `node_modules`，仅依赖 Node.js `>=22.13.0` 内置模块）。',
    '',
    '## 目录清单（11 文件单层静态包）',
    '',
    '- `plugin.json` / `mcp_config.json`：插件声明与 MCP Server 配置',
    '- `rules/AGENTS.md`：协作红线规则',
    '- `skills/overseer/SKILL.md` / `skills/overseer/workers-config.md`：协作技能与 Workers v2 配置参考',
    '- `runtime/run-mcp.mjs` / `runtime/run-sidecar.mjs`：零外部依赖自包含 ESM 运行入口',
    '- `dist/board.html`：纯浏览器零框架只读协作看板（MCP App）',
    '- `README.md` / `LICENSE` / `NOTICE`：使用说明、许可证与第三方声明',
    '',
    '## 运行要求',
    '',
    '- Node.js `>= 22.13.0`（支持内置 SQLite 与 ESM）',
    `- MCP Server 标识：\`${identity.mcpServerName}\``,
    `- 看板资源 URI：\`${identity.boardResourceUri}\``,
    '',
    '## 安全与协作约定',
    '',
    '- 目录访问、文件读写与工具审批归宿主 Harness；插件仅负责并发竞态控制、账本状态真实性、防递归与本地 IPC 防串台。',
    '- 写请求发出后若遇断线或超时，请先调用 `overseer_query` 核实账本状态，切勿盲目重复提交。',
    '',
  ].join('\n');

  for (const token of FORBIDDEN_README_TOKENS) {
    if (readme.includes(token)) {
      throw new Error(`[build:README.md] 随包 README 包含禁用开发期令牌：${token}`);
    }
  }
  return readme;
}

/** 生成按 profile 匹配的随包 rules/AGENTS.md（release 通道纯净无 next 通道示例，next 沿用 plugin/rules/AGENTS.md）。 */
export function buildBundledRulesAgents(
  profile: PluginProfile = 'release',
  repoRoot: string = REPO_ROOT,
): string {
  if (profile === 'next') {
    const sourcePath = path.join(repoRoot, 'plugin', 'rules', 'AGENTS.md');
    const lstat = fs.lstatSync(sourcePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error(`[build:rules/AGENTS.md] 源文件必须为普通文件且不得为符号链接：${sourcePath}`);
    }
    return fs.readFileSync(sourcePath, 'utf8');
  }

  const identity = resolvePluginIdentity(profile);
  return [
    `# ${identity.displayName} — 协作与运行规则`,
    '',
    '- **纯竞态内核与防滑向 Orca 红线**：目录访问、文件读写与工具审批归宿主 Harness；插件仅守并发竞态、状态真实性、防递归与本地 IPC 防串台，严禁扩展为通用命令透传器、PTY 终端或自动 `git merge/push` 编排器。',
    '- **查账、等待与写后核实**：查进度直接用 `overseer_query` 或 `overseer_open_board`，等结果用 `overseer_submit_wait`/`overseer_wait`（禁定时/轮询；`waiting` 映射 `awaiting_human` 附精简 `exit` 与 `unresolvedRunIds`）。每次写操作用唯一 `requestId`（禁 `salon.` 前缀）；写后遇 `WRITE_UNCERTAIN` 先查 `query(view:"request")`，严禁盲目重投。',
    '- **并发与 worktree 授权**：只读并行，同检出写冲突返 `BUSY`；新建 `worktree` 须经用户明确授权（非本轮点名且无风险时调 `ask_question` 且必含等待避让），严禁静默建树、清理、合并或推送；既有工作树可经 `workspace.mode="reuse"` 重挂返工。',
    '- **委托控制、盲审与收尾**：协作统一经 `overseer_case`（`single`/`consult`/`review_loop`/`salon`）按 `expectedRevision` 续停结与 `release`；出点分 4 类（`converged`/`needs_ruling`/`fault`/`interrupted`），歧义出点须按 `suggestedActions` 显式传 `next` 或 `close`。盲审齐卷广播前禁剧透与临时互通；`unknown` 遗留占位确认停稳后按原 `runId` 显式 `release`。',
    `- **驱动策略与单飞隔离**：\`codex-gpt\` 在 \`single\` 与普通非盲 \`consult\` 默认 \`ephemeral: true\`（需核实续聊显式传 \`ephemeral: false\`），\`salon\` 与作者主线程默认持久，强制隔离轮恒为临时；Hermes 缺失 CLI 时诚实披露 \`available: false\`。单飞运行使用独立 \`PLUGIN_DATA\`、\`${identity.mcpServerName}\` 与 \`%TEMP%\\${identity.worktreeDirName}\`，Worker 严禁递归派单。`,
    '',
  ].join('\n');
}

interface CompiledStaticOutputs {
  readonly mcpCode: string;
  readonly sidecarCode: string;
  readonly boardHtml: string;
  readonly mcpBytes: number;
  readonly sidecarBytes: number;
  readonly boardHtmlBytes: number;
}

async function compileStaticOutputs(
  profile: PluginProfile,
  minify: boolean,
  repoRoot: string,
): Promise<CompiledStaticOutputs> {
  const commonNodeBuild = {
    bundle: true as const,
    format: 'esm' as const,
    platform: 'node' as const,
    target: 'node22',
    minify,
    write: false as const,
    metafile: true as const,
    external: ['node:*'],
    define: {
      __OVSR_BUILD_PROFILE__: JSON.stringify(profile),
      __OVSR_BUILD_MODE__: JSON.stringify('bundle'),
    },
  };

  const mcpResult = await esbuild.build({
    ...commonNodeBuild,
    entryPoints: [path.join(repoRoot, 'packages', 'mcp', 'src', 'bin.ts')],
  });
  const mcpCode = mcpResult.outputFiles[0]?.text ?? '';
  assertNodeBundleIsolation('run-mcp.mjs', mcpResult.metafile, mcpCode, {
    forbiddenPackages: ['store', 'drivers', 'sidecar', 'ui'],
    requiredInputs: ['packages/mcp/src/peer-server.ts'],
    forbidAllSqlite: true,
    forbidStaticSqlite: true,
    maxBytes: MAX_RUNTIME_BUNDLE_BYTES,
    requiredTokens: RUNTIME_REQUIRED_TOKENS,
    forbiddenTokens: RUNTIME_FORBIDDEN_TOKENS,
  });

  const sidecarResult = await esbuild.build({
    ...commonNodeBuild,
    entryPoints: [path.join(repoRoot, 'packages', 'sidecar', 'src', 'bin.ts')],
  });
  const sidecarCode = sidecarResult.outputFiles[0]?.text ?? '';
  assertNodeBundleIsolation('run-sidecar.mjs', sidecarResult.metafile, sidecarCode, {
    forbiddenPackages: ['mcp', 'ui'],
    requiredInputs: [
      'packages/drivers/src/agy-acp.ts',
      'packages/drivers/src/codex-gpt.ts',
      'packages/drivers/src/hermes-acp.ts',
      'packages/drivers/src/worktrees.ts',
      'packages/drivers/src/source-context.ts',
    ],
    forbidAllSqlite: false,
    forbidStaticSqlite: true,
    maxBytes: MAX_RUNTIME_BUNDLE_BYTES,
    requiredTokens: RUNTIME_REQUIRED_TOKENS,
    forbiddenTokens: RUNTIME_FORBIDDEN_TOKENS,
  });

  const uiResult = await esbuild.build({
    entryPoints: [path.join(repoRoot, 'packages', 'ui', 'src', 'boot.ts')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    minify,
    write: false,
    metafile: true,
    define: {
      __OVSR_BUILD_PROFILE__: JSON.stringify(profile),
    },
  });
  const uiJsOutput = uiResult.outputFiles[0];
  if (!uiJsOutput) {
    throw new Error('[build:board.html] esbuild 未生成浏览器脚本输出。');
  }
  const cssText = fs.readFileSync(
    path.join(repoRoot, 'packages', 'ui', 'src', 'board.css'),
    'utf8',
  );
  const boardHtml = buildBoardHtmlDocument(profile, cssText, uiJsOutput.text);
  assertBoardHtmlIsolation(boardHtml, uiJsOutput.text, cssText, uiResult.metafile);

  return {
    mcpCode,
    sidecarCode,
    boardHtml,
    mcpBytes: Buffer.byteLength(mcpCode, 'utf8'),
    sidecarBytes: Buffer.byteLength(sidecarCode, 'utf8'),
    boardHtmlBytes: Buffer.byteLength(boardHtml, 'utf8'),
  };
}

function collectFilesCheckingSymlinks(rootDir: string, currentDir: string = rootDir): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(currentDir)) {
    const full = path.join(currentDir, entry);
    const lstat = fs.lstatSync(full);
    if (lstat.isSymbolicLink()) {
      throw new Error(`[build:staging] 静态包严禁包含符号链接：${full}`);
    }
    if (lstat.isDirectory()) {
      files.push(...collectFilesCheckingSymlinks(rootDir, full));
    } else if (lstat.isFile()) {
      files.push(normalizePosix(path.relative(rootDir, full)));
    } else {
      throw new Error(`[build:staging] 发现非法文件类型：${full}`);
    }
  }
  return files.sort();
}

function writeStagedFile(stagingDir: string, relPath: string, content: string | Buffer): void {
  const full = path.join(stagingDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function copyStagedSourceFile(stagingDir: string, relPath: string, sourcePath: string): void {
  const lstat = fs.lstatSync(sourcePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`[build:staging] 源文件必须为普通文件且不得为符号链接：${sourcePath}`);
  }
  const full = path.join(stagingDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.copyFileSync(sourcePath, full);
}

/** 在同卷暂存目录构建完整 11 文件静态包、核验无符号链接且文件集合精确相等后原子 rename 切换（失败回滚旧目录）。 */
function assembleBundleAtomically(
  profile: PluginProfile,
  targetDir: string,
  outputs: CompiledStaticOutputs,
  repoRoot: string,
): readonly string[] {
  const resolvedTarget = path.resolve(targetDir);
  const parentDir = path.dirname(resolvedTarget);
  fs.mkdirSync(parentDir, { recursive: true });

  const suffix = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const stagingDir = path.join(parentDir, `.staging-${path.basename(resolvedTarget)}-${suffix}`);
  const backupDir = path.join(parentDir, `.backup-${path.basename(resolvedTarget)}-${suffix}`);

  try {
    fs.mkdirSync(stagingDir, { recursive: true });

    writeStagedFile(stagingDir, 'plugin.json', `${JSON.stringify(buildPluginJson(profile), null, 2)}\n`);
    writeStagedFile(stagingDir, 'mcp_config.json', `${JSON.stringify(buildMcpConfigJson(profile), null, 2)}\n`);
    writeStagedFile(stagingDir, 'rules/AGENTS.md', buildBundledRulesAgents(profile, repoRoot));
    copyStagedSourceFile(
      stagingDir,
      'skills/overseer/SKILL.md',
      path.join(repoRoot, 'plugin', 'skills', 'overseer', 'SKILL.md'),
    );
    copyStagedSourceFile(
      stagingDir,
      'skills/overseer/workers-config.md',
      path.join(repoRoot, 'plugin', 'skills', 'overseer', 'workers-config.md'),
    );
    writeStagedFile(stagingDir, 'dist/board.html', outputs.boardHtml);
    writeStagedFile(stagingDir, 'runtime/run-mcp.mjs', outputs.mcpCode);
    writeStagedFile(stagingDir, 'runtime/run-sidecar.mjs', outputs.sidecarCode);
    writeStagedFile(stagingDir, 'README.md', buildBundledReadme(profile));
    copyStagedSourceFile(stagingDir, 'LICENSE', path.join(repoRoot, 'LICENSE'));
    copyStagedSourceFile(stagingDir, 'NOTICE', path.join(repoRoot, 'NOTICE'));

    for (const forbidden of FORBIDDEN_BUNDLE_PATHS) {
      if (fs.existsSync(path.join(stagingDir, forbidden))) {
        throw new Error(`[build:staging] 命中禁用路径：${forbidden}`);
      }
    }
    const actualFiles = collectFilesCheckingSymlinks(stagingDir);
    const expectedFiles = [...RELEASE_BUNDLE_FILES].sort();
    if (
      actualFiles.length !== expectedFiles.length ||
      actualFiles.some((f, idx) => f !== expectedFiles[idx])
    ) {
      throw new Error(
        `[build:staging] 静态包文件集合与 11 文件白名单不相等。\n实际：${actualFiles.join(', ')}\n期望：${expectedFiles.join(', ')}`,
      );
    }

    const hadTarget = fs.existsSync(resolvedTarget);
    if (hadTarget) {
      fs.renameSync(resolvedTarget, backupDir);
    }
    try {
      fs.renameSync(stagingDir, resolvedTarget);
    } catch (swapErr) {
      if (hadTarget && fs.existsSync(backupDir) && !fs.existsSync(resolvedTarget)) {
        try {
          fs.renameSync(backupDir, resolvedTarget);
        } catch {
          // 尽力恢复旧目录
        }
      }
      throw swapErr;
    }

    if (hadTarget && fs.existsSync(backupDir)) {
      fs.rmSync(backupDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    return actualFiles;
  } finally {
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
}

/** 独立装配 11 文件纯静态单层插件包（入口先执行 checkVersionSync，发行默认开启压缩）。 */
export async function assembleRelease(
  options: AssembleReleaseOptions = {},
): Promise<AssembleReleaseResult> {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  checkVersionSync(repoRoot);

  const profile: PluginProfile = options.profile ?? 'release';
  const identity = resolvePluginIdentity(profile);
  const minify = options.minify ?? true;
  const targetDir = path.resolve(
    options.targetDir ?? path.join(repoRoot, 'dist', identity.pluginName),
  );

  const outputs = await compileStaticOutputs(profile, minify, repoRoot);
  const files = assembleBundleAtomically(profile, targetDir, outputs, repoRoot);

  return {
    profile,
    pluginName: identity.pluginName,
    targetDir,
    files,
    mcpBytes: outputs.mcpBytes,
    sidecarBytes: outputs.sidecarBytes,
    boardHtmlBytes: outputs.boardHtmlBytes,
  };
}

/** 构建运行入口与看板单文件，并同步在 dist/<pluginName>/ 原子装配完整 11 文件单层静态包。 */
export async function buildAll(options: BuildOptions = {}): Promise<BuildArtifacts> {
  checkVersionSync(REPO_ROOT);

  const profile: PluginProfile = options.profile ?? 'next';
  const identity = resolvePluginIdentity(profile);
  const outDir = path.resolve(options.outDir ?? REPO_ROOT);
  const minify = options.minify ?? false;

  const runtimeDir = path.join(outDir, 'runtime');
  const distDir = path.join(outDir, 'dist');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.mkdirSync(distDir, { recursive: true });

  const mcpBundlePath = path.join(runtimeDir, 'run-mcp.mjs');
  const sidecarBundlePath = path.join(runtimeDir, 'run-sidecar.mjs');
  const boardHtmlPath = path.join(distDir, 'board.html');

  const outputs = await compileStaticOutputs(profile, minify, REPO_ROOT);
  fs.writeFileSync(mcpBundlePath, outputs.mcpCode, 'utf8');
  fs.writeFileSync(sidecarBundlePath, outputs.sidecarCode, 'utf8');
  fs.writeFileSync(boardHtmlPath, outputs.boardHtml, 'utf8');

  const bundleDir = path.join(distDir, identity.pluginName);
  const bundleFiles =
    options.assembleBundle !== false
      ? assembleBundleAtomically(profile, bundleDir, outputs, REPO_ROOT)
      : [];

  return {
    profile,
    mcpBundlePath,
    sidecarBundlePath,
    boardHtmlPath,
    bundleDir,
    bundleFiles,
    mcpBytes: outputs.mcpBytes,
    sidecarBytes: outputs.sidecarBytes,
    boardHtmlBytes: outputs.boardHtmlBytes,
  };
}

function parseCliOptions(argv: readonly string[]): BuildOptions {
  let profile: PluginProfile = 'next';
  let outDir: string | undefined;
  let minify: boolean | undefined;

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
    } else if (arg === '--minify') {
      minify = true;
    }
  }

  return { profile, outDir, minify };
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const options = parseCliOptions(process.argv.slice(2));
  const result = await buildAll(options);
  console.log(
    `[build] profile=${result.profile} | run-mcp.mjs=${result.mcpBytes}B | run-sidecar.mjs=${result.sidecarBytes}B | board.html=${result.boardHtmlBytes}B | bundle=${result.bundleFiles.length} files`,
  );
}
